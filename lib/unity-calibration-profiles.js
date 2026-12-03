const fs = require('node:fs');
const path = require('node:path');
const { isSolvedCamera } = require('./splat-calibration-profiles');

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

function entries(directory) {
  try { return fs.readdirSync(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

function unityProfile(intrinsics, poses, frame, rigPreset) {
  const geometry = { intrinsics: { cameras: {} }, extrinsics: { ...frame, cameras: {} } };
  for (const [id, pose] of Object.entries(poses.cameras || {})) {
    const camera = intrinsics.cameras?.[id];
    if (!/^cam-[1-9]\d*$/.test(id) || !camera?.solved || !pose?.solved) continue;
    const { rotation3x3: r, translationM: t } = pose;
    if (!Array.isArray(r) || r.length !== 3 || !r.every(row => Array.isArray(row) && row.length === 3)
        || !Array.isArray(t) || t.length !== 3) continue;
    if (!(camera.cameraMatrix?.[0]?.[0] > 0 && camera.cameraMatrix?.[1]?.[1] > 0)) continue;
    const { imageSize, cameraMatrix, distortionCoefficients } = camera;
    // MulticameraRigBuilder applies K and poses. Its pinhole renderer does not apply the phone lens distortion.
    const intrinsic = { solved: true, imageSize, cameraMatrix,
      distortionCoefficients: rigPreset ? [0, 0, 0, 0, 0] : distortionCoefficients };
    const extrinsic = { solved: true, matrix4x4: [...r.map((row, i) => [...row, t[i]]), [0, 0, 0, 1]] };
    if (!isSolvedCamera(intrinsic, extrinsic)) continue;
    geometry.intrinsics.cameras[id] = intrinsic;
    geometry.extrinsics.cameras[id] = extrinsic;
  }
  const cameraIds = Object.keys(geometry.intrinsics.cameras).sort();
  if (cameraIds.length < 3 || (frame.coordinateFrame.startsWith('camera:') && !cameraIds.includes(frame.coordinateFrame.slice(7)))) return null;
  return { cameraIds, cameraCount: cameraIds.length, geometry, summary: { status: 'ready', ...frame } };
}

function listUnityCalibrationProfiles(capturesRoot) {
  const profiles = [];
  const charuco = path.join(capturesRoot, 'charuco-calibration');
  for (const session of entries(charuco).filter(e => e.isDirectory() && e.name.startsWith('session-'))) {
    const directory = path.join(charuco, session.name);
    for (const solve of entries(directory).filter(e => e.isDirectory() && e.name.startsWith('solve-'))) {
      const folder = path.join(directory, solve.name);
      try {
        const report = readJson(path.join(folder, 'report.json'));
        const poses = readJson(path.join(folder, 'extrinsics.json'));
        if (!/^cam-[1-9]\d*$/.test(report.referenceCamera) || poses.referenceCamera !== report.referenceCamera) continue;
        const frame = { coordinateFrame: 'camera:' + report.referenceCamera, poseConvention: 'cameraFromReferenceCamera' };
        const profile = unityProfile(readJson(path.join(folder, 'intrinsics.json')), poses, frame, false);
        if (profile) profiles.push({ ...profile, id: `unity/charuco/${session.name}/${solve.name}`,
          label: `Unity ChArUco / ${solve.name} / ${report.referenceCamera}`,
          createdAt: fs.statSync(path.join(folder, 'report.json')).mtime.toISOString() });
      } catch { /* Only completed, readable solves belong in the selector. */ }
    }
  }
  profiles.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));

  // The simulator's saved rig variants share CalibrationFiles/intrinsics.json.
  const assets = path.resolve(capturesRoot, '../Assets/CalibrationFiles');
  const variants = entries(assets).filter(e => e.isFile() && /^extrinsics(?:[-_].*)?\.json$/i.test(e.name));
  if (!variants.length) return profiles;
  let intrinsics;
  try { intrinsics = readJson(path.join(assets, 'intrinsics.json')); } catch { return profiles; }
  for (const variant of variants.sort((a, b) => a.name.localeCompare(b.name))) {
    try {
      const file = path.join(assets, variant.name);
      const poses = readJson(file);
      const { coordinateFrame, poseConvention } = poses;
      const cameraFrame = /^camera:cam-[1-9]\d*$/.test(coordinateFrame) && poseConvention === 'cameraFromReferenceCamera';
      const tagFrame = coordinateFrame === 'apriltag:' + poses.referenceTagId && Number.isInteger(poses.referenceTagId)
        && poseConvention === 'cameraFromReferenceTag' && poses.connected === true;
      if (!cameraFrame && !tagFrame) continue;
      const profile = unityProfile(intrinsics, poses, { coordinateFrame, poseConvention, referenceTagMapped: tagFrame }, true);
      if (profile) profiles.push({ ...profile, id: 'unity/rig/' + variant.name,
        label: 'Unity rig / ' + path.basename(variant.name, '.json'), createdAt: fs.statSync(file).mtime.toISOString() });
    } catch { /* One incomplete asset pair does not invalidate other rig variants. */ }
  }
  return profiles;
}

function writeGenerationCalibration(profile, directory) {
  const file = path.join(directory, 'calibration-summary.json');
  let summary = profile.summary;
  if (profile.geometry) {
    const outputs = { intrinsics: 'intrinsics.json', extrinsics: 'extrinsics.json' };
    for (const [kind, name] of Object.entries(outputs))
      fs.writeFileSync(path.join(directory, name), JSON.stringify(profile.geometry[kind]));
    summary = { ...summary, profileId: profile.id, outputs };
  }
  fs.writeFileSync(file, JSON.stringify(summary, null, 2));
  return file;
}

module.exports = { listUnityCalibrationProfiles, writeGenerationCalibration };
