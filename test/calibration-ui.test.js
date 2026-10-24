const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { STAGES } = require('../lib/calibration-pipeline');

const root = path.resolve(__dirname, '..');
const app = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');

function dashboard() {
  const elements = new Map([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [`#${id}`, {
    value: '', innerHTML: '', textContent: '', disabled: false, hidden: false,
    classList: { add() {}, remove() {} }
  }]));
  const session = { id: 'charuco-test', status: 'captured', cameras: [{ id: 'cam-1' }], transferredPoses: 20,
    pipeline: { state: 'idle', stages: STAGES.map(stage => ({ ...stage, state: 'pending' })) } };
  const context = vm.createContext({ window: {}, document: {
    querySelector: selector => elements.get(selector), querySelectorAll: () => []
  }, localStorage: { getItem: () => null }, setTimeout: () => {}, session, console });
  vm.runInContext(app.slice(0, app.lastIndexOf('\nboot().catch')), context);
  vm.runInContext('calibrationData = { sessions: [session], job: { state: "idle" } }; job = { state: "idle" };', context);
  elements.get('#calibrationSessionSelect').value = session.id;
  const run = code => vm.runInContext(code, context);
  run('renderCalibrationPipeline()');
  return { context, session, run, el: id => elements.get(`#${id}`) };
}

test('automatic mode hides intermediate reports and step mode exposes ordered stages', () => {
  const { el, run } = dashboard();
  assert.equal(el('calibrationStageReview').hidden, true);
  assert.equal(el('calibrationFinalResultPanel').hidden, false);
  assert.equal(el('runCalibrationBtn').textContent, 'RUN ALL STAGES');
  el('calibrationExecutionMode').value = 'step';
  run('renderCalibrationResult()');
  assert.equal(el('calibrationStageReview').hidden, false);
  assert.equal(el('calibrationFinalResultPanel').hidden, true);
  assert.match(el('runCalibrationBtn').textContent, /RUN STAGE 1 \/ 6/);
  assert.equal((el('calibrationStages').innerHTML.match(/data-calibration-stage=/g) || []).length, 6);
});

test('manual review shows newest completed metrics and preserves a report selected by the user', () => {
  const { el, run, session } = dashboard();
  el('calibrationExecutionMode').value = 'step';
  session.pipeline.state = 'paused';
  for (const stage of session.pipeline.stages.slice(0, 2)) {
    stage.state = 'complete';
    stage.result = { columns: ['Camera', 'Views'], rows: [['cam-1', 20]], note: 'Measured values <script>' };
  }
  run('renderCalibrationResult()');
  assert.equal(el('calibrationStageTitle').textContent, 'Intrinsic stability');
  assert.match(el('calibrationStageResult').innerHTML, /20/);
  assert.match(el('calibrationStageResult').innerHTML, /&lt;script&gt;/);
  assert.match(el('calibrationStageResult').innerHTML, /stageId=diagnoseK1/);
  assert.match(el('runCalibrationBtn').textContent, /RUN STAGE 3/);
  run('calibrationReview.stageId = "audit"; renderCalibrationResult(); renderCalibrationPipeline();');
  assert.equal(el('calibrationStageTitle').textContent, 'Image geometry audit');
  el('calibrationExecutionMode').value = 'all';
  run('renderCalibrationResult()');
  assert.equal(el('runCalibrationBtn').textContent, 'RUN ALL REMAINING STAGES');
});

test('busy state blocks execution and invalid session selection updates actions immediately', () => {
  const { el, run, session } = dashboard();
  session.pipeline.state = 'running';
  run('calibrationData.job = { state: "running", sessionId: session.id, phase: "Auditing images" }; renderCalibrationResult();');
  assert.equal(el('runCalibrationBtn').disabled, true);
  assert.equal(el('calibrationSessionSelect').disabled, true);
  assert.equal(el('calibrationPhase').textContent, 'Auditing images');
  run('calibrationData.job = { state: "idle" };');
  el('calibrationSessionSelect').value = '';
  run('renderCalibrationResult()');
  assert.equal(el('runCalibrationBtn').disabled, true);
  assert.equal(el('calibrationSolveState').textContent, 'IDLE');
});

test('failed stages expose retry and a completed manual solve exposes final quality', () => {
  const { el, run, session } = dashboard();
  el('calibrationExecutionMode').value = 'step';
  session.pipeline.state = 'failed';
  session.pipeline.failure = 'Unable to detect enough corners';
  session.pipeline.stages[0].state = 'failed';
  run('renderCalibrationResult()');
  assert.match(el('runCalibrationBtn').textContent, /RETRY STAGE 1/);
  assert.equal(el('calibrationPhase').textContent, session.pipeline.failure);
  session.pipeline.state = 'complete';
  session.pipeline.stages.forEach(stage => { stage.state = 'complete'; });
  session.summary = { status: 'ready', intrinsicsSolved: 1, extrinsicsSolved: 1 };
  run('renderCalibrationResult()');
  assert.equal(el('calibrationFinalResultPanel').hidden, false);
  assert.equal(el('calibrationProfileStatus').textContent, 'READY');
  assert.equal(el('calibrationIntrinsicsCount').textContent, '1 / 1');
});

test('run sends the selected mode and next stage once, and restores controls after a request failure', async () => {
  const { el, run, context } = dashboard();
  el('calibrationExecutionMode').value = 'step';
  const requests = [];
  let release;
  context.fetch = (_url, options) => {
    requests.push(JSON.parse(options.body));
    return new Promise(resolve => { release = () => resolve({ ok: false, json: async () => ({ error: 'Workflow busy' }) }); });
  };
  const first = run('runCalibrationSolve()');
  await run('runCalibrationSolve()');
  assert.equal(el('runCalibrationBtn').disabled, true);
  assert.deepEqual(requests, [{ sessionId: 'charuco-test', executionMode: 'step', restart: false, stageId: 'audit' }]);
  release();
  await first;
  assert.equal(el('runCalibrationBtn').disabled, false);
  assert.equal(el('toast').textContent, 'Workflow busy');
});

test('pose calibration checks selected camera intrinsic coverage and blocks overlapping workflows', () => {
  const { run, el } = dashboard();
  run(`cfg = { phones: [{ id: 'cam-1', ip: 'host-1' }, { id: 'cam-2', ip: 'host-2' }] };
    poseCalibrationData = { profiles: [{ id: 'saved', label: 'Saved intrinsics', cameraIds: ['cam-1', 'cam-2'] }], sessions: [], job: { state: 'idle' } };`);
  el('poseIntrinsicProfile').value = 'saved';
  run('renderPoseCalibration()');
  assert.equal(el('capturePoseCalibrationBtn').disabled, false);
  assert.match(el('poseIntrinsicCoverage').textContent, /2 selected cameras/);
  run("cfg.phones.push({ id: 'cam-3', ip: 'host-3' }); renderPoseCalibration();");
  assert.equal(el('capturePoseCalibrationBtn').disabled, true);
  assert.match(el('poseIntrinsicCoverage').textContent, /Missing intrinsics for: cam-3/);
  run("cfg.phones.pop(); poseCalibrationData.job.state = 'running'; renderPoseCalibration();");
  assert.equal(el('capturePoseCalibrationBtn').disabled, true);
  assert.equal(el('poseTagSize').disabled, true);
  run("poseCalibrationData.job.state = 'idle'; job.state = 'running'; renderPoseCalibration();");
  assert.equal(el('capturePoseCalibrationBtn').disabled, true);
});

test('pose results retain run selection and expose geometry failures instead of claiming readiness', () => {
  const { run, el } = dashboard();
  run(`poseCalibrationData.sessions = [{ id: 'pose-test', status: 'complete', result: { status: 'needs_review', tagCount: 2, extrinsicsSolved: 1, coordinateFrame: 'apriltag:7', cameraQuality: {
    'cam-1': { solved: true, status: 'ready', detectedTagIds: [7, 8], acceptedTagIds: [7, 8], sharedTagIds: [7], rmsReprojectionErrorPx: .42, previewFile: 'camera-001.jpg' },
    'cam-2': { solved: false, status: 'disconnected', detectedTagIds: [9], acceptedTagIds: [], sharedTagIds: [], rmsReprojectionErrorPx: null }
  } } }];`);
  el('poseCalibrationSession').value = 'pose-test';
  run('renderPoseCalibration()');
  assert.equal(el('poseCalibrationQuality').textContent, 'NEEDS REVIEW');
  assert.match(el('poseCameraQuality').innerHTML, /No tag path to the reference/);
  assert.match(el('poseCameraQuality').innerHTML, /0.420/);
  assert.match(el('poseCalibrationSummary').textContent, /1 \/ 2 cameras/);
  assert.match(el('poseCalibrationPreviews').innerHTML, /cameraId=cam-1/);
  assert.match(el('poseCalibrationReport').innerHTML, /sessionId=pose-test/);
  run("poseCalibrationData.sessions.unshift({ id: 'newer', status: 'failed', failure: 'Transfer failed' }); renderPoseCalibration();");
  assert.equal(el('poseCalibrationSession').value, 'pose-test');
});
