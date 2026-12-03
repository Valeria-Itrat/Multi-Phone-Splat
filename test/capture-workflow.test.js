const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { isWireless } = require('../lib/camerascope-wireless');
const { participantPhone, normalizeParticipantPreview } = require('../lib/participant-preview');

const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const workflow = server.slice(server.indexOf('function runWorkflow('), server.indexOf('\nfunction dynamic4dRoot('));
const participantPreview = server.slice(server.indexOf('function configureParticipantPreview('), server.indexOf('\nasync function configurePhonesRepeated('));
const loadConfig = server.slice(server.indexOf('function loadConfig('), server.indexOf('\nfunction saveConfig('));
const colorCommands = server.slice(server.indexOf('async function colorCommandResults('), server.indexOf('\nasync function applyColorFleet('));

test('fleet color commands retry only failed wireless phones through USB', async () => {
  const targets = [{ id: 'cam-1', serial: 'S1' }, { id: 'cam-13', serial: 'S13' }, { id: 'cam-14', serial: 'S14' }];
  const usbCalls = [];
  const context = vm.createContext({
    targets, desired: { awbMode: 'OFF' }, DEFAULT_COLOR_PROCESSING: {}, config: {}, isWireless,
    applyColorProcessing: async () => targets.map((phone, index) => ({ ...phone, ok: index === 0, error: 'timeout' })),
    adbUdpCommand: async (serial, payload) => {
      usbCalls.push({ serial, payload });
      return { ok: true, state: { colorProcessing: payload.value } };
    },
    mergeColorProcessing: (_defaults, value) => value
  });
  const results = await vm.runInContext(`${colorCommands}; applyColorProcessingRobust(targets, desired)`, context);
  assert.deepEqual(usbCalls.map(call => call.serial), ['S13', 'S14']);
  assert.ok(usbCalls.every(call => call.payload.cmd === 'setColorProcessing'));
  assert.ok(results.every(result => result.ok));
  assert.deepEqual(Array.from(results, result => result.transport), ['wireless', 'usb', 'usb']);
});

test('server restart preserves discovered IPs, excluded cameras and the saved alignment setting', () => {
  const saved = { alignBeforeCapture: true, phones: [
    { id: 'cam-1', enabled: true, ip: 'old-address' },
    { id: 'cam-6', enabled: false },
    { id: 'cam-15', enabled: false },
    { id: 'cam-16', enabled: false }
  ] };
  const defaults = { phones: ['cam-1', 'cam-6', 'cam-15', 'cam-16', 'cam-new'].map(id => ({
    id, enabled: true, ip: `inventory-${id}`
  })) };
  const context = vm.createContext({
    CONFIG: 'test-config.json', DEFAULTS: defaults, DEFAULT_COLOR_PROCESSING: {}, DEFAULT_CHARUCO: {}, normalizeParticipantPreview,
    fs: { readFileSync: () => JSON.stringify(saved) },
    mergeColorProcessing: () => ({}), validateCharucoConfig: value => value
  });
  const loaded = vm.runInContext(`${loadConfig}; loadConfig()`, context);
  assert.deepEqual(Array.from(loaded.phones.filter(phone => phone.enabled), phone => phone.id), ['cam-1', 'cam-new']);
  assert.equal(loaded.phones[0].ip, 'old-address');
  assert.equal(loaded.alignBeforeCapture, true);
});

test('wireless restart keeps the phone IP entered for a portable network', () => {
  const context = vm.createContext({
    CONFIG: 'test-config.json', DEFAULTS: { phones: [{ id: 'cam-1', ip: 'lab-ip', serial: 'S1' }] },
    DEFAULT_COLOR_PROCESSING: {}, DEFAULT_CHARUCO: {}, normalizeParticipantPreview,
    fs: { readFileSync: () => JSON.stringify({ connectionMode: 'wireless',
      phones: [{ id: 'cam-1', ip: 'portable-ip', enabled: true }] }) },
    mergeColorProcessing: () => ({}), validateCharucoConfig: value => value
  });
  const loaded = vm.runInContext(`${loadConfig}; loadConfig()`, context);
  assert.equal(loaded.phones[0].ip, 'portable-ip');
  assert.equal(loaded.phones[0].serial, 'S1');
});

test('wireless color failure returns the network error without trying USB', async () => {
  const context = vm.createContext({
    config: { connectionMode: 'wireless' }, isWireless,
    targets: [{ id: 'cam-1', ip: 'phone', serial: 'S1' }], desired: {},
    applyColorProcessing: async () => [{ id: 'cam-1', ok: false, error: 'timeout' }],
    adbUdpCommand: async () => assert.fail('Wireless mode must never fall back to USB')
  });
  const result = await vm.runInContext(`${colorCommands}; applyColorProcessingRobust(targets, desired)`, context);
  assert.equal(result[0].ok, false);
  assert.equal(result[0].error, 'timeout');
});

for (const enabled of [true, false]) {
  test(`capture starts with participant preview ${enabled ? 'enabled' : 'disabled'}`, () => {
    const sent = [];
    const captures = [];
    const timers = [];
    let closed = false;
    const context = vm.createContext({
      Buffer,
      config: { pcIp: '192.168.50.191', phones: [{ id:'cam-1', ip:'192.168.50.101' }, { id:'cam-2', ip:'192.168.50.112' }],
        participantPreview: { phoneId:enabled ? 'cam-2' : null } },
      participantPhone,
      DEFAULTS: {},
      routeFor: index => ({ name:`cam-${index + 1}`, videoPort:5004 + index * 2, metadataPort:6004 + index * 2 }),
      captureService: {
        running: false,
        run(mode, overrides) { captures.push({ mode, overrides }); return new Promise(() => {}); }
      },
      createJob: mode => ({ state: 'running', mode }),
      dgram: { createSocket: () => ({
        send: (payload, port, host) => sent.push({ payload: JSON.parse(payload.toString()), port, host }),
        close: () => { closed = true; }
      }) },
      setTimeout: callback => timers.push(callback)
    });
    vm.runInContext(`let job = { state: 'idle' }; ${participantPreview}\n${workflow}`, context);

    assert.doesNotThrow(() => vm.runInContext("runWorkflow('capture-transfer')", context));
    assert.equal(captures.length, 1);
    assert.equal(captures[0].mode, 'capture-transfer');
    assert.equal(vm.runInContext('job.state', context), 'running');
    assert.equal(sent.length, enabled ? 1 : 0);
    if (enabled) {
      assert.deepEqual(sent[0], {
        host: '192.168.50.112', port: 5010,
        payload: { cmd: 'setUdp', host: '192.168.50.191', videoPort: 5006, metadataPort: 6006, streamEnabled: true }
      });
      timers.forEach(callback => callback());
      assert.equal(closed, true);
    }
  });
}
