const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { execFile } = require('node:child_process');

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2));
const inside = (root, file) => { const relative = path.relative(root, file); return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative); };

function validIntrinsic(camera) {
  return camera?.solved === true && (!camera.status || camera.status === 'ready')
    && camera.imageSize?.length === 2 && camera.imageSize.every(value => Number.isInteger(value) && value > 0)
    && camera.cameraMatrix?.length === 3 && camera.cameraMatrix.every(row => Array.isArray(row) && row.length === 3 && row.every(Number.isFinite))
    && camera.cameraMatrix[0][0] > 0 && camera.cameraMatrix[1][1] > 0
    && Array.isArray(camera.distortionCoefficients) && [4, 5, 8, 12, 14].includes(camera.distortionCoefficients.length)
    && camera.distortionCoefficients.every(Number.isFinite);
}

function listIntrinsicProfiles(root, getProgress = () => ({})) {
  if (!fs.existsSync(root)) return [];
  const profiles = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = path.join(root, entry.name);
    const sessionPath = path.join(directory, 'session.json');
    try {
      const session = readJson(sessionPath);
      // New pose sessions only inherit intrinsics; keep the source list focused
      // on the original calibration, regardless of how often cameras are moved.
      if (session.type === 'apriltag-pose-calibration') continue;
      const progress = getProgress({ ...session, directory, sessionPath });
      if (progress.invalidated || (progress.startedAt && progress.state !== 'complete')) continue;
      const analysis = path.join(directory, 'analysis');
      for (const variant of fs.readdirSync(analysis, { withFileTypes: true })) {
        if (!variant.isDirectory()) continue;
        const intrinsicPath = path.join(analysis, variant.name, 'intrinsics.json');
        if (!fs.existsSync(intrinsicPath)) continue;
        try {
          const intrinsics = readJson(intrinsicPath);
          const cameraIds = Object.keys(intrinsics.cameras || {}).filter(id => validIntrinsic(intrinsics.cameras[id])).sort();
          if (cameraIds.length < 2) continue;
          profiles.push({ id: `${entry.name}/${variant.name}`, label: `${entry.name} / ${variant.name}`,
            createdAt: session.createdAt, cameraIds, intrinsicsPath: intrinsicPath,
            cameras: session.cameras || [], cameraFacing: session.captureSettings?.cameraFacing || null });
        } catch { /* Ignore incomplete intrinsic files. */ }
      }
    } catch { /* Ignore directories without calibration metadata. */ }
  }
  return profiles.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || a.id.localeCompare(b.id));
}

function poseOptions(value = {}) {
  const family = String(value.family || '36H11').toUpperCase();
  if (!['16H5', '25H9', '36H10', '36H11'].includes(family)) throw new Error('Select a supported AprilTag family');
  const tagSizeM = Number(value.tagSizeM);
  if (!Number.isFinite(tagSizeM) || tagSizeM <= 0 || tagSizeM > 10) throw new Error('Enter the printed tag side length in meters (greater than 0, up to 10)');
  const referenceTagId = value.referenceTagId == null || value.referenceTagId === '' ? null : Number(value.referenceTagId);
  if (referenceTagId != null && (!Number.isInteger(referenceTagId) || referenceTagId < 0)) throw new Error('Reference tag ID must be a nonnegative integer or empty for automatic selection');
  const tagSizeOverridesM = {};
  const overrides = value.tagSizeOverridesM || {};
  if (typeof overrides !== 'object' || Array.isArray(overrides)) throw new Error('Tag size overrides must map tag IDs to sizes in meters');
  for (const [id, size] of Object.entries(overrides)) {
    if (!/^\d+$/.test(id) || !Number.isFinite(size) || size <= 0 || size > 10) throw new Error('Invalid tag size override');
    tagSizeOverridesM[String(Number(id))] = size;
  }
  return { family, tagSizeM, referenceTagId, tagSizeOverridesM };
}

function captureImages(manifestPath, phones) {
  const manifest = readJson(manifestPath);
  if (manifest.frames?.length !== 1) throw new Error('Pose calibration requires exactly one synchronized frame per camera');
  const root = path.dirname(manifestPath);
  const frame = manifest.frames[0];
  return phones.map(phone => {
    const matches = (frame.files || []).filter(file => file.cameraId === phone.id);
    const file = matches[0];
    if (matches.length !== 1 || !file.file || file.dropped || file.transferFailed) throw new Error(`Missing transferred pose image for ${phone.id}`);
    const imagePath = path.resolve(root, frame.folder, file.file);
    if (!inside(root, imagePath) || !fs.existsSync(imagePath)) throw new Error(`Invalid pose image for ${phone.id}`);
    return { cameraId: phone.id, imagePath };
  });
}

function runPython(executable, args, { signal }) {
  return new Promise((resolve, reject) => {
    execFile(executable, args, { windowsHide: true, signal, timeout: 20 * 60 * 1000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(signal.aborted ? 'Pose calibration cancelled' : String(stderr || error.message).trim().split(/\r?\n/).slice(-3).join(' ')));
      else resolve(stdout);
    });
  });
}

class PoseCalibration {
  constructor({ workspaceRoot, pythonExecutable, runProcess = runPython }) {
    this.workspaceRoot = workspaceRoot;
    this.pythonExecutable = pythonExecutable;
    this.runProcess = runProcess;
    this.job = { state: 'idle', phase: 'Ready' };
    this.controller = null;
  }

  get running() { return this.job.state === 'running'; }
  cancel() { this.controller?.abort(); }

  sessions(root) {
    if (!fs.existsSync(root)) return [];
    return fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).flatMap(entry => {
      try {
        const directory = path.join(root, entry.name);
        const session = readJson(path.join(directory, 'session.json'));
        if (session.type !== 'apriltag-pose-calibration') return [];
        const summaryPath = path.join(directory, 'analysis', 'apriltag-poses', 'calibration-summary.json');
        const result = session.status === 'complete' && fs.existsSync(summaryPath) ? readJson(summaryPath) : null;
        return [{ id: session.id, createdAt: session.createdAt, status: session.status, failure: session.failure, result }];
      } catch { return []; }
    }).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  start({ root, profile, phones, options: value, captureConfig, capture, onPhase = () => {} }) {
    if (this.running) throw new Error('Pose calibration is already running');
    if (!profile) throw new Error('Select a saved intrinsic calibration');
    if (phones.length < 2 || new Set(phones.map(phone => phone.id)).size !== phones.length) throw new Error('Select at least two distinct cameras');
    const options = poseOptions(value);
    const bytes = fs.readFileSync(profile.intrinsicsPath);
    const intrinsics = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
    for (const phone of phones) {
      if (!validIntrinsic(intrinsics.cameras?.[phone.id])) throw new Error(`No valid saved intrinsics for ${phone.id}`);
      const original = profile.cameras.find(camera => camera.id === phone.id);
      if (original?.serial && phone.serial !== original.serial) throw new Error(`The device for ${phone.id} differs from its intrinsic calibration`);
    }
    if (profile.cameraFacing && profile.cameraFacing !== captureConfig.cameraFacing) throw new Error('Use the camera facing from the intrinsic calibration');
    if (!fs.existsSync(this.pythonExecutable)) throw new Error('The calibration Python environment is missing');
    const id = `apriltag-poses-${new Date().toISOString().replace(/[-:.]/g, '')}-${randomUUID().slice(0, 8)}`;
    const directory = path.join(root, id);
    const output = path.join(directory, 'analysis', 'apriltag-poses');
    fs.mkdirSync(output, { recursive: true });
    const intrinsicsPath = path.join(output, 'intrinsics.json');
    fs.writeFileSync(intrinsicsPath, bytes);
    const session = { schemaVersion: 1, id, type: 'apriltag-pose-calibration', status: 'running',
      createdAt: new Date().toISOString(), cameras: phones, options, sourceIntrinsicProfileId: profile.id,
      sourceIntrinsicsSha256: createHash('sha256').update(bytes).digest('hex'),
      captureSettings: { cameraFacing: captureConfig.cameraFacing, captureKind: 'yuv-jpeg', frameCount: 1, phaseStaggerMs: 0, alignBeforeCapture: true } };
    const persist = () => writeJson(path.join(directory, 'session.json'), session);
    persist();
    const controller = this.controller = new AbortController();
    this.job = { state: 'running', sessionId: id, phase: 'Capturing one synchronized image per camera', startedAt: session.createdAt, result: null, failure: null };
    const phase = message => { this.job.phase = message; onPhase(message); };
    const check = () => { if (controller.signal.aborted) throw new Error('Pose calibration cancelled'); };
    this.completion = (async () => {
      phase(this.job.phase);
      const transferred = await capture({ ...captureConfig, frameCount: 1, phaseStaggerMs: 0, alignBeforeCapture: true,
        captureKind: 'yuv-jpeg', sessionPrefix: `apriltag-${id.slice(-8)}-pose-001` });
      check();
      const images = captureImages(transferred.manifestPath, phones);
      session.manifestPath = transferred.manifestPath;
      persist();
      const requestPath = path.join(directory, 'pose-input.json');
      writeJson(requestPath, { sessionId: id, sourceIntrinsicProfileId: profile.id, intrinsicsPath, images, options });
      phase('Detecting AprilTags and jointly solving cameras and tags with fixed intrinsics');
      await this.runProcess(this.pythonExecutable, [path.join(this.workspaceRoot, 'scripts', 'calibration', '04_calibrate_tag_poses.py'),
        '--input', requestPath, '--output-dir', output], { signal: controller.signal });
      check();
      const result = readJson(path.join(output, 'calibration-summary.json'));
      // Intrinsics are a byte-for-byte snapshot, never a solver output.
      if (!fs.readFileSync(intrinsicsPath).equals(bytes)) throw new Error('The solver changed the fixed intrinsic snapshot');
      session.status = 'complete';
      session.completedAt = new Date().toISOString();
      persist();
      Object.assign(this.job, { state: 'complete', completedAt: session.completedAt, result,
        phase: result.status === 'ready' ? 'New camera pose profile ready' : 'Pose solution needs review: inspect camera coverage and geometry' });
      return result;
    })().catch(error => {
      session.status = controller.signal.aborted ? 'cancelled' : 'failed';
      session.failure = error.message;
      session.completedAt = new Date().toISOString();
      persist();
      Object.assign(this.job, { state: session.status, failure: error.message, phase: error.message, completedAt: session.completedAt });
      return null;
    }).finally(() => { if (this.controller === controller) this.controller = null; });
    return this.job;
  }
}

module.exports = { PoseCalibration, listIntrinsicProfiles, poseOptions, captureImages, validIntrinsic };
