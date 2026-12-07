# Babel Gold Drafting Extension

## Install and build

Requires Node.js 22.14+, the shared platform at `../../shared/babel-extension-platform` and the inference
packages at `../../shared/babel-inference` (`@nominy/babel-inference-core`: inference contracts, DSP, CTC/LLM-text
decoding, morphology and decode-record assembly; private repo `Nominy/babel-inference`).
The source identity hashes the actual installed package bytes, including line endings. Check out the
shared platform with this repository's attributes file before installing dependencies, even on Windows
or when using a parent checkout (babel-inference pins LF through its own `.gitattributes`). From this directory,
for fresh shared checkouts:

```sh
mkdir -p ../../shared
git clone --no-checkout -c "core.attributesfile=$PWD/.github/actions/checkout-private-dependencies/shared.gitattributes" \
  https://github.com/Nominy/babel-extension-platform.git ../../shared/babel-extension-platform
git -C ../../shared/babel-extension-platform checkout --detach 6a6dd1b205b89f9ab8c0b8352df1f445cbd40f9d
git clone --no-checkout https://github.com/Nominy/babel-inference.git ../../shared/babel-inference
git -C ../../shared/babel-inference checkout --detach 16a25297b3fe8210e999846d7a9d3469f4dd4c71
```

For an existing shared checkout, do not discard local changes. After saving them, configure its
`core.attributesfile` to the absolute path of the file above and create a fresh checkout of the pinned
commit; changing attributes alone does not rewrite files already checked out. Preserve this configuration
when relocating the repositories. The seven explicit CRLF paths reproduce the previously approved
integration bytes; the remaining text uses LF. This does not normalize hashes or authorize changed source.
CI clones both at the pins in `.github/actions/checkout-private-dependencies/action.yml` with read-only deploy keys
(secrets `BABEL_EXTENSION_PLATFORM_SSH_KEY`, `BABEL_INFERENCE_SSH_KEY`, `BABEL_HELPER_REPLAY_SSH_KEY`).

From this directory:

```sh
npm --prefix ../../shared/babel-extension-platform ci
npm --prefix ../../shared/babel-inference ci
npm ci
npm run build
```

Load `babel-gold-drafting-extension/` unpacked in `chrome://extensions`. Run `npm run build` to rebuild that folder, then reload the extension and refresh the Babel dashboard. Keep Babel Helper installed for native editor replacement and word navigation. Options offers **Run on: This PC / Remote GPU**, plus an independent **LLM refinement** switch, off by default.

`build` preserves the version. Use `npm run version:patch` explicitly when preparing a new release. The manifest includes the official public identity key so the unpacked extension keeps its normal broker identity.

### 0.4.13

Extension only: no model, worker or coordinator change. 0.4.12 and 0.4.13 clients and volunteers work with each other.

- Timestamps never keep leaving out a speaker (C-TIME-2). The task's speakers are the lanes in its transcript
  metadata, for any speaker count. Automatic timing now waits until every speaker's Original audio is captured,
  instead of timing the speakers it has. Only **Draft** or **Regenerate** times a task with a speaker's audio still
  missing. A timing cached without a speaker, on This PC or on the Remote GPU, is used only until audio arrives that
  covers that speaker. Then the task is timed again with every speaker. Before this, a timing made too early was cached
  and reused, and Draft left that speaker's rows empty ("Not drafted (no audio captured)").

### 0.4.12

Extension only: no model, worker or coordinator change. The local model stays `local-lfm3-ctc-hint-2026-11-13-r1`,
nothing is downloaded again, and 0.4.11 and 0.4.12 clients and volunteers work with each other.

- Helper's comma check (Helper 1.0.334, **Alt + Z** in a segment): the AI broker's new `punctuateText` operation
  sends that one segment's text with the saved OpenRouter key to the review backend and returns it with only its commas
  changed. It is refused without a saved key or with the Helper-AI provider set to Gemini Nano, and it has no local
  substitute. See "Remote GPU and optional LLM".

### 0.4.11

Local model `local-lfm3-ctc-hint-2026-11-13-r1` (1.73 GB) replaces `local-lfm3-ed-c-2026-11-08-r5`. Timing (shared
encoder, segmentation, edges, CTC head) and the LLM-only encoder are unchanged; SHA-matching cached files are reused
(about 1.14 GB is downloaded: the decoder weights and the full tokenizer merge table).

- The LLM decoder reads the row's CTC text (`llm.ctcHint`): the prompt carries `Черновик: ` + the piece's greedy CTC
  text after the audio, and the decoder was trained with it (one pass over 9,829 whole rows). The static cache holds
  6,144 positions (`llm.staticKv`); a piece whose CTC text would not fit decodes from audio only. The draft's execution
  diagnostic counts the runs that carried the text (`textDecoder.ctcHintRuns`).
- Numeral consistency in LLM rows (contract C-TEXT-2): in `digits {СКАЗ: words}` the digits are what the words say
  (`1:30 {СКАЗ: полдевятого}` → `8:30`, `1 {СКАЗ: первая}` → `1-я`), by the numeral rules of the CTC text plus "пол…"
  clock times. No tag is added or removed.
- Measured offline on the reviewed refresh tasks against L2 (q4 decoder, Babel WER per speaker lane): dev tasks drafted
  by the LFM3 model 5.88% → 4.95%; holdout, scored once with everything frozen, 7.56% → 6.18% (2,807 rows, 95% interval
  of the difference −1.71 … −1.06). With capitals, punctuation and tags counted, holdout 17.43% → 15.60%.
- Known: clock times said as a bare hour are often written `7 {СКАЗ: семь}` rather than `7:00`; `[неразборчиво]` is
  written more often than reviewers keep it.
- Remote GPU: the coordinator serves only this release. 0.4.10 and older volunteers are refused until they update;
  drafts on This PC keep working on an old version until Chrome updates it.

### 0.4.10

Extension only: no model or coordinator change.

- A speaker is never left out of a Draft silently. Gold counts every native recording lane of the task, including a
  speaker who has no rows yet, so a 3+ speaker task is timed with all of them. If a lane's Original audio wasn't
  captured, Draft still writes the timed lanes, leaves that lane's rows unchanged (C-DRAFT-1) and says so in the
  status: "Not drafted (no audio captured): Speaker 3".

### 0.4.9

- "3+ speaker drafts" setting (default *treat other speakers as silent*; *loudest other speaker* is experimental;
  *off* refuses): timestamps and Draft for 3–8 speakers on This PC and Remote GPU. See "Three or more speakers".
- Denoising handles 1–8 lanes; existing 2-lane cache entries still hit.

### 0.4.8

Extension only: the local model stays `local-lfm3-ed-c-2026-11-08-r5`, nothing is downloaded again, and the
coordinator release is unchanged.

- Runaway LLM rows (contract C-TEXT-2). A row whose LLM text has more words than 1.2× the row's greedy CTC text plus 4
  (a repetition loop) is stored as the row's CTC text (its timing words under the CTC row polish) and counted in the
  draft's execution diagnostic (`textDecoder.ctcFallbackRows`).
- ё in LLM rows follows Helper's "Unnecessary ё" linter, the rule CTC rows already use. Nothing else of the LLM text
  changes.
- Measured offline on the reviewed refresh tasks against L2 (Babel WER of the r5 text on reviewed rows, the greedy CTC
  text as the replacement): dev 7.45% → 6.86% (3,042 rows); holdout, scored once with the frozen rules,
  9.18% → 7.56% (2,807 rows). The loop rule fired on 8 of the 5,849 rows, every one a loop; the ё rule changed 102.
- Remote GPU drafts get both rules when the volunteer that drafts them runs 0.4.8. 0.4.7 and 0.4.8 clients and
  volunteers work with each other.

### 0.4.7

Local model `local-lfm3-ed-c-2026-11-08-r5` (1.72 GB) replaces `local-lfm3-llm-text-2026-10-31-r1` (2.56 GB).
Timing (shared encoder, segmentation, edges, CTC head) is unchanged; SHA-matching cached files are reused.

- LLM-only distilled encoder (`llm.encoder`, a byte patch of the shared graph). Rows up to 150 s are decoded
  whole (`llm.wholeRowMaxSeconds`).
- Decoder projections are 4-bit; the `lm_head` stays Q8.
- Lossless speculative decoding (`llm.speculative`): each run verifies at most 2 tokens drafted from the CTC text
  (`maxRunTokens` 3), and only the tokens greedy decoding would select are kept.
- Static KV decoder graph (`llm.staticKv`, required): global layers use a 4096-position cache and sliding-window
  layers a 256-slot ring. Decoder runs of 1–3 tokens replay ORT WebGPU captured graphs; prefill runs uncaptured in
  512-token chunks. If capture fails at session creation, the same graph runs uncaptured. The runtime no longer
  loads the r1–r4 decoders.
- The build patches ORT Web so that captured runs rebind their inputs and preallocated outputs
  (`@nominy/babel-lfm3/build`, upstream microsoft/onnxruntime#33985).
- Validation rows (90): 375 word errors with speculation, 376 greedy (4-bit uncaptured decoder: 375 / 376).
  Decode speed: desktop RTX on Windows (D3D12) 138 tok/s, up from 42 uncaptured greedy; RTX 3060 on Linux (Vulkan)
  101 tok/s, up from 57. On the 3060, speculation gives no further gain.
- Remote GPU and volunteering move to r5 with the coordinator. Until they update, 0.4.6 clients get
  update-required for remote e2e timing and drafting, and their volunteer registrations are refused.

### 0.4.6

- Gold's GPU compute now comes from five packages in `shared/babel-inference`:
  inference-core, ORT WebGPU, LFM3, ZipEnhancer, and the owned inference runtime.
  Chrome messaging, settings, model installation and editor integration remain in Gold.
- Offscreen, volunteer and private/Studio hosts share the same runtime implementation;
  offscreen and volunteer retain one instance per realm, with bounded task caches and encoder reuse.
- Kernel stress, normalization, decoder parity, Zip profiling/export and real-model comparison
  tools live beside the implementations. ORT 1.29 JSEP and ORT 1.30 native WebGPU remain separate.
- No model-weight, inference-policy, default background-work or Chrome permission change.

### 0.4.5

- Fix: *Draft (This PC)* failed with "Couldn't insert the draft. Current transcript row N has no editable transcript
  text. (snapshot-invalid)" (Babel Helper ≤ 1.0.317) or "The transcript changed" on tasks where Babel delivers a
  digit-only segment text as a JSON number (`content: 11` for "11"). Gold now reads segment text through the shared
  runtime's `nativeText` (11 → "11"), the same reader Babel Helper 1.0.318 uses, so Gold's expected snapshot matches
  Helper's and the replacement proceeds (`src/content/transcript-bridge.ts`; e2e `l0.spec.mjs` "segment content
  Babel delivers as a JSON number"). Needs Babel Helper 1.0.318 for the replacement.

### 0.4.4

- Fix: users of 0.4.2–0.4.3 reported the whole PC stuttering (even the mouse cursor) with Gold on. Since 0.4.2 every
  task ran a background Draft-text pass (LFM3 on the GPU right after timestamps, on by default, for reviewers too).
  Measured with the real model on an RTX 5060 Ti (104 s two-lane task, `.runs/goldjank-20261102/pre`): one pass of
  29–31 s per task; in the first 30 s after timestamps GPU utilization averaged 31–34% with peaks of 100%, versus
  8–9% with the setting off; no restart loop and no repeated timing/lookup requests while the task stays open. The pass
  scales with the task's audio length and runs longer on slower GPUs. It is now **off by default** under a new
  setting, *Prepare Draft text in the background (keeps the GPU busy while you work; for L1 drafting only)*
  (`backgroundDraftText`; the old `prepareDraftText` value is ignored, so everyone starts with it off). Draft prepares
  the text when clicked. When turned on, a background pass also yields to Denoise and the sample test, and a cancelled
  pass is never restarted for the same timing.
- Fix (volunteers): render-only `e2e-draft` leases failed with "Full-lane e2e timing … is unavailable or belongs to an
  older model" when the worker already cached a different timing or draft text of the same task; the lease's records
  now replace the cached ones (`requireCachedTask`, `@nominy/babel-inference-runtime/runtime`).

### 0.4.3

- Drafting with only one speaker's Original audio (timing allows a missing peer) no longer deletes the other lane:
  the replacement writes the untimed lane's native rows back unchanged, stops with an error if such a row has no
  times, and the partial-audio decision before refinement shows again (`src/content/overlay.ts`; e2e
  `drafting.spec.mjs` "partial audio requires an explicit decision"). The hole dates back to the 0.2.56 import.
- Faster kernels with unchanged precision: the audio-connector Gemm is register-tiled (vec4 f16 loads, 2×2 outputs
  per thread, two K slices, fp32 sums rounded once), and LayerNorm runs one 64-thread workgroup per row with the same
  anchor-centred two-pass maths. Real e2e graph GPU time: lane window −15.5%, LLM piece −23%; stress harness vs
  float64 passes for every shipped family (fp16 MatMulNBits stays outside the GPU allowlist).

### 0.4.0

Local model `local-lfm3-llm-text-2026-10-31-r1` (bundle about 2.56 GB; `bundleTargetBytes` 2.8 GB): row text now
comes from the LFM3-Audio LLM (experiment 7: fine-tuned GigaAM v4g encoder, concat connector, LFM3-Audio-2B with
merged LoRA, greedy literal Babel markup), decoded in the browser with ONNX Runtime Web 1.30 native WebGPU (q8f16
decoder, MatMulNBits accuracy level 1; browser dev300 WER 5.36%, +0.08 points over PyTorch). The shared encoder
graph (same `e2e/e2e-tag.fp16.onnx` path) is the experiment-7 encoder with a retuned CTC head (used only to time the
LLM's words), the connector (`audio_embeddings`) and no angle head; segmentation/edges are re-bound to it. The
release adds `e2e/text-decoder.json` (default `llm`), `e2e/ctc-targets.json` and `lfm3/*`; the v4g definition is
kept as `model-release.v4g.json` for rollback (copy it over `model-release.json` and rebuild). **Settings → Models →
Text model** can force CTC or LLM; the LLM bundle cannot run CTC text (no angle head or word LM). Remote GPU and GPU
volunteering serve this release as CTC timing plus LLM drafting (see *Shared remote inference*). Until publication, the release's
`modelBaseUrl` is the private loopback supplier `http://127.0.0.1:8798/local-model` (rerun
`make_lfm3_release.py --model-base-url <public URL> --release-json …` to publish).

Admission: hardware WebGPU with `shader-f16` and timestamp queries as before, plus adapter
`maxBufferSize`/`maxStorageBufferBindingSize` of at least the decoder's largest weight (`requiredBufferBytes`
262,144,000 bytes: the Q8 `lm_head`); free VRAM is not measurable from WebGPU, so a GPU without about 3.5 GB free
fails at session creation. **Test clip** must run every graph, including at least one LLM decoder run that ends on a
stop token or its length cap.

### 0.3.2

Local model `local-e2e-tag-v4g-2026-10-27-r1` replaces v4f: v4f continued with the encoder still frozen (encoder
and segmentation/edge heads bit-identical, re-bound unchanged), focused CTC on curly, laughter, single-dash stutter
and row-start units; same decoder, LM and decode biases. The owner approved it from validation (surface/lexical/written
WER 17.07/5.07/8.98 vs 17.18/5.11/9.04, stutter F1 .579 vs .482). Held-out test: surface 17.56 vs 17.62, lexical
5.43 vs 5.45, stutter F1 .645 vs .553; slightly worse written WER (9.39 vs 9.37), laughter F1 (.720 vs .723) and
lint-error rows (209 vs 204). Draft rows pass the project-rule polish layer; update announcements are text-only.

### 0.3.1

Local model `local-e2e-tag-v4f-2026-10-27-r1` replaces v3b. Same frozen GigaAM encoder (bit-identical, so the
accepted segmentation/edge heads are re-bound unchanged); retrained CTC head with vocabulary v2 (atomic `--`/`...`)
and six angle classes (`цитата` renders as ASCII quotes). The decoder adds the lint automaton, whole-row terminal
punctuation and stutter/doubled-letter word checks; the LM is retrained on the corpus-v3 targets. The owner approved
this release from the held-out test comparison (surface WER 17.62 vs 17.73, laughter F1 .723 vs .628, 204 vs 485
lint-error rows; lexical WER 5.45 vs 5.43).

### 0.3.0

One shared GigaAM pipeline replaces ordinary-drafting ensemble/cloud-ASR modes. Choose This PC or a compatible
Remote GPU; optional OpenRouter refinement starts off and preserves the model draft on failure. ZipEnhancer
keeps independent local/remote processing. Projects-page update announcements use Babel's native popup.
The precise Clef error-task workflow from 0.2.55 is preserved. Model setup uses the versioned public supplier.
Quantitative model comparisons remain historical; the owner approved this release after a personal test drive.


`npm run build` is a development build: it emits source maps, reuses verified hashes and copies for unchanged assets, and incrementally synchronizes the owned unpacked directory (including removal of stale files). `npm run build:watch` watches bundles but does not synchronize the unpacked directory; run `npm run sync:unpacked` after a watch rebuild before reloading it. `npm run build:core` is the release build: it rechecks all asset digests, omits source maps and removes maps left by development builds. Packaging invokes `build:core` without updating the unpacked installation. Two ORT loader/WASM pairs are shipped: the 1.29 JSEP pair in `dist/vendor/ort/` (encoder, segmentation and edges graphs) and the separately pinned ORT 1.30 native-WebGPU pair in `dist/vendor/ort-lfm3/`, resolved through `@nominy/babel-lfm3/assets` for the LFM3 text decoder. Gold imports pure helpers/types from `@nominy/babel-lfm3/helpers` and the decoder factory from `/runtime`; the package owns the runtime aliases, pure tests/fixtures and `bench/lfm3-parity` harnesses. Both extension and private-backend builds copy the package-owned assets unchanged. Development input-cache records live in `node_modules/.cache/babel-gold-build/`; removing them forces re-verification on the next development build.

## Shared remote inference

Remote drafting uses the shared E2E protocol, not the legacy ensemble's job format.
The updated coordinator tries compatible official GPU services first, then matching
volunteer L0 replacement workers. A direct private GPU host can still serve this
protocol, but bypassing the coordinator also bypasses swarm fallback. Remote clients
need no local model installation. Gold includes the public coordinator address
below for new or blank configurations, while retaining explicit private endpoints.
Its HTTP spelling is upgraded to HTTPS before use; other remote HTTP servers
remain disallowed outside loopback. This PC stays the default execution location.
Selecting Remote GPU is still an explicit choice; the public service needs no
user API key. Private hosts can use the optional key field.
The API key uses `X-Babel-Remote-Key`; a separate per-task bearer capability
protects timing and draft ownership. Never put either credential in the URL.

The established public address
`https://reviewgen.ovh/a3f73d6cf25fa138be653daaf2d7cd0702c0b2d69c40fb9eaee4e07d4b067dd5`
requires no user API key. Existing clients keep that address and their settings;
the service selects its deployed runtime internally without relaxing negotiated
model identity or per-task ownership checks. Authentication between server components
does not introduce a client credential or a separate user-facing endpoint.

`GET /v1/e2e/capabilities` must succeed before any recording upload. Discovery
asks for this Gold version's `model-release.json` release (`X-Babel-E2E-Release`;
a coordinator may still serve an older release to older clients). A server that
does not serve it (426) or reports another release (e.g. last week's v4g) is
refused with a clear message before any upload, never used for timing.
Admission validates protocol and readiness; the top-level report describes timing
(`llm: false`) and `operations` reports each operation:
`{"e2e-transcribe": {"ready", "llm": false}, "e2e-draft": {"ready", "llm": true}}`.
Each operation retains the advertised release for upload, lookup, draft, segment
and queue requests. The coordinator matches the donor's model/resource digests;
the requester needs no matching local application build. Task ownership, Original
audio identity, result shapes and request cancellation still apply. No paid retry
is introduced by Remote mode.

Remote timing is CTC timing words from the release's shared encoder. Remote
drafting is **LLM row text only**: Gold drafts remotely only while
`operations["e2e-draft"]` is ready with `llm: true`, sends `"text": "llm"`, and
accepts only results whose `models.e2e.llm` is `true`. Without LLM drafting
capacity it shows "Remote drafting needs a volunteer or server with the LLM text
model…" (`RemoteInferenceError` reason `no-llm-drafting`); it never falls back to
CTC text or to This PC. The first draft of a task answers 428
`original-audio-required`; Gold then re-sends the task's Original audio once
(multipart `payload` + `audio:N`, exactly as for timing). Later drafts and
single-row drafts render from the server's cached LLM row text without audio.

Opted-in donors of the current release advertise `e2eModel` (swarm model protocol
`babel-e2e-swarm-model-v2`: release, acoustic hashes and `llm`, the hashes of
`e2e/text-decoder.json` and every `lfm3/*` file it names) only after the current
local bundle has passed its WebGPU test and compatible hardware is available.
Every installed release file must match `model-release.json`. Such a donor offers
`e2e-transcribe` (timing), plus `e2e-draft` only when `llm` is set — for this
release, whose model test cannot pass without running the LLM decoder on WebGPU,
that is every tested install. Drafting is never CTC text. Enhancement remains
independently admitted. Legacy `transcribe`/`draft` leases are never treated as
shared E2E jobs. A draft lease carries the timed decode records and either the
Original audio (the donor runs the LLM draft-text pass and returns its rows with
that LLM row text) or the task's earlier LLM row text (render only); never the
requester's bearer token. Disabling volunteering cancels queued donor execution.
Donors of Gold < 0.4.2 (CTC-text v4g descriptors) are never leased drafting: the
coordinator lets them time only for clients that negotiate v4g, if configured, and
otherwise keeps them for enhancement work only. Deploy the matching coordinator/configuration
first, route `/v1/e2e/*` through it, then distribute the updated donor build.

Windows service checkpoints retain atomic replacement while retrying transient
`EPERM`, `EACCES`, or `EBUSY` rename failures for at most 2.75 seconds of backoff.
The previous checkpoint remains intact until replacement succeeds. Other errors
and exhausted retries still fail; this does not replay inference. After a service
exit, reconcile persisted queued/in-flight work before explicitly resuming.
An SSH tunnel remaining connected does not prove its GPU service is alive.

Readiness and matching model hashes do not establish recognition quality. Verify
actual words on the same Original audio through the public transcription route
after recovery, not merely a nonempty response. If an existing browser profile
produces different words from the same frozen runtime in a clean profile, retain
the old profile for diagnosis and validate the replacement with the deployed
browser/channel. Quarantine prior result-cache files rather than serving their
transcripts after recovery; keep the archive for inspection instead of deleting
it. A clean-profile recovery alone does not identify the faulty cached component.

### Host prerequisites and launch

The host needs Node.js 22.14+, installed project dependencies/Playwright, a
Chromium installation supporting extensions and real WebGPU with `shader-f16`,
a dedicated browser profile, and the pinned bundle supplier reachable **on that
host**. The present private candidate is pinned to
`http://127.0.0.1:8798/local-model`; a weak-PC client cannot supply that URL to a
different host merely by selecting Remote. Copy/provision the retained accepted
bundle privately on the GPU host using the existing supplier machinery. Do not
publish the private candidate or change its verification/hashes to bypass
admission. Existing public ensemble deployments do not implement this protocol.

Build the server runtime from the same finalized source as the extension with
`npm run build:backend`. For the private candidate only, the build must explicitly
set `BABEL_PRIVATE_VALIDATION_BUILD=1`; URL overrides do not authorize it.
The build writes `.artifacts/inference-backend/{server.mjs,worker.mjs,extension/}`.
The server reuses the exact browser timing and learned-row renderer over the
existing private stdin/stdout RPC; there is no alternate native decoder.

Set these host environment variables through the operator's secure environment:

- `BABEL_INFERENCE_PROFILE`: dedicated profile directory, never the user's
  interactive Chrome profile.
- `BABEL_E2E_RUN_DIR`: private durable directory for checkpoints and logs.
- `BABEL_E2E_REMOTE_KEY`: optional server authentication secret, matching Gold's
  optional API key. A remote reverse proxy must preserve this header.
- `BABEL_E2E_ALLOW_PRIVATE_VALIDATION=1`: explicit host-only authorization when
  serving a private-validation build. This never grants production approval or
  enables public swarm registration.
- `BABEL_E2E_PORT`: optional loopback port, default `8768`.
- `BABEL_INFERENCE_BROWSER_EXECUTABLE` / `BABEL_INFERENCE_BROWSER_CHANNEL`:
  optional Playwright browser selection.

On Windows the installed psmux syntax is:

```powershell
$session = 'gold-e2e-private-' + (Get-Date -Format yyyyMMdd-HHmmss)
$server = Join-Path (Get-Location) '.artifacts/inference-backend/server.mjs'
psmux new-session -d -s $session -- node $server
psmux attach -t $session
```

Launch both potentially long builds and serving work under a uniquely named
detached psmux session. Check the actual host environment in that session before
startup. The server owns its dedicated Chromium child, listens only on
`127.0.0.1`, runs a real sample/model/GPU preflight before becoming ready, and
never restarts or reloads the user's browser. Remote access requires an
operator-provisioned authenticated HTTPS reverse proxy or equivalent private
HTTPS route; this repository does not deploy one or supply a GPU machine.

### Progress, stop and restart boundaries

The psmux terminal and `$env:BABEL_E2E_RUN_DIR/events.jsonl` expose timestamped
initialization, admission, queue, request/stage/lane/chunk inference events,
checkpoints, failures and one-second heartbeats. `status.json` is atomically
updated with active work, nested runtime progress, elapsed time, counts and
terminal status. Unknown ETA remains unknown. The browser's private RPC stdout
is not dumped because it contains results; worker stderr is retained in
`worker-stderr.log`. No paid requests are made; reported cost is zero.

Graceful stop: create `$env:BABEL_E2E_RUN_DIR/STOP`, or send Ctrl+C in the attached
session. New work is refused, admitted requests drain, completed timing/drafts
commit atomically and the browser closes. With at most three admitted requests
and two 840-second RPC stages each, the drain deadline is 5,110 seconds. Deadline
expiry records failure and terminates the worker; force-killing the session can
lose the current unfinished stage. Before production use, exercise this route
and restart on a bounded smoke request; merely starting the server is not a
stop/resume verification.

Resume: remove `STOP`, restore the same secure environment, then relaunch the
same server command in a fresh named psmux session using the same run directory
and profile. `results/` contains private timing and draft receipts bound to the
task, input WAV digests, owner digest and full capability identity. Completed
timing is checkpointed before drafting and can hydrate the exact runtime's lane
state after restart without repeating ASR. Completed drafts are reused.
An interrupted, uncheckpointed browser inference has no resumable internal
neural state: its restart boundary is that whole recording request. Changed
artifacts/application/runtime never reuse incompatible receipts. Protect this
directory: receipts contain transcript/model timing data, although logs omit
audio, transcript text and bearer/API credentials.

## Current Babel editor integration

Capture, Apply Draft and Restore Original use the current native turn/Slate
model, including hidden speaker lanes and pending raw text that has not reached
the native debounce yet. Applying waits for captured pending edits to commit,
then rechecks task, audio, readonly state and the complete transcript. Native
callbacks preserve normal undo and persistence; direct DOM text replacement and
the old table/textarea reader are not used.

Audio-consuming requests wait for an enabled Helper enhancement control to publish
the current task's state and commit the selected strength before binding audio.
Missing or previous-task state during initialization is not treated as Original
readiness. Gold alone, with no active enhancement feature, can use Original audio;
text-only generation does not wait for unrelated audio changes.

Closing a generation cancels its stream/reconciliation and ignores late results.
A native apply already in progress is not interrupted halfway through. L0
replacement carries the originating review action and complete expected rows to
Helper, rather than treating whichever task happens to be visible as its target.

Replacement verification joins Helper's returned annotation IDs to a fresh native
capture, then checks exact row coverage, lane, displayed timing and final text.
Identical turns are not fuzzy-matched. Ownership guards read only task/source
identity; full transcript snapshots remain reserved for capture and apply checks.

Local timing checks the worker's model-validated cache before capturing or
uploading audio, and a Draft joining automatic timing reuses its completed result.
The host retains full e2e-tag lane snapshots for drafting; content receives only
task identity and lane word timings. Audio uploads use at most four concurrent
512 KiB chunks per transfer, one upload-scoped document-readiness check, and indexed
host assembly. Page capture flushes acknowledge actual replay/body-read completion;
audio-arrival events wake missing-audio waits, with bounded fallback timers when
an event or interceptor is unavailable.

## Startup readiness for Babel Helper

Gold publishes its installed version on `<html data-babel-gold-drafting-version>` and
the current task's startup word-timestamp status on `data-babel-gold-l0-timing`
(shared `L0TimingStatus`: preparing, queued with position, running with progress,
retrying, available, or unavailable with an actionable reason). Running progress is
the whole run's overall value — `completed`/`total` are its percent of 100 (`unit: '%'`),
`phase` the current sub-step in plain words (e.g. "decoding speaker 2"), `lane`/`model`
the raw unit — so Helper's bar shows the same value as Gold's timestamp bar.
Only the Original startup identity, or an enhanced identity that actually owns
playback, is mirrored. A same-window `babel-gold-drafting:l0-timing-replay-request`
reposts an already completed playback timing update from memory; it never looks up
caches, captures audio or starts inference. Helper's startup check reads these.

Every Gold progress bar (timestamps, draft, model download) and the volunteering status
shows one value for the whole operation: it never decreases within the operation and, once
determinate, never returns to indeterminate; only a new operation (new task, new
download, retry) starts it again. Weighted phases, speaker lanes, rows and files are
combined by `src/core/overall-progress.ts`; the text shows that percent and the current
sub-step.

## Babel Helper Community Center channel

Babel Helper's Community Center talks to Gold over the existing external broker
(`chrome.runtime.sendMessage(goldId, …)`; only the Helper IDs in `externally_connectable`).
Envelope `{ type: 'babel-gold-drafting:ai-broker', version: 1, operation, requestId? }`,
one-shot messages only (the broker port answers `unsupported-operation`). Unexpected
fields are rejected. Every failure is `{ ok: false, error }` with one plain sentence.

| Operation | Payload | Result |
| --- | --- | --- |
| `communityStatus` | — | `{ ok: true, gold: { version, provider, models: { status, tested, detail, release, downloadBytes, installedRelease? }, volunteer: { enabled, status, detail } }, servers: [{ id, label, ok, checkedAt, detail, stats? }] }` |
| `settingsSchema` | — | `{ ok: true, schema }` (shared `SettingsSchema`, `extension: 'gold'`) |
| `settingsUpdate` | `key`, `value` | `{ ok: true, schema }` with the saved settings, or `{ ok: false, error }` |
| `openOptions` | — | `{ ok: true }` after opening Gold settings |

`communityStatus` checks `backendBaseUrl/health` ("Gold server"),
`audioEnhancementBaseUrl/health` ("Volunteer network", `swarm.workers/jobs/queued` →
`stats`) and, only while drafting runs on Remote GPU, `l0CustomBaseUrl/v1/e2e/capabilities`
("Remote GPU", same readiness check as drafting). Each check has an 8-second timeout;
results are cached for 30 seconds per server address. Model status (`missing`,
`outdated`, `downloading`, `ready`, `error`; `tested` = hardware test passed) and volunteer
status come from the same sources as the options page. `outdated` means a valid bundle of
another release is installed (`getLocalModelStatus` reports its `installedReleaseId`, e.g.
after a Gold update changed `model-release.json`); `installedRelease` names it. `release` is
the release this Gold drafts with and `downloadBytes` its size (the installed or downloading
total, else `bundleTargetBytes`). Helper's Community Center guide shows both with the next
setup step.

The schema (`src/core/community-settings.ts`) lists the options-page settings with the
same choices: where drafting and timestamps run, text model, Prepare Draft text in the
background (`backgroundDraftText`), where denoising runs, AI polish on/off, model, speed tier, reasoning effort,
include audio, AI for Babel Helper and GPU volunteering. API keys and server addresses
appear only as read-only `status` lines and cannot be changed here. Updates are checked
against the field type and choices, normalized by `normalizeSettings` and saved with the
settings store. Switching drafting or denoising to Remote GPU needs Chrome access to that
server; if Gold doesn't have it yet, the update asks the user to choose it in full settings.

```js
chrome.runtime.sendMessage(goldId, { type: 'babel-gold-drafting:ai-broker', version: 1,
  operation: 'settingsUpdate', key: 'backgroundDraftText', value: true });
// → { ok: true, schema: { extension: 'gold', version: '0.4.1', groups: [...] } }
chrome.runtime.sendMessage(goldId, { type: 'babel-gold-drafting:ai-broker', version: 1,
  operation: 'settingsUpdate', key: 'openRouterApiKey', value: 'sk-…' });
// → { ok: false, error: 'Keys can only be changed in Gold’s full settings.' }
```

## Packaged ZipEnhancer runtime

With matching Babel Helper installed, default-enabled **ZipEnhancer audio** enhances both speaker lanes. Review Grader is not required. Its processing choice is independent of where transcription runs: **Automatic** uses the on-device GPU; **Remote** explicitly permits sending the Original audio to a trusted enhancement coordinator. Unsupported local hardware does not silently authorize upload. Save settings and reload the task after changing the choice. Volunteering is separate. The package contains one optimized FP32 plan and 8.39 MB of weights; enhancement does not need the downloaded transcription model.

Gold verifies packaged assets and actual neural GPU dispatches without changing ASR's ORT environment. Local ZipEnhancer requires a hardware adapter, timestamp support and sufficient kernel limits, but not `shader-f16`; transcription has separate requirements. Explicit Remote enhancement bypasses local probing and uploads the Originals (`audio:1` … `audio:N`, one per speaker lane) only on a cache miss. Permission refusal and runtime failures remain visible, never silently changing the selected processing location. Both routes retain model identity, full-context windows, source clocks, overlap and per-lane RMS restoration.

Gold 0.2.48 and Helper 1.0.283 remove the Grader access protocol. New recording pairs default to **90% Enhanced / 10% Original**, installed as real mixed audio in native playback, waveforms and L0 capture. Selecting 100% Enhanced requires a warning and explicit confirmation because full enhancement can suppress speech; cancel keeps the existing source. Helper 1.0.285 remembers confirmed approval per task in the current tab, including reloads, rather than warning on every transition. Cancellation and stale dialogs never grant approval. No extra extension-management permission or Grader update is needed.

Request-scoped progress identifies **WebGPU (local)** or **Remote GPU**, with explicit upload, queue, inference and transfer phases. Completed-window counts originate from the executing service or worker after neural inference and audio reconstruction. Sender/task/track/request ownership is checked throughout; cancellation never installs partial or stale audio.

Audio DSP runs in `dist/workers/audio-enhancement.js`, reusing overlapping STFT frames and reconstructing the previous window while the next GPU inference runs. Official services and swarm workers invoke the same GPU-only runtime without reading or writing their persistent pair cache. Requesters retain the existing single-pair cache: a validated hit performs no upload, GPU probe or inference even with Remote selected. Remote waits do not hold the local GPU queue; donation cannot lease its own offscreen instance's enhancement request. Volunteering remains a separate opt-in, never a side effect of choosing Remote.

Helper owns the native strength slider and Original/Enhanced mixing. Drafting, segment transcription, and L0 capture consume its committed WAVs, including intermediate blends; enhancement inference always receives retained Originals. Every nonzero strength has a stable model/source/mix identity, while strength0 preserves the Original canonical identity. L0 waits for desired strength to commit and refuses unavailable or changed native buffers rather than substituting network Originals. Slider movement while held changes neither capture identity nor inference.

`audio-enhancement-cache.ts` retains one enhanced lane set (1 to 8 recording lanes) in extension-origin IndexedDB (`babel-gold-drafting-audio-enhancement`, store `current`, key `pair`, kept so two-lane entries from earlier releases still hit). Identity binds the plan, weights, runtime/kernel/DSP implementation and sorted recording-ID/source-SHA pairs, independent of review action or transcript edits. Selection atomically replaces an old entry with a byte-free reservation; every lane's verified WAV commits only while its nonce remains current. Late results cannot repopulate an evicted entry. Hits verify clocks/digests, restore current request order/labels, and skip decoded-PCM allocation, GPU setup, and inference. Browser eviction is a cache miss; database/quota errors do not turn valid enhancement into failure, and model errors are never replaced by cache success.

`@nominy/babel-zipenhancer` owns the static engine, injected DSP pipeline, FP32 guards, model descriptors, plan/weights, original exporter ONNX, and `models/zipenhancer.NOTICE`/`.LICENSE`. Its `tools/export-zipenhancer-webgpu.py` exports the primary FP32 plan; `build/zip-webgpu-artifact.mjs` authenticates checkpoint, graph, ABI and weights and fingerprints package implementation plus consumed core/ORT sources, never Gold UI/product files or the generated descriptor itself. Gold copies package-owned assets and imports `/descriptor`; Chrome worker URLs, one-pair IndexedDB cache, settings, remote routing and volunteer glue remain here. A changed artifact invalidates the one-pair cache and changes advertised swarm capability.

The fixed `[1, 201, 641]` engine reuses pinned ORT WGSL operators without a WASM session. It retains 24 tiled relative-attention consumers, 40 exact source-DAG Swoosh fusions, shape/uniform specialization and lifetime-checked activation-buffer reuse. Every learned floating-point tensor, intermediate and operator uses FP32; integer/boolean metadata remains typed. No low-rank compression or retraining is selected. Fusion provenance accounts for all 2,115 original GPU nodes; every window must observe all selected compute groups, not fabricated per-source dispatch events.

**Root precision fix:** exact window-32 replay isolated the first failure to a projection that computed finite values up to 79,188, then stored them as FP16 (finite limit 65,504). Widening only the final result store removed four infinities with byte-identical inputs, weights and accumulation. BiasNorm's singular normalization can amplify earlier half-rounding errors; impulse/clipping experiments showed that finite-range selection alone did not preserve reference fidelity. The selected solution runs the original optimized FP32 graph from the first window, rather than trying mixed precision and rerunning a failed window.

There is one model/device lifecycle and no precision promotion, numerical retry, duplicated recovery asset set, activation clipping, new epsilon, silence bypass or Original-as-enhanced substitution. Invalid spectra, device/audit failures and cancellation remain terminal and cannot publish partial audio or a cache pair. Originals and the 90% blend/full-strength warning remain unchanged. Local progress uses the existing validated fields; `backendReason` remains reserved for remote routing.

Same-browser controlled comparison on NVIDIA Blackwell, both 63.63-second lanes, full audio DSP included and no output-cache hit:

| Selected execution | Warm full-pair runs | Planned GPU buffers |
|---|---:|---:|
| Previous mixed primary | 7.772–7.792 s | 257.74 MB |
| Optimized FP32 primary | 8.279–8.310 s | 406.67 MB |

The measured normal-case cost is approximately 6.6% and 149 MB more planned GPU buffers; this is not a total-browser VRAM measurement or a one-second inference claim. Full-FP32 silent/quiet windows and impulse/clipping cases remained finite. Hardware failures or undefined source/model inputs can still fail safely; this is not a guarantee that arbitrary GPU failures never occur.

The single-pass primary completed both exact 419.975-second recordings with one real GPU device whose `shader-f16` feature was deliberately omitted; both complete WAVs were byte-identical to the independent FP32 references. The actual Babel → Helper → Gold → native-player journey completed all 280 windows, installed the 90% blend, preserved annotation/region/seek/source-clock state, and reused the pair after refresh without model fetches or inference. No recovery assets were requested, and no enhancement protocol or uncaught worker errors occurred.

### Browser port measurements

NVIDIA Blackwell, both complete 63.63-second lanes, 44 neural windows, audio DSP included, no output-cache hit. Original port measurements used Chrome 153; the 0.2.45 row uses Chrome 155, so this is not a controlled same-browser speed comparison. Editor capture/transport is excluded:

| Runtime | Cold processing | Warm processing |
|---|---:|---:|
| Previous FP32 ONNX worker runtime | 20.15 s | 16.98–18.51 s |
| Direct mixed-FP16 WebGPU + tiled attention + static uniforms | 25.54 s | 10.21–10.33 s |
| 0.2.44 WebGPU engine + pointwise fusion | 12.20 s | 7.11–7.12 s |
| 0.2.45 with protected first frequency block | 13.75 s | 7.55 s |

The 0.2.44 engine's six output WAVs were identical across its cold/two warm runs. Relative waveform RMSE versus accepted browser FP32 was 0.0842% / 0.0879%; energy ratios were 1.00014 / 0.99995. The FP32 fusion control stayed within one PCM16 quantization step. These checks establish numerical fidelity, not listening or ASR-quality certification. Peak tracked GPU-buffer allocation was 249,391,616 bytes; static planned storage was 220,865,696 bytes.

The 0.2.45 cold/warm WAVs were identical, with relative waveform RMSE 0.0853% / 0.0865% versus the accepted FP32 references. The browser benchmark also executes complete neural silent/near-silent windows outside its timed runs and rejects nonfinite or out-of-domain spectra/reconstruction; these are real GPU regressions, not mocked DSP tests.

Optional `--capture` also passed distinct-input replay and full-wave checks, but measured only 7.03–7.07 s warm. It remains off in production: that small sample does not justify the extra replay state. **Native CUDA's 1.971 s is not the browser result.** The tested browser exposes FP16/subgroups/timestamps but no matrix/tensor-core API; the portable WGSL attention implementation does not execute CUDA WMMA.

```powershell
$zip = '../../shared/babel-inference/packages/babel-zipenhancer'
python "$zip/tools/export-zipenhancer-webgpu.py" --precision float32 --out-dir "$zip/models"
node "$zip/bench/benchmark-zipenhancer-webgpu.mjs" --plan "$zip/models/zipenhancer-webgpu.plan.json" --audio PRIVATE_LANE1 --audio PRIVATE_LANE2 --reference PRIVATE_REFERENCE1 --reference PRIVATE_REFERENCE2 --out PRIVATE_NEW_DIR --runs 3 --executable PATH_TO_CHROME
```

Use the existing Python environment with ONNX/ONNX Runtime for export. The benchmark serves only loopback assets, runs real hardware WebGPU, records full-window dispatch proofs and both WAVs, and uploads artifacts in verified 4 MiB chunks. Keep recording-derived artifacts private. Local evidence: `D:/babel_experiment_runs/zipenhancer-webgpu-port-20261009`.

The reconstructed editor smoke used the actual packaged Gold/Helper bundles: automatic replacement matched the benchmark WAV hashes, Original switching restored exact source hashes, both lanes played, native S split 20 rows into 21, and timed ghost-cursor projection survived Original/Enhanced switching using the retained deployed timing fixture. Reload restored the cached pair in 2.32 s from navigation, with cache-hit progress and no enhancement windows.

The package's `bench/profile-zip-kernels.mjs` / `bench/watch-zip-kernel-profile.mjs` remain explicit original-ONNX kernel comparisons, not the new engine benchmark. Their default graph comes from the package-owned `models/zipenhancer.onnx`, which is not copied into the extension distribution. All private audio/reference/checkpoint/package paths are explicit CLI inputs; native scripts and their adjacent optimization helpers live together under `tools/`. Historical measurements below do not verify the extracted package.

### GPU swarm fallback and privacy

Only an explicit **Remote** ZipEnhancer choice authorizes remote enhancement; the transcription-location selector does not. The UI identifies remote processing before upload. A participating worker receives the audio and must be trusted; software cannot prevent a malicious volunteer from retaining it. A saved remote preference does not affect which audio the transcription model consumes: transcription always receives Original.

Deployment workers remain explicitly opt-in; the development supplier build keeps shared jobs disabled regardless of retained volunteering preferences. Enhancement-only workers need the packaged model and admitted hardware GPU, not Review Grader or the separate e2e-tag model bundle. Registration advertises operation capabilities; model hash equality is not lease authorization. Volunteering does not enable remote processing of the requester's Local draft.

The coordinator adds `/v1/enhance` to the existing worker/lease queue. Original and result audio travel as bounded binary multipart bodies. Owner capabilities protect status; worker and lease capabilities protect input downloads, progress and completion. Recording/result ownership, WAV hashes and clocks are validated on both sides; model digests are not execution gates. Enhancement files are request-temporary and deleted after delivery, disconnect, failure or expiry; enhancement results are not persisted on the coordinator. Official workers bypass their local audio-pair cache for leased recordings. A missing/expired worker fails visibly with Originals intact, never falling back to CPU or silently forwarding to an ASR endpoint.

Dedicated GPU worker (separate browser/profile; never use a personal Chrome profile):

```powershell
node scripts/run-enhancement-swarm-worker.mjs --extension PATH_TO_BUILT_GOLD --profile DEDICATED_PROFILE --coordinator COORDINATOR_URL
# Windows supervisor, using the same windowless scheduled-task pattern as the L0 services:
powershell -File scripts/Run-EnhancementSwarm.ps1 -Extension PATH_TO_BUILT_GOLD -Profile DEDICATED_PROFILE -Coordinator COORDINATOR_URL
node --import tsx scripts/smoke-enhancement-swarm.ts --coordinator COORDINATOR_URL --audio PUBLIC_SAMPLE.wav --audio PUBLIC_SAMPLE.wav --out NEW_PRIVATE_DIRECTORY
```

Deploy `coordinator.py` and `enhancement.py` together, then the matching built Gold worker and client. Existing ASR backends/tunnels need no restart or changes. The worker needs Node and the pinned Playwright browser; its supervisor restarts failed dedicated workers. Status logs contain lifecycle/error messages, not audio or bearer capabilities.

Gold 0.2.47 separates full transcript-bearing lease responses (16 MiB) from enhancement/registration control JSON (64 KiB), enforcing both declared and streamed byte counts. Applying the control limit to a punctuation lease previously rejected ordinary long transcripts after the coordinator had assigned the job, leaving it occupied until lease expiry; a reload could then succeed via the trusted backend. Workers now advertise `maxLeaseBytes`. Deploy the updated coordinator first: it checks the exact UTF-8 lease envelope before admission, treats unadvertised workers as 64 KiB-capable, and sends oversized-for-worker jobs directly to the existing trusted backend rather than stranding them. Real remote verification used 77,184 bytes of timing for 400 words: fresh drafting, updated-worker drafting and cached drafting all returned the same 80 punctuated rows.

Acceptance includes real reconstructed-editor inference with only Gold and Helper installed: both native WAVs matched the 90/10 blend sample-for-sample, Original restoration was byte-exact, 100% stayed unapplied until confirmation, cancellation retained the previous mix, and disabling the feature removed a pending warning. Re-enabling reused the cached pair at 90%. The subsequent Helper 1.0.285 warning-component browser check verified task-scoped approval, actual reload persistence, repeated Original-to-100% transitions without another warning, and a fresh warning for a different task; cancellation and stale-dialog regressions also passed. Earlier real remote-swarm checks covered matching GPU output, native playback, S splitting, upload-free cache reuse, bounded missing-worker failure and local-GPU admission without upload.

### Native CUDA speed experiments (not the extension runtime)

The shared package's `tools/benchmark-zipenhancer-native.py` benchmarks the original verified checkpoint in PyTorch/CUDA. It does not replace Gold's WebGPU model, start a native inference service, or change the browser audio/cache path. The target is one warm second for **both complete 63.63-second recordings**, without an output-cache hit. Original four-second windows, three-second stride, per-lane normalization and output clocks are retained.

Run from the workspace root using the existing CUDA environment and private reference packages:

```powershell
$env:TORCHINDUCTOR_USE_STATIC_CUDA_LAUNCHER = '0'
$zip = 'shared/babel-inference/packages/babel-zipenhancer'
python "$zip/tools/benchmark-zipenhancer-native.py" --reference-root PRIVATE_CHECKPOINT_DIR --packages PRIVATE_MODELSCOPE_PACKAGES --audio PRIVATE_LANE1 --audio PRIVATE_LANE2 --browser-wav PRIVATE_REFERENCE1 --browser-wav PRIVATE_REFERENCE2 --candidate autocastfp16 --batch-size 1 --compile --cuda-graph --fp16-residuals --repeats 5 --baseline-dir PRIVATE_BASELINE_DIR --out PRIVATE_RUN_DIR
node "$zip/bench/watch-zip-native-bench.mjs" PRIVATE_RUN_DIR 53927
```

The launcher switch selects Triton's supported CUDA launcher; the installed PyTorch 2.9.1 Windows static launcher raised `OverflowError: Python int too large to convert to C long` in some compiled/captured variants. This is not a CPU fallback or a precision change. Compile/capture setup is reported separately and took several minutes for new graphs; warm timings must not be presented as first-use latency.

Timings include both source-PCM lanes already decoded in host RAM, resampling, CUDA STFT/model/ISTFT, transfers, source-clock restoration and in-memory WAV encoding. Disk I/O is excluded. Standalone network wall time and CUDA-event network time within the full pipeline are labeled separately. A baseline cache is only a numerical oracle: every measured candidate still executes every inference window on every repetition. Baseline reuse verifies checkpoint, original audio, configuration, DSP, implementation and WAV hashes.

Optional experiments include `--low-rank FRACTION` (actual two-matrix feedforward SVD), `--fused-softmax`, `--cudnn-tune`, `--channels-last`, and `--triton-norm` (custom anchored FP32-statistics CUDA kernels). `--fp16-residuals` stores parameters/residuals in FP16 while keeping the replaced nonlinear/normalization calculations in FP32. Every approximation records full-wave, quiet-window and speech-energy-proxy errors against untouched native FP32. These numerical checks are not listening tests or ASR-quality certification.

The first sweep measured approximately 9.1–9.7 s native FP32, 5.54 s FP16 CUDA graph, 2.46 s compiled FP16, 2.29 s compiled/manual graph, and 2.21 s with FP16 residual storage. One second was **not reached**. Half-rank feedforward compression measured 5.68 s and 6.2–6.6% relative waveform RMSE: no speed/quality win. Compiled batch two was slower and deviated by up to 8.3%, so it is not a recommended candidate. Faster isolated normalization kernels did not improve full-task latency. Complete private results, failed candidates and WAVs remain outside the repository; the SSE dashboard serves only experiment metadata.

`--backend tensorrt` and `--backend ort` exercise separate native GPU engines against the same DSP/reference contract; fixed batch one and FP32 or FP16 candidates only. Optional runtime packages can live under `--backend-packages` without modifying the existing Python environment. TensorRT FP32 was numerically close (relative RMSE below 0.000001) but took about 5.4 s. TensorRT FP16 variants collapsed the outputs to near-silence even after progressively stricter precision constraints: these are rejected experimental results, not valid speedups. ORT keeps CPU EP fallback disabled; unsupported neural placement is an explicit failure.
With ORT 1.23.2, verbose construction explicitly reported no CUDA kernel for `/model/phase_decoder/Atan` and attempted two host/device copies around it. The adapter rejects that CPU neural placement; `ZIPENHANCER_ORT_VERBOSE=1` exposes the diagnostic without enabling fallback.

### Controlled C++/CUDA attention experiment

`zipenhancer_tiled_attention.cu` and `zipenhancer_tiled_model.py` replace the materialized relative-attention matrices, not the entire host engine. The C ABI consumes contiguous GPU FP16 Q/K/position/value buffers on the caller's stream. A 16-query/64-key WMMA tile computes both matrix products with FP32 accumulation, online FP32 softmax statistics, and bounded shared scratch. Relative positions remain `N-1-query+key`; every key and all learned weights are retained. The nonlinear first-head consumer and both self-attention consumers use the same projected attention plan.

Build with CUDA 12.8 for the tested SM120 device from a compatible x64 Visual C++ developer environment (v142 was used):

```powershell
nvcc -std=c++17 -O3 -arch=sm_120 -lineinfo --shared -Xcompiler /MT shared/babel-inference/packages/babel-zipenhancer/tools/zipenhancer_tiled_attention.cu -o PRIVATE_RUN_DIR/zipenhancer_tiled_attention-final.dll
```

Add `--tiled-attention-library D:/babel_experiment_runs/zipenhancer-native-speed-20261009/zipenhancer_tiled_attention-final.dll` to the native benchmark command above. Initial compilation/capture is excluded from warm timing and remains expensive. Five final full-pair warm runs measured 1.927–2.012 s, median 1.971 s, with approximately 0.090%/0.102% waveform relative RMSE versus native FP32. PyTorch-tracked peak allocated tensor memory fell from about 1.37 GB to 0.16 GB. Twenty deterministic head/batch/sequence-tail cases and CUDA graph replay were exercised. Larger query tiles and SFU exponentials did not improve the result and are not selected; batch four was slower at about 2.12 s.

Instruction profiling used a user-approved, one-off elevated Nsight Compute 2026.3.1 run, without changing global counter permissions. The full-counter command timed out: its retained report contains **525 launches, partial coverage of one real warmed window**, not a complete model profile. Assembly-correlated source counters were recovered. The slow attention reduction reached roughly 89% DRAM throughput with a long-scoreboard stall ratio near seven; this motivated eliminating the large intermediates. Counter-replay durations are not production latency measurements. `profile-zipenhancer-native-kernels.py` provides the real-input profiling range via CUDA profiler start/stop APIs.

The one-second full-task goal remains unmet. This native CUDA kernel is not bundled into the extension; the browser uses the separate WGSL implementation and measured timings above. Emscripten can port C++ host/planner code, but cannot make CUDA WMMA instructions execute through WebGPU.


## One-model drafting

Gold Draft always starts with the shared GigaAM-v3 model below, either **on this PC** or on a compatible **Remote GPU**. There are no Simple, Advanced or Cloud drafting modes. Local execution and **LLM refinement off** are the migration and fresh-install defaults. Existing OpenRouter keys, model preferences, enhancement settings and remote addresses are preserved; a saved API key never opts into refinement, and an old server is not presumed compatible.

With refinement enabled, the completed model draft is the input to the optional text-model pass. A refinement failure retains that completed draft and offers an explicit retry; it does not erase the transcription or select another ASR. Remote transcription and OpenRouter refinement are independent privacy choices.

Local uses **one shared GigaAM-v3 acoustic encoder**, not the previous ASR/BERT/decision ensemble. The main graph,
`e2e/e2e-tag.fp16.onnx` (about 425 MiB), emits CTC text scores, angle logits and encoder features together.
Two small graphs, `e2e/segmentation.onnx` and `e2e/edges.onnx`, retain learned row/edge prediction without another
acoustic-encoder pass. All three execute on WebGPU; their separate files are deployment partitions, not three ASRs.

Inference uses the retained **Original**, never the selected enhanced mix. Native PCM/float WAV preserves the
source rate before mono/resample-poly16k preparation; compressed formats retain real browser decoding and are
explicitly recorded as not having exact native-rate provenance. The encoder owns 20-second cores with four-second
context, on the training lattice. Paired speaker features, energy and the distinct edge frontend determine rows;
RMS does not gate which original audio reaches the encoder.

Each learned row is decoded as a whole by the CPU word-trigram LM (`e2e/e2e-lm.json`, about 14 MB), constrained CTC
and the pinned SKAZ renderer. Memory-bounded alignment checkpoints/replays score blocks without inventing text
boundaries: a long word, repeated CTC label or SKAZ expression is not split at an arbitrary 20 seconds. Angle
spans are reconstructed from unit probabilities. Empty learned rows remain in timing diagnostics but are omitted from native replacement, which requires nonempty text; the accepted 10 ms tail clock is retained.
`e2e/decoder.json` supplies search parameters and LM configuration; frontend coefficients, segmentation
geometry, decoder resources and morphology are checked for usable shapes and values, not model hashes. There is no
fallback to another ASR or the old ensemble; missing required neural WebGPU dispatch evidence rejects execution.

Finished draft rows then pass a project-rule layer (`@nominy/babel-inference-core/policy/polish`), after decoding, so the
decoder contract and LM parity proof are unchanged. Within a row: a one-word repetition becomes a single-dash
stutter (`в в`, `это-- это` → `в- в`, `это- это`); a capitalized ordinary word after a comma starts a sentence
(the comma becomes a period); ё follows the Helper "Unnecessary ё" linter exactly (its exception list, capitalized
words and `{СКАЗ: …}` payloads keep ё); angle tags are spaced inside and curly/square tags are spaced from the
preceding word. Across one speaker's rows in time order: a lowercase row continuing an unfinished row makes that
row end `--` and this one start `...`; a row opening with `...` forces `--` on the unfinished row before it;
other lowercase row starts are capitalized; a row still ending mid-sentence trails off with `...`. A single-row
segment redraft has no neighbours and gets only the row rules. The word lists are generated by
`babel_experiment/scripts/make_e2e_orthography.py` (Helper ё exceptions, with their CC BY-SA attribution and
hash, plus train-only capitalization statistics) into `shared/babel-inference/packages/babel-inference-core/src/policy/e2e-orthography.json`.

**LLM row text (LFM3-Audio).** A bundle that contains `e2e/text-decoder.json` (schema
`babel-lfm3-text-decoder-v1`: default decoder `llm`/`ctc`, the LFM3 text assets, vocab, decoder graph and its
external-data files) and `e2e/ctc-targets.json` (the CTC head's SentencePiece/specials encoder data, generated by
`babel_experiment/scripts/export_e2e_ctc_targets.py resource`) can write row text with the LFM3 decoder instead.
**Settings → Models → Text model** chooses *Model default* (the bundle's declared default; bundles without
`e2e/text-decoder.json` default to CTC text), *LLM* or *CTC*; a choice the installed bundle cannot run is an
actionable error, never a silent switch. Remote GPU and volunteer leases time with CTC and draft only with the LLM
(see *Shared remote inference*). In LLM mode the lane pass fetches only CTC scores and encoder features
(`audio_token_count = 1`); then, per learned row, the row's 16 kHz lane audio (rows over the whole-row limit are cut
at the quietest 120 ms within ±2 s of every 16 s, `asr_eval.low_energy_boundaries`, so pieces last at most 18 s) is
featurized, the encoder returns only `audio_embeddings` for `audioTokenCount(samples)` placeholders, and the
greedy decoder generates the text (progress phase `row-llm`, generated tokens of the maximum); pieces join with one
space. The whole-row limit is 20 s unless the declaration's `llm.wholeRowMaxSeconds` (20 < value ≤ 190, inside the
encoder's 200 s rotary table) raises it for a model trained on whole rows. An optional `llm.encoder`
(`{ patch: "e2e/llm-encoder.patch.bin", patchIndex: "e2e/llm-encoder.patch.json", sidecar: "e2e/llm-encoder.json" }`)
then supplies the `audio_embeddings` from an LLM-only encoder: the shared graph with replaced weights, shipped as a byte
patch of it (`babel-graph-byte-patch-v1`: ascending `[offset, length]` ranges filled by consecutive patch bytes). The
runtime rebuilds it in memory from the cached shared graph, requires the patch base to be the release's e2e graph pin
and the result's SHA-256 to equal the LLM encoder sidecar's `graphSha256` (bundle activation checks the same chain by
size and manifest hashes), and runs it with its own GPU placement policy `llmEncoder` (graph label
`e2e/llm-encoder.fp16.onnx`); segmentation, edges and CTC timing keep the shared graph. An optional `llm.ctcHint`
(`{ label }`, only together with `llm.speculative`) is for a decoder trained to read the CTC text: the prompt then
carries `label` + the piece's greedy CTC text (NFKC, single spaces), tokenized with the declared merge table, as a
text item after the audio (`lfm3PromptIds`, `lfm3CtcHintText`); the merge table of such a bundle holds every
tokenizer merge so that Latin words are tokenized as in training. A piece without CTC text, or whose hint would not
fit the static cache together with its token limit, decodes from audio only; the execution diagnostic counts the
runs that carried the text (`textDecoder.ctcHintRuns`). A row whose LLM text fails stops the task with an error naming the row; there is no CTC fallback for failures. The stored
row text (`llmRowText`, `@nominy/babel-inference-core/e2e-record`) is the decoder's text under Helper's "Unnecessary ё"
rule and no other row polish (the A/B that chose the LLM judged its raw output), except a runaway row: when the text
has more words (as Babel's diff counts them) than 1.2× the greedy CTC text of the row's own frames plus 4, the row
stores its CTC text instead (the row's timing words under the CTC row polish) and the draft's execution diagnostic
counts it in `textDecoder.ctcFallbackRows` (contract C-TEXT-2). The stored text is shown verbatim. For timing, the literal
text is parsed exactly like `e2e_tag_text.parse_surface` (`@nominy/babel-inference-core/e2e-literal`), turned into the CTC
head's training targets (`strip_iskazh`, `to_target` right to left, `glue_lone_quotes`, `strip_quotes`,
`E2ETokenizer.checked_encode`; `@nominy/babel-inference-core/e2e-encode`, golden parity with Python on all corpus-v3
validation+test targets, corpus-v2 SKAZ rows and the dev300 LLM hypotheses) and force-aligned (Viterbi) on the
row's cached CTC window; each unit spans its first token's first frame to its last token's last frame. A unit
outside the CTC alphabet aligns on its representable characters (or one blank frame) and is listed in the
record's `approximateUnits`; a row without a finite alignment splits its own frames evenly (`alignment:
'uniform'`). Records use pipeline `shared-encoder-learned-rows-llm-v1`: each row keeps its exact text, and
hydration re-parses it and requires the stored units to be exactly its literal units. Interval drafts render the
verbatim source of the covered units and close/reopen any angle span the interval cuts. The content overlay also
skips its word-final-ellipsis rule for LLM drafts. Encoder runs that fetch only some outputs (the LLM lane pass,
the per-row `audio_embeddings` run) are audited against exactly the GPU nodes their fetched outputs depend on (derived
from `e2e/gpu-placement.json`); runs fetching every output keep the whole-graph requirement. The release bundle is
assembled by `babel_experiment/scripts/make_lfm3_release.py` (psmux; `STOP` file; resumable), which audits the three
JSEP graphs (`feature_lengths` and `audio_token_count` are length metadata), measures the decoder's largest
initializer for `requiredBufferBytes` and rewrites `model-release.json`.

**Timestamps first, Draft text separately.** Local timing (run for everyone when a task opens) is the encoder, the
learned rows and a fast CTC word decode of the cached CTC scores; it publishes timestamps without running the LLM, so
Helper's startup gate never waits for LFM3. When the text model resolves to LLM, the LLM row text is a separate
*draft-text* pass (offscreen operation `draftText`, progress event `draft-text-progress` with phases `row-text` and
`row-llm`, receipt `{ taskId, mode }`; the full LLM response stays in the offscreen host, two tasks at most). The pass
first reuses the encoder state retained from the timing run; when the host answers `draft-text-unavailable` the content
script captures the Original lane audio exactly as timing does and retries once. **Settings → Models → Prepare Draft
text in the background (keeps the GPU busy while you work; for L1 drafting only)** (`backgroundDraftText`, **off by
default**) starts the pass right after timestamps are published, for L1 transcribers who Draft; with it off Draft
prepares the text on demand (its progress bar then gives the pass most of its *drafting* stage). The pass keeps the
GPU busy for roughly 0.3× the task's audio length on an RTX 5060 Ti (more on slower GPUs).
A background pass never delays a newly opened task or work the user asked for: any later `timing`, `lookup`,
`enhanceAudio` or `sampleTest` request aborts it (`cancelled`, ignored by content), and content never restarts it for
the same timing (at most one background pass per timing; only a new timing of the task, or Draft in the foreground,
prepares the text again). Local `draft` and `segment` requests answer `draft-text-unavailable` in LLM mode until the
pass has run; Draft and segment redrafting then prepare the text and retry once (a lost timing is recovered first,
also once).

For **This PC**, install Babel Helper and the matching extension/bundle release named by `model-release.json`.
Remote clients still use Babel Helper but do not install or download the transcription model.
Exact local asset sizes come from the generated manifest, not a hand-written size estimate. Local model files
are downloaded from the release's static `modelBaseUrl`; there is no folder-picker installation flow. The release generator
`babel_experiment/scripts/make_e2e_tag_release.py` requires complete numerical/export evidence and accepted
full-validation segmentation evidence, assembles all three graph policies, and generates the release pins.
An unpublished development worktree is not proof that its model supplier or browser acceptance is ready.

1. Open Gold Drafting **Settings → Where to draft: This PC → Download models** and grant Chrome permission to reach the model supplier.
2. Wait for complete model download and atomic activation. Downloading and saving progress and errors appear beneath the controls. Model files are stored in chunks of at most **16 MiB**, avoiding a single huge `Cache.put()` per graph. **Stop download** drains the active network or storage operation before unlocking controls. Completed chunks are retained; no partial bundle is activated. Click **Download models** again to resume after a stop or failure. Keep enough browser storage available for the full bundle; chunking does not remove the disk-space requirement. Model downloads and cache reads do not verify SHA-256 checksums.
3. Click **Test with sample**, or choose your own speech recording of at most **15 seconds** and click **Test clip**. The supplied sample downloads from the model server; testing your own audio needs no sample-service connection.
4. The audio test must prove hardware WebGPU (`shader-f16`, no fallback adapter) execution of all three released
   graphs. Its receipt belongs to the current installation generation, not a model checksum.
   Every graph run is profiled: each required GPU node must be observed, and executed/verified run counts
   must agree. This detects and rejects missing GPU execution; it does not claim a CPU attempt was impossible.
   An older bundle's test is not readiness evidence. After success, save **This PC** and reload the task.
   Installing/testing the model does not enable LLM refinement.

Model installation checks manifest structure, required resource paths, declared sizes and completeness.
Model/checkpoint checksums and quality/parity receipt paperwork are not admission gates. Runtime still
checks graph/frontend geometry, usable decoder resources and actual hardware execution. CUDA export
evidence is distinct from the browser hardware test.

Hardware readiness and production-quality approval are separate. Runtime local-model admission does not
require quality-approval paperwork, `productionApproved=true`, or an approval matching the executing
application/backend source hashes. Historical approval evidence does not authorize execution, and accepting
a model does not manufacture approval or turn failed numeric/LM comparisons into passes. Where no runtime
verification receipt is consumed, its diagnostic value is `null`.

Missing or truncated assets, malformed tensor/feature geometry and unsupported GPU execution still fail
visibly. Same-size model corruption is no longer detected by checksum verification.
Use `npm run build:core -- --dev` for private validation and `npm run build:core` for a normal build.
`npm run build` is the development/unpacked convenience command; store packaging must perform its normal
production build rather than reuse development output.

Selecting Local alone does not install assets. Missing/untested assets or unsupported WebGPU fail visibly,
without intentionally selecting CPU neural inference or a cloud/LLM fallback. Installation, testing and
removal controls cannot overlap an active local-model operation. A completed download is not evidence of
successful browser execution; the hardware test remains required.

The extension-origin inference worker checks installed/tested readiness before inference. The Babel website
does not need access to the extension's CacheStorage; website-origin storage is not a model-readiness authority.

Options sends sample audio through the chunked background → offscreen message route; the offscreen document
owns inference, so the Options bundle does not embed ONNX Runtime. Options checks actual WebGPU evidence
and current installation ownership before recording its test stamp; a failed or stale test never activates models.

`@nominy/babel-inference-runtime/runtime` owns the inference factory, sessions, retained encoder state,
bounded task caches and profiling. Gold's `src/core/inference-host.ts` composes one `localInference` instance
per realm with model storage, release/build identities, packaged workers and Chrome asset paths. The offscreen
host and volunteer share that instance; the private backend owns another in its browser realm. Gold prepares
task identity and lane audio lazily, so retained encoder state does not require recapturing/preparing audio.
Portable diagnostic types are imported from `@nominy/babel-inference-runtime/types`, never through the
compute implementation. Model installation, settings, editor/IPC policy and credentials remain Gold-owned.

The offscreen host coalesces repetitive observations for the same request/unit
before Chrome IPC, at a 250 ms interval. Initial observations, phase/lane/model
or window/batch/clip changes, counter resets, and completion still pass
immediately; unknown-total work does not invent a completion. There is no delayed
flush queue. This bounds DSP progress traffic without changing model execution,
results, or the locally recorded phase timings.

The e2e-tag execution receipt is bound to an independently compiled ORT backend identity (`__BABEL_ORT_RUNTIME_BUILD_SHA256__`), not a claimed build hash. The canonical identity covers the resolved ORT/JSEP and ORT-common sources and versions, shipped JSEP loader/WASM, kernel transforms and helper sources, backend build defines, and the exact ORT 1.30 package manifest, WebGPU bundle and loader/WASM inventory supplied by `@nominy/babel-lfm3/identity`. Watch builds recheck both runtime inventories and require a process restart if they change, while application-only rebuilds remain incremental.

`@nominy/babel-ort-webgpu` owns the patched 1.29 runtime, placement audits, GPU admission queue,
precision/address helpers, private JSEP source resolution and build transforms. Gold's
`scripts/inference-runtime-build.mjs` composes its independent inventory with the
1.30 native-WebGPU inventory owned by `@nominy/babel-lfm3`. Both are checked at build start; the 1.29 runtime resolves from its own
package rather than a physical Gold ORT path. Direct Zip JSEP imports use the package build plugin and profiler types use
the package's structural observation contract. Pure kernel tests and GPU harnesses live in the package.

The separate compiled `applicationSourceSha256` binds the actual application sources, compiler configuration,
build helpers, the installed Babel platform packages and all five inference packages using `scripts/inference-source-identity.mjs`.
It is refreshed after asset preparation and on watch rebuilds. Generated release/approval metadata is excluded,
so approval-only metadata changes do not create a circular digest. These identities describe the executing
software; they are not model-quality approval gates.

The backend also submits queued commands before uploading a new dynamic feed, so a recycled GPU buffer cannot overwrite selectors still referenced by an unsubmitted Gather. This is a queue-ordering correction, not a GPU-completion wait or numerical-precision change. It can correct previously wrong numeral outputs; earlier backend proofs remain historical evidence.

The pinned WebGPU LayerNormalization kernel uses two-pass, anchor-centered FP32 statistics.
The former `E[x²] − E[x]²` formula could produce negative variance from finite constant
inputs; widening accumulators alone did not prevent that cancellation. The replacement
preserves model weights, storage types, epsilon, scale and bias, without variance clamps,
NaN substitution or CPU fallback. RMS normalization keeps its original arithmetic.
Each row runs on its own 64-invocation workgroup (upstream ORT used one invocation per row, so a
768-wide fp16 row took ~0.11 ms whatever the row count); both statistics passes reduce in workgroup
memory, 25–50× faster on the shipped shapes.

Run `npm run test:webgpu-normalization -- --out <durable-run-directory>` inside a detached
psmux session; the package builds its standalone runtime, without a Gold backend build. Add `--legacy-half-array` to exercise
the Uint16 half-float representation used when the browser lacks native Float16Array.
The fixture suite checks actual GPU dispatch and centered Float64 references for scalar,
unpacked and packed widths, constant, low-variance and ordinary inputs in FP16 and FP32.
Per-case results, source-bound checkpoints and STOP/resume controls remain in that directory.
Passing this suite covers the reproduced cancellation defect, not every driver or device fault.

FP16 GEMM-family kernels (packed MatMul/Conv2DMatMul, grouped Conv, GemmShared and MatMulNaive) keep FP16
storage but accumulate in FP32 and round once on output (`@nominy/babel-ort-webgpu/kernels`); GemmShared
(the LFM3 audio connector of the e2e graph) and MatMulNaive previously accumulated in FP16. The connector's
GemmShared (A [M, K] · B [N, K]ᵀ) is register-tiled: vec4 FP16 tiles, 2x2 outputs per invocation, two K slices;
about 1.45x faster than the scalar FP32 version and faster than the old FP16-accumulating kernel.
`npm run test:webgpu-kernel-stress -- --out <durable-run-directory> [--seed N] [--cases N] [--families …]
[--bench N]`, run inside a detached psmux session, stresses the patched kernels (LayerNormalization, MatMul, Gemm,
Conv, Add/Sub/Mul/Div, MatMulNBits, plus the `connector` and `naive` benchmark shapes) on this machine's WebGPU
adapter over random shapes and value ranges against Float64 references, with STOP/resume and per-case receipts.
MatMulNBits is outside the shipped GPU operator allowlist and still accumulates FP16 activations in FP16.

The e2e decode record is fuzzed from random model outputs (segmentation/edge heads, CTC log-probs, LLM text) through
learned rows, row chunks, `assembleLane` and hydration, in `@nominy/babel-inference-core` (`shared/babel-inference`):
its `test/e2e-record-fuzz.test.ts` runs 250 fixed seeds; `npm run fuzz:record --workspace @nominy/babel-inference-core --
--seed 1 --cases 100000 --out <run-directory>` runs long resumable campaigns (STOP file, `status.json`, `events.jsonl`).

Whole-bundle manifest/completeness validation is shared once per immutable cache generation, including concurrent graph reads. Installing, activating or removing a bundle invalidates that generation; each actual file read still checks for missing or truncated chunks.

Placement profiling runs on **every graph execution**. Each run starts a fresh dispatch audit and must cover
every required neural source node before its result is admitted; graph optimization remains disabled.

Diagnostics report `placementAudit.auditScope: 'every-run'`, `subsequentRuns: 'profiled'`, and matching
`executedRuns`/`verifiedRuns` counters. Missing neural GPU dispatches reject the run. This records observed
execution, not a claim that an internal CPU attempt was impossible. A recording with no edge candidates does
not invent an edge-graph execution; the explicit hardware speech test must exercise all three graphs.

Model graph/external-data buffers are loaded without runtime SHA-256 proofs or checksum retries. Missing or truncated storage reads still fail. WebGPU's maximum-buffer/binding limits are **not** available VRAM. Recording/result ownership, audio integrity checks and stale-request protection remain separate and are not removed.

Local timing snapshots retain task, recording, lane and decoded-result ownership.
Application/runtime metadata is diagnostic only: updating the extension does not
invalidate an otherwise usable recording solely because its build digest changed.


Every local inference progress event carries monotonic phase observation bounds (`phaseStartedAtMs`, `phaseEndedAtMs`, `phaseCompleted`). Successful execution diagnostics return `stageTimingsMs` (phase → milliseconds), and the runtime logs one task-labelled summary on success or failure. Timings are inclusive wall intervals: nested kernel/frontend/loading stages can overlap their parent phase and must not be summed as a task latency. Worker progress exposes completed/total feature frames rather than hiding CPU preprocessing behind an unchanged inference counter.

After the one-time download and successful current-bundle test, subsequent Local inference uses cached model files fully locally. Runtime and model assets must be released together; an ordinary extension build does not publish or install them.

This PC transcription does not upload task audio. Remote transcription explicitly uploads Original audio to the configured compatible server; enabling LLM refinement sends draft content to the configured text provider. Remote ZipEnhancer is a separate explicit choice. Unsupported local hardware remains an error, not permission to switch providers. Enhancement strength, source mixing and segmentation hotkeys are unchanged.

Runtime and model identities are pinned together in `model-release.json`, which `make_e2e_tag_release.py` generates from the sealed export; never hand-edit it. The matching static model server is required for installation, not subsequent Local inference. The [coordinated remote-release guide](deploy/inference-release/README.md) and `prepare:inference-release` concern static hosting and backend/coordinator deployment evidence. An extension build alone neither publishes a model server nor proves model quality.

### Three or more speakers

The learned row head (`SegmentationHead v1`) reads a lane and **one** peer lane: `other_features` plus the
`other_*` energy channels, and the edge head's peer dB column. Tasks with 3 to 8 speakers are timed only under the
explicit **3+ speaker drafts** setting, on this PC and on Remote GPU alike (more than 8 lanes always fail):

- **Treat other speakers as silent** (default): each lane is timed with no peer, exactly as a lane timed alone
  (zero `other_features`, digital-silence `other_*` energy and edge peer dB).
- **Loudest other speaker per moment (experimental)**: per 40 ms head frame, the peer is the other lane with the
  highest `other_max` energy (max of its four 10 ms dBFS frames; ties keep the earlier lane); its encoder features
  and energy feed the head. The edge peer dB is the max over the other lanes per 10 ms frame. No extra encoder pass.
- **Off**: such tasks show “This task has N speakers … while “3+ speaker drafts” is off in Gold settings.”

Remote uploads with 3+ lanes carry `multiPeer: "silent" | "loudest"`; servers refuse 3+ lanes without it (422), and
the coordinator's timing cache key includes it (one- and two-lane requests never carry it, so their keys are
unchanged). The Draft status notes the mode: “3+ speakers: each speaker is timed on their own.” or “Experimental:
3+ speakers, timestamps may be less accurate.” One- and two-lane tasks run the unchanged pair path.

## Remote GPU and optional LLM

**Remote GPU** runs the supported shared E2E pipeline, not the old ensemble or a paid cloud-ASR replacement. Configure a compatible server address; no default address silently selects the historical hosted engine. The server owns the runtime and must serve this Gold version's model release; clients need no local model install or matching bundle/build. Remote timestamps use CTC timing; remote drafting is LLM row text only. Protocol/readiness and advertised identity shape are checked before audio upload; every returned execution must match the operation's negotiated server identity. Incompatible, unavailable or model-switched servers fail visibly without retries or fallback. An extension build alone does not deploy a remote GPU service.

**LLM refinement** is off by default. Enable it explicitly to use the saved OpenRouter key, selected model, service tier and reasoning preference after the model draft. Keys remain in extension storage/background transport, not URLs or transcript logs. No saved key or provider preference implicitly enables this pass.

Helper's explicitly requested text redistribution and error-categorization actions are separate from the ordinary drafting switch. They retain their own provider/consent policies. No automatic paid retry is implied by a refinement failure.

Helper's comma check (broker operation `punctuateText`, Helper's Alt+Z) sends one segment's text with the saved OpenRouter key to the backend's `POST /api/broker/punctuate-text` and returns its answer (`{ text, added, removed, model }`); the backend chooses the model, so the refinement model, tier and reasoning settings are not sent. It is refused before any network call without a saved key (`remote-not-configured`), when the Helper-AI provider is Gemini Nano (`provider-local-gemini-nano`: nothing may go to OpenRouter), or for a text that is blank, on several lines or over 4000 characters; it has no local substitute and is never retried.


## Error-categorization clip alignment and choices

Error-editor ASR follows **Run on: This PC / Remote GPU**. This PC runs the
installed GigaAM model; Remote GPU sends the bounded target-speaker clip to the
configured coordinator, using the existing public address when none is configured.
Remote ASR needs neither installed local models nor an OpenRouter key. Neither
path silently falls back to paid MAI transcription. The ASR provider choice and
remote address are captured per operation; changing them cannot join an older
operation on the other provider.

Full-recording automatic L0 timing is excluded for these tasks. Alignment uses a
mono PCM16 crop bounded to ten seconds. Proportional text position selects only
the initial crop, never final timestamps. Confirmed ASR evidence can move the
search through up to three windows. For a native segment of at most ten seconds,
an unresolved diff can use the actual full-segment capture and ASR, explicitly
labelled as whole-segment context rather than precise diff bounds.
Alignment matching uses only letters/digits and attached combining marks.
Punctuation and symbols, including hyphens, commas and underscores, are matching
boundaries; nonspoken tags are excluded. Displayed text is not rewritten. Every
part of a hyphenated or multiword ASR item retains that item's original time
interval; no subword timestamp is synthesized.
The shared three-argument `alignErrorDiffContext(diff, words, clip)` contract
resolves the smallest jointly anchored container, then adds up to three observed
lexical words on each side for comfort. Padding stays inside existing ASR evidence
and preserves whole provider items; it neither invents subword clocks nor requests
more audio. Human/Machine text crops and the ASR excerpt use that same aligned
window, and Initial fill rejects a captured audio interval that no longer matches.

**Initial fill** sends that aligned audio context and the cropped Human/Machine
comparison to `cloudflare/clef-omni` at `/api/alpha/decisions`, not chat completions.
The complete typed question set covers the three yes/no choices and every native
category. Validated probabilities use a 0.5 yes threshold, native category order,
and the native maximum-two/pairing restrictions. A missing category decision or
malformed output is reported, not replaced with a guessed answer. Notes and
“Other issues” are never requested, sent, or filled.

Each explicit **Initial fill** loads the current native project's complete style
guide from the same document list and document-body APIs used by **Docs**.
It selects the task-visible markdown style guide and uses its latest revision.
Missing, invalid, unavailable or
over-64,000-character guides block the paid decision request rather than silently
using no guide or truncating it. Clef receives the guide and separate
`before` / `highlighted` / `after` fragments for each transcript. The first choice
judges the whole highlighted **error**, not necessarily a whole word or sentence;
independent context differences and normalization alone do not justify “No.”
Clef also receives the aligned ASR excerpt and explicit unhighlighted word-edge
fragments, so a changed ending just outside the selection remains available when
judging whether the highlighted span captures the complete error.
The guide's content/revision and prompt participate in the decision-schema cache
identity: old unguided decisions are not reused. Clef classification remains
independent of the selected ASR provider and uses the existing OpenRouter key.

The MAIN bridge binds captures to the current review/diff/annotation/recording and
decoded AudioBuffer identity. It applies through the verified native questionnaire
state owner only while its captured state is unchanged, fills only unanswered
choices, and preserves optional text. Manual changes during inference discard the
pending application. Submit is always the user's native action.

Provider payloads and receipts are retained before adaptation in extension-origin
IndexedDB, keyed by identity, audio SHA, model and decision schema. Identical
requests coalesce and completed results are reused. Uncertain paid outcomes are
not silently repeated. Cancel prevents application and further admission; an
already-dispatched call may drain into the durable cache for at most 240 seconds.
Progress reports request phase/elapsed time rather than fabricated streamed tokens.


## Local models without swarm participation

Downloaded models remain available for your own tasks without shared processing. **Volunteer to process other users' audio** remains explicitly opt-in and is independent of your transcription location or LLM choice. Private development supplier builds keep shared jobs disabled regardless of a saved volunteering preference.

Timing captures complete Original speaker lanes and publishes task-bound word timing, learned segmentation and tagged rendering state to Babel Helper. Cold-worker restoration checks recording and result ownership, not model/build checksums. Segment actions retain full-lane context rather than rerunning ASR on a crop. Remote timing retains task ownership and its explicit lookup/upload lifecycle. Navigation cancels pending timing waits and releases controls, including while the next route has no transcript.

Replacement verification uses task-scoped recording IDs published by the page bridge, including when an initially empty transcript receives its first rows. Display labels alone are not treated as recording IDs; stale task metadata and ambiguous duplicate labels are rejected rather than guessing a lane.

## Scheduled update announcements

Gold can show a scheduled update announcement using Babel's existing native Dialog/React components on the
Projects landing page. It never replaces onboarding, stacks over another dialog, or interrupts a task.
An announcement is either a text-only instruction (`youtubeVideoId: null`) or carries a YouTube
privacy-enhanced embed that does not autoplay. Closing, Escape or Dismiss records that announcement
ID as dismissed in this browser profile; navigation/expiry closes it without recording a dismissal.

Schedules are release-bundled in `src/core/update-announcements.json`. This is an
authoring command, not a website administration API or a remote announcement service:

```sh
npm run announcement:schedule -- --id gold-update-2026-11 --title "Gold Drafting update" --description "Update the extension, then download the new model in Options" --starts-at 2026-11-01T12:00:00Z --ends-at 2026-11-08T12:00:00Z
npm run announcement:schedule -- --id gold-walkthrough-2026-11 --title "Gold Drafting walkthrough" --description "A walkthrough of the new controls" --youtube YOUR_YOUTUBE_URL --starts-at 2026-11-01T12:00:00Z
npm run announcement:schedule -- --list
npm run announcement:schedule -- --remove gold-update-2026-11
```

Omit `--youtube` for a text-only instruction. Dates require `Z` or an explicit UTC offset; the start is
inclusive and the end exclusive. Reusing an ID edits that announcement without resetting prior dismissals;
use a new ID for a new update. Overlapping announcements choose the latest start, then ascending ID.
Build and distribute an extension update to deliver the schedule. Existing installations cannot receive
a new schedule without installing that update. If Babel changes its native popup modules, Gold defers
instead of injecting a different modal or modifying the site's onboarding state.

## Checks

```sh
npm run typecheck
npm test
```

User-facing rules and the `contract …` tests guarding them are listed in [CONTRACTS.md](CONTRACTS.md).

The CPU parity tests include pre-change seeded DSP bitwise fixtures, randomized quote/numeral/percentile comparisons and real Python morphology comparisons. For morphology, set `BABEL_MORPHOLOGY_TS_STAGE` to an accepted conversion run containing `resources/manifest.json` and `frozen-source/`, and `BABEL_MORPHOLOGY_PYTHON` to its Python interpreter. The reference imports the archive's frozen `ru_numerals.py`, not a mutable sibling source file. Tests report an explicit skip when those optional reference assets/interpreter are absent; a skipped parity test is not release-parity evidence.

Browser checks use the [shared browser setup](../../shared/babel-extension-platform/README.md#browser-checks).

Model-authoring FP32 export guards (in the existing Python/ONNX export environment):

```sh
python ../../shared/babel-inference/packages/babel-zipenhancer/test/zipenhancer_precision_policy_test.py
```


## Package and publish

```sh
npm run build:zip                     # rebuilds and packages the current version
npm run build:zip -- --no-build       # packages existing bundles
```

The store ZIP goes to `.artifacts/` and strips local development host permissions.

Commit the release version before merging; `npm run version:patch` bumps it without building. CI does not bump versions. The version must exceed the store's published and submitted versions.

Push to `main` creates a GitHub prerelease `v<version>`. To publish, manually run `.github/workflows/deploy-gold-drafting-extension.yml` on that commit with `version=<version>` and `confirm=PUBLISH <version>`. The tag must still be a prerelease pointing at the selected commit. `publish_type` defaults to `DEFAULT_PUBLISH`, so the Chrome Web Store publishes automatically after approval; select `STAGED_PUBLISH` only to publish manually after review. `replace_pending_submission` cancels a pending review. A successful submission promotes the GitHub prerelease; this does not mean the store version is already live.

Required Actions secrets: `CWS_CLIENT_ID`, `CWS_CLIENT_SECRET`, `CWS_REFRESH_TOKEN`, `CWS_PUBLISHER_ID`, `CWS_EXTENSION_ID`. Optional fallback: `CWS_ACCESS_TOKEN`.

For local publishing, copy `.env.cws.example` to ignored `.env.cws.local` and fill the credentials. Seed repository secrets with `node scripts/setup-github-secrets.mjs OWNER/REPO`; publish locally with `npm run publish:cws`.
