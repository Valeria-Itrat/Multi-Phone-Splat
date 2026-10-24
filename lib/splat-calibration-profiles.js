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

function readProfile(summaryPath, calibrationRoot) {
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
  const cameraIds = Object.keys(intrinsics.cameras || {}).filter(id => {
    const camera = intrinsics.cameras[id];
    const pose = extrinsics.cameras?.[id];
    return camera.solved && pose?.solved
      && camera.imageSize?.length === 2 && camera.imageSize.every(value => Number.isFinite(value) && value > 0)
      && camera.cameraMatrix?.length === 3 && camera.cameraMatrix.every(row => row.length === 3 && row.every(Number.isFinite))
      && Array.isArray(camera.distortionCoefficients) && camera.distortionCoefficients.every(Number.isFinite)
      && pose.matrix4x4?.length === 4 && pose.matrix4x4.every(row => row.length === 4 && row.every(Number.isFinite));
  }).sort();
  if (cameraIds.length < 3) return null;
  return { summaryPath, cameraIds, cameraCount: cameraIds.length,
    summary: { ...summary, status: 'ready', outputs: { ...summary.outputs, intrinsics: intrinsicsPath, extrinsics: extrinsicsPath } } };
}

function listSplatCalibrationProfiles(calibrationRoot, getProgress = () => ({})) {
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
            const profile = readProfile(summaryPath, calibrationRoot);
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

module.exports = { listSplatCalibrationProfiles, readProfile, resolveProfileOutput };
