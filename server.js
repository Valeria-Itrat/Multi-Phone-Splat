const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const dgram = require('dgram');
const { isWireless, validateConnection, WirelessReceiver } = require('./lib/camerascope-wireless');
const { canWakePhones, wirelessAdbEnabled, restartCameraScope } = require('./lib/camerascope-adb');
const { PhoneIpDiscovery, resolveWakePhones } = require('./lib/phone-ip-discovery');
const { CalibrationPipeline } = require('./lib/calibration-pipeline');
const { PoseCalibration, listIntrinsicProfiles } = require('./lib/pose-calibration');
const { participantPhone, normalizeParticipantPreview } = require('./lib/participant-preview');
const { generationSelection, reserveGenerationRun, trainingPreviewCamera } = require('./lib/splat-generation');
const { colmapInitializationLabel } = require('./public/colmap-metadata');
const { listSplatCalibrationProfiles } = require('./lib/splat-calibration-profiles');
const { writeDa3Calibration } = require('./lib/da3-calibration');
const { listUnityCalibrationProfiles, writeGenerationCalibration } = require('./lib/unity-calibration-profiles');
const { publishRig, publishedRig } = require('./lib/unity-rig');
const { listUnityCaptures, importUnityCapture, createUnityCaptureIndex, originalUnityImage } = require('./lib/unity-captures');
const { buildStabilization } = require('./lib/pseudo4d-review');
const { readCrop, saveCrop } = require('./lib/splat-crop');
const { AtgsService } = require('./lib/atgs');
const { CAPTURE_STAGES, CameraScopeCaptureService, parseCliJson, selectedPhones, validatePhaseStaggerMs } = require('./lib/camerascope-capture');
const {
  DEFAULT_COLOR_PROCESSING,
  applyColorProcessing,
  autoColorSnapshot,
  cloneColorProcessing,
  colorProcessingMatches,
  mergeColorProcessing,
  readColorProcessing,
  resetColorProcessing,
  sendUdpCommand,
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
const UNITY_CAPTURES = path.resolve(ROOT, process.env.SPLAT_UNITY_CAPTURES || '../universal-reconstruction-simulator/captures');
const unityCaptureIndex = createUnityCaptureIndex(UNITY_CAPTURES);
const isUnityOutput = folder => path.relative(UNITY_CAPTURES, path.resolve(ROOT, folder || DEFAULTS.outputRoot)) === '';
const PUBLIC = path.join(ROOT, 'public');
const SUPERSPLAT_DIST = path.resolve(process.env.SUPERSPLAT_ROOT || 'C:\\Users\\EXP_Research\\repo\\supersplat', 'dist');
const CONFIG = path.join(ROOT, '.camerascope', 'webapp-config.json');
const PORT = Number(process.env.PORT || 4173);
const PHONE_INVENTORY_PATH = path.join(ROOT, 'config', 'phone-inventory.json');
const PHONE_INVENTORY = JSON.parse(fs.readFileSync(PHONE_INVENTORY_PATH, 'utf8'));
const DEFAULTS = {
  connectionMode: 'usb', wirelessTransferPort: 8080, wirelessAdbEnabled: false,
  phones: PHONE_INVENTORY.map((phone, i) => ({
    id: String(phone.id || `cam-${i + 1}`),
    name: String(phone.name || `CAM ${String(i + 1).padStart(2, '0')}`),
    ip: String(phone.ip || ''),
    serial: String(phone.serial || ''),
    enabled: phone.enabled !== false,
    previewUrl: ''
  })),
  iso: 100, exposureMs: 8, frameRate: 30, duration: 5, cameraFacing: 'rear', captureKind: 'yuv-jpeg', jpegQuality: 90,
  frameCount: 90, sessionPrefix: 'multi-phone-splat', alignBeforeCapture: true, phaseStaggerMs: 0, intervalMode: 'auto', syncSamples: 30,
  wakeBeforeCapture: false, cameraScopeRoot: 'C:\\Users\\EXP_Research\\OneDrive - Rice University\\Documents\\GitHub\\CameraScope', pythonExecutable: 'python', adbExecutable: 'adb',
  pcIp: '192.168.50.10', outputRoot: 'captures\\multi-phone-splat', colorLeaderId: 'cam-1', charucoAutoIntervalMs: 2000, charucoBatchPoseCount: 20,
  participantPreview: { phoneId: null },
  official4dgsRoot: 'C:\\Users\\EXP_Research\\repo\\4DGaussians',
  official3dgsRoot: path.join(ROOT, 'third_party', 'gaussian-splatting'),
  official3dgsPython: path.join(ROOT, '.venv-3dgs', 'Scripts', 'python.exe'),
  official4dgsPython: 'C:\\Users\\EXP_Research\\repo\\4DGaussians\\.venv\\Scripts\\python.exe',
  colorProcessing: cloneColorProcessing(DEFAULT_COLOR_PROCESSING), charuco: { ...DEFAULT_CHARUCO }
};
let config = loadConfig();
let job;
let gateway = null;
let gatewayLogs = [];
const configurationReviews = new Map();
let configurationReviewBusy = false;
let participantPreviewWakeBusy = false;
const CONFIG_REVIEW_ROOT = path.join(ROOT, '.camerascope', 'configuration-reviews');
const MTX_DIR = path.join(ROOT, 'tools', 'mediamtx');
const MTX_EXE = path.join(MTX_DIR, 'mediamtx.exe');
const MTX_CONFIG = path.join(ROOT, '.camerascope', 'mediamtx.generated.yml');
const VIDEO_PORT_BASE = 5004;
const META_PORT_BASE = 6004;

const execFileAsync = promisify(execFile);
const cameraScopeCli = () => path.join(config.cameraScopeRoot || DEFAULTS.cameraScopeRoot, 'scripts', 'camerascope_cli.py');
const CALIBRATION_PYTHON = path.join(ROOT, '.venv-calibration', 'Scripts', 'python.exe');
const calibrationPipeline = new CalibrationPipeline({ workspaceRoot:ROOT, pythonExecutable:CALIBRATION_PYTHON });
const poseCalibration = new PoseCalibration({ workspaceRoot: ROOT, pythonExecutable: CALIBRATION_PYTHON });
const DYNAMIC4D_SCRIPT = path.join(ROOT, 'scripts', 'run_dynamic4d.py');
const CUDA_RENDER_SCRIPT = path.join(ROOT, 'scripts', 'serve_official_4dgs_renderer.py');
let dynamic4dProcess = null;
let cudaRenderer = null;
let cudaRenderSerial = 0;
const pseudo4dCache = new Map();
let calibrationJob = { state: 'idle', mode: null, phase: 'Ready', result: null, failure: null };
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

async function terminateProcessTree(child) {
  if (!child?.pid) return;
  if (process.platform !== 'win32') {
    try { child.kill('SIGTERM'); } catch {}
    return;
  }
  await new Promise(resolve => {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true });
    killer.once('error', () => {
      try { child.kill(); } catch {}
      resolve();
    });
    killer.once('close', () => resolve());
  });
}

async function stopActiveWorkflows() {
  await atgs.stop();
  stopCharucoAutoCapture('stopped');
  const poseCompletion = poseCalibration.running ? poseCalibration.completion : null;
  poseCalibration.cancel();
  const processes = [dynamic4dProcess].filter(Boolean);
  await Promise.all([captureService.cancel(), ...processes.map(terminateProcessTree)]);
  if (poseCompletion) await poseCompletion;
  if (job.state === 'running') {
    job.workflow = job.workflow.map(stage => stage.status === 'running' ? { ...stage, status:'failed' } : stage);
    Object.assign(job, {
      state:'failed', phase:'Workflow cancelled', failure:'Workflow cancelled',
      completedAt:new Date().toISOString(), exitCode:1
    });
  }
  addLog('Workflow cancellation confirmed; child process tree stopped');
  return { ok:true, stopped:true };
}
function configurePhones() {
  const socket = dgram.createSocket('udp4');
  const results = config.phones.map((phone, i) => {
    const r = routeFor(i);
    if (!phone.ip) return { ...r, ip: '', pendingIp: true };
    const payload = Buffer.from(JSON.stringify({ cmd:'setUdp', host:config.pcIp, videoPort:r.videoPort, metadataPort:r.metadataPort, streamEnabled:true }));
    socket.send(payload, 5010, phone.ip);
    return { ...r, ip:phone.ip };
  });
  setTimeout(() => socket.close(), 500);
  return results;
}
function configureParticipantPreview() {
  const participant = participantPhone(config);
  if (!participant?.ip) return null;
  const route = routeFor(config.phones.findIndex(phone => phone.id === participant.id));
  const socket = dgram.createSocket('udp4');
  const payload = Buffer.from(JSON.stringify({ cmd:'setUdp', host:config.pcIp, videoPort:route.videoPort, metadataPort:route.metadataPort, streamEnabled:true }));
  socket.send(payload, 5010, participant.ip);
  setTimeout(() => socket.close(), 500);
  return { ...route, ip:participant.ip, phoneId:participant.id };
}
async function configurePhonesRepeated(attempts = 3) {
  let routes = [];
  for (let attempt = 0; attempt < attempts; attempt++) {
    routes = configurePhones();
    if (attempt < attempts - 1) await new Promise(resolve => setTimeout(resolve, 350));
  }
  if (isWireless(config)) await configurePhonesWireless();
  else await configurePhonesThroughUsb();
  return routes;
}

async function restorePreviewRoutes(phones, runConfig = config) {
  if (!await readGatewayPaths()) return;
  // Use the run's discovered addresses, including after a Wi-Fi subnet change.
  const targets = phones.filter(phone => config.phones.some(item => item.id === phone.id));
  const sendWirelessRoutes = targetPhones => {
    const socket = dgram.createSocket('udp4');
    for (const phone of targetPhones) {
      const index = config.phones.findIndex(item => item.id === phone.id);
      const route = routeFor(index);
      const payload = Buffer.from(JSON.stringify({ cmd:'setUdp', host:config.pcIp, videoPort:route.videoPort, metadataPort:route.metadataPort, streamEnabled:true }));
      socket.send(payload, 5010, phone.ip);
    }
    setTimeout(() => socket.close(), 500);
  };
  const readyTargets = async () => {
    const paths = await readGatewayPaths();
    const readyNames = new Set((paths || []).filter(item => item.ready).map(item => item.name));
    return targets.filter(phone => readyNames.has(routeFor(config.phones.findIndex(item => item.id === phone.id)).name));
  };
  sendWirelessRoutes(targets);
  for (let attempt = 0; attempt < 4; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 250));
    if ((await readyTargets()).length === targets.length) {
      addLog(`Preview streams restored: ${targets.length}/${targets.length} cameras ready`);
      return;
    }
  }
  const initiallyReadyIds = new Set((await readyTargets()).map(phone => phone.id));
  const missing = targets.filter(phone => !initiallyReadyIds.has(phone.id));
  sendWirelessRoutes(missing);
  await Promise.all(missing.map(async phone => {
    if (isWireless(runConfig) || !phone.serial) return;
    const index = config.phones.findIndex(item => item.id === phone.id);
    const route = routeFor(index);
    try {
      await adbUdpCommand(phone.serial, { cmd:'setUdp', host:config.pcIp, videoPort:route.videoPort, metadataPort:route.metadataPort, streamEnabled:true });
    } catch (error) {
      addLog(`Preview route USB fallback failed for ${phone.id}: ${error.message}`);
    }
  }));
  for (let attempt = 0; attempt < 8; attempt++) {
    const ready = await readyTargets();
    if (ready.length === targets.length) {
      addLog(`Preview streams restored: ${targets.length}/${targets.length} cameras ready`);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  const readyCount = (await readyTargets()).length;
  addLog(`Preview restore incomplete: ${readyCount}/${targets.length} cameras ready; dashboard will keep retrying WebRTC`);
}
async function adb(args, timeout = 10000) {
  if (isWireless(config)) throw new Error('Wireless mode: open CameraScope manually; USB controls are disabled');
  const { stdout } = await execFileAsync('adb', args, { timeout, windowsHide:true });
  return stdout;
}
async function adbUdpCommand(serial, payload, timeoutMs = 8000) {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  const waitSeconds = Math.max(2, Math.ceil(timeoutMs / 1000));
  // Do not stream the decoder directly into UDP netcat. Depending on pipe
  // scheduling, toybox nc may turn separate reads into separate datagrams and
  // CameraScope then receives only a JSON suffix such as `:false,...}`.
  // Materialize the decoded command first so printf performs one small write
  // and the listener receives one complete JSON datagram.
  const command = `payload=$(printf %s '${encoded}' | base64 -d); printf %s "$payload" | toybox nc -u -q 1 -w ${waitSeconds} 127.0.0.1 5010`;
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await adb(['-s', serial, 'shell', command], timeoutMs + 3000);
      const messages = String(response).trim().split(/\r?\n|(?<=\})(?=\{)/).filter(Boolean);
      let parsed;
      for (const message of messages.reverse()) {
        try { parsed = JSON.parse(message); break; } catch {}
      }
      if (!parsed) throw new Error('CameraScope returned an invalid USB response');
      if (parsed.ok !== true) throw new Error(parsed.error || 'CameraScope rejected the USB command');
      return parsed;
    } catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
  throw lastError;
}

async function restartPhonePreviewThroughUsb(phone, route, cameraId, timeoutMs = 8000) {
  if (!phone.serial) throw new Error('ADB serial missing');
  // CameraScope restarts Camera2 immediately when a UDP destination field
  // changes during an active stream. Changing host and two ports separately
  // can therefore overlap three camera restarts and leave Android reporting
  // CAMERA_ERROR (4). Stop once, update the complete route while idle, then
  // create one capture session with the encoder attached.
  await adbUdpCommand(phone.serial, { cmd:'set', capture:false }, timeoutMs);
  return await adbUdpCommand(phone.serial, {
    cmd:'set', cameraId,
    udpHost:config.pcIp, udpVideoPort:route.videoPort, udpMetadataPort:route.metadataPort,
    streamEnabled:true, rawEnabled:false, capture:true
  }, timeoutMs);
}

async function configurePhonesWireless(phones = selectedPhones(config)) {
  const cameraId = config.cameraFacing === 'front' ? '1' : '0';
  return Promise.all(phones.map(async phone => {
    const route = routeFor(config.phones.findIndex(item => item.id === phone.id));
    try {
      await sendUdpCommand(phone.ip, { cmd:'set', capture:false });
      await sendUdpCommand(phone.ip, { cmd:'set', cameraId, udpHost:config.pcIp,
        udpVideoPort:route.videoPort, udpMetadataPort:route.metadataPort,
        streamEnabled:true, rawEnabled:false, capture:true });
      return { id:phone.id, ok:true, transport:'wireless' };
    } catch (error) { return { id:phone.id, ok:false, error:error.message }; }
  }));
}

async function configurePhonesThroughUsb(phones = selectedPhones(config)) {
  if (isWireless(config)) return configurePhonesWireless(phones);
  const cameraId = config.cameraFacing === 'front' ? '1' : '0';
  return await Promise.all(phones.map(async phone => {
    if (!phone.serial) return { id:phone.id, ok:false, error:'ADB serial missing' };
    const index = config.phones.findIndex(item => item.id === phone.id);
    const route = routeFor(index);
    try {
      await restartPhonePreviewThroughUsb(phone, route, cameraId);
      return { id:phone.id, serial:phone.serial, ok:true };
    } catch (error) {
      return { id:phone.id, serial:phone.serial, ok:false, error:error.message };
    }
  }));
}
async function relaunchPhones() {
  if (wirelessAdbEnabled(config)) return relaunchPhonesWireless();
  if (isWireless(config)) throw new Error('Wireless mode: open CameraScope manually on each phone, then reconnect previews');
  const list = await adb(['devices']);
  const serials = list.split(/\r?\n/).filter(x => /\tdevice$/.test(x)).map(x => x.split('\t')[0]);
  const discovered = await Promise.all(serials.map(async serial => {
    const address = await adb(['-s',serial,'shell','ip','-f','inet','addr','show','wlan0']);
    return { serial, ip:(address.match(/inet\s+([0-9.]+)/) || [])[1] };
  }));
  const activePhones = selectedPhones(config);
  const devices = activePhones.map(phone => {
    const exactSerial = discovered.find(device => device.serial === phone.serial);
    const matchingIp = discovered.find(device => device.ip === phone.ip);
    const device = exactSerial || matchingIp;
    return device ? { ...device, ip: phone.ip, phoneId: phone.id } : null;
  }).filter(Boolean);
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
  await configurePhonesThroughUsb(activePhones);
  const cameraId = config.cameraFacing === 'front' ? '1' : '0';
  await Promise.all(results.filter(x=>x.ok).map(async device => {
    try { await execFileAsync(config.pythonExecutable || 'python',[cameraScopeCli(),'--host',device.ip,'--timeout','2','set','--camera',cameraId,'--stream','--capture'],{timeout:10000,windowsHide:true}); }
    catch (e) { device.ok=false; device.error='App relaunched but camera configuration timed out'; }
  }));
  return { requested:activePhones.length, connected:devices.length, ok:results.filter(x=>x.ok).length, cameraFacing:config.cameraFacing, results };
}
async function relaunchPhonesWireless() {
  if (captureService.running || job?.state === 'running') throw new Error('Wait for the active workflow to finish before restarting phones');
  const phones = selectedPhones(config);
  const runAdb = async (args, timeout = 10000) => {
    const { stdout } = await execFileAsync(config.adbExecutable || 'adb', args, { timeout, windowsHide:true });
    return stdout;
  };
  const resolved = await resolveWakePhones(config, phones, runAdb);
  for (const { phone, device } of resolved) {
    if (!device) continue;
    phone.ip = device.ip;
    const saved = config.phones.find(item => item.id === phone.id);
    if (saved) saved.ip = device.ip;
  }
  saveConfig(config);
  const results = await Promise.all(resolved.map(async ({ phone, device, error }) => {
    const result = { phoneId:phone.id, ip:phone.ip, serial:phone.serial, transport:device?.transport, ok:false };
    if (!device) return { ...result, error };
    try {
      await restartCameraScope(runAdb, device.transport);
      // The UDP listener starts after the activity. Retry configuration as it
      // becomes available, and only report success after it acknowledges.
      let configuration;
      for (let attempt = 0; attempt < 3; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 750));
        [configuration] = await configurePhonesWireless([phone]);
        if (configuration.ok) break;
      }
      if (!configuration?.ok) throw new Error(`CameraScope started but did not respond. Unlock the phone and check PC IP/network: ${configuration?.error || ''}`);
      return { ...result, ok:true };
    } catch (error) { return { ...result, error:error.message }; }
  }));
  return { requested:phones.length, connected:resolved.filter(item => item.device).length,
    ok:results.filter(item => item.ok).length, cameraFacing:config.cameraFacing, results };
}
async function wakeParticipantPreview() {
  if (isWireless(config)) throw new Error('Wireless mode: open CameraScope manually on the preview phone');
  const participant = participantPhone(config);
  if (!participant) throw new Error('Select a participant preview device first');
  if (participantPreviewWakeBusy) throw new Error('The participant preview phone is already waking');
  participantPreviewWakeBusy = true;
  try {
    const [resolved] = await resolveWakePhones(config, [participant], adb);
    if (!resolved.device) throw new Error(resolved.error);
    const device = resolved.device;
    const targetIp = device.ip;
    saveConfig({ phones:config.phones.map(phone => phone.id === participant.id ? { ...phone, ip:targetIp } : phone) });
    await restartCameraScope(adb, device.transport);
    await new Promise(resolve => setTimeout(resolve, 1200));
    const cameraId = config.cameraFacing === 'front' ? '1' : '0';
    await execFileAsync(config.pythonExecutable || 'python', [cameraScopeCli(), '--host', targetIp, '--timeout', '3', 'set', '--camera', cameraId, '--stream', '--capture'], { timeout:10000, windowsHide:true });
    // Share this device's normal live stream with the participant window.
    let route;
    for (let attempt = 0; attempt < 3; attempt++) {
      route = configureParticipantPreview();
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 500));
    }
    let streamReady = false;
    for (let attempt = 0; attempt < 8; attempt++) {
      const paths = await readGatewayPaths();
      streamReady = !!paths?.find(item => item.name === route.name)?.ready;
      if (streamReady) break;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (!streamReady) throw new Error(`Phone ${targetIp} is awake, but its preview stream did not start`);
    return { ok:true, streamReady:true, ip:targetIp, phoneId:participant.id, serial:device.serial, cameraFacing:config.cameraFacing, route:route.name };
  } finally { participantPreviewWakeBusy = false; }
}

async function applyCameraFacing(facing) {
  config.cameraFacing = facing === 'front' ? 'front' : 'rear'; saveConfig(config);
  const cameraId = config.cameraFacing === 'front' ? '1' : '0';
  const results = await Promise.all(selectedPhones(config).map(async phone => {
    try { await execFileAsync(config.pythonExecutable || 'python',[cameraScopeCli(),'--host',phone.ip,'--timeout','3','set','--camera',cameraId,'--stream','--capture'],{timeout:10000,windowsHide:true}); return {ip:phone.ip,serial:phone.serial,ok:true,transport:'wireless'}; }
    catch(e) {
      if (isWireless(config)) return {ip:phone.ip,ok:false,error:e.message,transport:'wireless'};
      try { await adbUdpCommand(phone.serial, { cmd:'set', cameraId, streamEnabled:true, capture:true }); return {ip:phone.ip,serial:phone.serial,ok:true,transport:'usb'}; }
      catch { return {ip:phone.ip,serial:phone.serial,ok:false,error:'Camera command timed out over wireless and USB'}; }
    }
  }));
  return { facing:config.cameraFacing, cameraId, ok:results.filter(x=>x.ok).length, results };
}

async function currentPhoneIp(phone) {
  if (isWireless(config) || !phone.serial) return phone.ip;
  try {
    const output = await adb(['-s', phone.serial, 'shell', 'ip', '-f', 'inet', 'addr', 'show', 'wlan0']);
    return (output.match(/inet\s+([0-9.]+)/) || [])[1] || phone.ip;
  } catch { return phone.ip; }
}

async function createConfigurationReview(signal) {
  signal?.throwIfAborted();
  if (job?.state === 'running' || captureService.running) throw new Error('Wait for the active workflow to finish');
  const phones = selectedPhones(config);
  if (!phones.length) throw new Error('Select at least one phone');
  const token = `review-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const directory = path.join(CONFIG_REVIEW_ROOT, token);
  fs.mkdirSync(directory, { recursive: true });
  const cameraId = config.cameraFacing === 'front' ? '1' : '0';
  const receiver = isWireless(config) ? await new WirelessReceiver({ host:config.pcIp, port:config.wirelessTransferPort, timeoutMs:15000 }).start() : null;
  const cancelTransfer = () => { receiver?.close().catch(() => {}); };
  signal?.addEventListener('abort', cancelTransfer, { once:true });
  const images = [];
  const capturePhone = async phone => {
    const ip = await currentPhoneIp(phone);
    const fileName = `${phone.id}.jpg`;
    const requestId = `${token}-${phone.id}`;
    try {
      signal?.throwIfAborted();
      await execFileAsync(config.pythonExecutable || 'python', [cameraScopeCli(), '--host', ip, '--timeout', '5', 'set',
        '--camera', cameraId, '--capture', '--stream', '--iso', String(Number(config.iso) || 100),
        '--exposure-ms', String(Number(config.exposureMs) || 8), '--frame-ms', String(1000 / (Number(config.frameRate) || 30))
      ], { timeout:15000, windowsHide:true, signal });
      const capture = await execFileAsync(config.pythonExecutable || 'python', [cameraScopeCli(), '--host', ip,
        '--timeout', '12', '--completion-timeout', '20', 'jpg', '--skip-setup', '--prefix', token,
        '--request-id', requestId, '--file-name', fileName
      ], { timeout:30000, windowsHide:true, signal });
      const reportedFile = (String(capture.stdout).split(/\r?\n/).find(line => /^JPG:/i.test(line.trim())) || '').match(/\bfile=([^\s]+)/i)?.[1];
      if (!reportedFile) throw new Error('CameraScope did not return the JPEG path');
      const remoteRoot = '/storage/emulated/0/Android/data/com.explab.camera/files/CameraScope/';
      const remoteFile = String(reportedFile).startsWith('/') ? String(reportedFile) : `${remoteRoot}${path.posix.basename(reportedFile)}`;
      const localFile = path.join(directory, fileName);
      if (receiver) await receiver.transfer({ ...phone, ip }, remoteFile, localFile);
      else await adb(['-s', phone.serial, 'pull', remoteFile, localFile], 60000);
      return { id:phone.id, name:phone.name, ip, serial:phone.serial, ok:true, fileName, remoteFile, url:`/api/configuration-review/image?token=${encodeURIComponent(token)}&camera=${encodeURIComponent(phone.id)}` };
    } catch (error) {
      signal?.throwIfAborted();
      const detail = String(error.stderr || error.stdout || error.message || error).split(/\r?\n/).filter(Boolean).at(-1);
      return { id:phone.id, name:phone.name, ip, serial:phone.serial, ok:false, error:detail || 'Capture failed' };
    }
  };
  try {
    for (let offset = 0; offset < phones.length; offset += 2) {
      signal?.throwIfAborted();
      const batch = await Promise.allSettled(phones.slice(offset, offset + 2).map(capturePhone));
      const failed = batch.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
      images.push(...batch.map(result => result.value));
    }
    signal?.throwIfAborted();
  } catch (error) {
    // The directory belongs only to this disposable review, never a capture session.
    if (receiver) await receiver.close();
    if (isWithin(CONFIG_REVIEW_ROOT, directory)) fs.rmSync(directory, { recursive:true, force:true });
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancelTransfer);
    if (receiver) await receiver.close();
  }
  const review = { token, directory, images, createdAt:Date.now(), wireless:!!receiver };
  configurationReviews.set(token, review);
  return { token, images:images.map(({ remoteFile, ...image }) => image) };
}

function serveConfigurationReviewImage(url, res) {
  const review = configurationReviews.get(String(url.searchParams.get('token') || ''));
  const cameraId = String(url.searchParams.get('camera') || '');
  const image = review?.images.find(item => item.id === cameraId && item.ok);
  const target = image ? path.resolve(review.directory, image.fileName) : null;
  if (!target || !isWithin(CONFIG_REVIEW_ROOT, target) || !fs.existsSync(target)) return json(res,404,{error:'Temporary review image not found'});
  res.writeHead(200, {'Content-Type':'image/jpeg','Cache-Control':'no-store'});
  fs.createReadStream(target).pipe(res);
}

async function deleteConfigurationReview(token) {
  const review = configurationReviews.get(String(token || ''));
  if (!review) return { ok:true };
  configurationReviews.delete(review.token);
  await Promise.all(review.images.filter(image => !review.wireless && !isWireless(config) && image.remoteFile && image.serial).map(async image => {
    const allowedRoot = '/storage/emulated/0/Android/data/com.explab.camera/files/CameraScope/';
    if (!String(image.remoteFile).startsWith(allowedRoot)) return;
    try { await adb(['-s', image.serial, 'shell', 'rm', '-f', image.remoteFile]); } catch {}
  }));
  const resolved = path.resolve(review.directory);
  if (isWithin(CONFIG_REVIEW_ROOT, resolved) && fs.existsSync(resolved)) fs.rmSync(resolved, { recursive:true, force:true });
  return { ok:true };
}
async function gatewayState() {
  const paths = await readGatewayPaths();
  return {
    running: paths !== null,
    phones: config.phones.map(({ id, serial, ip }) => ({ id, serial, ip })),
    ipDiscovery: phoneIpDiscovery.state,
    routes: config.phones.map((p,i) => {
      const route = routeFor(i), state = paths?.find(x => x.name === route.name);
      return { ...route, ip:p.ip, ready:!!state?.ready, inboundBytes:state?.inboundBytes || state?.bytesReceived || 0 };
    }),
    participantPreview: participantPreviewState(paths),
    logs: gatewayLogs.slice(-20)
  };
}

function participantCaptureState() {
  const capture = job?.workflow?.find(stage => stage.id === 'capture');
  const captureWorkflow = ['capture', 'capture-transfer', 'full', 'calibration'].includes(job?.mode);
  if (capture?.status === 'running') return { state:'capturing', label:'CAPTURING', detail:'Hold still inside the rig' };
  if (captureWorkflow && capture?.status === 'complete') return { state:'complete', label:'CAPTURE COMPLETE', detail:'You may now exit the rig' };
  if (captureWorkflow && job?.state === 'running') return { state:'preparing', label:'PREPARING CAPTURE', detail:'Face forward and wait for the signal' };
  if (captureWorkflow && job?.state === 'failed') return { state:'failed', label:'CAPTURE INTERRUPTED', detail:'Please wait for the operator' };
  return { state:'ready', label:'READY', detail:'Enter the rig and face forward' };
}

function participantPreviewState(paths) {
  const phone = participantPhone(config);
  const route = phone ? routeFor(config.phones.findIndex(item => item.id === phone.id)) : null;
  const pathState = route && paths?.find(item => item.name === route.name);
  return { ...route, phoneId:phone?.id || null, ip:phone?.ip || '', enabled:!!phone,
    webrtcUrl:route?.webrtcUrl || null, canWake:!!phone && !isWireless(config),
    ready:!!phone?.ip && !!pathState?.ready, capture:participantCaptureState() };
}

function loadConfig() {
  try {
    const saved = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
    const savedById = new Map((Array.isArray(saved.phones) ? saved.phones : []).map(phone => [phone.id, phone]));
    const phones = DEFAULTS.phones.map(phone => ({
      ...(savedById.get(phone.id) || {}), ...phone,
      ...(savedById.get(phone.id)?.ip ? { ip:savedById.get(phone.id).ip } : {}),
      enabled: (savedById.get(phone.id) || phone).enabled !== false
    }));
    for (const phone of Array.isArray(saved.phones) ? saved.phones : []) {
      if (!phones.some(item => item.id === phone.id)) phones.push({ ...phone, enabled: phone.enabled !== false });
    }
    let colorProcessing;
    try { colorProcessing = mergeColorProcessing(DEFAULT_COLOR_PROCESSING, saved.colorProcessing || {}); }
    catch { colorProcessing = cloneColorProcessing(DEFAULT_COLOR_PROCESSING); }
    let charuco;
    try { charuco = validateCharucoConfig({ ...(saved.charuco || DEFAULT_CHARUCO), framesPerPose: 1 }); }
    catch { charuco = { ...DEFAULT_CHARUCO }; }
    const participantPreview = normalizeParticipantPreview(saved.participantPreview, phones);
    return { ...DEFAULTS, ...saved, colorProcessing, charuco, phones, participantPreview };
  } catch { return { ...DEFAULTS, phones: DEFAULTS.phones.map(phone => ({ ...phone })) }; }
}
function saveConfig(next) {
  const previousFolder = config.outputRoot || DEFAULTS.outputRoot;
  const nextFolder = next.outputRoot ?? previousFolder;
  const folderChanged = path.relative(path.resolve(ROOT, previousFolder), path.resolve(ROOT, nextFolder || DEFAULTS.outputRoot)) !== '';
  if (folderChanged && (captureService.running || job?.state === 'running' || calibrationJob.state === 'running' || poseCalibration.running || dynamic4dProcess || charucoAutoCapture.active))
    throw new Error('Wait for the active workflow to finish before switching output folders.');
  const rigOutputRoot = isUnityOutput(nextFolder) ? (isUnityOutput(previousFolder) ? config.rigOutputRoot : previousFolder) : nextFolder;
  const { outputFolders, ...settings } = next;
  const connection = { ...config, ...next };
  validateConnection(connection);
  if ((captureService.running || job?.state === 'running') && ['connectionMode', 'pcIp', 'wirelessTransferPort', 'wirelessAdbEnabled'].some(key => connection[key] !== config[key])) {
    throw new Error('Wait for the active workflow to finish before changing the connection');
  }
  const phaseStaggerMs = validatePhaseStaggerMs(next.phaseStaggerMs ?? config.phaseStaggerMs);
  const colorProcessing = mergeColorProcessing(config.colorProcessing || DEFAULT_COLOR_PROCESSING, next.colorProcessing || {});
  const charuco = validateCharucoConfig({ ...(config.charuco || DEFAULT_CHARUCO), ...(next.charuco || {}), framesPerPose: 1 });
  const inventoryById = new Map(DEFAULTS.phones.map(phone => [phone.id, phone]));
  const phones = (Array.isArray(next.phones) ? next.phones : config.phones).map(phone => {
    const inventoryPhone = inventoryById.get(phone.id);
    return inventoryPhone ? { ...phone, ...inventoryPhone,
      ip:phone.ip || inventoryPhone.ip, enabled: phone.enabled !== false } : phone;
  });
  const participantPreview = normalizeParticipantPreview(next.participantPreview ?? config.participantPreview, phones, true);
  if (participantPreview.phoneId !== (config.participantPreview?.phoneId || null)) {
    const activeSession = loadLatestCharucoSession(ROOT, config.outputRoot);
    if (captureService.running || job?.state === 'running' || calibrationJob.state === 'running' || poseCalibration.running ||
        dynamic4dProcess || charucoAutoCapture.active || configurationReviewBusy || participantPreviewWakeBusy ||
        ['arming', 'collecting', 'arm_failed'].includes(activeSession?.status)) {
      throw new Error('Finish the active workflow or ChArUco session before changing the participant preview device');
    }
  }
  config = { ...config, ...settings, rigOutputRoot, phones, colorProcessing, charuco, phaseStaggerMs, participantPreview };
  if (!canWakePhones(config)) config.wakeBeforeCapture = false;
  fs.mkdirSync(path.dirname(CONFIG), { recursive: true });
  fs.writeFileSync(CONFIG, JSON.stringify(config, null, 2));
}
function rigOutputFolder() {
  return isUnityOutput(config.outputRoot) ? config.rigOutputRoot || DEFAULTS.outputRoot : config.outputRoot || DEFAULTS.outputRoot;
}
function dashboardConfig() {
  return { ...config, outputFolders: { unity: UNITY_CAPTURES, rig: rigOutputFolder(), active: isUnityOutput(config.outputRoot) ? 'unity' : 'rig' },
    phones: config.phones.map((p,i) => ({ ...p, ...routeFor(i) })) };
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
    captureDurationSec: frameCount / Number(config?.frameRate || 30) + (mode === 'calibration' ? 0 : Math.max(0, phoneCount - 1) * Number(config?.phaseStaggerMs || 0) / 1000),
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
  discoverIps: true,
  log: addLog,
  update: patch => {
    Object.assign(job, patch);
    if (patch.authoritativeIntervalNs && job.captureMetrics?.frameCount) {
      job.captureDurationSec = Number(patch.authoritativeIntervalNs) * job.captureMetrics.frameCount / 1e9;
    }
  },
  stage: setJobStage,
  restorePreviewRoutes,
  applyColorCommands: applyColorProcessingRobust
});

function splatCalibrationSummary(sessionId) {
  const session = calibrationSessionById(sessionId);
  const summaryPath = existingCalibrationSummaryPath(session.directory);
  if (!session.summary || !fs.existsSync(summaryPath)) throw new Error('Finish all calibration stages before computing splats');
  const summary = readJsonFile(summaryPath);
  if (summary.status !== 'ready' || summary.coordinateFrame !== 'camera:cam-1') {
    throw new Error('The selected calibration profile is not solved in the cam-1 reference frame');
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
    && !/^(charuco|apriltag)-.+-pose-\d+/i.test(entry.name)
  ).flatMap(entry => {
    const sessionDir = path.resolve(framesRoot, entry.name);
    const manifestPath = path.join(sessionDir, 'frame-manifest.json');
    if (!isWithin(framesRoot, sessionDir) || !fs.existsSync(manifestPath)) return [];
    try {
      const manifest = readJsonFile(manifestPath);
      const linked = manifest.unity?.layout === 'camera-folders';
      if (linked && (!isUnityOutput(outputRoot) || !unityCaptureIndex.includes(manifest.unity.source, entry.name))) return [];
      const manifestFrames = Array.isArray(manifest.frames) ? manifest.frames : manifest.frames ? [manifest.frames] : [];
      const frameCount = (Array.isArray(manifest.frames) ? manifest.frames : manifest.frames ? [manifest.frames] : []).reduce((count, frame) => {
        const frameDir = path.resolve(sessionDir, frame.folder || '');
        return count + (frame.folder && isWithin(sessionDir, frameDir) && (linked || fs.existsSync(frameDir)) ? 1 : 0);
      }, 0);
      if (!frameCount) return [];
      const cameraIds = [...new Set(manifestFrames.flatMap(frame => Array.isArray(frame.files) ? frame.files : [])
        .filter(file => file.file && !file.dropped && !file.transferFailed)
        .map(file => String(file.cameraId || file.device || '').toLowerCase())
        .filter(Boolean))].sort();
      const stat = fs.statSync(manifestPath);
      return [{
        session: entry.name,
        createdAt: manifest.createdAt || stat.mtime.toISOString(),
        unity: manifest.source === 'unity' ? manifest.unity : null,
        modifiedAt: linked ? new Date(manifest.unity.modified).toISOString() : stat.mtime.toISOString(),
        frameCount,
        cameraIds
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
      if (!frame.folder || !isWithin(selectedSessionDir, frameDir) || (selectedManifest.unity?.layout !== 'camera-folders' && !fs.existsSync(frameDir))) return [];
      return [{
        index: frame.sequenceIndex ?? frame.frameIndex ?? frame.index ?? index,
        folder: frame.folder,
        groupedLeaderNs: frame.groupedLeaderNs ?? null,
        cameraCount: Array.isArray(frame.files) ? frame.files.filter(file => file.file && !file.dropped && !file.transferFailed).length : 0,
        cameraIds: [...new Set((Array.isArray(frame.files) ? frame.files : [])
          .filter(file => file.file && !file.dropped && !file.transferFailed)
          .map(file => String(file.cameraId || file.device || '').toLowerCase()).filter(Boolean))].sort()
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
  let da3Calibration = null;
  if (mode === 'full') {
    const calibration = splatCalibrationSummary(value.calibrationSessionId);
    overrides.calibrationSummary = calibration.summaryPath;
  }
  if (mode === 'compute') {
    const input = resolveSplatInput(value.frameSession, value.frameFolder);
    overrides.frameSession = input.sessionPath;
    overrides.frameFolder = input.frameFolder;
    const availableCameraIds = new Set(input.session.cameraIds || []);
    overrides.cameraIds = [...new Set((Array.isArray(value.cameraIds) ? value.cameraIds : []).map(id => String(id).toLowerCase()))];
    if (overrides.cameraIds.length < 2) throw new Error('Select at least two cameras for DA3');
    if (overrides.cameraIds.some(id => !availableCameraIds.has(id))) throw new Error('A selected DA3 camera is not available in this capture');
    // Explicitly clear any saved setting when DA3 estimates the poses.
    overrides.calibrationSummary = null;
    if (value.useCalibratedCameras) {
      da3Calibration = generationCalibrationProfile(value.calibrationProfileId, undefined, 2);
      overrides.calibrationSummary = writeDa3Calibration(da3Calibration, overrides.cameraIds,
        path.resolve(ROOT, config.outputRoot || DEFAULTS.outputRoot, 'splats', input.session.session, 'calibrations'));
    }
  }
  if (mode === 'capture-transfer' && value.singleFrame) overrides.frameCount = 1;
  job = createJob(mode);
  if (mode === 'capture-transfer' && value.singleFrame) {
    job.captureDurationSec = 1 / Number(config?.frameRate || 30) + Math.max(0, selectedPhones(config).length - 1) * Number(config.phaseStaggerMs || 0) / 1000;
    job.sequenceExpected = selectedPhones(config).length;
  }
  job.calibration = overrides.calibrationSummary
    ? { mode: 'calibrated', profileId: da3Calibration?.id, sessionId: da3Calibration?.sessionId || value.calibrationSessionId, summaryPath: overrides.calibrationSummary }
    : { mode: 'estimated' };
  captureService.run(mode, overrides).then(() => {
    if (job.state !== 'running') return;
    setJobStage('complete', job.phase === 'Initializing workflow' ? 'Complete' : job.phase, 100);
    Object.assign(job, { state: 'complete', phase: job.phase.includes('complete') || job.phase.includes('Complete') ? job.phase : 'Complete', progress: 100, completedAt: new Date().toISOString(), exitCode: 0 });
  }).catch(error => {
    job.workflow = job.workflow.map(item => item.status === 'running' ? { ...item, status: 'failed' } : item);
    addLog(error.message);
    Object.assign(job, { state: 'failed', phase: error.message === 'Workflow cancelled' ? 'Workflow cancelled' : 'Workflow failed', failure: error.message, completedAt: new Date().toISOString(), exitCode: 1 });
  });
  if (['capture', 'capture-transfer', 'full'].includes(mode) && participantPhone(config)?.ip) {
    configureParticipantPreview();
  }
}

function dynamic4dRoot() {
  return path.resolve(ROOT, config.outputRoot || DEFAULTS.outputRoot, 'dynamic4d');
}

function dynamic4dRuns() {
  const root = dynamic4dRoot();
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).flatMap(entry => {
    const directory = path.resolve(root, entry.name);
    const manifestPath = path.join(directory, 'run.json');
    if (!isWithin(root, directory) || !fs.existsSync(manifestPath)) return [];
    try {
      const manifest = readJsonFile(manifestPath);
      const datasetPath = path.join(directory, 'preprocessed', 'full-scene-dataset.json');
      const auditPath = path.join(directory, 'session-audit.json');
      const staticReportPath = path.join(directory, 'official-4dgs', 'official-dataset-report.json');
      const dynamicReportPath = path.join(directory, 'official-4dgs', 'training', 'dynamic-report.json');
      const report3dgsPath = path.join(directory, 'official-3dgs', 'training', '3dgs-report.json');
      const staticReport = fs.existsSync(staticReportPath) ? readJsonFile(staticReportPath) : null;
      const report3dgs = fs.existsSync(report3dgsPath) ? readJsonFile(report3dgsPath) : null;
      const initialPointsPath = path.join(directory, 'official-4dgs', 'dataset', 'initial-points.ply');
      const hasStatic = Boolean(staticReport?.initialPointCloudAccepted && fs.existsSync(initialPointsPath));
      const hasDynamicArtifact = fs.existsSync(dynamicReportPath);
      const dynamicStale = hasStatic && hasDynamicArtifact
        && fs.statSync(staticReportPath).mtimeMs > fs.statSync(dynamicReportPath).mtimeMs;
      return [{
        ...manifest,
        runId: manifest.runId || entry.name,
        directory,
        hasDataset: fs.existsSync(datasetPath),
        hasAudit: fs.existsSync(auditPath),
        hasStatic,
        hasDynamic: hasDynamicArtifact,
        has3dgs: report3dgs?.status === 'complete' && manifest.status !== 'failed',
        report3dgsPath: fs.existsSync(report3dgsPath) ? report3dgsPath : null,
        dynamicStale,
        datasetPath: fs.existsSync(datasetPath) ? datasetPath : null,
        auditPath: fs.existsSync(auditPath) ? auditPath : null,
        staticReportPath: fs.existsSync(staticReportPath) ? staticReportPath : null,
        dynamicReportPath: fs.existsSync(dynamicReportPath) ? dynamicReportPath : null
      }];
    } catch { return []; }
  }).sort((left, right) => String(right.updatedAt || right.createdAt || '').localeCompare(String(left.updatedAt || left.createdAt || '')));
}

function dynamic4dRun(runId) {
  const run = dynamic4dRuns().find(item => item.runId === runId);
  if (!run) throw new Error('Official 4DGaussians run not found');
  return run;
}

function dynamic4dRunData(runId) {
  const run = dynamic4dRun(runId);
  const sessionAudit = run.auditPath ? readJsonFile(run.auditPath) : null;
  const geometryPath = path.join(run.directory, 'geometry', 'geometry-audit.json');
  const audit = sessionAudit ? { ...sessionAudit, geometry: fs.existsSync(geometryPath) ? readJsonFile(geometryPath) : null } : null;
  const dataset = run.datasetPath ? readJsonFile(run.datasetPath) : null;
  const staticReport = run.staticReportPath ? readJsonFile(run.staticReportPath) : null;
  const dynamicReport = run.dynamicReportPath ? readJsonFile(run.dynamicReportPath) : null;
  return { run, audit, dataset, staticReport, dynamicReport };
}

function stopCudaRenderer() {
  if (!cudaRenderer) return;
  cudaRenderer.process.kill();
  for (const pending of cudaRenderer.pending.values()) pending.reject(new Error('CUDA renderer stopped'));
  cudaRenderer = null;
}

function cudaRendererVariant(runId, iterations) {
  const run = dynamic4dRun(runId);
  const variants = dynamicTemporalVariants(run);
  const variant = variants.find(item => !iterations || item.iterations === Number(iterations));
  const report = variant?.report || (run.dynamicReportPath ? readJsonFile(run.dynamicReportPath) : null);
  if (!report) throw new Error('Train the official HexPlane model before starting CUDA rendering');
  const model = path.resolve(report.modelDirectory);
  const dataset = path.resolve(report.datasetRoot);
  const configPath = path.join(run.directory, 'official-4dgs', 'training', 'exp-config.py');
  if (![model, dataset, configPath].every(target => isWithin(run.directory, target) && fs.existsSync(target))) {
    throw new Error('Official CUDA renderer inputs are incomplete');
  }
  return { run, report, model, dataset, configPath, iterations:Number(report.iterations) };
}

function startCudaRenderer(runId, iterations) {
  const variant = cudaRendererVariant(runId, iterations);
  const key = `${runId}:${variant.iterations}`;
  if (cudaRenderer?.key === key) return cudaRenderer.ready;
  stopCudaRenderer();
  const repository = path.resolve(String(config.official4dgsRoot || DEFAULTS.official4dgsRoot));
  const python = path.resolve(String(config.official4dgsPython || DEFAULTS.official4dgsPython));
  const child = spawn(python, [CUDA_RENDER_SCRIPT,
    '--repository', repository, '--dataset', variant.dataset, '--model', variant.model,
    '--config', variant.configPath, '--iteration', String(variant.iterations)
  ], { cwd: repository, windowsHide:true });
  let readyResolve;
  let readyReject;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const state = { key, process:child, pending:new Map(), ready, info:null, buffer:'' };
  cudaRenderer = state;
  const fail = error => {
    readyReject(error);
    for (const pending of state.pending.values()) pending.reject(error);
    state.pending.clear();
    if (cudaRenderer === state) cudaRenderer = null;
  };
  child.stdout.on('data', chunk => {
    state.buffer += String(chunk);
    const lines = state.buffer.split(/\r?\n/);
    state.buffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim().startsWith('{')) continue;
      try {
        const message = JSON.parse(line);
        if (message.type === 'ready') { state.info = message; readyResolve(message); continue; }
        const pending = state.pending.get(message.id);
        if (!pending) continue;
        state.pending.delete(message.id);
        if (message.type === 'error') pending.reject(new Error(message.error));
        else pending.resolve(message);
      } catch {}
    }
  });
  child.stderr.on('data', chunk => addLog(`CUDA renderer: ${String(chunk).trim()}`));
  child.on('error', fail);
  child.on('close', code => fail(new Error(`Official CUDA renderer exited with code ${code}`)));
  return ready;
}

async function cudaRendererInfo(runId, iterations) {
  return await startCudaRenderer(runId, iterations);
}

async function renderCudaFrame(value) {
  const runId = String(value.run || '');
  await startCudaRenderer(runId, value.iterations);
  const state = cudaRenderer;
  if (!state) throw new Error('CUDA renderer is unavailable');
  const id = ++cudaRenderSerial;
  const response = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { state.pending.delete(id); reject(new Error('CUDA render timed out')); }, 30000);
    state.pending.set(id, {
      resolve: message => { clearTimeout(timeout); resolve(message); },
      reject: error => { clearTimeout(timeout); reject(error); }
    });
  });
  state.process.stdin.write(`${JSON.stringify({ ...value, id })}\n`);
  return await response;
}

function dynamic4dState() {
  const inputs = splatInputSessions();
  return {
    generationApiVersion: 3,
    running: Boolean(dynamic4dProcess),
    job: job?.mode === 'dynamic4d' ? job : null,
    sessions: inputs.sessions,
    calibrationProfiles: generationCalibrationProfiles().map(({ geometry, ...profile }) => profile),
    runs: dynamic4dRuns()
  };
}

function generationCalibrationProfiles(root, minimumCameras = 3) {
  const saved = listSplatCalibrationProfiles(root || calibrationSessionRoot(), session => calibrationPipeline.getProgress(session), minimumCameras);
  if (!root && isUnityOutput(config.outputRoot)) return [...listUnityCalibrationProfiles(UNITY_CAPTURES), ...saved];
  return saved;
}

function generationCalibrationProfile(profileId, root, minimumCameras = 3) {
  const profile = generationCalibrationProfiles(root, minimumCameras).find(item => item.id === profileId);
  if (!profile) throw new Error('Select an available saved calibration profile');
  return profile;
}

function dynamic4dNumber(value, fallback, minimum, maximum) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(maximum, Math.max(minimum, number)) : fallback;
}

function runDynamic4d(value = {}) {
  if (value.command === 'train') return runSplatGeneration(value);
  if (job.state === 'running' || captureService.running || dynamic4dProcess) throw new Error('A workflow is already running');
  if (!fs.existsSync(DYNAMIC4D_SCRIPT)) throw new Error('Official 4DGaussians pipeline files are missing');
  const command = ['prepare', 'static', 'dynamic', 'export'].includes(value.command) ? value.command : 'audit';
  const gaussianPython = String(config.official4dgsPython || DEFAULTS.official4dgsPython);
  const utilityPython = fs.existsSync(CALIBRATION_PYTHON)
    ? CALIBRATION_PYTHON
    : String(config.pythonExecutable || DEFAULTS.pythonExecutable);
  const python = ['dynamic', 'export'].includes(command) ? gaussianPython : utilityPython;
  const dynamic = resolveSplatInput(value.dynamicSession);
  const calibration = splatCalibrationSummary(value.calibrationSessionId);
  const root = dynamic4dRoot();
  fs.mkdirSync(root, { recursive: true });
  const slug = dynamic.session.session.replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 54);
  let runId = ['static', 'dynamic', 'export'].includes(command) ? String(value.runId || '').trim() : '';
  if (!runId && ['static', 'dynamic', 'export'].includes(command)) {
    const prepared = dynamic4dRuns().find(candidate =>
      candidate.hasDataset && candidate.dynamicSession === dynamic.session.session
    );
    runId = prepared?.runId || '';
  }
  let directory = runId ? path.resolve(root, runId) : null;
  if (['static', 'dynamic', 'export'].includes(command) && (!runId || !directory || !isWithin(root, directory) || !fs.existsSync(path.join(directory, 'run.json')))) {
    throw new Error('Prepare a calibrated full-scene run before importing or training');
  }
  if (command === 'dynamic') {
    const reportPath = path.join(directory, 'official-4dgs', 'official-dataset-report.json');
    if (!fs.existsSync(reportPath)) throw new Error('Build and validate the COLMAP dataset before training');
    const quality = readJsonFile(reportPath)?.triangulation?.quality;
    if (!quality) throw new Error('Rebuild COLMAP to generate the pre-training quality report');
    if (!quality.trainingRecommended) {
      throw new Error(`COLMAP quality is ${String(quality.status).toUpperCase()}. A filtered initial cloud must pass every geometry check before training.`);
    }
  }
  if (!runId || !isWithin(root, directory) || !fs.existsSync(path.join(directory, 'run.json'))) {
    runId = `full-scene-4dgs-${slug}-${new Date().toISOString().replace(/[-:.]/g, '')}`;
    directory = path.join(root, runId);
  }
  fs.mkdirSync(directory, { recursive: true });
  const canonicalFrameIndex = Math.round(dynamic4dNumber(value.canonicalFrameIndex, 0, 0, 100000));
  const validationCameraId = String(value.validationCameraId || selectedPhones(config).at(-1)?.id || config.phones.at(-1)?.id || 'cam-1');
  const pipelineConfig = {
    calibrationSummary: calibration.summaryPath,
    dynamicSession: dynamic.sessionPath,
    outputDirectory: directory,
    excludedCameraIds: [...new Set((Array.isArray(value.excludedCameraIds) ? value.excludedCameraIds : [])
      .map(cameraId => String(cameraId).toLowerCase())
      .filter(cameraId => /^cam-\d+$/.test(cameraId)))].sort(),
    maximumFrameSpreadMs: dynamic4dNumber(value.maximumFrameSpreadMs, 2, 0.05, 40),
    validationCameraIds: [validationCameraId],
    staticBaseline: {
      frameIndex: canonicalFrameIndex,
      minimumTriangulatedPoints: Math.round(dynamic4dNumber(value.minimumTriangulatedPoints, 500, 100, 100000)),
      colmapPoseMode: value.colmapPoseMode === 'fixed' ? 'fixed' : 'refine',
      maximumPoseRefinementM: 0.10,
      maximumPoseRefinementDeg: 5.0,
      validationCameraId,
      holdOutValidationCamera: Boolean(value.holdOutValidationCamera),
      downscale: Math.round(dynamic4dNumber(value.dynamicDownscale, 4, 1, 8)),
      seed: 42
    },
    dynamicBaseline: {
      repositoryPath: path.resolve(String(config.official4dgsRoot || DEFAULTS.official4dgsRoot)),
      pythonExecutable: path.resolve(gaussianPython),
      iterations: Math.round(dynamic4dNumber(value.dynamicIterations, 15000, 100, 100000)),
      checkpointInterval: 1000,
      resumeFromCheckpoint: true
    }
  };
  const configPath = path.join(directory, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(pipelineConfig, null, 2), 'utf8');
  const now = new Date().toISOString();
  const previous = fs.existsSync(path.join(directory, 'run.json')) ? readJsonFile(path.join(directory, 'run.json')) : {};
  const runManifest = {
    ...previous, runId, status: 'running', command, pipeline: 'full-scene-4dgs',
    dynamicSession: dynamic.session.session,
    calibrationSessionId: value.calibrationSessionId,
    createdAt: previous.createdAt || now, updatedAt: now,
    failure: null
  };
  fs.writeFileSync(path.join(directory, 'run.json'), JSON.stringify(runManifest, null, 2), 'utf8');
  job = createJob('dynamic4d');
  Object.assign(job, {
    runId, session: dynamic.session.session,
    phase: command === 'prepare' ? 'Preparing calibrated full-scene images' : 'Auditing calibrated dataset',
    progress: 5,
    workflow: [
      { id: 'geometry', label: 'Geometry audit', status: 'running' },
      { id: 'synchronization', label: 'Session timing', status: 'pending' },
      { id: 'dataset', label: 'Calibrated full-scene dataset', status: command === 'prepare' ? 'pending' : 'skipped' },
      { id: 'static', label: 'COLMAP + temporal dataset export', status: command === 'static' ? 'pending' : 'skipped' },
      { id: 'dynamic', label: command === 'export' ? 'Temporal Gaussian PLY export' : 'Official HUST HexPlane training', status: ['dynamic', 'export'].includes(command) ? 'pending' : 'skipped' }
    ]
  });
  if (command === 'static') job.phase = `Triangulating fixed-pose COLMAP dataset from frame ${canonicalFrameIndex}`;
  if (command === 'dynamic') job.phase = 'Training official HUST 4DGaussians / HexPlane';
  if (command === 'export') job.phase = 'Exporting temporal Gaussian PLY sequence';
  addLog(`Official 4DGaussians ${command}: ${runId}`);
  const child = spawn(python, [DYNAMIC4D_SCRIPT, command, '--config', configPath], { cwd: ROOT, windowsHide: true });
  dynamic4dProcess = child;
  let dynamicOutput = '';
  let dynamicErrorOutput = '';
  child.stdout.on('data', chunk => {
    dynamicOutput += String(chunk);
    const lines = dynamicOutput.split(/\r?\n/);
    dynamicOutput = lines.pop() || '';
    for (const line of lines) {
      addLog(line);
      if (command !== 'dynamic') continue;
      const tqdm = line.match(/Training progress:\s+\d+%.*?\|\s*(\d+)\/(\d+)/);
      if (tqdm) {
        const step = Number(tqdm[1]);
        const stageIterations = Number(tqdm[2]);
        const fineIterations = pipelineConfig.dynamicBaseline.iterations;
        const coarseIterations = Math.max(1, Math.floor(fineIterations / 5));
        const coarse = stageIterations === coarseIterations;
        const completed = coarse ? step : coarseIterations + step;
        const total = coarseIterations + fineIterations;
        job.progress = Math.min(95, 10 + completed / total * 85);
        job.phase = `${coarse ? 'Coarse' : 'Fine'} HexPlane training / ${step} of ${stageIterations}`;
        job.workflow = job.workflow.map(stage => stage.id === 'dynamic' ? { ...stage, status: 'running' } : stage);
        continue;
      }
      try {
        const progress = JSON.parse(line).progress;
        if (!progress) continue;
        job.progress = Math.min(95, 10 + progress.step / progress.iterations * 85);
        job.phase = `Training official HUST 4DGaussians / ${progress.step} of ${progress.iterations}`;
        job.workflow = job.workflow.map(stage => stage.id === 'dynamic' ? { ...stage, status: 'running' } : stage);
      } catch {}
    }
  });
  child.stderr.on('data', chunk => {
    dynamicErrorOutput = `${dynamicErrorOutput}${String(chunk)}`.slice(-20000);
    String(chunk).split(/\r?\n/).forEach(addLog);
  });
  child.on('close', code => {
    if (dynamicOutput.trim()) addLog(dynamicOutput.trim());
    dynamic4dProcess = null;
    const succeeded = code === 0;
    const errorLines = dynamicErrorOutput.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const diagnostic = [...errorLines].reverse().find(line => /^(ValueError|RuntimeError|FileNotFoundError|ImportError|OSError|AssertionError):/.test(line))
      || errorLines.at(-1) || `Official 4DGaussians exited with code ${code}`;
    const failure = succeeded ? null : diagnostic;
    const completedAt = new Date().toISOString();
    const current = readJsonFile(path.join(directory, 'run.json'));
    fs.writeFileSync(path.join(directory, 'run.json'), JSON.stringify({
      ...current, status: succeeded ? 'complete' : 'failed', updatedAt: completedAt,
      completedAt, exitCode: code, failure
    }, null, 2), 'utf8');
    job.workflow = job.workflow.map(stage => ({
      ...stage,
      status: stage.status === 'skipped' ? 'skipped' : succeeded ? 'complete' : stage.status === 'running' || stage.status === 'pending' ? 'failed' : stage.status
    }));
    Object.assign(job, {
      state: succeeded ? 'complete' : 'failed',
      phase: succeeded ? (command === 'prepare' ? 'Calibrated full-scene dataset ready' : command === 'static' ? 'COLMAP temporal dataset ready' : command === 'dynamic' ? 'Official HUST 4DGaussians model ready' : command === 'export' ? 'Temporal Gaussian PLY sequence ready' : 'Dataset audit complete') : 'Official 4DGaussians failed',
      progress: succeeded ? 100 : job.progress,
      completedAt, exitCode: code,
      failure
    });
  });
  return job;
}

function runSplatGeneration(value) {
  if (job.state === 'running' || captureService.running || dynamic4dProcess || calibrationJob.state === 'running') {
    throw new Error('A workflow is already running');
  }
  const input = resolveSplatInput(value.dynamicSession);
  const selection = generationSelection(value, input.session);
  const calibration = selection.poseSource === 'calibration' ? generationCalibrationProfile(selection.calibrationSessionId) : null;
  if (calibration) {
    const missing = selection.cameraIds.filter(id => !calibration.cameraIds.includes(id));
    if (missing.length) throw new Error('Calibration is missing selected cameras: ' + missing.join(', '));
  }
  const prefix = selection.trainingModel === '3dgs' ? 'official3dgs' : 'official4dgs';
  const repository = path.resolve(config[`${prefix}Root`] || DEFAULTS[`${prefix}Root`]);
  const python = config[`${prefix}Python`] || DEFAULTS[`${prefix}Python`];
  if (!fs.existsSync(path.join(repository, 'train.py'))) {
    throw new Error(`Official ${selection.trainingModel.toUpperCase()} repository is unavailable. Set its path in SYSTEM SETTINGS: ${repository}`);
  }
  if (!fs.existsSync(python)) throw new Error(`Official ${selection.trainingModel.toUpperCase()} Python is unavailable. Set its path in SYSTEM SETTINGS: ${python}`);
  const now = new Date().toISOString();
  const { runId, directory, runLabel } = reserveGenerationRun(dynamic4dRoot(), selection, input.session.session, now);
  const calibrationSummary = calibration ? writeGenerationCalibration(calibration, directory) : null;
  const pipelineConfig = { ...selection, dynamicSession: input.sessionPath, outputDirectory: directory,
    calibrationSummary,
    training: { repositoryPath: repository, pythonExecutable: python,
      iterations: selection.trainingModel === '3dgs' ? 30000 : 15000, checkpointInterval: 1000, resumeFromCheckpoint: true } };
  const configPath = path.join(directory, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(pipelineConfig, null, 2));
  const manifest = { ...selection, runId, runLabel, command: 'train', pipeline: 'official-splat', status: 'running',
    dynamicSession: input.session.session, createdAt: now, updatedAt: now, failure: null };
  const manifestPath = path.join(directory, 'run.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  job = createJob('dynamic4d');
  const activeJob = job;
  Object.assign(activeJob, { ...selection, runId, runLabel, session: input.session.session, phase: 'Checking training environment', progress: 2,
    workflow: [
      { id: 'geometry', label: selection.poseSource === 'unity' ? 'Load rendered Unity cameras' : selection.poseSource === 'calibration' ? 'Load calibration' : 'Estimate COLMAP cameras', status: 'pending' },
      { id: 'dataset', label: 'Convert to COLMAP', status: 'pending' },
      { id: 'training', label: `Official ${selection.trainingModel.toUpperCase()} training`, status: 'pending' }
    ] });
  addLog(`Official ${selection.trainingModel.toUpperCase()} / ${selection.poseSource} / ${selection.frameIndex === null ? 'all frames' : `frame ${selection.frameIndex}`}`);
  addLog(`Image resolution: ${selection.downscale === 1 ? 'original' : `1/${selection.downscale} of source width and height`}`);
  addLog(`Splat output folder: ${directory}`);
  const utilityPython = fs.existsSync(CALIBRATION_PYTHON) ? CALIBRATION_PYTHON : config.pythonExecutable || DEFAULTS.pythonExecutable;
  const child = spawn(utilityPython, [DYNAMIC4D_SCRIPT, 'train', '--config', configPath], { cwd: ROOT, windowsHide: true });
  dynamic4dProcess = child;
  let output = '';
  let errors = '';
  let finished = false;
  const lineReceived = line => {
    if (!line.trim()) return;
    addLog(line);
    const stageId = line.match(/^SPLAT_STAGE:(geometry|dataset|training)$/)?.[1];
    if (stageId) {
      const index = activeJob.workflow.findIndex(stage => stage.id === stageId);
      activeJob.workflow = activeJob.workflow.map((stage, i) => ({ ...stage, status: i < index ? 'complete' : i === index ? 'running' : 'pending' }));
      activeJob.phase = activeJob.workflow[index].label;
      activeJob.progress = [5, 20, 40][index];
    }
    const progress = line.match(/Training progress:.*?\|\s*(\d+)\/(\d+)/);
    if (progress) {
      activeJob.phase = `Official ${selection.trainingModel.toUpperCase()} training / ${progress[1]} of ${progress[2]}`;
      activeJob.progress = Math.min(95, 40 + Number(progress[1]) / Number(progress[2]) * 55);
    }
  };
  child.stdout.on('data', chunk => {
    const lines = `${output}${String(chunk)}`.split(/\r\n|\r|\n/);
    output = lines.pop() || '';
    lines.forEach(lineReceived);
  });
  child.stderr.on('data', chunk => {
    errors = `${errors}${String(chunk)}`.slice(-20000);
    String(chunk).split(/\r\n|\r|\n/).forEach(lineReceived);
  });
  const finish = (code, error) => {
    if (finished) return;
    finished = true;
    if (dynamic4dProcess === child) dynamic4dProcess = null;
    if (output.trim()) lineReceived(output);
    const succeeded = code === 0 && !error;
    const failure = succeeded ? null : error?.message || errors.trim().split(/\r?\n/).at(-1) || `Training exited with code ${code}`;
    const completedAt = new Date().toISOString();
    fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, status: succeeded ? 'complete' : 'failed', failure, updatedAt: completedAt, completedAt, exitCode: code }, null, 2));
    activeJob.workflow = activeJob.workflow.map(stage => ({ ...stage, status: succeeded ? 'complete' : stage.status === 'complete' ? 'complete' : 'failed' }));
    Object.assign(activeJob, { state: succeeded ? 'complete' : 'failed', failure, completedAt, exitCode: code,
      progress: succeeded ? 100 : activeJob.progress, phase: succeeded ? `Official ${selection.trainingModel.toUpperCase()} ready — open Splat review` : 'Splat generation failed' });
  };
  child.once('error', error => finish(1, error));
  child.once('close', code => finish(code));
  return activeJob;
}

function charucoState() {
  return {
    configured: { ...config.charuco },
    session: loadLatestCharucoSession(ROOT, config.outputRoot),
    phones: selectedPhones(config).map(({ id, name, ip, serial }) => ({ id, name, ip, serial })),
    resumableSessions: resumableCharucoSessions().map(session => ({
      id: session.id,
      poseCount: session.poseCount,
      createdAt: session.createdAt,
      status: session.status,
      needsResolve: session.needsResolve,
      summaryStatus: session.summary?.status || null
    })),
    autoCapture: {
      active: charucoAutoCapture.active,
      intervalMs: charucoAutoCapture.intervalMs,
      poseCount: Number(config.charucoBatchPoseCount || 20),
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
  const batchPoseCount = validateCharucoBatchPoseCount(value.batchPoseCount);
  const charuco = validateCharucoConfig({ ...config.charuco, ...value, framesPerPose: 1 });
  saveConfig({ charuco, charucoAutoIntervalMs: autoIntervalMs, charucoBatchPoseCount: batchPoseCount });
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
  addLog(`ChArUco session ${session.id} created; arming ${phones.length} cameras for continuous calibration capture`);
  captureService.run('calibration-arm').then(() => {
    const armed = markCharucoSessionArmed(ROOT, config.outputRoot);
    setJobStage('complete', 'Calibration ready; previews paused until finish or cancel', 100);
    Object.assign(job, { state: 'complete', completedAt: new Date().toISOString(), exitCode: 0, calibrationSession: armed });
    if (charucoAutoCapture.active && charucoAutoCapture.sessionId === armed.id) scheduleCharucoAutoCapture(charucoAutoCapture.intervalMs);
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
  const selected = resumableCharucoSessions().find(item => item.id === value.sessionId);
  if (!selected) throw new Error('Select a saved ChArUco session');
  const autoIntervalMs = validateCharucoAutoInterval(value.autoCaptureIntervalMs);
  const batchPoseCount = validateCharucoBatchPoseCount(value.batchPoseCount);
  const charuco = validateCharucoConfig({ ...selected.board, framesPerPose: 1 });
  saveConfig({ charuco, charucoAutoIntervalMs: autoIntervalMs, charucoBatchPoseCount: batchPoseCount });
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
    setJobStage('complete', 'Calibration extension ready; previews paused until finish or cancel', 100);
    Object.assign(job, { state: 'complete', completedAt: new Date().toISOString(), exitCode: 0, calibrationSession: armed });
    if (charucoAutoCapture.active && charucoAutoCapture.sessionId === armed.id) scheduleCharucoAutoCapture(charucoAutoCapture.intervalMs);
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
    restorePreviewAfterCapture: false,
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
      const requestedPoseCount = validateCharucoBatchPoseCount(config.charucoBatchPoseCount);
      if (charucoAutoCapture.active && charucoAutoCapture.captureCount < requestedPoseCount) {
        scheduleCharucoAutoCapture(charucoAutoCapture.intervalMs);
      } else if (charucoAutoCapture.active) {
        Object.assign(charucoAutoCapture, { active:false, status:'complete', nextCaptureAt:null });
        addLog(`Automatic ChArUco sequence complete: ${charucoAutoCapture.captureCount}/${requestedPoseCount} poses saved`);
      }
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

function captureCharucoBatch() {
  if (job.state === 'running' || captureService.running) throw new Error('A workflow is already running');
  const session = loadLatestCharucoSession(ROOT, config.outputRoot);
  if (!session || session.status !== 'collecting') throw new Error('Start an active ChArUco session first');
  const activePhones = selectedPhones(config);
  const sessionIds = session.cameras.map(camera => camera.id).sort();
  const activeIds = activePhones.map(phone => phone.id).sort();
  if (sessionIds.length !== activeIds.length || sessionIds.some((id, index) => id !== activeIds[index])) {
    throw new Error('Selected phones changed after the ChArUco session started');
  }
  const poseCount = validateCharucoBatchPoseCount(config.charucoBatchPoseCount);
  const intervalMs = validateCharucoAutoInterval(config.charucoAutoIntervalMs);
  const firstPoseIndex = session.poses.length + 1;
  const phoneCount = session.cameras.length;
  job = createJob('calibration-batch');
  Object.assign(job, {
    phase: `Capturing ${poseCount} ChArUco poses locally`, calibrationSessionId:session.id,
    calibrationPoseIndex:firstPoseIndex, captureDurationSec:((poseCount - 1) * intervalMs) / 1000,
    sequenceExpected:poseCount * phoneCount
  });
  Object.assign(charucoAutoCapture, { active:true, status:'capturing', captureCount:0, failure:null });
  captureService.run('calibration-batch', {
    frameCount:poseCount, captureIntervalMs:intervalMs, alignBeforeCapture:false,
    captureDelayMs:1000, restorePreviewAfterCapture:false,
    sessionPrefix:`${session.id}-batch-${String(firstPoseIndex).padStart(3, '0')}`
  }).then(result => {
    let updated = session;
    for (let index = 0; index < poseCount; index += 1) {
      const imageCount = (result.report?.results || []).reduce((count, phone) =>
        count + ((phone.frames || []).some(frame => Number(frame.sequenceIndex) === index && frame.event === 'sequenceFrameSaved') ? 1 : 0), 0);
      updated = recordCharucoPose(ROOT, config.outputRoot, {
        status:'saved_on_phones', frameCount:1, cameraCount:phoneCount, imageCount,
        batchSequenceIndex:index, batchPoseCount:poseCount, captureIntervalMs:intervalMs,
        frameSessionId:result.sessionMetadata?.id || null,
        frameDirectory:result.sessionMetadata?.sessionDir || null,
        captureReportPath:result.sessionMetadata?.preservedReportPath || null, manifestPath:null
      });
    }
    Object.assign(charucoAutoCapture, { active:false, status:'complete', captureCount:poseCount, lastCapturedAt:new Date().toISOString() });
    setJobStage('complete', `${poseCount} ChArUco poses captured`, 100);
    Object.assign(job, { state:'complete', completedAt:new Date().toISOString(), exitCode:0, calibrationSession:updated });
  }).catch(error => {
    stopCharucoAutoCapture('failed');
    charucoAutoCapture.failure = error.message;
    job.workflow = job.workflow.map(item => item.status === 'running' ? { ...item, status:'failed' } : item);
    addLog(error.message);
    Object.assign(job, { state:'failed', phase:'ChArUco batch capture failed', failure:error.message, completedAt:new Date().toISOString(), exitCode:1 });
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
  const captureSessions = [...new Set(pendingPoses.map(pose => pose.frameDirectory))];
  captureService.run('calibration-transfer', { captureSessions }).then(result => {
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

function validateCharucoBatchPoseCount(value) {
  const count = Number(value ?? config.charucoBatchPoseCount ?? 20);
  if (!Number.isInteger(count) || count < 1 || count > 300) throw new Error('ChArUco pose count must be between 1 and 300');
  return count;
}

function existingCalibrationSummaryPath(sessionDirectory) {
  const filtered = path.join(sessionDirectory, 'analysis', 'calibration-k1-filtered', 'calibration-summary.json');
  const preferred = path.join(sessionDirectory, 'analysis', 'calibration-v2', 'calibration-summary.json');
  const legacy = path.join(sessionDirectory, 'analysis', 'calibration', 'calibration-summary.json');
  return fs.existsSync(filtered) ? filtered : fs.existsSync(preferred) ? preferred : legacy;
}

function calibrationSessionRoot() {
  return path.resolve(ROOT, config.outputRoot || DEFAULTS.outputRoot, 'calibration');
}

function resumableCharucoSessions() {
  const root = calibrationSessionRoot();
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes:true }).filter(entry => entry.isDirectory()).flatMap(entry => {
    const sessionPath = path.join(root, entry.name, 'session.json');
    if (!fs.existsSync(sessionPath)) return [];
    try {
      const session = readJsonFile(sessionPath);
      const poses = Array.isArray(session.poses) ? session.poses : [];
      if (!poses.length || !['captured', 'cancelled'].includes(session.status)) return [];
      return [{
        id: session.id,
        status: session.status,
        createdAt: session.createdAt,
        poseCount: poses.length,
        board: session.board || {},
        needsResolve: session.needsResolve === true,
        summary: null
      }];
    } catch { return []; }
  }).sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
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
      const summaryPath = existingCalibrationSummaryPath(path.join(root, entry.name));
      const pipeline = calibrationPipeline.getProgress({ ...session, directory: path.dirname(sessionPath), sessionPath });
      const summary = !pipeline.invalidated && (!pipeline.startedAt || pipeline.state === 'complete') && fs.existsSync(summaryPath)
        ? readJsonFile(summaryPath) : null;
      return [{
        id: session.id,
        status: session.status,
        createdAt: session.createdAt,
        poseCount: poses.length,
        transferredPoses,
        cameras: session.cameras || [],
        board: session.board || {},
        summary,
        pipeline,
        needsResolve: session.needsResolve === true,
        solvedPoseCount: session.solvedPoseCount ?? null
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
  const da3Profiles = generationCalibrationProfiles(undefined, 2).map(({ id, label, cameraIds, cameraCount, summary }) =>
    ({ id, label, cameraIds, cameraCount, coordinateFrame: summary.coordinateFrame }));
  return { sessions: calibrationSessions(), job: calibrationJob, da3Profiles };
}

function poseCalibrationState() {
  const root = calibrationSessionRoot();
  return { profiles: listIntrinsicProfiles(root, session => calibrationPipeline.getProgress(session)),
    sessions: poseCalibration.sessions(root), job: poseCalibration.job };
}

function runPoseCalibration(value = {}) {
  if (job.state === 'running' || captureService.running || calibrationJob.state === 'running' || poseCalibration.running || dynamic4dProcess) {
    throw new Error('A workflow is already running');
  }
  const charuco = loadLatestCharucoSession(ROOT, config.outputRoot);
  if (charuco && ['arming', 'collecting', 'arm_failed'].includes(charuco.status)) {
    throw new Error('Finish or cancel the open ChArUco session before capturing AprilTags');
  }
  const root = calibrationSessionRoot();
  const profile = listIntrinsicProfiles(root, session => calibrationPipeline.getProgress(session)).find(item => item.id === value.profileId);
  const previousJob = job;
  const activeJob = createJob('pose-calibration');
  const captureConfig = JSON.parse(JSON.stringify(config));
  const phones = selectedPhones(captureConfig);
  activeJob.sequenceExpected = phones.length;
  activeJob.captureDurationSec = 1 / Number(captureConfig.frameRate || 30);
  job = activeJob;
  let started;
  try {
    started = poseCalibration.start({ root, profile, phones, options: value, captureConfig,
      capture: overrides => captureService.run('capture-transfer', overrides),
      onPhase: phase => {
        if (phase.startsWith('Detecting')) {
          activeJob.workflow = activeJob.workflow.map(stage => stage.id === 'complete' ? { ...stage, status: 'pending' } : stage);
          setJobStage('reconstruct', phase, 85);
        } else activeJob.phase = phase;
        addLog(phase);
      }
    });
  } catch (error) { job = previousJob; throw error; }
  poseCalibration.completion.then(result => {
    if (job !== activeJob) return;
    if (result) {
      setJobStage('complete', poseCalibration.job.phase, 100);
      Object.assign(activeJob, { state: 'complete', progress: 100, completedAt: poseCalibration.job.completedAt, exitCode: 0 });
    } else {
      activeJob.workflow = activeJob.workflow.map(stage => stage.status === 'running' ? { ...stage, status: 'failed' } : stage);
      Object.assign(activeJob, { state: 'failed', phase: poseCalibration.job.phase, failure: poseCalibration.job.failure,
        completedAt: poseCalibration.job.completedAt, exitCode: 1 });
      addLog(poseCalibration.job.failure);
    }
  });
  return started;
}

function runCalibrationSolve(value = {}) {
  if (calibrationJob.state === 'running' || job.state === 'running' || captureService.running) throw new Error('A workflow is already running');
  const session = calibrationSessionById(value.sessionId);
  if (session.status !== 'captured') throw new Error('Finish and transfer the open ChArUco session before solving calibration');
  const executionMode = value.executionMode ?? 'all';
  const restart = value.restart ?? false;
  const stageId = value.stageId;
  calibrationPipeline.validateRun({ session, executionMode, restart, stageId });
  calibrationJob = {
    state: 'running', mode: 'solve', executionMode, phase: 'Starting calibration',
    sessionId: session.id, startedAt: new Date().toISOString(), completedAt: null, result: null, failure: null
  };
  (async () => {
    const result = await calibrationPipeline.run({
      session, executionMode, restart, stageId,
      onPhase: phase => { calibrationJob.phase = phase; },
      onProgress: pipeline => { calibrationJob.pipeline = pipeline; }
    });
    if (result) markCharucoSessionSolved(ROOT, config.outputRoot, session.id);
    calibrationJob = { ...calibrationJob, state: result ? 'complete' : 'paused',
      phase: result ? 'Filtered cam-1 calibration outputs generated' : 'Stage complete. Review the results and continue when ready.',
      completedAt: result ? new Date().toISOString() : null, result };
  })().catch(error => {
    calibrationJob = { ...calibrationJob, state: 'failed', phase: 'Calibration failed', completedAt: new Date().toISOString(), failure: String(error.stderr || error.message).trim().split(/\r?\n/).slice(-3).join(' ') };
  });
  return calibrationJob;
}

async function colorFleetState() {
  const phones = selectedPhones(config);
  const results = await readColorProcessingRobust(phones);
  return { ...summarizeColorProcessing(results), configured: cloneColorProcessing(config.colorProcessing), phones: results };
}

async function colorCommandResults(phones, payload, wirelessResults, runConfig = config) {
  return await Promise.all(wirelessResults.map(async (result, index) => {
    const phone = phones[index];
    if (result.ok) return { ...result, transport:'wireless' };
    if (isWireless(runConfig)) return { ...result, transport:'wireless' };
    try {
      const response = await adbUdpCommand(phone.serial, payload);
      const colorProcessing = response.state?.colorProcessing
        ? mergeColorProcessing(DEFAULT_COLOR_PROCESSING, response.state.colorProcessing)
        : null;
      return { id:phone.id, name:phone.name, ip:phone.ip, ok:true, colorProcessing, transport:'usb' };
    } catch (error) {
      return { ...result, usbError:error.message };
    }
  }));
}
async function readColorProcessingRobust(phones) {
  return await colorCommandResults(phones, { cmd:'getState' }, await readColorProcessing(phones));
}
async function applyColorProcessingRobust(phones, value, runConfig = config) {
  return await colorCommandResults(phones, { cmd:'setColorProcessing', value }, await applyColorProcessing(phones, value), runConfig);
}
async function resetColorProcessingRobust(phones) {
  return await colorCommandResults(phones, { cmd:'resetColorProcessing' }, await resetColorProcessing(phones));
}

async function applyColorFleet(value) {
  if (job.state === 'running' || captureService.running) throw new Error('Color settings cannot change while a workflow is running');
  const phones = selectedPhones(config);
  if (!phones.length) throw new Error('Select at least one phone');
  const configured = mergeColorProcessing(config.colorProcessing, value);
  const before = await readColorProcessingRobust(phones);
  const applied = await applyColorProcessingRobust(phones, configured);
  await new Promise(resolve => setTimeout(resolve, 100));
  const verified = await readColorProcessingRobust(phones);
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
  const reset = await resetColorProcessingRobust(phones);
  await new Promise(resolve => setTimeout(resolve, 100));
  const verified = await readColorProcessingRobust(phones);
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
  const before = await readColorProcessingRobust(phones);
  let sampling;
  try { sampling = await autoColorSnapshot(leader, timeoutMs); }
  catch (wirelessError) {
    if (isWireless(config)) throw wirelessError;
    const response = await adbUdpCommand(leader.serial, { cmd:'autoColorSnapshot', timeoutMs:Number(timeoutMs) || 8000 }, (Number(timeoutMs) || 8000) + 5000);
    if (!response.snapshot) throw wirelessError;
    sampling = {
      leader:{ id:leader.id, name:leader.name, ip:leader.ip },
      snapshot:mergeColorProcessing(DEFAULT_COLOR_PROCESSING, response.snapshot),
      elapsedMs:Number(response.elapsedMs) || 0,
      captureWasRunning:Boolean(response.captureWasRunning),
      convergedFrame:response.convergedFrame || null,
      lockedFrame:response.lockedFrame || null,
      transport:'usb'
    };
  }
  addLog(`Automatic color: leader converged and locked in ${sampling.elapsedMs} ms`);

  const followers = phones.filter(phone => phone.ip !== leader.ip);
  const followerCommands = await applyColorProcessingRobust(followers, sampling.snapshot);
  await new Promise(resolve => setTimeout(resolve, 100));
  const verified = await readColorProcessingRobust(phones);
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
  if (!fs.existsSync(root)) return [];
  const out = [];
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes:true })) {
      if (out.length >= 2000) return;
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (/\.(ply|splat|ksplat|glb)$/i.test(ent.name)) out.push(path.relative(root, p).replaceAll('\\', '/'));
    }
  }
  walk(root); return out;
}
let splatStatusCache = null;
function splatStatus() {
  const root = path.resolve(ROOT, config.outputRoot || DEFAULTS.outputRoot);
  // Multiple dashboard tabs poll this endpoint. Repeating its synchronous disk
  // scans for every poll starves the streams serving temporal PLYs and the editor.
  if (splatStatusCache?.root === root && Date.now() < splatStatusCache.expiresAt) return splatStatusCache.value;
  const value = { frames:splatFrames(), progress:latestSplatProgress() };
  splatStatusCache = { root, value, expiresAt:Date.now() + 3000 };
  return value;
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
function dynamicTemporalVariants(run) {
  const trainingRoot = path.join(run.directory, 'official-4dgs', 'training');
  if (!fs.existsSync(trainingRoot)) return [];
  const reportPaths = fs.readdirSync(trainingRoot)
    .filter(name => /^dynamic-report(?:-\d+)?\.json$/i.test(name))
    .map(name => path.join(trainingRoot, name));
  const variants = [];
  const seen = new Set();
  for (const reportPath of reportPaths) {
    try {
      const report = readJsonFile(reportPath);
      const temporalDirectory = report.temporalPlyDirectory ? path.resolve(report.temporalPlyDirectory) : null;
      if (!temporalDirectory || !isWithin(run.directory, temporalDirectory) || !fs.existsSync(temporalDirectory)) continue;
      const temporalFiles = fs.readdirSync(temporalDirectory).filter(name => /^time_\d+\.ply$/i.test(name)).sort();
      if (!temporalFiles.length || seen.has(temporalDirectory.toLowerCase())) continue;
      seen.add(temporalDirectory.toLowerCase());
      variants.push({ report, reportPath, temporalDirectory, temporalFiles, iterations:Number(report.iterations) || 0 });
    } catch {}
  }
  return variants.sort((left, right) => right.iterations - left.iterations);
}
function superSplatSequence(requestedSession) {
  const session = String(requestedSession || '');
  if (!session.startsWith('dynamic:')) throw new Error('Select an official 4DGS result first');
  const identity = session.slice('dynamic:'.length);
  const separator = identity.lastIndexOf(':');
  const runId = separator > 0 ? identity.slice(0, separator) : identity;
  const iterations = separator > 0 ? Number(identity.slice(separator + 1)) : null;
  const run = dynamic4dRun(runId);
  const variant = dynamicTemporalVariants(run).find(item => iterations === null || item.iterations === iterations);
  if (!variant?.temporalDirectory || !variant.temporalFiles.length) throw new Error('The selected 4DGS result has no exported PLY sequence');
  return {
    runId,
    iterations:variant.iterations,
    cropUrl:`/api/supersplat/crop?session=${encodeURIComponent(`dynamic:${runId}:${variant.iterations}`)}`,
    files:variant.temporalFiles.map(filename => ({
      filename,
      url:`/api/dynamic4d/dynamic-file?run=${encodeURIComponent(runId)}&iterations=${encodeURIComponent(variant.iterations)}&frame=${encodeURIComponent(filename)}`
    }))
  };
}
function playbackSessions() {
  const sessions = [];
  const splatsRoot = path.resolve(ROOT, config.outputRoot || DEFAULTS.outputRoot, 'splats');
  if (fs.existsSync(splatsRoot)) {
    for (const entry of fs.readdirSync(splatsRoot, { withFileTypes:true }).filter(item => item.isDirectory())) {
      const sessionRoot = path.resolve(splatsRoot, entry.name);
      if (!isWithin(splatsRoot, sessionRoot)) continue;
      const manifest = playbackManifest(entry.name);
      const manifestFrames = Array.isArray(manifest?.frames) ? manifest.frames : manifest?.frames ? [manifest.frames] : [];
      const available = fs.readdirSync(sessionRoot, { withFileTypes:true })
        .filter(frame => frame.isDirectory() && fs.existsSync(path.join(sessionRoot, frame.name, 'gs_ply', '0000.ply'))).length;
      if (!available) continue;
      const stat = fs.statSync(sessionRoot);
      sessions.push({
        session: `pseudo4d:${entry.name}`,
        sourceSession: entry.name,
        label: `PSEUDO-4D DEMO / DA3 SPLATS PER FRAME / ${entry.name}`,
        createdAt: manifest?.createdAt || stat.mtime.toISOString(),
        available,
        total: manifestFrames.length || available,
        modifiedAt: stat.mtime.toISOString(),
        kind: 'pseudo4d-da3'
      });
    }
  }
  for (const run of dynamic4dRuns().filter(item => item.has3dgs)) {
    const report = readJsonFile(run.report3dgsPath);
    sessions.push({ session: `3dgs:${run.runId}`, label: `OFFICIAL 3DGS / FRAME ${report.frameIndex} / ${run.dynamicSession}`,
      runId: run.runId, runLabel: run.runLabel,
      createdAt: run.createdAt, modifiedAt: run.updatedAt, available: 1, total: 1, kind: 'official-3dgs' });
  }
  for (const run of dynamic4dRuns().filter(item => item.hasDynamic)) {
    const variants = dynamicTemporalVariants(run);
    if (!variants.length) {
      const report = readJsonFile(run.dynamicReportPath);
      variants.push({ report, iterations:Number(report.iterations) || 0, temporalFiles:[] });
    }
    for (const variant of variants) sessions.push({
      session: `dynamic:${run.runId}:${variant.iterations}`,
      runId: run.runId, runLabel: run.runLabel,
      label: `${run.dynamicStale ? 'STALE / RETRAIN REQUIRED' : 'OFFICIAL HEXPLANE'} / ${variant.iterations} ITERATIONS / ${run.dynamicSession}`,
      createdAt: run.createdAt,
      available: variant.temporalFiles.length || 1,
      total: variant.report.frameCount || variant.temporalFiles.length || 1,
      modifiedAt: variant.reportPath ? fs.statSync(variant.reportPath).mtime.toISOString() : run.updatedAt,
      kind: 'dynamic4d-model'
    });
  }
  for (const run of dynamic4dRuns().filter(item => item.hasStatic)) {
    const report = readJsonFile(run.staticReportPath);
    sessions.push({
      session: `static:${run.runId}`,
      runId: run.runId, runLabel: run.runLabel,
      label: `COLMAP DATASET DIAGNOSTIC / ${colmapInitializationLabel(report.initializationBackend)} / ${run.dynamicSession}`,
      sourceSession: run.dynamicSession,
      initializationBackend: report.initializationBackend || null,
      createdAt: run.createdAt,
      available: 1,
      total: 1,
      modifiedAt: run.updatedAt,
      kind: 'colmap-diagnostic'
    });
  }
  sessions.sort((a,b) => new Date(b.modifiedAt) - new Date(a.modifiedAt));
  const preferred = sessions.find(item => item.kind === 'pseudo4d-da3')
    || sessions.find(item => item.kind === 'dynamic4d-model' && !String(item.label).startsWith('STALE'))
    || sessions.find(item => item.kind === 'dynamic4d-model') || sessions[0];
  return { defaultSession:preferred?.session || null, sessions };
}
function playbackFrames(requestedSession) {
  const availableSessions = playbackSessions();
  const session = requestedSession || availableSessions.defaultSession;
  if (!session || !availableSessions.sessions.some(item => item.session === session)) return { session:null, total:0, frames:[], message:'No completed Gaussian PLY sessions were found.' };
  if (session.startsWith('pseudo4d:')) {
    const sourceSession = session.slice('pseudo4d:'.length);
    if (!sourceSession || path.basename(sourceSession) !== sourceSession) throw new Error('Invalid pseudo-4D session');
    const splatsRoot = path.resolve(ROOT, config.outputRoot || DEFAULTS.outputRoot, 'splats');
    const sessionRoot = path.resolve(splatsRoot, sourceSession);
    if (!isWithin(splatsRoot, sessionRoot) || !fs.existsSync(sessionRoot)) throw new Error('Pseudo-4D splat session not found');
    const manifest = playbackManifest(sourceSession);
    const manifestFrames = Array.isArray(manifest?.frames) ? manifest.frames : manifest?.frames ? [manifest.frames] : [];
    const manifestByFolder = new Map(manifestFrames.map((frame, index) => [frame.folder, { ...frame, index }]));
    const splatForFolder = folder => path.join(sessionRoot, folder, 'gs_ply', '0000.ply');
    const folders = fs.readdirSync(sessionRoot, { withFileTypes:true })
      .filter(entry => entry.isDirectory() && fs.existsSync(path.join(sessionRoot, entry.name, 'gs_ply', '0000.ply')))
      .map(entry => entry.name)
      .sort((left, right) => (manifestByFolder.get(left)?.index ?? Number.MAX_SAFE_INTEGER) - (manifestByFolder.get(right)?.index ?? Number.MAX_SAFE_INTEGER) || left.localeCompare(right));
    const sources = folders.map((folder, availableIndex) => {
      const target = splatForFolder(folder);
      const source = manifestByFolder.get(folder);
      return { index:source?.index ?? availableIndex, folder, groupedLeaderNs:source?.groupedLeaderNs ?? null, path:target };
    });
    const signature = sources.map(frame => `${frame.folder}:${fs.statSync(frame.path).size}:${Math.trunc(fs.statSync(frame.path).mtimeMs)}`).join('|');
    const cached = pseudo4dCache.get(sourceSession);
    const review = cached?.signature === signature ? cached.review : buildStabilization(sources);
    if (!cached || cached.signature !== signature) pseudo4dCache.set(sourceSession, { signature, review });
    const frames = review.frames.map(frame => {
      const target = splatForFolder(frame.folder);
      const relativeFile = path.relative(path.join(sessionRoot, frame.folder), target).replaceAll('\\','/');
      const query = new URLSearchParams({ session:sourceSession, frame:frame.folder, file:relativeFile, v:String(Math.trunc(fs.statSync(target).mtimeMs)) }).toString();
      return { ...frame, format:'ply', viewerMode:'pseudo4d', url:`/api/splat-file?${query}` };
    });
    const previewPath = path.join(sessionRoot, 'da3-preview.mp4');
    const previewMetadata = readJsonFile(path.join(sessionRoot, 'da3-preview.json'));
    const previewVideoUrl = fs.existsSync(previewPath)
      ? `/api/splat-preview?${new URLSearchParams({ session:sourceSession, v:String(Math.trunc(fs.statSync(previewPath).mtimeMs)) })}`
      : null;
    return {
      session, sourceSession, createdAt:manifest?.createdAt || null,
      total:manifestFrames.length || frames.length, frames,
      demo:true, modelType:'pseudo-4d-da3-per-frame', coordinateFrame:review.coordinateFrame,
      stabilization:review.stabilization, canonicalCenter:review.canonicalCenter, canonicalExtent:review.canonicalExtent,
      previewVideoUrl, previewFps:Number(previewMetadata?.fps) || 30,
      previewFrameCount:Number(previewMetadata?.frameCount) || frames.length
    };
  }
  if (session.startsWith('3dgs:')) {
    const run = dynamic4dRun(session.slice('3dgs:'.length));
    if (!run.has3dgs) throw new Error(run.failure || 'This run has no validated 3DGS result');
    const report = readJsonFile(run.report3dgsPath);
    const camera = readJsonFile(path.join(run.directory, 'official-3dgs', 'training', 'model', 'cameras.json'))?.[0];
    const initialization = run.staticReportPath ? readJsonFile(run.staticReportPath) : null;
    const depth = initialization?.triangulation?.perCamera?.find(item => path.parse(item.imageName).name === camera?.img_name)?.medianDepth;
    return { session, createdAt: run.createdAt, total: 1, previewCamera: trainingPreviewCamera(camera, depth), frames: [{
      index: 0, sourceFrameIndex: report.frameIndex, folder: 'official-3dgs', groupedLeaderNs: null,
      format:'ply', url: `/api/dynamic4d/3dgs-file.ply?run=${encodeURIComponent(run.runId)}`
    }] };
  }
  if (session.startsWith('dynamic:')) {
    const identity = session.slice('dynamic:'.length);
    const separator = identity.lastIndexOf(':');
    const runId = separator > 0 ? identity.slice(0, separator) : identity;
    const requestedIterations = separator > 0 ? Number(identity.slice(separator + 1)) : null;
    const run = dynamic4dRun(runId);
    if (!run.hasDynamic) return { session:null, total:0, frames:[], message:'Official HexPlane model is unavailable.' };
    const variant = dynamicTemporalVariants(run).find(item => requestedIterations === null || item.iterations === requestedIterations);
    const report = variant?.report || readJsonFile(run.dynamicReportPath);
    const temporalDirectory = variant?.temporalDirectory || (report.temporalPlyDirectory ? path.resolve(report.temporalPlyDirectory) : null);
    const temporalFiles = variant?.temporalFiles || [];
    if (temporalFiles.length) {
      const frames = temporalFiles.map((name, index) => {
        const target = path.join(temporalDirectory, name);
        const query = new URLSearchParams({ run:runId, iterations:String(report.iterations), frame:name, v:String(Math.trunc(fs.statSync(target).mtimeMs)) }).toString();
        return {
          index, sourceFrameIndex:index, folder:name.replace(/\.ply$/i, ''), groupedLeaderNs:null,
          format:'cuda', viewerMode:'cuda', runId, iterations:Number(report.iterations),
          time:temporalFiles.length > 1 ? index / temporalFiles.length : 0,
          url:`/api/dynamic4d/dynamic-file?${query}`
        };
      });
      return { session, createdAt:run.createdAt, total:report.frameCount || frames.length, frames };
    }
    const target = path.resolve(report.canonicalPly);
    if (!isWithin(run.directory, target) || !fs.existsSync(target)) return { session:null, total:0, frames:[], message:'Official HexPlane PLY is unavailable.' };
    const query = new URLSearchParams({ run:runId, v:String(Math.trunc(fs.statSync(target).mtimeMs)) }).toString();
    return { session, createdAt:run.createdAt, total:1, frames:[{
      index:0, sourceFrameIndex:report.canonicalFrameIndex ?? 0, folder:'official-hexplane', groupedLeaderNs:null,
      format:'cuda', viewerMode:'cuda', runId, iterations:Number(report.iterations), time:0,
      url:`/api/dynamic4d/dynamic-file?${query}`
    }] };
  }
  if (session.startsWith('static:')) {
    const runId = session.slice('static:'.length);
    const run = dynamic4dRun(runId);
    if (!run.hasStatic) return { session:null, total:0, frames:[], message:'COLMAP initialization is unavailable.' };
    const report = readJsonFile(run.staticReportPath);
    const target = path.join(run.directory, 'official-4dgs', 'dataset', 'initial-points.ply');
    const query = new URLSearchParams({ run:runId, v:String(Math.trunc(fs.statSync(target).mtimeMs)) }).toString();
    return {
      session,
      createdAt:run.createdAt,
      total:1,
      frames:[{
        index:0, sourceFrameIndex:report.canonicalFrameIndex, folder:`frame-${report.canonicalFrameIndex}`,
        groupedLeaderNs:null, format:'ply', viewerMode:'point-cloud', url:`/api/dynamic4d/static-file?${query}`,
        diagnosticUrl:`/api/dynamic4d/colmap-diagnostic?run=${encodeURIComponent(runId)}`
      }]
    };
  }
  return { session:null, total:0, frames:[], message:'No compatible Splat Review session was found.' };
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
    return { session:null, frames:[], message: isUnityOutput(outputRoot) ? 'No completed Unity takes found.' : 'Select a transferred capture session.' };
  }
  const sessionDir = path.resolve(framesRoot, sessionName);
  const manifestPath = path.join(sessionDir, 'frame-manifest.json');
  if (!isWithin(framesRoot, sessionDir) || !fs.existsSync(manifestPath)) return { session:null, frames:[], message:'The selected frame manifest is unavailable.' };
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
  const session = path.basename(sessionDir);
  const linked = manifest.unity?.layout === 'camera-folders';
  if (linked && (!isUnityOutput(outputRoot) || !unityCaptureIndex.includes(manifest.unity.source, session)))
    return { session:null, frames:[], message:'The selected Unity take is unavailable.' };
  const frames = (Array.isArray(manifest.frames) ? manifest.frames : manifest.frames ? [manifest.frames] : []).map(frame => {
    const frameDir = path.resolve(sessionDir, frame.folder);
    if (!isWithin(sessionDir, frameDir)) return null;
    const files = (Array.isArray(frame.files) ? frame.files : frame.files ? [frame.files] : []).map(file => {
      const ext = path.extname(file.file || '').toLowerCase();
      const viewable = ['.jpg','.jpeg','.png','.webp'].includes(ext);
      const query = linked ? new URLSearchParams({ take:manifest.unity.source, image:file.image })
        : new URLSearchParams({ session, frame:frame.folder, file:file.file });
      return { ...file, viewable, url:viewable ? `${linked ? '/api/unity/image' : '/api/frame-file'}?${query}` : null };
    });
    const leaders = files.filter(f => f.actualLeaderNs != null).map(f => Number(f.actualLeaderNs)).filter(Number.isFinite);
    const spreadNs = leaders.length ? Math.max(...leaders) - Math.min(...leaders) : 0;
    return { ...frame, files, spreadNs };
  }).filter(Boolean);
  return { session, unity:manifest.unity || null, createdAt:manifest.createdAt, intervalNs:manifest.intervalNs ?? null, intervalSource:manifest.intervalSource ?? null, metrics:manifest.metrics ?? null, frames };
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
function serveSplatPreview(url, req, res) {
  const splatsRoot = path.resolve(ROOT, config.outputRoot || DEFAULTS.outputRoot, 'splats');
  const session = url.searchParams.get('session') || '';
  if (!session || path.basename(session) !== session) return json(res,404,{error:'DA3 preview not found'});
  const target = path.resolve(splatsRoot, session, 'da3-preview.mp4');
  if (!isWithin(splatsRoot, target) || !fs.existsSync(target) || fs.statSync(target).isDirectory()) return json(res,404,{error:'DA3 preview not found'});
  const stat = fs.statSync(target);
  const range = req.headers.range;
  const headers = {'Content-Type':'video/mp4','Accept-Ranges':'bytes','Cache-Control':'private, max-age=3600'};
  if (!range) {
    res.writeHead(200, {...headers, 'Content-Length':stat.size});
    return fs.createReadStream(target).pipe(res);
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match) { res.writeHead(416, {'Content-Range':`bytes */${stat.size}`}); return res.end(); }
  const start = match[1] ? Number(match[1]) : 0;
  const end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= stat.size) {
    res.writeHead(416, {'Content-Range':`bytes */${stat.size}`}); return res.end();
  }
  res.writeHead(206, {...headers, 'Content-Length':end-start+1, 'Content-Range':`bytes ${start}-${end}/${stat.size}`});
  fs.createReadStream(target, {start, end}).pipe(res);
}
function serveDynamic4dStaticFile(url, res) {
  const run = dynamic4dRun(url.searchParams.get('run'));
  const target = path.resolve(run.directory, 'official-4dgs', 'dataset', 'initial-points.ply');
  if (!run.hasStatic || !isWithin(run.directory, target) || !fs.existsSync(target)) return json(res,404,{error:'COLMAP initialization not found'});
  const stat = fs.statSync(target);
  res.writeHead(200, {'Content-Type':'application/octet-stream','Content-Length':stat.size,'Cache-Control':'private, max-age=3600'});
  fs.createReadStream(target).pipe(res);
}
function colmapDiagnostic(runId) {
  const run = dynamic4dRun(runId);
  if (!run.hasStatic) throw new Error('COLMAP initialization not found');
  const report = readJsonFile(run.staticReportPath);
  const sparse = path.resolve(run.directory, 'official-4dgs', 'dataset', 'colmap', 'sparse', '0');
  const camerasPath = path.join(sparse, 'cameras.txt');
  const imagesPath = path.join(sparse, 'images.txt');
  if (!isWithin(run.directory, sparse) || !fs.existsSync(camerasPath) || !fs.existsSync(imagesPath)) throw new Error('COLMAP model is incomplete');
  const intrinsics = new Map();
  for (const line of fs.readFileSync(camerasPath, 'utf8').split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const fields = line.trim().split(/\s+/);
    if (fields.length < 8 || fields[1] !== 'PINHOLE') continue;
    intrinsics.set(Number(fields[0]), {
      width:Number(fields[2]), height:Number(fields[3]),
      fx:Number(fields[4]), fy:Number(fields[5]), cx:Number(fields[6]), cy:Number(fields[7])
    });
  }
  const prefix = `f${String(report.canonicalFrameIndex || 0).padStart(6, '0')}_`;
  const cameras = [];
  for (const line of fs.readFileSync(imagesPath, 'utf8').split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const fields = line.trim().split(/\s+/);
    if (fields.length < 10 || !fields[9].startsWith(prefix)) continue;
    const cameraId = Number(fields[8]);
    cameras.push({
      id:fields[9].replace(/^f\d+_/, '').replace(/\.[^.]+$/, ''),
      image:fields[9], cameraId, ...intrinsics.get(cameraId),
      qvec:fields.slice(1,5).map(Number), tvec:fields.slice(5,8).map(Number)
    });
  }
  return {
    runId, coordinateFrame:report.coordinateFrame, poseConvention:report.poseConvention,
    initializationBackend:report.initializationBackend || null,
    pointCount:report.initialPointCount || 0,
    triangulation:report.triangulation || null,
    cameras
  };
}
function serveDynamic4dDynamicFile(url, res) {
  const run = dynamic4dRun(url.searchParams.get('run'));
  const requestedIterations = Number(url.searchParams.get('iterations'));
  const variant = dynamicTemporalVariants(run).find(item => item.iterations === requestedIterations);
  const report = variant?.report || (run.dynamicReportPath ? readJsonFile(run.dynamicReportPath) : null);
  const frame = String(url.searchParams.get('frame') || '');
  const temporalDirectory = variant?.temporalDirectory || (report?.temporalPlyDirectory ? path.resolve(report.temporalPlyDirectory) : '');
  const target = frame && /^time_\d+\.ply$/i.test(frame) && temporalDirectory
    ? path.resolve(temporalDirectory, frame)
    : report?.canonicalPly ? path.resolve(report.canonicalPly) : '';
  if (!target || !isWithin(run.directory, target) || !fs.existsSync(target)) return json(res,404,{error:'Official HexPlane PLY not found'});
  const stat = fs.statSync(target);
  res.writeHead(200, {'Content-Type':'application/octet-stream','Content-Length':stat.size,'Cache-Control':'private, max-age=3600'});
  fs.createReadStream(target).pipe(res);
}
function serveOfficial3dgsFile(url, res) {
  const run = dynamic4dRun(url.searchParams.get('run'));
  if (!run.has3dgs) return json(res,422,{error:run.failure || 'This run has no validated 3DGS result'});
  const report = run.report3dgsPath ? readJsonFile(run.report3dgsPath) : null;
  const target = report?.canonicalPly ? path.resolve(report.canonicalPly) : '';
  if (!target || !isWithin(run.directory, target) || !fs.existsSync(target)) return json(res,404,{error:'Official 3DGS PLY not found'});
  const stat = fs.statSync(target);
  res.writeHead(200, {'Content-Type':'application/octet-stream','Content-Length':stat.size,'Cache-Control':'private, max-age=3600'});
  fs.createReadStream(target).pipe(res);
}
const types = { '.html':'text/html; charset=utf-8','.css':'text/css','.js':'text/javascript','.mjs':'text/javascript','.json':'application/json','.wasm':'application/wasm','.svg':'image/svg+xml','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.ico':'image/x-icon','.woff2':'font/woff2' };
function serveSuperSplat(url, res) {
  if (!fs.existsSync(SUPERSPLAT_DIST)) return json(res,503,{error:'Embedded SuperSplat is not built'});
  const relative = decodeURIComponent(url.pathname.slice('/supersplat/'.length)) || 'index.html';
  const target = path.resolve(SUPERSPLAT_DIST, relative);
  if (!isWithin(SUPERSPLAT_DIST, target) || !fs.existsSync(target) || fs.statSync(target).isDirectory()) return json(res,404,{error:'SuperSplat asset not found'});
  const stat = fs.statSync(target);
  const cacheControl = ['.html', '.js', '.css'].includes(path.extname(target)) ? 'no-cache' : 'private, max-age=3600';
  res.writeHead(200, {'Content-Type':types[path.extname(target)] || 'application/octet-stream','Content-Length':stat.size,'Cache-Control':cacheControl});
  fs.createReadStream(target).pipe(res);
}
const atgs = new AtgsService({
  root: ROOT,
  outputRoot: () => path.resolve(ROOT, config.outputRoot || DEFAULTS.outputRoot),
  calibrationPython: CALIBRATION_PYTHON,
  isBusy: () => job?.state === 'running' || captureService.running || Boolean(dynamic4dProcess) || calibrationJob.state === 'running' || poseCalibration.running,
  inputs: () => {
    const output = path.resolve(ROOT, config.outputRoot || DEFAULTS.outputRoot);
    return {
      sessions: splatInputSessions().sessions.map(s => ({ label: s.session, path: path.join(output, 'frames', s.session) })),
      calibrations: listSplatCalibrationProfiles(path.join(output, 'calibration')).map(p => ({ label: p.label, path: p.summaryPath }))
    };
  }
});
const server = http.createServer(async (req,res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (isUnityOutput(config.outputRoot) && ['/api/splat-inputs', '/api/sync-frames', '/api/dynamic4d', '/api/dynamic4d/run', '/api/atgs', '/api/run'].includes(url.pathname)) {
      const issues = await unityCaptureIndex.refresh();
      if (issues.length && url.pathname === '/api/splat-inputs') return json(res, 200, { ...splatInputSessions(url.searchParams.get('session')), issues });
    }
    if (url.pathname === '/api/atgs' || url.pathname.startsWith('/api/atgs/')) return await atgs.handle(req, res, url, body, json);
    if (atgs.running && url.pathname === '/api/config' && req.method === 'PUT') throw new Error('Wait for AT-GS generation to finish before changing system configuration.');
    if (atgs.running && req.method === 'POST' && ['/api/run', '/api/dynamic4d/run', '/api/calibration/solve', '/api/calibration/poses', '/api/calibration/charuco/capture', '/api/calibration/charuco/auto/start'].includes(url.pathname)) throw new Error('AT-GS generation is running. Wait for it to finish or stop it in AT-GS Generate.');
    if (url.pathname === '/api/config' && req.method === 'GET') return json(res,200,dashboardConfig());
    if (url.pathname === '/api/config' && req.method === 'PUT') {
      const fromUnity = isUnityOutput(config.outputRoot);
      saveConfig(await body(req));
      if (!isUnityOutput(config.outputRoot) && process.env.SPLAT_SKIP_DEVICE_STARTUP !== '1') {
        if (fromUnity) startGateway().catch(error => console.error('Preview gateway unavailable:', error.message));
        else await startGateway();
      }
      return json(res,200,dashboardConfig());
    }
    if (url.pathname === '/api/gateway' && req.method === 'GET') return json(res,200,await gatewayState());
    if (url.pathname === '/api/participant-preview' && req.method === 'GET') return json(res,200,participantPreviewState(await readGatewayPaths()));
    if (url.pathname === '/api/participant-preview' && req.method === 'PUT') {
      saveConfig({ participantPreview: await body(req) });
      configureParticipantPreview();
      return json(res,200,dashboardConfig());
    }
    if (url.pathname === '/api/participant-preview/wake' && req.method === 'POST') return json(res,200,await wakeParticipantPreview());
    if (url.pathname === '/api/gateway/start' && req.method === 'POST') { await startGateway(); return json(res,200,{running:true,routes:config.phones.map((phone,index)=>({...routeFor(index),ip:phone.ip}))}); }
    if (url.pathname === '/api/gateway/stop' && req.method === 'POST') { stopGateway(); return json(res,200,{running:false}); }
    if (url.pathname === '/api/phones/relaunch' && req.method === 'POST') return json(res,200,await relaunchPhones());
    if (url.pathname === '/api/phones/camera' && req.method === 'POST') { const b=await body(req); return json(res,200,await applyCameraFacing(b.facing)); }
    if (url.pathname === '/api/configuration-review' && req.method === 'POST') {
      if (configurationReviewBusy) throw new Error('A configuration review is already finishing. Try again in a moment.');
      const controller = new AbortController();
      const cancel = () => { if (!res.writableEnded) controller.abort(new Error('Configuration review cancelled')); };
      const timeout = setTimeout(() => controller.abort(new Error('Configuration review timed out. Check the camera network and JPEG transfer port.')), 90000);
      configurationReviewBusy = true;
      res.once('close', cancel);
      try { return json(res,201,await createConfigurationReview(controller.signal)); }
      catch (error) { if (!res.destroyed) throw error; }
      finally {
        clearTimeout(timeout);
        res.removeListener('close', cancel);
        configurationReviewBusy = false;
      }
      return;
    }
    if (url.pathname === '/api/configuration-review' && req.method === 'DELETE') { const b=await body(req); return json(res,200,await deleteConfigurationReview(b.token)); }
    if (url.pathname === '/api/configuration-review/image' && req.method === 'GET') return serveConfigurationReviewImage(url,res);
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
    if (req.method === 'POST' && ['/api/unity/captures', '/api/unity/rig'].includes(url.pathname)) {
      if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) return json(res, 403, { error: 'Cross-origin Unity writes are not allowed.' });
      if (!String(req.headers['content-type']).startsWith('application/json')) return json(res, 415, { error: 'Expected application/json.' });
    }
    if (url.pathname === '/api/unity/image' && req.method === 'GET') {
      const file = isUnityOutput(config.outputRoot) && await originalUnityImage(UNITY_CAPTURES, url.searchParams.get('take'), url.searchParams.get('image'));
      if (!file) return json(res,404,{ error:'Unity image not found' });
      res.writeHead(200, { 'Content-Type':'image/png', 'Cache-Control':'private, max-age=300' });
      const stream = fs.createReadStream(file);
      stream.on('error', () => res.destroy());
      return stream.pipe(res);
    }
    if (url.pathname === '/api/unity/captures') {
      if (req.method === 'GET') return json(res, 200, { runs: await listUnityCaptures(UNITY_CAPTURES) });
      if (req.method === 'POST') {
        const output = path.resolve(ROOT, config.outputRoot || DEFAULTS.outputRoot);
        return json(res, 200, await importUnityCapture(UNITY_CAPTURES, output, (await body(req)).id));
      }
    }
    if (url.pathname === '/api/unity/profiles' && req.method === 'GET') {
      const output = path.resolve(ROOT, rigOutputFolder());
      const profiles = generationCalibrationProfiles(path.join(output, 'calibration')).map(({ id, label, cameraCount }) => ({ id, label, cameraCount }));
      return json(res, 200, { profiles, published: publishedRig(output)?.profileId || null });
    }
    if (url.pathname === '/api/unity/rig') {
      const output = path.resolve(ROOT, rigOutputFolder());
      if (req.method === 'POST') {
        const profile = generationCalibrationProfile((await body(req)).profileId, path.join(output, 'calibration'));
        const rig = publishRig(output, profile);
        return json(res, 200, { label: rig.label, cameraCount: rig.cameraCount });
      }
      if (req.method === 'GET') {
        const rig = publishedRig(output);
        return rig ? json(res, 200, rig) : json(res, 404, { error: 'Publish a profile under Calibration / Unity rig first.' });
      }
    }
    if (url.pathname === '/api/calibration/pipeline' && req.method === 'GET') return json(res,200,calibrationState());
    if (url.pathname === '/api/calibration/poses' && req.method === 'GET') return json(res,200,poseCalibrationState());
    if (url.pathname === '/api/calibration/poses' && req.method === 'POST') return json(res,202,runPoseCalibration(await body(req)));
    if (url.pathname === '/api/calibration/poses/report' && req.method === 'GET') {
      const session = poseCalibration.sessions(calibrationSessionRoot()).find(item => item.id === url.searchParams.get('sessionId'));
      if (!session?.result) throw new Error('No completed pose calibration report for this session');
      return json(res,200,session.result);
    }
    if (url.pathname === '/api/calibration/poses/image' && req.method === 'GET') {
      const root = calibrationSessionRoot();
      const session = poseCalibration.sessions(root).find(item => item.id === url.searchParams.get('sessionId'));
      const preview = session?.result?.cameraQuality?.[url.searchParams.get('cameraId')]?.previewFile;
      if (!preview || !/^camera-\d+\.jpg$/.test(preview)) return json(res,404,{error:'Pose preview not available'});
      const imagePath = path.resolve(root, session.id, 'analysis', 'apriltag-poses', preview);
      if (!isWithin(root, imagePath) || !fs.existsSync(imagePath)) return json(res,404,{error:'Pose preview not found'});
      const data = fs.readFileSync(imagePath);
      res.writeHead(200, {'Content-Type':'image/jpeg', 'Content-Length':data.length, 'Cache-Control':'private, max-age=86400'});
      return res.end(data);
    }
    if (url.pathname === '/api/calibration/report' && req.method === 'GET') {
      const session = calibrationSessionById(url.searchParams.get('sessionId'));
      return json(res,200,calibrationPipeline.readStageReport(session, url.searchParams.get('stageId')));
    }
    if (url.pathname === '/api/calibration/solve' && req.method === 'POST') return json(res,202,runCalibrationSolve(await body(req)));
    if (url.pathname === '/api/job' && req.method === 'GET') return json(res,200,job);
    if (url.pathname === '/api/splat-inputs' && req.method === 'GET') return json(res,200,splatInputSessions(url.searchParams.get('session')));
    if (url.pathname === '/api/dynamic4d' && req.method === 'GET') return json(res,200,dynamic4dState());
    if (url.pathname === '/api/dynamic4d/run' && req.method === 'GET') return json(res,200,dynamic4dRunData(url.searchParams.get('run')));
    if (url.pathname === '/api/dynamic4d/run' && req.method === 'POST') return json(res,202,runDynamic4d(await body(req)));
    if (url.pathname === '/api/dynamic4d/static-file' && req.method === 'GET') return serveDynamic4dStaticFile(url,res);
    if (url.pathname === '/api/dynamic4d/colmap-diagnostic' && req.method === 'GET') return json(res,200,colmapDiagnostic(url.searchParams.get('run')));
    if (url.pathname === '/api/dynamic4d/dynamic-file' && req.method === 'GET') return serveDynamic4dDynamicFile(url,res);
    if (['/api/dynamic4d/3dgs-file', '/api/dynamic4d/3dgs-file.ply'].includes(url.pathname) && req.method === 'GET') return serveOfficial3dgsFile(url,res);
    if (url.pathname === '/api/dynamic4d/cuda-info' && req.method === 'GET') {
      return json(res,200,await cudaRendererInfo(url.searchParams.get('run'), url.searchParams.get('iterations')));
    }
    if (url.pathname === '/api/dynamic4d/cuda-render' && req.method === 'POST') {
      const frame = await renderCudaFrame(await body(req));
      const data = Buffer.from(frame.image, 'base64');
      res.writeHead(200, {'Content-Type':frame.mime || 'image/jpeg','Content-Length':data.length,'Cache-Control':'no-store'});
      return res.end(data);
    }
    if (url.pathname === '/api/run' && req.method === 'POST') { const b=await body(req); runWorkflow(b.mode || 'full', b); return json(res,202,job); }
    if (url.pathname === '/api/stop' && req.method === 'POST') return json(res,200,await stopActiveWorkflows());
    if (url.pathname === '/api/splats') return json(res,200,splatStatus());
    if (url.pathname === '/api/playback-sessions' && req.method === 'GET') return json(res,200,playbackSessions());
    if (url.pathname === '/api/playback-frames' && req.method === 'GET') return json(res,200,playbackFrames(url.searchParams.get('session')));
    if (url.pathname === '/api/supersplat/sequence' && req.method === 'GET') return json(res,200,superSplatSequence(url.searchParams.get('session')));
    if (url.pathname === '/api/supersplat/crop' && ['GET', 'PUT'].includes(req.method)) {
      const sequence = superSplatSequence(url.searchParams.get('session'));
      const run = dynamic4dRun(sequence.runId);
      if (req.method === 'GET') return json(res,200,{crop:readCrop(run.directory,sequence.iterations)});
      // Only accept writes from this dashboard, including its same-origin iframe.
      if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}` && req.headers.origin !== `https://${req.headers.host}`) return json(res,403,{error:'Cross-origin crop writes are not allowed'});
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) return json(res,415,{error:'Expected application/json'});
      return json(res,200,{crop:saveCrop(run.directory,sequence.iterations,await body(req))});
    }
    if (url.pathname === '/api/sync-frames' && req.method === 'GET') return json(res,200,latestSyncFrames(url.searchParams.get('session')));
    if (url.pathname === '/api/frame-file' && req.method === 'GET') return serveFrameFile(url,res);
    if (url.pathname === '/api/splat-file' && req.method === 'GET') return serveSplatFile(url,res);
    if (url.pathname === '/api/splat-preview' && req.method === 'GET') return serveSplatPreview(url,req,res);
    if (url.pathname === '/supersplat' || url.pathname.startsWith('/supersplat/')) return serveSuperSplat(url,res);
    const vendorFiles = {
      '/vendor/three.module.js': path.join(ROOT, 'node_modules', 'three', 'build', 'three.module.js'),
      '/vendor/OrbitControls.js': path.join(ROOT, 'node_modules', 'three', 'examples', 'jsm', 'controls', 'OrbitControls.js'),
      '/vendor/PLYLoader.js': path.join(ROOT, 'node_modules', 'three', 'examples', 'jsm', 'loaders', 'PLYLoader.js'),
      '/vendor/gaussian-splats-3d.module.js': path.join(ROOT, 'node_modules', '@mkkellogg', 'gaussian-splats-3d', 'build', 'gaussian-splats-3d.module.js')
    };
    if (vendorFiles[url.pathname]) {
      const vendorFile = vendorFiles[url.pathname];
      if (!fs.existsSync(vendorFile)) return json(res,404,{error:'Viewer dependency not installed'});
      const data = fs.readFileSync(vendorFile);
      res.writeHead(200, {'Content-Type':'text/javascript; charset=utf-8','Content-Length':data.length,'Cache-Control':'private, max-age=86400'});
      return res.end(data);
    }
    let file = url.pathname === '/' ? path.join(PUBLIC,'index.html') : path.join(PUBLIC, decodeURIComponent(url.pathname));
    if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return json(res,404,{error:'Not found'});
    const data = fs.readFileSync(file);
    res.writeHead(200, {'Content-Type':types[path.extname(file)] || 'application/octet-stream','Content-Length':data.length}); res.end(data);
  } catch(e) { json(res,400,{error:e.message}); }
});
const phoneIpDiscovery = new PhoneIpDiscovery({
  getConfig: () => config,
  isBusy: () => captureService.running || job?.state === 'running' || calibrationJob.state === 'running' ||
    poseCalibration.running || charucoAutoCapture.active || Boolean(dynamic4dProcess),
  save: saveConfig,
  adb: async (snapshot, args) => {
    const { stdout } = await execFileAsync(snapshot.adbExecutable || 'adb', args, { timeout: 4000, windowsHide: true });
    return stdout;
  }
});
server.listen(PORT, '127.0.0.1', () => console.log(`SPLAT//CONTROL running at http://127.0.0.1:${PORT}`));
if (process.env.SPLAT_SKIP_DEVICE_STARTUP !== '1' && !isUnityOutput(config.outputRoot)) phoneIpDiscovery.refresh().then(() => startGateway()).catch(e => console.error(`Preview gateway unavailable: ${e.message}`));
process.on('exit', () => { clearCharucoAutoTimer(); stopCudaRenderer(); stopGateway(); });
