const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { validateCrop, readCrop, saveCrop } = require('../lib/splat-crop');

const box = () => ({ version: 1, coordinateSpace: 'ply', boxToModel: [2,0,0,0, 0,4,0,0, 0,0,6,0, 10,20,30,1] });

test('saved boxes survive reopening and are isolated by run and checkpoint', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'splat-crop-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = name => path.join(root, name);
  for (const name of ['one', 'two']) fs.mkdirSync(path.join(run(name), 'official-4dgs', 'training'), { recursive: true });
  assert.equal(readCrop(run('one'), 15000), null);
  const saved = saveCrop(run('one'), 15000, box());
  assert.deepEqual(readCrop(run('one'), 15000), saved);
  assert.ok(saved.savedAt);
  assert.equal(readCrop(run('two'), 15000), null);
  assert.equal(readCrop(run('one'), 7000), null);
  const changed = box();
  changed.boxToModel[12] = 40;
  saveCrop(run('one'), 15000, changed);
  assert.equal(readCrop(run('one'), 15000).boxToModel[12], 40);
  assert.deepEqual(fs.readdirSync(path.join(run('one'), 'official-4dgs', 'training')), ['crop-box-15000.json']);
});

test('invalid boxes cannot overwrite a saved volume', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'splat-crop-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'official-4dgs', 'training'), { recursive: true });
  const saved = saveCrop(root, 15000, box());
  for (const mutate of [
    v => { v.boxToModel[0] = 0; },
    v => { v.boxToModel[5] = NaN; },
    v => { v.boxToModel[5] = '4'; },
    v => { v.boxToModel[3] = 1; },
    v => { v.coordinateSpace = 'world'; },
    v => { v.boxToModel.pop(); }
  ]) {
    const invalid = box(); mutate(invalid);
    assert.throws(() => saveCrop(root, 15000, invalid));
    assert.deepEqual(readCrop(root, 15000), saved);
  }
  assert.throws(() => readCrop(root, '../other'));
  const reflected = box(); reflected.boxToModel[0] = -2;
  assert.deepEqual(validateCrop(reflected), reflected);
});

test('the manifest resolves a stable checkpoint-specific crop endpoint', () => {
  const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const context = vm.createContext({
    dynamic4dRun: runId => ({ runId }),
    dynamicTemporalVariants: () => [{ iterations: 15000, temporalDirectory: 'frames', temporalFiles: ['time_00000.ply'] }]
  });
  vm.runInContext(server.slice(server.indexOf('function superSplatSequence('), server.indexOf('function playbackSessions(')), context);
  const manifest = context.superSplatSequence('dynamic:run-one');
  const cropUrl = new URL(manifest.cropUrl, 'http://localhost');
  assert.equal(cropUrl.pathname, '/api/supersplat/crop');
  assert.equal(cropUrl.searchParams.get('session'), 'dynamic:run-one:15000');
  assert.throws(() => context.superSplatSequence('dynamic:run-one:20000'));
});
