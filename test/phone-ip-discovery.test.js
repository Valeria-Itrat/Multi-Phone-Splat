const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { discoverPhoneIps, resolveWakePhones, PhoneIpDiscovery } = require('../lib/phone-ip-discovery');

function fixture() {
  const config = { connectionMode: 'wireless', wirelessAdbEnabled: false, phones: [
    { id: 'cam-1', serial: 'S1', ip: '192.168.50.101', enabled: true },
    { id: 'cam-2', serial: 'S2', ip: '192.168.50.102', enabled: false }
  ] };
  const calls = [];
  const adb = async args => {
    calls.push(args);
    if (args[0] === 'devices') return 'S1\tdevice\nS2\tdevice\nOTHER\tdevice';
    if (args.includes('getprop')) return args[1];
    if (args.includes('inet')) return `inet 10.0.0.${args[1] === 'S1' ? '31' : '32'}/24 scope global wlan0`;
    assert.fail(`Unexpected command: ${args.join(' ')}`);
  };
  return { config, adb, calls };
}

test('USB discovery reads current Wi-Fi IPs even with Wireless debugging disabled and cameras deselected', async () => {
  const { config, adb, calls } = fixture();
  const results = await discoverPhoneIps(config, adb);
  assert.deepEqual(results.map(result => result.device.ip), ['10.0.0.31', '10.0.0.32']);
  assert.equal(config.phones[0].ip, '192.168.50.101');
  assert.ok(!calls.some(args => args.includes('OTHER') || args.includes('settings') || args.includes('am')));
});

test('wake resolves USB controls in Wi-Fi capture mode without requiring any Wi-Fi ADB service', async () => {
  const { config, adb, calls } = fixture();
  config.wirelessAdbEnabled = true;
  const [result] = await resolveWakePhones(config, [config.phones[0]], adb);
  assert.equal(result.device.transport, 'S1');
  assert.equal(result.device.ip, '10.0.0.31');
  assert.ok(!calls.some(args => ['mdns', 'connect'].includes(args[0])));
});

test('unverified, unauthorized and invalid addresses never replace the saved camera address', async () => {
  const { config, adb } = fixture();
  for (const failure of ['wrong-serial', 'invalid-ip', 'unauthorized', 'offline', 'command-failed']) {
    const results = await discoverPhoneIps(config, async args => {
      if (failure === 'unauthorized' || failure === 'offline') return `S1\t${failure}`;
      if (failure === 'wrong-serial' && args.includes('getprop')) return 'OTHER';
      if (failure === 'invalid-ip' && args.includes('inet')) return 'inet 999.1.1.1/24';
      if (failure === 'command-failed' && args.includes('inet')) throw new Error('disconnected');
      return adb(args);
    });
    assert.ok(results.every(result => !result.device), failure);
  }
});

test('refresh deduplicates scans, persists only changes and keeps selection and manual edits', async () => {
  const { config, adb } = fixture();
  let current = config;
  let release;
  let saves = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const discovery = new PhoneIpDiscovery({ getConfig: () => current, isBusy: () => false,
    save: next => { saves++; current = next; }, adb: async (_snapshot, args) => { await gate; return adb(args); } });
  const first = discovery.refresh();
  assert.equal(first, discovery.refresh());
  current.phones[0].ip = '10.0.0.99';
  release();
  await first;
  assert.equal(current.phones[0].ip, '10.0.0.99');
  assert.equal(current.phones[1].ip, '10.0.0.32');
  assert.equal(current.phones[1].enabled, false);
  assert.equal(saves, 1);
  await discovery.refresh();
  assert.equal(current.phones[0].ip, '10.0.0.31');
  assert.equal(saves, 2);
  await discovery.refresh();
  assert.equal(saves, 2);
});

test('refresh does not change addresses if a workflow starts while ADB is responding', async () => {
  const { config, adb, calls } = fixture();
  let busy = true;
  const discovery = new PhoneIpDiscovery({ getConfig: () => config, isBusy: () => busy,
    save: () => assert.fail('Cannot change IPs during capture'),
    adb: async (_snapshot, args) => { busy = true; return adb(args); } });
  await discovery.refresh();
  assert.equal(calls.length, 0);
  busy = false;
  await discovery.refresh();
  assert.equal(config.phones[0].ip, '192.168.50.101');
});

test('dashboard updates IP labels without replacing previews or unsaved IP edits', () => {
  const source = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
  const fn = source.slice(source.indexOf('function syncPhoneIps('), source.indexOf('\nasync function pollGateway('));
  const { config } = fixture();
  const inputs = [
    { value: config.phones[0].ip, defaultValue: config.phones[0].ip },
    { value: 'manual-address', defaultValue: config.phones[1].ip }
  ];
  const labels = [{}, {}];
  const context = vm.createContext({ cfg: config, document: { activeElement: null },
    $: selector => {
      const index = Number(selector.match(/(?:data-camera|data-i)="(\d+)"/)[1]);
      if (selector.includes('cam-bottom')) return labels[index];
      return selector.includes('data-p="ip"') ? inputs[index] : { value: config.phones[index].serial };
    }, phones: config.phones.map((phone, i) => ({ ...phone, ip: `10.0.0.${31 + i}` })) });
  vm.runInContext(`${fn}; syncPhoneIps(phones)`, context);
  assert.equal(inputs[0].value, '10.0.0.31');
  assert.equal(inputs[1].value, 'manual-address');
  assert.equal(labels[1].textContent, '10.0.0.32');
  assert.equal(config.phones[1].enabled, false);
});
