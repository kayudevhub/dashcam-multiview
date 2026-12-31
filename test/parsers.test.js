'use strict';
// Feeds malformed input to js/mp4.js and js/basemap.js: counts and lengths come from the file,
// so a damaged one must be rejected quickly instead of freezing the tab.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Worker } = require('node:worker_threads');

const TIMEOUT_MS = 2000;
const FILE_BYTES = 1000;

const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'js', name), 'utf8');

function decodeTile(bytes) {
  const context = vm.createContext({ TextDecoder, performance, window: { TCV: {} }, input: bytes });
  vm.runInContext(read('basemap.js'), context);
  const code = 'JSON.stringify(window.TCV.basemap.decodeTile(Uint8Array.from(input).buffer))';
  return JSON.parse(vm.runInContext(code, context, { timeout: TIMEOUT_MS }));
}

// Parsing is async, so it runs in a worker: that can be terminated even while stuck in a loop.
const MP4_WORKER = `
  const { parentPort, workerData } = require('node:worker_threads');
  const window = { TCV: { t: (key, vars) => key + JSON.stringify(vars || {}) } };
  new Function('window', workerData.source)(window);
  window.TCV.mp4.parse(new Blob([workerData.bytes])).then(
    (info) => parentPort.postMessage({ offsets: Array.from(info.offsets) }),
    (err) => parentPort.postMessage({ error: err.message })
  );`;

async function parseMp4(bytes) {
  const worker = new Worker(MP4_WORKER, { eval: true, workerData: { source: read('mp4.js'), bytes } });
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
      timer = setTimeout(() => reject(new Error('parsing did not finish')), TIMEOUT_MS);
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

// ---------- Input builders ----------
function varint(value) {
  const out = [];
  while (value > 127) {
    out.push((value % 128) | 0x80);
    value = Math.floor(value / 128);
  }
  return [...out, value];
}

const field = (number, bytes) => [number * 8 + 2, ...varint(bytes.length), ...bytes];

function tile(commands) {
  const feature = [0x18, 3, ...field(4, commands.flatMap(varint))];
  return field(3, [...field(1, [...Buffer.from('water')]), ...field(2, feature)]);
}

function u32(...values) {
  const buffer = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => buffer.writeUInt32BE(value, i * 4));
  return buffer;
}

function box(type, ...content) {
  const body = Buffer.concat(content);
  return Buffer.concat([u32(body.length + 8), Buffer.from(type), body]);
}

function mp4({ stsz = [0, 3, 10, 20, 30], stsc = [[1, 2], [2, 1]] } = {}) {
  const avc1 = box('avc1', Buffer.alloc(78), box('avcC', Buffer.from([1, 100, 0, 40])));
  const stbl = box(
    'stbl',
    box('stsd', u32(0, 1), avc1),
    box('stsz', u32(0, ...stsz)),
    box('stts', u32(0, 1, 3, 1)),
    box('stco', u32(0, 2, 100, 200)),
    box('stsc', u32(0, stsc.length, ...stsc.flatMap(([first, perChunk]) => [first, perChunk, 1])))
  );
  const hdlr = box('hdlr', u32(0, 0), Buffer.from('vide'));
  const moov = box('moov', box('trak', box('mdia', box('mdhd', u32(0, 0, 0, 1000, 3)), hdlr, box('minf', stbl))));
  return Buffer.concat([moov, box('mdat', Buffer.alloc(FILE_BYTES - moov.length - 8))]);
}

// ---------- Map tiles ----------
test('a valid tile is decoded', () => {
  const { water } = decodeTile(tile([9, 2, 4, 18, 6, 0, 0, 6, 15]));
  assert.deepStrictEqual(water.features[0].parts, [[[1, 2], [4, 2], [4, 5], [1, 2]]]);
});

test('a tile cut off inside a number is rejected', () => {
  assert.throws(() => decodeTile([0x1a, 0x80]), { name: 'RangeError' });
});

test('a tile cut off inside a layer is rejected', () => {
  const bytes = tile([9, 2, 4, 18, 6, 0, 0, 6, 15]);
  assert.throws(() => decodeTile(bytes.slice(0, -3)), { name: 'RangeError' });
});

test('a geometry command claiming more points than it carries is rejected', () => {
  assert.throws(() => decodeTile(tile([9, 2, 4, 1e6 * 8 + 2, 6, 0])), { name: 'RangeError' });
});

// ---------- MP4 ----------
test('sample offsets of a valid MP4 are read', async () => {
  assert.deepStrictEqual(await parseMp4(mp4()), { offsets: [100, 110, 200] });
});

test('an stsc run of empty chunks does not freeze parsing', async () => {
  assert.ok('offsets' in (await parseMp4(mp4({ stsc: [[1, 0], [0xffffffff, 1]] }))));
});

test('more fixed-size samples than fit in the file are rejected', async () => {
  assert.match((await parseMp4(mp4({ stsz: [1, 1e7] }))).error || '', /mp4Structure.*stsz/);
});

test('more samples than the size table holds are rejected', async () => {
  assert.match((await parseMp4(mp4({ stsz: [0, 1e7, 10] }))).error || '', /mp4Structure.*stsz/);
});
