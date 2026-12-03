const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { participantPhone, normalizeParticipantPreview } = require('../lib/participant-preview');
const { selectedPhones, CameraScopeCaptureService } = require('../lib/camerascope-capture');
const { isWireless } = require('../lib/camerascope-wireless');
const phones = [1, 2, 3].map(n => ({ id:`cam-${n}`, name:`Camera ${n}`, serial:`S${n}`, ip:`192.168.50.10${n}`, enabled:true }));
const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
function source(name) {
  const start = server.indexOf(`function ${name}(`);
  const next = server.slice(start + 1).search(/\n(?:async )?function /);
  return server.slice(start, start + 1 + next);
}

test('preview assignment follows device identity; None restores capture eligibility', () => {
  const config = { phones:structuredClone(phones), participantPreview:{ phoneId:'cam-2' } };
  assert.deepEqual(selectedPhones(config).map(p => p.id), ['cam-1', 'cam-3']);
  config.phones[1].ip = '10.0.0.23';
  config.phones.reverse();
  assert.equal(participantPhone(config).ip, '10.0.0.23');
  assert.deepEqual(selectedPhones(config).map(p => p.id), ['cam-3', 'cam-1']);
  assert.equal(config.phones.find(p => p.id === 'cam-2').enabled, true);
  config.participantPreview.phoneId = null;
  assert.equal(selectedPhones(config).length, 3);
  config.phones[0].enabled = false;
  assert.equal(selectedPhones(config).length, 2, 'manual deselection remains respected');
  assert.deepEqual(normalizeParticipantPreview({ ip:'192.168.50.112', enabled:true }, phones), { phoneId:null });
  assert.deepEqual(normalizeParticipantPreview({ phoneId:'removed' }, phones), { phoneId:null });
  assert.throws(() => normalizeParticipantPreview({ phoneId:'removed' }, phones, true), /from Devices/);
});

for (const mode of ['sync', 'capture', 'capture-transfer', 'calibration-arm', 'calibration']) {
  test(`${mode} never includes the participant device in camera operations`, async () => {
    const config = { phones:structuredClone(phones), participantPreview:{ phoneId:'cam-2' }, connectionMode:'usb', pcIp:'192.168.50.10',
      phaseStaggerMs:0, frameCount:1, frameRate:30, alignBeforeCapture:false };
    const calls = [];
    const service = new CameraScopeCaptureService({ root:process.cwd(), getConfig:() => config, log() {}, update() {}, stage() {} });
    service.runCommand = async () => assert.fail('Tests must not contact devices');
    for (const name of ['preflight', 'prepareCapturePipeline', 'sync', 'phaseAlign', 'restorePreviewPipeline', 'applyColorSettings']) {
      service[name] = async (_config, targets) => { calls.push({ name, ids:targets.map(p => p.id) }); return {}; };
    }
    service.captureSequence = async (_config, targets) => {
      calls.push({ name:'captureSequence', ids:targets.map(p => p.id) });
      return { metrics:{}, sessionMetadata:{ phones:targets } };
    };
    service.transferLatest = async () => ({});
    service.transfer = async (_config, metadata) => {
      calls.push({ name:'transfer', ids:metadata.phones.map(p => p.id) });
      return {};
    };
    await service.run(mode);
    assert(calls.length > 0);
    for (const call of calls) assert.deepEqual(call.ids, ['cam-1', 'cam-3'], call.name);
  });
}

test('participant window follows the selected live route and clears it for None', () => {
  const context = vm.createContext({ config:{ phones:structuredClone(phones), participantPreview:{ phoneId:'cam-2' } },
    participantPhone, isWireless, VIDEO_PORT_BASE:5004, META_PORT_BASE:6004,
    participantCaptureState:() => ({ state:'ready' }) });
  vm.runInContext(source('routeFor') + '\n' + source('participantPreviewState'), context);
  const selected = vm.runInContext('participantPreviewState([{ name:"cam-2", ready:true }])', context);
  assert.equal(selected.phoneId, 'cam-2');
  assert.equal(selected.ready, true);
  assert.match(selected.webrtcUrl, /\/cam-2\?/);
  context.config.participantPreview.phoneId = 'cam-3';
  assert.match(vm.runInContext('participantPreviewState([]).webrtcUrl', context), /\/cam-3\?/);
  context.config.participantPreview.phoneId = null;
  const empty = vm.runInContext('participantPreviewState([{ name:"cam-2", ready:true }])', context);
  assert.equal(empty.enabled, false);
  assert.equal(empty.ready, false);
  assert.equal(empty.webrtcUrl, null);
  assert.equal(empty.canWake, false);
});

test('AprilTag pose calibration receives only capture devices', () => {
  let started;
  const context = vm.createContext({ config:{ phones:structuredClone(phones), participantPreview:{ phoneId:'cam-2' } }, ROOT:'.',
    job:{ state:'idle' }, captureService:{ running:false }, calibrationJob:{ state:'idle' }, dynamic4dProcess:null,
    loadLatestCharucoSession:() => null, calibrationSessionRoot:() => 'calibration', calibrationPipeline:{ getProgress() {} },
    listIntrinsicProfiles:() => [{ id:'profile' }], createJob:() => ({}), selectedPhones,
    poseCalibration:{ running:false, completion:new Promise(() => {}), start:args => { started = args; return {}; } }
  });
  vm.runInContext(source('runPoseCalibration') + '\nrunPoseCalibration({ profileId:"profile" })', context);
  assert.deepEqual(Array.from(started.phones, p => p.id), ['cam-1', 'cam-3']);
});

test('preview wake uses the selected hardware identity and its discovered IP', async () => {
  const calls = [];
  const context = vm.createContext({ config:{ phones:structuredClone(phones), participantPreview:{ phoneId:'cam-2' } },
    participantPhone, isWireless, participantPreviewWakeBusy:false, adb() {},
    resolveWakePhones:async (_config, targets) => {
      assert.deepEqual(Array.from(targets, p => p.id), ['cam-2']);
      return [{ device:{ serial:'S2', transport:'S2', ip:'10.0.0.22' } }];
    },
    saveConfig:next => { context.config.phones = next.phones; },
    restartCameraScope:async (_adb, transport) => calls.push(transport),
    execFileAsync:async (_exe, args) => { assert.equal(args[args.indexOf('--host') + 1], '10.0.0.22'); },
    cameraScopeCli:() => 'cli.py', configureParticipantPreview:() => ({ name:'cam-2' }),
    readGatewayPaths:async () => [{ name:'cam-2', ready:true }], setTimeout:callback => callback()
  });
  vm.runInContext('async ' + source('wakeParticipantPreview'), context);
  const result = await vm.runInContext('wakeParticipantPreview()', context);
  assert.equal(result.phoneId, 'cam-2');
  assert.equal(result.ip, '10.0.0.22');
  assert.deepEqual(calls, ['S2']);
  assert.equal(context.participantPreviewWakeBusy, false);
  context.config.participantPreview.phoneId = null;
  await assert.rejects(vm.runInContext('wakeParticipantPreview()', context), /Select a participant preview device/);
  assert.deepEqual(calls, ['S2']);
});

function configContext() {
  const writes = [];
  const context = vm.createContext({ config:{ phones:structuredClone(phones), participantPreview:{ phoneId:null }, outputRoot:'captures' },
    ROOT:process.cwd(), CONFIG:'unused-config.json', DEFAULTS:{ phones, outputRoot:'captures' }, DEFAULT_COLOR_PROCESSING:{}, DEFAULT_CHARUCO:{},
    fs:{ mkdirSync() {}, writeFileSync:(_file, data) => writes.push(JSON.parse(data)) }, path,
    participantPhone, normalizeParticipantPreview, isUnityOutput:() => false, canWakePhones:() => false,
    validateConnection() {}, validatePhaseStaggerMs:() => 0, mergeColorProcessing:() => ({}), validateCharucoConfig:value => value,
    captureService:{ running:false }, job:{ state:'idle' }, calibrationJob:{ state:'idle' }, poseCalibration:{ running:false }, dynamic4dProcess:null,
    charucoAutoCapture:{ active:false }, configurationReviewBusy:false, participantPreviewWakeBusy:false, activeSession:null,
    loadLatestCharucoSession:() => context.activeSession
  });
  vm.runInContext(source('saveConfig'), context);
  return { context, writes, run:code => vm.runInContext(code, context) };
}

test('assignment persists without changing enabled flags and cannot change during a session', () => {
  const { context, writes, run } = configContext();
  run('saveConfig({ participantPreview:{ phoneId:"cam-2" } })');
  assert.equal(writes.at(-1).participantPreview.phoneId, 'cam-2');
  assert(writes.at(-1).phones.every(p => p.enabled));
  context.job.state = 'running';
  assert.throws(() => run('saveConfig({ participantPreview:{ phoneId:null } })'), /Finish the active/);
  assert.equal(writes.length, 1);
  context.job.state = 'idle';
  context.activeSession = { status:'collecting' };
  assert.throws(() => run('saveConfig({ participantPreview:{ phoneId:"cam-3" } })'), /ChArUco session/);
  context.activeSession = null;
  context.participantPreviewWakeBusy = true;
  assert.throws(() => run('saveConfig({ participantPreview:{ phoneId:null } })'), /Finish the active/);
  context.participantPreviewWakeBusy = false;
  run('saveConfig({ participantPreview:{ phoneId:null } })');
  assert.equal(writes.at(-1).participantPreview.phoneId, null);
});

test('dashboard excludes the assigned preview from counts, colors and pose coverage', () => {
  const app = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  const elements = new Map([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [`#${id}`, { value:'', textContent:'', innerHTML:'' }]));
  const context = vm.createContext({ window:{}, document:{ querySelector:key => elements.get(key), querySelectorAll:() => [] },
    localStorage:{ getItem:() => null }, setTimeout() {}, console });
  vm.runInContext(app.slice(0, app.lastIndexOf('\nboot().catch')), context);
  const run = code => vm.runInContext(code, context);
  run(`cfg = ${JSON.stringify({ phones, frameCount:2, frameRate:30, participantPreview:{ phoneId:'cam-2' } })}; job = { state:'idle' };`);
  run('renderCameras(); renderParticipantPreviewControls(); renderColorLeaderSelector();');
  assert.equal(run('selectedPhoneCount()'), 2);
  assert.match(elements.get('#cameraGrid').innerHTML, /data-phone-select="1" disabled/);
  assert.match(elements.get('#cameraGrid').innerHTML, /PREVIEW ONLY/);
  assert.doesNotMatch(elements.get('#colorLeader').innerHTML, /value="cam-2"/);
  assert.equal(elements.get('#participantPreviewDevice').value, 'cam-2');
  assert.equal(elements.get('#openParticipantPreviewBtn').disabled, false);
  run('cfg.participantPreview.phoneId = null; renderParticipantPreviewControls();');
  assert.equal(run('selectedPhoneCount()'), 3);
  assert.equal(elements.get('#openParticipantPreviewBtn').disabled, true);
  assert.equal(elements.get('#wakeParticipantPreviewBtn').disabled, true);
});
