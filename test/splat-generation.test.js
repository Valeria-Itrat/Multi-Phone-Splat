const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const os = require('node:os');
const crypto = require('node:crypto');
const { generationSelection, reserveGenerationRun, trainingPreviewCamera } = require('../lib/splat-generation');
const { writeGenerationCalibration } = require('../lib/unity-calibration-profiles');

const cameraIds = ['cam-1', 'cam-2', 'cam-3', 'cam-10'];
const session = { cameraIds, frames: [{ index: 7, cameraIds }, { index: 8, cameraIds }] };

test('3DGS preview starts at a captured camera and looks forward at the scene depth', () => {
  const camera = { position: [1, 2, 3], rotation: [[0, 0, 1], [0, 1, 0], [-1, 0, 0]], width: 640, height: 360, fx: 450, fy: 460 };
  const preview = trainingPreviewCamera(camera, 2.5);
  assert.deepEqual(preview.position, [1, 2, 3]);
  assert.deepEqual(preview.target, [3.5, 2, 3]);
  assert.ok(preview.horizontalFov > preview.verticalFov);
  assert.deepEqual(trainingPreviewCamera(camera, null).target, [2, 2, 3]);
  for (const invalid of [null, {}, { ...camera, fx: 0 }, { ...camera, position: [NaN, 0, 1] }, { ...camera, rotation: [] }]) {
    assert.equal(trainingPreviewCamera(invalid), null);
  }
});

test('review does not offer a failed or rejected 3DGS run as a trained scene', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'splat-review-quality-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const context = vm.createContext({ fs, path, dynamic4dRoot: () => root,
    isWithin: (parent, child) => !path.relative(parent, child).startsWith('..'),
    readJsonFile: file => JSON.parse(fs.readFileSync(file, 'utf8')) });
  vm.runInContext(source.slice(source.indexOf('function dynamic4dRuns()'), source.indexOf('function dynamic4dRun(runId)')), context);
  for (const [id, state, reportState] of [['good', 'complete', 'complete'], ['failed', 'failed', 'complete'], ['rejected', 'complete', 'rejected'], ['missing', 'failed', null]]) {
    const dir = path.join(root, id), training = path.join(dir, 'official-3dgs/training');
    fs.mkdirSync(training, { recursive: true });
    fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ status: state, runId: id }));
    if (reportState) fs.writeFileSync(path.join(training, '3dgs-report.json'), JSON.stringify({ status: reportState }));
  }
  const runs = vm.runInContext('dynamic4dRuns()', context);
  assert.deepEqual(Array.from(runs.filter(run => run.has3dgs), run => run.runId), ['good']);
  assert.equal(runs.length, 4);
});

test('repeat training reserves separate folders even when time and random IDs collide', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'splat-runs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tokens = ['aaaaaaaa', 'aaaaaaaa', 'bbbbbbbb'];
  t.mock.method(crypto, 'randomBytes', () => Buffer.from(tokens.shift() || 'aaaaaaaa', 'hex'));
  const selection = { trainingModel: '4dgs', poseSource: 'colmap', frameIndex: null, cameraIds };
  const create = () => reserveGenerationRun(root, selection, 'phase-aligned-90f-20260715-20260812T165555Z', '2026-09-16T03:12:00.123Z');
  const first = create();
  const artifact = path.join(first.directory, 'point_cloud.ply');
  fs.writeFileSync(artifact, 'existing trained splat');
  const second = create();
  assert.notEqual(first.runId, second.runId);
  assert.notEqual(first.runLabel, second.runLabel);
  assert.match(first.runId, /^20260916T031200Z_4dgs_colmap_all_c4_20260812T165555Z_/);
  assert.equal(fs.readFileSync(artifact, 'utf8'), 'existing trained splat');
  assert.deepEqual(fs.readdirSync(second.directory), []);
  assert.throws(create, /unique splat output folder/);
  assert.equal(fs.readFileSync(artifact, 'utf8'), 'existing trained splat');
});

test('single-frame calibrated run names stay inside the output root with arbitrary dataset names', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'splat-runs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = reserveGenerationRun(root, { trainingModel: '3dgs', poseSource: 'calibration', frameIndex: 8, cameraIds }, '../../CON:<test>/dataset');
  assert.equal(path.dirname(run.directory), root);
  assert.match(run.runId, /_3dgs_calibration_f8_c4_/);
  assert.doesNotMatch(run.runId, /[<>:"/\\|?*]/);
  assert.ok(run.runId.length < 100);
});
test('3DGS validates the exact frame; 4DGS always clears any stale single-frame selection', () => {
  const request = { trainingModel: '3dgs', poseSource: 'colmap', frameIndex: 8, calibrationSessionId: 'stale' };
  assert.deepEqual(generationSelection(request, session), { trainingModel: '3dgs', poseSource: 'colmap', frameIndex: 8, calibrationSessionId: null, cameraIds, downscale: 4 });
  for (const frameIndex of [null, '', undefined, 8.5, 0, 99]) assert.throws(() => generationSelection({ ...request, frameIndex }, session), /frame/i);
  assert.equal(generationSelection({ ...request, trainingModel: '4dgs' }, session).frameIndex, null);
  assert.throws(() => generationSelection({ ...request, trainingModel: '4dgs' }, { frames: [{ index: 7 }] }), /two frames/);
  assert.throws(() => generationSelection({ ...request, poseSource: 'unknown' }, session), /COLMAP/);
  assert.throws(() => generationSelection({ ...request, trainingModel: 'unknown' }, session), /3DGS/);
});

test('camera selection validates dataset membership and enough views in every included frame', () => {
  const request = { trainingModel: '4dgs', poseSource: 'colmap', cameraIds: ['cam-10', 'cam-1', 'cam-2'] };
  assert.deepEqual(generationSelection(request, session).cameraIds, ['cam-1', 'cam-2', 'cam-10']);
  for (const cameraIds of [[], ['cam-1', 'cam-2'], ['cam-1', 'cam-1', 'cam-2'], null, 'cam-1', ['cam-1', 'cam-2', 'unknown']]) {
    assert.throws(() => generationSelection({ ...request, cameraIds }, session), /cameras/);
  }
  const partial = { ...session, frames: [session.frames[0], { index: 8, cameraIds: ['cam-1', 'cam-2', 'cam-3'] }] };
  assert.throws(() => generationSelection(request, partial), /Frame 8/);
  assert.equal(generationSelection({ ...request, trainingModel: '3dgs', frameIndex: 7 }, partial).frameIndex, 7);
});

test('resolution accepts supported reductions and rejects invalid requests', () => {
  const request = { trainingModel: '4dgs', poseSource: 'calibration' };
  for (const downscale of [1, 2, 3, 4, '3']) {
    assert.equal(generationSelection({ ...request, downscale }, session).downscale, Number(downscale));
  }
  for (const downscale of [null, '', 0, 5, -1, 1.5, true, 'native', []]) {
    assert.throws(() => generationSelection({ ...request, downscale }, session), /resolution/);
  }
});

function dashboard() {
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
  const elements = new Map([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [`#${id}`, {
    value: '', innerHTML: '', textContent: '', disabled: false, hidden: false
  }]));
  const context = vm.createContext({ window: {}, document: {
    querySelector: selector => elements.get(selector), querySelectorAll: () => []
  }, localStorage: { getItem: () => null }, setTimeout: () => {}, console });
  vm.runInContext(app.slice(0, app.lastIndexOf('\nboot().catch')), context);
  const run = code => vm.runInContext(code, context);
  const el = id => elements.get(`#${id}`);
  el('dynamic4dDynamicSession').value = 'dataset';
  el('splatTrainingModel').value = '3dgs';
  el('splatGeometrySource').value = 'colmap';
  el('splatTrainingFrame').value = '7';
  el('splatImageDownscale').value = '4';
  run(`dynamic4dData = { generationApiVersion: 3, sessions: [{ session: 'dataset', frameCount: 2, ...${JSON.stringify(session)} }], runs: [] }; job = { state: 'idle' };`);
  return { run, el, context };
}

test('model and geometry controls conditionally show frame and profile without blocking COLMAP', () => {
  const { run, el } = dashboard();
  run('updateDynamic4dRunActions()');
  assert.equal(el('splatCalibrationField').hidden, true);
  assert.equal(el('splatTrainingFrameField').hidden, false);
  assert.equal(el('trainDynamic4d').disabled, false);
  el('splatGeometrySource').value = 'calibration';
  run('updateDynamic4dRunActions()');
  assert.equal(el('splatCalibrationField').hidden, false);
  assert.equal(el('trainDynamic4d').disabled, true);
  run('dynamic4dData.calibrationProfiles = [{ id: "profile", cameraIds: ["cam-1", "cam-2", "cam-3"] }]');
  el('dynamic4dCalibration').value = 'profile';
  run('updateDynamic4dRunActions()');
  assert.equal(el('trainDynamic4d').disabled, true);
  assert.match(el('splatGenerationStatus').textContent, /missing cam-10/);
  run('dynamic4dData.calibrationProfiles[0].cameraIds.push("cam-10")');
  el('splatTrainingModel').value = '4dgs';
  run('updateDynamic4dRunActions()');
  assert.equal(el('splatTrainingFrameField').hidden, true);
  assert.equal(el('trainDynamic4d').disabled, false);
  const request = JSON.parse(run('JSON.stringify(dynamic4dRequest())'));
  assert.deepEqual(request, { command: 'train', dynamicSession: 'dataset', poseSource: 'calibration',
    trainingModel: '4dgs', calibrationSessionId: 'profile', frameIndex: null, cameraIds, downscale: 4 });
});

test('resolution reaches requests and distinguishes runs made at other sizes', () => {
  const { run, el } = dashboard();
  run(`dynamic4dData.runs = [{ command: 'train', dynamicSession: 'dataset', trainingModel: '3dgs', poseSource: 'colmap', frameIndex: 7, status: 'failed', failure: 'old 1/4 failure' }]; updateDynamic4dRunActions();`);
  assert.equal(el('dynamic4dState').textContent, 'FAILED');
  el('splatImageDownscale').value = '3';
  run('updateDynamic4dRunActions()');
  assert.equal(el('dynamic4dState').textContent, 'READY');
  assert.equal(run('dynamic4dRequest().downscale'), 3);
  assert.match(el('splatResolutionHint').textContent, /640 × 360/);
  run('job.state = "running"; updateDynamic4dRunActions()');
  assert.equal(el('splatImageDownscale').disabled, true);
  run('job.state = "idle"; dynamic4dData.generationApiVersion = 2; updateDynamic4dRunActions()');
  assert.equal(el('trainDynamic4d').disabled, true);
});

test('loading, calibration execution and a pending training request lock the action', () => {
  const { run, el } = dashboard();
  for (const state of ['splatDatasetLoading = true', 'splatGenerationPending = true', 'calibrationData.job.state = "running"']) {
    run('splatDatasetLoading = false; splatGenerationPending = false; calibrationData.job.state = "idle";');
    run(`${state}; updateDynamic4dRunActions()`);
    assert.equal(el('trainDynamic4d').disabled, true);
  }
  run('calibrationData.job.state = "idle"; dynamic4dData.sessions[0].frames = [dynamic4dData.sessions[0].frames[0]];');
  el('splatTrainingModel').value = '4dgs';
  run('updateDynamic4dRunActions()');
  assert.equal(el('trainDynamic4d').disabled, true);
  assert.match(el('splatGenerationStatus').textContent, /at least two/);
});

test('camera checkboxes persist per dataset, reach requests and distinguish previous runs', () => {
  const { run, el, context } = dashboard();
  const stored = new Map();
  context.localStorage = { getItem: key => stored.get(key) || null, setItem: (key, value) => stored.set(key, value) };
  run('renderGenerationCameras()');
  assert.match(el('splatGenerationCameraChoices').innerHTML, /value="cam-3" checked/);
  run(`dynamic4dData.runs = [{ command: 'train', dynamicSession: 'dataset', trainingModel: '3dgs', poseSource: 'colmap', frameIndex: 7, status: 'failed', failure: 'old full-rig failure' }];`);
  run('updateDynamic4dRunActions()');
  assert.equal(el('dynamic4dState').textContent, 'FAILED');
  run(`setGenerationCameras(['cam-1', 'cam-2', 'cam-10']); renderGenerationCameras();`);
  assert.doesNotMatch(el('splatGenerationCameraChoices').innerHTML, /value="cam-3" checked/);
  assert.equal(el('splatCameraCount').textContent, '3 / 4 selected');
  assert.equal(el('dynamic4dState').textContent, 'READY');
  assert.deepEqual(JSON.parse(run('JSON.stringify(dynamic4dRequest().cameraIds)')), ['cam-1', 'cam-2', 'cam-10']);
  run(`splatCameraSelections.clear(); renderGenerationCameras();`);
  assert.deepEqual(JSON.parse(run('JSON.stringify(selectedGenerationCameras())')), ['cam-1', 'cam-2', 'cam-10']);
  run(`dynamic4dData.sessions.push({ ...dynamic4dData.sessions[0], session: 'other' });`);
  el('dynamic4dDynamicSession').value = 'other';
  assert.deepEqual(JSON.parse(run('JSON.stringify(selectedGenerationCameras())')), cameraIds);
  run(`setGenerationCameras([]); splatCameraSelections.clear(); updateDynamic4dRunActions();`);
  assert.equal(el('trainDynamic4d').disabled, true);
  assert.match(el('splatGenerationStatus').textContent, /at least three/);
  assert.deepEqual(JSON.parse(run('JSON.stringify(selectedGenerationCameras())')), []);
});

test('failed frame loading clears stale frames and prevents training', async () => {
  const { run, el, context } = dashboard();
  context.fetch = async () => { throw new Error('offline'); };
  el('toast').classList = { add() {}, remove() {} };
  await run('loadGenerationFrames()');
  assert.equal(run('selectedGenerationDataset().frames.length'), 0);
  assert.equal(el('trainDynamic4d').disabled, true);
});

test('an old server cannot route a COLMAP training request to its ChArUco-only handler', async () => {
  const { run, el, context } = dashboard();
  let requests = 0;
  context.fetch = async () => { requests++; throw new Error('No request should be sent'); };
  run('delete dynamic4dData.generationApiVersion; updateDynamic4dRunActions();');
  assert.equal(el('trainDynamic4d').disabled, true);
  assert.match(el('splatGenerationStatus').textContent, /Restart the server/);
  await run('runDynamic4d()');
  assert.equal(requests, 0);
});

test('review distinguishes repeated reconstructions of the same dataset, including older runs', async () => {
  const { run, el, context } = dashboard();
  context.colmapInitializationLabel = require('../public/colmap-metadata').colmapInitializationLabel;
  const sessions = ['official-3dgs', 'dynamic4d-model', 'colmap-diagnostic'].flatMap(kind => [0, 1].map(index => ({
    kind, session: `${kind}:${index}`, label: `${kind} / SAME SETTINGS / dataset`, sourceSession: 'dataset',
    initializationBackend: 'pycolmap/reused-sfm-reconstruction', available: 1, total: 1,
    createdAt: `2026-09-16T03:12:0${index}.000Z`,
    ...(kind === 'official-3dgs' ? { runLabel: `2026-09-16T03:12:00.000Z / token-${index}` } : {})
  })));
  context.fetch = async () => ({ ok: true, json: async () => ({ sessions, defaultSession: sessions[0].session }) });
  run('loadPlaybackSession = async () => {};');
  await run('refreshPlaybackSessions()');
  const labels = JSON.parse(run('JSON.stringify(playbackSessions.map(item => item.label))'));
  assert.equal(new Set(labels).size, sessions.length);
  for (const label of labels) assert.match(label, / \/ RUN 2026-09-16T03:12:/);
  assert.match(el('splatSession').innerHTML, /token-0/);
  assert.match(el('splatSession').innerHTML, /COLMAP SFM RECONSTRUCTION/);
});

test('COLMAP bypasses calibration lookup while a chosen profile gets resolved paths in its run', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'splat-run-action-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const start = server.indexOf('function runSplatGeneration(');
  const end = server.indexOf('\nfunction ', start + 1);
  const action = server.slice(start, end);
  const { EventEmitter } = require('node:events');
  for (const poseSource of ['colmap', 'calibration']) {
    const writes = new Map();
    let lookups = 0;
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    const context = vm.createContext({ fs: { existsSync: () => true, mkdirSync() {}, writeFileSync: (file, data) => writes.set(file, JSON.parse(data)) },
      path, generationSelection, reserveGenerationRun, ROOT: path.resolve(__dirname, '..'), CALIBRATION_PYTHON: 'utility-python', DYNAMIC4D_SCRIPT: 'pipeline.py',
      config: { official3dgsRoot: 'official-repo', official3dgsPython: 'official-python' }, DEFAULTS: {},
      resolveSplatInput: () => ({ session: { ...session, session: 'dataset' }, sessionPath: 'dataset-dir' }),
      writeGenerationCalibration,
      generationCalibrationProfile: () => { lookups++; return { cameraIds, summary: { outputs: { intrinsics: 'resolved-intrinsics', extrinsics: 'resolved-extrinsics' } } }; },
      dynamic4dRoot: () => root, createJob: () => ({}), addLog() {}, spawn: () => child,
      captureService: { running: false }, calibrationJob: { state: 'idle' }
    });
    vm.runInContext(`let job = { state: 'idle' }; let dynamic4dProcess = null; ${action}`, context);
    context.request = { dynamicSession: 'dataset', trainingModel: '3dgs', poseSource, frameIndex: 8, calibrationSessionId: 'profile', cameraIds: ['cam-1', 'cam-2', 'cam-10'], downscale: 3 };
    vm.runInContext('runSplatGeneration(request)', context);
    assert.equal(lookups, poseSource === 'calibration' ? 1 : 0);
    const config = [...writes].find(([file]) => path.basename(file) === 'config.json')[1];
    assert.equal(config.poseSource, poseSource);
    assert.equal(config.downscale, 3);
    assert.deepEqual(config.cameraIds, ['cam-1', 'cam-2', 'cam-10']);
    assert.equal(path.dirname(config.outputDirectory), root);
    assert.ok(fs.existsSync(config.outputDirectory));
    const manifest = writes.get(path.join(config.outputDirectory, 'run.json'));
    assert.equal(path.basename(config.outputDirectory), manifest.runId);
    assert.equal(manifest.dynamicSession, 'dataset');
    assert.equal(manifest.downscale, 3);
    assert.ok(manifest.runLabel);
    if (poseSource === 'colmap') assert.equal(config.calibrationSummary, null);
    else assert.equal(JSON.parse(fs.readFileSync(config.calibrationSummary)).outputs.intrinsics, 'resolved-intrinsics');
  }
});
