const fs = require('fs');
const path = require('path');
const boardProfile = require('../config/charuco-board.json');

const DEFAULT_CHARUCO = Object.freeze({ ...boardProfile });

function validateCharucoConfig(value = {}) {
  const merged = { ...DEFAULT_CHARUCO, ...value };
  const integer = (field, min, max) => {
    const number = Number(merged[field]);
    if (!Number.isInteger(number) || number < min || number > max) throw new Error(`${field} must be an integer between ${min} and ${max}`);
    return number;
  };
  const length = field => {
    const number = Number(merged[field]);
    if (!Number.isFinite(number) || number <= 0 || number > 2) throw new Error(`${field} must be between 0 and 2 meters`);
    return number;
  };
  const config = {
    squaresX: integer('squaresX', 3, 30),
    squaresY: integer('squaresY', 3, 30),
    squareLengthM: length('squareLengthM'),
    markerLengthM: length('markerLengthM'),
    dictionaryName: String(merged.dictionaryName || '').toUpperCase(),
    framesPerPose: integer('framesPerPose', 1, 10),
    referenceCameraId: String(merged.referenceCameraId || '').trim()
  };
  if (!/^DICT_(4X4|5X5|6X6|7X7|ARUCO_ORIGINAL)_\d+$/.test(config.dictionaryName)) throw new Error('dictionaryName is not a supported OpenCV ArUco dictionary name');
  if (config.markerLengthM >= config.squareLengthM) throw new Error('markerLengthM must be smaller than squareLengthM');
  if (!config.referenceCameraId) throw new Error('referenceCameraId is required');
  return config;
}

function sessionId(now = new Date()) {
  return `charuco-${now.toISOString().replace(/[-:.]/g, '')}`;
}

function calibrationRoot(workspaceRoot, outputRoot) {
  const output = path.resolve(workspaceRoot, outputRoot);
  const relative = path.relative(workspaceRoot, output);
  // An explicit absolute output folder may live outside the code workspace.
  if (!path.isAbsolute(outputRoot) && (relative.startsWith('..') || path.isAbsolute(relative))) {
    throw new Error('Relative calibration output must remain inside the workspace; use an absolute output folder for external data');
  }
  return path.join(output, 'calibration');
}

function writeSession(directory, session) {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'session.json'), JSON.stringify(session, null, 2), 'utf8');
}

function loadSession(workspaceRoot, outputRoot, requestedId) {
  const root = calibrationRoot(workspaceRoot, outputRoot);
  const id = path.basename(String(requestedId || ''));
  const directory = path.resolve(root, id);
  const file = path.join(directory, 'session.json');
  const relative = path.relative(root, directory);
  if (!id || id !== requestedId || relative.startsWith('..') || path.isAbsolute(relative) || !fs.existsSync(file)) {
    throw new Error('ChArUco session not found');
  }
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function createSession(workspaceRoot, outputRoot, charuco, phones) {
  const board = validateCharucoConfig(charuco);
  if (!phones.some(phone => phone.id === board.referenceCameraId)) throw new Error('Reference camera must be one of the selected phones');
  const root = calibrationRoot(workspaceRoot, outputRoot);
  const id = sessionId();
  const directory = path.join(root, id);
  const session = {
    schemaVersion: 1,
    id,
    type: 'charuco-capture',
    status: 'arming',
    createdAt: new Date().toISOString(),
    armedAt: null,
    completedAt: null,
    needsResolve: false,
    directory,
    board,
    cameras: phones.map(({ id: cameraId, name, serial, ip }) => ({ id: cameraId, name, serial, ip })),
    poses: []
  };
  writeSession(directory, session);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'latest-session.txt'), directory, 'utf8');
  return session;
}

function resumeSession(workspaceRoot, outputRoot, requestedId, phones) {
  const session = loadSession(workspaceRoot, outputRoot, requestedId);
  const canResume = session.status === 'captured'
    || (session.status === 'cancelled' && Array.isArray(session.poses) && session.poses.length > 0);
  if (!canResume) throw new Error('Only a completed or cancelled ChArUco session with saved poses can be continued');
  const sessionIds = (session.cameras || []).map(camera => camera.id).sort();
  const phoneIds = phones.map(phone => phone.id).sort();
  if (sessionIds.length !== phoneIds.length || sessionIds.some((id, index) => id !== phoneIds[index])) {
    throw new Error('Select the same cameras used by the original ChArUco session');
  }
  const reopenedAt = new Date().toISOString();
  session.reopenHistory = [...(session.reopenHistory || []), {
    reopenedAt,
    previousStatus: session.status,
    previousCompletedAt: session.completedAt || null,
    previousPoseCount: session.poses.length
  }];
  session.status = 'arming';
  session.reopenedAt = reopenedAt;
  session.completedAt = null;
  session.needsResolve = true;
  writeSession(session.directory, session);
  const root = calibrationRoot(workspaceRoot, outputRoot);
  fs.writeFileSync(path.join(root, 'latest-session.txt'), session.directory, 'utf8');
  return session;
}

function loadLatestSession(workspaceRoot, outputRoot) {
  const root = calibrationRoot(workspaceRoot, outputRoot);
  const pointer = path.join(root, 'latest-session.txt');
  if (!fs.existsSync(pointer)) return null;
  const directory = path.resolve(fs.readFileSync(pointer, 'utf8').trim());
  const relative = path.relative(root, directory);
  const file = path.join(directory, 'session.json');
  if (relative.startsWith('..') || path.isAbsolute(relative) || !fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function recordPose(workspaceRoot, outputRoot, pose) {
  const session = loadLatestSession(workspaceRoot, outputRoot);
  if (!session || session.status !== 'collecting') throw new Error('No active ChArUco capture session');
  session.poses.push({ index: session.poses.length + 1, capturedAt: new Date().toISOString(), ...pose });
  writeSession(session.directory, session);
  return session;
}

function markSessionArmed(workspaceRoot, outputRoot) {
  const session = loadLatestSession(workspaceRoot, outputRoot);
  if (!session || session.status !== 'arming') throw new Error('No ChArUco session is waiting to be armed');
  session.status = 'collecting';
  session.armedAt = new Date().toISOString();
  writeSession(session.directory, session);
  return session;
}

function markSessionArmFailed(workspaceRoot, outputRoot, error) {
  const session = loadLatestSession(workspaceRoot, outputRoot);
  if (!session || session.status !== 'arming') return session;
  session.status = 'arm_failed';
  session.armError = String(error || 'Array arming failed');
  writeSession(session.directory, session);
  return session;
}

function completeSession(workspaceRoot, outputRoot, transfers = []) {
  const session = loadLatestSession(workspaceRoot, outputRoot);
  if (!session) throw new Error('No ChArUco capture session is available');
  if (session.status !== 'collecting') throw new Error('The ChArUco capture session is already complete');
  if (!session.poses.length) throw new Error('Capture at least one ChArUco pose before completing the session');
  session.status = 'captured';
  session.completedAt = new Date().toISOString();
  const transferByDirectory = new Map(transfers.filter(transfer => transfer?.sessionDir).map(transfer => [path.resolve(transfer.sessionDir), transfer]));
  let legacyTransferIndex = 0;
  session.poses = session.poses.map(pose => {
    if (pose.manifestPath && fs.existsSync(pose.manifestPath)) return pose;
    const transfer = (pose.frameDirectory ? transferByDirectory.get(path.resolve(pose.frameDirectory)) : null)
      || transfers[legacyTransferIndex++];
    return {
      ...pose,
      status: 'transferred',
      manifestPath: transfer?.manifestPath || pose.manifestPath || null,
      transferFailedCount: Number(transfer?.transferFailures || 0)
    };
  });
  session.needsResolve = true;
  writeSession(session.directory, session);
  return session;
}

function markSessionSolved(workspaceRoot, outputRoot, requestedId) {
  const session = loadSession(workspaceRoot, outputRoot, requestedId);
  session.needsResolve = false;
  session.solvedAt = new Date().toISOString();
  session.solvedPoseCount = session.poses.length;
  writeSession(session.directory, session);
  return session;
}

function cancelSession(workspaceRoot, outputRoot) {
  const session = loadLatestSession(workspaceRoot, outputRoot);
  if (!session) throw new Error('No ChArUco capture session is available');
  if (!['arming', 'arm_failed', 'collecting'].includes(session.status)) throw new Error('Only an active ChArUco session can be cancelled');
  session.status = 'cancelled';
  session.cancelledAt = new Date().toISOString();
  writeSession(session.directory, session);
  return session;
}

module.exports = {
  DEFAULT_CHARUCO,
  cancelSession,
  completeSession,
  createSession,
  loadLatestSession,
  markSessionSolved,
  markSessionArmed,
  markSessionArmFailed,
  recordPose,
  resumeSession,
  validateCharucoConfig
};
