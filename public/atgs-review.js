'use strict';
const $ = id => document.getElementById(id);
if (new URLSearchParams(location.search).get('embedded') === '1') document.querySelector('header').hidden = true;
let runs = [], wanted = new URLSearchParams(location.search).get('run') || localStorage.getItem('atgs-review-run'), displayed = null, pending = false;
let refreshVersion = 0, refreshing = false;
async function api(route, value) { const response = await fetch('/api/atgs' + route, value === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) }); const data = await response.json(); if (!response.ok) throw new Error(data.error || 'AT-GS request failed.'); return data; }
function notice(message, error = false) { $('notice').hidden = !message; $('notice').textContent = message; $('notice').classList.toggle('error', error); }
function renderState() {
  const run = runs.find(r => r.id === $('runs').value), state = run?.viewer?.state;
  $('open').disabled = pending || !run || ['starting', 'ready'].includes(state);
  $('stop').disabled = pending || !['starting', 'ready'].includes(state);
  if (state === 'ready') {
    const url = '/atgs-viewer.html?run=' + run.id;
    if (displayed !== run.id) { $('viewer').src = url; displayed = run.id; }
    $('viewer').hidden = false; $('empty').hidden = true; $('popout').href = url; $('popout').hidden = false;
    notice('');
  } else {
    if (displayed) { $('viewer').removeAttribute('src'); displayed = null; }
    $('viewer').hidden = true; $('empty').hidden = false; $('popout').hidden = true;
    if (state === 'starting') notice('Starting the native surface renderer…');
    if (state === 'failed') notice(run.viewer.error || 'Renderer failed to start.', true);
  }
}
async function refresh() {
  const version = ++refreshVersion;
  refreshing = true;
  try {
    const data = await api('');
    if (version !== refreshVersion) return;
    // Read the selection after the response: the user may have changed it while waiting.
    const selected = wanted || $('runs').value;
    runs = data.runs.filter(r => r.state === 'trained');
    const rows = runs.map(r => ({ label: `${r.session} · ${r.frames} frames${r.external ? ' · existing experiment' : ''} · ${r.id.slice(0, 6)}`, value: r.id }));
    if (runs.some(r => r.id === selected)) wanted = null;
    else if (wanted) { rows.unshift({ label: 'Selected run is not trained yet', value: '' }); notice('The selected run is not trained yet. Wait for it to finish or choose another trained run.'); }
    atgsControls.setOptions($('runs'), rows, wanted ? '' : selected);
    renderState();
  } finally { if (version === refreshVersion) refreshing = false; }
}
async function perform(fn) { if (pending) return; pending = true; renderState(); try { await fn(); } catch (e) { notice(e.message, true); } finally { pending = false; $('open').disabled = !$('runs').value; $('stop').disabled = !runs.some(r => r.id === $('runs').value && ['starting', 'ready'].includes(r.viewer?.state)); } }
$('refresh').onclick = () => perform(refresh);
$('runs').onchange = () => { wanted = null; localStorage.setItem('atgs-review-run', $('runs').value); notice(''); renderState(); };
$('open').onclick = () => perform(async () => { localStorage.setItem('atgs-review-run', $('runs').value); await api('/viewer', { run: $('runs').value }); await refresh(); });
$('stop').onclick = () => perform(async () => { await api('/viewer/stop', { run: $('runs').value }); notice('Renderer stopped. GPU memory released.'); await refresh(); });
$('importForm').onsubmit = e => { e.preventDefault(); perform(async () => { const run = await api('/import', { directory: $('importPath').value.trim() }); wanted = run.id; $('importDetails').open = false; await refresh(); }); };
window.addEventListener('message', e => { if (e.origin === location.origin && e.source === window.parent && e.data?.type === 'atgs-pause') $('viewer').contentWindow?.postMessage({ type: 'atgs-pause' }, location.origin); });
document.addEventListener('visibilitychange', () => { if (document.hidden) $('viewer').contentWindow?.postMessage({ type: 'atgs-pause' }, location.origin); });
refresh().catch(e => notice(e.message, true));
setInterval(() => { if (!pending && !refreshing && !document.hidden) refresh().catch(e => notice(e.message, true)); }, 2000);
