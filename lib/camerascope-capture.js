const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { DEFAULT_COLOR_PROCESSING, applyColorProcessing, mergeColorProcessing } = require('./camerascope-color');

const CAMERASCOPE_TRANSFER_DIR = '/storage/emulated/0/Android/data/com.explab.camera/files/CameraScope/transfer';

const CAPTURE_STAGES = [
  'preflight',
  'clock_sync',
  'phase_alignment',
  'capture',
  'processing',
  'transfer',
  'reconstruct',
  'complete'
];

function safeToken(value, fallback = 'capture') {
  const token = String(value || '').trim().replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return token || fallback;
}

function percentile(values, fraction) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.max(0, Math.ceil(sorted.length * fraction) - 1);
  return sorted[index];
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

function parseCliJson(stdout) {
  const text = String(stdout || '').trim().replace(/^\uFEFF/, '');
  if (!text) throw new Error('CameraScope returned no JSON output');
  try {
    return JSON.parse(text);
  } catch {}
  for (let index = text.lastIndexOf('{'); index >= 0; index = text.lastIndexOf('{', index - 1)) {
    try {
      return JSON.parse(text.slice(index));
    } catch {}
  }
  throw new Error('CameraScope output did not end with a valid JSON report');
}

function selectedPhones(config) {
  return (Array.isArray(config.phones) ? config.phones : [])
    .filter(phone => phone && phone.enabled !== false && String(phone.ip || '').trim())
    .map(phone => ({ ...phone, ip: String(phone.ip).trim(), serial: String(phone.serial || '').trim() }));
}

function stableCameraId(phone) {
  return safeToken(phone.id || phone.serial || phone.name || phone.ip, 'camera').toLowerCase();
}

function transferFileName(phone, frame, sequenceIndex) {
  const extension = path.extname(frame.fileName || frame.file || '').toLowerCase() || '.jpg';
  return `${stableCameraId(phone)}-${String(sequenceIndex).padStart(6, '0')}${extension}`;
}

function buildSyncArgs(cameraScopeCli, phones, config) {
  return [
    cameraScopeCli,
    'sync-many',
    '--hosts',
    ...phones.map(phone => phone.ip),
    '--count',
    String(Number(config.syncSamples) || 30),
    '--jobs',
    String(phones.length)
  ];
}

function buildPhaseAlignArgs(cameraScopeCli, phones) {
  return [
    cameraScopeCli,
    'phase-align',
    '--hosts',
    ...phones.map(phone => phone.ip),
    '--jobs',
    String(phones.length),
    '--anchor-delay-ms',
    '5000',
    '--iterations',
    '5',
    '--tolerance-ms',
    '1'
  ];
}

function buildCaptureSequenceArgs(cameraScopeCli, phones, config) {
  const frameCount = Math.max(1, Math.min(300, Number(config.frameCount) || 90));
  const quality = Math.max(1, Math.min(100, Number(config.jpegQuality) || 90));
  const args = [
    cameraScopeCli,
    'capture-sequence',
    '--hosts',
    ...phones.map(phone => phone.ip),
    '--jobs',
    String(phones.length),
    '--frame-count',
    String(frameCount),
    '--jpeg-quality',
    String(quality),
    '--completion-timeout',
    String(Math.max(60, Math.ceil(frameCount / 30) + 40)),
    '--prefix',
    safeToken(config.sessionPrefix, 'multi-phone-splat')
  ];
  if (config.alignBeforeCapture !== false) args.push('--align-first');
  if (config.skipCapturePreparation === true) args.push('--skip-prepare');
  if (Number.isFinite(Number(config.captureTargetLeaderNs))) {
    args.push('--target-leader-ns', String(Math.round(Number(config.captureTargetLeaderNs))));
  }
  if (config.captureDelayMs != null) args.push('--delay-ms', String(Math.max(250, Number(config.captureDelayMs) || 500)));
  return args;
}

function buildPhotometricJpegArgs(cameraScopeCli, phone, config) {
  const prefix = safeToken(config.sessionPrefix, 'colorchecker');
  return [
    cameraScopeCli,
    '--host', phone.ip,
    '--timeout', '12',
    '--completion-timeout', '20',
    'jpg',
    '--skip-setup',
    '--prefix', prefix,
    '--request-id', `${prefix}-${stableCameraId(phone)}`,
    '--file-name', `${prefix}-${stableCameraId(phone)}.jpg`
  ];
}

function photometricFrameFromCli(stdout, actualLeaderNs) {
  const line = String(stdout || '').split(/\r?\n/).find(value => /^JPG:/i.test(value.trim()));
  const fileName = line?.match(/\bfile=([^\s]+)/i)?.[1];
  if (!fileName) throw new Error('CameraScope JPEG capture did not return a saved file');
  return {
    sequenceIndex: 0,
    event: 'sequenceFrameSaved',
    ok: true,
    actualLeaderNs,
    file: `${CAMERASCOPE_TRANSFER_DIR}/${fileName}`,
    fileName,
    sizeBytes: Number(line.match(/\bbytes=(\d+)/i)?.[1]) || null
  };
}

function observedIntervalNs(frames) {
  const saved = frames
    .filter(frame => frame.event === 'sequenceFrameSaved' && frame.actualLeaderNs != null)
    .sort((a, b) => Number(a.sequenceIndex) - Number(b.sequenceIndex));
  const intervals = [];
  for (let index = 1; index < saved.length; index += 1) {
    const sequenceDelta = Number(saved[index].sequenceIndex) - Number(saved[index - 1].sequenceIndex);
    const timeDelta = Number(saved[index].actualLeaderNs) - Number(saved[index - 1].actualLeaderNs);
    if (sequenceDelta > 0 && Number.isFinite(timeDelta)) intervals.push(Math.round(timeDelta / sequenceDelta));
  }
  return median(intervals);
}

function analyseCaptureReport(report, phones = []) {
  const results = Array.isArray(report.results) ? report.results : [];
  const frameCount = Number(report.frameCount) || 0;
  const phoneByIp = new Map(phones.map(phone => [phone.ip, phone]));
  const perPhone = results.map(result => {
    const frames = Array.isArray(result.frames) ? result.frames : [];
    const saved = frames.filter(frame => frame.event === 'sequenceFrameSaved').length;
    const dropped = frames.filter(frame => frame.event === 'sequenceFrameDropped').length;
    return {
      host: result.host,
      serial: phoneByIp.get(result.host)?.serial || null,
      ok: Boolean(result.ok),
      saved,
      dropped,
      recorded: frames.length,
      expected: frameCount,
      observedIntervalNs: observedIntervalNs(frames),
      error: result.error || result.complete?.error || null
    };
  });
  const spans = [];
  for (let sequenceIndex = 0; sequenceIndex < frameCount; sequenceIndex += 1) {
    const leaders = results.flatMap(result => {
      const frame = (Array.isArray(result.frames) ? result.frames : []).find(item =>
        Number(item.sequenceIndex) === sequenceIndex &&
        item.event === 'sequenceFrameSaved' &&
        item.actualLeaderNs != null
      );
      return frame ? [Number(frame.actualLeaderNs)] : [];
    }).filter(Number.isFinite);
    if (leaders.length >= 2) spans.push(Math.max(...leaders) - Math.min(...leaders));
  }
  const saved = perPhone.reduce((sum, phone) => sum + phone.saved, 0);
  const dropped = perPhone.reduce((sum, phone) => sum + phone.dropped, 0);
  return {
    targetLeaderNs: report.targetLeaderNs ?? null,
    frameCount,
    phoneCount: phones.length || results.length,
    expectedFrames: frameCount * (phones.length || results.length),
    savedFrames: saved,
    droppedFrames: dropped,
    intervalNs: report.intervalNs ?? null,
    intervalSource: report.intervalSource ?? null,
    phaseAlignment: report.phaseAlignment ?? null,
    perPhone,
    crossPhoneSpan: {
      groups: spans.length,
      medianNs: median(spans),
      p95Ns: percentile(spans, 0.95),
      maxNs: spans.length ? Math.max(...spans) : null
    }
  };
}

function validateCaptureReport(report, phones, options = {}) {
  const results = Array.isArray(report.results) ? report.results : [];
  const frameCount = Number(report.frameCount) || 0;
  const byHost = new Map(results.map(result => [result.host, result]));
  const failures = [];
  const warnings = [];
  let totalSaved = 0;
  for (const phone of phones) {
    const result = byHost.get(phone.ip);
    if (!result) {
      failures.push(`${phone.ip}: no result returned`);
      continue;
    }
    const frames = Array.isArray(result.frames) ? result.frames : [];
    const saved = frames.filter(frame => frame.event === 'sequenceFrameSaved').length;
    const dropped = frames.filter(frame => frame.event === 'sequenceFrameDropped').length;
    totalSaved += saved;
    if (result.error) failures.push(`${phone.ip}: ${result.error}`);
    else if (!saved && options.allowPartialPhones === true) warnings.push(`${phone.ip}: no frame saved for this pose; camera omitted`);
    else if (frameCount && frames.length !== frameCount) failures.push(`${phone.ip}: incomplete sequence (${frames.length}/${frameCount} reported)`);
    else if (!saved) failures.push(`${phone.ip}: no frames saved`);
    else if (!result.ok && !dropped) failures.push(`${phone.ip}: ${result.complete?.error || 'capture failed'}`);
    else if (dropped) warnings.push(`${phone.ip}: ${dropped} frame${dropped === 1 ? '' : 's'} dropped; ${saved}/${frameCount} remain usable`);
  }
  if (options.allowPartialPhones === true && !totalSaved) failures.push('no usable frames were saved by the array');
  if (failures.length) throw new Error(`CameraScope capture failed on ${failures.join('; ')}`);
  return warnings;
}

function classifyPhoneError(phone, errorText) {
  const text = String(errorText || '');
  if (/CAMERA_DISABLED/i.test(text)) return `${phone.ip}: camera access is disabled`;
  if (/timed out|timeout/i.test(text)) return `${phone.ip}: unreachable, sleeping/locked, or CameraScope is not running`;
  if (/ECONNREFUSED|No route|unreachable/i.test(text)) return `${phone.ip}: unreachable on the CameraScope network`;
  return `${phone.ip}: ${text.split(/\r?\n/).filter(Boolean).slice(-1)[0] || 'preflight failed'}`;
}

function isWithin(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function resolveOutputRoot(root, configured) {
  const output = path.resolve(root, configured || 'captures\\multi-phone-splat');
  if (!isWithin(root, output)) throw new Error('Output folder must remain inside the Multi-Phone-Splat workspace');
  return output;
}

function savedReportJsonPath(report, root) {
  const saved = report.savedTo;
  const value = saved && typeof saved === 'object' ? saved.json : saved;
  return value ? path.resolve(root, value) : null;
}

function createSessionId(prefix, now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return `${safeToken(prefix, 'capture')}-${stamp}`;
}

function groupLeaderForIndex(report, sequenceIndex) {
  const leaders = (Array.isArray(report.results) ? report.results : []).flatMap(result => {
    const frame = (Array.isArray(result.frames) ? result.frames : []).find(item =>
      Number(item.sequenceIndex) === sequenceIndex && item.event === 'sequenceFrameSaved' && item.actualLeaderNs != null
    );
    return frame ? [Number(frame.actualLeaderNs)] : [];
  }).filter(Number.isFinite);
  if (leaders.length) return median(leaders);
  return Number(report.targetLeaderNs) + Number(report.intervalNs) * sequenceIndex;
}

class CameraScopeCaptureService {
  constructor({ root, getConfig, log, update, stage, discoverIps = false }) {
    this.root = root;
    this.getConfig = getConfig;
    this.log = log;
    this.update = update;
    this.stage = stage;
    this.discoverIps = discoverIps;
    this.children = new Set();
    this.cancelled = false;
    this.hostLocks = new Set();
  }

  get running() {
    return this.hostLocks.size > 0 || this.children.size > 0;
  }

  async cancel() {
    this.cancelled = true;
    await Promise.all([...this.children].map(child => new Promise(resolve => {
      if (!child.pid) return resolve();
      if (process.platform !== 'win32') {
        try { child.kill('SIGTERM'); } catch {}
        return resolve();
      }
      try {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true });
        killer.once('error', () => {
          try { child.kill(); } catch {}
          resolve();
        });
        killer.once('close', () => resolve());
      } catch {
        try { child.kill(); } catch {}
        resolve();
      }
    })));
  }

  async run(mode, overrides = {}) {
    const config = { ...JSON.parse(JSON.stringify(this.getConfig())), ...overrides };
    const phones = selectedPhones(config);
    if (!phones.length && mode !== 'compute') throw new Error('Select at least one phone');
    if (this.discoverIps && phones.some(phone => phone.serial)) await this.discoverPhoneIps(config, phones);
    const conflicts = phones.filter(phone => this.hostLocks.has(phone.ip));
    if (conflicts.length) throw new Error(`Phones already controlled by another session: ${conflicts.map(phone => phone.ip).join(', ')}`);
    phones.forEach(phone => this.hostLocks.add(phone.ip));
    this.cancelled = false;
    try {
      if (mode === 'compute') return await this.compute(config);
      if (mode === 'transfer') return await this.transferLatest(config);
      if (mode === 'calibration-disarm') {
        await this.restorePreviewPipeline(config, phones);
        this.stage('complete', 'Calibration array released', 100);
        return { phones };
      }
      if (mode === 'calibration-transfer' || mode === 'photometric-transfer') {
        await this.preflight(config, phones, true);
        let transfers;
        try {
          transfers = await this.transferStoredCaptures(config, overrides.captureSessions || []);
        } finally {
          await this.restorePreviewPipeline(config, phones);
        }
        this.stage('complete', mode === 'photometric-transfer' ? 'ColorChecker images transferred' : 'Calibration images transferred', 100);
        return { phones, transfers };
      }
      if (mode === 'calibration-arm') {
        await this.preflight(config, phones, true);
        const syncReport = await this.sync(config, phones);
        this.stage('complete', 'Calibration session ready with previews active', 100);
        return { phones, syncReport };
      }
      if (mode === 'photometric-arm') {
        await this.preflight(config, phones, true);
        this.stage('complete', 'ColorChecker session ready with previews active', 100);
        return { phones };
      }
      if (mode === 'calibration') {
        await this.prepareCapturePipeline(config, phones);
        try {
          const alignment = await this.phaseAlign(config, phones);
          const capture = await this.captureSequence({
            ...config,
            alignBeforeCapture: false,
            skipCapturePreparation: true,
            allowPartialPhones: true,
            captureTargetLeaderNs: alignment.targetLeaderTimestampNs
          }, phones);
          this.stage('complete', 'Calibration pose saved; restoring previews', 96);
          return capture;
        } finally {
          await this.restorePreviewPipeline(config, phones, true);
        }
      }
      if (mode === 'photometric') {
        const capture = await this.capturePhotometricJpegs(config, phones);
        this.stage('complete', 'ColorChecker sample saved; previews remain active', 96);
        return capture;
      }
      await this.preflight(config, phones, mode === 'full');
      if (mode === 'apply') {
        await this.applySettings(config, phones);
        this.stage('complete', 'Configuration applied', 100);
        return { phones };
      }
      if (mode === 'capture' || mode === 'capture-transfer' || mode === 'full' || mode === 'calibration') {
        await this.prepareCapturePipeline(config, phones);
      }
      const syncReport = await this.sync(config, phones);
      if (mode === 'sync') {
        this.stage('complete', 'Clock synchronization complete', 100);
        return { phones, syncReport };
      }
      if ((config.captureKind || 'yuv-jpeg') !== 'yuv-jpeg') {
        throw new Error('Phase-aligned capture sequences currently support synchronized YUV JPEG only');
      }
      let capture;
      try {
        capture = await this.captureSequence(config, phones);
      } finally {
        await this.restorePreviewPipeline(config, phones);
      }
      if (mode === 'capture') {
        this.stage('complete', 'Phase-aligned capture complete', 100);
        return capture;
      }
      const transferred = await this.transfer(config, capture.sessionMetadata, capture.report);
      if (mode === 'full') {
        await this.compute(config);
      }
      this.stage('complete', mode === 'full' ? 'Full workflow complete' : mode === 'calibration' ? 'Calibration pose captured' : 'Transfer complete', 100);
      return { ...capture, ...transferred };
    } finally {
      phones.forEach(phone => this.hostLocks.delete(phone.ip));
    }
  }

  assertNotCancelled() {
    if (this.cancelled) throw new Error('Workflow cancelled');
  }

  cameraScopeCli(config) {
    return path.join(config.cameraScopeRoot, 'scripts', 'camerascope_cli.py');
  }

  async runCommand(executable, args, options = {}) {
    this.assertNotCancelled();
    const display = options.display || `${executable} ${args.join(' ')}`;
    if (options.announce !== false) this.log(display);
    return await new Promise((resolve, reject) => {
      const child = spawn(executable, args, { cwd: this.root, windowsHide: true });
      this.children.add(child);
      let stdout = '';
      let stderr = '';
      let timer = null;
      if (options.timeoutMs) {
        timer = setTimeout(() => {
          try { child.kill(); } catch {}
        }, options.timeoutMs);
      }
      const emitLines = chunk => String(chunk).split(/\r?\n/).filter(Boolean).forEach(line => this.log(line));
      child.stdout.on('data', chunk => {
        stdout += String(chunk);
        if (options.logStdout) emitLines(chunk);
      });
      child.stderr.on('data', chunk => {
        stderr += String(chunk);
        if (options.logStderr !== false) emitLines(chunk);
      });
      child.on('error', error => {
        if (timer) clearTimeout(timer);
        this.children.delete(child);
        reject(error);
      });
      child.on('close', code => {
        if (timer) clearTimeout(timer);
        this.children.delete(child);
        if (this.cancelled) return reject(new Error('Workflow cancelled'));
        if (code !== 0) {
          const detail = (stderr || stdout).trim().split(/\r?\n/).slice(-4).join(' ');
          return reject(new Error(detail || `${executable} exited with code ${code}`));
        }
        resolve({ stdout, stderr, code });
      });
    });
  }

  async preflight(config, phones, requireAdb) {
    this.stage('preflight', 'Checking CameraScope and selected phones', 5);
    const cli = this.cameraScopeCli(config);
    if (!fs.existsSync(cli)) throw new Error(`CameraScope CLI not found: ${cli}`);
    const python = config.pythonExecutable || 'python';
    await this.runCommand(python, ['--version'], { announce: false, logStderr: false, timeoutMs: 10000 });
    if (requireAdb || config.wakeBeforeCapture) {
      await this.runCommand(config.adbExecutable || 'adb', ['version'], { announce: false, logStdout: false, timeoutMs: 10000 });
    }
    if (config.wakeBeforeCapture) await this.wakePhones(config, phones);
    const maxAttempts = 3;
    let checks = await Promise.all(phones.map(async phone => {
      let lastError = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          const output = await this.runCommand(python, [cli, '--host', phone.ip, '--timeout', '3', 'state'], {
            announce: false,
            logStderr: false,
            timeoutMs: 10000
          });
          if (attempt > 1) this.log(`${phone.ip} responded on preflight attempt ${attempt}/${maxAttempts}`);
          return { phone, ok: true, attempts: attempt, state: parseCliJson(output.stdout) };
        } catch (error) {
          lastError = error;
          if (attempt < maxAttempts) {
            this.log(`${phone.ip} did not respond; retrying preflight (${attempt}/${maxAttempts})`);
            await new Promise(resolve => setTimeout(resolve, 350 * attempt));
          }
        }
      }
      return { phone, ok: false, attempts: maxAttempts, error: classifyPhoneError(phone, lastError?.message) };
    }));
    const unavailable = checks.filter(check => !check.ok && check.phone.serial);
    if (unavailable.length) {
      this.log(`Recovering ${unavailable.length} unavailable phone(s) through ADB USB`);
      try {
        await this.runCommand(config.adbExecutable || 'adb', ['version'], { announce: false, logStdout: false, timeoutMs: 10000 });
        await this.wakePhones(config, unavailable.map(check => check.phone), 'Automatic ADB USB recovery');
        await new Promise(resolve => setTimeout(resolve, 1200));
        const recovered = await Promise.all(unavailable.map(async check => {
          try {
            const output = await this.runCommand(python, [cli, '--host', check.phone.ip, '--timeout', '3', 'state'], {
              announce: false, logStderr: false, timeoutMs: 10000
            });
            this.log(`${check.phone.ip} recovered through ADB USB`);
            return { phone: check.phone, ok: true, attempts: check.attempts + 1, state: parseCliJson(output.stdout) };
          } catch (error) {
            return { ...check, attempts: check.attempts + 1, error: classifyPhoneError(check.phone, error.message) };
          }
        }));
        const recoveredById = new Map(recovered.map(check => [check.phone.id || check.phone.ip, check]));
        checks = checks.map(check => recoveredById.get(check.phone.id || check.phone.ip) || check);
      } catch (error) {
        this.log(`ADB USB recovery unavailable: ${error.message}`);
      }
    }
    this.update({ preflight: checks.map(check => ({
      host: check.phone.ip,
      serial: check.phone.serial,
      ok: check.ok,
      attempts: check.attempts,
      error: check.error || null
    })) });
    const failures = checks.filter(check => !check.ok);
    if (failures.length) throw new Error(failures.map(check => check.error).join('; '));
    this.log(`Preflight complete: ${phones.length}/${phones.length} selected phones responded`);
  }

  async discoverPhoneIps(config, phones) {
    const adb = config.adbExecutable || 'adb';
    this.stage('preflight', 'Discovering current phone IP addresses through ADB USB', 2);
    await Promise.all(phones.map(async phone => {
      if (!phone.serial) return;
      try {
        const output = await this.runCommand(adb, ['-s', phone.serial, 'shell', 'ip', '-f', 'inet', 'addr', 'show', 'wlan0'], {
          announce: false, logStdout: false, logStderr: false, timeoutMs: 10000
        });
        const discoveredIp = (output.stdout.match(/inet\s+([0-9.]+)/) || [])[1];
        if (discoveredIp && discoveredIp !== phone.ip) {
          this.log(`${phone.id || phone.serial}: IP updated from ${phone.ip} to ${discoveredIp} using ADB USB`);
          phone.ip = discoveredIp;
          const configured = config.phones?.find(item => item.id === phone.id);
          if (configured) configured.ip = discoveredIp;
        }
      } catch (error) {
        this.log(`${phone.id || phone.serial}: USB IP discovery unavailable; keeping ${phone.ip}`);
      }
    }));
  }

  async wakePhones(config, phones, reason = 'Operator enabled ADB wake/unlock/relaunch for this run') {
    this.log(reason);
    const adb = config.adbExecutable || 'adb';
    for (const phone of phones) {
      if (!phone.serial) throw new Error(`${phone.ip}: ADB serial is required for wake/relaunch`);
      await this.runCommand(adb, ['-s', phone.serial, 'shell', 'input', 'keyevent', 'KEYCODE_WAKEUP'], { announce: false, logStdout: false });
      await this.runCommand(adb, ['-s', phone.serial, 'shell', 'wm', 'dismiss-keyguard'], { announce: false, logStdout: false });
      await this.runCommand(adb, ['-s', phone.serial, 'shell', 'am', 'force-stop', 'com.explab.camera'], { announce: false, logStdout: false });
      await this.runCommand(adb, ['-s', phone.serial, 'shell', 'am', 'start', '-W', '-n', 'com.explab.camera/.MainActivity'], { announce: false, logStdout: false, timeoutMs: 15000 });
    }
  }

  async applySettings(config, phones) {
    this.stage('processing', 'Applying matched camera settings', 40);
    const cli = this.cameraScopeCli(config);
    const python = config.pythonExecutable || 'python';
    const rawFlag = config.captureKind === 'raw' ? '--raw' : '--no-raw';
    await Promise.all(phones.map(phone => this.runCommand(python, [
      cli,
      '--host', phone.ip,
      'set',
      '--capture',
      rawFlag,
      '--iso', String(Number(config.iso) || 100),
      '--exposure-ms', String(Number(config.exposureMs) || 8),
      '--frame-ms', String(1000 / (Number(config.frameRate) || 30))
    ], { display: `Configure ${phone.ip}`, logStdout: false })));
    await this.applyColorSettings(config, phones, 'Matched color configuration applied');
  }

  async applyColorSettings(config, phones, message) {
    this.assertNotCancelled();
    const colorProcessing = mergeColorProcessing(DEFAULT_COLOR_PROCESSING, config.colorProcessing || {});
    const results = await applyColorProcessing(phones, colorProcessing);
    const failures = results.filter(result => !result.ok);
    if (failures.length) throw new Error(failures.map(result => result.error).join('; '));
    this.log(`${message}: ${results.length}/${phones.length} phones accepted requested CameraScope state`);
  }

  async prepareCapturePipeline(config, phones) {
    this.stage('preflight', 'Preparing the synchronized YUV capture pipeline', 10);
    const cli = this.cameraScopeCli(config);
    const python = config.pythonExecutable || 'python';
    await Promise.all(phones.map(phone => this.runCommand(python, [
      cli,
      '--host', phone.ip,
      '--timeout', '12',
      'set',
      '--no-stream',
      '--capture',
      '--no-raw',
      '--iso', String(Number(config.iso) || 100),
      '--exposure-ms', String(Number(config.exposureMs) || 8),
      '--frame-ms', String(1000 / (Number(config.frameRate) || 30))
    ], { display: `Prepare YUV sequence pipeline on ${phone.ip}`, logStdout: false })));
    await this.applyColorSettings(config, phones, 'Capture color configuration applied');
    await new Promise(resolve => setTimeout(resolve, 1500));
    this.log('Preview paused; synchronized YUV timing pipeline is stable on every selected phone');
  }

  async restorePreviewPipeline(config, phones, force = false) {
    if (config.restorePreviewAfterCapture === false || (this.cancelled && !force)) return;
    const wasCancelled = this.cancelled;
    if (force) this.cancelled = false;
    const cli = this.cameraScopeCli(config);
    const python = config.pythonExecutable || 'python';
    this.log('Restoring phone preview streams after capture');
    try {
      const results = await Promise.allSettled(phones.map(phone => this.runCommand(python, [
        cli,
        '--host', phone.ip,
        'set',
        '--stream',
        '--capture',
        '--no-raw'
      ], { announce: false, logStdout: false, logStderr: false })));
      const failed = results.filter(result => result.status === 'rejected').length;
      if (failed) this.log(`Preview restore warning: ${failed}/${phones.length} phones did not acknowledge`);
    } finally {
      if (force) this.cancelled = wasCancelled;
    }
  }

  async sync(config, phones) {
    this.stage('clock_sync', 'Refreshing leader clock synchronization', 18);
    const cli = this.cameraScopeCli(config);
    const output = await this.runCommand(config.pythonExecutable || 'python', buildSyncArgs(cli, phones, config), {
      display: `CameraScope sync-many (${phones.length} phones)`,
      logStdout: false
    });
    const report = parseCliJson(output.stdout);
    const failures = (Array.isArray(report.results) ? report.results : []).filter(result => !result.ok);
    if (failures.length) throw new Error(failures.map(result => classifyPhoneError({ ip: result.host }, result.error)).join('; '));
    this.update({ syncReportPath: report.savedTo || null });
    this.log(`Clock sync complete: ${phones.length} phones; fresh offsets cached`);
    return report;
  }

  async phaseAlign(config, phones) {
    this.stage('phase_alignment', 'Aligning sensor phases once for the calibration session', 32);
    const cli = this.cameraScopeCli(config);
    const output = await this.runCommand(config.pythonExecutable || 'python', buildPhaseAlignArgs(cli, phones), {
      display: `CameraScope phase-align (${phones.length} phones)`,
      logStdout: false
    });
    const report = parseCliJson(output.stdout);
    const failures = (Array.isArray(report.results) ? report.results : []).filter(result => !result.ok);
    if (failures.length) throw new Error(failures.map(result => classifyPhoneError({ ip: result.host }, result.error)).join('; '));
    this.log(`Phase alignment complete: ${phones.length} phones armed for repeated calibration poses`);
    return report;
  }

  async captureSequence(config, phones) {
    const cli = this.cameraScopeCli(config);
    const align = config.alignBeforeCapture !== false;
    this.stage(align ? 'phase_alignment' : 'capture', align ? 'Aligning sensor phases to the shared frame-0 anchor' : 'Capturing synchronized sequence', align ? 32 : 45);
    this.update({ captureStartedAt: new Date().toISOString() });
    let captureTimer = null;
    if (align) {
      captureTimer = setTimeout(() => this.stage('capture', 'Capturing synchronized local sequences', 48), 25000);
    }
    let output;
    try {
      output = await this.runCommand(config.pythonExecutable || 'python', buildCaptureSequenceArgs(cli, phones, config), {
        display: `CameraScope capture-sequence --align-first (${phones.length} phones, ${Number(config.frameCount) || 90} frames, interval auto)`,
        logStdout: false
      });
    } finally {
      if (captureTimer) clearTimeout(captureTimer);
    }
    this.stage('processing', 'Parsing CameraScope timing report', 58);
    const report = parseCliJson(output.stdout);
    const metrics = analyseCaptureReport(report, phones);
    const sessionMetadata = this.preserveSession(config, phones, report, output.stdout, metrics);
    this.update({
      session: sessionMetadata.id,
      captureReportPath: sessionMetadata.preservedReportPath,
      cameraScopeSavedTo: report.savedTo || null,
      sequenceSaved: metrics.savedFrames,
      sequenceDropped: metrics.droppedFrames,
      sequenceExpected: metrics.expectedFrames,
      captureMetrics: metrics,
      authoritativeIntervalNs: metrics.intervalNs,
      intervalSource: metrics.intervalSource
    });
    this.log(`Sequence report: ${metrics.savedFrames}/${metrics.expectedFrames} saved, ${metrics.droppedFrames} dropped, interval ${metrics.intervalNs} ns (${metrics.intervalSource})`);
    const captureWarnings = validateCaptureReport(report, phones, { allowPartialPhones: config.allowPartialPhones === true });
    captureWarnings.forEach(warning => this.log(`Capture warning: ${warning}`));
    if (captureWarnings.length) this.update({ captureWarnings });
    return { report, metrics, sessionMetadata };
  }

  async capturePhotometricJpegs(config, phones) {
    const cli = this.cameraScopeCli(config);
    const actualLeaderNs = Date.now() * 1_000_000;
    this.stage('capture', 'Capturing ColorChecker JPEGs while previews remain active', 45);
    this.update({ captureStartedAt: new Date().toISOString() });
    const captures = await Promise.allSettled(phones.map(phone => this.runCommand(
      config.pythonExecutable || 'python',
      buildPhotometricJpegArgs(cli, phone, config),
      { display: `CameraScope live JPEG (${phone.ip})`, logStdout: false }
    )));
    const results = captures.map((capture, index) => {
      const phone = phones[index];
      if (capture.status === 'rejected') return { host: phone.ip, ok: false, frames: [], error: capture.reason?.message || String(capture.reason) };
      try {
        return { host: phone.ip, ok: true, frames: [photometricFrameFromCli(capture.value.stdout, actualLeaderNs)] };
      } catch (error) {
        return { host: phone.ip, ok: false, frames: [], error: error.message };
      }
    });
    const report = {
      createdAt: new Date().toISOString(),
      prefix: safeToken(config.sessionPrefix, 'colorchecker'),
      kind: 'jpeg_still',
      targetLeaderNs: actualLeaderNs,
      frameCount: 1,
      intervalNs: null,
      intervalSource: 'independentStillCapture',
      results
    };
    const reportJson = JSON.stringify(report, null, 2);
    const metrics = analyseCaptureReport(report, phones);
    const sessionMetadata = this.preserveSession(config, phones, report, reportJson, metrics);
    this.update({
      session: sessionMetadata.id,
      captureReportPath: sessionMetadata.preservedReportPath,
      sequenceSaved: metrics.savedFrames,
      sequenceDropped: metrics.droppedFrames,
      sequenceExpected: metrics.expectedFrames,
      captureMetrics: metrics
    });
    this.log(`ColorChecker JPEGs: ${metrics.savedFrames}/${metrics.expectedFrames} saved without restarting previews`);
    validateCaptureReport(report, phones);
    return { report, metrics, sessionMetadata };
  }

  preserveSession(config, phones, report, stdout, metrics) {
    const outputRoot = resolveOutputRoot(this.root, config.outputRoot);
    const id = createSessionId(config.sessionPrefix);
    const sessionDir = path.join(outputRoot, 'frames', id);
    const reportsDir = path.join(sessionDir, 'reports');
    fs.mkdirSync(reportsDir, { recursive: true });
    const sourceJson = savedReportJsonPath(report, this.root);
    const preservedReportPath = path.join(reportsDir, 'camerascope-sequence.json');
    if (sourceJson && fs.existsSync(sourceJson)) fs.copyFileSync(sourceJson, preservedReportPath);
    else fs.writeFileSync(preservedReportPath, String(stdout).trim() + '\n', 'utf8');
    const sourceCsv = report.savedTo && typeof report.savedTo === 'object' && report.savedTo.csv
      ? path.resolve(this.root, report.savedTo.csv)
      : null;
    if (sourceCsv && fs.existsSync(sourceCsv)) fs.copyFileSync(sourceCsv, path.join(reportsDir, 'camerascope-sequence.csv'));
    const metadata = {
      id,
      createdAt: new Date().toISOString(),
      sessionDir,
      preservedReportPath,
      cameraScopeSavedTo: report.savedTo || null,
      phones,
      metrics
    };
    fs.writeFileSync(path.join(sessionDir, 'session.json'), JSON.stringify(metadata, null, 2), 'utf8');
    fs.mkdirSync(outputRoot, { recursive: true });
    fs.writeFileSync(path.join(outputRoot, 'latest-capture-session.json'), JSON.stringify(metadata, null, 2), 'utf8');
    return metadata;
  }

  loadLatestSession(config) {
    const outputRoot = resolveOutputRoot(this.root, config.outputRoot);
    const pointer = path.join(outputRoot, 'latest-capture-session.json');
    if (!fs.existsSync(pointer)) throw new Error('No phase-aligned capture session is available for transfer');
    const metadata = JSON.parse(fs.readFileSync(pointer, 'utf8').replace(/^\uFEFF/, ''));
    if (!isWithin(outputRoot, path.resolve(metadata.sessionDir)) || !fs.existsSync(metadata.preservedReportPath)) {
      throw new Error('The latest capture session report is unavailable');
    }
    return metadata;
  }

  async transferLatest(config) {
    const metadata = this.loadLatestSession(config);
    const report = JSON.parse(fs.readFileSync(metadata.preservedReportPath, 'utf8').replace(/^\uFEFF/, ''));
    return await this.transfer(config, metadata, report);
  }

  async transferStoredCaptures(config, sessionDirectories) {
    if (!sessionDirectories.length) throw new Error('No calibration poses are available for transfer');
    const outputRoot = resolveOutputRoot(this.root, config.outputRoot);
    const transfers = [];
    for (let index = 0; index < sessionDirectories.length; index += 1) {
      const sessionDir = path.resolve(sessionDirectories[index]);
      const metadataPath = path.join(sessionDir, 'session.json');
      if (!isWithin(outputRoot, sessionDir) || !fs.existsSync(metadataPath)) throw new Error(`Calibration pose ${index + 1} metadata is unavailable`);
      const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8').replace(/^\uFEFF/, ''));
      if (!isWithin(outputRoot, path.resolve(metadata.preservedReportPath)) || !fs.existsSync(metadata.preservedReportPath)) {
        throw new Error(`Calibration pose ${index + 1} capture report is unavailable`);
      }
      const report = JSON.parse(fs.readFileSync(metadata.preservedReportPath, 'utf8').replace(/^\uFEFF/, ''));
      this.log(`Transferring calibration pose ${index + 1}/${sessionDirectories.length}`);
      transfers.push(await this.transfer(config, metadata, report));
    }
    return transfers;
  }

  async transfer(config, metadata, report) {
    this.stage('transfer', 'Pulling exact CameraScope frame paths over ADB', 68);
    const phones = metadata.phones;
    const missingSerials = phones.filter(phone => !phone.serial);
    if (missingSerials.length) throw new Error(`ADB serial missing for ${missingSerials.map(phone => phone.ip).join(', ')}`);
    await this.runCommand(config.adbExecutable || 'adb', ['devices'], { announce: false, logStdout: false, timeoutMs: 10000 });
    const resultsByHost = new Map((Array.isArray(report.results) ? report.results : []).map(result => [result.host, result]));
    const frameCount = Number(report.frameCount) || 0;
    const plan = [];
    for (let sequenceIndex = 0; sequenceIndex < frameCount; sequenceIndex += 1) {
      const groupLeaderNs = groupLeaderForIndex(report, sequenceIndex);
      const folder = `frame-${String(sequenceIndex).padStart(6, '0')}-leader-${groupLeaderNs}`;
      const frameDir = path.join(metadata.sessionDir, folder);
      fs.mkdirSync(frameDir, { recursive: true });
      for (const phone of phones) {
        const result = resultsByHost.get(phone.ip);
        const frame = (Array.isArray(result?.frames) ? result.frames : []).find(item => Number(item.sequenceIndex) === sequenceIndex);
        if (frame?.event !== 'sequenceFrameSaved' || !frame.file) continue;
        const destinationName = transferFileName(phone, frame, sequenceIndex);
        plan.push({ phone, frame, sequenceIndex, folder, frameDir, destinationName, destination: path.join(frameDir, destinationName) });
      }
    }
    const transferResults = new Map();
    let cursor = 0;
    let completed = 0;
    const workers = Array.from({ length: Math.min(phones.length, 8) }, async () => {
      while (cursor < plan.length) {
        const item = plan[cursor++];
        try {
          await this.runCommand(config.adbExecutable || 'adb', ['-s', item.phone.serial, 'pull', item.frame.file, item.destination], {
            announce: false,
            logStdout: false,
            timeoutMs: 60000
          });
          transferResults.set(`${item.phone.ip}:${item.sequenceIndex}`, { ok: true, file: item.destinationName });
        } catch (error) {
          transferResults.set(`${item.phone.ip}:${item.sequenceIndex}`, { ok: false, error: error.message });
        }
        completed += 1;
        if (completed === plan.length || completed % Math.max(1, Math.ceil(plan.length / 20)) === 0) {
          this.update({ transfer: { completed, total: plan.length } });
          this.log(`ADB transfer ${completed}/${plan.length}`);
        }
      }
    });
    await Promise.all(workers);
    const metrics = analyseCaptureReport(report, phones);
    const frames = [];
    let transferFailures = 0;
    for (let sequenceIndex = 0; sequenceIndex < frameCount; sequenceIndex += 1) {
      const groupedLeaderNs = groupLeaderForIndex(report, sequenceIndex);
      const folder = `frame-${String(sequenceIndex).padStart(6, '0')}-leader-${groupedLeaderNs}`;
      const files = phones.map(phone => {
        const result = resultsByHost.get(phone.ip);
        const event = (Array.isArray(result?.frames) ? result.frames : []).find(item => Number(item.sequenceIndex) === sequenceIndex);
        const transfer = transferResults.get(`${phone.ip}:${sequenceIndex}`);
        const captureDropped = event?.event !== 'sequenceFrameSaved';
        const transferFailed = !captureDropped && !transfer?.ok;
        if (transferFailed) transferFailures += 1;
        return {
          device: stableCameraId(phone),
          cameraId: phone.id,
          host: phone.ip,
          serial: phone.serial,
          sequenceIndex,
          file: transfer?.ok ? transfer.file : null,
          actualLeaderNs: event?.actualLeaderNs ?? null,
          targetLeaderNs: event?.targetLeaderNs ?? null,
          targetLeaderErrorNs: event?.targetLeaderErrorNs ?? null,
          frameNumber: event?.frameNumber ?? null,
          dropped: captureDropped || transferFailed,
          captureDropped,
          transferFailed,
          error: event?.error || transfer?.error || null
        };
      });
      const leaders = files.filter(file => !file.captureDropped && file.actualLeaderNs != null).map(file => Number(file.actualLeaderNs));
      frames.push({
        frameIndex: sequenceIndex,
        sequenceIndex,
        folder,
        groupedLeaderNs,
        targetLeaderNs: Number(report.targetLeaderNs) + Number(report.intervalNs) * sequenceIndex,
        spreadNs: leaders.length >= 2 ? Math.max(...leaders) - Math.min(...leaders) : 0,
        files,
        savedCount: files.filter(file => !file.captureDropped).length,
        droppedCount: files.filter(file => file.captureDropped).length,
        transferredCount: files.filter(file => file.file).length,
        transferFailedCount: files.filter(file => file.transferFailed).length
      });
    }
    const manifest = {
      createdAt: new Date().toISOString(),
      session: metadata.id,
      sourceReport: metadata.preservedReportPath,
      targetLeaderNs: report.targetLeaderNs,
      intervalNs: report.intervalNs,
      intervalSource: report.intervalSource,
      metrics,
      frames
    };
    const manifestPath = path.join(metadata.sessionDir, 'frame-manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    const outputRoot = resolveOutputRoot(this.root, config.outputRoot);
    fs.writeFileSync(path.join(outputRoot, 'latest-frames.txt'), metadata.sessionDir, 'utf8');
    this.update({
      transfer: { completed: plan.length, total: plan.length, failed: transferFailures },
      captureMetrics: metrics,
      sequenceSaved: metrics.savedFrames,
      sequenceDropped: metrics.droppedFrames,
      sequenceExpected: metrics.expectedFrames,
      authoritativeIntervalNs: metrics.intervalNs,
      intervalSource: metrics.intervalSource
    });
    if (transferFailures) throw new Error(`${transferFailures} captured frame files failed ADB transfer; the manifest records each failure`);
    this.log(`Transfer complete: ${plan.length} exact report-matched files in ${metadata.sessionDir}`);
    return { manifestPath, sessionDir: metadata.sessionDir, transferFailures };
  }

  async compute(config) {
    this.stage('reconstruct', 'Building Gaussian splats', 82);
    const script = path.join(this.root, 'scripts', 'multi_phone_splat_workflow.ps1');
    const args = [
      '-NoProfile',
      '-ExecutionPolicy', 'Bypass',
      '-File', script,
      '-SkipCameraConfig',
      '-SkipCapture',
      '-SkipUpload',
      '-OutputRoot', config.outputRoot || 'captures\\multi-phone-splat',
      '-UseSequentialDa3'
    ];
    if (config.calibrationSummary) {
      args.push('-CalibrationSummary', config.calibrationSummary);
      this.log(`Using calibrated cameras from ${config.calibrationSummary}`);
    } else {
      this.log('Using DA3-estimated camera poses');
    }
    this.log('Using original camera colors; DA3 color calibration is disabled');
    if (config.frameSession) args.push('-FrameSession', config.frameSession);
    if (config.frameFolder) args.push('-FrameFolder', config.frameFolder);
    if (Array.isArray(config.cameraIds) && config.cameraIds.length) {
      args.push('-Da3CameraIds', config.cameraIds.join(','));
      this.log(`Using selected DA3 cameras: ${config.cameraIds.join(', ')}`);
    }
    await this.runCommand('powershell.exe', args, { display: 'Depth-Anything-3 reconstruction', logStdout: true });
    return { computed: true };
  }
}

module.exports = {
  CAPTURE_STAGES,
  CameraScopeCaptureService,
  analyseCaptureReport,
  buildCaptureSequenceArgs,
  buildPhotometricJpegArgs,
  buildPhaseAlignArgs,
  buildSyncArgs,
  classifyPhoneError,
  createSessionId,
  parseCliJson,
  photometricFrameFromCli,
  selectedPhones,
  stableCameraId,
  transferFileName,
  validateCaptureReport
};
