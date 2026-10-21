// Run with Bun in a private lab directory; stdin is the only credential/input channel.
import { createInterface } from 'node:readline';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const backend = process.env.BABEL_APPLIED_BACKEND_ROOT;
if (!backend) throw new Error('BABEL_APPLIED_BACKEND_ROOT is required.');
const realFetch = globalThis.fetch;
let active;
let requests = 0;
let knownCost = 0;
let unknownCost = false;
let remoteRequests = 0;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function redact(text) {
  const clean = active?.key ? String(text).split(active.key).join('[REDACTED]') : String(text);
  return clean.replace(/(https?:\/\/[^\s"<>?]+)\?[^\s"<>]*/g, '$1?[REDACTED]');
}
globalThis.fetch = async (input, init) => {
  if (active?.mode === 'remote-baseline') {
    const base = active.settings.backendBaseUrl.replace(/\/+$/, '');
    if (init?.method !== 'POST' || !['/api/draft/generate/stream', '/api/draft/generate'].some(endpoint => String(input) === `${base}${endpoint}`)) {
      throw new Error('Remote baseline blocked a non-drafting endpoint.');
    }
    if (remoteRequests >= active.limits.maxProviderRequests) throw new Error('Remote draft HTTP request boundary reached.');
    remoteRequests++;
    const prefix = path.join(active.artifactDir, `remote-${String(remoteRequests).padStart(4, '0')}`);
    const captured = [];
    if (init.body instanceof FormData) {
      for (const [name, value] of init.body.entries()) captured.push(typeof value === 'string'
        ? { name, value } : { name, mimeType: value.type, bytes: value.size, sha256: digest(new Uint8Array(await value.arrayBuffer())) });
    } else captured.push({ body: String(init.body) });
    await writeFile(`${prefix}.request.json`, redact(JSON.stringify(captured)), { flag: 'wx' });
    const started = Date.now();
    const response = await realFetch(input, { ...init, redirect: 'error' });
    const text = await response.text();
    await writeFile(`${prefix}.response.txt`, redact(text), { flag: 'wx' });
    active.calls.push({ request: remoteRequests, status: response.status, latencyMs: Date.now() - started,
      responseSha256: digest(text), prefix, usage: null, costUsd: null, serverPromptSha256: null });
    return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers });
  }
  if (!active || String(input) !== 'https://openrouter.ai/api/v1/chat/completions' || init?.method !== 'POST') {
    throw new Error('Native LLM replay blocked a non-drafting network request.');
  }
  if (requests >= active.limits.maxProviderRequests || knownCost >= active.limits.maxCostUsd || unknownCost) {
    throw new Error('Native LLM replay request/cost boundary reached (unknown usage also stops further requests).');
  }
  const body = JSON.parse(String(init.body));
  if (body.model !== active.settings.model || body.reasoning?.effort !== active.settings.reasoningEffort || body.reasoning?.exclude !== true) {
    throw new Error('Native provider request differs from the explicit model/reasoning snapshot.');
  }
  requests++;
  const prefix = path.join(active.artifactDir, `provider-${String(requests).padStart(4, '0')}`);
  const bodyText = String(init.body);
  const messagesSha256 = digest(JSON.stringify(body.messages));
  const systemPromptSha256 = digest(JSON.stringify(body.messages.filter(message => message.role === 'system')));
  await writeFile(`${prefix}.request.json`, redact(bodyText), { flag: 'wx' });
  const started = Date.now();
  let response, text;
  try {
    response = await realFetch(input, { ...init, redirect: 'error' });
    text = await response.text();
  } catch (error) {
    unknownCost = true;
    active.calls.push({ request: requests, messagesSha256, systemPromptSha256, prefix,
      status: null, usage: null, costUsd: null, error: 'Transport failed; provider spend is unknown.' });
    throw error;
  }
  await writeFile(`${prefix}.response.txt`, redact(text), { flag: 'wx' });
  let finalUsage = null;
  let responseModel = null;
  const payloads = /^\s*(?:data:|:)/.test(text)
    ? text.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).filter(line => line && line !== '[DONE]')
    : [text];
  for (const payload of payloads) {
    try {
      const parsed = JSON.parse(payload);
      if (parsed.usage) finalUsage = parsed.usage;
      if (parsed.model) responseModel = parsed.model;
    } catch { /* The production transport owns parse/error semantics. */ }
  }
  const cost = typeof finalUsage?.cost === 'number' && Number.isFinite(finalUsage.cost) ? finalUsage.cost : null;
  if (cost === null) unknownCost = true;
  else knownCost += cost;
  active.calls.push({ request: requests, status: response.status, latencyMs: Date.now() - started,
    messagesSha256, systemPromptSha256, requestSha256: digest(bodyText), responseSha256: digest(text),
    model: responseModel, usage: finalUsage, costUsd: cost, prefix });
  return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers });
};
const gold = process.env.BABEL_APPLIED_GOLD_ROOT;
if (!gold) throw new Error('BABEL_APPLIED_GOLD_ROOT is required.');
const { generateDraftStream } = await import(pathToFileURL(path.join(gold, 'src/core/backend-client.ts')).href);
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  let command;
  try {
    command = JSON.parse(line);
    active = { key: command.apiKey, settings: command.settings, limits: command.limits, artifactDir: command.artifactDir, mode: command.mode, calls: [] };
    if (!active.key || !active.settings?.model || active.settings.reasoningEffort !== 'medium') {
      throw new Error('Explicit credential, model, and medium reasoning are required.');
    }
    const rows = command.rows;
    if (!Array.isArray(rows) || rows.some(row => Object.keys(row).some(key => !['rowId', 'speakerKey', 'processedRecordingId', 'startSeconds', 'endSeconds', 'text', 'index'].includes(key)))) {
      throw new Error('Only native local-draft rows may enter LLM inference.');
    }
    const payload = { projectPreset: command.settings.projectPreset, jobId: command.taskId,
      draftSessionId: `${command.taskId}:${randomUUID()}`, rows,
      model: command.settings.model, serviceTier: command.settings.serviceTier,
      reasoningEffort: command.settings.reasoningEffort, openRouterApiKey: active.key };
    let result;
    let nativeSystemPromptSha256 = null;
    if (command.mode === 'remote-baseline') {
      if (command.allowUnmeteredRemoteBaseline !== true) throw new Error('Remote baseline requires explicit opaque-spend acknowledgement.');
      const tracks = command.settings.audioInputEnabled ? await Promise.all(command.tracks.map(async track => ({
        trackId: track.trackId, speakerKey: track.lane, trackLabel: track.trackLabel, source: 'native-selected-audio',
        mimeType: 'audio/wav', blob: new Blob([await readFile(track.path)], { type: 'audio/wav' })
      }))) : [];
      // Preserve native stream/session reconciliation and multipart construction.
      result = await generateDraftStream(command.settings.backendBaseUrl, payload, {}, tracks);
    } else if (command.mode === 'local-candidate') {
      const { generateDraft } = await import(pathToFileURL(path.join(backend, 'src/apps/drafting/service.ts')).href);
      const { buildSystemPrompt } = await import(pathToFileURL(path.join(backend, 'src/apps/drafting/prompt.ts')).href);
      const { getProjectPresetOrThrow } = await import(pathToFileURL(path.join(backend, 'src/apps/drafting/project-presets.ts')).href);
      const audioTracks = command.settings.audioInputEnabled ? await Promise.all(command.tracks.map(async track => ({
        trackId: track.trackId, speakerKey: track.lane, trackLabel: track.trackLabel,
        fileName: `${track.trackId}.wav`, mimeType: 'audio/wav', bytes: new Uint8Array(await readFile(track.path))
      }))) : [];
      nativeSystemPromptSha256 = digest(buildSystemPrompt(getProjectPresetOrThrow(command.settings.projectPreset)));
      result = await generateDraft(payload, {
        apiKey: active.key, model: command.settings.model, testMode: false, audioTracks,
        // Serial dispatch makes request/cost limits effective between native row attempts.
        rowConcurrency: 1
      });
    } else throw new Error('Explicit remote-baseline or local-candidate LLM mode is required.');
    const warnings = result.draftRows.flatMap(row => row.warnings);
    const incomplete = result.summary.failedRows > 0 || warnings.some(warning => /^(rewrite_error|audio_input_error:)/.test(warning));
    const totals = command.mode === 'remote-baseline'
      ? { remoteDraftHttpRequests: remoteRequests, providerRequests: null, knownCostUsd: null, costComplete: false,
          unavailableReason: 'Production drafting endpoint does not expose provider usage, costs, or server prompt hashes.' }
      : { providerRequests: requests, knownCostUsd: knownCost, costComplete: !unknownCost };
    const output = { id: command.id, result, calls: active.calls, nativeSystemPromptSha256, mode: command.mode,
      totals, incomplete, costBoundaryExceeded: command.mode === 'local-candidate' && knownCost > active.limits.maxCostUsd };
    process.stdout.write(`${redact(JSON.stringify(output))}\n`);
  } catch (error) {
    const totals = active?.mode === 'remote-baseline'
      ? { remoteDraftHttpRequests: remoteRequests, providerRequests: null, knownCostUsd: null, costComplete: false }
      : { providerRequests: requests, knownCostUsd: knownCost, costComplete: !unknownCost };
    process.stdout.write(`${redact(JSON.stringify({ id: command?.id, error: error instanceof Error ? error.message : String(error),
      calls: active?.calls ?? [], totals }))}\n`);
  } finally { active = undefined; }
}
