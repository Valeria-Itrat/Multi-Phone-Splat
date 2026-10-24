const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PoseCalibration, listIntrinsicProfiles, poseOptions, captureImages } = require('../lib/pose-calibration');
const { listSplatCalibrationProfiles } = require('../lib/splat-calibration-profiles');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tag-poses-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(data)); };
  const phones = [1, 2, 3].map(index => ({ id: `cam-${index}`, serial: `serial-${index}`, ip: `host-${index}` }));
  const output = path.join(root, 'charuco-base/analysis/calibration-k1-filtered');
  const intrinsicsPath = path.join(output, 'intrinsics.json');
  const intrinsic = { solved: true, status: 'ready', imageSize: [1920, 1080], cameraMatrix: [[1300,0,960],[0,1300,540],[0,0,1]], distortionCoefficients: [.04,0,0,0,0] };
  write(intrinsicsPath, { cameras: Object.fromEntries(phones.map(phone => [phone.id, intrinsic])) });
  write(path.join(root, 'charuco-base/session.json'), { id: 'charuco-base', cameras: phones, createdAt: '2026-09-03' });
  const profile = listIntrinsicProfiles(root)[0];
  const manifestPath = path.join(root, 'frame-capture/frame-manifest.json');
  const manifest = { frames: [{ folder: 'frame-000000', files: phones.map(phone => ({ cameraId: phone.id, file: `${phone.id}.jpg` })) }] };
  write(manifestPath, manifest);
  for (const phone of phones) write(path.join(root, 'frame-capture/frame-000000', `${phone.id}.jpg`), {});
  const options = { family: '36H11', tagSizeM: .16 };
  const captureConfig = { phones, frameCount: 90, phaseStaggerMs: 8, cameraFacing: 'rear' };
  const make = runProcess => new PoseCalibration({ workspaceRoot: root, pythonExecutable: process.execPath, runProcess });
  const complete = async (_executable, args) => {
    const outputDir = args[args.indexOf('--output-dir') + 1];
    write(path.join(outputDir, 'extrinsics.json'), { poseConvention: 'cameraFromReferenceTag', cameras: Object.fromEntries(phones.map(phone => [phone.id, { solved: true, matrix4x4: [[1,0,0,0],[0,1,0,0],[0,0,1,2],[0,0,0,1]] }])) });
    write(path.join(outputDir, 'calibration-summary.json'), { status: 'ready', coordinateFrame: 'apriltag:0', referenceTagMapped: true, outputs: { intrinsics: 'intrinsics.json', extrinsics: 'extrinsics.json' } });
  };
  return { root, write, phones, profile, manifestPath, manifest, options, captureConfig, make, complete,
    parameters: { root, profile, phones, options, captureConfig, capture: async () => ({ manifestPath }) } };
}

test('intrinsic discovery works independently of camera extrinsics and excludes invalidated solves', t => {
  const { root } = fixture(t);
  assert.equal(listIntrinsicProfiles(root).length, 1);
  assert.equal(listSplatCalibrationProfiles(root).length, 0);
  assert.equal(listIntrinsicProfiles(root, () => ({ invalidated: true })).length, 0);
  assert.equal(listIntrinsicProfiles(root, () => ({ startedAt: 'today', state: 'paused' })).length, 0);
});

test('one simultaneous capture produces a separate discoverable profile with identical intrinsics', async t => {
  const f = fixture(t);
  const original = fs.readFileSync(f.profile.intrinsicsPath);
  let captured;
  const service = f.make(f.complete);
  const active = service.start({ ...f.parameters, capture: async overrides => { captured = overrides; return { manifestPath: f.manifestPath }; } });
  assert.equal(active.state, 'running');
  assert.throws(() => service.start(f.parameters), /already running/);
  assert.equal(captured.frameCount, 1);
  assert.equal(captured.phaseStaggerMs, 0);
  assert.equal(captured.alignBeforeCapture, true);
  assert.equal(captured.captureKind, 'yuv-jpeg');
  assert.match(captured.sessionPrefix, /^apriltag-[a-f0-9]{8}-pose-001$/);
  assert.equal(f.captureConfig.frameCount, 90);
  assert.equal(f.captureConfig.phaseStaggerMs, 8);
  const result = await service.completion;
  assert.equal(result.status, 'ready');
  assert.equal(service.job.state, 'complete');
  const [saved] = listSplatCalibrationProfiles(f.root);
  assert.equal(saved.sessionId, active.sessionId);
  assert.ok(fs.readFileSync(saved.summary.outputs.intrinsics).equals(original));
  assert.ok(fs.readFileSync(f.profile.intrinsicsPath).equals(original));
  assert.equal(listIntrinsicProfiles(f.root).length, 1);
  assert.equal(service.sessions(f.root)[0].result.status, 'ready');
});

test('bad size, missing intrinsics and mismatched camera identities fail before capture', t => {
  const f = fixture(t);
  const service = f.make(f.complete);
  for (const options of [{ ...f.options, tagSizeM: 0 }, { ...f.options, family: 'invalid' }, { ...f.options, referenceTagId: -1 }]) {
    assert.throws(() => service.start({ ...f.parameters, options }));
  }
  assert.throws(() => service.start({ ...f.parameters, phones: [...f.phones, { id: 'cam-4' }] }), /No valid saved intrinsics/);
  assert.throws(() => service.start({ ...f.parameters, phones: [{ ...f.phones[0], serial: 'replaced' }, ...f.phones.slice(1)] }), /differs/);
  assert.equal(service.job.state, 'idle');
  assert.deepEqual(poseOptions({ ...f.options, referenceTagId: '0', tagSizeOverridesM: { 2: .12 } }), { family: '36H11', tagSizeM: .16, referenceTagId: 0, tagSizeOverridesM: { 2: .12 } });
});

test('a dropped frame prevents solver execution and no usable profile is published', async t => {
  const f = fixture(t);
  f.manifest.frames[0].files[1].dropped = true;
  f.write(f.manifestPath, f.manifest);
  const service = f.make(async () => assert.fail('solver must not start'));
  service.start(f.parameters);
  await service.completion;
  assert.equal(service.job.state, 'failed');
  assert.match(service.job.failure, /cam-2/);
  assert.equal(listSplatCalibrationProfiles(f.root).length, 0);
});

test('manifest rejects multiple timestamps and files outside the captured session', t => {
  const f = fixture(t);
  f.manifest.frames.push(f.manifest.frames[0]);
  f.write(f.manifestPath, f.manifest);
  assert.throws(() => captureImages(f.manifestPath, f.phones), /exactly one/);
  f.manifest.frames.pop();
  f.manifest.frames[0].files[0].file = f.profile.intrinsicsPath;
  f.write(f.manifestPath, f.manifest);
  assert.throws(() => captureImages(f.manifestPath, f.phones), /Invalid pose image/);
});

test('cancellation after capture prevents solving and a cancellation during solving hides late output', async t => {
  const f = fixture(t);
  let releaseCapture;
  const before = f.make(async () => assert.fail('cancelled capture must not solve'));
  before.start({ ...f.parameters, capture: () => new Promise(resolve => { releaseCapture = resolve; }) });
  before.cancel();
  releaseCapture({ manifestPath: f.manifestPath });
  await before.completion;
  assert.equal(before.job.state, 'cancelled');
  let releaseSolver;
  let solverStarted;
  const ready = new Promise(resolve => { solverStarted = resolve; });
  const during = f.make(async (exe, args, { signal }) => {
    solverStarted(signal);
    await new Promise(resolve => { releaseSolver = resolve; });
    await f.complete(exe, args);
  });
  during.start(f.parameters);
  const signal = await ready;
  during.cancel();
  assert.equal(signal.aborted, true);
  releaseSolver();
  await during.completion;
  assert.equal(during.job.state, 'cancelled');
  assert.equal(listSplatCalibrationProfiles(f.root).length, 0);
  assert.ok(during.sessions(f.root).every(session => session.result === null));
});

test('intrinsic mutation or an unsuccessful geometry report never publishes a usable profile', async t => {
  const f = fixture(t);
  const service = f.make(async (exe, args) => {
    await f.complete(exe, args);
    f.write(path.join(args.at(-1), 'intrinsics.json'), {});
  });
  service.start(f.parameters);
  await service.completion;
  assert.equal(service.job.state, 'failed');
  assert.match(service.job.failure, /changed the fixed intrinsic/);
  assert.equal(listSplatCalibrationProfiles(f.root).length, 0);
  const failedGeometry = f.make(async (exe, args) => {
    await f.complete(exe, args);
    f.write(path.join(args.at(-1), 'calibration-summary.json'), { status: 'needs_review', cameraQuality: {} });
  });
  failedGeometry.start(f.parameters);
  await failedGeometry.completion;
  assert.equal(failedGeometry.job.result.status, 'needs_review');
  assert.equal(listSplatCalibrationProfiles(f.root).length, 0);
});
