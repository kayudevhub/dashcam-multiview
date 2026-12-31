'use strict';
// Simulates js/player.js with fake <video> elements to check that one camera which stops
// decoding (stall or decode error) never freezes playback of the others.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const STEP_MS = 1000 / 30;
const SEEK_MS = 50;
// A stuck camera may hold everyone back briefly while it is given a chance to recover.
const MAX_FREEZE_S = 5;

// Fake media element: plays at playbackRate, seeks take SEEK_MS, and `fault` decides whether
// the media time it is at can be decoded ('ok', 'stall', 'dip', 'slow' or 'error'). 'slow' plays at half speed. 'dip' reports
// HAVE_CURRENT_DATA for a moment while still playing, as when another <video> starts loading.
class FakeVideo {
  constructor(world) {
    this.world = world;
    this.dataset = {};
    this.paused = true;
    this.seeking = false;
    this.playbackRate = 1;
    this.readyState = 0;
    this.networkState = 1;
    this.error = null;
    this.videoWidth = 0;
    this.videoHeight = 0;
    this.duration = NaN;
    this.media = 0;
    this.seekDone = 0;
    this.frames = 0;
    this.cam = null;
  }

  set src(url) {
    this.cam = url.replace('blob:', '');
    this.duration = this.world.duration;
    this.readyState = 4;
    this.videoWidth = 1448;
    this.videoHeight = 938;
    this.world.videos.push(this);
  }

  get currentTime() {
    return this.media;
  }

  set currentTime(value) {
    this.media = value;
    this.seeking = true;
    this.readyState = 1;
    this.seekDone = this.world.now + SEEK_MS;
  }

  play() {
    if (this.error) return Promise.reject(new Error('decode error'));
    this.paused = false;
    return Promise.resolve();
  }

  pause() {
    this.paused = true;
  }

  load() {}
  remove() {}
  removeAttribute() {}

  getVideoPlaybackQuality() {
    return { totalVideoFrames: this.frames };
  }

  step(dt) {
    if (this.error) return;
    const fault = this.world.fault(this.cam, this.media);
    if (fault === 'error') {
      this.error = { code: 3 };
      this.paused = true;
      this.readyState = 1;
      return;
    }
    if (this.seeking) {
      if (this.world.now < this.seekDone) return;
      this.seeking = false;
    }
    if (fault === 'stall') {
      this.readyState = 2;
      return;
    }
    this.readyState = fault === 'dip' ? 2 : 4;
    if (!this.paused && this.media < this.duration) {
      const speed = fault === 'slow' ? 0.5 : 1;
      this.media = Math.min(this.duration, this.media + dt * this.playbackRate * speed);
      this.frames += dt * this.playbackRate * speed * 36;
    }
  }
}

function createWorld({ fault, segmentCount = 1 }) {
  const world = { now: 0, duration: 60, fault, videos: [], logs: [] };
  const window = {};
  const context = {
    window,
    document: { createElement: (tag) => (tag === 'video' ? new FakeVideo(world) : { getContext: () => ({ drawImage() {} }) }) },
    URL: { createObjectURL: (file) => `blob:${file.cam}`, revokeObjectURL() {} },
    performance: { now: () => world.now },
    console: { info: (...args) => world.logs.push(args.join(' ')), warn: (...args) => world.logs.push(args.join(' ')), log() {} },
  };
  window.window = window;
  vm.createContext(context);
  for (const file of ['util.js', 'sessions.js', 'player.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', file), 'utf8'), context, { filename: file });
  }
  const TCV = context.window.TCV;
  const cams = ['front', 'back', 'left_repeater'];
  const segments = [];
  for (let index = 0; index < segmentCount; index++) {
    const segment = { start: new Date(2026, 11, 30, 16, 42 + index, 6), offset: index * world.duration, duration: world.duration, files: {}, info: {} };
    for (const cam of cams) {
      segment.files[cam] = { cam };
      segment.info[cam] = { duration: world.duration, sampleCount: world.duration * 36 };
    }
    segments.push(segment);
  }
  const session = { segments, duration: segmentCount * world.duration };
  const player = new TCV.Player({ appendChild() {} });
  player.load(session);
  player.setCameras(cams, 'front');
  world.player = player;
  // Longest wall-clock stretch (seconds) during which the playback clock did not move.
  world.maxFreeze = 0;
  world.run = (seconds) => {
    const end = world.now + seconds * 1000;
    let lastTime = player.time;
    let lastChange = world.now;
    while (world.now < end && player.playing) {
      world.now += STEP_MS;
      for (const video of world.videos) video.step(STEP_MS / 1000);
      player.tick(world.now);
      if (player.time !== lastTime) {
        lastTime = player.time;
        lastChange = world.now;
      }
      world.maxFreeze = Math.max(world.maxFreeze, (world.now - lastChange) / 1000);
    }
  };
  // Main thread blocked: the videos keep playing but the player gets no tick.
  world.block = (seconds) => {
    const end = world.now + seconds * 1000;
    while (world.now < end) {
      world.now += STEP_MS;
      for (const video of world.videos) video.step(STEP_MS / 1000);
    }
  };
  return world;
}

test('normal playback reaches the end', () => {
  const world = createWorld({ fault: () => 'ok' });
  world.player.play();
  world.run(90);
  assert.ok(world.player.time >= 59.9, `time ${world.player.time}`);
  assert.ok(world.maxFreeze < 1, `playback stood still for ${world.maxFreeze.toFixed(1)} s`);
});

test('a camera that stalls for good does not freeze the others', () => {
  // Hardware decoder stuck on one camera from 10 s on, as seen on an Arc 130V laptop.
  const world = createWorld({ fault: (cam, t) => (cam === 'back' && t >= 10 && t < 40 ? 'stall' : 'ok') });
  world.player.play();
  world.run(90);
  assert.ok(world.player.time >= 45, `playback froze at ${world.player.time.toFixed(2)} s`);
  assert.ok(world.maxFreeze < MAX_FREEZE_S, `playback stood still for ${world.maxFreeze.toFixed(1)} s`);
});

test('a camera with a decode error does not freeze the others', () => {
  const world = createWorld({ fault: (cam, t) => (cam === 'left_repeater' && t >= 12 && t < 14 ? 'error' : 'ok') });
  world.player.play();
  world.run(90);
  assert.ok(world.player.time >= 45, `playback froze at ${world.player.time.toFixed(2)} s`);
  assert.ok(world.maxFreeze < MAX_FREEZE_S, `playback stood still for ${world.maxFreeze.toFixed(1)} s`);
});

test('stuck cameras are reported in the console', () => {
  const world = createWorld({ fault: (cam, t) => (cam === 'back' && t >= 10 && t < 40 ? 'stall' : 'ok') });
  world.player.play();
  world.run(90);
  assert.ok(world.logs.some((line) => line.includes('[player]') && line.includes('back')), world.logs.join('\n'));
});

test('a camera recovers once playback has passed its decode error', () => {
  const world = createWorld({ fault: (cam, t) => (cam === 'left_repeater' && t >= 12 && t < 14 ? 'error' : 'ok') });
  world.player.play();
  world.run(40);
  const el = world.player.currentElement('left_repeater');
  assert.ok(!el.error && Math.abs(el.currentTime - world.player.time) < 1, `left_repeater at ${el.currentTime.toFixed(2)}, clock ${world.player.time.toFixed(2)}`);
});

test('the main camera stalling for good does not freeze playback', () => {
  const world = createWorld({ fault: (cam, t) => (cam === 'front' && t >= 10 && t < 40 ? 'stall' : 'ok') });
  world.player.play();
  world.run(90);
  assert.ok(world.player.time >= 45, `playback froze at ${world.player.time.toFixed(2)} s`);
  // Nothing else can vouch for the clock, so this waits out the full join timeout once.
  assert.ok(world.maxFreeze < 12, `playback stood still for ${world.maxFreeze.toFixed(1)} s`);
});

test('a blocked main thread does not jump playback backwards', () => {
  const world = createWorld({ fault: () => 'ok' });
  world.player.play();
  world.run(10);
  const before = world.player.time;
  world.block(1);
  world.run(5);
  assert.ok(!world.logs.some((line) => line.includes('re-sync')), world.logs.join('\n'));
  assert.ok(world.player.time >= before + 5.5, `clock ${world.player.time.toFixed(2)} after ${before.toFixed(2)}`);
});

test('the next segment is preloaded one camera at a time', () => {
  const world = createWorld({ fault: () => 'ok', segmentCount: 2 });
  world.player.play();
  const created = [];
  const seen = new Set();
  const end = 70 * 1000;
  while (world.now < end && world.player.playing) {
    world.now += STEP_MS;
    for (const video of world.videos) video.step(STEP_MS / 1000);
    world.player.tick(world.now);
    for (const [key] of world.player.pool) {
      if (key.startsWith('1|') && !seen.has(key)) {
        seen.add(key);
        created.push({ key, time: world.player.time });
      }
    }
  }
  assert.strictEqual(created.length, 3, JSON.stringify(created));
  for (let i = 1; i < created.length; i++) {
    assert.ok(created[i].time - created[i - 1].time >= 0.5, JSON.stringify(created));
  }
  assert.ok(created.every(({ time }) => time <= 60 - 6 + 0.1), JSON.stringify(created));
  assert.ok(world.player.time >= 69, `time ${world.player.time}`);
});

test('a momentary readyState dip does not re-sync every camera', () => {
  // Logged on a real machine: each next-segment preload briefly dropped one playing camera to readyState 2.
  const world = createWorld({ fault: (cam, t) => (cam === 'back' && t >= 20 && t < 20.1 ? 'dip' : 'ok') });
  world.player.play();
  world.run(30);
  assert.ok(!world.logs.some((line) => line.includes('re-sync')), world.logs.join('\n'));
});

test('a camera that keeps playing with readyState 2 does not force a re-sync', () => {
  // Logged on a real machine: readyState stayed 2 for over 0.5 s during a preload while media time kept advancing.
  const world = createWorld({ fault: (cam, t) => (cam === 'back' && t >= 20 && t < 22 ? 'dip' : 'ok') });
  world.player.play();
  world.run(30);
  assert.ok(!world.logs.some((line) => line.includes('re-sync')), world.logs.join('\n'));
});

test('a side camera falling slightly behind is corrected alone', () => {
  // Logged on a real machine: opening the next segment's decoders set one side camera back about 0.3 s.
  const world = createWorld({ fault: (cam, t) => (cam === 'back' && t >= 20 && t < 20.8 ? 'slow' : 'ok') });
  world.player.play();
  world.run(30);
  assert.ok(!world.logs.some((line) => line.includes('re-sync')), world.logs.join('\n'));
  assert.ok(world.maxFreeze < 0.1, `playback stood still for ${world.maxFreeze.toFixed(2)} s`);
  const el = world.player.currentElement('back');
  assert.ok(Math.abs(el.currentTime - world.player.time) < 0.1, `back at ${el.currentTime.toFixed(2)}, clock ${world.player.time.toFixed(2)}`);
});
