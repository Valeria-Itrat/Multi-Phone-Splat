const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const net = require('node:net');
const { spawn } = require('node:child_process');

const read = (file, fallback = null) => { try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return fallback; } };
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2));
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(`${file}.tmp`, file); break; }
    catch (error) { if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 9) throw error; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30); }
  }
};
const alive = pid => { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch { return false; } };
const inside = (root, file) => { const rel = path.relative(root, file); return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`); };
const idFor = folder => crypto.createHash('sha256').update(path.resolve(folder).toLowerCase()).digest('hex').slice(0, 20);

function validatePrompts(manifest, value) {
  const turns = manifest.upright_quarter_turns || 0;
  const [w, h] = turns % 2 ? [...manifest.image_size].reverse() : manifest.image_size;
  if (value.turns !== turns) throw new Error('Image orientation changed. Reload the subject selection.');
  const cameras = {};
  for (const camera of manifest.cameras) {
    const first = manifest.frames.find(f => f.views.some(v => v.camera === camera))?.frame;
    const p = value.cameras?.[camera];
    if (!p || p.frame !== first) throw new Error(`Select the subject in the first available image of ${camera}.`);
    const b = p.box;
    if (!Array.isArray(b) || b.length !== 4 || !b.every(Number.isFinite) || b[0] < 0 || b[1] < 0 || b[2] > w || b[3] > h || b[2] - b[0] < 6 || b[3] - b[1] < 6) {
      throw new Error(`Draw a subject box inside ${camera}'s image (at least 6 × 6 pixels).`);
    }
    cameras[camera] = { frame: first, box: b };
    for (const kind of ['positive', 'negative']) {
      const points = p[kind] || [];
      if (!Array.isArray(points) || points.length > 100 || points.some(pt => !Array.isArray(pt) || pt.length !== 2 || !pt.every(Number.isFinite) || pt[0] < 0 || pt[0] > w || pt[1] < 0 || pt[1] > h)) throw new Error(`Invalid SAM points for ${camera}.`);
      if (points.length) cameras[camera][kind] = points;
    }
  }
  return { turns, cameras };
}

class AtgsService {
  constructor({ root, outputRoot, calibrationPython, isBusy = () => false, inputs = () => ({}) }) {
    this.root = root; this.outputRoot = outputRoot; this.calibrationPython = calibrationPython; this.isBusy = isBusy; this.inputs = inputs;
    this.stateRoot = path.join(root, '.camerascope', 'atgs');
    this.active = null; this.viewers = new Map();
    const candidates = [process.env.ATGS_RUNTIME_ROOT, path.join(root, 'experiments', 'at-gs-20261007'), path.join(os.homedir(), 'Documents', 'Multi-Phone-Splat', 'experiments', 'at-gs-20261007')].filter(Boolean);
    this.runtime = path.resolve(candidates.find(p => fs.existsSync(path.join(p, '.venv', 'Scripts', 'python.exe'))) || candidates[0]);
  }
  runtimeInfo() {
    const needed = ['.venv/Scripts/python.exe', 'AT-GS/train.py', 'AT-GS/models/raft-things.pth', 'env.ps1', 'sam-segmentation/sam2.1_hiera_large.pt', 'sam-segmentation/sam2/sam2/build_sam.py'];
    const missing = needed.filter(p => !fs.existsSync(path.join(this.runtime, p)));
    if (!fs.existsSync(this.calibrationPython)) missing.push('Calibration Python');
    return { ready: !missing.length, path: this.runtime, missing };
  }
  get running() { return Boolean(this.active || alive(read(path.join(this.stateRoot, 'job-lock.json'))?.ownerPid)); }
  runs() {
    const folders = new Map();
    const output = path.join(this.outputRoot(), 'atgs');
    if (fs.existsSync(output)) for (const e of fs.readdirSync(output, { withFileTypes: true })) if (e.isDirectory()) folders.set(path.join(output, e.name), false);
    const imported = read(path.join(this.stateRoot, 'imports.json'), []);
    const registry = read(path.join(path.dirname(this.runtime), 'atgs-standalone', 'sessions.json'), {});
    for (const folder of [...imported, ...Object.values(registry)]) if (typeof folder === 'string' && !folders.has(path.resolve(folder))) folders.set(path.resolve(folder), true);
    return [...folders].flatMap(([directory, external]) => {
      const manifest = read(path.join(directory, 'manifest.json'));
      const job = read(path.join(directory, 'app-job.json'), {});
      if (!manifest && !job.session) return [];
      const training = read(path.join(directory, 'training-status.json'), {});
      if (external && training.status !== 'trained') return [];
      const status = job.status === 'running' && !alive(job.ownerPid) ? 'interrupted' : job.status;
      let state = training.status === 'trained' ? 'trained' : fs.existsSync(path.join(directory, 'mask-report.json')) ? 'masks_ready' : manifest ? 'prepared' : 'new';
      if (status && !['complete'].includes(status) && !external) state = status;
      const id = idFor(directory), viewer = this.viewers.get(id);
      return [{ id, directory, external, session: path.basename(manifest?.source_capture || job.session || directory), source: manifest?.source_capture || job.session,
        frames: manifest?.frame_count || 0, cameras: manifest?.camera_count || 0, state, action: job.action, error: job.error,
        stage: training.stage, completedFrames: training.completedFrames, seconds: training.seconds,
        hasPrompts: fs.existsSync(path.join(directory, 'prompts.json')), hasMasks: fs.existsSync(path.join(directory, 'mask-report.json')), hasPreview: fs.existsSync(path.join(directory, 'mask-preview-report.json')),
        locked: external || fs.existsSync(path.join(directory, 'training-inputs.json')),
        viewer: viewer ? { state: viewer.state, error: viewer.error } : null,
        modified: fs.statSync(path.join(directory, manifest ? 'manifest.json' : 'app-job.json')).mtimeMs }];
    }).sort((a, b) => b.modified - a.modified);
  }
  run(id) {
    if (typeof id !== 'string' || !/^[a-f0-9]{20}$/.test(id)) throw new Error('Choose an AT-GS run.');
    const run = this.runs().find(r => r.id === id);
    if (!run) throw new Error('AT-GS run not found.');
    return run;
  }
  detail(id) {
    const run = this.run(id);
    const manifest = read(path.join(run.directory, 'manifest.json'));
    const logs = path.join(run.directory, 'app.log');
    let log = '';
    if (fs.existsSync(logs)) { const fd = fs.openSync(logs, 'r'); try { const n = fs.fstatSync(fd).size; const bytes = Buffer.alloc(Math.min(n, 12000)); fs.readSync(fd, bytes, 0, bytes.length, n - bytes.length); log = bytes.toString('utf8'); } finally { fs.closeSync(fd); } }
    const training = read(path.join(run.directory, 'training-status.json'), {});
    if (typeof training.logFile === 'string' && /^[a-z]+-\d+\.log$/.test(training.logFile)) {
      const file = path.join(run.directory, 'logs', training.logFile);
      if (fs.existsSync(file)) { const fd = fs.openSync(file, 'r'); try { const n = fs.fstatSync(fd).size, bytes = Buffer.alloc(Math.min(n, 6000)); fs.readSync(fd, bytes, 0, bytes.length, n - bytes.length); log += '\n\n' + training.logFile + '\n' + bytes.toString('utf8').replace(/\r/g, '\n'); } finally { fs.closeSync(fd); } }
    }
    return { ...run, manifest, prompts: read(path.join(run.directory, 'prompts.json')), log };
  }
  acquire() {
    if (this.active || this.isBusy()) throw new Error('Another workflow is running. Wait for it to finish or stop it first.');
    if (this.viewerStarting || [...this.viewers.values()].some(v => ['starting', 'ready'].includes(v.state))) throw new Error('Stop the AT-GS renderer in Review before starting generation to release its GPU memory.');
    const runtime = this.runtimeInfo();
    if (!runtime.ready) throw new Error(`AT-GS runtime is incomplete: ${runtime.missing.join(', ')}`);
    const lock = path.join(this.stateRoot, 'job-lock.json');
    const previous = read(lock);
    if (previous && alive(previous.ownerPid)) throw new Error('AT-GS generation is already running in another dashboard window.');
    if (previous) fs.unlinkSync(lock);
    fs.mkdirSync(this.stateRoot, { recursive: true });
    fs.writeFileSync(lock, JSON.stringify({ ownerPid: process.pid }), { flag: 'wx' });
    return () => { if (read(lock)?.ownerPid === process.pid) fs.unlinkSync(lock); };
  }
  launch(request, statusFolder) {
    const jobId = crypto.randomUUID();
    const requestPath = path.join(statusFolder, `request-${jobId}.json`);
    write(requestPath, { ...request, runtime: this.runtime, calibrationPython: this.calibrationPython, parentPid: process.pid, jobId });
    const log = fs.openSync(path.join(statusFolder, request.action === 'viewer' ? 'viewer.log' : 'app.log'), 'a');
    let child;
    try { child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(this.root, 'scripts', 'atgs', 'launch.ps1'), '-RequestPath', requestPath], { cwd: this.root, windowsHide: true, stdio: ['ignore', log, log] }); }
    finally { fs.closeSync(log); }
    return { child, jobId };
  }
  start(request, run, release) {
    const job = { action: request.action, status: 'running', ownerPid: process.pid, session: request.session || run.source, startedAt: new Date().toISOString() };
    const marker = path.join(run.directory, 'app-job.json');
    write(marker, job);
    let handle;
    try { handle = this.launch({ ...request, run: run.directory }, run.directory); }
    catch (error) { write(marker, { ...job, status: 'failed', error: error.message }); release(); throw error; }
    const active = { ...handle, run, job, marker, release }; this.active = active;
    let finished = false;
    const finish = (code, error) => {
      if (finished) return; finished = true;
      if (!active.cancelled) write(marker, { ...job, status: code === 0 ? 'complete' : 'failed', error: error?.message || (code ? 'AT-GS failed. See the process log for details.' : null), finishedAt: new Date().toISOString() });
      if (this.active === active) this.active = null;
      release();
    };
    handle.child.once('error', e => finish(1, e)); handle.child.once('close', code => finish(code ?? 1));
    return this.run(run.id);
  }
  prepare(value) {
    const session = path.resolve(String(value.session || ''));
    if (!value.session || !fs.existsSync(path.join(session, 'frame-manifest.json'))) throw new Error('Choose a capture folder containing frame-manifest.json.');
    const downscale = Number(value.downscale ?? 3), turns = Number(value.turns ?? 1);
    if (![1, 2, 3, 4].includes(downscale) || ![0, 1, 2, 3].includes(turns)) throw new Error('Choose a valid image resolution and orientation.');
    if (value.calibration && value.dataset) throw new Error('Choose either a calibration or a prepared dataset.');
    const calibration = value.calibration ? path.resolve(value.calibration) : null;
    const dataset = value.dataset ? path.resolve(value.dataset) : null;
    if (calibration && !fs.existsSync(calibration)) throw new Error('Calibration path does not exist.');
    if (dataset && !fs.existsSync(path.join(dataset, 'train_meta.json'))) throw new Error('Prepared dataset must contain train_meta.json.');
    const release = this.acquire();
    try {
      const name = path.basename(session).replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 50);
      const directory = path.join(this.outputRoot(), 'atgs', `${new Date().toISOString().replace(/[:.]/g, '-')}_${name}_${crypto.randomBytes(4).toString('hex')}`);
      fs.mkdirSync(directory, { recursive: true });
      return this.start({ action: 'prepare', session, calibration, dataset, downscale, turns }, { directory, id: idFor(directory) }, release);
    } catch (e) { release(); throw e; }
  }
  action(id, action) {
    if (!['preview', 'masks', 'train'].includes(action)) throw new Error('Unknown generation action.');
    const run = this.run(id);
    if (run.external) throw new Error('Imported experiments are read-only. Create a new run to train again.');
    if (!run.hasPrompts) throw new Error('Save a subject selection for every camera first.');
    if (action !== 'train' && run.locked) throw new Error('Training has started. Create a new run to change masks.');
    if (action === 'train' && !run.hasMasks) throw new Error('Generate masks for the full sequence before training.');
    const release = this.acquire();
    return this.start({ action }, run, release);
  }
  savePrompts(id, value) {
    const run = this.run(id);
    if (run.locked || run.state === 'running') throw new Error('This run is locked. Create a new run to change the subject.');
    const manifest = read(path.join(run.directory, 'manifest.json'));
    if (!manifest) throw new Error('Wait for dataset preparation to finish.');
    const prompts = validatePrompts(manifest, value);
    write(path.join(run.directory, 'prompts.json'), prompts);
    // Only completion markers are invalidated. Prior images stay available until
    // regenerated; they can never authorize training with different prompts.
    for (const file of ['mask-report.json', 'mask-preview-report.json']) {
      const target = path.join(run.directory, file); if (fs.existsSync(target)) fs.unlinkSync(target);
    }
    return { prompts };
  }
  importRun(folder) {
    if (!folder || typeof folder !== 'string') throw new Error('Enter the existing AT-GS run folder.');
    folder = path.resolve(folder);
    const manifest = read(path.join(folder, 'manifest.json')), cfg = read(path.join(folder, 'config.json'));
    if (!manifest?.frames?.length || read(path.join(folder, 'training-status.json'))?.status !== 'trained' || !cfg || path.resolve(cfg.output_path) !== path.join(folder, 'output')) throw new Error('Choose a completed AT-GS experiment folder with manifest.json, config.json and training-status.json.');
    const file = path.join(this.stateRoot, 'imports.json');
    write(file, [...new Set([...read(file, []), folder])]);
    return this.run(idFor(folder));
  }
  image(id, camera, frame, review, preview) {
    const run = this.run(id), manifest = read(path.join(run.directory, 'manifest.json'));
    if (!/^cam-\d+$/.test(camera || '') || !Number.isInteger(frame) || frame < 0 || !manifest?.frames.some(f => f.frame === frame && f.views.some(v => v.camera === camera))) throw new Error('Camera view does not belong to this run.');
    if (review && !fs.existsSync(path.join(run.directory, preview ? 'mask-preview-report.json' : 'mask-report.json'))) throw new Error('Generate the masks for the current subject selection first.');
    const file = review ? path.join(run.directory, preview ? 'mask-preview' : 'mask-review', `${camera}-f${String(frame).padStart(3, '0')}.jpg`) : path.join(run.directory, 'dataset', `frame_${frame}`, 'images', `${camera}.jpg`);
    if (!fs.existsSync(file) || !inside(fs.realpathSync(run.directory), fs.realpathSync(file))) throw new Error('Image is not available yet.');
    return file;
  }
  async stop() {
    const active = this.active;
    if (!active) return { stopped: true };
    active.cancelled = true;
    await this.kill(active.child);
    write(active.marker, { ...active.job, status: 'cancelled', finishedAt: new Date().toISOString() });
    if (this.active === active) this.active = null;
    active.release();
    return { stopped: true };
  }
  async kill(child) {
    if (!child?.pid || child.exitCode !== null || child.signalCode) return;
    if (process.platform !== 'win32') { child.kill(); return; }
    await new Promise((resolve, reject) => { const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }); killer.once('error', reject); killer.once('close', code => code && alive(child.pid) ? reject(new Error('Could not stop the AT-GS process tree.')) : resolve()); });
  }
  async startViewer(id) {
    if (this.viewerStarting) throw new Error('A renderer is already starting. Wait for it to finish.');
    const run = this.run(id);
    if (run.state !== 'trained') throw new Error('Complete training before opening the native viewer.');
    if (this.active || this.isBusy() || alive(read(path.join(this.stateRoot, 'job-lock.json'))?.ownerPid)) throw new Error('Wait for generation to finish before starting the renderer.');
    const existing = this.viewers.get(id);
    if (existing && ['starting', 'ready'].includes(existing.state)) return { state: existing.state };
    if (!this.runtimeInfo().ready) throw new Error('AT-GS runtime is not available.');
    this.viewerStarting = true;
    try {
    // Keep at most one application renderer resident on the GPU.
    for (const key of this.viewers.keys()) await this.stopViewer(key);
    const port = await new Promise((resolve, reject) => { const server = net.createServer(); server.once('error', reject); server.listen(0, '127.0.0.1', () => { const p = server.address().port; server.close(() => resolve(p)); }); });
    const folder = path.join(this.stateRoot, 'viewers', id), statusPath = path.join(folder, 'status.json');
    const handle = this.launch({ action: 'viewer', run: run.directory, port, statusPath }, folder);
    const viewer = { ...handle, port, statusPath, state: 'starting' }; this.viewers.set(id, viewer);
    viewer.child.once('error', e => { viewer.state = 'failed'; viewer.error = e.message; });
    viewer.child.once('close', code => { clearInterval(viewer.timer); if (viewer.state !== 'stopped') { viewer.state = 'failed'; viewer.error = `Renderer exited (${code}). See ${path.join(folder, 'viewer.log')}`; } });
    viewer.timer = setInterval(() => { const status = read(statusPath); if (status?.launchId === viewer.jobId && status.status === 'ready') { viewer.state = 'ready'; clearInterval(viewer.timer); } }, 500);
    viewer.timer.unref();
    return { state: viewer.state };
    } finally { this.viewerStarting = false; }
  }
  async stopViewer(id) { const v = this.viewers.get(id); if (v) { v.state = 'stopped'; clearInterval(v.timer); await this.kill(v.child); } return { stopped: true }; }
  async proxy(id, endpoint, query, res) {
    this.run(id);
    const v = this.viewers.get(id);
    if (!v || v.state !== 'ready') throw new Error('Start the native renderer from AT-GS Review.');
    const params = new URLSearchParams(query); params.delete('run');
    const result = await fetch(`http://127.0.0.1:${v.port}/api/${endpoint}?${params}`, { signal: AbortSignal.timeout(60000) });
    const bytes = Buffer.from(await result.arrayBuffer());
    const headers = { 'Content-Type': result.headers.get('Content-Type'), 'Cache-Control': 'no-store', 'Content-Length': bytes.length };
    for (const key of ['X-Render-Ms', 'X-Surfel-Count']) if (result.headers.has(key)) headers[key] = result.headers.get(key);
    res.writeHead(result.status, headers); res.end(bytes);
  }
  async handle(req, res, url, body, json) {
    const route = url.pathname.slice('/api/atgs'.length), id = url.searchParams.get('run');
    if (req.method !== 'GET') {
      if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) return json(res, 403, { error: 'Cross-origin AT-GS writes are not allowed.' });
      if (!String(req.headers['content-type']).startsWith('application/json')) return json(res, 415, { error: 'Expected application/json.' });
    }
    if (req.method === 'GET') {
      if (route === '') return json(res, 200, { runtime: this.runtimeInfo(), runs: this.runs(), busy: this.running, ...this.inputs() });
      if (route === '/run') return json(res, 200, this.detail(id));
      if (route === '/meta' || route === '/render') return this.proxy(id, route.slice(1), url.searchParams, res);
      if (route === '/image' || route === '/review-image') { const file = this.image(id, url.searchParams.get('camera'), Number(url.searchParams.get('frame')), route === '/review-image', url.searchParams.get('preview') === '1'); const data = fs.readFileSync(file); res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' }); return res.end(data); }
    }
    if (req.method === 'POST') {
      const value = await body(req);
      if (route === '/prepare') return json(res, 202, this.prepare(value));
      if (route === '/import') return json(res, 200, this.importRun(value.directory));
      if (route === '/action') return json(res, 202, this.action(value.run, value.action));
      if (route === '/prompts') return json(res, 200, this.savePrompts(value.run, value.prompts));
      if (route === '/stop') { if (!this.active && this.running) throw new Error('Generation belongs to another dashboard server. Stop it from the window that started it.'); return json(res, 200, await this.stop()); }
      if (route === '/viewer') return json(res, 202, await this.startViewer(value.run));
      if (route === '/viewer/stop') return json(res, 200, await this.stopViewer(value.run));
    }
    return json(res, 404, { error: 'AT-GS endpoint not found.' });
  }
}
module.exports = { AtgsService, validatePrompts, idFor };
