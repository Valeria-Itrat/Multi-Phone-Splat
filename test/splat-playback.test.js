const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const app = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');

test('splat inventory stops visiting directories once its response is full', () => {
  const root = path.resolve('capture-test');
  const visited = [];
  const entry = (name, directory = false) => ({ name, isDirectory: () => directory });
  const context = vm.createContext({ ROOT: root, config: { outputRoot: '.' }, DEFAULTS: {}, path,
    fs: {
      existsSync: () => true,
      readdirSync(directory) {
        visited.push(directory);
        if (visited.length === 1) return [entry('first', true), entry('unneeded', true)];
        assert.equal(path.basename(directory), 'first');
        return Array.from({ length: 2100 }, (_, i) => entry(`${i}.ply`));
      }
    }
  });
  vm.runInContext(server.slice(server.indexOf('function splatFrames()'), server.indexOf('let splatStatusCache')), context);
  const frames = vm.runInContext('splatFrames()', context);
  assert.equal(frames.length, 2000);
  assert.equal(visited.length, 2);
  assert.equal(frames[0], 'first/0.ply');
});

test('dashboard polls share a snapshot, refresh after three seconds, and invalidate on output change', () => {
  let now = 0;
  let scans = 0;
  let completed = 1;
  const config = { outputRoot: 'first' };
  const context = vm.createContext({ ROOT: process.cwd(), config, DEFAULTS: {}, path,
    Date: { now: () => now },
    splatFrames: () => { scans++; return ['frame.ply']; },
    latestSplatProgress: () => ({ completed })
  });
  vm.runInContext(server.slice(server.indexOf('let splatStatusCache'), server.indexOf('function latestSplatProgress()')), context);
  const read = () => vm.runInContext('splatStatus()', context);
  const first = read();
  completed = 2;
  now = 1500;
  assert.equal(read(), first);
  assert.equal(scans, 1);
  now = 3000;
  assert.equal(read().progress.completed, 2);
  assert.equal(scans, 2);
  config.outputRoot = 'second';
  read();
  assert.equal(scans, 3);
});

test('overlapping progress polls do not queue scans and a failed request permits retry', async () => {
  let reject;
  let requests = 0;
  const context = vm.createContext({
    api: () => { requests++; return new Promise((_, fail) => { reject = fail; }); },
    renderSplatProgress: () => {}, playbackLoaded: false
  });
  vm.runInContext(app.slice(app.indexOf('let splatProgressPolling'), app.indexOf('function initPipeline(')), context);
  const pending = vm.runInContext('pollSplatProgress()', context);
  await vm.runInContext('pollSplatProgress()', context);
  assert.equal(requests, 1);
  reject(new Error('temporary connection failure'));
  await pending;
  const retry = vm.runInContext('pollSplatProgress()', context);
  assert.equal(requests, 2);
  reject(new Error('offline'));
  await retry;
});
