const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function reserveGenerationRun(root, selection, dataset, createdAt = new Date().toISOString()) {
  const stamp = new Date(createdAt).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const datasetStamp = String(dataset).match(/\d{8}T\d{6}\d*Z/g)?.at(-1);
  const datasetTag = datasetStamp || String(dataset).replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20) || 'dataset';
  const scope = selection.trainingModel === '3dgs' ? `f${selection.frameIndex}` : 'all';
  const base = `${stamp}_${selection.trainingModel}_${selection.poseSource}_${scope}_c${selection.cameraIds.length}_${datasetTag}`;
  fs.mkdirSync(root, { recursive: true });
  for (let attempt = 0; attempt < 10; attempt++) {
    const token = crypto.randomBytes(4).toString('hex');
    const runId = `${base}_${token}`;
    const directory = path.join(root, runId);
    try {
      // Reserve exclusively: even a timestamp/token collision must never reuse output.
      fs.mkdirSync(directory);
      return { runId, directory, runLabel: `${new Date(createdAt).toISOString()} / ${token}` };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw new Error('Could not create a unique splat output folder. Try training again.');
}

function generationSelection(value, session) {
  if (!['3dgs', '4dgs'].includes(value.trainingModel)) throw new Error('Choose official 3DGS or official 4DGS');
  if (!['colmap', 'calibration', 'unity'].includes(value.poseSource)) throw new Error('Choose COLMAP, a calibration profile or rendered Unity cameras');
  if (value.poseSource === 'unity' && !session.unity?.hasProjection) throw new Error('This dataset has no rendered Unity camera intrinsics');
  const downscale = value.downscale === undefined ? 4 : Number(value.downscale);
  if (typeof value.downscale === 'boolean' || ![1, 2, 3, 4].includes(downscale)) {
    throw new Error('Choose an image resolution: original, 1/2, 1/3 or 1/4');
  }
  const frames = session.frames || [];
  let frameIndex = null;
  if (value.trainingModel === '3dgs') {
    if (value.frameIndex === null || value.frameIndex === undefined || value.frameIndex === '' || !Number.isInteger(Number(value.frameIndex))) {
      throw new Error('Select a frame for official 3DGS');
    }
    frameIndex = Number(value.frameIndex);
    if (!frames.some(frame => frame.index === frameIndex)) throw new Error('Select a frame that belongs to the dataset');
  } else if (frames.length < 2) throw new Error('Official 4DGS requires at least two frames');
  const available = new Set(session.cameraIds || []);
  const requested = value.cameraIds === undefined ? [...available] : value.cameraIds;
  if (!Array.isArray(requested) || requested.some(id => typeof id !== 'string' || !available.has(id))) {
    throw new Error('Select cameras that belong to the dataset');
  }
  const cameraIds = [...new Set(requested)].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (cameraIds.length < 3) throw new Error('Select at least three cameras');
  const scopedFrames = value.trainingModel === '3dgs' ? frames.filter(frame => frame.index === frameIndex) : frames;
  const insufficient = scopedFrames.find(frame => (frame.cameraIds || [...available]).filter(id => cameraIds.includes(id)).length < 3);
  if (insufficient) throw new Error(`Frame ${insufficient.index} has fewer than three selected camera views. Include more cameras.`);
  return { trainingModel: value.trainingModel, poseSource: value.poseSource, frameIndex, cameraIds, downscale,
    calibrationSessionId: value.poseSource === 'calibration' ? value.calibrationSessionId : null };
}

function trainingPreviewCamera(camera, depth = 1) {
  const finiteVector = (value, count) => Array.isArray(value) && value.length === count && value.every(Number.isFinite);
  if (!camera || !finiteVector(camera.position, 3) || !Array.isArray(camera.rotation)
      || camera.rotation.length !== 3 || !camera.rotation.every(row => finiteVector(row, 3))
      || ![camera.width, camera.height, camera.fx, camera.fy].every(value => Number.isFinite(value) && value > 0)) return null;
  const distance = Number.isFinite(depth) && depth > 0 ? depth : 1;
  return {
    position: camera.position,
    target: camera.position.map((value, index) => value + camera.rotation[index][2] * distance),
    horizontalFov: 2 * Math.atan(camera.width / (2 * camera.fx)) * 180 / Math.PI,
    verticalFov: 2 * Math.atan(camera.height / (2 * camera.fy)) * 180 / Math.PI
  };
}

module.exports = { generationSelection, reserveGenerationRun, trainingPreviewCamera };
