const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

class Option {
  constructor(label, value) { this.label = label; this.value = value; }
}
function select() {
  return {
    options: [], value: '', replacements: 0,
    replaceChildren(...rows) { this.options = rows; this.value = rows[0]?.value || ''; this.replacements++; }
  };
}
function harness(saved = null) {
  const elements = new Map([['runs', select()]]);
  const element = id => {
    if (!elements.has(id)) elements.set(id, { classList: { toggle() {} }, removeAttribute() {}, contentWindow: { postMessage() {} } });
    return elements.get(id);
  };
  const requests = [], intervals = [];
  const context = vm.createContext({
    window: { addEventListener() {} },
    document: { getElementById: element, querySelectorAll: () => [], addEventListener() {} },
    Option, URLSearchParams, location: { search: '', origin: 'http://localhost' },
    localStorage: { getItem: () => saved, setItem() {} },
    fetch: () => new Promise(resolve => requests.push(data => resolve({ ok: true, json: async () => data }))),
    setInterval: fn => intervals.push(fn)
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/atgs-controls.js'), 'utf8'), context);
  context.atgsControls = context.window.atgsControls;
  const start = () => vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/atgs-review.js'), 'utf8'), context);
  const refresh = () => vm.runInContext('refresh()', context);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  return { context, element, requests, intervals, start, refresh, settle, control: context.atgsControls };
}
const run = (id, extra = {}) => ({ id, session: id, frames: 10, state: 'trained', ...extra });

test('unchanged AT-GS options retain their nodes and the selected run across polls', () => {
  const { control } = harness(), source = select();
  const rows = [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }];
  control.setOptions(source, rows);
  source.value = 'b';
  const original = source.options;
  for (let i = 0; i < 3; i++) control.setOptions(source, rows);
  assert.equal(source.options, original);
  assert.equal(source.replacements, 1);
  assert.equal(source.value, 'b');
  control.setOptions(source, [...rows, { value: 'c', label: 'C' }]);
  assert.equal(source.value, 'b');
  control.setOptions(source, [rows[0]]);
  assert.equal(source.value, 'a');
});

test('review does not replace options when renderer status changes', async () => {
  const h = harness(); h.start();
  h.requests.shift()({ runs: [run('a'), run('b')] }); await h.settle();
  const source = h.element('runs'), original = source.options;
  source.value = 'b'; source.onchange();
  const pending = h.refresh();
  h.requests.shift()({ runs: [run('a'), run('b', { viewer: { state: 'ready' } })] });
  await pending;
  assert.equal(source.options, original);
  assert.equal(source.value, 'b');
  assert.equal(h.element('viewer').src, '/atgs-viewer.html?run=b');
});

test('a selection made during a request wins over earlier saved selection', async () => {
  const h = harness('a'); h.start();
  h.requests.shift()({ runs: [run('a'), run('b')] }); await h.settle();
  const pending = h.refresh();
  h.element('runs').value = 'b'; h.element('runs').onchange();
  h.requests.shift()({ runs: [run('a'), run('b')] }); await pending;
  assert.equal(h.element('runs').value, 'b');
});

test('older review responses cannot overwrite a newer library or renderer state', async () => {
  const h = harness(); h.start();
  const old = h.requests.shift();
  const pending = h.refresh();
  h.requests.shift()({ runs: [run('new', { viewer: { state: 'ready' } })] }); await pending;
  old({ runs: [run('old')] }); await h.settle();
  assert.equal(h.element('runs').value, 'new');
  assert.equal(h.element('viewer').src, '/atgs-viewer.html?run=new');
});

test('polling waits for the previous response and preserves an unavailable-run placeholder', async () => {
  const h = harness('not-trained'); h.start();
  h.intervals[0]();
  assert.equal(h.requests.length, 1);
  h.requests.shift()({ runs: [run('a')] }); await h.settle();
  const original = h.element('runs').options;
  assert.equal(h.element('runs').value, '');
  h.intervals[0]();
  h.requests.shift()({ runs: [run('a')] }); await h.settle();
  assert.equal(h.element('runs').options, original);
  h.element('runs').value = 'a'; h.element('runs').onchange();
  const pending = h.refresh();
  h.requests.shift()({ runs: [run('a')] }); await pending;
  assert.equal(h.element('runs').options.length, 1);
  assert.equal(h.element('runs').value, 'a');
});
