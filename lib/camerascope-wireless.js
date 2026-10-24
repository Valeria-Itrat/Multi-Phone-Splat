const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isIPv4 } = require('node:net');
const { sendUdpCommand } = require('./camerascope-color');

const MAX_FILE_BYTES = 128 * 1024 * 1024;
const isWireless = config => config.connectionMode === 'wireless';

function validateConnection(config) {
  if (config.wirelessAdbEnabled !== undefined && typeof config.wirelessAdbEnabled !== 'boolean') throw new Error('Wi-Fi wake/restart must be enabled or disabled');
  if (!['usb', 'wireless'].includes(config.connectionMode || 'usb')) throw new Error('Choose USB + Wi-Fi or Wireless');
  const port = Number(config.wirelessTransferPort ?? 8080);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Wireless transfer port must be between 1024 and 65535');
  if (isWireless(config) && !isIPv4(config.pcIp || '')) throw new Error('Wireless mode requires the PC IPv4 address on the phone network');
}

// CameraScope pushes the exact requested file, either whole or in ordered 1 MB
// chunks. Keep the receiver separate from the localhost-only dashboard API.
class WirelessReceiver {
  constructor({ host, port = 8080, command = sendUdpCommand, timeoutMs = 180000 }) {
    this.host = host;
    this.port = Number(port);
    this.command = command;
    this.timeoutMs = timeoutMs;
    this.pending = new Map();
    this.requests = new Set();
    this.closed = false;
    this.server = http.createServer((req, res) => {
      this.requests.add(req);
      req.once('close', () => this.requests.delete(req));
      this.receive(req, res).catch(error => {
        if (!res.headersSent) res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: error.message }));
      });
    });
    this.server.requestTimeout = timeoutMs;
  }

  async start() {
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.server.removeListener('error', reject);
        resolve();
      });
    });
    this.port = this.server.address().port;
    return this;
  }

  async receive(req, res) {
    const item = this.pending.get(req.url);
    if (req.method !== 'POST' || !item || req.headers.authorization !== `Bearer ${item.token}`) {
      req.resume();
      res.writeHead(403);
      res.end();
      return;
    }
    if (item.busy || item.done) throw new Error('Upload is already being received');
    item.busy = true;
    item.request = req;
    try {
      if (req.headers['x-camerascope-filename'] !== item.name) throw new Error('Unexpected filename');
      const length = Number(req.headers['content-length']);
      const chunked = req.headers['x-camerascope-upload-id'] !== undefined;
      const offset = chunked ? Number(req.headers['x-camerascope-chunk-offset']) : 0;
      const total = chunked ? Number(req.headers['x-camerascope-total-bytes']) : length;
      const index = chunked ? Number(req.headers['x-camerascope-chunk-index']) : 0;
      const chunks = chunked ? Number(req.headers['x-camerascope-total-chunks']) : 1;
      if (![length, offset, total, index, chunks].every(Number.isSafeInteger)
          || length <= 0 || total <= 0 || total > MAX_FILE_BYTES || offset !== item.bytes
          || offset + length > total || index !== item.index || chunks < 1 || index >= chunks) {
        throw new Error('Invalid upload size or chunk order');
      }
      const uploadId = chunked ? req.headers['x-camerascope-upload-id'] : 'whole';
      if (item.index && (total !== item.total || chunks !== item.chunks || uploadId !== item.uploadId)) {
        throw new Error('Upload changed between chunks');
      }
      item.total = total;
      item.chunks = chunks;
      item.uploadId = uploadId;
      let received = 0;
      const file = await fs.promises.open(item.partial, index ? 'a' : 'wx');
      try {
        for await (const data of req) {
          if (this.closed || item.failed) throw new Error('Upload cancelled');
          received += data.length;
          if (received > length) throw new Error('Upload exceeds declared size');
          await file.writeFile(data);
        }
      } finally {
        await file.close();
      }
      if (received !== length) throw new Error('Incomplete upload');
      item.bytes += received;
      item.index += 1;
      const complete = item.index === chunks;
      if (complete !== (item.bytes === total)) throw new Error('Incomplete chunked file');
      res.writeHead(complete ? 200 : 202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, sizeBytes: item.bytes, complete }));
      if (complete) {
        item.done = true;
        item.resolve(item.bytes);
      }
    } catch (error) {
      item.failed = true;
      item.reject(error);
      throw error;
    } finally {
      item.busy = false;
    }
  }

  async transfer(phone, remoteFile, destination) {
    if (this.closed) throw new Error('Wireless transfer cancelled');
    const id = randomUUID();
    const route = `/upload/${id}`;
    const token = randomUUID();
    const partial = path.join(path.dirname(destination), `${id.slice(0, 18)}.part`);
    const item = { token, partial, name: path.posix.basename(remoteFile), bytes: 0, index: 0 };
    const received = new Promise((resolve, reject) => Object.assign(item, { resolve, reject }));
    // Attach immediately: a rejected UDP command can precede the HTTP upload.
    received.catch(() => {});
    this.pending.set(route, item);
    const timer = setTimeout(() => {
      item.failed = true;
      item.reject(new Error(`${phone.ip}: wireless upload timed out; check PC IP and inbound TCP port ${this.port}`));
    }, this.timeoutMs);
    try {
      const ack = await Promise.race([
        this.command(phone.ip, { cmd: 'uploadFile', requestId: id, file: remoteFile,
          uploadUrl: `http://${this.host}:${this.port}${route}`, uploadToken: token }, { timeoutMs: 8000 }),
        received.then(() => new Promise(() => {}))
      ]);
      if (ack.ok !== true || ack.file !== remoteFile || !Number.isSafeInteger(ack.sizeBytes) || ack.sizeBytes <= 0) {
        throw new Error(ack.error || 'CameraScope did not acknowledge the requested file');
      }
      const bytes = await received;
      if (bytes !== ack.sizeBytes) throw new Error('Uploaded size differs from the phone file size');
      if (this.closed || item.failed) throw new Error('Wireless transfer cancelled');
      fs.renameSync(partial, destination);
      return { bytes };
    } finally {
      clearTimeout(timer);
      item.failed = true;
      this.pending.delete(route);
      if (item.busy) item.request.destroy();
      // Wait for an in-flight file handle to close before removing a partial.
      while (item.busy) await new Promise(resolve => setTimeout(resolve, 10));
      fs.rmSync(partial, { force: true });
    }
  }

  async close() {
    this.closed = true;
    for (const item of this.pending.values()) {
      item.failed = true;
      item.reject(new Error('Wireless transfer cancelled'));
    }
    for (const req of this.requests) req.destroy();
    if (!this.server.listening) return;
    await new Promise(resolve => {
      this.server.close(resolve);
      this.server.closeAllConnections();
    });
  }
}

module.exports = { isWireless, validateConnection, WirelessReceiver };
