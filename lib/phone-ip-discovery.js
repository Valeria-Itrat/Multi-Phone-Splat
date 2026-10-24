const { isIPv4 } = require('node:net');
const { wirelessAdbEnabled, resolveWirelessPhones } = require('./camerascope-adb');

// USB is used only to read identity and the Wi-Fi address, even in Wi-Fi mode.
// Discovery never starts cameras, changes debugging settings, or transfers files.
async function discoverPhoneIps(config, adb) {
  const phones = config.phones || [];
  const list = await adb(['devices', '-l']);
  const connected = new Set(list.split(/\r?\n/).map(line => line.trim().split(/\s+/))
    .filter(([, state]) => state === 'device').map(([serial]) => serial));
  const results = await Promise.all(phones.map(async phone => {
    if (!phone.serial || !connected.has(phone.serial)) return { phone };
    try {
      const serial = (await adb(['-s', phone.serial, 'shell', 'getprop', 'ro.serialno'])).trim();
      if (serial !== phone.serial) return { phone };
      const address = await adb(['-s', phone.serial, 'shell', 'ip', '-f', 'inet', 'addr', 'show', 'wlan0']);
      const ip = address.match(/inet\s+([\d.]+)/)?.[1];
      return isIPv4(ip || '') ? { phone, device: { serial, ip, transport: phone.serial, connection: 'usb' } } : { phone };
    } catch { return { phone }; }
  }));
  const missing = results.filter(result => !result.device).map(result => result.phone);
  if (missing.length && wirelessAdbEnabled(config)) {
    try {
      const wireless = await resolveWirelessPhones(config, missing, adb);
      for (const result of results) {
        if (!result.device) result.device = wireless.find(item => item.phone.id === result.phone.id)?.device;
      }
    } catch { /* Keep verified USB results if wireless discovery fails. */ }
  }
  return results;
}

async function resolveWakePhones(config, phones, adb) {
  const results = await discoverPhoneIps({ ...config, phones }, adb);
  return results.map(result => result.device ? result : { ...result,
    error: `${result.phone.name || result.phone.id}: ADB unavailable. Connect and authorize USB, or enable Wireless debugging and pair this PC.` });
}

class PhoneIpDiscovery {
  constructor({ getConfig, isBusy, save, adb }) {
    Object.assign(this, { getConfig, isBusy, save, adb });
    this.pending = null;
    this.state = { checkedAt: null, detected: 0, updated: 0, error: null };
  }

  refresh() {
    if (this.pending) return this.pending;
    if (this.isBusy()) return Promise.resolve(this.state);
    this.pending = this.scan().finally(() => { this.pending = null; });
    return this.pending;
  }

  async scan() {
    const snapshot = structuredClone(this.getConfig());
    try {
      const results = await discoverPhoneIps(snapshot, args => this.adb(snapshot, args));
      const current = this.getConfig();
      // A capture or config edit may have started while ADB was responding.
      if (this.isBusy() || current.connectionMode !== snapshot.connectionMode ||
          current.adbExecutable !== snapshot.adbExecutable || current.wirelessAdbEnabled !== snapshot.wirelessAdbEnabled) return this.state;
      let updated = 0;
      const phones = current.phones.map(phone => {
        const result = results.find(item => item.phone.id === phone.id && item.phone.serial === phone.serial);
        if (!result?.device || phone.ip !== result.phone.ip || phone.ip === result.device.ip) return phone;
        updated++;
        return { ...phone, ip: result.device.ip };
      });
      if (updated) this.save({ ...current, phones });
      this.state = { checkedAt: new Date().toISOString(), detected: results.filter(result => result.device).length, updated, error: null };
    } catch (error) {
      this.state = { ...this.state, error: error.message };
    }
    return this.state;
  }
}

module.exports = { discoverPhoneIps, resolveWakePhones, PhoneIpDiscovery };
