const dgram = require('dgram');

const DEFAULT_COLOR_PROCESSING = Object.freeze({
  awbMode: 'OFF',
  awbLock: false,
  whiteBalanceGains: [2, 1, 1, 2],
  colorCorrectionMode: 'TRANSFORM_MATRIX',
  colorCorrectionTransform: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  tonemapMode: 'CONTRAST_CURVE',
  tonemapCurveRed: [0, 0, 1, 1],
  tonemapCurveGreen: [0, 0, 1, 1],
  tonemapCurveBlue: [0, 0, 1, 1],
  tonemapGamma: 1,
  tonemapPreset: 'SRGB',
  noiseReductionMode: 'OFF',
  edgeMode: 'OFF',
  hotPixelMode: 'OFF',
  shadingMode: 'OFF'
});

const MODE_VALUES = Object.freeze({
  awbMode: ['OFF', 'AUTO', 'INCANDESCENT', 'FLUORESCENT', 'WARM_FLUORESCENT', 'DAYLIGHT', 'CLOUDY_DAYLIGHT', 'TWILIGHT', 'SHADE'],
  colorCorrectionMode: ['TRANSFORM_MATRIX', 'FAST', 'HIGH_QUALITY'],
  tonemapMode: ['CONTRAST_CURVE', 'FAST', 'HIGH_QUALITY', 'GAMMA_VALUE', 'PRESET_CURVE'],
  tonemapPreset: ['SRGB', 'REC709'],
  noiseReductionMode: ['OFF', 'FAST', 'HIGH_QUALITY', 'MINIMAL', 'ZERO_SHUTTER_LAG'],
  edgeMode: ['OFF', 'FAST', 'HIGH_QUALITY', 'ZERO_SHUTTER_LAG'],
  hotPixelMode: ['OFF', 'FAST', 'HIGH_QUALITY'],
  shadingMode: ['OFF', 'FAST', 'HIGH_QUALITY']
});

const ARRAY_RULES = Object.freeze({
  whiteBalanceGains: { length: 4, min: 0, max: 16 },
  colorCorrectionTransform: { length: 9, min: -100, max: 100 }
});

const CURVE_FIELDS = new Set(['tonemapCurveRed', 'tonemapCurveGreen', 'tonemapCurveBlue']);
const COLOR_FIELDS = Object.freeze(Object.keys(DEFAULT_COLOR_PROCESSING));

function cloneColorProcessing(value = DEFAULT_COLOR_PROCESSING) {
  return Object.fromEntries(COLOR_FIELDS.map(field => [field, Array.isArray(value[field]) ? [...value[field]] : value[field]]));
}

function numberArray(value, field, rule) {
  if (!Array.isArray(value) || value.length !== rule.length) throw new Error(`${field} must contain exactly ${rule.length} values`);
  return value.map((item, index) => {
    const number = Number(item);
    if (!Number.isFinite(number) || number < rule.min || number > rule.max) {
      throw new Error(`${field}[${index}] must be between ${rule.min} and ${rule.max}`);
    }
    return number;
  });
}

function tonemapCurve(value, field) {
  if (!Array.isArray(value) || value.length < 4 || value.length % 2 !== 0) {
    throw new Error(`${field} must contain at least two x,y point pairs`);
  }
  const curve = value.map((item, index) => {
    const number = Number(item);
    if (!Number.isFinite(number) || number < 0 || number > 1) throw new Error(`${field}[${index}] must be between 0 and 1`);
    return number;
  });
  if (curve[0] !== 0) throw new Error(`${field} must start at x=0`);
  if (curve[curve.length - 2] !== 1) throw new Error(`${field} must end at x=1`);
  for (let index = 2; index < curve.length; index += 2) {
    if (curve[index] <= curve[index - 2]) throw new Error(`${field} x values must increase strictly`);
  }
  return curve;
}

function validateColorPatch(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Color processing settings must be an object');
  const unknown = Object.keys(value).filter(field => !COLOR_FIELDS.includes(field));
  if (unknown.length) throw new Error(`Unknown color processing field: ${unknown.join(', ')}`);
  const patch = {};
  for (const [field, raw] of Object.entries(value)) {
    if (MODE_VALUES[field]) {
      const mode = String(raw).toUpperCase();
      if (!MODE_VALUES[field].includes(mode)) throw new Error(`${field} must be one of: ${MODE_VALUES[field].join(', ')}`);
      patch[field] = mode;
    } else if (ARRAY_RULES[field]) {
      patch[field] = numberArray(raw, field, ARRAY_RULES[field]);
    } else if (CURVE_FIELDS.has(field)) {
      patch[field] = tonemapCurve(raw, field);
    } else if (field === 'tonemapGamma') {
      const gamma = Number(raw);
      if (!Number.isFinite(gamma) || gamma < 1 || gamma > 5) throw new Error('tonemapGamma must be between 1 and 5');
      patch[field] = gamma;
    } else if (field === 'awbLock') {
      if (typeof raw !== 'boolean') throw new Error('awbLock must be a boolean');
      patch[field] = raw;
    }
  }
  return patch;
}

function mergeColorProcessing(base = DEFAULT_COLOR_PROCESSING, patch = {}) {
  const safeBase = {};
  for (const field of COLOR_FIELDS) safeBase[field] = base?.[field] ?? DEFAULT_COLOR_PROCESSING[field];
  return cloneColorProcessing({ ...safeBase, ...validateColorPatch(patch) });
}

function sendUdpCommand(host, payload, options = {}) {
  const port = Number(options.port || 5010);
  const timeoutMs = Number(options.timeoutMs || 3000);
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.close();
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error(`${host}: CameraScope color command timed out`)), timeoutMs);
    socket.once('error', error => finish(new Error(`${host}: ${error.message}`)));
    socket.once('message', message => {
      try {
        const response = JSON.parse(message.toString('utf8'));
        if (response.ok === false) throw new Error(response.error || 'CameraScope rejected the color command');
        finish(null, response);
      } catch (error) {
        finish(new Error(`${host}: ${error.message}`));
      }
    });
    const data = Buffer.from(JSON.stringify(payload));
    socket.send(data, port, host, error => { if (error) finish(new Error(`${host}: ${error.message}`)); });
  });
}

async function phoneCommand(phone, payload, options) {
  try {
    const response = await sendUdpCommand(phone.ip, payload, options);
    const colorProcessing = response.state?.colorProcessing ? mergeColorProcessing(DEFAULT_COLOR_PROCESSING, response.state.colorProcessing) : null;
    return { id: phone.id, name: phone.name, ip: phone.ip, ok: true, colorProcessing };
  } catch (error) {
    return { id: phone.id, name: phone.name, ip: phone.ip, ok: false, error: error.message };
  }
}

function readColorProcessing(phones, options) {
  return Promise.all(phones.map(phone => phoneCommand(phone, { cmd: 'getState' }, options)));
}

function applyColorProcessing(phones, value, options) {
  const patch = validateColorPatch(value);
  return Promise.all(phones.map(phone => phoneCommand(phone, { cmd: 'setColorProcessing', value: patch }, options)));
}

function resetColorProcessing(phones, options) {
  return Promise.all(phones.map(phone => phoneCommand(phone, { cmd: 'resetColorProcessing' }, options)));
}

async function autoColorSnapshot(phone, timeoutMs = 8000, options = {}) {
  const convergenceTimeoutMs = Math.min(30000, Math.max(1000, Number(timeoutMs) || 8000));
  const response = await sendUdpCommand(
    phone.ip,
    { cmd: 'autoColorSnapshot', timeoutMs: convergenceTimeoutMs },
    { ...options, timeoutMs: Math.max(Number(options.timeoutMs) || 0, convergenceTimeoutMs + 2000) }
  );
  if (!response.snapshot) throw new Error(`${phone.ip}: CameraScope returned no automatic color snapshot`);
  const snapshot = mergeColorProcessing(DEFAULT_COLOR_PROCESSING, response.snapshot);
  return {
    leader: { id: phone.id, name: phone.name, ip: phone.ip },
    snapshot,
    elapsedMs: Number(response.elapsedMs) || 0,
    captureWasRunning: Boolean(response.captureWasRunning),
    convergedFrame: response.convergedFrame || null,
    lockedFrame: response.lockedFrame || null
  };
}

function colorProcessingMatches(left, right) {
  if (!left || !right) return false;
  return COLOR_FIELDS.every(field => JSON.stringify(left[field]) === JSON.stringify(right[field]));
}

function summarizeColorProcessing(results) {
  const online = results.filter(result => result.ok && result.colorProcessing);
  const mixedFields = [];
  const consensus = {};
  for (const field of COLOR_FIELDS) {
    const values = online.map(result => JSON.stringify(result.colorProcessing[field]));
    if (!values.length) {
      consensus[field] = null;
    } else if (values.every(value => value === values[0])) {
      consensus[field] = Array.isArray(online[0].colorProcessing[field]) ? [...online[0].colorProcessing[field]] : online[0].colorProcessing[field];
    } else {
      consensus[field] = null;
      mixedFields.push(field);
    }
  }
  return { total: results.length, online: online.length, failed: results.length - online.length, mixedFields, consensus };
}

module.exports = {
  COLOR_FIELDS,
  DEFAULT_COLOR_PROCESSING,
  MODE_VALUES,
  applyColorProcessing,
  autoColorSnapshot,
  cloneColorProcessing,
  colorProcessingMatches,
  mergeColorProcessing,
  readColorProcessing,
  resetColorProcessing,
  sendUdpCommand,
  summarizeColorProcessing,
  validateColorPatch
};
