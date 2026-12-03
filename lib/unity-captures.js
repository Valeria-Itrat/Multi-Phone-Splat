const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

async function listUnityCaptures(root) {
  let sets;
  try { sets = await fs.readdir(root, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const runs = [];
  for (const set of sets.filter(entry => entry.isDirectory())) {
    for (const take of await fs.readdir(path.join(root, set.name), { withFileTypes: true })) {
      if (!take.isDirectory()) continue;
      const id = set.name + '/' + take.name;
      const stat = await fs.lstat(path.join(root, id, 'frames.json')).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (stat?.isFile()) runs.push({ id, modified: stat.mtimeMs, size: stat.size });
    }
  }
  return runs.sort((a, b) => b.modified - a.modified);
}

const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
function unityFrames(meta) {
  if (!positiveInteger(meta.width) || !positiveInteger(meta.height) || !positiveInteger(meta.captureFPS)
      || !positiveInteger(meta.numFrames) || !Array.isArray(meta.frames) || meta.frames.length !== meta.numFrames)
    throw new Error('Incomplete Unity frames.json or invalid image dimensions / timing.');
  if (!Array.isArray(meta.cameras) || !meta.cameras.length) throw new Error('No Unity cameras recorded.');
  const ids = new Map();
  for (const camera of meta.cameras) {
    const match = /^Cam_(\d+)$/i.exec(camera.name);
    if (!match) throw new Error('Expected calibrated camera names such as Cam_01.');
    const id = 'cam-' + Number(match[1]);
    if ([...ids.values()].includes(id)) throw new Error('Duplicate Unity camera ID.');
    ids.set(camera.name, id);
  }
  let hasProjection = true;
  let previousTime = -1;
  const frames = meta.frames.map((frame, index) => {
    if (frame.frame !== index || !Array.isArray(frame.poses) || frame.poses.length !== ids.size)
      throw new Error('Unity capture has missing frames or camera views.');
    const time = Math.round(frame.t_ref * 1e9);
    if (!Number.isFinite(frame.t_ref) || !Number.isSafeInteger(time) || time <= previousTime)
      throw new Error('Unity frame timestamps must increase.');
    previousTime = time;
    const folder = 'frame_' + String(index).padStart(6, '0');
    const seen = new Set();
    const files = frame.poses.map(pose => {
      const cameraId = ids.get(pose.camera);
      if (!cameraId || seen.has(cameraId)) throw new Error('Unknown or duplicate camera in Unity frame.');
      seen.add(cameraId);
      const image = pose.camera + '/' + folder + '.png';
      if (typeof pose.image !== 'string' || pose.image.replaceAll('\\', '/') !== image)
        throw new Error('Unexpected Unity image path.');
      if (![pose.px, pose.py, pose.pz, pose.qx, pose.qy, pose.qz, pose.qw].every(Number.isFinite) ||
          Math.abs(Math.hypot(pose.qx, pose.qy, pose.qz, pose.qw) - 1) > 0.001)
        throw new Error('Invalid Unity camera pose.');
      if (!pose.pinhole || ![pose.fx, pose.fy, pose.cx, pose.cy].every(Number.isFinite) || pose.fx <= 0 || pose.fy <= 0)
        hasProjection = false;
      return { cameraId, file: cameraId + '.png', image };
    });
    return { sequenceIndex: index, groupedLeaderNs: time, folder, files };
  });
  return { frames, hasProjection };
}

async function writeUnitySession(root, output, run, referenceOriginals) {
  const { id } = run;
  const take = path.join(root, id);
  const raw = await fs.readFile(path.join(take, 'frames.json'), 'utf8');
  const meta = JSON.parse(raw.replace(/^\uFEFF/, ''));
  const { frames, hasProjection } = unityFrames(meta);
  const key = createHash('sha256').update(id).update('\0').update(raw).digest('hex').slice(0, 16);
  const session = 'unity-' + id.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 70) + '-' + key;
  const framesRoot = path.join(output, 'frames');
  const destination = path.join(framesRoot, session);
  const unity = { source: id, hasProjection, profileId: meta.calibrationProfileId || null };
  if (referenceOriginals) Object.assign(unity, { layout: 'camera-folders', modified: run.modified, size: run.size });
  const result = { session, frameCount: frames.length, cameraCount: meta.cameras.length, unity };
  async function alreadyImported() {
    try { return (await fs.stat(path.join(destination, 'frame-manifest.json'))).isFile(); }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  }
  if (await alreadyImported()) return result;
  await fs.mkdir(framesRoot, { recursive: true });
  // Stage outside the catalog. Rename publishes all images and both manifests together.
  const stage = await fs.mkdtemp(path.join(output, '.unity-import-'));
  try {
    const realTake = await fs.realpath(take);
    for (const frame of frames) {
      for (const file of frame.files) {
        file.device = file.cameraId;
        file.frameNumber = frame.sequenceIndex;
      }
      // Keep the simulator's per-camera PNGs in place. "folder" is the
      // logical frame name used by reconstruction and its output folders.
      if (referenceOriginals) {
        frame.folder = frame.folder.replace('frame_', 'frame-');
        continue;
      }
      const dir = path.join(stage, frame.folder);
      await fs.mkdir(dir);
      for (const file of frame.files) {
        const source = path.join(realTake, file.image);
        if (await fs.realpath(source) !== source) throw new Error('Unity camera images must be inside the take.');
        const dest = path.join(dir, file.file);
        await fs.copyFile(source, dest);
        const handle = await fs.open(dest, 'r');
        const header = Buffer.alloc(24);
        try { await handle.read(header, 0, header.length, 0); } finally { await handle.close(); }
        if (header.toString('hex', 0, 8) !== '89504e470d0a1a0a' || header.toString('ascii', 12, 16) !== 'IHDR'
            || header.readUInt32BE(16) !== meta.width || header.readUInt32BE(20) !== meta.height)
          throw new Error('Invalid PNG or dimensions for ' + file.image);
        delete file.image;
      }
    }
    await fs.writeFile(path.join(stage, 'unity-frames.json'), raw);
    await fs.writeFile(path.join(stage, 'frame-manifest.json'), JSON.stringify({
      session, createdAt: meta.createdUtcIso, source: 'unity', unity,
      intervalNs: Math.round(1e9 / meta.captureFPS), frames
    }));
    // OneDrive and the Windows indexer can briefly hold a just-copied PNG.
    for (let attempt = 0; ; attempt++) {
      try { await fs.rename(stage, destination); break; }
      catch (error) {
        if (await alreadyImported()) break;
        if (attempt >= 7 || !['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
        await delay(75 * (attempt + 1));
      }
    }
    return result;
  } finally { await fs.rm(stage, { recursive: true, force: true }); }
}

async function importUnityCapture(root, output, id) {
  const run = (await listUnityCaptures(root)).find(item => item.id === id);
  if (!run) throw new Error('Select a completed Unity capture.');
  return writeUnitySession(root, output, run, path.relative(root, output) === '');
}

// Re-scan on catalog reads. Concurrent dashboard tabs share one scan and
// unchanged takes only require a stat, even for long capture sequences.
function createUnityCaptureIndex(root) {
  let indexed = new Map();
  let pending;
  async function scan() {
    const next = new Map();
    const issues = [];
    for (const run of await listUnityCaptures(root)) {
      const previous = indexed.get(run.id);
      try {
        let session = previous?.session;
        if (!previous || previous.modified !== run.modified || previous.size !== run.size ||
            !(await fs.stat(path.join(root, 'frames', session, 'frame-manifest.json')).catch(() => null))?.isFile()) {
          ({ session } = await writeUnitySession(root, root, run, true));
        }
        next.set(run.id, { ...run, session });
      } catch (error) { issues.push(run.id + ': ' + error.message); }
    }
    indexed = next;
    return issues;
  }
  return {
    refresh() {
      if (!pending) pending = scan().finally(() => { pending = null; });
      return pending;
    },
    includes(source, session) { return indexed.get(source)?.session === session; }
  };
}

async function originalUnityImage(root, source, image) {
  const parts = String(source).split('/');
  if (parts.length !== 2 || !parts.every(part => part && part !== '.' && part !== '..' && !/[\\:\0]/.test(part)) ||
      !/^Cam_\d+\/frame_\d{6,}\.png$/i.test(image)) return null;
  const realRoot = await fs.realpath(root);
  const file = path.join(realRoot, ...parts, image);
  try { return await fs.realpath(file) === file && (await fs.stat(file)).isFile() ? file : null; }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null; throw error; }
}

module.exports = { listUnityCaptures, importUnityCapture, unityFrames, createUnityCaptureIndex, originalUnityImage };
