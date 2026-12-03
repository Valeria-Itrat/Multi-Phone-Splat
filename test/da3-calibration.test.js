const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { listSplatCalibrationProfiles } = require('../lib/splat-calibration-profiles');
const { writeDa3Calibration } = require('../lib/da3-calibration');
const { CameraScopeCaptureService } = require('../lib/camerascope-capture');

test('web DA3 generation regenerates existing frames with the requested calibration', async () => {
  let command;
  await CameraScopeCaptureService.prototype.compute.call({ root: 'workspace', stage() {}, log() {},
    runCommand: async (executable, args) => { command = { executable, args }; }
  }, { calibrationSummary: 'selected-snapshot.json', frameSession: 'capture', cameraIds: ['cam-2', 'cam-3'] });
  assert.equal(command.executable, 'powershell.exe');
  assert(command.args.includes('-OverwriteDa3'));
  assert.equal(command.args[command.args.indexOf('-CalibrationSummary') + 1], 'selected-snapshot.json');
  assert.equal(command.args[command.args.indexOf('-Da3CameraIds') + 1], 'cam-2,cam-3');
});

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'da3-calibration-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calibrationRoot = path.join(root, 'calibration');
  const write = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(data)); };
  const cameraIds = ['cam-2', 'cam-3'];
  const intrinsics = { cameras: Object.fromEntries(cameraIds.map(id => [id, { solved: true, imageSize: [100, 80],
    cameraMatrix: [[60,0,50],[0,60,40],[0,0,1]], distortionCoefficients: [0.02,0,0,0,0] }])) };
  for (const name of ['charuco', 'apriltag']) {
    const tag = name === 'apriltag';
    const directory = path.join(calibrationRoot, name);
    const output = path.join(directory, 'analysis', tag ? 'apriltag-poses' : 'calibration-k1-filtered');
    write(path.join(directory, 'session.json'), { id: name, type: tag ? 'apriltag-pose-calibration' : 'charuco',
      status: tag ? 'complete' : 'captured', createdAt: tag ? '2026-11-18' : '2026-11-17' });
    const frame = { coordinateFrame: tag ? 'apriltag:4' : 'camera:cam-2', poseConvention: tag ? 'cameraFromReferenceTag' : 'cameraFromReferenceCamera' };
    write(path.join(output, 'intrinsics.json'), intrinsics);
    write(path.join(output, 'extrinsics.json'), { ...frame, cameras: Object.fromEntries(cameraIds.map((id, i) => [id,
      { solved: true, matrix4x4: [[1,0,0,tag ? i + 5 : i],[0,1,0,0],[0,0,1,0],[0,0,0,1]] }])) });
    write(path.join(output, 'calibration-summary.json'), { status: 'ready', ...frame, referenceTagMapped: tag,
      outputs: { intrinsics: 'intrinsics.json', extrinsics: 'extrinsics.json' } });
  }
  return { root, calibrationRoot, write, cameraIds, intrinsics };
}

function serverContext(f) {
  const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const functions = ['generationCalibrationProfiles', 'generationCalibrationProfile', 'calibrationState', 'runWorkflow'].map(name => {
    const start = server.indexOf(`function ${name}(`);
    return server.slice(start, server.indexOf('\nfunction ', start + 1));
  }).join('\n');
  const calls = [];
  const context = vm.createContext({ fs, path, ROOT: f.root, DEFAULTS: {}, config: { outputRoot: f.root, participantPreview: { enabled: false } },
    listSplatCalibrationProfiles, writeDa3Calibration,
    calibrationSessionRoot: () => f.calibrationRoot, calibrationPipeline: { getProgress: () => ({}) },
    isUnityOutput: () => false, calibrationSessions: () => [], calibrationJob: { state: 'idle' },
    resolveSplatInput: () => ({ session: { session: 'capture', cameraIds: f.cameraIds }, sessionPath: 'frames/capture', frameFolder: null }),
    captureService: { running: false, run: (mode, overrides) => { calls.push({ mode, overrides }); return new Promise(() => {}); } },
    createJob: () => ({ state: 'running' }),
  });
  vm.runInContext(`let job = { state: 'idle' }; ${functions}`, context);
  return { context, calls, run: code => vm.runInContext(code, context) };
}

test('DA3 discovers two-camera ChArUco and AprilTag profiles without original captures', t => {
  const f = fixture(t);
  const { run } = serverContext(f);
  const profiles = JSON.parse(run('JSON.stringify(calibrationState().da3Profiles)'));
  assert.equal(profiles.length, 2);
  assert.deepEqual(profiles.map(p => p.coordinateFrame), ['apriltag:4', 'camera:cam-2']);
  assert.deepEqual(profiles[0].cameraIds, f.cameraIds);
  assert.equal(listSplatCalibrationProfiles(f.calibrationRoot).length, 0, '3DGS retains its three-camera minimum');
  const tagSession = path.join(f.calibrationRoot, 'apriltag/session.json');
  f.write(tagSession, { type: 'apriltag-pose-calibration', status: 'running' });
  assert.equal(run('calibrationState().da3Profiles.length'), 1);
  f.write(tagSession, { type: 'apriltag-pose-calibration', status: 'complete' });
  const summaryPath = path.join(f.calibrationRoot, 'apriltag/analysis/apriltag-poses/calibration-summary.json');
  f.write(summaryPath, { ...JSON.parse(fs.readFileSync(summaryPath)), status: 'needs_review' });
  assert.equal(run('calibrationState().da3Profiles.length'), 1);
});

test('DA3 runs with the exact selected geometry and retains intrinsics in an independent snapshot', t => {
  const f = fixture(t);
  const profiles = listSplatCalibrationProfiles(f.calibrationRoot, undefined, 2);
  for (const profile of profiles) {
    const { context, run, calls } = serverContext(f);
    context.request = { useCalibratedCameras: true, calibrationProfileId: profile.id, cameraIds: f.cameraIds, frameSession: 'capture' };
    run('runWorkflow("compute", request)');
    assert.equal(calls.length, 1);
    const summary = JSON.parse(fs.readFileSync(calls[0].overrides.calibrationSummary));
    assert.equal(summary.profileId, profile.id);
    assert.equal(summary.coordinateFrame, profile.summary.coordinateFrame);
    for (const kind of ['intrinsics', 'extrinsics']) {
      assert(path.isAbsolute(summary.outputs[kind]));
      assert.notEqual(summary.outputs[kind], profile.summary.outputs[kind]);
      assert.deepEqual(fs.readFileSync(summary.outputs[kind]), fs.readFileSync(profile.summary.outputs[kind]));
    }
    assert.equal(run('job.calibration.profileId'), profile.id);
    const saved = fs.readFileSync(summary.outputs.extrinsics);
    f.write(profile.summary.outputs.extrinsics, { changed: true });
    assert.deepEqual(fs.readFileSync(summary.outputs.extrinsics), saved);
  }
});

test('missing profiles or cameras block DA3; estimated poses never reuse saved calibration', t => {
  const f = fixture(t);
  const { context, run, calls } = serverContext(f);
  const profile = listSplatCalibrationProfiles(f.calibrationRoot, undefined, 2)[0];
  context.request = { useCalibratedCameras: true, calibrationProfileId: 'removed', cameraIds: f.cameraIds, frameSession: 'capture' };
  assert.throws(() => run('runWorkflow("compute", request)'), /available saved calibration/);
  assert.equal(calls.length, 0);
  const folder = path.join(f.root, 'invalid-snapshot');
  assert.throws(() => writeDa3Calibration(profile, ['cam-2', 'cam-9'], folder), /cam-9/);
  assert.equal(fs.existsSync(folder), false);
  run('config.calibrationSummary = "stale-profile"; request.useCalibratedCameras = false; runWorkflow("compute", request)');
  assert.equal(calls[0].overrides.calibrationSummary, null);
  assert.equal(run('job.calibration.mode'), 'estimated');
});

test('DA3 selector preserves the chosen profile and blocks incomplete or removed geometry', () => {
  const app = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
  const elements = new Map();
  const el = id => { if (!elements.has(id)) elements.set(id, { value: '', textContent: '', innerHTML: '' }); return elements.get(id); };
  const cameras = [{ value: 'cam-2' }, { value: 'cam-3' }];
  const context = vm.createContext({ window: {}, document: { querySelector: selector => el(selector.slice(1)), querySelectorAll: () => cameras },
    localStorage: { getItem: () => null }, setTimeout() {}, console });
  vm.runInContext(app.slice(0, app.lastIndexOf('\nboot().catch')), context);
  const run = code => vm.runInContext(code, context);
  el('splatInputSession').value = 'capture';
  el('splatPoseSource').value = 'calibrated';
  el('splatFrameScope').value = 'all';
  run(`calibrationData.da3Profiles = [{ id: 'tag/poses/summary.json', label: 'tag / poses', coordinateFrame: 'apriltag:4', cameraIds: ['cam-2', 'cam-3'], cameraCount: 2 }];`);
  el('splatCalibrationSession').value = 'tag/poses/summary.json';
  run('renderSplatCalibrationProfiles()');
  assert.match(el('splatCalibrationSession').innerHTML, /APRILTAG POSES/);
  assert.equal(el('computePseudo4dBtn').disabled, false);
  assert.equal(run('da3Request().calibrationProfileId'), 'tag/poses/summary.json');
  assert.match(el('splatCalibrationStatus').textContent, /APRILTAG:4/);
  cameras.push({ value: 'cam-9' });
  run('updateDa3RunActions()');
  assert.equal(el('computePseudo4dBtn').disabled, true);
  assert.match(el('splatCalibrationStatus').textContent, /cam-9/);
  cameras.pop();
  run('calibrationData.da3Profiles = []; renderSplatCalibrationProfiles()');
  assert.equal(el('splatCalibrationSession').value, '');
  assert.equal(el('computePseudo4dBtn').disabled, true);
  el('splatPoseSource').value = 'estimated';
  run('renderSplatCalibrationProfiles()');
  assert.equal(el('computePseudo4dBtn').disabled, false);
  assert.equal(el('splatCalibrationSession').disabled, true);
  assert.equal(run('da3Request().calibrationProfileId'), null);
  assert.equal(run('da3Request().useCalibratedCameras'), false);
});
