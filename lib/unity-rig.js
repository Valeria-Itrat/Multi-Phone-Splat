const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

// Publish a snapshot so another solve or a server restart cannot change the
// intrinsics and extrinsics between the editor's two asset imports.
function publishRig(outputRoot, profile) {
  const readCameras = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')).cameras;
  const sourceK = readCameras(profile.summary.outputs.intrinsics);
  const sourcePoses = readCameras(profile.summary.outputs.extrinsics);
  const intrinsics = {}, extrinsics = {};
  for (const id of profile.cameraIds) {
    if (!/^cam-[1-9]\d*$/.test(id)) throw new Error('Invalid calibrated camera ID');
    const { imageSize, cameraMatrix, distortionCoefficients } = sourceK[id];
    if (cameraMatrix[0][0] <= 0 || cameraMatrix[1][1] <= 0) throw new Error(`Invalid focal length for ${id}`);
    const m = sourcePoses[id].matrix4x4;
    intrinsics[id] = { solved: true, imageSize, cameraMatrix, distortionCoefficients };
    extrinsics[id] = { solved: true, rotation3x3: m.slice(0, 3).map(row => row.slice(0, 3)), translationM: m.slice(0, 3).map(row => row[3]) };
  }
  const rig = {
    profileId: profile.id, label: profile.label, cameraCount: profile.cameraIds.length,
    coordinateFrame: profile.summary.coordinateFrame,
    intrinsicsJson: JSON.stringify({ cameras: intrinsics }), extrinsicsJson: JSON.stringify({ cameras: extrinsics })
  };
  const file = path.join(outputRoot, 'unity-rig.json');
  fs.mkdirSync(outputRoot, { recursive: true });
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify(rig), { flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
  return rig;
}

function publishedRig(outputRoot) {
  const file = path.join(outputRoot, 'unity-rig.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

module.exports = { publishRig, publishedRig };
