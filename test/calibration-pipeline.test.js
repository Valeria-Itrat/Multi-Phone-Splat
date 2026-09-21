const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const vm = require('node:vm');

const { CalibrationPipeline, STAGES, buildCalibrationSummary, outputPaths } = require('../lib/calibration-pipeline');
const { summarizeStageReport } = require('../lib/calibration-stage-results');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'calibration-pipeline-test-'));
  t.after(() => {
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const session = { id: 'charuco-test', directory, sessionPath: path.join(directory, 'session.json'),
    board: { squareLengthM: 0.03 }, cameras: [{ id: 'cam-1' }], poses: [{ index: 1 }] };
  fs.writeFileSync(session.sessionPath, JSON.stringify(session));
  const reports = {
    audit: { cameras: { 'cam-1': { status: 'audited', views: 20, sensorCornerHullFraction: 0.6 } } },
    diagnoseK1: { cameras: { 'cam-1': { views: 20 } } },
    filterK1: { cameras: { 'cam-1': { inputViews: 20, acceptedViews: [{ poseIndex: 1 }], rejectedViews: [], reviewViews: [] } } },
    exportSelection: { cameras: { 'cam-1': { accepted: [{ poseIndex: 1 }], rejected: [], review: [] } } },
    intrinsics: { cameras: { 'cam-1': { solved: true, status: 'ready', validViews: 20, rmsReprojectionErrorPx: 0.4 } } },
    extrinsics: { referenceCameraId: 'cam-1', connected: true, cameras: { 'cam-1': { solved: true, status: 'ready' } } }
  };
  const calls = [];
  const pipeline = new CalibrationPipeline({ workspaceRoot: path.resolve(__dirname, '..'), pythonExecutable: process.execPath,
    runProcess: async (_python, args) => {
      const stageId = Object.keys(pipeline.scripts).find(id => pipeline.scripts[id] === args[0]);
      calls.push(stageId);
      const output = args[args.indexOf('--output') + 1];
      fs.writeFileSync(output, JSON.stringify({ sessionId: session.id, ...reports[stageId] }));
    }
  });
  return { session, pipeline, calls, reports, paths: outputPaths(directory) };
}

test('calibration pipeline builds a cam-1 summary for reconstruction', () => {
  const session = { id:'charuco-test', cameras:[{ id:'cam-1' }, { id:'cam-2' }] };
  const paths = outputPaths(path.resolve('captures', 'calibration', session.id));
  const intrinsics = { cameras:{
    'cam-1':{ solved:true, status:'ready', validViews:20, rmsReprojectionErrorPx:0.4 },
    'cam-2':{ solved:true, status:'ready', validViews:18, rmsReprojectionErrorPx:0.6 }
  } };
  const extrinsics = {
    connected:true,
    cameras:{ 'cam-1':{ solved:true, status:'ready' }, 'cam-2':{ solved:true, status:'ready' } },
    boardPoseQuality:[
      { cameraId:'cam-2', accepted:true },
      { cameraId:'cam-2', accepted:false }
    ]
  };
  const selection = { cameras:{ 'cam-1':{ rejected:[] }, 'cam-2':{ rejected:[{ poseIndex:3 }] } } };
  const summary = buildCalibrationSummary(session, paths, intrinsics, extrinsics, selection, 'cam-1');
  assert.equal(summary.status, 'ready');
  assert.equal(summary.coordinateFrame, 'camera:cam-1');
  assert.equal(summary.poseConvention, 'cameraFromReferenceCamera');
  assert.equal(summary.intrinsicsSolved, 2);
  assert.equal(summary.extrinsicsSolved, 2);
  assert.equal(summary.cameraQuality['cam-2'].rejectedIntrinsicViews, 1);
  assert.equal(summary.cameraQuality['cam-2'].acceptedBoardPoses, 1);
  assert.equal(summary.outputs.extrinsics, paths.extrinsics);
});

test('calibration summary stays provisional when a camera is unsolved', () => {
  const session = { id:'charuco-test', cameras:[{ id:'cam-1' }, { id:'cam-2' }] };
  const paths = outputPaths(path.resolve('captures', 'calibration', session.id));
  const intrinsics = { cameras:{ 'cam-1':{ solved:true }, 'cam-2':{ solved:false } } };
  const extrinsics = { connected:false, cameras:{ 'cam-1':{ solved:true }, 'cam-2':{ solved:false } } };
  const summary = buildCalibrationSummary(session, paths, intrinsics, extrinsics, { cameras:{} }, 'cam-1');
  assert.equal(summary.status, 'provisional');
  assert.equal(summary.intrinsicsSolved, 1);
  assert.equal(summary.extrinsicsSolved, 1);
});

test('step mode runs exactly one stage and resumes persisted progress in order', async t => {
  const { session, pipeline, calls, paths } = fixture(t);
  for (let i = 0; i < STAGES.length; i++) {
    const resumed = new CalibrationPipeline({ workspaceRoot: pipeline.workspaceRoot, pythonExecutable: process.execPath, runProcess: pipeline.runProcess });
    const result = await resumed.run({ session, executionMode: 'step', stageId: STAGES[i].id });
    assert.deepEqual(calls, STAGES.slice(0, i + 1).map(stage => stage.id));
    const progress = resumed.getProgress(session);
    assert.equal(progress.state, i === 5 ? 'complete' : 'paused');
    assert.equal(progress.stages[i].state, 'complete');
    assert.equal(progress.stages[i].result.rows[0][0], 'cam-1');
    assert.equal(fs.existsSync(paths.summary), i === 5);
    assert.equal(result?.status ?? null, i === 5 ? 'ready' : null);
  }
});

test('automatic mode runs all stages and produces the same summary as step mode', async t => {
  const automatic = fixture(t);
  const stepped = fixture(t);
  const phases = [];
  const autoSummary = await automatic.pipeline.run({ session: automatic.session, onPhase: phase => phases.push(phase) });
  let stepSummary;
  for (const stage of STAGES) stepSummary = await stepped.pipeline.run({ session: stepped.session, executionMode: 'step', stageId: stage.id });
  assert.deepEqual(automatic.calls, STAGES.map(stage => stage.id));
  assert.equal(phases.length, 6);
  assert.deepEqual(autoSummary.cameraQuality, stepSummary.cameraQuality);
  assert.equal(autoSummary.status, stepSummary.status);
  assert.equal(automatic.pipeline.getProgress(automatic.session).state, 'complete');
});

test('automatic mode completes only the remaining stages after manual review', async t => {
  const { session, pipeline, calls } = fixture(t);
  await pipeline.run({ session, executionMode: 'step' });
  await pipeline.run({ session, executionMode: 'step' });
  await pipeline.run({ session, executionMode: 'all' });
  assert.deepEqual(calls, STAGES.map(stage => stage.id));
});

test('a failure stops automatic execution and retry preserves earlier results', async t => {
  const { session, pipeline, calls } = fixture(t);
  const original = pipeline.runProcess;
  pipeline.runProcess = async (...args) => {
    if (args[1][0] === pipeline.scripts.filterK1) throw Object.assign(new Error('filter failed'), { stderr: 'Details\nBad observations' });
    return original(...args);
  };
  await assert.rejects(pipeline.run({ session }), /filter failed/);
  const failed = pipeline.getProgress(session);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.stages[2].state, 'failed');
  assert.match(failed.failure, /Bad observations/);
  assert.deepEqual(calls, ['audit', 'diagnoseK1']);
  pipeline.runProcess = original;
  await pipeline.run({ session, executionMode: 'step', stageId: 'filterK1' });
  assert.deepEqual(calls, ['audit', 'diagnoseK1', 'filterK1']);
  assert.equal(pipeline.getProgress(session).state, 'paused');
});

test('restart invalidates downstream reports even if old output files exist', async t => {
  const { session, pipeline, calls } = fixture(t);
  await pipeline.run({ session });
  await pipeline.run({ session, executionMode: 'step', restart: true, stageId: 'audit' });
  assert.equal(calls.at(-1), 'audit');
  assert.deepEqual(pipeline.getProgress(session).stages.map(stage => stage.state), ['complete', 'pending', 'pending', 'pending', 'pending', 'pending']);
  assert.throws(() => pipeline.readStageReport(session, 'intrinsics'), /Complete this calibration stage/);
});

test('new poses invalidate saved progress but solver bookkeeping does not', async t => {
  const { session, pipeline } = fixture(t);
  await pipeline.run({ session, executionMode: 'step' });
  fs.writeFileSync(session.sessionPath, JSON.stringify({ ...session, needsResolve: false, solvedAt: 'later' }));
  assert.equal(pipeline.getProgress(session).state, 'paused');
  fs.writeFileSync(session.sessionPath, JSON.stringify({ ...session, poses: [...session.poses, { index: 2 }] }));
  assert.equal(pipeline.getProgress(session).invalidated, true);
  assert.equal(pipeline.getProgress(session).stages[0].state, 'pending');
});

test('missing outputs and changed parameters invalidate saved progress', async t => {
  const { session, pipeline, paths } = fixture(t);
  await pipeline.run({ session, executionMode: 'step' });
  pipeline.parameters.minCorners += 1;
  assert.equal(pipeline.getProgress(session).invalidated, true);
  pipeline.parameters.minCorners -= 1;
  fs.unlinkSync(paths.audit);
  assert.equal(pipeline.getProgress(session).invalidated, true);
});

test('interrupted stage is retryable after a server restart', async t => {
  const { session, pipeline, paths } = fixture(t);
  await pipeline.run({ session, executionMode: 'step' });
  const progress = pipeline.getProgress(session);
  progress.state = 'running';
  progress.stages[1].state = 'running';
  fs.writeFileSync(paths.progress, JSON.stringify(progress));
  assert.equal(pipeline.getProgress(session).state, 'failed');
  await pipeline.run({ session, executionMode: 'step', stageId: 'diagnoseK1' });
  assert.equal(pipeline.getProgress(session).stages[1].state, 'complete');
});

test('interruption during final summary creation retries the final stage', async t => {
  const { session, pipeline, paths, calls } = fixture(t);
  await pipeline.run({ session });
  const progress = pipeline.getProgress(session);
  progress.state = 'running';
  fs.writeFileSync(paths.progress, JSON.stringify(progress));
  assert.equal(pipeline.getProgress(session).stages[5].state, 'failed');
  await pipeline.run({ session, executionMode: 'step', stageId: 'extrinsics' });
  assert.deepEqual(calls, [...STAGES.map(stage => stage.id), 'extrinsics']);
});

test('server solve action pauses without marking the session solved and publishes only a final summary', async t => {
  const { session, pipeline } = fixture(t);
  session.status = 'captured';
  const server = fs.readFileSync(path.resolve(__dirname, '../server.js'), 'utf8');
  const action = server.slice(server.indexOf('function runCalibrationSolve('), server.indexOf('\nasync function colorFleetState('));
  const marked = [];
  const api = vm.runInNewContext(`let calibrationJob = {state:'idle'}; ${action}; ({runCalibrationSolve, getJob: () => calibrationJob})`, {
    calibrationPipeline: pipeline, calibrationSessionById: () => session,
    job: { state: 'idle' }, captureService: { running: false }, ROOT: pipeline.workspaceRoot,
    config: { outputRoot: 'captures' }, markCharucoSessionSolved: (...args) => marked.push(args)
  });
  const running = api.runCalibrationSolve({ sessionId: session.id, executionMode: 'step' });
  assert.equal(running.state, 'running');
  assert.throws(() => api.runCalibrationSolve({ sessionId: session.id }), /already running/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(api.getJob().state, 'paused');
  assert.equal(api.getJob().result, null);
  assert.equal(marked.length, 0);
  api.runCalibrationSolve({ sessionId: session.id, executionMode: 'all' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(api.getJob().state, 'complete');
  assert.equal(api.getJob().result.status, 'ready');
  assert.equal(marked.length, 1);
});

test('rejects concurrent runs, skipped stages, stale clicks, and invalid modes', async t => {
  const { session, pipeline, calls } = fixture(t);
  await assert.rejects(pipeline.run({ session, executionMode: 'unknown' }), /Choose all or step/);
  await assert.rejects(pipeline.run({ session, stageId: 'intrinsics' }), /progress changed/);
  const original = pipeline.runProcess;
  pipeline.runProcess = async (...args) => {
    await assert.rejects(pipeline.run({ session }), /already running/);
    return original(...args);
  };
  await pipeline.run({ session, executionMode: 'step', stageId: 'audit' });
  await assert.rejects(pipeline.run({ session, executionMode: 'step', stageId: 'audit' }), /progress changed/);
  assert.deepEqual(calls, ['audit']);
});

test('reports are available only for completed stages of the selected session', async t => {
  const { session, pipeline } = fixture(t);
  assert.throws(() => pipeline.readStageReport(session, '../session'), /Complete/);
  assert.throws(() => pipeline.readStageReport(session, 'audit'), /Complete/);
  await pipeline.run({ session, executionMode: 'step' });
  assert.equal(pipeline.readStageReport(session, 'audit').cameras['cam-1'].views, 20);
});

test('stage summaries show actual geometry and rejection metrics without inventing missing values', () => {
  const audit = summarizeStageReport('audit', { cameras: { 'cam-1': { status: 'insufficient_views', views: 2 } } });
  assert.deepEqual(audit.rows[0], ['cam-1', 'insufficient_views', 2, '-', '-', '-', '-']);
  const filtering = summarizeStageReport('filterK1', { cameras: { 'cam-1': {
    inputViews: 20, acceptedViews: [1, 2], reviewViews: [3], rejectedViews: [],
    before: { rmsPx: 0.8 }, after: { rmsPx: 0.6 }, stabilityGate: { accepted: false }
  } } });
  assert.deepEqual(filtering.rows[0], ['cam-1', 20, 2, 1, 0, '0.800 px', '0.600 px', 'Filtering rolled back']);
  const selection = summarizeStageReport('exportSelection', { cameras: { 'cam-1': {
    accepted: [1], review: [{ poseIndex: 3 }], rejected: [{ poseIndex: 7 }]
  } } });
  assert.deepEqual(selection.rows[0], ['cam-1', 1, 1, 1, '7', '3']);
  assert.match(selection.note, /Only accepted observations enter the solver/);
});
