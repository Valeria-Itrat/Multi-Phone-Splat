const fs = require('node:fs');
const path = require('node:path');

// Keep the selected geometry together for this DA3 run, including relocated
// profiles and AprilTag sessions whose output paths are relative to the summary.
function writeDa3Calibration(profile, cameraIds, directory) {
  const missing = cameraIds.filter(id => !profile.cameraIds.includes(id));
  if (missing.length) throw new Error('Calibration is missing selected cameras: ' + missing.join(', '));
  const files = Object.fromEntries(['intrinsics', 'extrinsics'].map(kind => [kind,
    profile.geometry ? JSON.stringify(profile.geometry[kind]) : fs.readFileSync(profile.summary.outputs[kind])
  ]));
  fs.mkdirSync(directory, { recursive: true });
  const snapshot = fs.mkdtempSync(path.join(directory, 'run-'));
  const outputs = {};
  for (const [kind, contents] of Object.entries(files)) {
    outputs[kind] = path.resolve(snapshot, `${kind}.json`);
    fs.writeFileSync(outputs[kind], contents);
  }
  const summaryPath = path.join(snapshot, 'calibration-summary.json');
  fs.writeFileSync(summaryPath, JSON.stringify({ ...profile.summary, profileId: profile.id, outputs }, null, 2));
  return summaryPath;
}

module.exports = { writeDa3Calibration };
