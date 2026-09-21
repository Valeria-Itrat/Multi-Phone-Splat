const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { listSplatCalibrationProfiles } = require('../lib/splat-calibration-profiles');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'splat-profile-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'charuco-saved');
  const output = path.join(directory, 'analysis', 'calibration-k1-filtered');
  const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };
  write(path.join(directory, 'session.json'), { id: 'charuco-saved', createdAt: '2026-09-03', poses: [{ manifestPath: '/old/capture/manifest.json' }] });
  const intrinsics = { cameras: {} };
  const extrinsics = { poseConvention: 'cameraFromReferenceCamera', cameras: {} };
  for (const id of ['cam-1', 'cam-2', 'cam-3']) {
    intrinsics.cameras[id] = { solved: true, imageSize: [100, 100], cameraMatrix: [[60,0,50],[0,60,50],[0,0,1]], distortionCoefficients: [0,0,0,0,0] };
    extrinsics.cameras[id] = { solved: true, matrix4x4: [[1,0,0,0],[0,1,0,0],[0,0,1,0],[0,0,0,1]] };
  }
  write(path.join(output, 'intrinsics.json'), intrinsics);
  write(path.join(output, 'extrinsics-camera-frame.json'), extrinsics);
  const summaryPath = path.join(output, 'calibration-summary-camera-frame.json');
  const summary = { coordinateFrame: 'camera:cam-1', outputs: { intrinsics: 'intrinsics.json', extrinsics: 'extrinsics-camera-frame.json' } };
  write(summaryPath, summary);
  return { root, output, write, summary, summaryPath, extrinsics };
}

test('saved camera-frame profile is discovered with relative files and no status or original capture files', t => {
  const { root, output } = fixture(t);
  const profiles = listSplatCalibrationProfiles(root);
  assert.equal(profiles.length, 1);
  assert.equal(profiles[0].summary.status, 'ready');
  assert.equal(profiles[0].cameraCount, 3);
  assert.equal(profiles[0].summary.outputs.intrinsics, path.join(output, 'intrinsics.json'));
});

test('moved absolute references resolve to the current calibration tree', t => {
  const { root, output, write, summary, summaryPath } = fixture(t);
  const oldRoot = path.resolve(root, '../nonexistent-old-project/calibration');
  summary.outputs.intrinsics = path.join(oldRoot, 'charuco-saved/analysis/calibration-k1-filtered/intrinsics.json');
  summary.outputs.extrinsics = path.join(oldRoot, 'charuco-saved/analysis/calibration-k1-filtered/extrinsics-camera-frame.json');
  write(summaryPath, summary);
  const [profile] = listSplatCalibrationProfiles(root);
  assert.equal(profile.summary.outputs.intrinsics, path.join(output, 'intrinsics.json'));
  assert.deepEqual(JSON.parse(fs.readFileSync(summaryPath)), summary);
});

test('unfinished or invalidated calibration and incomplete geometry stay unavailable', t => {
  const { root, output, write, summary, summaryPath, extrinsics } = fixture(t);
  for (const progress of [{ invalidated: true }, { startedAt: 'today', state: 'paused' }, { startedAt: 'today', state: 'failed' }]) {
    assert.equal(listSplatCalibrationProfiles(root, () => progress).length, 0);
  }
  assert.equal(listSplatCalibrationProfiles(root, () => ({ startedAt: 'today', state: 'complete' })).length, 1);
  write(summaryPath, { ...summary, status: 'provisional' });
  assert.equal(listSplatCalibrationProfiles(root).length, 0);
  write(summaryPath, summary);
  extrinsics.cameras['cam-2'].solved = false;
  write(path.join(output, 'extrinsics-camera-frame.json'), extrinsics);
  assert.equal(listSplatCalibrationProfiles(root).length, 0);
});

test('mapped AprilTag profiles remain supported with the matching pose convention', t => {
  const { root, output, write, summary, summaryPath, extrinsics } = fixture(t);
  write(summaryPath, { ...summary, status: 'ready', coordinateFrame: 'apriltag:4', referenceTagMapped: true });
  assert.equal(listSplatCalibrationProfiles(root).length, 0);
  extrinsics.poseConvention = 'cameraFromReferenceTag';
  write(path.join(output, 'extrinsics-camera-frame.json'), extrinsics);
  assert.equal(listSplatCalibrationProfiles(root).length, 1);
});
