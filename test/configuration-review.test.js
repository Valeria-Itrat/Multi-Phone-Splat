const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const appSource = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
const appFunctions = appSource.slice(appSource.indexOf('async function closeConfigurationReview()'), appSource.indexOf('\nasync function startGateway()', appSource.indexOf('async function closeConfigurationReview()')));
const serverSource = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const serverFunction = serverSource.slice(serverSource.indexOf('async function createConfigurationReview('), serverSource.indexOf('\nfunction serveConfigurationReviewImage('));
const tick = () => new Promise(resolve => setImmediate(resolve));

function browser(api) {
  const nodes = Object.fromEntries(['configurationReviewDialog', 'reviewConfigurationBtn', 'configurationReviewGrid', 'configurationReviewOkBtn', 'configurationReviewSummary'].map(id => [id, { disabled:false, textContent:'', innerHTML:'' }]));
  const dialog = nodes.configurationReviewDialog;
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  let expire;
  const context = vm.createContext({
    AbortController, api, $: selector => nodes[selector.slice(1)],
    readCaptureControls() {}, toast() {}, esc: String,
    setTimeout(callback) { expire = callback; return 1; }, clearTimeout() {}
  });
  vm.runInContext(`let cfg={iso:100,exposureMs:8,cameraFacing:'rear'}; let configurationReviewToken=null; let configurationReviewController=null; ${appFunctions}`, context);
  return { context, nodes, expire: () => expire() };
}

test('closing a pending review aborts the request and restores the button', async () => {
  let signal;
  const ui = browser(async (url, options) => {
    if (url === '/api/config') return { iso:100, exposureMs:8, cameraFacing:'rear' };
    signal = options.signal;
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once:true }));
  });
  const pending = ui.context.reviewConfiguration();
  await tick();
  assert.equal(ui.nodes.reviewConfigurationBtn.disabled, true);
  await ui.context.closeConfigurationReview();
  await pending;
  assert.equal(signal.aborted, true);
  assert.equal(ui.nodes.configurationReviewDialog.open, false);
  assert.equal(ui.nodes.reviewConfigurationBtn.disabled, false);
  assert.equal(ui.nodes.reviewConfigurationBtn.textContent, 'REVIEW CONFIGURATION');
});

test('a late cancelled review cannot overwrite a newly opened review', async () => {
  const requests = [], deleted = [];
  const ui = browser(async (url, options) => {
    if (url === '/api/config') return { iso:100, exposureMs:8, cameraFacing:'rear' };
    if (options.method === 'DELETE') { deleted.push(JSON.parse(options.body).token); return {}; }
    return new Promise(resolve => requests.push(resolve));
  });
  const old = ui.context.reviewConfiguration();
  await tick();
  await ui.context.closeConfigurationReview();
  const current = ui.context.reviewConfiguration();
  await tick();
  requests[0]({ token:'old', images:[] });
  await old;
  assert.deepEqual(deleted, ['old']);
  assert.equal(ui.nodes.reviewConfigurationBtn.disabled, true);
  assert.match(ui.nodes.configurationReviewGrid.innerHTML, /CAPTURING CAMERAS/);
  requests[1]({ token:'current', images:[] });
  await current;
  assert.equal(ui.nodes.reviewConfigurationBtn.disabled, false);
});

test('a review deadline shows an error and releases the UI', async () => {
  const ui = browser(async (url, options) => {
    if (url === '/api/config') return {};
    return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once:true }));
  });
  const pending = ui.context.reviewConfiguration();
  await tick();
  ui.expire();
  await pending;
  assert.match(ui.nodes.configurationReviewGrid.innerHTML, /Review timed out/);
  assert.equal(ui.nodes.configurationReviewOkBtn.disabled, false);
  assert.equal(ui.nodes.reviewConfigurationBtn.disabled, false);
});

function backend({ stallSetup = false, stallUpload = false } = {}) {
  const pendingUploads = new Set();
  const calls = [], removed = [], receivers = [];
  class Receiver {
    constructor() { receivers.push(this); }
    async start() { return this; }
    async transfer() {
      if (!stallUpload) return;
      let reject;
      const pending = new Promise((resolve, fail) => { reject = fail; });
      pendingUploads.add(reject);
      try { await pending; } finally { pendingUploads.delete(reject); }
    }
    async close() {
      this.closed = true;
      for (const reject of pendingUploads) reject(new Error('Upload cancelled'));
    }
  }
  const phones = [1, 2, 3].map(id => ({ id:`cam-${id}`, ip:`192.0.2.${id}`, serial:`serial-${id}` }));
  const root = path.resolve('configuration-review-test');
  const reviews = new Map();
  const context = vm.createContext({
    config:{ pcIp:'127.0.0.1', wirelessTransferPort:8080 }, job:{ state:'idle' }, captureService:{ running:false },
    CONFIG_REVIEW_ROOT:root, configurationReviews:reviews, path,
    fs:{ mkdirSync() {}, rmSync(directory) { assert.equal(pendingUploads.size, 0); removed.push(directory); } },
    isWithin:(parent, child) => child.startsWith(parent + path.sep),
    selectedPhones:() => phones, currentPhoneIp:async phone => phone.ip, isWireless:() => true,
    WirelessReceiver:Receiver, cameraScopeCli:() => 'camera.py',
    execFileAsync:async (exe, args, options) => {
      calls.push(args);
      if (stallSetup) return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once:true }));
      return { stdout:args.includes('jpg') ? `JPG: file=${args.at(-1)}` : '' };
    }
  });
  vm.runInContext(serverFunction, context);
  return { context, calls, removed, receivers, reviews, pendingUploads };
}

for (const stage of ['setup', 'upload']) {
  test(`cancelling review during ${stage} stops later cameras and cleans up`, async () => {
    const rig = backend({ stallSetup:stage === 'setup', stallUpload:stage === 'upload' });
    const controller = new AbortController();
    const pending = rig.context.createConfigurationReview(controller.signal);
    await tick();
    if (stage === 'upload') assert.equal(rig.pendingUploads.size, 2);
    controller.abort(new Error('Cancelled by user'));
    await assert.rejects(pending, /Cancelled by user/);
    assert.ok(rig.calls.every(args => !args.includes('192.0.2.3')));
    assert.equal(rig.receivers[0].closed, true);
    assert.equal(rig.removed.length, 1);
    assert.equal(rig.reviews.size, 0);
  });
}

test('successful review retains all images until the review is closed', async () => {
  const rig = backend();
  const review = await rig.context.createConfigurationReview(new AbortController().signal);
  assert.equal(review.images.length, 3);
  assert.ok(review.images.every(image => image.ok));
  assert.equal(rig.reviews.size, 1);
  assert.equal(rig.removed.length, 0);
  assert.equal(rig.receivers[0].closed, true);
});
