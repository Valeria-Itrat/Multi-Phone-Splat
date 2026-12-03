const fs = require('node:fs');
const path = require('node:path');

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const inside = (root, target) => {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

function resolveProfileOutput(summaryPath, value, calibrationRoot) {
  if (typeof value !== 'string' || !value) return null;
  const direct = path.resolve(path.dirname(summaryPath), value);
  if (fs.existsSync(direct)) return direct;
  // Rebase old absolute paths only within the known calibration tree.
  if (path.isAbsolute(value)) {
    const normalized = value.replace(/\\/g, '/');
    const marker = '/calibration/';
    const index = normalized.lastIndexOf(marker);
    if (index >= 0) {
      const relocated = path.resolve(calibrationRoot, normalized.slice(index + marker.length));
      if (inside(calibrationRoot, relocated) && fs.existsSync(relocated)) return relocated;
    }
  }
  return null;
}

function finiteMatrix(rows, size) {
  return Array.isArray(rows) && rows.length === size
    && rows.every(row => Array.isArray(row) && row.length === size && row.every(Number.isFinite));
}

function isSolvedCamera(camera, pose) {
  return camera?.solved && pose?.solved
    && Array.isArray(camera.imageSize) && camera.imageSize.length === 2 && camera.imageSize.every(value => Number.isFinite(value) && value > 0)
    && finiteMatrix(camera.cameraMatrix, 3)
    && Array.isArray(camera.distortionCoefficients) && camera.distortionCoefficients.every(Number.isFinite)
    && finiteMatrix(pose.matrix4x4, 4);
}

function readProfile(summaryPath, calibrationRoot, minimumCameras = 3) {
  const summary = readJson(summaryPath);
  if (summary.status && summary.status !== 'ready') return null;
  const cameraFrame = /^camera:cam-\d+$/.test(summary.coordinateFrame || '');
  const tagFrame = /^apriltag:\d+$/.test(summary.coordinateFrame || '') && summary.referenceTagMapped === true;
  if (!cameraFrame && !tagFrame) return null;
  const intrinsicsPath = resolveProfileOutput(summaryPath, summary.outputs?.intrinsics, calibrationRoot);
  const extrinsicsPath = resolveProfileOutput(summaryPath, summary.outputs?.extrinsics, calibrationRoot);
  if (!intrinsicsPath || !extrinsicsPath) return null;
  const intrinsics = readJson(intrinsicsPath);
  const extrinsics = readJson(extrinsicsPath);
  if (extrinsics.poseConvention !== (cameraFrame ? 'cameraFromReferenceCamera' : 'cameraFromReferenceTag')) return null;
  const cameraIds = Object.keys(intrinsics.cameras || {}).filter(id => isSolvedCamera(intrinsics.cameras[id], extrinsics.cameras?.[id])).sort();
  if (cameraIds.length < minimumCameras) return null;
  return { summaryPath, cameraIds, cameraCount: cameraIds.length,
    summary: { ...summary, status: 'ready', outputs: { ...summary.outputs, intrinsics: intrinsicsPath, extrinsics: extrinsicsPath } } };
}

function listSplatCalibrationProfiles(calibrationRoot, getProgress = () => ({}), minimumCameras = 3) {
  if (!fs.existsSync(calibrationRoot)) return [];
  const profiles = [];
  for (const entry of fs.readdirSync(calibrationRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = path.join(calibrationRoot, entry.name);
    const sessionPath = path.join(directory, 'session.json');
    if (!fs.existsSync(sessionPath)) continue;
    try {
      const session = readJson(sessionPath);
      if (session.type === 'apriltag-pose-calibration' && session.status !== 'complete') continue;
      const progress = getProgress({ ...session, directory, sessionPath });
      if (progress.invalidated || (progress.startedAt && progress.state !== 'complete')) continue;
      const analysis = path.join(directory, 'analysis');
      if (!fs.existsSync(analysis)) continue;
      for (const variant of fs.readdirSync(analysis, { withFileTypes: true })) {
        if (!variant.isDirectory()) continue;
        for (const filename of ['calibration-summary.json', 'calibration-summary-camera-frame.json']) {
          const summaryPath = path.join(analysis, variant.name, filename);
          if (!fs.existsSync(summaryPath)) continue;
          try {
            const profile = readProfile(summaryPath, calibrationRoot, minimumCameras);
            if (!profile) continue;
            profiles.push({ ...profile, id: `${entry.name}/${variant.name}/${filename}`,
              sessionId: entry.name, label: `${entry.name} / ${variant.name}`,
              createdAt: session.createdAt || fs.statSync(summaryPath).mtime.toISOString() });
            break;
          } catch { /* An incomplete variant must not hide other saved profiles. */ }
        }
      }
    } catch { /* Ignore unreadable session metadata. */ }
  }
  return profiles.sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)) || left.id.localeCompare(right.id));
}

module.exports = { listSplatCalibrationProfiles, readProfile, resolveProfileOutput, isSolvedCamera };
