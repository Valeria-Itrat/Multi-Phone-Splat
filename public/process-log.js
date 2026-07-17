const logElement = document.querySelector('#processLog');
const stateElement = document.querySelector('#logState');
const phaseElement = document.querySelector('#logPhase');
const updatedElement = document.querySelector('#logUpdated');
const autoFollow = document.querySelector('#autoFollow');

function formatLogs(job) {
  return job.logs?.length
    ? job.logs.map(item => `[${new Date(item.time).toLocaleTimeString()}] ${item.text}`).join('\n')
    : 'Ready for configuration or synchronization.';
}

async function refreshLog() {
  try {
    const response = await fetch('/api/job', { cache: 'no-store' });
    if (!response.ok) throw new Error('Control system unavailable');
    const job = await response.json();
    const state = String(job.state || 'idle').toLowerCase();
    stateElement.textContent = state.toUpperCase();
    stateElement.className = state;
    phaseElement.textContent = job.failure || job.phase || 'Ready';
    const nextText = formatLogs(job);
    if (logElement.textContent !== nextText) logElement.textContent = nextText;
    if (autoFollow.checked) logElement.scrollTop = logElement.scrollHeight;
    updatedElement.textContent = new Date().toLocaleTimeString('en-US', { hour12: false });
  } catch (error) {
    stateElement.textContent = 'OFFLINE';
    stateElement.className = 'failed';
    phaseElement.textContent = error.message;
  }
}

refreshLog();
setInterval(refreshLog, 800);
