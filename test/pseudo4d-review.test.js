const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildStabilization, readPlyBounds } = require('../lib/pseudo4d-review');

function writeAsciiPly(filename, points) {
  const header = `ply\nformat ascii 1.0\nelement vertex ${points.length}\nproperty float x\nproperty float y\nproperty float z\nend_header\n`;
  fs.writeFileSync(filename, header + points.map(point => point.join(' ')).join('\n') + '\n');
}

function writeBinaryPly(filename, points) {
  const header = Buffer.from(`ply\nformat binary_little_endian 1.0\nelement vertex ${points.length}\nproperty float x\nproperty float y\nproperty float z\nproperty float opacity\nend_header\n`);
  const body = Buffer.alloc(points.length * 16);
  points.forEach((point, index) => {
    point.forEach((value, axis) => body.writeFloatLE(value, index * 16 + axis * 4));
    body.writeFloatLE(1, index * 16 + 12);
  });
  fs.writeFileSync(filename, Buffer.concat([header, body]));
}

test('pseudo-4D stabilization reads ascii and binary PLY bounds', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pseudo4d-'));
  t.after(() => fs.rmSync(directory, { recursive:true, force:true }));
  const ascii = path.join(directory, 'a.ply');
  const binary = path.join(directory, 'b.ply');
  writeAsciiPly(ascii, [[-1, -2, -3], [1, 2, 3], [0, 0, 0]]);
  writeBinaryPly(binary, [[0, -2, -3], [2, 2, 3], [1, 0, 0]]);
  assert.deepEqual(readPlyBounds(ascii).center, [0, 0, 0]);
  assert.deepEqual(readPlyBounds(binary).center, [1, 0, 0]);
});

test('pseudo-4D stabilization emits bounded canonical transforms', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pseudo4d-'));
  t.after(() => fs.rmSync(directory, { recursive:true, force:true }));
  const frames = [0, 0.2, 0.4].map((offset, index) => {
    const filename = path.join(directory, `${index}.ply`);
    writeAsciiPly(filename, [[-1 + offset, -1, -1], [1 + offset, 1, 1], [offset, 0, 0]]);
    return { index, folder:`frame-${index}`, path:filename };
  });
  const review = buildStabilization(frames);
  assert.equal(review.mode, 'pseudo-4d-da3-per-frame');
  assert.equal(review.frames.length, 3);
  for (const frame of review.frames) {
    assert.equal(frame.transform.rotation.length, 4);
    assert.ok(Math.hypot(...frame.transform.position) <= review.canonicalExtent * 0.025 + 1e-9);
    assert.ok(frame.transform.scale[0] >= 0.98 && frame.transform.scale[0] <= 1.02);
  }
});
