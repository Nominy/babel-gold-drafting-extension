# Contracts — Babel Gold Drafting Extension

User-facing rules this repo guarantees. Every rule names the tests that guard it; those tests are named `contract <ID>: …` and fail if the rule breaks.
Changing, weakening or deleting a rule or its contract tests needs the user's explicit approval in the conversation (see AGENTS.md).

## C-DRAFT-1 — Drafting never deletes rows of lanes it didn't time
When only some speakers' Original audio was captured, Draft writes the untimed lanes' native rows back unchanged; if such a row has no times, Draft stops with an error instead of deleting it.
Why: 0.4.3 — drafting with partial audio silently deleted the other speaker's lane (9e699e5).
Guarded by:
- `tests/l0-replacement-bridge.test.ts` — `contract C-DRAFT-1: drafting with one speaker's audio missing keeps the untimed lane's native rows unchanged`

## C-GPU-1 — Background GPU work is off by default
Gold never runs the background Draft-text pass unless the user turns on *Prepare Draft text in the background* (`backgroundDraftText`); the old 0.4.2 `prepareDraftText` value does not turn it on, and Remote GPU never starts it.
Why: 0.4.2 enabled it by default and weak GPUs stuttered; 0.4.4 made it off by default.
Guarded by:
- `tests/settings.test.ts` — `contract C-GPU-1: background Draft text: off by default (the 0.4.2 prepareDraftText key is ignored), on only when explicitly turned on`
- `tests/l0-timing-service.test.ts` — `contract C-GPU-1: Local timestamps start background Draft text only when it is turned on (off by default), and never for remote`

## C-GPU-2 — Background GPU work yields to the user
When background Draft text is on, work the user asks for (e.g. the sample test) aborts it instead of queueing behind it, and a cancelled pass is never restarted for the same timing.
Why: 0.4.4 — background pass kept the GPU busy while the user worked.
Guarded by:
- `tests/local-model-offscreen-bridge.test.ts` — `contract C-GPU-2: work the user asked for (a sample test) aborts in-flight background draft text instead of queueing behind it`
- `tests/l0-timing-service.test.ts` — `contract C-GPU-2: a cancelled background Draft text pass never restarts on later lookups of the same timing, only after a new one`

## C-TEXT-1 — Annotation text may be a string, a number or missing; numbers read as their digits
Segment text Babel delivers as a JSON number reads as its digits (`content: 11` → "11"), missing or null text reads as "", and Draft (This PC) replacement proceeds on such tasks.
Why: 0.4.5 — Babel started sending digit-only text as numbers and Draft failed with "snapshot-invalid".
Guarded by:
- `tests/transcript-dom.test.ts` — `contract C-TEXT-1: digit-only text delivered as a JSON number captures as its text and the draft applies`
- `tests/transcript-dom.test.ts` — `contract C-TEXT-1: segment text Babel leaves missing or null captures as empty text and the draft applies`

## C-TEXT-2 — A runaway LLM draft row is replaced by its CTC text, and counted
When the LLM text of a row has more words than 1.2× the row's CTC text plus 4 (a repetition loop), the draft row holds the row's CTC text instead, and every such row is counted in the draft's execution diagnostic (`textDecoder.ctcFallbackRows`). Every other LLM row keeps the decoder's text under two rules only: Helper's "Unnecessary ё" rule, and numeral consistency — in `digits {СКАЗ: words}` the digits are what the words say (`1:30 {СКАЗ: полдевятого}` → `8:30`, `1 {СКАЗ: первая}` → `1-я`), by the numeral rules of the CTC text plus "пол…" clock times; no tag is added or removed, and digits the rules cannot derive stay as decoded. This holds for drafts this version makes on This PC and as a Remote GPU volunteer. A row whose LLM run fails still stops the draft, and C-REMOTE-2 is unchanged.
Why: 0.4.8 — looping LLM rows put hundreds of repeated words in a draft row (8 of 5,849 reviewed rows; approved 2026-11-10). Numeral consistency: the CTC-text decoder wrote the spoken words right and the digits wrong (owner's 12 tasks of 2026-11-12; approved 2026-11-13).
Guarded by:
- `tests/local-model-runtime-llm.test.ts` — `contract C-TEXT-2: a runaway LLM row is drafted from its CTC text and counted; other rows keep the decoder text under the ё rule and numeral consistency`

## C-LEASE-1 — A render-only lease works whatever the volunteer already cached
A volunteer worker that already cached a different timing or draft text of a task (e.g. from another worker's lease) replaces it with the render-only lease's record instead of failing.
Why: 0.4.4 — render-only `e2e-draft` leases failed with "Full-lane e2e timing … is unavailable" when two workers' caches differed.
Guarded by:
- `tests/local-model-runtime-llm.test.ts` — `contract C-LEASE-1: a render-only lease replaces a different cached draft text of its task instead of failing`

## C-OPT-1 — New installs draft on this PC with LLM refinement off
New and migrated profiles default to *Run on: This PC* with LLM refinement off; neither Remote GPU nor refinement is enabled without an explicit choice.
Why: README Install — Remote GPU and LLM refinement are opt-in.
Guarded by:
- `tests/settings.test.ts` — `contract C-OPT-1: new and legacy profiles default to this PC with no LLM opt-in`

## C-REMOTE-1 — Remote GPU works without local models
Choosing Remote GPU needs no downloaded local model bundle or local build identity.
Why: 4350cfe — Remote GPU negotiation was blocked by local model state.
Guarded by:
- `tests/inference-release.test.ts` — `contract C-REMOTE-1: keyless remote admission needs neither a local bundle nor local application/runtime build identities`

## C-REMOTE-2 — Remote drafting fails clearly instead of degrading
If the Remote GPU server can't produce LLM drafts, Draft fails with a clear error and never silently falls back to CTC text.
Why: 0.4.2 — LLM-only remote drafting.
Guarded by:
- `tests/l0-client.test.ts` — `contract C-REMOTE-2: without LLM drafting capacity the draft fails clearly and never falls back to CTC text`

## C-MODEL-1 — A partial model download is never used
A truncated or oversized model file is never marked complete, and a retried download never activates a partial bundle.
Why: 82ad093 — checksum gates removed; byte-length integrity must still hold.
Guarded by:
- `tests/local-model-file-cache.test.ts` — `contract C-MODEL-1: copying a truncated or oversized whole file never marks it complete`
- `tests/local-model-bundle.test.ts` — `contract C-MODEL-1: explicit retry resumes complete saved files and never activates a partial bundle`

## C-MODEL-2 — Stopping a model download keeps progress
STOP keeps the downloaded prefix for a later resume without activating the incomplete download.
Why: 82ad093 — resumable local model downloads.
Guarded by:
- `tests/local-model-file-cache.test.ts` — `contract C-MODEL-2: STOP retains a durable prefix and does not activate an incomplete download`

## C-TIME-1 — Local timestamps wait for Helper's audio
While Babel Helper is still capturing the task audio, Local timestamps wait instead of failing for good.
Why: 02138ff — Local timestamps failed before Helper's captured audio arrived.
Guarded by:
- `tests/l0-timing-service.test.ts` — `contract C-TIME-1: Local timing waits while Helper is still capturing the audio instead of failing for good`

## C-TIME-2 — Timestamps never keep leaving out a speaker whose audio is there
The task's speakers are the lanes in its transcript metadata, however many there are. Automatic timestamps wait until every speaker's Original audio is captured; only Draft (or Regenerate) times a task with a speaker's audio still missing. A timing that lacks a speaker, cached on This PC or on the Remote GPU, is used only until audio arrives that covers that speaker (including a speaker lane that appears later); then the task is timed again with every captured speaker.
Why: 0.4.13 — a 4-speaker task (2026-12-07) was timed while one speaker's audio was not yet captured; the 3-lane timing was cached and reused, so Draft never wrote that speaker's text.
Guarded by:
- `tests/l0-timing-service.test.ts` — `contract C-TIME-2: automatic timing waits for every speaker's audio; only Draft times the audio there is`
- `tests/l0-timing-service.test.ts` — `contract C-TIME-2: a cached timing without a speaker stands only until that speaker's audio arrives`
- `tests/l0-timing-service.test.ts` — `contract C-TIME-2: a speaker lane that appears after timing is timed once its audio arrives`
- `tests/l0-timing-service.test.ts` — `contract C-TIME-2: a 6-speaker task waits for the sixth speaker's audio, then times all six`
- `tests/local-model-offscreen-bridge.test.ts` — `contract C-TIME-2: a Local timing made before a speaker's audio was captured is made again once that audio is sent`

## C-HELPER-1 — Helper's startup check sees truthful timestamp readiness
Timestamp status mirrored for Babel Helper always carries an actionable reason when unavailable, and replaying it never starts inference.
Why: 0.3.10 (cbb6856) — timestamp readiness and replay for Helper startup check.
Guarded by:
- `tests/l0-timing-status.test.ts` — `contract C-HELPER-1: terminal unavailable statuses always carry an actionable reason`
- `tests/l0-timing-status.test.ts` — `contract C-HELPER-1: replay reposts only a completed playback result and never starts inference`

## C-UNDO-1 — Drafts are undoable with Babel's own Undo
Applying a draft changes Babel's native transcript per row with native Undo/Redo, and a failure part-way rolls back through native Undo.
Why: README "Current Babel editor integration".
Guarded by:
- `tests/transcript-dom.test.ts` — `contract C-UNDO-1: apply changes native state only and retains per-row native undo, redo and metadata`
- `tests/transcript-dom.test.ts` — `contract C-UNDO-1: native callback failure rolls back text and metadata through native undo`

## C-EDIT-1 — A draft never overwrites the annotator's newer edits
If the transcript changed after capture (text, speaker, times, rows, task or read-only) or the annotator is typing, the draft is refused without writing anything.
Why: README "Current Babel editor integration" — stale drafts must not apply.
Guarded by:
- `tests/transcript-dom.test.ts` — `contract C-EDIT-1: apply rejects ${boundary} changes atomically before any native callback` (one test per boundary)
- `tests/transcript-dom.test.ts` — `contract C-EDIT-1: pending manual typing invalidates an older draft before the native model debounce`

## C-D1-1 — Local Initial Fill does not fall back to a paid provider
In the local-decisions build, a missing D1 workspace prevents Initial Fill even with an OpenRouter key saved. Only an approved local decision may supply a local draft.
Guarded by:
- `tests/local-decision-offline.test.ts` — `contract C-D1-1: a closed local decision workspace never spends the saved key or returns a paid draft`

## C-PROOF-1 — Proofreading preserves generated row structure
The optional pass runs on generated rows before native replacement. It preserves their identities, speakers, order and times. Unknown, duplicated, structurally invalid and excessively rewritten patches are discarded. Untimed lanes are restored separately after proofreading. The underlying text decoder and timing records are unchanged.

- `tests/draft-proofreading.test.ts` — `contract C-PROOF-1: checking a draft preserves row identity, order and timings and accepts only unique safe edits`

## C-PROOF-2 — Paid proofreading requires an explicit selection
A saved key alone never enables proofreading. The Hydrogen pass requires the standard build, separate consent, audio enabled, a key and current original audio. Local checks never call a paid provider. Cancelled or stale drafts cannot apply their late results.

- `tests/draft-proofreading.test.ts` — `contract C-PROOF-2: no paid check without separate consent, original audio and a current uncancelled task`
- `tests/e2e/l0.spec.mjs` — `one-click proofreading refuses a late result when disabled during the request`

## C-PROOF-3 — Shared proofreading budget
Paid proofreading reserves the estimated upper cost before dispatch against a $0.50 per-task limit shared by both modes in the same browser profile. A missing charge or interrupted call leaves the reservation in place.

- `tests/proof-panel.test.ts` — `contract C-PROOF-3: paid calls share one durable task budget and uncertain charges stay reserved`

## C-PROOF-4 — Panel selection
The optional panel sends isolated speaker clips with anonymous labels. The final pass listens to disputed rows and selects only a screened proposal. A missing vote can use exact high-confidence agreement from both specialists.

- `tests/proof-panel.test.ts` — `contract C-PROOF-4: panel replays isolated disputed rows and accepts only supported choices`
- `tests/e2e/l0.spec.mjs` — `one-click proofreading panel listens again and inserts only a verified correction`

## C-PROOF-5 — Isolated Hydrogen
The isolated Hydrogen mode runs only the language specialist on each batch of isolated clips. It drops proposals below 85 confidence and applies the same structural checks before insertion.

- `tests/proof-panel.test.ts` — `contract C-PROOF-5: isolated Hydrogen uses only the language pass and rejects uncertain corrections`
- `tests/e2e/l0.spec.mjs` — `one-click proofreading isolated Hydrogen stops after the specialist and writes once`

## C-PROOF-6 — Repeated English terms
In the isolated modes, a spelling correction to one pre-tagged English term can carry to nearby exact repetitions in the same explanatory row. It stops at another annotation and leaves Russian inflections alone.

- `tests/proof-panel.test.ts` — `contract C-PROOF-6: English spelling carries only to nearby exact echoes of an explained tagged term`

## C-PROOF-7 — Listening cues
After isolated proofreading, show up to three prioritized review timestamps on the original timeline. Language disagreements alone cannot change the text or expose transcript excerpts in the status message.

- `tests/proof-panel.test.ts` — `contract C-PROOF-7: rank language disagreements without exposing or rewriting the draft`

## C-PROOF-8 — Foreign phrase review
The isolated review cues prioritize conflicting language tags on the same Latin word, non-English or unspecified language tags and multiword foreign speech. The cues never standardize spelling or tags across speakers.

- `tests/proof-panel.test.ts` — `contract C-PROOF-8: prioritize ambiguous language tags and multiword phrases without global replacement`

## C-PROOF-9 — Local QA checks
Local proofreading corrects known spelling errors and capitalizes direct speech after a colon, including after an annotation. It can restore known phonetic English spellings inside an explicit EN span. It preserves annotations and leaves unmarked slang and ambiguous ASR guesses for audio review.

- `tests/qa-proof.test.ts` — `contract C-PROOF-9: local checks respect annotations and distinguish tagged English from slang`

## C-PROOF-10 — QA focus
The optional QA pass checks the isolated draft against audio for recognition, language, direct speech and spelling errors. It uses the same task budget, checks consent before each upload and applies only unique, non-overlapping edits. If either pass fails, stop before insertion.

- `tests/qa-proof.test.ts` — `contract C-PROOF-10: QA checks the isolated draft within one budget and handles interruptions`
- `tests/qa-proof.test.ts` — `contract C-PROOF-10: QA requires unique safe spans and ignores filler edits`
- `tests/e2e/l0.spec.mjs` — `one-click proofreading QA focus checks the first draft before one native write`

## C-PROOF-11 — Required paid proofreading
When a paid mode is selected, all required requests must succeed before Gold replaces any rows. Insufficient OpenRouter balance produces an explicit error. A failed request never inserts a raw, local or partial draft.

- `tests/draft-proofreading.test.ts` — `contract C-PROOF-11: paid proofreading rejects insufficient balance even with partial data`
- `tests/e2e/l0.spec.mjs` — `one-click proofreading stops before writing on HTTP 402 at QA pass 1`
- `tests/e2e/l0.spec.mjs` — `one-click proofreading stops before writing on HTTP 402 at QA pass 2`

## C-PROOF-12 — Long recordings
Paid proofreading accepts recordings up to 15 minutes. Requests carry at most 7:30 of audio. Each draft row must fit in one request and belongs to one batch per pass. Clip times are relative to that batch; edits retain the original row identities and timeline. All batches share the task budget and must finish before insertion.

- `tests/draft-proofreading.test.ts` — `contract C-PROOF-12: mixed windows keep whole rows and reject corrections from other windows`
- `tests/proof-panel.test.ts` — `contract C-PROOF-12: isolated QA carries first-pass edits across a 15-minute recording`
