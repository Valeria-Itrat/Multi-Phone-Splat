const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { WirelessReceiver, validateConnection } = require('../lib/camerascope-wireless');
const { CameraScopeCaptureService } = require('../lib/camerascope-capture');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wireless-test-'));
  t.after(() => {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function post(payload, bytes, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(payload.uploadUrl, { method: 'POST', headers: {
      Authorization: `Bearer ${payload.uploadToken}`,
      'X-CameraScope-Filename': path.posix.basename(payload.file),
      'Content-Length': bytes.length, ...headers
    } }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end(bytes);
  });
}

for (const chunked of [false, true]) {
  test(`wireless receiver preserves exact ${chunked ? 'chunked' : 'whole'} file bytes`, async t => {
    const root = fixture(t);
    const original = Buffer.alloc(chunked ? 2400123 : 2048, 0x7a);
    const requests = [];
    let upload;
    const receiver = await new WirelessReceiver({ host: '127.0.0.1', port: 0,
      command: async (_host, payload) => {
        upload = (async () => {
          const size = chunked ? 1000000 : original.length;
          for (let offset = 0, index = 0; offset < original.length; offset += size, index++) {
            requests.push(await post(payload, original.subarray(offset, offset + size), chunked ? {
              'X-CameraScope-Upload-Id': 'test-upload',
              'X-CameraScope-Chunk-Offset': offset,
              'X-CameraScope-Chunk-Index': index,
              'X-CameraScope-Total-Chunks': Math.ceil(original.length / size),
              'X-CameraScope-Total-Bytes': original.length
            } : {}));
          }
        })();
        return { ok: true, file: payload.file, sizeBytes: original.length };
      }
    }).start();
    t.after(() => receiver.close());
    const destination = path.join(root, 'frame.jpg');
    await receiver.transfer({ ip: 'phone-1' }, '/CameraScope/transfer/frame.jpg', destination);
    await upload;
    assert.deepEqual(fs.readFileSync(destination), original);
    assert.deepEqual(requests, chunked ? [202, 202, 200] : [200]);
    assert.deepEqual(fs.readdirSync(root), ['frame.jpg']);
  });
}

for (const invalid of ['filename', 'size', 'chunk']) {
  test(`wireless transfer rejects mismatched ${invalid} and removes partial files`, async t => {
    const root = fixture(t);
    let upload;
    const receiver = await new WirelessReceiver({ host: '127.0.0.1', port: 0,
      command: async (_host, payload) => {
        upload = post(payload, Buffer.from('image'), invalid === 'filename'
          ? { 'X-CameraScope-Filename': '../other.jpg' }
          : invalid === 'chunk' ? { 'X-CameraScope-Upload-Id': 'bad', 'X-CameraScope-Chunk-Index': 1,
            'X-CameraScope-Chunk-Offset': 5, 'X-CameraScope-Total-Bytes': 10, 'X-CameraScope-Total-Chunks': 2 } : {});
        return { ok: true, file: payload.file, sizeBytes: invalid === 'size' ? 6 : 5 };
      }
    }).start();
    t.after(() => receiver.close());
    await assert.rejects(receiver.transfer({ ip: 'phone' }, '/frame.jpg', path.join(root, 'frame.jpg')),
      /filename|size|chunk/);
    await upload;
    assert.deepEqual(fs.readdirSync(root), []);
  });
}

test('upload endpoint rejects a wrong token, then accepts the authorized request', async t => {
  const root = fixture(t);
  const statuses = [];
  let upload;
  const receiver = await new WirelessReceiver({ host: '127.0.0.1', port: 0,
    command: async (_host, payload) => {
      upload = (async () => {
        statuses.push(await post(payload, Buffer.from('image'), { Authorization: 'Bearer wrong' }));
        statuses.push(await post(payload, Buffer.from('image')));
      })();
      return { ok: true, file: payload.file, sizeBytes: 5 };
    }
  }).start();
  t.after(() => receiver.close());
  await receiver.transfer({ ip: 'phone' }, '/frame.jpg', path.join(root, 'frame.jpg'));
  await upload;
  assert.deepEqual(statuses, [403, 200]);
});

test('wireless timeout does not replace an existing good image', async t => {
  const root = fixture(t);
  const destination = path.join(root, 'frame.jpg');
  fs.writeFileSync(destination, 'original');
  const receiver = await new WirelessReceiver({ host: '127.0.0.1', port: 0, timeoutMs: 30,
    command: async (_host, payload) => ({ ok: true, file: payload.file, sizeBytes: 5 })
  }).start();
  t.after(() => receiver.close());
  await assert.rejects(receiver.transfer({ ip: 'phone' }, '/frame.jpg', destination), /timed out/);
  assert.equal(fs.readFileSync(destination, 'utf8'), 'original');
  assert.deepEqual(fs.readdirSync(root), ['frame.jpg']);
});

test('cancellation closes the receiver and releases a pending transfer immediately', async t => {
  const root = fixture(t);
  const receiver = await new WirelessReceiver({ host: '127.0.0.1', port: 0,
    command: () => new Promise(() => {})
  }).start();
  const transfer = assert.rejects(receiver.transfer({ ip: 'phone' }, '/frame.jpg', path.join(root, 'frame.jpg')), /cancelled/);
  await receiver.close();
  await transfer;
  assert.equal(receiver.server.listening, false);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('cancelling a partially streamed file closes its handle and removes the partial', async t => {
  const root = fixture(t);
  let request;
  let started;
  const sending = new Promise(resolve => { started = resolve; });
  const receiver = await new WirelessReceiver({ host: '127.0.0.1', port: 0,
    command: async (_host, payload) => {
      request = http.request(payload.uploadUrl, { method: 'POST', headers: {
        Authorization: `Bearer ${payload.uploadToken}`, 'X-CameraScope-Filename': 'frame.jpg', 'Content-Length': 100000
      } });
      request.on('error', () => {});
      request.write(Buffer.alloc(100));
      return { ok: true, file: payload.file, sizeBytes: 100000 };
    }
  }).start();
  receiver.server.on('request', () => started());
  t.after(() => receiver.close());
  const result = assert.rejects(receiver.transfer({ ip: 'phone' }, '/frame.jpg', path.join(root, 'frame.jpg')), /cancelled|aborted/);
  await sending;
  await receiver.close();
  await result;
  request.destroy();
  assert.deepEqual(fs.readdirSync(root), []);
});

test('wireless workflow skips USB discovery, wake, and missing-event recovery', async () => {
  const config = { connectionMode: 'wireless', pcIp: '127.0.0.1', wakeBeforeCapture: true,
    phones: [{ id: 'cam-1', ip: '127.0.0.2', serial: 'OLD-USB-SERIAL' }] };
  const service = new CameraScopeCaptureService({ root: process.cwd(), getConfig: () => config,
    log() {}, update() {}, stage() {}, discoverIps: true });
  service.cameraScopeCli = () => __filename;
  service.discoverPhoneIps = async () => assert.fail('Must not discover via USB');
  service.wakePhones = async () => assert.fail('Must not wake via USB');
  service.runCommand = async (exe, args) => {
    assert.notEqual(exe, 'adb');
    return { stdout: args.includes('state') ? '{"ok":true}' : 'Python' };
  };
  service.sync = async () => ({});
  await service.run('sync');
  await service.preflight(config, config.phones, true);
  await service.recoverMissingNotifications(config, config.phones, {
    frameCount: 2, results: [{ host: '127.0.0.2', frames: [], complete: {} }]
  });
});

test('wireless transfer needs no serial, retries files, and retains report timing after an IP change', async t => {
  const root = fixture(t);
  const phones = [{ id: 'cam-1', ip: 'old-ip', serial: '' }];
  const report = { frameCount: 1, targetLeaderNs: 1000, intervalNs: 33,
    results: [{ host: 'old-ip', ok: true, frames: [{ sequenceIndex: 0, event: 'sequenceFrameSaved',
      file: '/frame.jpg', actualLeaderNs: 1005, targetLeaderNs: 1000 }] }] };
  const metadata = { id: 'session', phones, sessionDir: path.join(root, 'captures', 'frames', 'session'), preservedReportPath: 'raw.json' };
  let attempts = 0;
  let upload;
  const service = new CameraScopeCaptureService({ root, getConfig: () => ({}), log() {}, update() {}, stage() {},
    createWirelessReceiver: options => new WirelessReceiver({ ...options, command: async (host, payload) => {
      assert.equal(host, 'new-ip');
      if (++attempts === 1) throw new Error('temporary network interruption');
      upload = post(payload, Buffer.from('image'));
      return { ok: true, file: payload.file, sizeBytes: 5 };
    } })
  });
  service.runCommand = async () => assert.fail('No ADB subprocess allowed');
  const result = await service.transfer({ connectionMode: 'wireless', wirelessAdbEnabled: true, pcIp: '127.0.0.1', wirelessTransferPort: 0,
    phones: [{ id: 'cam-1', ip: 'new-ip' }], outputRoot: 'captures' }, metadata, report);
  await upload;
  const manifest = JSON.parse(fs.readFileSync(result.manifestPath));
  const frame = manifest.frames[0].files[0];
  assert.equal(manifest.transferTransport, 'wireless');
  assert.equal(frame.host, 'old-ip');
  assert.equal(frame.actualLeaderNs, 1005);
  assert.equal(frame.transferFailed, false);
  assert.equal(attempts, 2);
  assert.equal(fs.readFileSync(path.join(metadata.sessionDir, manifest.frames[0].folder, frame.file), 'utf8'), 'image');
  assert.equal(service.wirelessReceiver, null);
});

test('wireless settings reject invalid mode, port, and PC address', () => {
  assert.doesNotThrow(() => validateConnection({}));
  assert.doesNotThrow(() => validateConnection({ connectionMode: 'wireless', pcIp: '192.168.1.10' }));
  assert.throws(() => validateConnection({ connectionMode: 'typo' }), /Choose/);
  assert.throws(() => validateConnection({ connectionMode: 'wireless', pcIp: 'localhost' }), /IPv4/);
  assert.throws(() => validateConnection({ wirelessTransferPort: 70000 }), /port/);
  assert.throws(() => validateConnection({ wirelessAdbEnabled: 'true' }), /wake\/restart/);
});
