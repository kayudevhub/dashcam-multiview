'use strict';
// Synchronised multi-camera preview playback using <video> elements, one per (segment, camera).
(function () {
  const TCV = window.TCV;
  const U = TCV.util;

  // Drift under RESYNC is corrected by nudging playback speed. Beyond it the main camera re-syncs every camera
  // together; another camera seeks on its own, and forces a group re-sync only past SEEK_DRIFT_S.
  const NUDGE_DRIFT_S = 0.1;
  const RESYNC_DRIFT_S = 0.3;
  // A camera seeking on its own aims this far ahead so it does not land behind again while the others play on.
  const SOLO_SEEK_LEAD_S = 0.15;
  // A playing camera reporting too little data (e.g. while another file starts loading) only forces a re-sync
  // once it stays that way this long without its media time moving on; a real stall also shows up as drift.
  const STARVE_GRACE_MS = 500;
  const NUDGE_FACTOR = 0.1;
  // Excused cameras seek on their own only once this far out; other side cameras force a group re-sync past it.
  const SEEK_DRIFT_S = 1;
  const PRELOAD_BEFORE_END_S = 6;
  // Next-segment cameras open this far apart so their loading and seeking do not all hit the decoder at once.
  const PRELOAD_STAGGER_S = 1;
  // The clock follows the main camera only within this distance, plus any time the main thread was blocked.
  const FOLLOW_WINDOW_S = 0.5;
  const MAX_TICK_S = 0.25;
  // Only an unreadable file should hit this; normal loading always finishes well before.
  const JOIN_TIMEOUT_S = 10;
  // A camera is "advancing" once its media time moved this far after play().
  const START_ADVANCE_S = 0.02;
  // Near the end of a file there is no future data to buffer, so buffering checks are skipped there.
  const END_MARGIN_S = 0.3;
  // A camera that forces this many re-syncs within the window cannot keep up on this machine,
  // so it stops pausing the others (until the next jump or play).
  const EXEMPT_COUNT = 3;
  const EXEMPT_WINDOW_MS = 30000;
  // After a jump every camera must sit this close to the target before playback restarts together.
  const JOIN_TOLERANCE_S = 0.05;
  // A seek issued while playing can hang in Chrome until the element is paused once.
  const SEEK_WATCHDOG_MS = 1500;
  // After many seeks a <video> can stay stuck at a fraction of its frame rate; rebuilding it recovers.
  const HEALTH_WINDOW_MS = 2000;
  const MIN_FRAME_RATIO = 0.5;
  // Snapshots only bridge a seek, so a reduced copy is enough and keeps each seek cheap.
  const SNAPSHOT_MAX_WIDTH = 1280;
  // Once the main camera is ready, a camera still not ready (or not moving) after this long is
  // stuck, e.g. a hardware decoder hung on one stretch of one file, and stops holding the rest.
  const STRAGGLER_S = 3;
  // A camera whose decoder reports an error is rebuilt once; another error this soon excuses it.
  const ERROR_REBUILD_WINDOW_MS = 10000;

  class Player {
    constructor(host) {
      this.host = host;
      this.session = null;
      this.time = 0;
      this.playing = false;
      this.rate = 1;
      this.cameras = [];
      this.clockCamera = null;
      this.pool = new Map();
      this.urls = new Map();
      this.lastNow = null;
      this.onEnded = null;
      // 'join': paused on the target until all cameras are buffered; 'start': playing, clock held
      // until all cameras actually move; 'run': normal playback.
      this.phase = 'run';
      this.phaseWaited = 0;
      this.startMedia = new WeakMap();
      this.resyncHistory = new Map();
      this.exempt = new Set();
      // Last decoded frame per <video>, shown while it seeks instead of a black cell.
      this.snapshots = new WeakMap();
      this.seekStarted = new WeakMap();
      this.health = new WeakMap();
      // Per <video>: when (and at which media time) it started reporting too little data during playback.
      this.starvingSince = new WeakMap();
      // Per camera: last frame before a jump, shown until a freshly loaded file can draw.
      this.bridge = new Map();
      // Per camera: when its element was last rebuilt after a decode error.
      this.errorRebuilt = new Map();
    }

    // Diagnostics for playback problems that only show on some machines; read them in the console.
    log(event, cam, el, extra) {
      const detail = { at: U.formatTime(TCV.sessions.realTimeAt(this.session, this.time)), time: +this.time.toFixed(2) };
      if (el) {
        Object.assign(detail, {
          media: +el.currentTime.toFixed(2),
          readyState: el.readyState,
          networkState: el.networkState,
          seeking: el.seeking,
          paused: el.paused,
        });
        if (el.error) detail.error = `${el.error.code} ${el.error.message || ''}`.trim();
      }
      console.info(`[player] ${event} ${cam || ''}`.trim(), JSON.stringify({ ...detail, ...extra }));
    }

    excuse(cam, reason) {
      if (this.exempt.has(cam)) return;
      this.exempt.add(cam);
      this.log(`excused (${reason})`, cam, this.currentElement(cam));
    }

    // Cameras holding up the group that fail `isOk`, once the main camera itself passes it.
    stragglers(isOk) {
      const group = this.groupElements();
      const clock = group.find(({ cam }) => cam === this.clockCamera);
      if (clock && !isOk(clock.el)) return [];
      return group.filter(({ el }) => !isOk(el)).map(({ cam }) => cam);
    }

    // True while playback is held for the cameras to load and line up.
    get waiting() {
      return this.playing && this.phase !== 'run';
    }

    load(session) {
      this.unload();
      this.session = session;
      for (const segment of session.segments) {
        for (const cam of Object.keys(segment.info)) {
          this.urls.set(segment.files[cam], URL.createObjectURL(segment.files[cam]));
        }
      }
      this.time = 0;
      this.resetExemptions();
    }

    unload() {
      for (const el of this.pool.values()) this.dispose(el);
      this.pool.clear();
      for (const url of this.urls.values()) URL.revokeObjectURL(url);
      this.urls.clear();
      this.bridge.clear();
      this.session = null;
      this.playing = false;
      this.phase = 'run';
    }

    setCameras(cameras, clockCamera) {
      this.cameras = cameras;
      this.clockCamera = clockCamera;
    }

    play() {
      if (!this.session) return;
      if (this.time >= this.session.duration - 0.05) this.time = 0;
      this.playing = true;
      this.lastNow = null;
      this.resetExemptions();
      this.startJoin();
    }

    pause() {
      this.playing = false;
      this.phase = 'run';
      for (const el of this.pool.values()) if (!el.paused) el.pause();
    }

    toggle() {
      if (this.playing) this.pause();
      else this.play();
    }

    seek(time) {
      if (!this.session) return;
      this.captureBridge();
      this.time = U.clamp(time, 0, this.session.duration);
      this.resetExemptions();
      if (this.playing) this.startJoin();
    }

    setRate(rate) {
      this.rate = rate;
    }

    resetExemptions() {
      this.exempt.clear();
      this.resyncHistory.clear();
    }

    // Cameras start together only once all of them are positioned and buffered.
    startJoin() {
      this.starvingSince = new WeakMap();
      this.phase = 'join';
      this.phaseWaited = 0;
    }

    position() {
      const segmentIndex = TCV.sessions.segmentIndexAt(this.session, this.time);
      const segment = this.session.segments[segmentIndex];
      return { segmentIndex, segment, local: this.time - segment.offset };
    }

    // Cameras whose state holds up the group: shown in this segment and not excused.
    groupElements() {
      const { segmentIndex, segment } = this.position();
      return this.cameras
        .filter((cam) => segment.info[cam] && !this.exempt.has(cam))
        .map((cam) => ({ cam, el: this.pool.get(this.key(segmentIndex, cam)) }));
    }

    isReady(el) {
      if (!el || el.seeking) return false;
      const { local } = this.position();
      const duration = el.duration || Infinity;
      const target = Math.min(local, Math.max(0, duration - 0.01));
      // HAVE_ENOUGH_DATA: the browser expects to play through without stalling.
      const minState = local < duration - END_MARGIN_S ? 4 : 2;
      return el.readyState >= minState && Math.abs(el.currentTime - target) <= JOIN_TOLERANCE_S;
    }

    isAdvancing(el) {
      if (!el) return false;
      if (this.position().local >= (el.duration || Infinity) - END_MARGIN_S) return true;
      const startedAt = this.startMedia.get(el);
      return !el.paused && startedAt !== undefined && el.currentTime >= startedAt + START_ADVANCE_S;
    }

    allReady() {
      return this.groupElements().every(({ el }) => this.isReady(el));
    }

    allAdvancing() {
      return this.groupElements().every(({ el }) => this.isAdvancing(el));
    }

    // Returns the camera that has fallen out of step with the clock, or null.
    laggingCamera() {
      const { local } = this.position();
      for (const { cam, el } of this.groupElements()) {
        if (!el) return cam;
        if (local >= (el.duration || Infinity) - END_MARGIN_S) continue;
        const limit = cam === this.clockCamera ? RESYNC_DRIFT_S : SEEK_DRIFT_S;
        if (this.isStarving(el) || Math.abs(el.currentTime - local) > limit) return cam;
      }
      return null;
    }

    isStarving(el) {
      if (!el.seeking && el.readyState >= 3) {
        this.starvingSince.delete(el);
        return false;
      }
      const now = performance.now();
      const since = this.starvingSince.get(el);
      if (since === undefined) {
        this.starvingSince.set(el, { at: now, media: el.currentTime });
        return false;
      }
      // A side camera's own seek gets as long as the seek watchdog before it holds up everyone.
      if (now - since.at < (el.seeking ? SEEK_WATCHDOG_MS : STARVE_GRACE_MS)) return false;
      // Chrome can report HAVE_CURRENT_DATA for seconds while frames still play; only a camera that stopped counts.
      const expected = ((now - since.at) / 1000) * el.playbackRate;
      if (!el.seeking && el.currentTime - since.media >= expected * 0.5) {
        this.starvingSince.set(el, { at: now, media: el.currentTime });
        return false;
      }
      return true;
    }

    resync(cam) {
      const now = performance.now();
      const history = (this.resyncHistory.get(cam) || []).filter((at) => now - at < EXEMPT_WINDOW_MS);
      history.push(now);
      this.resyncHistory.set(cam, history);
      if (history.length >= EXEMPT_COUNT) {
        this.excuse(cam, `${EXEMPT_COUNT} re-syncs`);
        return;
      }
      this.log('re-sync', cam, this.currentElement(cam));
      this.startJoin();
    }

    captureBridge() {
      for (const cam of this.cameras) {
        const source = this.getSource(cam);
        let canvas = this.bridge.get(cam);
        if (!source || source.image === canvas) continue;
        if (!canvas) {
          canvas = document.createElement('canvas');
          this.bridge.set(cam, canvas);
        }
        const width = Math.min(source.width, SNAPSHOT_MAX_WIDTH);
        const height = Math.round((source.height * width) / source.width);
        if (canvas.width !== width || canvas.height !== height) {
          canvas.width = width;
          canvas.height = height;
        }
        canvas.getContext('2d').drawImage(source.image, 0, 0, width, height);
      }
    }

    key(segmentIndex, cam) {
      return `${segmentIndex}|${cam}`;
    }

    ensure(segmentIndex, cam) {
      const key = this.key(segmentIndex, cam);
      let el = this.pool.get(key);
      if (!el) {
        const segment = this.session.segments[segmentIndex];
        el = document.createElement('video');
        el.muted = true;
        el.playsInline = true;
        el.preload = 'auto';
        el.src = this.urls.get(segment.files[cam]);
        el.dataset.key = key;
        this.host.appendChild(el);
        this.pool.set(key, el);
      }
      return el;
    }

    dispose(el) {
      el.pause();
      el.removeAttribute('src');
      el.load();
      el.remove();
    }

    tick(now) {
      if (!this.session) return;
      const elapsed = this.lastNow === null ? 0 : (now - this.lastNow) / 1000;
      const dt = Math.min(elapsed, MAX_TICK_S);
      this.lastNow = now;
      if (!this.playing) {
        this.sync();
        return;
      }
      if (this.phase === 'join') {
        this.sync();
        this.phaseWaited += dt;
        if (this.phaseWaited >= STRAGGLER_S) {
          for (const cam of this.stragglers((el) => this.isReady(el))) this.excuse(cam, 'not ready');
        }
        if (this.allReady() || this.phaseWaited >= JOIN_TIMEOUT_S) {
          // Includes the main camera: the clock then runs on wall time instead of waiting forever.
          for (const { cam, el } of this.groupElements()) if (!this.isReady(el)) this.excuse(cam, 'join timed out');
          this.phase = 'start';
          this.phaseWaited = 0;
          this.sync();
        }
        return;
      }
      if (this.phase === 'start') {
        this.sync();
        this.phaseWaited += dt;
        if (this.phaseWaited >= STRAGGLER_S) {
          for (const cam of this.stragglers((el) => this.isAdvancing(el))) this.excuse(cam, 'not moving');
        }
        if (this.allAdvancing() || this.phaseWaited >= JOIN_TIMEOUT_S) {
          for (const { cam, el } of this.groupElements()) if (!this.isAdvancing(el)) this.excuse(cam, 'start timed out');
          this.phase = 'run';
          // Restart the clock from the main camera so it matches what is on screen.
          const { segment } = this.position();
          const clock = this.pool.get(this.key(TCV.sessions.segmentIndexAt(this.session, this.time), this.clockCamera));
          if (clock && !this.exempt.has(this.clockCamera) && clock.readyState >= 2) this.time = Math.min(this.session.duration, segment.offset + clock.currentTime);
        }
        return;
      }

      let time = this.time + dt * this.rate;
      // Follow the main camera's decoder so the clock never runs ahead of what is on screen.
      const { segment } = this.position();
      const clock = this.pool.get(this.key(TCV.sessions.segmentIndexAt(this.session, this.time), this.clockCamera));
      if (clock && !this.exempt.has(this.clockCamera) && !clock.paused && !clock.seeking && clock.readyState >= 2 && clock.currentTime < clock.duration - 0.1) {
        const videoTime = segment.offset + clock.currentTime;
        // After a long frame the videos kept playing while the clock was capped; catch up instead of re-syncing backwards.
        const ahead = videoTime - time;
        const blocked = (elapsed - dt) * this.rate;
        if (ahead > -FOLLOW_WINDOW_S && ahead < FOLLOW_WINDOW_S + blocked) time = videoTime;
      }
      if (time >= this.session.duration) {
        time = this.session.duration;
        this.pause();
        if (this.onEnded) this.onEnded();
      }
      this.time = time;
      this.sync();
      if (this.playing) {
        const lagging = this.laggingCamera();
        if (lagging) this.resync(lagging);
      }
    }

    sync() {
      const segments = this.session.segments;
      const { segmentIndex, segment, local } = this.position();
      const next = segments[segmentIndex + 1];
      const keep = new Set();
      const upcomingCameras = next ? this.cameras.filter((cam) => next.info[cam]) : [];
      for (const cam of this.cameras) {
        if (segment.info[cam]) {
          let el = this.ensure(segmentIndex, cam);
          if (el.error) el = this.recoverError(el, segmentIndex, cam, local);
          if (this.playing && this.phase === 'run') el = this.checkHealth(el, segmentIndex, cam);
          keep.add(el.dataset.key);
          this.syncElement(el, local, cam);
        }
        const order = upcomingCameras.indexOf(cam);
        if (order >= 0 && segment.duration - local < PRELOAD_BEFORE_END_S + (upcomingCameras.length - 1 - order) * PRELOAD_STAGGER_S) {
          const upcoming = this.ensure(segmentIndex + 1, cam);
          keep.add(upcoming.dataset.key);
          if (!upcoming.paused) upcoming.pause();
          if (upcoming.currentTime !== 0 && !upcoming.seeking) upcoming.currentTime = 0;
        }
      }
      for (const [key, el] of this.pool) {
        if (!keep.has(key)) {
          this.dispose(el);
          this.pool.delete(key);
        }
      }
    }

    syncElement(el, local, cam) {
      const duration = el.duration || Infinity;
      if (!this.playing || this.phase === 'join') {
        if (!el.paused) el.pause();
        const target = Math.min(local, Math.max(0, duration - 0.01));
        if (!el.seeking && Math.abs(el.currentTime - target) > 0.005) this.seekElement(el, target);
        return;
      }
      if (local >= duration - 0.05) return;
      if (this.phase === 'start') {
        if (el.playbackRate !== this.rate) el.playbackRate = this.rate;
        if (el.paused) {
          this.startMedia.set(el, el.currentTime);
          el.play().catch(() => {});
        }
        return;
      }
      const started = this.seekStarted.get(el);
      if (el.seeking && started && performance.now() - started > SEEK_WATCHDOG_MS) {
        // Pausing lets the hung seek complete; the next sync resumes playback.
        this.log('seek hung, pausing', cam, el);
        this.seekStarted.delete(el);
        el.pause();
        return;
      }
      if (el.paused) el.play().catch(() => {});
      let rate = this.rate;
      const drift = el.currentTime - local;
      if (!el.seeking) {
        // The main camera beyond RESYNC_DRIFT_S is handled by a group re-sync instead.
        const soloLimit = this.exempt.has(cam) ? SEEK_DRIFT_S : RESYNC_DRIFT_S;
        if (cam !== this.clockCamera && Math.abs(drift) > soloLimit) {
          this.seekElement(el, Math.min(local + SOLO_SEEK_LEAD_S * this.rate, Math.max(0, duration - 0.01)));
        } else if (Math.abs(drift) > NUDGE_DRIFT_S) rate = this.rate * (drift > 0 ? 1 - NUDGE_FACTOR : 1 + NUDGE_FACTOR);
      }
      if (el.playbackRate !== rate) el.playbackRate = rate;
    }

    seekElement(el, time) {
      // A seek is not playback progress: a camera stuck despite its own seeks must still count as starving.
      const starving = this.starvingSince.get(el);
      if (starving) starving.media += time - el.currentTime;
      this.captureSnapshot(el);
      this.health.delete(el);
      this.seekStarted.set(el, performance.now());
      el.currentTime = time;
    }

    captureSnapshot(el) {
      if (el.readyState < 2 || !el.videoWidth) return;
      let snapshot = this.snapshots.get(el);
      if (!snapshot) {
        snapshot = document.createElement('canvas');
        this.snapshots.set(el, snapshot);
      }
      const width = Math.min(el.videoWidth, SNAPSHOT_MAX_WIDTH);
      const height = Math.round((el.videoHeight * width) / el.videoWidth);
      if (snapshot.width !== width || snapshot.height !== height) {
        snapshot.width = width;
        snapshot.height = height;
      }
      snapshot.getContext('2d').drawImage(el, 0, 0, width, height);
      snapshot.ready = true;
    }

    // Compares frames actually decoded against the media time played; a slowed element is rebuilt.
    checkHealth(el, segmentIndex, cam) {
      if (el.paused || el.seeking || el.readyState < 3) {
        this.health.delete(el);
        return el;
      }
      const now = performance.now();
      const frames = el.getVideoPlaybackQuality().totalVideoFrames;
      const record = this.health.get(el);
      if (record && now - record.at < HEALTH_WINDOW_MS) return el;
      this.health.set(el, { at: now, frames, media: el.currentTime });
      if (!record) return el;
      const info = this.session.segments[segmentIndex].info[cam];
      const fps = info.sampleCount / info.duration;
      const advanced = el.currentTime - record.media;
      const expected = ((now - record.at) / 1000) * el.playbackRate;
      // Skip windows that contained a jump, where media time does not match wall time.
      if (advanced < 1 || Math.abs(advanced - expected) > expected * 0.5) return el;
      if (frames - record.frames >= advanced * fps * MIN_FRAME_RATIO) return el;
      this.log('rebuild (slow decode)', cam, el, { fps: +((frames - record.frames) / advanced).toFixed(1) });
      return this.rebuild(el, segmentIndex, cam);
    }

    // A decode error leaves the element dead; rebuild it once, and excuse the camera if it fails again.
    recoverError(el, segmentIndex, cam, local) {
      const now = performance.now();
      const last = this.errorRebuilt.get(cam);
      if (last !== undefined && now - last < ERROR_REBUILD_WINDOW_MS) {
        if (!this.exempt.has(cam)) this.log('decode error again', cam, el);
        this.excuse(cam, 'decode error');
        return el;
      }
      this.log('decode error, rebuilding', cam, el);
      this.errorRebuilt.set(cam, now);
      // Resume at the clock, not where it failed, so a bad stretch is not decoded again.
      return this.rebuild(el, segmentIndex, cam, Math.min(local, Math.max(0, (el.duration || Infinity) - 0.01)));
    }

    rebuild(el, segmentIndex, cam, time = el.currentTime) {
      this.captureSnapshot(el);
      const snapshot = this.snapshots.get(el);
      this.dispose(el);
      this.pool.delete(this.key(segmentIndex, cam));
      const fresh = this.ensure(segmentIndex, cam);
      if (snapshot) this.snapshots.set(fresh, snapshot);
      fresh.currentTime = time;
      return fresh;
    }

    // The <video> element holding the camera at the current time, whether or not it can draw yet.
    currentElement(cam) {
      if (!this.session) return null;
      const segmentIndex = TCV.sessions.segmentIndexAt(this.session, this.time);
      return this.pool.get(this.key(segmentIndex, cam)) || null;
    }

    // Returns a drawable for the camera at the current time, or null when not decodable yet.
    getSource(cam) {
      if (!this.session) return null;
      const segmentIndex = TCV.sessions.segmentIndexAt(this.session, this.time);
      const el = this.pool.get(this.key(segmentIndex, cam));
      if (!el) return null;
      if (el.seeking || el.readyState < 2 || !el.videoWidth) {
        const snapshot = this.snapshots.get(el);
        if (snapshot && snapshot.ready) return { image: snapshot, width: snapshot.width, height: snapshot.height };
        const bridge = this.bridge.get(cam);
        return bridge ? { image: bridge, width: bridge.width, height: bridge.height } : null;
      }
      return { image: el, width: el.videoWidth, height: el.videoHeight };
    }
  }

  TCV.Player = Player;
})();
