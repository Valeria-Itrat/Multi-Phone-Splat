const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { AtgsService, validatePrompts, idFor } = require('../lib/atgs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'splat-atgs-test-'));
  t.after(() => { assert.equal(path.dirname(root), fs.realpathSync(os.tmpdir())); assert.match(path.basename(root), /^splat-atgs-test-/); fs.rmSync(root, { recursive: true, force: true }); });
  const output = path.join(root, 'data'), directory = path.join(output, 'atgs', 'run-1');
  fs.mkdirSync(directory, { recursive: true });
  const save = (name, value) => fs.writeFileSync(path.join(directory, name), JSON.stringify(value));
  const manifest = { source_capture: path.join(root, 'capture'), frame_count: 2, camera_count: 2, image_size: [640, 360], upright_quarter_turns: 1,
    cameras: ['cam-1', 'cam-2'], frames: [{ frame: 0, views: [{ camera: 'cam-1' }] }, { frame: 1, views: [{ camera: 'cam-1' }, { camera: 'cam-2' }] }] };
  save('manifest.json', manifest);
  const service = new AtgsService({ root, outputRoot: () => output, calibrationPython: 'python' });
  service.runtime = path.join(root, 'runtime'); service.runtimeInfo = () => ({ ready: true });
  service.launch = () => ({ child: new EventEmitter(), jobId: 'test' });
  const prompts = { turns: 1, cameras: { 'cam-1': { frame: 0, box: [5, 10, 350, 630] }, 'cam-2': { frame: 1, box: [0, 0, 300, 600], positive: [[100, 500]] } } };
  return { root, output, directory, save, manifest, prompts, service, id: idFor(directory) };
}

test('SAM coordinates use displayed orientation and first available view, including missing cameras', t => {
  const { manifest, prompts } = fixture(t);
  assert.deepEqual(validatePrompts(manifest, prompts), prompts);
  for (const change of [p => p.turns = 0, p => p.cameras['cam-2'].frame = 0, p => p.cameras['cam-1'].box[2] = 361, p => p.cameras['cam-2'].positive = [[NaN, 5]], p => delete p.cameras['cam-1']]) {
    const invalid = structuredClone(prompts); change(invalid); assert.throws(() => validatePrompts(manifest, invalid));
  }
});
test('saving a new selection invalidates completion markers and never serves stale masks', t => {
  const f = fixture(t); f.save('mask-report.json', {}); f.save('mask-preview-report.json', {});
  f.service.savePrompts(f.id, f.prompts);
  assert.equal(f.service.run(f.id).hasMasks, false);
  assert.equal(f.service.run(f.id).hasPreview, false);
  assert.throws(() => f.service.image(f.id, 'cam-1', 0, true, true), /Generate the masks/);
  f.save('training-inputs.json', {});
  assert.throws(() => f.service.savePrompts(f.id, f.prompts), /locked/);
});
test('generation is exclusive, records failures and releases the lock for retry', t => {
  const f = fixture(t); f.save('prompts.json', f.prompts);
  f.service.action(f.id, 'preview'); const first = f.service.active;
  assert.throws(() => f.service.action(f.id, 'masks'), /workflow is running/);
  first.child.emit('error', new Error('spawn failed'));
  assert.equal(f.service.run(f.id).state, 'failed'); assert.equal(f.service.active, null);
  f.service.action(f.id, 'masks'); f.service.active.child.emit('close', 0);
  assert.equal(f.service.run(f.id).state, 'prepared');
});
test('only full masks authorize training; locked inputs permit resume but no mask edits', t => {
  const f = fixture(t); f.save('prompts.json', f.prompts); f.save('mask-preview-report.json', {});
  assert.throws(() => f.service.action(f.id, 'train'), /full sequence/);
  f.save('mask-report.json', {}); f.save('training-inputs.json', {});
  assert.throws(() => f.service.action(f.id, 'masks'), /Training has started/);
  f.service.action(f.id, 'train'); f.service.active.child.emit('close', 1);
  assert.equal(f.service.run(f.id).state, 'failed');
});
test('new requests reserve separate output folders and preserve spaces in paths', t => {
  const f = fixture(t), session = path.join(f.root, 'capture with spaces'); fs.mkdirSync(session); fs.writeFileSync(path.join(session, 'frame-manifest.json'), '{}');
  const first = f.service.prepare({ session }); f.service.active.child.emit('close', 0);
  const second = f.service.prepare({ session }); f.service.active.child.emit('close', 0);
  assert.notEqual(first.directory, second.directory); assert.equal(second.source, session);
  assert.equal(path.dirname(second.directory), path.join(f.output, 'atgs'));
});
test('images require camera/frame membership and IDs cannot traverse the filesystem', t => {
  const f = fixture(t);
  assert.throws(() => f.service.image(f.id, '../../private', 0), /does not belong/);
  assert.throws(() => f.service.image(f.id, 'cam-2', 0), /does not belong/);
  assert.throws(() => f.service.image(f.id, 'cam-1', 1.5), /does not belong/);
  assert.throws(() => f.service.run('../run-1'), /Choose an AT-GS run/);
});
test('existing experiments can be imported and viewed without allowing training mutations', t => {
  const f = fixture(t), external = path.join(f.root, 'external'); fs.mkdirSync(external);
  for (const [name, data] of Object.entries({ 'manifest.json': f.manifest, 'training-status.json': { status: 'trained' }, 'config.json': { output_path: path.join(external, 'output') } })) fs.writeFileSync(path.join(external, name), JSON.stringify(data));
  const run = f.service.importRun(external); assert.equal(run.external, true); assert.equal(run.state, 'trained');
  assert.throws(() => f.service.action(run.id, 'train'), /read-only/);
  assert.throws(() => f.service.savePrompts(run.id, f.prompts), /locked/);
});
test('abandoned jobs are reported interrupted and a live owner keeps the shared lock', t => {
  const f = fixture(t); f.save('app-job.json', { status: 'running', ownerPid: 2147483647 });
  assert.equal(f.service.run(f.id).state, 'interrupted');
  fs.mkdirSync(f.service.stateRoot, { recursive: true });
  fs.writeFileSync(path.join(f.service.stateRoot, 'job-lock.json'), JSON.stringify({ ownerPid: process.pid }));
  assert.throws(() => f.service.acquire(), /another dashboard/);
});
test('cancellation waits for process termination and preserves checkpoints', async t => {
  const f = fixture(t); f.save('prompts.json', f.prompts); f.save('checkpoint.json', { preserved: true });
  f.service.action(f.id, 'preview'); let killed = false;
  f.service.kill = async child => { killed = true; child.emit('close', 1); };
  await f.service.stop(); assert.equal(killed, true); assert.equal(f.service.run(f.id).state, 'cancelled');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.directory, 'checkpoint.json'))), { preserved: true });
});

test('viewer readiness uses its launch token, and competing starts do not spawn duplicate renderers', async t => {
  const f = fixture(t); f.save('training-status.json', { status: 'trained' });
  let launches = 0, request;
  f.service.launch = value => { launches++; request = value; return { child: new EventEmitter(), jobId: 'current-launch' }; };
  const launching = f.service.startViewer(f.id);
  await assert.rejects(f.service.startViewer(f.id), /already starting/);
  await launching; assert.equal(launches, 1);
  fs.mkdirSync(path.dirname(request.statusPath), { recursive: true });
  fs.writeFileSync(request.statusPath, JSON.stringify({ status: 'ready', launchId: 'old-launch', pid: process.pid }));
  await new Promise(r => setTimeout(r, 550));
  assert.equal(f.service.run(f.id).viewer.state, 'starting');
  fs.writeFileSync(request.statusPath, JSON.stringify({ status: 'ready', launchId: 'current-launch', pid: process.pid }));
  await new Promise(r => setTimeout(r, 550));
  assert.equal(f.service.run(f.id).viewer.state, 'ready');
  await f.service.startViewer(f.id); assert.equal(launches, 1);
  assert.throws(() => f.service.acquire(), /Stop the AT-GS renderer/);
  await f.service.stopViewer(f.id); assert.equal(f.service.run(f.id).viewer.state, 'stopped');
});

test('HTTP writes reject foreign origins and non-JSON bodies before reading any payload', async t => {
  const f = fixture(t); let status, touched = false;
  const body = () => { touched = true; }, json = (_, code) => { status = code; };
  await f.service.handle({ method: 'POST', headers: { host: '127.0.0.1:4173', origin: 'https://foreign.example', 'content-type': 'application/json' } }, {}, new URL('http://127.0.0.1:4173/api/atgs/prepare'), body, json);
  assert.equal(status, 403); assert.equal(touched, false);
  await f.service.handle({ method: 'POST', headers: { host: '127.0.0.1:4173', 'content-type': 'text/plain' } }, {}, new URL('http://127.0.0.1:4173/api/atgs/prepare'), body, json);
  assert.equal(status, 415); assert.equal(touched, false);
});

test('brief Windows sharing violations do not lose saved subject selections', t => {
  const f = fixture(t), rename = fs.renameSync; let failures = 0;
  fs.renameSync = (from, to) => {
    if (to === path.join(f.directory, 'prompts.json') && failures++ < 2) throw Object.assign(new Error('sharing violation'), { code: 'EPERM' });
    return rename(from, to);
  };
  try { f.service.savePrompts(f.id, f.prompts); } finally { fs.renameSync = rename; }
  assert.deepEqual(f.service.detail(f.id).prompts, f.prompts);
});
