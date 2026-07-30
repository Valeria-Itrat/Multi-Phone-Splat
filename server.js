const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const dgram = require('dgram');
const { CAPTURE_STAGES, CameraScopeCaptureService, parseCliJson, selectedPhones } = require('./lib/camerascope-capture');
const {
  DEFAULT_COLOR_PROCESSING,
  applyColorProcessing,
  autoColorSnapshot,
  cloneColorProcessing,
  colorProcessingMatches,
  mergeColorProcessing,
  readColorProcessing,
  resetColorProcessing,
  summarizeColorProcessing
} = require('./lib/camerascope-color');
const {
  DEFAULT_CHARUCO,
  cancelSession: cancelCharucoSession,
  completeSession: completeCharucoSession,
  createSession: createCharucoSession,
  loadLatestSession: loadLatestCharucoSession,
  markSessionArmed: markCharucoSessionArmed,
  markSessionArmFailed: markCharucoSessionArmFailed,
  markSessionSolved: markCharucoSessionSolved,
  recordPose: recordCharucoPose,
  resumeSession: resumeCharucoSession,
  validateCharucoConfig
} = require('./lib/charuco-calibration');

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const CONFIG = path.join(ROOT, '.camerascope', 'webapp-config.json');
const PORT = Number(process.env.PORT || 4173);
const PHONE_INVENTORY = [
  ['192.168.50.101', 'ZY22FT5P9Z'],
  ['192.168.50.102', 'ZY22D6TCB4'],
  ['192.168.50.103', 'ZY22GWLVGK'],
  ['192.168.50.104', 'ZY22F5KW3M'],
  ['192.168.50.105', 'ZY22G3DNSR'],
  ['192.168.50.106', 'ZY22GV79Q4'],
  ['192.168.50.107', 'ZY22G39ZN4'],
  ['192.168.50.108', 'ZD2224GFNF']
];
const DEFAULTS = {
  phones: PHONE_INVENTORY.map(([ip, serial], i) => ({ id: `cam-${i + 1}`, name: `CAM ${String(i + 1).padStart(2,'0')}`, ip, serial, enabled: true, previewUrl: '' })),
  iso: 100, exposureMs: 8, frameRate: 30, duration: 5, cameraFacing: 'rear', captureKind: 'yuv-jpeg', jpegQuality: 90,
  frameCount: 90, sessionPrefix: 'multi-phone-splat', alignBeforeCapture: true, intervalMode: 'auto', syncSamples: 30,
  wakeBeforeCapture: false, cameraScopeRoot: 'C:\\Users\\EXP_Research\\Documents\\GitHub\\CameraScope', pythonExecutable: 'python', adbExecutable: 'adb',
  pcIp: '192.168.50.10', outputRoot: 'captures\\multi-phone-splat', colorLeaderId: 'cam-1', charucoAutoIntervalMs: 2000, photometricAutoIntervalMs: 2000,
  colorProcessing: cloneColorProcessing(DEFAULT_COLOR_PROCESSING), charuco: { ...DEFAULT_CHARUCO }
};
let config = loadConfig();
let job;
let gateway = null;
let gatewayLogs = [];
const MTX_DIR = path.join(ROOT, 'tools', 'mediamtx');
const MTX_EXE = path.join(MTX_DIR, 'mediamtx.exe');
const MTX_CONFIG = path.join(ROOT, '.camerascope', 'mediamtx.generated.yml');
const VIDEO_PORT_BASE = 5004;
const META_PORT_BASE = 6004;
const execFileAsync = promisify(execFile);
const cameraScopeCli = () => path.join(config.cameraScopeRoot || DEFAULTS.cameraScopeRoot, 'scripts', 'camerascope_cli.py');
const CALIBRATION_PYTHON = path.join(ROOT, '.venv-calibration', 'Scripts', 'python.exe');
const CALIBRATION_SCRIPT = path.join(ROOT, 'scripts', 'charuco_calibrate.py');
const PHOTOMETRIC_SCRIPT = path.join(ROOT, 'scripts', 'photometric_calibrate.py');
let calibrationJob = { state: 'idle', mode: null, phase: 'Ready', result: null, failure: null };
let photometricJob = { state: 'idle', phase: 'Ready', result: null, failure: null };
let photometricAutoCapture = {
  active: false,
  intervalMs: Number(config.photometricAutoIntervalMs || 2000),
  timer: null,
  sessionId: null,
  status: 'idle',
  nextCaptureAt: null,
  lastCapturedAt: null,
  captureCount: 0,
  failure: null
};
let charucoAutoCapture = {
  active: false,
  intervalMs: Number(config.charucoAutoIntervalMs || 2000),
  timer: null,
  sessionId: null,
  status: 'idle',
  nextCaptureAt: null,
  lastCapturedAt: null,
  captureCount: 0,
  failure: null
};

function routeFor(index) {
  return { name: `cam-${index + 1}`, videoPort: VIDEO_PORT_BASE + index * 2, metadataPort: META_PORT_BASE + index * 2, webrtcUrl: `http://127.0.0.1:8889/cam-${index + 1}?controls=false&muted=true&autoplay=true&playsInline=true` };
}
function gatewayConfig() {
  const paths = config.phones.map((_, i) => {
    const r = routeFor(i);
    return `  ${r.name}:\n    source: udp+rtp://0.0.0.0:${r.videoPort}\n    rtpSDP: |\n      v=0\n      o=- 0 0 IN IP4 127.0.0.1\n      s=CameraScope ${r.name}\n      c=IN IP4 0.0.0.0\n      t=0 0\n      m=video ${r.videoPort} RTP/AVP 96\n      a=rtpmap:96 H264/90000\n      a=fmtp:96 packetization-mode=1\n`;
  }).join('');
  return `logLevel: info\napi: true\napiAddress: 127.0.0.1:9997\nrtsp: false\nrtmp: false\nhls: false\nsrt: false\nplayback: false\nwebrtc: true\nwebrtcAddress: :8889\nwebrtcAllowOrigins: ['*']\nwebrtcLocalUDPAddress: :8189\nwebrtcLocalTCPAddress: :8189\npaths:\n${paths}`;
}
async function readGatewayPaths() {
  try {
    const response = await fetch('http://127.0.0.1:9997/v3/paths/list', { signal: AbortSignal.timeout(800) });
    if (!response.ok) return null;
    const payload = await response.json();
    return Array.isArray(payload.items) ? payload.items : [];
  } catch { return null; }
}
async function startGateway() {
  if (await readGatewayPaths()) {
    await configurePhonesRepeated();
    return;
  }
  if (gateway) return;
  if (!fs.existsSync(MTX_EXE)) throw new Error('Local MediaMTX runtime is missing');
  fs.mkdirSync(path.dirname(MTX_CONFIG), { recursive: true });
  fs.writeFileSync(MTX_CONFIG, gatewayConfig());
  gatewayLogs = [];
  const child = spawn(MTX_EXE, [MTX_CONFIG], { cwd: MTX_DIR, windowsHide: true });
  gateway = child;
  const log = d => { gatewayLogs.push(...String(d).trim().split(/\r?\n/)); gatewayLogs = gatewayLogs.slice(-80); };
  child.stdout.on('data', log); child.stderr.on('data', log);
  child.on('close', () => { if (gateway === child) gateway = null; });
  await new Promise(resolve => setTimeout(resolve, 350));
  if (!await readGatewayPaths()) throw new Error(gatewayLogs.slice(-1)[0] || 'Preview gateway did not start');
  await configurePhonesRepeated();
}
function stopGateway() { if (gateway) gateway.kill(); gateway = null; }
function configurePhones() {
  const socket = dgram.createSocket('udp4');
  const results = config.phones.map((phone, i) => {
    const r = routeFor(i);
    const payload = Buffer.from(JSON.stringify({ cmd:'setUdp', host:config.pcIp, videoPort:r.videoPort, metadataPort:r.metadataPort, streamEnabled:true }));
    socket.send(payload, 5010, phone.ip);
    return { ...r, ip:phone.ip };
  });
  setTimeout(() => socket.close(), 500);
  return results;
}
async function configurePhonesRepeated(attempts = 3) {
  let routes = [];
  for (let attempt = 0; attempt < attempts; attempt++) {
    routes = configurePhones();
    if (attempt < attempts - 1) await new Promise(resolve => setTimeout(resolve, 350));
  }
  return routes;
}
async function adb(args, timeout = 10000) {
  const { stdout } = await execFileAsync('adb', args, { timeout, windowsHide:true });
  return stdout;
}
async function relaunchPhones() {
  const list = await adb(['devices']);
  const serials = list.split(/\r?\n/).filter(x => /\tdevice$/.test(x)).map(x => x.split('\t')[0]);
  const discovered = await Promise.all(serials.map(async serial => {
    const address = await adb(['-s',serial,'shell','ip','-f','inet','addr','show','wlan0']);
    return { serial, ip:(address.match(/inet\s+([0-9.]+)/) || [])[1] };
  }));
  const activePhones = selectedPhones(config);
  const wanted = new Set(activePhones.map(p => p.ip));
  const devices = discovered.filter(d => wanted.has(d.ip));
  const results = await Promise.all(devices.map(async device => {
    try {
      await adb(['-s',device.serial,'shell','input','keyevent','KEYCODE_WAKEUP']);
      await adb(['-s',device.serial,'shell','wm','dismiss-keyguard']);
      await adb(['-s',device.serial,'shell','input','keyevent','82']);
      await adb(['-s',device.serial,'shell','am','force-stop','com.explab.camera']);
      await adb(['-s',device.serial,'shell','am','start','-W','-a','android.intent.action.MAIN','-c','android.intent.category.LAUNCHER','-n','com.explab.camera/.MainActivity'], 15000);
      return { ...device, ok:true };
    } catch (e) { return { ...device, ok:false, error:e.message }; }
  }));
  await new Promise(resolve => setTimeout(resolve, 1500));
  // Android devices do not all expose the UDP command listener at the same
  // instant after an app relaunch. Repeat the idempotent route command so a
  // slower phone cannot remain on CameraScope's built-in default host.
  for (let attempt = 0; attempt < 3; attempt++) {
    configurePhones();
    await new Promise(resolve => setTimeout(resolve, 750));
  }
  const cameraId = config.cameraFacing === 'front' ? '1' : '0';
  await Promise.all(results.filter(x=>x.ok).map(async device => {
    try { await execFileAsync(config.pythonExecutable || 'python',[cameraScopeCli(),'--host',device.ip,'--timeout','2','set','--camera',cameraId,'--stream','--capture'],{timeout:10000,windowsHide:true}); }
    catch (e) { device.ok=false; device.error='App relaunched but camera configuration timed out'; }
  }));
  return { requested:activePhones.length, connected:devices.length, ok:results.filter(x=>x.ok).length, cameraFacing:config.cameraFacing, results };
}
async function applyCameraFacing(facing) {
  config.cameraFacing = facing === 'front' ? 'front' : 'rear'; saveConfig(config);
  const cameraId = config.cameraFacing === 'front' ? '1' : '0';
  const results = await Promise.all(selectedPhones(config).map(async phone => {
    try { await execFileAsync(config.pythonExecutable || 'python',[cameraScopeCli(),'--host',phone.ip,'--timeout','3','set','--camera',cameraId,'--stream','--capture'],{timeout:10000,windowsHide:true}); return {ip:phone.ip,ok:true}; }
    catch(e) { return {ip:phone.ip,ok:false,error:'Camera command timed out'}; }
  }));
  return { facing:config.cameraFacing, cameraId, ok:results.filter(x=>x.ok).length, results };
}
async function gatewayState() {
  const paths = await readGatewayPaths();
  return {
    running: paths !== null,
    routes: config.phones.map((p,i) => {
      const route = routeFor(i), state = paths?.find(x => x.name === route.name);
      return { ...route, ip:p.ip, ready:!!state?.ready, inboundBytes:state?.inboundBytes || state?.bytesReceived || 0 };
    }),
    logs: gatewayLogs.slice(-20)
  };
}

function loadConfig() {
  try {
    const saved = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
    const savedById = new Map((Array.isArray(saved.phones) ? saved.phones : []).map(phone => [phone.id, phone]));
    const phones = DEFAULTS.phones.map(phone => ({ ...phone, ...(savedById.get(phone.id) || {}) }));
    for (const phone of Array.isArray(saved.phones) ? saved.phones : []) {
      if (!phones.some(item => item.id === phone.id)) phones.push({ ...phone, enabled: phone.enabled !== false });
    }
    let colorProcessing;
    try { colorProcessing = mergeColorProcessing(DEFAULT_COLOR_PROCESSING, saved.colorProcessing || {}); }
    catch { colorProcessing = cloneColorProcessing(DEFAULT_COLOR_PROCESSING); }
    let charuco;
    try { charuco = validateCharucoConfig({ ...(saved.charuco || DEFAULT_CHARUCO), framesPerPose: 1 }); }
    catch { charuco = { ...DEFAULT_CHARUCO }; }
    return { ...DEFAULTS, ...saved, colorProcessing, charuco, phones };
  } catch { return { ...DEFAULTS, phones: DEFAULTS.phones.map(phone => ({ ...phone })) }; }
}
function saveConfig(next) {
  const colorProcessing = mergeColorProcessing(config.colorProcessing || DEFAULT_COLOR_PROCESSING, next.colorProcessing || {});
  const charuco = validateCharucoConfig({ ...(config.charuco || DEFAULT_CHARUCO), ...(next.charuco || {}), framesPerPose: 1 });
  config = { ...config, ...next, colorProcessing, charuco };
  fs.mkdirSync(path.dirname(CONFIG), { recursive: true });
  fs.writeFileSync(CONFIG, JSON.stringify(config, null, 2));
}
function json(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}
function body(req) {
  return new Promise((resolve, reject) => { let b=''; req.on('data', d => { b += d; if (b.length > 1e6) reject(new Error('Request too large')); }); req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch(e) { reject(e); } }); });
}
function addLog(line) {
  const clean = String(line).replace(/\x1b\[[0-9;]*m/g, '').trim();
  if (!clean) return;
  job.logs.push({ time: new Date().toISOString(), text: clean });
  job.logs = job.logs.slice(-250);
}

const STAGE_LABELS = {
  preflight: 'Preflight', clock_sync: 'Clock sync', phase_alignment: 'Phase alignment', capture: 'Capture',
  processing: 'Processing', transfer: 'Transfer', reconstruct: 'Reconstruct', complete: 'Complete'
};

job = createJob();

function latestStoredCapture() {
  try {
    const outputRoot = path.resolve(ROOT, config.outputRoot || DEFAULTS.outputRoot);
    const pointer = path.join(outputRoot, 'latest-frames.txt');
    if (!fs.existsSync(pointer)) return null;
    const sessionDir = path.resolve(fs.readFileSync(pointer, 'utf8').trim());
    const manifestPath = path.join(sessionDir, 'frame-manifest.json');
    if (!isWithin(path.join(outputRoot, 'frames'), sessionDir) || !fs.existsSync(manifestPath)) return null;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
    return { session:manifest.session || path.basename(sessionDir), metrics:manifest.metrics || null, intervalNs:manifest.intervalNs ?? null, intervalSource:manifest.intervalSource ?? null };
  } catch { return null; }
}

function createJob(mode = null) {
  const phoneCount = selectedPhones(config || DEFAULTS).length;
  const frameCount = Number(config?.frameCount || DEFAULTS.frameCount);
  const captureMode = mode === 'capture' || mode === 'capture-transfer' || mode === 'full' || mode === 'calibration';
  const stored = mode ? null : latestStoredCapture();
  return {
    state: mode ? 'running' : 'idle', mode, phase: mode ? 'Initializing workflow' : stored ? 'Last capture ready' : 'Ready', progress: mode ? 2 : 0,
    logs: [], startedAt: mode ? new Date().toISOString() : null, completedAt: null, captureStartedAt: null,
    captureDurationSec: frameCount / Number(config?.frameRate || 30),
    sequenceSaved: captureMode ? 0 : stored?.metrics?.savedFrames ?? null,
    sequenceDropped: captureMode ? 0 : stored?.metrics?.droppedFrames ?? null,
    sequenceExpected: captureMode ? frameCount * phoneCount : stored?.metrics?.expectedFrames ?? null,
    authoritativeIntervalNs: stored?.intervalNs ?? null, intervalSource: stored?.intervalSource ?? null,
    session: stored?.session ?? null, exitCode: null,
    workflow: CAPTURE_STAGES.map(id => ({ id, label: STAGE_LABELS[id], status: 'pending' })),
    captureMetrics: stored?.metrics ?? null, transfer: null, preflight: null, failure: null
  };
}

function setJobStage(id, phase, progress) {
  job.workflow = job.workflow.map(item => {
    if (id === 'complete') {
      if (item.id === 'complete') return { ...item, status: 'complete' };
      if (item.status === 'running') return { ...item, status: 'complete' };
      return item.status === 'pending' ? { ...item, status: 'skipped' } : item;
    }
    if (item.id === id) return { ...item, status: 'running' };
    if (item.status === 'running') return { ...item, status: 'complete' };
    return item;
  });
  Object.assign(job, { phase, progress });
}

const captureService = new CameraScopeCaptureService({
  root: ROOT,
  getConfig: () => config,
  log: addLog,
  update: patch => {
    Object.assign(job, patch);
    if (patch.authoritativeIntervalNs && job.captureMetrics?.frameCount) {
      job.captureDurationSec = Number(patch.authoritativeIntervalNs) * job.captureMetrics.frameCount / 1e9;
    }
  },
  stage: setJobStage
});

function splatCalibrationSummary(sessionId) {
  const session = calibrationSessionById(sessionId);
  const summaryPath = path.join(session.directory, 'analysis', 'calibration', 'calibration-summary.json');
  if (!fs.existsSync(summaryPath)) throw new Error('Generate the selected calibration profile before computing splats');
  const summary = readJsonFile(summaryPath);
  if (!summary.referenceTagMapped || summary.coordinateFrame !== 'apriltag:0') {
    throw new Error('The selected calibration profile is not anchored to AprilTag 0');
  }
  for (const output of ['intrinsics', 'extrinsics']) {
    if (!summary.outputs?.[output] || !fs.existsSync(summary.outputs[output])) {
      throw new Error(`The selected calibration profile is missing ${output}.json`);
    }
  }
  return { session, summary, summaryPath };
}

function splatInputSessions(selectedSessionName = null) {
  const outputRoot = path.resolve(ROOT, config.outputRoot || DEFAULTS.outputRoot);
  const framesRoot = path.join(outputRoot, 'frames');
  if (!fs.existsSync(framesRoot)) return { defaultSession: null, sessions: [] };
  const calibrationFrameSessions = new Set();
  const calibrationRoot = path.join(outputRoot, 'calibration');
  if (fs.existsSync(calibrationRoot)) {
    for (const entry of fs.readdirSync(calibrationRoot, { withFileTypes: true })) {
      const sessionPath = path.join(calibrationRoot, entry.name, 'session.json');
      if (!entry.isDirectory() || !fs.existsSync(sessionPath)) continue;
      try {
        const session = readJsonFile(sessionPath);
        for (const pose of Array.isArray(session.poses) ? session.poses : []) {
          if (pose.frameSessionId) calibrationFrameSessions.add(String(pose.frameSessionId));
          if (pose.frameDirectory) calibrationFrameSessions.add(path.basename(pose.frameDirectory));
        }
      } catch {}
    }
  }
  const sessions = fs.readdirSync(framesRoot, { withFileTypes: true }).filter(entry =>
    entry.isDirectory()
    && !calibrationFrameSessions.has(entry.name)
    && !/^(charuco|apriltag|colorchecker)-.+-(pose|sample)-\d+/i.test(entry.name)
  ).flatMap(entry => {
    const sessionDir = path.resolve(framesRoot, entry.name);
    const manifestPath = path.join(sessionDir, 'frame-manifest.json');
    if (!isWithin(framesRoot, sessionDir) || !fs.existsSync(manifestPath)) return [];
    try {
      const manifest = readJsonFile(manifestPath);
      const frameCount = (Array.isArray(manifest.frames) ? manifest.frames : manifest.frames ? [manifest.frames] : []).reduce((count, frame) => {
        const frameDir = path.resolve(sessionDir, frame.folder || '');
        return count + (frame.folder && isWithin(sessionDir, frameDir) && fs.existsSync(frameDir) ? 1 : 0);
      }, 0);
      if (!frameCount) return [];
      const stat = fs.statSync(manifestPath);
      return [{
        session: entry.name,
        createdAt: manifest.createdAt || stat.mtime.toISOString(),
        modifiedAt: stat.mtime.toISOString(),
        frameCount
      }];
    } catch {
      return [];
    }
  }).sort((left, right) => new Date(right.modifiedAt) - new Date(left.modifiedAt));
  const pointer = path.join(outputRoot, 'latest-frames.txt');
  let defaultSession = sessions[0]?.session || null;
  if (fs.existsSync(pointer)) {
    const pointed = path.basename(path.resolve(fs.readFileSync(pointer, 'utf8').trim()));
    if (sessions.some(session => session.session === pointed)) defaultSession = pointed;
  }
  const requestedSession = String(selectedSessionName || '').trim();
  const selectedSession = sessions.some(session => session.session === requestedSession) ? requestedSession : defaultSession;
  let selectedFrames = [];
  const selectedManifestPath = selectedSession ? path.join(framesRoot, selectedSession, 'frame-manifest.json') : null;
  if (selectedManifestPath && fs.existsSync(selectedManifestPath)) {
    const selectedManifest = readJsonFile(selectedManifestPath);
    const selectedSessionDir = path.dirname(selectedManifestPath);
    selectedFrames = (Array.isArray(selectedManifest.frames) ? selectedManifest.frames : selectedManifest.frames ? [selectedManifest.frames] : []).flatMap((frame, index) => {
      const frameDir = path.resolve(selectedSessionDir, frame.folder || '');
      if (!frame.folder || !isWithin(selectedSessionDir, frameDir) || !fs.existsSync(frameDir)) return [];
      return [{
        index: frame.index ?? index,
        folder: frame.folder,
        groupedLeaderNs: frame.groupedLeaderNs ?? null,
        cameraCount: Array.isArray(frame.files) ? frame.files.filter(file => !file.dropped && !file.transferFailed).length : 0
      }];
    });
  }
  return {
    defaultSession,
    selectedSession,
    sessions: sessions.map(session => session.session === selectedSession
      ? { ...session, frames: selectedFrames }
      : session)
  };
}

function resolveSplatInput(sessionName, frameFolder) {
  const available = splatInputSessions(sessionName);
  const session = available.sessions.find(item => item.session === sessionName);
  if (!session) throw new Error('Select a transferred capture session for Splat Gen');
  if (frameFolder && !session.frames.some(frame => frame.folder === frameFolder)) {
    throw new Error('Select a frame that belongs to the chosen capture session');
  }
  const framesRoot = path.resolve(ROOT, config.outputRoot || DEFAULTS.outputRoot, 'frames');
  const sessionPath = path.resolve(framesRoot, session.session);
  if (!isWithin(framesRoot, sessionPath)) throw new Error('Invalid Splat Gen input session');
  return { session, sessionPath, frameFolder: frameFolder || null };
}

function runWorkflow(mode, value = {}) {
  if (job.state === 'running' || captureService.running) throw new Error('A workflow is already running');
  const overrides = {};
  if ((mode === 'compute' || mode === 'full') && value.useCalibratedCameras) {
    const calibration = splatCalibrationSummary(value.calibrationSessionId);
    overrides.calibrationSummary = calibration.summaryPath;
  }
  if ((mode === 'compute' || mode === 'full') && value.usePhotometricProfile) {
    const photometric = photometricProfileById(value.photometricProfileId);
    if (photometric.profile.status !== 'ready') throw new Error('The selected ColorChecker profile must be READY for every camera');
    overrides.photometricProfile = photometric.profilePath;
  }
  if (mode === 'compute') {
    const input = resolveSplatInput(value.frameSession, value.frameFolder);
    overrides.frameSession = input.sessionPath;
    overrides.frameFolder = input.frameFolder;
  }
  if (mode === 'capture-transfer' && value.singleFrame) overrides.frameCount = 1;
  job = createJob(mode);
  if (mode === 'capture-transfer' && value.singleFrame) {
    job.captureDurationSec = 1 / Number(config?.frameRate || 30);
    job.sequenceExpected = selectedPhones(config).length;
  }
  job.calibration = overrides.calibrationSummary
    ? { mode: 'calibrated', sessionId: value.calibrationSessionId, summaryPath: overrides.calibrationSummary }
    : { mode: 'estimated' };
  job.photometric = overrides.photometricProfile
    ? { mode: 'colorchecker', profileId: value.photometricProfileId, profilePath: overrides.photometricProfile }
    : { mode: 'camera-output' };
  captureService.run(mode, overrides).then(() => {
    if (job.state !== 'running') return;
    setJobStage('complete', job.phase === 'Initializing workflow' ? 'Complete' : job.phase, 100);
    Object.assign(job, { state: 'complete', phase: job.phase.includes('complete') || job.phase.includes('Complete') ? job.phase : 'Complete', progress: 100, completedAt: new Date().toISOString(), exitCode: 0 });
  }).catch(error => {
    job.workflow = job.workflow.map(item => item.status === 'running' ? { ...item, status: 'failed' } : item);
    addLog(error.message);
    Object.assign(job, { state: 'failed', phase: error.message === 'Workflow cancelled' ? 'Workflow cancelled' : 'Workflow failed', failure: error.message, completedAt: new Date().toISOString(), exitCode: 1 });
  });
}

function charucoState() {
  return {
    configured: { ...config.charuco },
    session: loadLatestCharucoSession(ROOT, config.outputRoot),
    phones: selectedPhones(config).map(({ id, name, ip, serial }) => ({ id, name, ip, serial })),
    resumableSessions: calibrationSessions().filter(session => session.status === 'captured').map(session => ({
      id: session.id,
      poseCount: session.poseCount,
      createdAt: session.createdAt,
      needsResolve: session.needsResolve,
      summaryStatus: session.summary?.status || null
    })),
    autoCapture: {
      active: charucoAutoCapture.active,
      intervalMs: charucoAutoCapture.intervalMs,
      sessionId: charucoAutoCapture.sessionId,
      status: charucoAutoCapture.status,
      nextCaptureAt: charucoAutoCapture.nextCaptureAt,
      lastCapturedAt: charucoAutoCapture.lastCapturedAt,
      captureCount: charucoAutoCapture.captureCount,
      failure: charucoAutoCapture.failure
    }
  };
}

function validateCharucoAutoInterval(value) {
  const intervalMs = Number(value ?? config.charucoAutoIntervalMs ?? 2000);
  if (!Number.isFinite(intervalMs) || intervalMs < 500 || intervalMs > 60000) {
    throw new Error('Automatic ChArUco interval must be between 0.5 and 60 seconds');
  }
  return Math.round(intervalMs);
}

function clearCharucoAutoTimer() {
  if (charucoAutoCapture.timer) clearTimeout(charucoAutoCapture.timer);
  charucoAutoCapture.timer = null;
  charucoAutoCapture.nextCaptureAt = null;
}

function stopCharucoAutoCapture(status = 'paused') {
  clearCharucoAutoTimer();
  charucoAutoCapture.active = false;
  charucoAutoCapture.status = status;
  return charucoState();
}

function scheduleCharucoAutoCapture(delayMs = charucoAutoCapture.intervalMs) {
  clearCharucoAutoTimer();
  if (!charucoAutoCapture.active) return;
  const session = loadLatestCharucoSession(ROOT, config.outputRoot);
  if (!session || session.id !== charucoAutoCapture.sessionId || session.status !== 'collecting') {
    stopCharucoAutoCapture('stopped');
    return;
  }
  charucoAutoCapture.status = 'waiting';
  charucoAutoCapture.nextCaptureAt = new Date(Date.now() + delayMs).toISOString();
  charucoAutoCapture.timer = setTimeout(() => {
    charucoAutoCapture.timer = null;
    charucoAutoCapture.nextCaptureAt = null;
    if (!charucoAutoCapture.active) return;
    try {
      captureCharucoPose(true);
    } catch (error) {
      charucoAutoCapture.active = false;
      charucoAutoCapture.status = 'failed';
      charucoAutoCapture.failure = error.message;
      addLog(`Automatic ChArUco capture stopped: ${error.message}`);
    }
  }, delayMs);
}

function startCharucoAutoCapture(value = {}) {
  const session = loadLatestCharucoSession(ROOT, config.outputRoot);
  if (!session || session.status !== 'collecting') throw new Error('Start an active ChArUco session first');
  const intervalMs = validateCharucoAutoInterval(value.intervalMs);
  charucoAutoCapture.active = true;
  charucoAutoCapture.intervalMs = intervalMs;
  charucoAutoCapture.sessionId = session.id;
  charucoAutoCapture.failure = null;
  if (job.state === 'running' || captureService.running) {
    if (job.mode !== 'calibration') throw new Error('A workflow is already running');
    charucoAutoCapture.status = 'capturing';
  } else {
    scheduleCharucoAutoCapture(intervalMs);
  }
  return charucoState();
}

function startCharucoCaptureSession(value = {}) {
  if (job.state === 'running' || captureService.running) throw new Error('A workflow is already running');
  const phones = selectedPhones(config);
  if (phones.length < 2) throw new Error('Select at least two phones for ChArUco capture');
  const autoIntervalMs = validateCharucoAutoInterval(value.autoCaptureIntervalMs);
  const charuco = validateCharucoConfig({ ...config.charuco, ...value, framesPerPose: 1 });
  saveConfig({ charuco, charucoAutoIntervalMs: autoIntervalMs });
  const session = createCharucoSession(ROOT, config.outputRoot, charuco, phones);
  clearCharucoAutoTimer();
  Object.assign(charucoAutoCapture, {
    active: true,
    intervalMs: autoIntervalMs,
    sessionId: session.id,
    status: 'arming',
    nextCaptureAt: null,
    lastCapturedAt: null,
    captureCount: 0,
    failure: null
  });
  job = createJob('calibration-arm');
  Object.assign(job, { phase: 'Preparing calibration session', calibrationSessionId: session.id });
  addLog(`ChArUco session ${session.id} created; validating ${phones.length} cameras with previews active`);
  captureService.run('calibration-arm').then(() => {
    const armed = markCharucoSessionArmed(ROOT, config.outputRoot);
    setJobStage('complete', 'Calibration ready; previews remain active', 100);
    Object.assign(job, { state: 'complete', completedAt: new Date().toISOString(), exitCode: 0, calibrationSession: armed });
    if (charucoAutoCapture.active && charucoAutoCapture.sessionId === armed.id) {
      scheduleCharucoAutoCapture(charucoAutoCapture.intervalMs);
    }
  }).catch(error => {
    markCharucoSessionArmFailed(ROOT, config.outputRoot, error.message);
    stopCharucoAutoCapture('failed');
    charucoAutoCapture.failure = error.message;
    job.workflow = job.workflow.map(item => item.status === 'running' ? { ...item, status: 'failed' } : item);
    addLog(error.message);
    Object.assign(job, { state: 'failed', phase: 'Calibration array arming failed', failure: error.message, completedAt: new Date().toISOString(), exitCode: 1 });
  });
  return charucoState();
}

function resumeCharucoCaptureSession(value = {}) {
  if (job.state === 'running' || captureService.running) throw new Error('A workflow is already running');
  const latest = loadLatestCharucoSession(ROOT, config.outputRoot);
  if (['arming', 'arm_failed', 'collecting'].includes(latest?.status)) {
    throw new Error(`Finish or cancel the active ChArUco session ${latest.id} first`);
  }
  const phones = selectedPhones(config);
  if (phones.length < 2) throw new Error('Select at least two phones for ChArUco capture');
  const selected = calibrationSessionById(value.sessionId);
  const autoIntervalMs = validateCharucoAutoInterval(value.autoCaptureIntervalMs);
  const charuco = validateCharucoConfig({ ...selected.board, framesPerPose: 1 });
  saveConfig({ charuco, charucoAutoIntervalMs: autoIntervalMs });
  const session = resumeCharucoSession(ROOT, config.outputRoot, selected.id, phones);
  clearCharucoAutoTimer();
  Object.assign(charucoAutoCapture, {
    active: true,
    intervalMs: autoIntervalMs,
    sessionId: session.id,
    status: 'arming',
    nextCaptureAt: null,
    lastCapturedAt: null,
    captureCount: 0,
    failure: null
  });
  job = createJob('calibration-arm');
  Object.assign(job, { phase: 'Reopening calibration session', calibrationSessionId: session.id });
  addLog(`ChArUco session ${session.id} reopened at pose ${session.poses.length + 1}`);
  captureService.run('calibration-arm').then(() => {
    const armed = markCharucoSessionArmed(ROOT, config.outputRoot);
    setJobStage('complete', 'Calibration extension ready; previews remain active', 100);
    Object.assign(job, { state: 'complete', completedAt: new Date().toISOString(), exitCode: 0, calibrationSession: armed });
    if (charucoAutoCapture.active && charucoAutoCapture.sessionId === armed.id) {
      scheduleCharucoAutoCapture(charucoAutoCapture.intervalMs);
    }
  }).catch(error => {
    markCharucoSessionArmFailed(ROOT, config.outputRoot, error.message);
    stopCharucoAutoCapture('failed');
    charucoAutoCapture.failure = error.message;
    job.workflow = job.workflow.map(item => item.status === 'running' ? { ...item, status: 'failed' } : item);
    addLog(error.message);
    Object.assign(job, { state: 'failed', phase: 'Calibration session reopen failed', failure: error.message, completedAt: new Date().toISOString(), exitCode: 1 });
  });
  return charucoState();
}

function captureCharucoPose(automatic = false) {
  if (job.state === 'running' || captureService.running) throw new Error('A workflow is already running');
  const session = loadLatestCharucoSession(ROOT, config.outputRoot);
  if (!session || session.status !== 'collecting') throw new Error('Start an active ChArUco session first');
  const activePhones = selectedPhones(config);
  const sessionIds = session.cameras.map(camera => camera.id).sort();
  const activeIds = activePhones.map(phone => phone.id).sort();
  if (sessionIds.length !== activeIds.length || sessionIds.some((id, index) => id !== activeIds[index])) {
    throw new Error('Selected phones changed after the ChArUco session started');
  }
  const poseIndex = session.poses.length + 1;
  const frameCount = session.board.framesPerPose;
  const phoneCount = session.cameras.length;
  job = createJob('calibration');
  Object.assign(job, {
    phase: `Capturing ChArUco pose ${poseIndex}`,
    calibrationSessionId: session.id,
    calibrationPoseIndex: poseIndex,
    captureDurationSec: frameCount / Number(config.frameRate || 30),
    sequenceExpected: frameCount * phoneCount
  });
  const overrides = {
    frameCount,
    alignBeforeCapture: false,
    captureDelayMs: 500,
    restorePreviewAfterCapture: true,
    sessionPrefix: `${session.id}-pose-${String(poseIndex).padStart(3, '0')}`
  };
  if (automatic) charucoAutoCapture.status = 'capturing';
  captureService.run('calibration', overrides).then(result => {
    const updated = recordCharucoPose(ROOT, config.outputRoot, {
      status: 'saved_on_phones',
      frameCount,
      cameraCount: phoneCount,
      imageCount: result.metrics?.savedFrames ?? frameCount * phoneCount,
      frameSessionId: result.sessionMetadata?.id || null,
      frameDirectory: result.sessionMetadata?.sessionDir || null,
      captureReportPath: result.sessionMetadata?.preservedReportPath || null,
      manifestPath: null
    });
    setJobStage('complete', `ChArUco pose ${poseIndex} captured`, 100);
    Object.assign(job, { state: 'complete', completedAt: new Date().toISOString(), exitCode: 0, calibrationSession: updated });
    if (automatic) {
      charucoAutoCapture.captureCount += 1;
      charucoAutoCapture.lastCapturedAt = new Date().toISOString();
      if (charucoAutoCapture.active) scheduleCharucoAutoCapture(charucoAutoCapture.intervalMs);
      else charucoAutoCapture.status = 'paused';
    }
  }).catch(error => {
    job.workflow = job.workflow.map(item => item.status === 'running' ? { ...item, status: 'failed' } : item);
    addLog(error.message);
    Object.assign(job, { state: 'failed', phase: 'ChArUco pose capture failed', failure: error.message, completedAt: new Date().toISOString(), exitCode: 1 });
    if (automatic) {
      stopCharucoAutoCapture('failed');
      charucoAutoCapture.failure = error.message;
    }
  });
  return job;
}

function finishCharucoCaptureSession() {
  stopCharucoAutoCapture('stopped');
  if (job.state === 'running' || captureService.running) throw new Error('Wait for the active capture to finish');
  const session = loadLatestCharucoSession(ROOT, config.outputRoot);
  if (!session || session.status !== 'collecting') throw new Error('No active ChArUco capture session');
  const pendingPoses = session.poses.filter(pose => !pose.manifestPath || !fs.existsSync(pose.manifestPath));
  if (!pendingPoses.length) throw new Error('Capture at least one new ChArUco pose before finishing the session');
  job = createJob('calibration-transfer');
  Object.assign(job, { phase: 'Transferring calibration session', calibrationSessionId: session.id });
  addLog(`Transferring ${pendingPoses.length} new ChArUco poses; ${session.poses.length - pendingPoses.length} existing poses retained`);
  captureService.run('calibration-transfer', { captureSessions: pendingPoses.map(pose => pose.frameDirectory) }).then(result => {
    const completed = completeCharucoSession(ROOT, config.outputRoot, result.transfers);
    setJobStage('complete', 'Calibration session transferred', 100);
    Object.assign(job, { state: 'complete', completedAt: new Date().toISOString(), exitCode: 0, calibrationSession: completed, calibrationTransfers: result.transfers });
  }).catch(error => {
    job.workflow = job.workflow.map(item => item.status === 'running' ? { ...item, status: 'failed' } : item);
    addLog(error.message);
    Object.assign(job, { state: 'failed', phase: 'Calibration transfer failed', failure: error.message, completedAt: new Date().toISOString(), exitCode: 1 });
  });
  return job;
}

async function cancelCharucoCaptureSession() {
  stopCharucoAutoCapture('cancelled');
  if (job.state === 'running' || captureService.running) throw new Error('Stop the active workflow before cancelling the session');
  const session = cancelCharucoSession(ROOT, config.outputRoot);
  addLog(`ChArUco session ${session.id} cancelled`);
  try { await captureService.run('calibration-disarm'); }
  catch (error) { addLog(`Preview restore warning: ${error.message}`); }
  return charucoState();
}

function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function quickRecalibrationResults(sessionDirectory) {
  const calibrationDirectory = path.join(sessionDirectory, 'analysis', 'calibration');
  const resultsDirectory = path.join(calibrationDirectory, 'quick-recalibration');
  const extrinsicsPath = path.join(calibrationDirectory, 'extrinsics.json');
  let activeByCamera = {};
  try {
    const extrinsics = readJsonFile(extrinsicsPath);
    activeByCamera = Object.fromEntries(Object.entries(extrinsics.cameras || {}).flatMap(([cameraId, camera]) =>
      camera.recalibration?.resultFile ? [[cameraId, camera.recalibration.resultFile]] : []
    ));
  } catch {}
  if (!fs.existsSync(resultsDirectory)) return [];
  return fs.readdirSync(resultsDirectory, { withFileTypes: true }).filter(entry =>
    entry.isFile() && entry.name.toLowerCase().endsWith('.json')
  ).flatMap(entry => {
    const resultPath = path.join(resultsDirectory, entry.name);
    try {
      const result = readJsonFile(resultPath);
      if (!result.cameraId || !Array.isArray(result.matrix4x4)) return [];
      return [{
        fileName: entry.name,
        createdAt: result.createdAt,
        cameraId: result.cameraId,
        status: result.status,
        usedTagIds: result.usedTagIds || [],
        rejectedTags: result.rejectedTags || [],
        inlierCornerCount: result.inlierCornerCount ?? null,
        totalCornerCount: result.totalCornerCount ?? null,
        rmsReprojectionErrorPx: result.rmsReprojectionErrorPx ?? null,
        positionDeltaM: result.positionDeltaM ?? null,
        rotationDeltaDeg: result.rotationDeltaDeg ?? null,
        readyStationaryCameraCount: result.arrayValidation?.readyStationaryCameraCount ?? 0,
        stationaryCameraCount: result.arrayValidation?.stationaryCameraCount ?? 0,
        active: activeByCamera[result.cameraId] === entry.name,
        outputPath: resultPath
      }];
    } catch { return []; }
  }).sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
}

function fullArrayRecalibrationResults(sessionDirectory) {
  const calibrationDirectory = path.join(sessionDirectory, 'analysis', 'calibration');
  const resultsDirectory = path.join(calibrationDirectory, 'quick-recalibration', 'full-array');
  const summaryPath = path.join(calibrationDirectory, 'calibration-summary.json');
  let activeResultId = null;
  try { activeResultId = readJsonFile(summaryPath).activeFullArrayRecalibration?.resultId || null; } catch {}
  if (!fs.existsSync(resultsDirectory)) return [];
  return fs.readdirSync(resultsDirectory, { withFileTypes: true }).filter(entry => entry.isDirectory()).flatMap(entry => {
    const resultPath = path.join(resultsDirectory, entry.name, 'result.json');
    if (!fs.existsSync(resultPath)) return [];
    try {
      const result = readJsonFile(resultPath);
      return [{
        id: result.id || entry.name,
        createdAt: result.createdAt,
        status: result.status,
        cameraCount: result.cameraCount,
        readyCameraCount: result.readyCameraCount,
        cameras: Object.fromEntries(Object.entries(result.cameras || {}).map(([cameraId, camera]) => [cameraId, {
          status: camera.status,
          failure: camera.failure || null,
          detectedTagIds: camera.detectedTagIds || [],
          usedTagIds: camera.usedTagIds || [],
          rejectedTags: camera.rejectedTags || [],
          rmsReprojectionErrorPx: camera.rmsReprojectionErrorPx ?? null,
          positionDeltaM: camera.positionDeltaM ?? null,
          rotationDeltaDeg: camera.rotationDeltaDeg ?? null
        }])),
        active: activeResultId === (result.id || entry.name),
        outputPath: resultPath
      }];
    } catch { return []; }
  }).sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
}

function promoteQuickRecalibration(value = {}) {
  if (calibrationJob.state === 'running' || job.state === 'running' || captureService.running) {
    throw new Error('Wait for the active workflow before changing the calibration profile');
  }
  const session = calibrationSessionById(value.sessionId);
  const calibrationDirectory = path.join(session.directory, 'analysis', 'calibration');
  const resultsDirectory = path.join(calibrationDirectory, 'quick-recalibration');
  const resultFile = path.basename(String(value.resultFile || ''));
  const resultPath = path.resolve(resultsDirectory, resultFile);
  if (!resultFile || !isWithin(resultsDirectory, resultPath) || !fs.existsSync(resultPath)) {
    throw new Error('Select a saved quick recalibration result');
  }
  const result = readJsonFile(resultPath);
  if (result.sessionId !== session.id) throw new Error('The recalibration result belongs to a different profile');
  if (result.status !== 'ready') throw new Error('Only a READY recalibration result can replace an active pose');
  if (result.coordinateFrame !== 'apriltag:0' || result.poseConvention !== 'cameraFromReferenceTag') {
    throw new Error('The recalibrated pose is not expressed in the AprilTag 0 coordinate frame');
  }
  const matrix = result.matrix4x4;
  if (!Array.isArray(matrix) || matrix.length !== 4 || matrix.some(row => !Array.isArray(row) || row.length !== 4 || row.some(value => !Number.isFinite(value)))) {
    throw new Error('The recalibration result does not contain a valid 4x4 pose');
  }
  const summaryPath = path.join(calibrationDirectory, 'calibration-summary.json');
  if (!fs.existsSync(summaryPath)) throw new Error('The base calibration summary is unavailable');
  const summary = readJsonFile(summaryPath);
  const extrinsicsPath = path.resolve(summary.outputs?.extrinsics || path.join(calibrationDirectory, 'extrinsics.json'));
  if (!isWithin(calibrationDirectory, extrinsicsPath) || !fs.existsSync(extrinsicsPath)) {
    throw new Error('The base extrinsics file is unavailable');
  }
  const extrinsics = readJsonFile(extrinsicsPath);
  const previous = extrinsics.cameras?.[result.cameraId];
  if (!previous?.solved) throw new Error(`No active extrinsic pose exists for ${result.cameraId}`);

  const promotedAt = new Date().toISOString();
  const stamp = promotedAt.replace(/[-:.]/g, '').replace('Z', 'Z');
  const historyDirectory = path.join(resultsDirectory, 'history');
  fs.mkdirSync(historyDirectory, { recursive: true });
  const extrinsicsBackup = path.join(historyDirectory, `${stamp}-extrinsics-before-${result.cameraId}.json`);
  const summaryBackup = path.join(historyDirectory, `${stamp}-summary-before-${result.cameraId}.json`);
  fs.copyFileSync(extrinsicsPath, extrinsicsBackup);
  fs.copyFileSync(summaryPath, summaryBackup);

  const promotion = {
    promotedAt,
    resultFile,
    resultCreatedAt: result.createdAt,
    status: result.status,
    rmsReprojectionErrorPx: result.rmsReprojectionErrorPx,
    positionDeltaM: result.positionDeltaM,
    rotationDeltaDeg: result.rotationDeltaDeg,
    usedTagIds: result.usedTagIds || [],
    backupPath: extrinsicsBackup,
    summaryBackupPath: summaryBackup
  };
  extrinsics.cameras[result.cameraId] = {
    ...previous,
    solved: true,
    status: 'ready',
    matrix4x4: result.matrix4x4,
    rotation3x3: result.rotation3x3,
    translationM: result.translationM,
    poseSource: 'quick-recalibration',
    recalibration: promotion
  };
  extrinsics.updatedAt = promotedAt;
  extrinsics.poseUpdateHistory = [...(extrinsics.poseUpdateHistory || []), { cameraId: result.cameraId, ...promotion }];
  summary.updatedAt = promotedAt;
  summary.activePoseUpdates = { ...(summary.activePoseUpdates || {}), [result.cameraId]: promotion };
  fs.writeFileSync(extrinsicsPath, JSON.stringify(extrinsics, null, 2), 'utf8');
  fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2), 'utf8');
  addLog(`${result.cameraId} quick recalibration promoted to the active Splat calibration profile`);
  return { ok: true, sessionId: session.id, cameraId: result.cameraId, promotion, extrinsicsPath };
}

function promoteFullArrayRecalibration(value = {}) {
  if (calibrationJob.state === 'running' || job.state === 'running' || captureService.running) {
    throw new Error('Wait for the active workflow before changing the calibration profile');
  }
  const session = calibrationSessionById(value.sessionId);
  const calibrationDirectory = path.join(session.directory, 'analysis', 'calibration');
  const resultsDirectory = path.join(calibrationDirectory, 'quick-recalibration', 'full-array');
  const resultId = path.basename(String(value.resultId || ''));
  const resultPath = path.resolve(resultsDirectory, resultId, 'result.json');
  if (!resultId || !isWithin(resultsDirectory, resultPath) || !fs.existsSync(resultPath)) {
    throw new Error('Select a saved full-array recalibration result');
  }
  const result = readJsonFile(resultPath);
  if (result.sessionId !== session.id) throw new Error('The recalibration result belongs to a different profile');
  if (result.status !== 'ready') throw new Error('All cameras must be READY before activating a full-array recalibration');
  if (result.coordinateFrame !== 'apriltag:0' || result.poseConvention !== 'cameraFromReferenceTag') {
    throw new Error('The recalibrated poses are not expressed in the AprilTag 0 coordinate frame');
  }
  const cameraIds = session.cameras.map(camera => camera.id);
  for (const cameraId of cameraIds) {
    const camera = result.cameras?.[cameraId];
    const matrix = camera?.matrix4x4;
    if (camera?.status !== 'ready' || !Array.isArray(matrix) || matrix.length !== 4 || matrix.some(row => !Array.isArray(row) || row.length !== 4 || row.some(value => !Number.isFinite(value)))) {
      throw new Error(`${cameraId} does not contain a READY 4x4 pose`);
    }
  }
  const summaryPath = path.join(calibrationDirectory, 'calibration-summary.json');
  const summary = readJsonFile(summaryPath);
  const extrinsicsPath = path.resolve(summary.outputs?.extrinsics || path.join(calibrationDirectory, 'extrinsics.json'));
  if (!isWithin(calibrationDirectory, extrinsicsPath) || !fs.existsSync(extrinsicsPath)) throw new Error('The base extrinsics file is unavailable');
  const extrinsics = readJsonFile(extrinsicsPath);
  const promotedAt = new Date().toISOString();
  const stamp = promotedAt.replace(/[-:.]/g, '');
  const historyDirectory = path.join(calibrationDirectory, 'quick-recalibration', 'history');
  fs.mkdirSync(historyDirectory, { recursive: true });
  const extrinsicsBackup = path.join(historyDirectory, `${stamp}-extrinsics-before-full-array.json`);
  const summaryBackup = path.join(historyDirectory, `${stamp}-summary-before-full-array.json`);
  fs.copyFileSync(extrinsicsPath, extrinsicsBackup);
  fs.copyFileSync(summaryPath, summaryBackup);
  const promotion = { promotedAt, resultId, resultPath, resultCreatedAt: result.createdAt, backupPath: extrinsicsBackup, summaryBackupPath: summaryBackup };
  for (const cameraId of cameraIds) {
    const candidate = result.cameras[cameraId];
    extrinsics.cameras[cameraId] = {
      ...(extrinsics.cameras[cameraId] || {}), solved: true, status: 'ready',
      matrix4x4: candidate.matrix4x4, rotation3x3: candidate.rotation3x3, translationM: candidate.translationM,
      poseSource: 'full-array-recalibration',
      recalibration: { ...promotion, rmsReprojectionErrorPx: candidate.rmsReprojectionErrorPx, usedTagIds: candidate.usedTagIds || [] }
    };
  }
  extrinsics.updatedAt = promotedAt;
  extrinsics.poseUpdateHistory = [...(extrinsics.poseUpdateHistory || []), { type: 'full-array', cameraIds, ...promotion }];
  summary.updatedAt = promotedAt;
  summary.activeFullArrayRecalibration = promotion;
  summary.activePoseUpdates = Object.fromEntries(cameraIds.map(cameraId => [cameraId, extrinsics.cameras[cameraId].recalibration]));
  fs.writeFileSync(extrinsicsPath, JSON.stringify(extrinsics, null, 2), 'utf8');
  fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2), 'utf8');
  addLog(`Full-array recalibration ${resultId} promoted for ${cameraIds.length} cameras`);
  return { ok: true, sessionId: session.id, resultId, cameraIds, promotion, extrinsicsPath };
}

function calibrationSessionRoot() {
  return path.resolve(ROOT, config.outputRoot || DEFAULTS.outputRoot, 'calibration');
}

function calibrationSessions() {
  const root = calibrationSessionRoot();
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).flatMap(entry => {
    const sessionPath = path.join(root, entry.name, 'session.json');
    if (!fs.existsSync(sessionPath)) return [];
    try {
      const session = readJsonFile(sessionPath);
      const poses = Array.isArray(session.poses) ? session.poses : [];
      const transferredPoses = poses.filter(pose => pose.manifestPath && fs.existsSync(pose.manifestPath)).length;
      if (!transferredPoses) return [];
      const summaryPath = path.join(root, entry.name, 'analysis', 'calibration', 'calibration-summary.json');
      const summary = fs.existsSync(summaryPath) ? readJsonFile(summaryPath) : null;
      return [{
        id: session.id,
        status: session.status,
        createdAt: session.createdAt,
        poseCount: poses.length,
        transferredPoses,
        cameras: session.cameras || [],
        board: session.board || {},
        summary,
        needsResolve: session.needsResolve === true,
        solvedPoseCount: session.solvedPoseCount ?? null,
        recalibrations: quickRecalibrationResults(path.join(root, entry.name)),
        fullArrayRecalibrations: fullArrayRecalibrationResults(path.join(root, entry.name))
      }];
    } catch { return []; }
  }).sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
}

function calibrationSessionById(sessionId) {
  const session = calibrationSessions().find(item => item.id === sessionId);
  if (!session) throw new Error('Select a transferred ChArUco session');
  const directory = path.resolve(calibrationSessionRoot(), session.id);
  if (!isWithin(calibrationSessionRoot(), directory)) throw new Error('Invalid calibration session');
  return { ...session, directory, sessionPath: path.join(directory, 'session.json') };
}

function calibrationState() {
  return { sessions: calibrationSessions(), job: calibrationJob };
}

function photometricRoot() {
  return path.resolve(ROOT, config.outputRoot || DEFAULTS.outputRoot, 'photometric');
}

function photometricCaptureRoot() {
  return path.resolve(ROOT, config.outputRoot || DEFAULTS.outputRoot, 'colorchecker-captures');
}

function writePhotometricCaptureSession(session) {
  fs.mkdirSync(session.directory, { recursive: true });
  fs.writeFileSync(path.join(session.directory, 'session.json'), JSON.stringify(session, null, 2), 'utf8');
}

function photometricCaptureSessions() {
  const root = photometricCaptureRoot();
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).flatMap(entry => {
    const sessionPath = path.resolve(root, entry.name, 'session.json');
    if (!isWithin(root, sessionPath) || !fs.existsSync(sessionPath)) return [];
    try { return [readJsonFile(sessionPath)]; }
    catch { return []; }
  }).sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
}

function photometricCaptureSessionById(sessionId) {
  const session = photometricCaptureSessions().find(item => item.id === sessionId);
  if (!session) return null;
  const directory = path.resolve(photometricCaptureRoot(), session.id);
  if (!isWithin(photometricCaptureRoot(), directory)) throw new Error('Invalid ColorChecker capture session');
  return { ...session, directory };
}

function loadLatestPhotometricCaptureSession() {
  const pointer = path.join(photometricCaptureRoot(), 'latest-session.txt');
  if (!fs.existsSync(pointer)) return null;
  const directory = path.resolve(fs.readFileSync(pointer, 'utf8').trim());
  if (!isWithin(photometricCaptureRoot(), directory)) return null;
  const sessionPath = path.join(directory, 'session.json');
  try { return fs.existsSync(sessionPath) ? readJsonFile(sessionPath) : null; }
  catch { return null; }
}

function validatePhotometricInterval(value) {
  const intervalMs = Number(value ?? config.photometricAutoIntervalMs ?? 2000);
  if (!Number.isFinite(intervalMs) || intervalMs < 500 || intervalMs > 60000) {
    throw new Error('Automatic ColorChecker interval must be between 0.5 and 60 seconds');
  }
  return Math.round(intervalMs);
}

function clearPhotometricAutoTimer() {
  if (photometricAutoCapture.timer) clearTimeout(photometricAutoCapture.timer);
  photometricAutoCapture.timer = null;
  photometricAutoCapture.nextCaptureAt = null;
}

function stopPhotometricAutoCapture(status = 'paused') {
  clearPhotometricAutoTimer();
  photometricAutoCapture.active = false;
  photometricAutoCapture.status = status;
}

function schedulePhotometricAutoCapture(delayMs = photometricAutoCapture.intervalMs) {
  clearPhotometricAutoTimer();
  if (!photometricAutoCapture.active) return;
  const session = loadLatestPhotometricCaptureSession();
  if (!session || session.id !== photometricAutoCapture.sessionId || session.status !== 'collecting') {
    stopPhotometricAutoCapture('stopped');
    return;
  }
  photometricAutoCapture.status = 'waiting';
  photometricAutoCapture.nextCaptureAt = new Date(Date.now() + delayMs).toISOString();
  photometricAutoCapture.timer = setTimeout(() => {
    photometricAutoCapture.timer = null;
    photometricAutoCapture.nextCaptureAt = null;
    if (!photometricAutoCapture.active) return;
    try { capturePhotometricSample(true); }
    catch (error) {
      stopPhotometricAutoCapture('failed');
      photometricAutoCapture.failure = error.message;
      addLog(`Automatic ColorChecker capture stopped: ${error.message}`);
    }
  }, delayMs);
}

function startPhotometricCaptureSession(value = {}) {
  if (job.state === 'running' || captureService.running) throw new Error('A workflow is already running');
  const current = loadLatestPhotometricCaptureSession();
  if (current && ['arming', 'collecting'].includes(current.status)) throw new Error(`Finish or cancel the active ColorChecker session ${current.id} first`);
  const phones = selectedPhones(config);
  if (!phones.length) throw new Error('Select at least one phone for ColorChecker capture');
  const intervalMs = validatePhotometricInterval(value.intervalMs);
  saveConfig({ photometricAutoIntervalMs: intervalMs });
  const id = `colorchecker-${new Date().toISOString().replace(/[-:.]/g, '')}`;
  const directory = path.join(photometricCaptureRoot(), id);
  const session = {
    schemaVersion: 1, id, type: 'colorchecker-capture', status: 'arming',
    createdAt: new Date().toISOString(), completedAt: null, directory,
    intervalMs, cameras: phones.map(({ id: cameraId, name, serial, ip }) => ({ id: cameraId, name, serial, ip })), samples: []
  };
  writePhotometricCaptureSession(session);
  fs.mkdirSync(photometricCaptureRoot(), { recursive: true });
  fs.writeFileSync(path.join(photometricCaptureRoot(), 'latest-session.txt'), directory, 'utf8');
  clearPhotometricAutoTimer();
  Object.assign(photometricAutoCapture, { active: true, intervalMs, sessionId: id, status: 'arming', nextCaptureAt: null, lastCapturedAt: null, captureCount: 0, failure: null });
  job = createJob('photometric-arm');
  Object.assign(job, { phase: 'Preparing ColorChecker session', photometricSessionId: id });
  addLog(`ColorChecker session ${id} created; previews remain active between samples`);
  captureService.run('photometric-arm').then(() => {
    const armed = loadLatestPhotometricCaptureSession();
    armed.status = 'collecting';
    armed.armedAt = new Date().toISOString();
    writePhotometricCaptureSession(armed);
    setJobStage('complete', 'ColorChecker capture ready', 100);
    Object.assign(job, { state: 'complete', completedAt: new Date().toISOString(), exitCode: 0 });
    if (photometricAutoCapture.active && photometricAutoCapture.sessionId === armed.id) schedulePhotometricAutoCapture(intervalMs);
  }).catch(error => {
    const failed = loadLatestPhotometricCaptureSession();
    if (failed?.id === id) { failed.status = 'arm_failed'; failed.failure = error.message; writePhotometricCaptureSession(failed); }
    stopPhotometricAutoCapture('failed');
    photometricAutoCapture.failure = error.message;
    addLog(error.message);
    Object.assign(job, { state: 'failed', phase: 'ColorChecker array preparation failed', failure: error.message, completedAt: new Date().toISOString(), exitCode: 1 });
  });
  return photometricState();
}

function resumePhotometricCaptureSession(value = {}) {
  if (job.state === 'running' || captureService.running) throw new Error('A workflow is already running');
  const current = loadLatestPhotometricCaptureSession();
  if (current && ['arming', 'arm_failed', 'collecting'].includes(current.status)) {
    throw new Error(`Finish or cancel the active ColorChecker session ${current.id} first`);
  }
  const selected = photometricCaptureSessionById(value.sessionId);
  if (!selected || selected.status !== 'captured') throw new Error('Select a transferred ColorChecker session to extend');
  const phones = selectedPhones(config);
  const sessionIds = (selected.cameras || []).map(camera => camera.id).sort();
  const activeIds = phones.map(phone => phone.id).sort();
  if (sessionIds.length !== activeIds.length || sessionIds.some((id, index) => id !== activeIds[index])) {
    throw new Error('Select the same phones used by the original ColorChecker session');
  }
  const intervalMs = validatePhotometricInterval(value.intervalMs ?? selected.intervalMs);
  const session = {
    ...selected,
    status: 'arming',
    completedAt: null,
    intervalMs,
    needsResolve: true,
    cameras: phones.map(({ id, name, serial, ip }) => ({ id, name, serial, ip })),
    reopenHistory: [...(selected.reopenHistory || []), { reopenedAt: new Date().toISOString(), previousSampleCount: selected.samples.length }]
  };
  writePhotometricCaptureSession(session);
  fs.writeFileSync(path.join(photometricCaptureRoot(), 'latest-session.txt'), session.directory, 'utf8');
  saveConfig({ photometricAutoIntervalMs: intervalMs });
  clearPhotometricAutoTimer();
  Object.assign(photometricAutoCapture, {
    active: true, intervalMs, sessionId: session.id, status: 'arming', nextCaptureAt: null,
    lastCapturedAt: null, captureCount: 0, failure: null
  });
  job = createJob('photometric-arm');
  Object.assign(job, { phase: 'Reopening ColorChecker session', photometricSessionId: session.id });
  addLog(`ColorChecker session ${session.id} reopened at sample ${session.samples.length + 1}`);
  captureService.run('photometric-arm').then(() => {
    const armed = loadLatestPhotometricCaptureSession();
    armed.status = 'collecting';
    armed.armedAt = new Date().toISOString();
    writePhotometricCaptureSession(armed);
    setJobStage('complete', 'ColorChecker extension ready; previews remain active', 100);
    Object.assign(job, { state: 'complete', completedAt: new Date().toISOString(), exitCode: 0 });
    if (photometricAutoCapture.active && photometricAutoCapture.sessionId === armed.id) schedulePhotometricAutoCapture(intervalMs);
  }).catch(error => {
    const failed = loadLatestPhotometricCaptureSession();
    if (failed?.id === session.id) { failed.status = 'arm_failed'; failed.failure = error.message; writePhotometricCaptureSession(failed); }
    stopPhotometricAutoCapture('failed');
    photometricAutoCapture.failure = error.message;
    addLog(error.message);
    Object.assign(job, { state: 'failed', phase: 'ColorChecker session reopen failed', failure: error.message, completedAt: new Date().toISOString(), exitCode: 1 });
  });
  return photometricState();
}

function capturePhotometricSample(automatic = false) {
  if (job.state === 'running' || captureService.running) throw new Error('A workflow is already running');
  const session = loadLatestPhotometricCaptureSession();
  if (!session || session.status !== 'collecting') throw new Error('Start an active ColorChecker session first');
  const sessionIds = session.cameras.map(camera => camera.id).sort();
  const activeIds = selectedPhones(config).map(phone => phone.id).sort();
  if (sessionIds.length !== activeIds.length || sessionIds.some((id, index) => id !== activeIds[index])) {
    throw new Error('Selected phones changed after the ColorChecker session started');
  }
  const sampleIndex = session.samples.length + 1;
  job = createJob('photometric');
  Object.assign(job, { phase: `Capturing ColorChecker sample ${sampleIndex}`, photometricSessionId: session.id, sequenceExpected: session.cameras.length });
  const overrides = {
    frameCount: 1, alignBeforeCapture: false, captureDelayMs: 500, restorePreviewAfterCapture: true,
    sessionPrefix: `${session.id}-sample-${String(sampleIndex).padStart(3, '0')}`
  };
  if (automatic) photometricAutoCapture.status = 'capturing';
  captureService.run('photometric', overrides).then(result => {
    const updated = loadLatestPhotometricCaptureSession();
    updated.samples.push({
      index: sampleIndex, capturedAt: new Date().toISOString(), status: 'saved_on_phones',
      frameDirectory: result.sessionMetadata?.sessionDir || null,
      frameSessionId: result.sessionMetadata?.id || null,
      imageCount: result.metrics?.savedFrames ?? session.cameras.length,
      manifestPath: null
    });
    writePhotometricCaptureSession(updated);
    setJobStage('complete', `ColorChecker sample ${sampleIndex} captured`, 100);
    Object.assign(job, { state: 'complete', completedAt: new Date().toISOString(), exitCode: 0 });
    photometricAutoCapture.captureCount += 1;
    photometricAutoCapture.lastCapturedAt = new Date().toISOString();
    if (automatic && photometricAutoCapture.active) schedulePhotometricAutoCapture(photometricAutoCapture.intervalMs);
    else if (!photometricAutoCapture.active) photometricAutoCapture.status = 'paused';
  }).catch(error => {
    stopPhotometricAutoCapture('failed');
    photometricAutoCapture.failure = error.message;
    addLog(error.message);
    Object.assign(job, { state: 'failed', phase: 'ColorChecker sample capture failed', failure: error.message, completedAt: new Date().toISOString(), exitCode: 1 });
  });
  return job;
}

function resumePhotometricAutoCapture(value = {}) {
  const session = loadLatestPhotometricCaptureSession();
  if (!session || session.status !== 'collecting') throw new Error('Start an active ColorChecker session first');
  const intervalMs = validatePhotometricInterval(value.intervalMs ?? session.intervalMs);
  Object.assign(photometricAutoCapture, { active: true, intervalMs, sessionId: session.id, status: 'waiting', failure: null });
  schedulePhotometricAutoCapture(intervalMs);
  return photometricState();
}

function pausePhotometricAutoCapture() {
  stopPhotometricAutoCapture('paused');
  return photometricState();
}

function finishPhotometricCaptureSession() {
  stopPhotometricAutoCapture('stopped');
  if (job.state === 'running' || captureService.running) throw new Error('Wait for the active sample to finish');
  const session = loadLatestPhotometricCaptureSession();
  if (!session || session.status !== 'collecting') throw new Error('No active ColorChecker capture session');
  const pendingSamples = session.samples.filter(sample => !sample.manifestPath || !fs.existsSync(sample.manifestPath));
  if (!pendingSamples.length) throw new Error('Capture at least one new ColorChecker sample before finishing');
  job = createJob('photometric-transfer');
  Object.assign(job, { phase: 'Transferring ColorChecker samples', photometricSessionId: session.id });
  addLog(`Transferring ${pendingSamples.length} new ColorChecker samples; ${session.samples.length - pendingSamples.length} existing samples retained`);
  captureService.run('photometric-transfer', { captureSessions: pendingSamples.map(sample => sample.frameDirectory) }).then(result => {
    const completed = loadLatestPhotometricCaptureSession();
    completed.status = 'captured';
    completed.completedAt = new Date().toISOString();
    let transferIndex = 0;
    completed.samples = completed.samples.map(sample => {
      if (sample.manifestPath && fs.existsSync(sample.manifestPath)) return sample;
      const transfer = result.transfers[transferIndex++];
      return {
        ...sample, status: 'transferred', manifestPath: transfer?.manifestPath || null,
        frameDirectory: transfer?.sessionDir || sample.frameDirectory,
        transferFailedCount: Number(transfer?.transferFailures || 0)
      };
    });
    writePhotometricCaptureSession(completed);
    setJobStage('complete', 'ColorChecker session transferred', 100);
    Object.assign(job, { state: 'complete', completedAt: new Date().toISOString(), exitCode: 0 });
  }).catch(error => {
    addLog(error.message);
    Object.assign(job, { state: 'failed', phase: 'ColorChecker transfer failed', failure: error.message, completedAt: new Date().toISOString(), exitCode: 1 });
  });
  return job;
}

async function cancelPhotometricCaptureSession() {
  stopPhotometricAutoCapture('cancelled');
  if (job.state === 'running' || captureService.running) throw new Error('Wait for the active sample before cancelling');
  const session = loadLatestPhotometricCaptureSession();
  if (!session || !['arming', 'arm_failed', 'collecting'].includes(session.status)) throw new Error('No active ColorChecker capture session');
  session.status = 'cancelled';
  session.cancelledAt = new Date().toISOString();
  writePhotometricCaptureSession(session);
  try { await captureService.run('calibration-disarm'); } catch (error) { addLog(`Preview restore warning: ${error.message}`); }
  return photometricState();
}

function photometricProfiles() {
  const root = photometricRoot();
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).flatMap(entry => {
    const profilePath = path.resolve(root, entry.name, 'profile.json');
    if (!isWithin(root, profilePath) || !fs.existsSync(profilePath)) return [];
    try {
      const profile = readJsonFile(profilePath);
      const supported = Number(profile.schemaVersion || 0) >= 2;
      return [{
        id: entry.name,
        profilePath,
        createdAt: profile.createdAt,
        sourceSession: path.basename(profile.sourceSession || ''),
        status: supported ? profile.status : 'legacy',
        readyCameras: profile.readyCameras || 0,
        totalCameras: profile.totalCameras || 0,
        cameras: profile.cameras || {}
      }];
    } catch { return []; }
  }).sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
}

function photometricProfileById(profileId) {
  const profile = photometricProfiles().find(item => item.id === profileId);
  if (!profile) throw new Error('Select a generated ColorChecker profile');
  return { ...profile, profile: readJsonFile(profile.profilePath) };
}

function photometricState() {
  return {
    profiles: photometricProfiles(),
    job: photometricJob,
    captureSession: loadLatestPhotometricCaptureSession(),
    captureSessions: photometricCaptureSessions().filter(session => session.status === 'captured'),
    autoCapture: {
      active: photometricAutoCapture.active,
      intervalMs: photometricAutoCapture.intervalMs,
      sessionId: photometricAutoCapture.sessionId,
      status: photometricAutoCapture.status,
      nextCaptureAt: photometricAutoCapture.nextCaptureAt,
      lastCapturedAt: photometricAutoCapture.lastCapturedAt,
      captureCount: photometricAutoCapture.captureCount,
      failure: photometricAutoCapture.failure
    }
  };
}

function runPhotometricSolve(value = {}) {
  if (photometricJob.state === 'running' || calibrationJob.state === 'running' || job.state === 'running' || captureService.running) {
    throw new Error('A workflow is already running');
  }
  if (!fs.existsSync(CALIBRATION_PYTHON)) throw new Error('Calibration Python environment is not installed');
  if (!fs.existsSync(PHOTOMETRIC_SCRIPT)) throw new Error('ColorChecker calibration script is missing');
  const captureSession = photometricCaptureSessionById(value.sessionId);
  let sourceId;
  let sourceDirectories;
  if (captureSession) {
    if (captureSession.status !== 'captured') throw new Error('Finish and transfer the ColorChecker session before generating its profile');
    sourceId = captureSession.id;
    sourceDirectories = captureSession.samples.map(sample => sample.frameDirectory).filter(Boolean);
    if (!sourceDirectories.length) throw new Error('The ColorChecker session has no transferred samples');
  } else {
    const input = resolveSplatInput(value.sessionId);
    sourceId = input.session.session;
    sourceDirectories = [input.sessionPath];
  }
  const id = `mcc24-${new Date().toISOString().replace(/[-:.]/g, '').replace('Z', 'Z')}`;
  const outputDirectory = path.join(photometricRoot(), id);
  fs.mkdirSync(outputDirectory, { recursive: true });
  photometricJob = {
    state: 'running', phase: 'Detecting ColorChecker charts', profileId: id,
    sourceSession: sourceId, startedAt: new Date().toISOString(), completedAt: null, result: null, failure: null
  };
  const scriptArgs = [PHOTOMETRIC_SCRIPT, '--output-dir', outputDirectory, '--source-id', sourceId];
  for (const directory of sourceDirectories) scriptArgs.push('--session', directory);
  execFileAsync(CALIBRATION_PYTHON, scriptArgs, { cwd: ROOT, windowsHide: true, timeout: 10 * 60 * 1000, maxBuffer: 20 * 1024 * 1024 }).then(output => {
    const result = parseCliJson(output.stdout);
    if (captureSession) {
      const solvedSession = photometricCaptureSessionById(captureSession.id);
      solvedSession.needsResolve = false;
      solvedSession.solvedSampleCount = solvedSession.samples.length;
      solvedSession.lastSolvedAt = new Date().toISOString();
      writePhotometricCaptureSession(solvedSession);
    }
    photometricJob = { ...photometricJob, state: 'complete', phase: 'ColorChecker profile generated', completedAt: new Date().toISOString(), result };
  }).catch(error => {
    let result = null;
    try { result = parseCliJson(error.stdout || ''); } catch {}
    const failure = result?.status === 'failed'
      ? 'No ColorChecker was detected in the selected capture session'
      : String(error.stderr || error.message).trim().split(/\r?\n/).slice(-3).join(' ');
    photometricJob = { ...photometricJob, state: 'failed', phase: 'ColorChecker calibration failed', completedAt: new Date().toISOString(), result, failure };
  });
  return photometricJob;
}

function runCalibrationSolve(value = {}) {
  if (calibrationJob.state === 'running' || job.state === 'running' || captureService.running) throw new Error('A workflow is already running');
  if (!fs.existsSync(CALIBRATION_PYTHON)) throw new Error('Calibration Python environment is not installed');
  const session = calibrationSessionById(value.sessionId);
  if (session.status !== 'captured') throw new Error('Finish and transfer the open ChArUco session before solving calibration');
  const family = String(value.aprilTagFamily || '36H11').toUpperCase();
  if (!['16H5', '25H9', '36H10', '36H11'].includes(family)) throw new Error('Unsupported AprilTag family');
  const tagSizeM = Number(value.aprilTagSizeM || 0.17);
  if (!(tagSizeM > 0 && tagSizeM <= 2)) throw new Error('Enter the physical AprilTag black-square size in meters');
  calibrationJob = {
    state: 'running', mode: 'solve', phase: 'Detecting ChArUco boards and solving rig geometry',
    sessionId: session.id, startedAt: new Date().toISOString(), completedAt: null, result: null, failure: null
  };
  execFileAsync(CALIBRATION_PYTHON, [
    CALIBRATION_SCRIPT, '--mode', 'solve', '--session', session.sessionPath, '--annotations',
    '--april-tag-family', family, '--april-tag-size-m', String(tagSizeM)
  ], { cwd: ROOT, windowsHide: true, timeout: 15 * 60 * 1000, maxBuffer: 20 * 1024 * 1024 }).then(output => {
    const result = parseCliJson(output.stdout);
    markCharucoSessionSolved(ROOT, config.outputRoot, session.id);
    calibrationJob = { ...calibrationJob, state: 'complete', phase: 'Calibration outputs generated', completedAt: new Date().toISOString(), result };
  }).catch(error => {
    calibrationJob = { ...calibrationJob, state: 'failed', phase: 'Calibration failed', completedAt: new Date().toISOString(), failure: String(error.stderr || error.message).trim().split(/\r?\n/).slice(-3).join(' ') };
  });
  return calibrationJob;
}

async function runQuickRecalibration(value = {}) {
  if (calibrationJob.state === 'running' || job.state === 'running' || captureService.running) throw new Error('A workflow is already running');
  const session = calibrationSessionById(value.sessionId);
  const summaryPath = path.join(session.directory, 'analysis', 'calibration', 'calibration-summary.json');
  if (!fs.existsSync(summaryPath)) throw new Error('Run the full calibration for this session first');
  const target = session.cameras.find(item => item.id === value.cameraId);
  if (!target) throw new Error('Select a camera from the calibrated session');
  const fleet = session.cameras.map(camera => {
    const current = config.phones.find(item => item.id === camera.id) || camera;
    return { ...camera, ...current };
  });
  const unavailable = fleet.filter(phone => !phone.ip || !phone.serial);
  if (unavailable.length) throw new Error(`Missing IP or ADB serial for: ${unavailable.map(phone => phone.id).join(', ')}`);
  calibrationJob = {
    state: 'running', mode: 'recalibrate', phase: `Arming ${fleet.length}-camera AprilTag validation`,
    sessionId: session.id, cameraId: target.id, startedAt: new Date().toISOString(), completedAt: null, result: null, failure: null
  };
  const python = config.pythonExecutable || 'python';
  const cli = cameraScopeCli();
  const run = (executable, args, options = {}) => execFileAsync(executable, args, { cwd: ROOT, windowsHide: true, timeout: options.timeout || 90000, maxBuffer: 10 * 1024 * 1024 });
  try {
    await Promise.all(fleet.map(phone => run(python, [
      cli, '--host', phone.ip, '--timeout', '4', 'set', '--no-stream', '--capture', '--no-raw'
    ])));
    await new Promise(resolve => setTimeout(resolve, 1000));
    calibrationJob.phase = `Capturing synchronized AprilTags with ${fleet.length} cameras`;
    const captured = await run(python, [
      cli, 'capture-sequence', '--hosts', ...fleet.map(phone => phone.ip), '--jobs', String(fleet.length),
      '--align-first', '--frame-count', '1', '--jpeg-quality', String(Number(config.jpegQuality) || 90),
      '--delay-ms', '500', '--completion-timeout', '60', '--prefix', `quick-array-${target.id}`
    ]);
    const report = parseCliJson(captured.stdout);
    const capturesDir = path.join(session.directory, 'analysis', 'calibration', 'quick-recalibration', 'captures');
    const captureId = `array-${Date.now()}`;
    const captureDir = path.join(capturesDir, captureId);
    fs.mkdirSync(captureDir, { recursive: true });
    const reportByHost = new Map((report.results || []).map(result => [result.host, result]));
    const capturedFrames = fleet.flatMap(phone => {
      const phoneResult = reportByHost.get(phone.ip);
      const frame = phoneResult?.frames?.find(item => item.event === 'sequenceFrameSaved' && item.file);
      return frame ? [{ phone, frame }] : [];
    });
    if (!capturedFrames.some(item => item.phone.id === target.id)) {
      throw new Error(`CameraScope did not save the target frame for ${target.id}`);
    }
    calibrationJob.phase = `Transferring ${capturedFrames.length} array validation frames`;
    const images = await Promise.all(capturedFrames.map(async ({ phone, frame }) => {
      const imagePath = path.join(captureDir, `${phone.id}.jpg`);
      await run(config.adbExecutable || 'adb', ['-s', phone.serial, 'pull', frame.file, imagePath]);
      return {
        cameraId: phone.id,
        imagePath,
        sourcePath: frame.file,
        actualLeaderNs: frame.actualLeaderNs ?? null
      };
    }));
    const imageSetPath = path.join(captureDir, 'image-set.json');
    fs.writeFileSync(imageSetPath, JSON.stringify({
      schemaVersion: 1,
      createdAt: new Date().toISOString(),
      sessionId: session.id,
      targetCameraId: target.id,
      captureReport: report.savedTo || null,
      images
    }, null, 2), 'utf8');
    calibrationJob.phase = `Robustly solving ${target.id} against the stationary array`;
    const solved = await run(CALIBRATION_PYTHON, [
      CALIBRATION_SCRIPT, '--mode', 'recalibrate', '--calibration', summaryPath,
      '--camera-id', target.id, '--image-set', imageSetPath
    ], { timeout: 5 * 60 * 1000 });
    calibrationJob = {
      ...calibrationJob,
      state: 'complete',
      phase: `${target.id} pose recalibrated with ${images.length}-camera validation`,
      completedAt: new Date().toISOString(),
      result: parseCliJson(solved.stdout)
    };
  } catch (error) {
    calibrationJob = { ...calibrationJob, state: 'failed', phase: 'Quick recalibration failed', completedAt: new Date().toISOString(), failure: String(error.stderr || error.message).trim().split(/\r?\n/).slice(-3).join(' ') };
  } finally {
    const restored = await Promise.allSettled(fleet.map(phone => run(python, [
      cli, '--host', phone.ip, '--timeout', '4', 'set', '--stream', '--capture', '--no-raw'
    ])));
    const restoreFailures = restored.filter(item => item.status === 'rejected').length;
    if (restoreFailures) calibrationJob.previewWarning = `${restoreFailures} camera previews could not be restored`;
  }
  return calibrationJob;
}

async function runFullArrayRecalibration(value = {}) {
  if (calibrationJob.state === 'running' || job.state === 'running' || captureService.running) throw new Error('A workflow is already running');
  const session = calibrationSessionById(value.sessionId);
  const summaryPath = path.join(session.directory, 'analysis', 'calibration', 'calibration-summary.json');
  if (!fs.existsSync(summaryPath)) throw new Error('Run the full calibration for this session first');
  const fleet = session.cameras.map(camera => ({ ...camera, ...(config.phones.find(item => item.id === camera.id) || {}) }));
  const unavailable = fleet.filter(phone => !phone.ip || !phone.serial);
  if (unavailable.length) throw new Error(`Missing IP or ADB serial for: ${unavailable.map(phone => phone.id).join(', ')}`);
  calibrationJob = {
    state: 'running', mode: 'recalibrate-array', phase: `Arming ${fleet.length}-camera AprilTag recovery`,
    sessionId: session.id, startedAt: new Date().toISOString(), completedAt: null, result: null, failure: null
  };
  const python = config.pythonExecutable || 'python';
  const cli = cameraScopeCli();
  const run = (executable, args, options = {}) => execFileAsync(executable, args, { cwd: ROOT, windowsHide: true, timeout: options.timeout || 90000, maxBuffer: 20 * 1024 * 1024 });
  try {
    await Promise.all(fleet.map(phone => run(python, [cli, '--host', phone.ip, '--timeout', '4', 'set', '--no-stream', '--capture', '--no-raw'])));
    await new Promise(resolve => setTimeout(resolve, 1000));
    calibrationJob.phase = `Capturing fixed AprilTags with ${fleet.length} cameras`;
    const captured = await run(python, [
      cli, 'capture-sequence', '--hosts', ...fleet.map(phone => phone.ip), '--jobs', String(fleet.length),
      '--align-first', '--frame-count', '1', '--jpeg-quality', String(Number(config.jpegQuality) || 90),
      '--delay-ms', '500', '--completion-timeout', '60', '--prefix', 'full-array-recalibration'
    ]);
    const report = parseCliJson(captured.stdout);
    const captureId = `full-array-${Date.now()}`;
    const captureDir = path.join(session.directory, 'analysis', 'calibration', 'quick-recalibration', 'captures', captureId);
    fs.mkdirSync(captureDir, { recursive: true });
    const reportByHost = new Map((report.results || []).map(result => [result.host, result]));
    const capturedFrames = fleet.flatMap(phone => {
      const frame = reportByHost.get(phone.ip)?.frames?.find(item => item.event === 'sequenceFrameSaved' && item.file);
      return frame ? [{ phone, frame }] : [];
    });
    if (capturedFrames.length !== fleet.length) {
      const capturedIds = new Set(capturedFrames.map(item => item.phone.id));
      throw new Error(`Full-array capture is incomplete. Missing: ${fleet.filter(phone => !capturedIds.has(phone.id)).map(phone => phone.id).join(', ')}`);
    }
    calibrationJob.phase = `Transferring ${capturedFrames.length} full-array frames`;
    const images = await Promise.all(capturedFrames.map(async ({ phone, frame }) => {
      const imagePath = path.join(captureDir, `${phone.id}.jpg`);
      await run(config.adbExecutable || 'adb', ['-s', phone.serial, 'pull', frame.file, imagePath]);
      return { cameraId: phone.id, imagePath, sourcePath: frame.file, actualLeaderNs: frame.actualLeaderNs ?? null };
    }));
    const imageSetPath = path.join(captureDir, 'image-set.json');
    fs.writeFileSync(imageSetPath, JSON.stringify({
      schemaVersion: 1, createdAt: new Date().toISOString(), sessionId: session.id,
      captureMode: 'full_array_tag_map', captureReport: report.savedTo || null, images
    }, null, 2), 'utf8');
    calibrationJob.phase = `Solving ${fleet.length} cameras against the fixed AprilTag map`;
    const solved = await run(CALIBRATION_PYTHON, [
      CALIBRATION_SCRIPT, '--mode', 'recalibrate-array', '--calibration', summaryPath, '--image-set', imageSetPath
    ], { timeout: 15 * 60 * 1000 });
    const result = parseCliJson(solved.stdout);
    calibrationJob = {
      ...calibrationJob, state: 'complete', phase: `${result.readyCameraCount} of ${result.cameraCount} camera poses recovered`,
      completedAt: new Date().toISOString(), result
    };
  } catch (error) {
    calibrationJob = { ...calibrationJob, state: 'failed', phase: 'Full-array recalibration failed', completedAt: new Date().toISOString(), failure: String(error.stderr || error.message).trim().split(/\r?\n/).slice(-3).join(' ') };
  } finally {
    const restored = await Promise.allSettled(fleet.map(phone => run(python, [cli, '--host', phone.ip, '--timeout', '4', 'set', '--stream', '--capture', '--no-raw'])));
    const restoreFailures = restored.filter(item => item.status === 'rejected').length;
    if (restoreFailures) calibrationJob.previewWarning = `${restoreFailures} camera previews could not be restored`;
  }
  return calibrationJob;
}

async function colorFleetState() {
  const phones = selectedPhones(config);
  const results = await readColorProcessing(phones);
  return { ...summarizeColorProcessing(results), configured: cloneColorProcessing(config.colorProcessing), phones: results };
}

async function applyColorFleet(value) {
  if (job.state === 'running' || captureService.running) throw new Error('Color settings cannot change while a workflow is running');
  const phones = selectedPhones(config);
  if (!phones.length) throw new Error('Select at least one phone');
  const configured = mergeColorProcessing(config.colorProcessing, value);
  const before = await readColorProcessing(phones);
  const applied = await applyColorProcessing(phones, configured);
  await new Promise(resolve => setTimeout(resolve, 100));
  const verified = await readColorProcessing(phones);
  const appliedByIp = new Map(applied.map(result => [result.ip, result]));
  const results = verified.map(result => {
    const application = appliedByIp.get(result.ip);
    const appliedOk = Boolean(application?.ok);
    return { ...result, ok: Boolean(result.ok && appliedOk), verified: Boolean(result.ok), applied: appliedOk, applyError: appliedOk ? null : application?.error || 'Color command failed' };
  });
  saveConfig({ colorProcessing: configured });
  return { ...summarizeColorProcessing(results), configured, before, phones: results };
}

async function resetColorFleet() {
  if (job.state === 'running' || captureService.running) throw new Error('Color settings cannot change while a workflow is running');
  const phones = selectedPhones(config);
  if (!phones.length) throw new Error('Select at least one phone');
  const reset = await resetColorProcessing(phones);
  await new Promise(resolve => setTimeout(resolve, 100));
  const verified = await readColorProcessing(phones);
  const resetByIp = new Map(reset.map(result => [result.ip, result]));
  const results = verified.map(result => {
    const command = resetByIp.get(result.ip);
    const appliedOk = Boolean(command?.ok);
    return { ...result, ok: Boolean(result.ok && appliedOk), verified: Boolean(result.ok), applied: appliedOk, applyError: appliedOk ? null : command?.error || 'Reset command failed' };
  });
  const configured = cloneColorProcessing(DEFAULT_COLOR_PROCESSING);
  saveConfig({ colorProcessing: configured });
  return { ...summarizeColorProcessing(results), configured, phones: results };
}

async function syncAutomaticColor(leaderId, timeoutMs = 8000) {
  if (job.state === 'running' || captureService.running) throw new Error('Automatic color cannot synchronize while a workflow is running');
  const phones = selectedPhones(config);
  if (!phones.length) throw new Error('Select at least one phone');
  const leader = phones.find(phone => phone.id === leaderId || phone.ip === leaderId);
  if (!leader) throw new Error('Select an enabled leader phone');

  addLog(`Automatic color: sampling ${leader.name || leader.id} (${leader.ip})`);
  const before = await readColorProcessing(phones);
  const sampling = await autoColorSnapshot(leader, timeoutMs);
  addLog(`Automatic color: leader converged and locked in ${sampling.elapsedMs} ms`);

  const followers = phones.filter(phone => phone.ip !== leader.ip);
  const followerCommands = await applyColorProcessing(followers, sampling.snapshot);
  await new Promise(resolve => setTimeout(resolve, 100));
  const verified = await readColorProcessing(phones);
  const commandByIp = new Map(followerCommands.map(result => [result.ip, result]));
  const results = verified.map(result => {
    const isLeader = result.ip === leader.ip;
    const command = isLeader ? { ok: true } : commandByIp.get(result.ip);
    const applied = Boolean(command?.ok);
    const matchesSnapshot = Boolean(result.ok && colorProcessingMatches(result.colorProcessing, sampling.snapshot));
    return {
      ...result,
      ok: Boolean(result.ok && applied && matchesSnapshot),
      role: isLeader ? 'leader' : 'follower',
      applied,
      verified: Boolean(result.ok),
      matchesSnapshot,
      applyError: applied ? (matchesSnapshot ? null : 'Verified state does not match leader snapshot') : command?.error || 'Color command failed'
    };
  });

  saveConfig({ colorLeaderId: leader.id, colorProcessing: sampling.snapshot });
  const matched = results.filter(result => result.ok).length;
  addLog(`Automatic color: ${matched}/${phones.length} phones verified against ${leader.name || leader.id}`);
  return {
    ...summarizeColorProcessing(results),
    configured: sampling.snapshot,
    leader: sampling.leader,
    sampling: {
      elapsedMs: sampling.elapsedMs,
      captureWasRunning: sampling.captureWasRunning,
      convergedFrame: sampling.convergedFrame,
      lockedFrame: sampling.lockedFrame
    },
    before,
    phones: results
  };
}
function splatFrames() {
  const root = path.resolve(ROOT, config.outputRoot || DEFAULTS.outputRoot, 'splats');
  if (!root.startsWith(ROOT) || !fs.existsSync(root)) return [];
  const out = [];
  function walk(dir) { for (const ent of fs.readdirSync(dir, { withFileTypes:true })) { const p=path.join(dir,ent.name); if(ent.isDirectory()) walk(p); else if(/\.(ply|splat|ksplat|glb)$/i.test(ent.name)) out.push(path.relative(root,p).replaceAll('\\','/')); } }
  walk(root); return out.slice(0, 2000);
}
function latestSplatProgress() {
  const sync = latestSyncFrames();
  if (!sync.session || !sync.frames.length) return { session:sync.session, completed:0, total:sync.frames.length, percent:0 };
  const splatSessionRoot = path.resolve(ROOT, config.outputRoot || DEFAULTS.outputRoot, 'splats', sync.session);
  const completed = sync.frames.reduce((count, frame) => {
    const output = path.resolve(splatSessionRoot, frame.folder, 'gs_ply', '0000.ply');
    return count + (isWithin(splatSessionRoot, output) && fs.existsSync(output) ? 1 : 0);
  }, 0);
  return { session:sync.session, completed, total:sync.frames.length, percent:sync.frames.length ? completed / sync.frames.length * 100 : 0 };
}
function playbackManifest(session) {
  const outputRoot = path.resolve(ROOT, config.outputRoot || DEFAULTS.outputRoot);
  const framesRoot = path.join(outputRoot, 'frames');
  const manifestPath = path.resolve(framesRoot, session, 'frame-manifest.json');
  if (!isWithin(framesRoot, manifestPath) || !fs.existsSync(manifestPath)) return null;
  return JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
}
function playbackSessions() {
  const splatsRoot = path.resolve(ROOT, config.outputRoot || DEFAULTS.outputRoot, 'splats');
  if (!fs.existsSync(splatsRoot)) return { defaultSession:null, sessions:[] };
  const sessions = fs.readdirSync(splatsRoot, { withFileTypes:true }).filter(ent => ent.isDirectory()).map(ent => {
    const sessionRoot = path.resolve(splatsRoot, ent.name);
    if (!isWithin(splatsRoot, sessionRoot)) return null;
    const manifest = playbackManifest(ent.name);
    const manifestFrames = Array.isArray(manifest?.frames) ? manifest.frames : manifest?.frames ? [manifest.frames] : [];
    const available = fs.readdirSync(sessionRoot, { withFileTypes:true }).filter(frame => frame.isDirectory() && fs.existsSync(path.join(sessionRoot, frame.name, 'gs_ply', '0000.ply'))).length;
    if (!available) return null;
    const stat = fs.statSync(sessionRoot);
    const createdAt = manifest?.createdAt || stat.mtime.toISOString();
    return { session:ent.name, createdAt, available, total:manifestFrames.length || available, modifiedAt:stat.mtime.toISOString() };
  }).filter(Boolean).sort((a,b) => new Date(b.modifiedAt) - new Date(a.modifiedAt));
  return { defaultSession:sessions[0]?.session || null, sessions };
}
function playbackFrames(requestedSession) {
  const availableSessions = playbackSessions();
  const session = requestedSession || availableSessions.defaultSession;
  if (!session || !availableSessions.sessions.some(item => item.session === session)) return { session:null, total:0, frames:[], message:'No completed Gaussian PLY sessions were found.' };
  const splatsRoot = path.resolve(ROOT, config.outputRoot || DEFAULTS.outputRoot, 'splats');
  const sessionRoot = path.resolve(splatsRoot, session);
  if (!isWithin(splatsRoot, sessionRoot)) throw new Error('Invalid splat session');
  const manifest = playbackManifest(session);
  const manifestFrames = Array.isArray(manifest?.frames) ? manifest.frames : manifest?.frames ? [manifest.frames] : [];
  const manifestByFolder = new Map(manifestFrames.map((frame,index) => [frame.folder, { ...frame, index }]));
  const folders = fs.readdirSync(sessionRoot, { withFileTypes:true }).filter(ent => ent.isDirectory() && fs.existsSync(path.join(sessionRoot, ent.name, 'gs_ply', '0000.ply'))).map(ent => ent.name);
  folders.sort((a,b) => (manifestByFolder.get(a)?.index ?? Number.MAX_SAFE_INTEGER) - (manifestByFolder.get(b)?.index ?? Number.MAX_SAFE_INTEGER) || a.localeCompare(b));
  const frames = folders.map((folder, availableIndex) => {
    const target = path.join(sessionRoot, folder, 'gs_ply', '0000.ply');
    const source = manifestByFolder.get(folder);
    const query = new URLSearchParams({ session, frame:folder, file:'gs_ply/0000.ply', v:String(Math.trunc(fs.statSync(target).mtimeMs)) }).toString();
    return { index:source?.index ?? availableIndex, folder, groupedLeaderNs:source?.groupedLeaderNs ?? null, format:'ply', url:`/api/splat-file?${query}` };
  });
  return { session, createdAt:manifest?.createdAt || null, total:manifestFrames.length || frames.length, frames };
}
function isWithin(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}
function latestSyncFrames(requestedSession = null) {
  const outputRoot = path.resolve(ROOT, config.outputRoot || DEFAULTS.outputRoot);
  const framesRoot = path.join(outputRoot, 'frames');
  let sessionName = String(requestedSession || '').trim();
  if (!sessionName) sessionName = splatInputSessions().defaultSession || '';
  if (!sessionName || path.basename(sessionName) !== sessionName) {
    return { session:null, frames:[], message:'Select a transferred capture session.' };
  }
  const sessionDir = path.resolve(framesRoot, sessionName);
  const manifestPath = path.join(sessionDir, 'frame-manifest.json');
  if (!isWithin(framesRoot, sessionDir) || !fs.existsSync(manifestPath)) return { session:null, frames:[], message:'The selected frame manifest is unavailable.' };
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
  const session = path.basename(sessionDir);
  const frames = (Array.isArray(manifest.frames) ? manifest.frames : manifest.frames ? [manifest.frames] : []).map(frame => {
    const frameDir = path.resolve(sessionDir, frame.folder);
    if (!isWithin(sessionDir, frameDir)) return null;
    const files = (Array.isArray(frame.files) ? frame.files : frame.files ? [frame.files] : []).map(file => {
      const ext = path.extname(file.file || '').toLowerCase();
      const viewable = ['.jpg','.jpeg','.png','.webp'].includes(ext);
      const query = new URLSearchParams({ session, frame:frame.folder, file:file.file }).toString();
      return { ...file, viewable, url:viewable ? `/api/frame-file?${query}` : null };
    });
    const leaders = files.filter(f => f.actualLeaderNs != null).map(f => Number(f.actualLeaderNs)).filter(Number.isFinite);
    const spreadNs = leaders.length ? Math.max(...leaders) - Math.min(...leaders) : 0;
    return { ...frame, files, spreadNs };
  }).filter(Boolean);
  return { session, createdAt:manifest.createdAt, intervalNs:manifest.intervalNs ?? null, intervalSource:manifest.intervalSource ?? null, metrics:manifest.metrics ?? null, frames };
}
function serveFrameFile(url, res) {
  const outputRoot = path.resolve(ROOT, config.outputRoot || DEFAULTS.outputRoot);
  const framesRoot = path.join(outputRoot, 'frames');
  const target = path.resolve(framesRoot, url.searchParams.get('session') || '', url.searchParams.get('frame') || '', url.searchParams.get('file') || '');
  const ext = path.extname(target).toLowerCase();
  if (!isWithin(framesRoot, target) || !['.jpg','.jpeg','.png','.webp'].includes(ext) || !fs.existsSync(target) || fs.statSync(target).isDirectory()) return json(res,404,{error:'Frame image not found'});
  res.writeHead(200, {'Content-Type':types[ext] || 'application/octet-stream','Cache-Control':'private, max-age=300'});
  fs.createReadStream(target).pipe(res);
}
function serveSplatFile(url, res) {
  const splatsRoot = path.resolve(ROOT, config.outputRoot || DEFAULTS.outputRoot, 'splats');
  const target = path.resolve(splatsRoot, url.searchParams.get('session') || '', url.searchParams.get('frame') || '', url.searchParams.get('file') || '');
  const ext = path.extname(target).toLowerCase();
  if (!isWithin(splatsRoot, target) || !['.ply','.splat','.ksplat'].includes(ext) || !fs.existsSync(target) || fs.statSync(target).isDirectory()) return json(res,404,{error:'Gaussian splat file not found'});
  const stat = fs.statSync(target);
  res.writeHead(200, {'Content-Type':'application/octet-stream','Content-Length':stat.size,'Cache-Control':'private, max-age=3600'});
  fs.createReadStream(target).pipe(res);
}
const types = { '.html':'text/html; charset=utf-8','.css':'text/css','.js':'text/javascript','.svg':'image/svg+xml','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp' };
const server = http.createServer(async (req,res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname === '/api/config' && req.method === 'GET') return json(res,200,{...config,phones:config.phones.map((p,i)=>({...p,...routeFor(i)}))});
    if (url.pathname === '/api/config' && req.method === 'PUT') { saveConfig(await body(req)); await startGateway(); return json(res,200,{...config,phones:config.phones.map((p,i)=>({...p,...routeFor(i)}))}); }
    if (url.pathname === '/api/gateway' && req.method === 'GET') return json(res,200,await gatewayState());
    if (url.pathname === '/api/gateway/start' && req.method === 'POST') { await startGateway(); return json(res,200,{running:true,routes:config.phones.map((phone,index)=>({...routeFor(index),ip:phone.ip}))}); }
    if (url.pathname === '/api/gateway/stop' && req.method === 'POST') { stopGateway(); return json(res,200,{running:false}); }
    if (url.pathname === '/api/phones/relaunch' && req.method === 'POST') return json(res,200,await relaunchPhones());
    if (url.pathname === '/api/phones/camera' && req.method === 'POST') { const b=await body(req); return json(res,200,await applyCameraFacing(b.facing)); }
    if (url.pathname === '/api/color-processing' && req.method === 'GET') return json(res,200,await colorFleetState());
    if (url.pathname === '/api/color-processing/apply' && req.method === 'POST') { const b=await body(req); return json(res,200,await applyColorFleet(b.value || b)); }
    if (url.pathname === '/api/color-processing/reset' && req.method === 'POST') return json(res,200,await resetColorFleet());
    if (url.pathname === '/api/color-processing/follow-leader' && req.method === 'POST') { const b=await body(req); return json(res,200,await syncAutomaticColor(b.leaderId, b.timeoutMs)); }
    if (url.pathname === '/api/calibration/charuco' && req.method === 'GET') return json(res,200,charucoState());
    if (url.pathname === '/api/calibration/charuco/session' && req.method === 'POST') return json(res,201,startCharucoCaptureSession(await body(req)));
    if (url.pathname === '/api/calibration/charuco/session/resume' && req.method === 'POST') return json(res,200,resumeCharucoCaptureSession(await body(req)));
    if (url.pathname === '/api/calibration/charuco/capture' && req.method === 'POST') return json(res,202,captureCharucoPose());
    if (url.pathname === '/api/calibration/charuco/auto/start' && req.method === 'POST') return json(res,200,startCharucoAutoCapture(await body(req)));
    if (url.pathname === '/api/calibration/charuco/auto/stop' && req.method === 'POST') return json(res,200,stopCharucoAutoCapture());
    if (url.pathname === '/api/calibration/charuco/complete' && req.method === 'POST') return json(res,202,finishCharucoCaptureSession());
    if (url.pathname === '/api/calibration/charuco/cancel' && req.method === 'POST') return json(res,200,await cancelCharucoCaptureSession());
    if (url.pathname === '/api/calibration/pipeline' && req.method === 'GET') return json(res,200,calibrationState());
    if (url.pathname === '/api/calibration/solve' && req.method === 'POST') return json(res,202,runCalibrationSolve(await body(req)));
    if (url.pathname === '/api/calibration/recalibrate' && req.method === 'POST') return json(res,200,await runQuickRecalibration(await body(req)));
    if (url.pathname === '/api/calibration/recalibrate/promote' && req.method === 'POST') return json(res,200,promoteQuickRecalibration(await body(req)));
    if (url.pathname === '/api/calibration/recalibrate-array' && req.method === 'POST') return json(res,200,await runFullArrayRecalibration(await body(req)));
    if (url.pathname === '/api/calibration/recalibrate-array/promote' && req.method === 'POST') return json(res,200,promoteFullArrayRecalibration(await body(req)));
    if (url.pathname === '/api/photometric' && req.method === 'GET') return json(res,200,photometricState());
    if (url.pathname === '/api/photometric/capture/start' && req.method === 'POST') return json(res,201,startPhotometricCaptureSession(await body(req)));
    if (url.pathname === '/api/photometric/capture/resume' && req.method === 'POST') return json(res,200,resumePhotometricCaptureSession(await body(req)));
    if (url.pathname === '/api/photometric/capture/auto/start' && req.method === 'POST') return json(res,200,resumePhotometricAutoCapture(await body(req)));
    if (url.pathname === '/api/photometric/capture/auto/stop' && req.method === 'POST') return json(res,200,pausePhotometricAutoCapture());
    if (url.pathname === '/api/photometric/capture/finish' && req.method === 'POST') return json(res,202,finishPhotometricCaptureSession());
    if (url.pathname === '/api/photometric/capture/cancel' && req.method === 'POST') return json(res,200,await cancelPhotometricCaptureSession());
    if (url.pathname === '/api/photometric/solve' && req.method === 'POST') return json(res,202,runPhotometricSolve(await body(req)));
    if (url.pathname === '/api/job' && req.method === 'GET') return json(res,200,job);
    if (url.pathname === '/api/splat-inputs' && req.method === 'GET') return json(res,200,splatInputSessions(url.searchParams.get('session')));
    if (url.pathname === '/api/run' && req.method === 'POST') { const b=await body(req); runWorkflow(b.mode || 'full', b); return json(res,202,job); }
    if (url.pathname === '/api/stop' && req.method === 'POST') { stopCharucoAutoCapture('stopped'); captureService.cancel(); return json(res,200,{ok:true}); }
    if (url.pathname === '/api/splats') return json(res,200,{frames:splatFrames(),progress:latestSplatProgress()});
    if (url.pathname === '/api/playback-sessions' && req.method === 'GET') return json(res,200,playbackSessions());
    if (url.pathname === '/api/playback-frames' && req.method === 'GET') return json(res,200,playbackFrames(url.searchParams.get('session')));
    if (url.pathname === '/api/sync-frames' && req.method === 'GET') return json(res,200,latestSyncFrames(url.searchParams.get('session')));
    if (url.pathname === '/api/frame-file' && req.method === 'GET') return serveFrameFile(url,res);
    if (url.pathname === '/api/splat-file' && req.method === 'GET') return serveSplatFile(url,res);
    const vendorFiles = {
      '/vendor/three.module.js': path.join(ROOT, 'node_modules', 'three', 'build', 'three.module.js'),
      '/vendor/gaussian-splats-3d.module.js': path.join(ROOT, 'node_modules', '@mkkellogg', 'gaussian-splats-3d', 'build', 'gaussian-splats-3d.module.js')
    };
    if (vendorFiles[url.pathname]) {
      const vendorFile = vendorFiles[url.pathname];
      if (!fs.existsSync(vendorFile)) return json(res,404,{error:'Viewer dependency not installed'});
      res.writeHead(200, {'Content-Type':'text/javascript; charset=utf-8','Cache-Control':'private, max-age=86400'});
      return fs.createReadStream(vendorFile).pipe(res);
    }
    let file = url.pathname === '/' ? path.join(PUBLIC,'index.html') : path.join(PUBLIC, decodeURIComponent(url.pathname));
    if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return json(res,404,{error:'Not found'});
    res.writeHead(200, {'Content-Type':types[path.extname(file)] || 'application/octet-stream'}); fs.createReadStream(file).pipe(res);
  } catch(e) { json(res,400,{error:e.message}); }
});
server.listen(PORT, '127.0.0.1', () => console.log(`SPLAT//CONTROL running at http://127.0.0.1:${PORT}`));
startGateway().catch(e => console.error(`Preview gateway unavailable: ${e.message}`));
process.on('exit', () => { clearCharucoAutoTimer(); clearPhotometricAutoTimer(); stopGateway(); });
