const { isIPv4 } = require('node:net');

const wirelessAdbEnabled = config => config.connectionMode === 'wireless' && config.wirelessAdbEnabled === true;
const canWakePhones = config => config.connectionMode !== 'wireless' || wirelessAdbEnabled(config);
const isNetworkTransport = serial => /:\d+$/.test(serial) || /\._adb(?:-tls-connect)?\._tcp\.?$/.test(serial);

// Keep the hardware serial as the camera identity. An IP address or an mDNS
// transport name is temporary and must never replace the calibration identity.
async function resolveWirelessPhones(config, phones, adb) {
  if (!wirelessAdbEnabled(config)) throw new Error('Enable Wi-Fi wake/restart in System Settings first');
  const serials = new Set(phones.map(phone => String(phone.serial || '').trim()).filter(Boolean));
  if (!serials.size) return phones.map(phone => ({ phone, error: 'Hardware ADB serial is required in Devices' }));

  // Only connect services whose advertised serial belongs to the selected rig.
  // ADB still requires the phone to have been paired with this PC beforehand.
  try {
    const services = await adb(['mdns', 'services']);
    const endpoints = new Set();
    for (const line of services.split(/\r?\n/)) {
      const match = line.trim().match(/^(\S+)\s+_adb-tls-connect\._tcp\.?\s+([\d.]+):(\d+)$/);
      if (!match || !isIPv4(match[2]) || Number(match[3]) < 1 || Number(match[3]) > 65535) continue;
      if ([...serials].some(serial => match[1].startsWith(`adb-${serial}-`))) endpoints.add(`${match[2]}:${match[3]}`);
    }
    await Promise.all([...endpoints].map(endpoint => adb(['connect', endpoint]).catch(() => {})));
  } catch { /* Existing ADB connections also work on networks without mDNS. */ }

  const list = await adb(['devices', '-l']);
  const transports = [...new Set(list.split(/\r?\n/).map(line => line.trim().split(/\s+/))
    .filter(([serial, state]) => state === 'device' && isNetworkTransport(serial)).map(([serial]) => serial))];
  const devices = (await Promise.all(transports.map(async transport => {
    try {
      const serial = (await adb(['-s', transport, 'shell', 'getprop', 'ro.serialno'])).trim();
      if (!serials.has(serial)) return null;
      const address = await adb(['-s', transport, 'shell', 'ip', '-f', 'inet', 'addr', 'show', 'wlan0']);
      const ip = (address.match(/inet\s+([\d.]+)/) || [])[1];
      return isIPv4(ip || '') ? { serial, transport, ip } : null;
    } catch { return null; }
  }))).filter(Boolean);
  return phones.map(phone => {
    const serial = String(phone.serial || '').trim();
    const device = devices.find(item => item.serial === serial);
    return device ? { phone, device } : { phone, error: serial
      ? `${phone.name || phone.id || serial}: Wi-Fi ADB unavailable. Enable Wireless debugging, pair this PC, and check the network. If mDNS is blocked, use adb connect IP:PORT.`
      : 'Hardware ADB serial is required in Devices' };
  });
}

async function restartCameraScope(adb, transport) {
  await adb(['-s', transport, 'shell', 'input', 'keyevent', 'KEYCODE_WAKEUP']);
  // Android still requires the user to unlock a secure PIN/password keyguard.
  await adb(['-s', transport, 'shell', 'wm', 'dismiss-keyguard']);
  await adb(['-s', transport, 'shell', 'am', 'force-stop', 'com.explab.camera']);
  const result = await adb(['-s', transport, 'shell', 'am', 'start', '-W', '-n', 'com.explab.camera/.MainActivity'], 15000);
  if (/Error:|Error type|Exception/i.test(result)) throw new Error(result.trim());
}

module.exports = { canWakePhones, wirelessAdbEnabled, resolveWirelessPhones, restartCameraScope };
