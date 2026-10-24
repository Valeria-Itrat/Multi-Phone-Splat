// Exercise the installed, patched editor's actual TypeScript. Fresh machines
// without SuperSplat still run the server-side crop tests; see the patch README.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');
const root = process.env.SUPERSPLAT_ROOT || 'C:/Users/EXP_Research/repo/supersplat';
const available = fs.existsSync(path.join(root, 'src/sequence-crop.ts')) && fs.existsSync(path.join(root, 'node_modules/typescript'));
const runtime = (name, fn) => test(name, { skip: available ? false : 'Patched SuperSplat runtime is not installed' }, fn);
let pc, ts;
test.before(async () => {
  if (!available) return;
  pc = await import(pathToFileURL(path.join(root, 'node_modules/playcanvas/build/playcanvas/src/index.js')));
  ts = require(path.join(root, 'node_modules/typescript'));
});
function load(file, overrides = {}, cache = new Map()) {
  const filename = path.resolve(root, 'src', file.endsWith('.ts') ? file : `${file}.ts`);
  if (cache.has(filename)) return cache.get(filename);
  const module = { exports: {} };
  cache.set(filename, module.exports);
  const js = ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const requireModule = id => {
    if (id in overrides) return overrides[id];
    if (id === 'playcanvas') return pc;
    if (id.startsWith('.')) return load(path.relative(path.join(root, 'src'), path.resolve(path.dirname(filename), id)), overrides, cache);
    throw new Error(`Unexpected runtime import ${id}`);
  };
  vm.runInNewContext(js, { module, exports: module.exports, require: requireModule, console, File, structuredClone, DOMException, fetch: overrides.fetch || fetch, setTimeout, clearTimeout }, { filename });
  return module.exports;
}
const identity = () => ({ version: 1, coordinateSpace: 'ply', boxToModel: [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1] });

function mockSplatClass(shown = []) {
  const { createGradeTerms } = load('color-grade');
  return class Splat {
    constructor(asset) {
      this.entity = new pc.Entity();
      const entries = [createGradeTerms()];
      this.colorPalette = {
        alloc() { entries.push(createGradeTerms()); return entries.length - 1; },
        getEntry(index, out) { return Object.assign(out, structuredClone(entries[index])); },
        setEntry(index, grade) { entries[index] = structuredClone(grade); }
      };
      this.bind(asset);
    }
    bind(asset) {
      this.asset = asset;
      this.resource = asset.resource;
      const colors = asset.resource.points.map(() => 0);
      this.instances = { count: colors.length, numSelected: 0, numLocked: 0,
        colorIndex: i => colors[i], setColorIndex: (i, v) => { colors[i] = v; }, flush() {} };
    }
    get worldTransform() { return this.entity.getWorldTransform(); }
    async replaceData(asset) { this.bind(asset); shown.push(asset); }
    updateColors() {}
    destroy() { this.asset.unload(); }
  };
}

runtime('rotated boxes use PLY coordinates and keep boundary points', () => {
  const { cropPredicate } = load('sequence-crop');
  const transform = new pc.Mat4().setTRS(new pc.Vec3(8, -3, 7), new pc.Quat().setFromEulerAngles(15, 35, 70), new pc.Vec3(2, 4, 6));
  const keep = cropPredicate({ ...identity(), boxToModel: Array.from(transform.data) });
  for (const [local, expected] of [[[0,0,0],true], [[.5,0,0],true], [[.51,0,0],false], [[0,-.6,0],false]]) {
    const point = transform.transformPoint(new pc.Vec3(...local));
    assert.equal(keep(point.x, point.y, point.z), expected);
  }
  assert.equal(keep(NaN, 0, 0), false);
  assert.equal(cropPredicate(null), undefined);
});

function harness() {
  const { Events } = load('events');
  const events = new Events();
  let frame = 0;
  let block;
  const shown = [];
  const discarded = [];
  const points = [[0, 0, 0], [2, 0, 0]];
  const Splat = mockSplatClass(shown);
  class MappedReadFileSystem { addFile() {} }
  const pending = [];
  const { registerSequenceEvents } = load('sequence', {
    './splat': { Splat },
    './io': { MappedReadFileSystem, loadSplatSource: async filename => {
      const index = Number(filename.match(/\d+/)[0]);
      if (block === index) await new Promise(resolve => pending.push(resolve));
      return { source: { index, points: index === 1 ? [...points].reverse() : points }, transform: { rotation: null } };
    } },
    './editor-splat-resource': { EditorSplatResource: { create: async (_device, source, keep) => ({ ...source, points: source.points.filter(p => !keep || keep(...p)) }) } }
  });
  const scene = { commandQueue: { enqueue: fn => Promise.resolve().then(fn) },
    assetLoader: { createGSplatAsset: resource => ({ resource, unload() { discarded.push(this); } }) },
    add: async splat => { shown.push(splat.asset); }
  };
  events.function('timeline.frame', () => frame);
  registerSequenceEvents(events, scene, { removeForSplat: async () => {} });
  events.fire('sequence.setPlyFrames', [new File([''], 'time_00000.ply'), new File([''], 'time_00001.ply')]);
  return { events, shown, discarded, pending,
    block: index => { block = index; },
    frame: async index => { frame = index; return events.invoke('plysequence.setFrameAsync', index); }
  };
}

runtime('crop is evaluated on each temporal frame, including different row order, and can be disabled', async () => {
  const h = harness(); await h.frame(0);
  assert.equal(h.shown.at(-1).resource.points.length, 2);
  await h.events.invoke('sequence.setCrop', identity());
  assert.equal(h.shown.at(-1).resource.points.length, 1);
  await h.frame(1);
  assert.equal(h.shown.at(-1).resource.points.length, 1);
  assert.deepEqual(h.shown.at(-1).resource.points[0], [0,0,0]);
  await h.events.invoke('sequence.setCrop', null);
  assert.equal(h.shown.at(-1).resource.points.length, 2);
});

runtime('an in-flight unfiltered frame is discarded when the crop changes', async () => {
  const h = harness(); await h.frame(0); h.block(1);
  const next = h.frame(1);
  await new Promise(resolve => setImmediate(resolve));
  const cropped = h.events.invoke('sequence.setCrop', identity());
  h.block(-1); h.pending.shift()();
  await Promise.all([next, cropped]);
  assert.equal(h.discarded.length, 1);
  assert.equal(h.shown.at(-1).resource.points.length, 1);
});

runtime('export waits for crop reload and freezes the resource while a scrub is deferred', async () => {
  const h = harness(); await h.frame(0); h.block(0);
  const cropped = h.events.invoke('sequence.setCrop', identity());
  await new Promise(resolve => setImmediate(resolve));
  const locking = h.events.invoke('sequence.lock');
  h.block(-1); h.pending.shift()();
  await cropped;
  const release = await locking;
  const exported = h.shown.at(-1);
  assert.equal(exported.resource.points.length, 1);
  await h.frame(1);
  assert.equal(h.shown.at(-1), exported);
  await assert.rejects(h.events.invoke('sequence.setCrop', null), /export/);
  release();
  await h.frame(1);
  assert.notEqual(h.shown.at(-1), exported);
  assert.equal(h.shown.at(-1).resource.index, 1);
});

runtime('Restore deleted cannot bring cropped rows back into the export instance list', () => {
  class StorageBuffer { write() {} destroy() {} }
  const { GaussianInstances } = load('gaussian-instances', { playcanvas: { ...pc, StorageBuffer } });
  const instances = new GaussianInstances({}, 3, new Uint8Array([0,4,0]));
  assert.equal(instances.count, 2);
  instances.appendMissing(3, new Uint8Array([0,1,0]));
  assert.equal(instances.count, 2);
  assert.deepEqual(Array.from(instances.sourceRow.slice(0, instances.count)), [0,2]);
});

runtime('whole-layer color survives scrubbing and crop reload; mixed local grades cannot export as global color', async () => {
  const h = harness(); await h.frame(0);
  const splat = h.events.invoke('sequence.splat');
  const { createGradeTerms } = load('color-grade');
  const { applySequenceGrade, uniformSequenceGrade } = load('sequence-color');
  const grade = createGradeTerms(); grade.offset.r = 0.25; grade.transparency = 0.7;
  applySequenceGrade(splat, grade, splat.colorPalette.alloc());
  await h.frame(1);
  assert.equal(uniformSequenceGrade(splat).offset.r, 0.25);
  await h.events.invoke('sequence.setCrop', identity());
  assert.equal(uniformSequenceGrade(splat).transparency, 0.7);
  await h.events.invoke('sequence.setCrop', null);
  splat.instances.setColorIndex(0, 0);
  assert.throws(() => h.events.invoke('sequence.exportSnapshot'), /whole layer/);
});

function exportHarness({ fail = false, counts = [2, 1, 0] } = {}) {
  const files = new Map();
  const written = [];
  const released = [];
  const directory = {
    async getFileHandle(filename) {
      return { async createWritable() {
        let data = '';
        return { async write(value) {
          if (fail && filename === 'frame_000001.ply') throw new Error('disk full');
          data += value;
        }, async close() { files.set(filename, data); }, async abort() {} };
      } };
    }, async removeEntry(filename) { files.delete(filename); }
  };
  class BrowserFileSystem { constructor(filename, stream) { this.stream = stream; } }
  const { writeSequence } = load('sequence-export', {
    './splat': { Splat: mockSplatClass() }, './io/write': { BrowserFileSystem },
    './splat-serialize': { writeSplatFile: async ([splat], settings, format, filename, _options, fs) => {
      const { uniformSequenceGrade } = load('sequence-color');
      written.push({ filename, grade: uniformSequenceGrade(splat), position: splat.entity.getLocalPosition().clone(), count: splat.instances.count, settings, format });
      await fs.stream.write(`gaussians:${splat.instances.count}`); await fs.stream.close();
    } }
  });
  const { createGradeTerms } = load('color-grade');
  const grade = createGradeTerms(); grade.offset.g = 0.2;
  const snapshot = {
    frameCount: counts.length, crop: identity(), grade, modelToPly: identity().boxToModel,
    position: new pc.Vec3(1, 2, 3), rotation: new pc.Quat(), scale: new pc.Vec3(2, 2, 2),
    valid: () => true,
    async getFrame(index) {
      return { asset: { resource: { shBands: 3, points: Array.from({ length: counts[index] }, () => [0,0,0]) }, unload() { released.push(index); } }, rotation: null };
    }
  };
  return { writeSequence, snapshot, directory, files, written, released };
}

runtime('full export writes all timestamps including empty frames, bakes uniform color, and releases each frame', async () => {
  const h = exportHarness();
  const manifest = await h.writeSequence(h.snapshot, 24, h.directory, () => {}, () => false);
  assert.deepEqual(h.released, [0, 1, 2]);
  assert.equal(h.written.length, 2);
  assert.equal(h.written[1].grade.offset.g, 0.2);
  assert.deepEqual(h.written[1].position, new pc.Vec3(1,2,3));
  assert.equal(h.files.has('INCOMPLETE.txt'), false);
  assert.match(h.files.get('frame_000002.ply'), /element vertex 0\n/);
  assert.match(h.files.get('frame_000002.ply'), /property float f_rest_44\n/);
  assert.equal(manifest.frames[2].timeSeconds, 2 / 24);
  assert.equal(manifest.durationSeconds, 3 / 24);
  assert.equal(JSON.parse(h.files.get('sequence.json')).frames.length, 3);
});

runtime('cancelling an export marks partial output and does not publish a complete manifest', async () => {
  const h = exportHarness(); let done = 0;
  await assert.rejects(h.writeSequence(h.snapshot, 30, h.directory, value => { done = value; }, () => done === 1), /cancelled/);
  assert.deepEqual(h.released, [0]);
  assert.equal(h.files.has('sequence.json'), false);
  assert.match(h.files.get('INCOMPLETE.txt'), /1 \/ 3 frames/);
});

runtime('failed PLY writes release the temporary resource and leave no success manifest', async () => {
  const h = exportHarness({ fail: true });
  await assert.rejects(h.writeSequence(h.snapshot, 30, h.directory, () => {}, () => false), /disk full/);
  assert.deepEqual(h.released, [0, 1]);
  assert.equal(h.files.has('sequence.json'), false);
  assert.equal(h.files.has('frame_000001.ply'), false);
  assert.match(h.files.get('INCOMPLETE.txt'), /disk full/);
});

runtime('source changes during export loading discard that frame and prevent a success manifest', async () => {
  const h = exportHarness();
  h.snapshot.valid = () => h.released.length === 0;
  await assert.rejects(h.writeSequence(h.snapshot, 30, h.directory, () => {}, () => false), /source sequence changed/);
  assert.deepEqual(h.released, [0]);
  assert.equal(h.files.has('sequence.json'), false);
});
