import { mkdir, readFile, readdir, stat } from 'node:fs/promises';
import { appendFileSync, createReadStream, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { chromium } from 'playwright';
import { setTimeout as delay } from 'node:timers/promises';

const options = {};
for (let index = 2; index < process.argv.length; index += 2) {
  const name = process.argv[index], value = process.argv[index + 1];
  if (!['--extension', '--profile', '--coordinator', '--browser', '--run-dir'].includes(name) || !value) throw new Error(`Invalid worker argument: ${name}`);
  options[name.slice(2)] = value;
}
if (!options.extension || !options.profile || !options.coordinator) throw new Error('Supply --extension BUILT_GOLD --profile DEDICATED_PROFILE --coordinator HTTPS_OR_LOOPBACK_URL [--browser CHROME] [--run-dir DURABLE_RUN]');
const endpoint = new URL(options.coordinator);
if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
    !(endpoint.protocol === 'https:' || endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname))) {
  throw new Error('The coordinator must be HTTPS or HTTP loopback, without credentials/query/fragment.');
}
const extension = path.resolve(options.extension), profile = path.resolve(options.profile);
const runDir = path.resolve(options['run-dir'] ?? path.join(profile, 'zipenhancer-worker-run'));
await mkdir(runDir, { recursive: true });
const files = Object.fromEntries(['status.json', 'checkpoint.json', 'events.jsonl', 'worker.log', 'STOP', 'run.lock'].map(name => [name, path.join(runDir, name)]));
if (existsSync(files['run.lock'])) {
  const owner = JSON.parse(readFileSync(files['run.lock'], 'utf8'));
  let alive = true;
  try { process.kill(owner.pid, 0); } catch (error) { if (error.code === 'ESRCH') alive = false; else throw error; }
  if (alive) throw new Error(`Run directory is already owned by PID ${owner.pid}. Do not start a second donor.`);
  unlinkSync(files['run.lock']);
}
writeFileSync(files['run.lock'], JSON.stringify({ pid: process.pid }), { flag: 'wx' });
const startedAt = new Date().toISOString(), attempt = randomUUID();
let state = 'initializing', phase = 'fingerprinting', context, page, browserPid, stopReason, exitCode = 0, stopTimer;
let identity, checkpoint = { completedJobs: 0, failedJobs: 0, sessions: {} };
let latest = {}, lastActualActivity = startedAt, lastReceiptAt, initialCompletedJobs = 0;
const cancellation = new AbortController();
function atomic(file, value) {
  writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
}
function event(type, details = {}) {
  const entry = { time: new Date().toISOString(), attempt, type, ...details };
  const line = JSON.stringify(entry);
  appendFileSync(files['events.jsonl'], `${line}\n`);
  appendFileSync(files['worker.log'], `${line}\n`);
  console.log(line);
}
function status(extra = {}) {
  atomic(files['status.json'], { state, phase, attempt, pid: process.pid, startedAt,
    heartbeatAt: new Date().toISOString(), elapsedSeconds: Math.round((Date.now() - Date.parse(startedAt)) / 1000),
    lastActualActivity, completedJobs: checkpoint.completedJobs, failedJobs: checkpoint.failedJobs,
    jobsPerHour: (checkpoint.completedJobs - initialCompletedJobs) * 3600000 / Math.max(1, Date.now() - Date.parse(startedAt)),
    queuedJobs: null, totalJobs: null, etaSeconds: null, spend: 0,
    inFlightJobs: latest.state === 'busy' ? 1 : 0, worker: latest, ...extra });
}
function stop(reason) {
  if (stopReason) return;
  stopReason = reason; state = 'stopping'; phase = 'cancelling-lease';
  event('stop-requested', { reason, cancellationBoundSeconds: 6 }); status(); cancellation.abort();
  stopTimer = setTimeout(() => {
    // This fallback is not a graceful stop: the unacknowledged lease may run again.
    try {
      if (browserPid) {
        if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(browserPid), '/T', '/F'], { timeout: 1000, stdio: 'ignore' });
        else process.kill(browserPid, 'SIGKILL');
      }
    } catch { /* Preserve timeout evidence even if the dedicated browser already exited. */ }
    state = 'failed'; phase = 'shutdown-timeout';
    event('force-stop', { risk: 'In-flight, unacknowledged work may be repeated after its coordinator lease expires.' });
    status({ exitCode: 2, finishedAt: new Date().toISOString() });
    try { unlinkSync(files['run.lock']); } catch { /* Already released. */ }
    process.exit(2);
  }, 5000);
}
const onInterrupt = () => stop('SIGINT'), onTerminate = () => stop('SIGTERM');
process.on('SIGINT', onInterrupt); process.on('SIGTERM', onTerminate);
let lastHeartbeat = 0;
const controls = setInterval(() => {
  if (existsSync(files.STOP)) stop('STOP file');
  if (Date.now() - lastHeartbeat >= 10000) {
    lastHeartbeat = Date.now();
    event('heartbeat', { state, phase, lastActualActivity });
  }
  status();
}, 1000);
async function guard(promise) {
  if (stopReason) { void promise.catch(() => {}); throw new Error('Worker stopping'); }
  return new Promise((resolve, reject) => {
    const onStop = () => reject(new Error('Worker stopping'));
    cancellation.signal.addEventListener('abort', onStop, { once: true });
    Promise.resolve(promise).then(value => {
      cancellation.signal.removeEventListener('abort', onStop); resolve(value);
    }, error => {
      cancellation.signal.removeEventListener('abort', onStop); reject(error);
    });
  });
}
try {
  event('ownership', { runDir, status: files['status.json'], events: files['events.jsonl'], log: files['worker.log'],
    stop: `Create ${files.STOP} or send SIGINT/SIGTERM`,
    resume: 'Remove STOP and rerun the identical command with the same profile, run directory, extension, and coordinator.',
    restartBoundary: 'Completed coordinator acknowledgements are retained. Cancellation aborts the current lease; only an unacknowledged unit may run again after coordinator reconciliation/expiry. Replacement is advertised only after installed-model WebGPU readiness succeeds.' });
  status();
  if (existsSync(files.STOP)) stop('STOP file exists at startup');
  if (stopReason) throw new Error('Worker stopping');
  const manifest = JSON.parse(await readFile(path.join(extension, 'manifest.json'), 'utf8'));
  if (manifest.name !== 'Babel Gold Drafting') throw new Error('The worker requires the built Gold Drafting extension.');
  const inventory = [];
  async function collect(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error('The pinned extension must not contain symbolic links.');
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await collect(file);
      else if (entry.isFile()) inventory.push({ file, bytes: (await stat(file)).size });
    }
  }
  await collect(extension); inventory.sort((a, b) => a.file.localeCompare(b.file));
  const hash = createHash('sha256');
  const totalBytes = inventory.reduce((sum, entry) => sum + entry.bytes, 0);
  let completedBytes = 0, lastHashStatus = 0;
  for (const entry of inventory) {
    hash.update(path.relative(extension, entry.file).replaceAll('\\', '/')); hash.update('\0');
    for await (const chunk of createReadStream(entry.file)) {
      if (stopReason) throw new Error('Worker stopping');
      hash.update(chunk); completedBytes += chunk.length;
      if (Date.now() - lastHashStatus >= 1000) {
        lastHashStatus = Date.now(); lastActualActivity = new Date().toISOString();
        status({ fingerprint: { completedBytes, totalBytes } });
      }
    }
    hash.update('\0');
  }
  identity = { extensionSha256: hash.digest('hex'), extension, profile, coordinator: endpoint.href.replace(/\/+$/, ''), browser: options.browser ?? 'playwright-chromium' };
  if (existsSync(files['checkpoint.json'])) {
    const saved = JSON.parse(await readFile(files['checkpoint.json'], 'utf8'));
    if (JSON.stringify(saved.identity) !== JSON.stringify(identity)) throw new Error('Run checkpoint belongs to different extension/profile/coordinator/browser inputs. Use a separate run directory; do not mix donor accounting.');
    checkpoint = saved;
  } else checkpoint = { ...checkpoint, identity };
  initialCompletedJobs = checkpoint.completedJobs;
  atomic(files['checkpoint.json'], checkpoint);
  await mkdir(profile, { recursive: true });
  phase = 'launching-dedicated-browser'; status();
  context = await chromium.launchPersistentContext(profile, { timeout: 4000,
    headless: true, ...(options.browser ? { executablePath: options.browser } : {}),
    ignoreDefaultArgs: ['--disable-extensions'], args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`] });
  context.on('close', () => { if (!stopReason) stop('Dedicated browser closed'); });
  const cdp = await guard(context.browser().newBrowserCDPSession());
  const processInfo = await guard(cdp.send('SystemInfo.getProcessInfo'));
  browserPid = Number(processInfo.processInfo.find(process => process.type === 'browser')?.id);
  if (!Number.isSafeInteger(browserPid) || browserPid <= 0) throw new Error('Cannot identify the dedicated browser for bounded shutdown.');
  await cdp.detach();
  const isGold = worker => new URL(worker.url()).pathname === `/${manifest.background.service_worker}`;
  const background = context.serviceWorkers().find(isGold) ?? await guard(context.waitForEvent('serviceworker', { predicate: isGold, timeout: 30000 }));
  page = await context.newPage();
  await guard(page.goto(`chrome-extension://${new URL(background.url()).host}/options.html`));
  if (stopReason) throw new Error('Worker stopping');
  await guard(page.evaluate(async coordinator => {
    const key = 'babel_gold_drafting_settings';
    const saved = (await chrome.storage.local.get(key))[key] ?? {};
    await chrome.storage.local.set({ [key]: { ...saved, volunteerInferenceEnabled: true, audioEnhancementBaseUrl: coordinator } });
  }, identity.coordinator));
  state = 'running'; phase = 'waiting-for-admission';
  let ready = false, previous = '', startupDeadline = Date.now() + 60000;
  while (!stopReason) {
    latest = await guard(page.evaluate(() => chrome.runtime.sendMessage({ type: 'babel-l0-volunteer', target: 'background', action: 'status' })));
    if (!latest || typeof latest.state !== 'string') throw new Error('The GPU worker returned no lifecycle status.');
    if (latest.lastActivityAt) lastActualActivity = latest.lastActivityAt;
    const serialized = JSON.stringify(latest);
    if (serialized !== previous) { previous = serialized; lastActualActivity = new Date().toISOString(); event('worker-status', { worker: latest }); }
    if (latest.sessionId) {
      let sequence = checkpoint.sessions[latest.sessionId] ?? 0;
      for (const receipt of latest.receipts ?? []) {
        if (receipt.sequence <= sequence) continue;
        if (receipt.sequence !== sequence + 1) throw new Error('A completion receipt gap prevents truthful donor accounting. Reconcile coordinator results before resuming.');
        if (receipt.ok) checkpoint.completedJobs++; else checkpoint.failedJobs++;
        sequence = receipt.sequence; checkpoint.sessions[latest.sessionId] = sequence;
        checkpoint.lastReceipt = { sessionId: latest.sessionId, ...receipt };
        atomic(files['checkpoint.json'], checkpoint); event('completion-receipt', { sessionId: latest.sessionId, receipt });
        lastReceiptAt = receipt.completedAt;
      }
    }
    phase = latest.state === 'busy' ? (latest.progress?.phase ?? 'downloading-originals') : latest.state;
    state = latest.state === 'error' ? 'waiting-on-coordinator' : 'running';
    status({ lastReceiptAt });
    if (!ready && ['connected', 'busy'].includes(latest.state)) { ready = true; event('ready'); console.log('Gold swarm GPU worker connected'); }
    if (!ready && Date.now() > startupDeadline) throw new Error(`GPU worker admission failed: ${latest.detail || latest.state}`);
    await guard(delay(250));
  }
} catch (error) {
  if (!stopReason) { exitCode = 1; event('error', { message: error instanceof Error ? error.message : String(error) }); stop('Failure'); }
} finally {
  clearInterval(controls);
  if (!stopReason) stop('Worker exit');
  try {
    // Persist opt-out first so a recovered service worker cannot admit more work.
    if (page && !page.isClosed()) await page.evaluate(async () => {
      const key = 'babel_gold_drafting_settings';
      const saved = (await chrome.storage.local.get(key))[key] ?? {};
      await chrome.storage.local.set({ [key]: { ...saved, volunteerInferenceEnabled: false } });
      await chrome.runtime.sendMessage({ type: 'babel-l0-volunteer', target: 'offscreen', action: 'stop' });
    }).catch(() => {});
    await context?.close();
  } catch (error) { exitCode = 1; event('shutdown-error', { message: error instanceof Error ? error.message : String(error) }); }
  clearTimeout(stopTimer);
  state = exitCode ? 'failed' : 'stopped'; phase = 'terminal';
  event('exit', { exitCode, completedJobs: checkpoint.completedJobs, failedJobs: checkpoint.failedJobs });
  status({ exitCode, finishedAt: new Date().toISOString(), lastReceiptAt, inFlightJobs: 0 });
  process.removeListener('SIGINT', onInterrupt); process.removeListener('SIGTERM', onTerminate);
  unlinkSync(files['run.lock']); process.exitCode = exitCode;
}
