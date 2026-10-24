const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

// Column-major affine matrix: unit cube [-.5, .5]^3 -> original PLY coordinates.
// Keeping the full matrix preserves rotation and is independent of the editor's
// import orientation and whole-model transform.
function validateCrop(value) {
  if (value?.version !== 1 || value.coordinateSpace !== 'ply') {
    throw new Error('Unsupported crop coordinates');
  }
  const m = value.boxToModel;
  if (!Array.isArray(m) || m.length !== 16 ||
      m.some(v => typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > 1e12)) {
    throw new Error('Crop box must contain 16 finite matrix values');
  }
  if (Math.abs(m[3]) > 1e-8 || Math.abs(m[7]) > 1e-8 || Math.abs(m[11]) > 1e-8 || Math.abs(m[15] - 1) > 1e-8) {
    throw new Error('Crop box must be an affine transform');
  }
  const lengths = [0, 4, 8].map(i => Math.hypot(m[i], m[i + 1], m[i + 2]));
  const determinant = m[0] * (m[5] * m[10] - m[6] * m[9]) -
    m[4] * (m[1] * m[10] - m[2] * m[9]) + m[8] * (m[1] * m[6] - m[2] * m[5]);
  if (lengths.some(v => v < 1e-8) || Math.abs(determinant) < lengths.reduce((a, b) => a * b, 1) * 1e-8) {
    throw new Error('Crop box must have nonzero volume');
  }
  return { version: 1, coordinateSpace: 'ply', boxToModel: [...m] };
}

function cropPath(directory, iterations) {
  if (!Number.isSafeInteger(iterations) || iterations < 1) throw new Error('Invalid crop iteration');
  return path.join(directory, 'official-4dgs', 'training', `crop-box-${iterations}.json`);
}

function readCrop(directory, iterations) {
  const filename = cropPath(directory, iterations);
  try {
    const saved = JSON.parse(fs.readFileSync(filename, 'utf8'));
    return { ...validateCrop(saved), savedAt: saved.savedAt };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function saveCrop(directory, iterations, value) {
  const saved = { ...validateCrop(value), savedAt: new Date().toISOString() };
  const filename = cropPath(directory, iterations);
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(saved, null, 2)}\n`, { flag: 'wx' });
    fs.renameSync(temporary, filename);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
  return saved;
}

module.exports = { validateCrop, readCrop, saveCrop };
