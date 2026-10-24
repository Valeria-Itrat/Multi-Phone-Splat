const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { canWakePhones, wirelessAdbEnabled, resolveWirelessPhones, restartCameraScope } = require('../lib/camerascope-adb');
const { CameraScopeCaptureService, selectedPhones } = require('../lib/camerascope-capture');
const { resolveWakePhones } = require('../lib/phone-ip-discovery');

function fixture() {
  const calls = [];
  const config = { connectionMode:'wireless', wirelessAdbEnabled:true, adbExecutable:'custom-adb',
    phones:[{ id:'cam-1', name:'CAM 01', serial:'S1', ip:'192.168.50.101' }] };
  const adb = async args => {
    calls.push(args);
    if (args[0] === 'mdns') return 'List of discovered mdns services\nadb-S1-token\t_adb-tls-connect._tcp\t10.0.0.31:37001\nadb-OTHER-token\t_adb-tls-connect._tcp\t10.0.0.40:37000';
    if (args[0] === 'connect') return 'connected';
    if (args[0] === 'devices') return 'List of devices attached\nS1\tdevice usb:1\n10.0.0.31:37001\tdevice model:Phone\n10.0.0.40:37000\tdevice\n10.0.0.50:37000\tunauthorized\n10.0.0.51:37000\toffline';
    if (args.includes('getprop')) return args[1] === '10.0.0.31:37001' ? 'S1\n' : 'OTHER\n';
    if (args.includes('inet')) return 'inet 10.0.0.31/24 brd 10.0.0.255 scope global wlan0';
    return 'Status: ok';
  };
  return { config, adb, calls };
}

test('Wi-Fi wake is opt-in and disabled mode makes no ADB calls', async () => {
  assert.equal(canWakePhones({}), true);
  assert.equal(canWakePhones({ connectionMode:'wireless' }), false);
  assert.equal(wirelessAdbEnabled({ connectionMode:'usb', wirelessAdbEnabled:true }), false);
  await assert.rejects(resolveWirelessPhones({ connectionMode:'wireless' }, [], () => assert.fail('Must not call ADB')), /Enable Wi-Fi/);
});

test('discovery follows hardware serial across a subnet change and ignores USB/unrelated services', async () => {
  const { config, adb, calls } = fixture();
  const [result] = await resolveWirelessPhones(config, config.phones, adb);
  assert.equal(result.device.transport, '10.0.0.31:37001');
  assert.equal(result.device.ip, '10.0.0.31');
  assert.equal(config.phones[0].serial, 'S1');
  assert.equal(config.phones[0].ip, '192.168.50.101');
  assert.deepEqual(calls.filter(args => args[0] === 'connect'), [['connect', '10.0.0.31:37001']]);
  assert.ok(!calls.some(args => args[0] === '-s' && ['S1', '10.0.0.50:37000', '10.0.0.51:37000'].includes(args[1])));
});

test('a different phone at the old IP cannot impersonate a camera', async () => {
  const { config, adb } = fixture();
  config.phones[0].serial = 'MISSING';
  config.phones[0].ip = '10.0.0.31';
  const [result] = await resolveWirelessPhones(config, config.phones, adb);
  assert.equal(result.device, undefined);
  assert.match(result.error, /pair this PC/);
});

test('a USB connection alone does not satisfy wireless wake', async () => {
  const { config } = fixture();
  const result = await resolveWirelessPhones(config, config.phones, async args => {
    if (args[0] === 'mdns') throw new Error('mDNS disabled');
    assert.deepEqual(args, ['devices', '-l']);
    return 'S1\tdevice model:Phone';
  });
  assert.match(result[0].error, /Wi-Fi ADB unavailable/);
});

test('an existing mDNS connection works when service discovery is unavailable', async () => {
  const { config, adb } = fixture();
  const [result] = await resolveWirelessPhones(config, config.phones, async args => {
    if (args[0] === 'mdns') throw new Error('Not supported');
    if (args[0] === 'devices') return 'adb-S1-token._adb-tls-connect._tcp\tdevice';
    if (args.includes('getprop')) return 'S1';
    return adb(args);
  });
  assert.equal(result.device.serial, 'S1');
});

test('restart targets the resolved transport and rejects activity launch errors', async () => {
  const calls = [];
  await assert.rejects(restartCameraScope(async args => {
    calls.push(args);
    return args.includes('start') ? 'Error type 3\nActivity does not exist' : '';
  }, '10.0.0.31:37001'), /Activity does not exist/);
  assert.ok(calls.every(args => args[0] === '-s' && args[1] === '10.0.0.31:37001'));
  assert.ok(calls.some(args => args.includes('KEYCODE_WAKEUP')));
});

test('capture discovers new addresses and wakes over Wi-Fi without replacing serials', async () => {
  const { config, adb, calls } = fixture();
  const service = new CameraScopeCaptureService({ root:process.cwd(), getConfig:() => config,
    log() {}, update() {}, stage() {}, discoverIps:true });
  service.runCommand = async (exe, args) => {
    assert.equal(exe, 'custom-adb');
    return { stdout:await adb(args) };
  };
  const phones = selectedPhones(config);
  await service.discoverPhoneIps(config, phones);
  assert.equal(config.phones[0].ip, '10.0.0.31');
  await service.wakePhones(config, phones);
  assert.equal(config.phones[0].serial, 'S1');
  assert.ok(calls.some(args => args.includes('start')));
  assert.ok(!calls.some(args => args[0] === '-s' && args[1] === 'S1' && args.includes('am')));
});

test('an IP change during preflight fails before any phone is restarted', async () => {
  const { config, adb, calls } = fixture();
  const service = new CameraScopeCaptureService({ root:process.cwd(), getConfig:() => config,
    log() {}, update() {}, stage() {} });
  service.runCommand = async (_exe, args) => ({ stdout:await adb(args) });
  await assert.rejects(service.wakePhones(config, config.phones), /IP changed/);
  assert.ok(!calls.some(args => args.includes('force-stop')));
});

test('dashboard Wi-Fi restart persists new IPs and reports every missing selected phone', async () => {
  const { config, adb, calls } = fixture();
  config.phones.push({ id:'cam-2', serial:'MISSING', ip:'192.168.50.102' });
  const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const restart = source.slice(source.indexOf('async function relaunchPhonesWireless('), source.indexOf('\nasync function wakeParticipantPreview('));
  let saved;
  const context = vm.createContext({ config, captureService:{ running:false }, job:{ state:'idle' },
    selectedPhones, resolveWakePhones, restartCameraScope,
    execFileAsync:async (exe, args) => { assert.equal(exe, 'custom-adb'); return { stdout:await adb(args) }; },
    saveConfig:next => { saved = JSON.parse(JSON.stringify(next)); },
    configurePhonesWireless:async phones => {
      assert.equal(phones[0].ip, '10.0.0.31');
      return [{ ok:true }];
    },
    setTimeout:callback => callback()
  });
  const result = await vm.runInContext(`${restart}; relaunchPhonesWireless()`, context);
  assert.equal(result.requested, 2);
  assert.equal(result.connected, 1);
  assert.equal(result.ok, 1);
  assert.equal(result.results.length, 2);
  assert.match(result.results[1].error, /ADB unavailable/);
  assert.equal(saved.phones[0].ip, '10.0.0.31');
  assert.equal(saved.phones[0].serial, 'S1');
  assert.ok(!calls.some(args => args.includes('pull')));
});

test('Wi-Fi settings explain pairing and enable the ADB path only when wake is on', () => {
  const source = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
  const render = source.slice(source.indexOf('function renderConnectionSettings('), source.indexOf('\nfunction settings('));
  const controls = Object.fromEntries(['connectionMode', 'wirelessAdbEnabled', 'wirelessTransferPort', 'adbExecutable', 'connectionHelp'].map(id => [`#${id}`, {}]));
  controls['#connectionMode'].value = 'wireless';
  const context = vm.createContext({ $:id => controls[id] });
  vm.runInContext(render, context);
  controls['#wirelessAdbEnabled'].value = 'false';
  vm.runInContext('renderConnectionSettings()', context);
  assert.equal(controls['#adbExecutable'].disabled, true);
  assert.match(controls['#connectionHelp'].textContent, /without Wireless debugging/);
  controls['#wirelessAdbEnabled'].value = 'true';
  vm.runInContext('renderConnectionSettings()', context);
  assert.equal(controls['#adbExecutable'].disabled, false);
  assert.match(controls['#connectionHelp'].textContent, /paired with this PC/);
});

test('preview restoration uses discovered run IPs after the network changes', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const restore = source.slice(source.indexOf('async function restorePreviewRoutes('), source.indexOf('\nasync function adb('));
  const sent = [];
  const context = vm.createContext({
    config:{ phones:[{ id:'cam-1', ip:'192.168.50.101' }], pcIp:'10.0.0.10' },
    Buffer, routeFor:() => ({ name:'cam-1', videoPort:5004, metadataPort:6004 }),
    readGatewayPaths:async () => [{ name:'cam-1', ready:true }], addLog() {},
    dgram:{ createSocket:() => ({ send:(_payload, _port, host) => sent.push(host), close() {} }) },
    setTimeout:callback => callback()
  });
  await vm.runInContext(`${restore}; restorePreviewRoutes([{ id:'cam-1', ip:'10.0.0.31' }])`, context);
  assert.deepEqual(sent, ['10.0.0.31']);
});
