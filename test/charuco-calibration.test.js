const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DEFAULT_CHARUCO,
  cancelSession,
  completeSession,
  createSession,
  loadLatestSession,
  markSessionArmed,
  markSessionSolved,
  recordPose,
  resumeSession,
  validateCharucoConfig
} = require('../lib/charuco-calibration');

const phones = [
  { id: 'cam-1', name: 'CAM 01', serial: 'SERIAL-1', ip: '192.168.50.101' },
  { id: 'cam-8', name: 'CAM 08', serial: 'SERIAL-8', ip: '192.168.1.100' }
];

test('default ChArUco profile matches the physical EXP LAB board', () => {
  assert.deepEqual(DEFAULT_CHARUCO, {
    squaresX: 8,
    squaresY: 11,
    squareLengthM: 0.067,
    markerLengthM: 0.05,
    dictionaryName: 'DICT_4X4_50',
    framesPerPose: 1,
    referenceCameraId: 'cam-1'
  });
  assert.throws(() => validateCharucoConfig({ markerLengthM: 0.067 }), /smaller than squareLengthM/);
});

test('an active session can be cancelled without deleting its record', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'charuco-cancel-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  createSession(root, 'captures', DEFAULT_CHARUCO, phones);
  const cancelled = cancelSession(root, 'captures');
  assert.equal(cancelled.status, 'cancelled');
  assert.ok(cancelled.cancelledAt);
  assert.equal(loadLatestSession(root, 'captures').status, 'cancelled');
});

test('capture sessions preserve board geometry, stable camera IDs, and poses', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'charuco-session-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const created = createSession(root, 'captures', DEFAULT_CHARUCO, phones);
  assert.equal(created.status, 'arming');
  assert.deepEqual(created.cameras.map(camera => camera.id), ['cam-1', 'cam-8']);

  const armed = markSessionArmed(root, 'captures');
  assert.equal(armed.status, 'collecting');
  assert.ok(armed.armedAt);

  const captured = recordPose(root, 'captures', { status: 'saved_on_phones', imageCount: 2, frameSessionId: 'pose-001' });
  assert.equal(captured.poses.length, 1);
  assert.equal(captured.poses[0].index, 1);

  const completed = completeSession(root, 'captures');
  assert.equal(completed.status, 'captured');
  assert.equal(completed.poses[0].status, 'transferred');
  assert.equal(loadLatestSession(root, 'captures').poses[0].frameSessionId, 'pose-001');
});

test('completed sessions can add poses and transfer only the incremental capture', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'charuco-resume-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const created = createSession(root, 'captures', DEFAULT_CHARUCO, phones);
  markSessionArmed(root, 'captures');
  const oldManifest = path.join(root, 'old-frame-manifest.json');
  fs.writeFileSync(oldManifest, '{}');
  recordPose(root, 'captures', { status: 'saved_on_phones', imageCount: 2, frameSessionId: 'pose-001' });
  completeSession(root, 'captures', [{ manifestPath: oldManifest, transferFailures: 0 }]);

  const reopened = resumeSession(root, 'captures', created.id, phones);
  assert.equal(reopened.status, 'arming');
  assert.equal(reopened.needsResolve, true);
  assert.equal(reopened.reopenHistory[0].previousPoseCount, 1);
  markSessionArmed(root, 'captures');
  recordPose(root, 'captures', { status: 'saved_on_phones', imageCount: 2, frameSessionId: 'pose-002' });
  const newManifest = path.join(root, 'new-frame-manifest.json');
  fs.writeFileSync(newManifest, '{}');
  const completed = completeSession(root, 'captures', [{ manifestPath: newManifest, transferFailures: 0 }]);

  assert.equal(completed.poses.length, 2);
  assert.equal(completed.poses[0].manifestPath, oldManifest);
  assert.equal(completed.poses[1].manifestPath, newManifest);
  assert.equal(completed.needsResolve, true);
  const solved = markSessionSolved(root, 'captures', created.id);
  assert.equal(solved.needsResolve, false);
  assert.equal(solved.solvedPoseCount, 2);
});

test('cancelled sessions with saved poses can be reopened', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'charuco-resume-cancelled-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const created = createSession(root, 'captures', DEFAULT_CHARUCO, phones);
  markSessionArmed(root, 'captures');
  recordPose(root, 'captures', { status: 'saved_on_phones', imageCount: 2, frameSessionId: 'pose-001' });
  cancelSession(root, 'captures');

  const reopened = resumeSession(root, 'captures', created.id, phones);
  assert.equal(reopened.status, 'arming');
  assert.equal(reopened.poses.length, 1);
  assert.equal(reopened.reopenHistory[0].previousStatus, 'cancelled');
});
