# Babel Gold Drafting Extension

## Install and build

Requires Node.js 22.14+ and the shared platform at `../../shared/babel-extension-platform`. Initialize the parent checkout with `git submodule update --init --recursive` first.

From this directory:

```sh
npm --prefix ../../shared/babel-extension-platform ci
npm ci
npm run build
```

Load `babel-gold-drafting-extension/` unpacked in `chrome://extensions`. Run `npm run build` whenever you want to rebuild that same folder, then reload the extension and refresh the Babel dashboard tab. Nothing watches or rebuilds automatically. Keep Babel Helper installed for native editor replacement and word navigation. Open extension Options and choose **Local**, **Cloud (Simple)**, or **Advanced** below.

`build` preserves the version. Use `npm run version:patch` explicitly when preparing a new release. The manifest includes the official public identity key so the unpacked extension keeps its normal broker identity.

`npm run build` is a development build: it emits source maps, reuses verified hashes and copies for unchanged assets, and incrementally synchronizes the owned unpacked directory (including removal of stale files). `npm run build:watch` watches bundles but does not synchronize the unpacked directory; run `npm run sync:unpacked` after a watch rebuild before reloading it. `npm run build:core` is the release build: it rechecks all asset digests, omits source maps and removes maps left by development builds. Packaging invokes `build:core` without updating the unpacked installation. Only the JSEP ORT loader/WASM pair is shipped. Development input-cache records live in `node_modules/.cache/babel-gold-build/`; removing them forces re-verification on the next development build.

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

## Packaged ZipEnhancer runtime

With matching Babel Helper installed, default-enabled **ZipEnhancer audio** automatically enhances both loaded speaker lanes. **Review Grader is not required** for UI, capture, caching, local inference or remote processing. **Local** mode always uses on-device WebGPU enhancement; it hides the remote selector and ignores a previously saved Remote preference without deleting it. In Cloud (Simple) and Advanced, Options → **ZipEnhancer processing** offers **Automatic (prefer local GPU)** or **Remote inference (official first, then swarm)**. Save Settings and reload the task to apply a changed choice. Volunteering is separate. The package contains one optimized FP32 plan and 8.39 MB of original weights, not a mixed model plus a second recovery model. No CPU inference engine or downloaded e2e-tag bundle is required for enhancement.

Gold verifies packaged asset hashes and actual local neural GPU dispatches without changing ASR's ORT environment. Automatic ZipEnhancer admission requires a confirmed hardware adapter, timestamp support and sufficient kernel limits, but not `shader-f16`; e2e-tag transcription has its separate requirements. Unsupported hardware fails visibly in Local, without uploading audio or falling back to cloud inference. In Cloud/Advanced, unavailable hardware can select remote inference, and an explicit Remote choice bypasses local GPU probing. On a cache miss that route uploads both Originals to the saved L0 coordinator, which tries compatible official services before the swarm. Permission refusal leaves the saved preference unchanged. Model/allocation/inference errors remain failures rather than silently retrying off-device. Every route uses the same model identity, full-context windows, source clocks, overlap and per-lane RMS restoration.

Gold 0.2.48 and Helper 1.0.283 remove the Grader access protocol. New recording pairs default to **90% Enhanced / 10% Original**, installed as real mixed audio in native playback, waveforms and L0 capture. Selecting 100% Enhanced requires a warning and explicit confirmation because full enhancement can suppress speech; cancel keeps the existing source. Helper 1.0.285 remembers confirmed approval per task in the current tab, including reloads, rather than warning on every transition. Cancellation and stale dialogs never grant approval. No extra extension-management permission or Grader update is needed.

Request-scoped progress identifies **WebGPU (local)** or **Remote GPU**, with explicit upload, queue, inference and transfer phases. Completed-window counts originate from the executing service or worker after neural inference and audio reconstruction. Sender/task/track/request ownership is checked throughout; cancellation never installs partial or stale audio.

Audio DSP runs in `dist/workers/audio-enhancement.js`, reusing overlapping STFT frames and reconstructing the previous window while the next GPU inference runs. Official services and swarm workers invoke the same GPU-only runtime without reading or writing their persistent pair cache. Requesters retain the existing single-pair cache: a validated hit performs no upload, GPU probe or inference even with Remote selected. Remote waits do not hold the local GPU queue; donation cannot lease its own offscreen instance's enhancement request. Volunteering remains a separate opt-in, never a side effect of choosing Remote.

Helper owns the native strength slider and Original/Enhanced mixing. Drafting, segment transcription, and L0 capture consume its committed WAVs, including intermediate blends; enhancement inference always receives retained Originals. Every nonzero strength has a stable model/source/mix identity, while strength0 preserves the Original canonical identity. L0 waits for desired strength to commit and refuses unavailable or changed native buffers rather than substituting network Originals. Slider movement while held changes neither capture identity nor inference.

`audio-enhancement-cache.ts` retains one enhanced pair in extension-origin IndexedDB (`babel-gold-drafting-audio-enhancement`, store `current`, key `pair`). Identity binds the plan, weights, runtime/kernel/DSP implementation and sorted recording-ID/source-SHA pairs, independent of review action or transcript edits. Selection atomically replaces an old pair with a byte-free reservation; both verified WAVs commit only while its nonce remains current. Late results cannot repopulate an evicted pair. Hits verify clocks/digests, restore current request order/labels, and skip decoded-PCM allocation, GPU setup, and inference. Browser eviction is a cache miss; database/quota errors do not turn valid enhancement into failure, and model errors are never replaced by cache success.

Model provenance/license remain in `models/zipenhancer.NOTICE` and `.LICENSE`. The original ONNX and `audio-enhancement-model.json` remain source/export references, not shipped inference assets. `scripts/export-zipenhancer-webgpu.py` exports the primary FP32 plan under the normal asset names. Export/build/runtime guards reject half tensors and casts, including nested fused steps. `scripts/zip-webgpu-artifact.mjs` authenticates the primary plan/weights and binds them, the exporter, builder and runtime implementation into `audio-enhancement-webgpu-model.json`. A changed artifact invalidates the one-pair cache and changes the advertised swarm capability.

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
python scripts/export-zipenhancer-webgpu.py --precision mixed-float16 --out-dir models
node scripts/benchmark-zipenhancer-webgpu.mjs --plan models/zipenhancer-webgpu.plan.json --out PRIVATE_NEW_DIR --runs 3 --executable PATH_TO_CHROME
```

Use the existing Python environment with ONNX/ONNX Runtime for export. The benchmark serves only loopback assets, runs real hardware WebGPU, records full-window dispatch proofs and both WAVs, and uploads artifacts in verified 4 MiB chunks. Keep recording-derived artifacts private. Local evidence: `D:/babel_experiment_runs/zipenhancer-webgpu-port-20261009`.

The reconstructed editor smoke used the actual packaged Gold/Helper bundles: automatic replacement matched the benchmark WAV hashes, Original switching restored exact source hashes, both lanes played, native S split 20 rows into 21, and timed ghost-cursor projection survived Original/Enhanced switching using the retained deployed timing fixture. Reload restored the cached pair in 2.32 s from navigation, with cache-hit progress and no enhancement windows.

The older `profile-zip-kernels.mjs` / `watch-zip-kernel-profile.mjs` tools remain explicit original-ONNX kernel comparisons, not the new engine benchmark. Their default graph now comes from the retained source `models/zipenhancer.onnx`, which is no longer copied into the extension distribution.

### GPU swarm fallback and privacy

In Cloud/Advanced, GPU-ineligible requesters can use the saved custom L0 coordinator URL (the public coordinator by default). They upload both Original WAVs, never transcript text, only after the one-pair cache misses. The UI identifies **Swarm GPU (remote)** before upload. Local never selects this requester route, including with a retained Remote preference. Swarm processing is not private on-device processing: a participating worker receives the audio and must be trusted; software cannot prevent a malicious volunteer from retaining it.

Deployment workers remain explicitly opt-in; the development supplier build keeps shared jobs disabled regardless of retained volunteering preferences. Enhancement-only workers need the packaged model and admitted hardware GPU, not Review Grader or the separate e2e-tag model bundle. Registration advertises operation capabilities and an exact enhancement model identity; incompatible workers cannot lease a request. Volunteering does not enable remote processing of the requester's Local draft.

The coordinator adds `/v1/enhance` to the existing worker/lease queue. Original and result audio travel as bounded binary multipart bodies. Owner capabilities protect status; worker and lease capabilities protect input downloads, progress and completion. Identities, model digests, WAV hashes and clocks are validated on both sides. Enhancement files are request-temporary and deleted after delivery, disconnect, failure or expiry; enhancement results are not persisted on the coordinator. Official workers bypass their local audio-pair cache for leased recordings. A missing/expired worker fails visibly with Originals intact, never falling back to CPU or silently forwarding to an ASR endpoint.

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

`scripts/benchmark-zipenhancer-native.py` benchmarks the original verified checkpoint in PyTorch/CUDA. It does not replace Gold's WebGPU model, start a native inference service, or change the browser audio/cache path. The target is one warm second for **both complete 63.63-second recordings**, without an output-cache hit. Original four-second windows, three-second stride, per-lane normalization and output clocks are retained.

Run from the workspace root using the existing CUDA environment and private reference packages:

```powershell
$env:TORCHINDUCTOR_USE_STATIC_CUDA_LAUNCHER = '0'
../babel_experiment/.venv-gigaam/Scripts/python.exe drafting/gold-drafting-extension/scripts/benchmark-zipenhancer-native.py --candidate autocastfp16 --batch-size 1 --compile --cuda-graph --fp16-residuals --repeats 5 --baseline-dir D:/babel_experiment_runs/zipenhancer-native-speed-20261009/baseline-v6 --out D:/babel_experiment_runs/zipenhancer-native-speed-20261009
node drafting/gold-drafting-extension/scripts/watch-zip-native-bench.mjs D:/babel_experiment_runs/zipenhancer-native-speed-20261009 53927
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
nvcc -std=c++17 -O3 -arch=sm_120 -lineinfo --shared -Xcompiler /MT drafting/gold-drafting-extension/scripts/zipenhancer_tiled_attention.cu -o D:/babel_experiment_runs/zipenhancer-native-speed-20261009/zipenhancer_tiled_attention-final.dll
```

Add `--tiled-attention-library D:/babel_experiment_runs/zipenhancer-native-speed-20261009/zipenhancer_tiled_attention-final.dll` to the native benchmark command above. Initial compilation/capture is excluded from warm timing and remains expensive. Five final full-pair warm runs measured 1.927–2.012 s, median 1.971 s, with approximately 0.090%/0.102% waveform relative RMSE versus native FP32. PyTorch-tracked peak allocated tensor memory fell from about 1.37 GB to 0.16 GB. Twenty deterministic head/batch/sequence-tail cases and CUDA graph replay were exercised. Larger query tiles and SFU exponentials did not improve the result and are not selected; batch four was slower at about 2.12 s.

Instruction profiling used a user-approved, one-off elevated Nsight Compute 2026.3.1 run, without changing global counter permissions. The full-counter command timed out: its retained report contains **525 launches, partial coverage of one real warmed window**, not a complete model profile. Assembly-correlated source counters were recovered. The slow attention reduction reached roughly 89% DRAM throughput with a long-scoreboard stall ratio near seven; this motivated eliminating the large intermediates. Counter-replay durations are not production latency measurements. `profile-zipenhancer-native-kernels.py` provides the real-input profiling range via CUDA profiler start/stop APIs.

The one-second full-task goal remains unmet. This native CUDA kernel is not bundled into the extension; the browser uses the separate WGSL implementation and measured timings above. Emscripten can port C++ host/planner code, but cannot make CUDA WMMA instructions execute through WebGPU.


## Local WebGPU mode

**Local** is the default for new installs and always ends with the offline e2e-tag model. It never sends the draft to an LLM or cloud inference provider, including for existing profiles with an OpenRouter key and **Don't run the LLM** unchecked. No API key, inference backend or Python server is needed for Local drafting. Saved remote preferences are preserved; explicitly select Cloud for cloud transcription or Advanced for Gold rewriting.

Local runs **one** model: a GigaAM-v3 e2e CTC graph (`e2e/e2e-tag.fp16.onnx`, about **425 MB**, FP16 on WebGPU) that maps the **original** (unenhanced) lane audio directly to annotated text — punctuation, case, numerals (SKAZ), event tags and angle-bracket spans. Its sidecar `e2e/e2e-tag.json` (schema `babel-e2e-tag-webgpu-v1`) declares the graph's SHA-256 and byte size; `e2e/gpu-placement.json`, `e2e/text-resources.json` and the `morphology/` dictionaries complete the bundle. There is no separate punctuation, decision or event model, no LLM/cloud fallback and no CPU neural fallback.

Before use, install Babel Helper for native editor replacement and use the extension version named by `model-release.json` `minimumExtensionVersion` or newer with its matching released e2e-tag bundle (about **470 MB**). The static supplier is the release's `modelBaseUrl` (`https://reviewgen.ovh/browser-model/<release id>/`); no model folder import is required.

1. Open Gold Drafting **Options → Local → Download models** and grant Chrome permission to reach the model supplier.
2. Wait for manifest, size and SHA-256 verification and atomic activation. Downloading, verifying and saving progress and errors appear beneath the controls. Model files are stored in verified chunks of at most **16 MiB**, avoiding a single huge `Cache.put()` per graph. **Stop download** drains the active network, checksum or storage operation before unlocking controls. Verified chunks are retained; no partial bundle is activated. Click **Download models** again to resume after a stop or failure. Keep enough browser storage available for the full bundle; chunking does not remove the disk-space requirement.
3. Click **Test supplied public-domain sample**, or choose your own speech recording of at most **15 seconds** and click **Test selected audio**. The supplied sample downloads from the model server; testing your own audio needs no sample-service connection.
4. The test must prove hardware WebGPU (`shader-f16`, no fallback adapter) execution of the released e2e-tag graph: the returned diagnostic names architecture `babel-e2e-tag-webgpu-v1`, the release ID and the checkpoint, graph and sidecar SHA-256 of the installed bundle, and its placement audit must cover exactly the released graph list with every required GPU node verified. A test of an older local bundle does not establish readiness. After the test succeeds, save **Local** mode and reload the Babel task. The separate “Enable installed models” checkbox applies only to Advanced mode.

Admission is a closed contract: `manifest.json` must use schema `babel-e2e-tag-bundle-v1`, the pinned release ID and `targetBytes`, list exactly the files pinned by `model-release.json` `graphs` and `resources` (no extra or missing path; each SHA-256 equal to its pin; positive byte sizes summing to `totalBytes` ≤ `targetBytes`), and carry `source.e2e` equal to the release's `e2e` identities. After all files are verified, and before activation, the downloaded sidecar must declare the downloaded graph's SHA-256 and byte size. Older cached local bundles are rejected; Options asks for the e2e-tag model download.

Selecting Local alone does not install assets. Missing/untested assets or unsupported WebGPU fail visibly, without intentionally selecting CPU neural inference or a cloud/LLM fallback. Installation, testing and removal controls cannot overlap an active local-model operation. A verified download is not evidence that browser execution or release parity has passed; the complete hardware test and integrated release validation remain required.

The extension-origin inference worker verifies the installed/tested bundle before inference. The Babel website does not need access to the extension's CacheStorage; website-origin storage is not a model-readiness authority.

Options sends sample audio through the chunked background → offscreen message route; the offscreen document owns inference, so the Options bundle does not embed ONNX Runtime. Only this explicit hardware test admits a verified but not-yet-tested bundle. Options checks the returned WebGPU evidence against the current bundle identity before recording its successful test stamp; a failed or stale test never activates models.

The offscreen host coalesces repetitive observations for the same request/unit
before Chrome IPC, at a 250 ms interval. Initial observations, phase/lane/model
or window/batch/clip changes, counter resets, and completion still pass
immediately; unknown-total work does not invent a completion. There is no delayed
flush queue. This bounds DSP progress traffic without changing model execution,
results, or the locally recorded phase timings.

The e2e-tag execution receipt is bound to an independently compiled ORT backend identity (`__BABEL_ORT_RUNTIME_BUILD_SHA256__`), not a claimed build hash. The canonical identity covers the resolved ORT/JSEP and ORT-common sources and versions, shipped JSEP loader/WASM, kernel transforms and helper sources, and backend build defines. Watch builds recheck backend inputs and require a process restart if they change, while application-only rebuilds remain incremental.

The pinned backend also submits queued commands before uploading a new dynamic feed, so a recycled GPU buffer cannot overwrite selectors still referenced by an unsubmitted Gather. This is a queue-ordering correction, not a GPU-completion wait or numerical-precision change. It changes the canonical backend identity and can correct previously wrong numeral outputs; proofs from the earlier backend are retained only as forensic evidence and cannot admit the corrected runtime.

Whole-bundle manifest/completeness validation is shared once per immutable cache generation, including concurrent graph reads. Installing, activating or removing a bundle invalidates that generation; each actual file read still checks for missing or truncated chunks.

Placement profiling runs **once per graph session**, not on every inference call. The first successful run must cover every SHA-bound neural source node; a recreated session must prove itself again. Pinned ORT 1.29 JSEP reads `env.webgpu.profiling.mode` in `onRunStart → setQueryType` on every run: proven runs set it to `off`, detach this runtime's observer, and add no queue-completion drains. Graph optimization remains `disabled`.

Diagnostics explicitly report `placementAudit.auditScope: 'first-run-per-session'`, `subsequentRuns: 'not-profiled'`, and `observedNeuralCpuFallback: false` for the audited executions. This is **sampled placement evidence**, not a prohibition of ORT's internal WASM kernels and not an all-shapes/per-run guarantee. Missing neural GPU dispatches reject the sampled run, but an unprofiled later dynamic shape could take a shape-dependent backend fallback; `cpuAttemptsPrevented` remains `false`. Retained `verifiedRuns` count profiled runs, not all executions.

Runtime SHA-256 proofs are bound to exact materialized graph/external-data buffers, not merely their paths. Small verified source files may reuse immutable host-side Blobs under one **32 MiB total cap**; reads from those Blobs inherit their proof. Fresh storage reads—including nonresident large files—are rehashed, failed proofs are retried, and bundle changes discard all proofs. WebGPU's maximum-buffer/binding limits are **not** available VRAM.

Local timing snapshots and execution diagnostics also persist the **executing**
`runtimeBuildSha256`, independently of unchanged model/bundle IDs. Both hot-cache
reuse and cold-host hydration require the matching
`(bundleIdentity, runtimeBuildSha256)` pair in the execution receipt and every lane
snapshot. Missing or different identities invalidate old
decisions—including legacy-model decisions after a backend correctness fix—rather
than relabelling them as current. An unchanged backend retains ordinary reuse
without another neural pass. An unbuilt/unknown backend cannot mint a current
receipt; test fixtures explicitly declare their own test identity.


Every local inference progress event carries monotonic phase observation bounds (`phaseStartedAtMs`, `phaseEndedAtMs`, `phaseCompleted`). Successful execution diagnostics return `stageTimingsMs` (phase → milliseconds), and the runtime logs one task-labelled summary on success or failure. Timings are inclusive wall intervals: nested kernel/frontend/loading stages can overlap their parent phase and must not be summed as a task latency. Worker progress exposes completed/total feature frames rather than hiding CPU preprocessing behind an unchanged inference counter.

After the one-time download and successful current-bundle test, subsequent Local inference uses cached model files fully locally. Runtime and model assets must be released together; an ordinary extension build does not publish or install them.

Local does not upload task audio for transcription or enhancement and never sends text to an LLM. It ignores saved cloud/Remote choices while preserving them for an explicit mode change. Unsupported local hardware remains an error, not a cloud fallback. Cloud/Advanced enhancement and separately configured volunteer deployments have their own remote privacy implications. Enhancement strength, source mixing and segmentation convenience hotkeys are unchanged.

Runtime and model identities are pinned together in `model-release.json`, which `make_e2e_tag_release.py` generates from the sealed export; never hand-edit it. The matching static model server is required for installation, not subsequent Local inference. The [coordinated remote-release guide](deploy/inference-release/README.md) and `prepare:inference-release` concern static hosting and backend/coordinator deployment evidence. An extension build alone neither publishes a model server nor proves model quality.

## Cloud (Simple) and Advanced modes

**Cloud (Simple)** uses explicit paid cloud transcription. Enter an OpenRouter API key, save, and reload the Babel task. No backend address, local model download, or GPU setup is needed. Use the transcription wand or a Helper transcription action to generate a draft.

- Transcription uses `microsoft/mai-transcribe-2` through OpenRouter's dedicated speech-to-text endpoint: Russian language hint, verbatim style, verbose JSON, and word timestamps.
- The two captured speaker lanes are transcribed independently; their existing identities are authoritative. Diarization is disabled for isolated lanes. Native words, punctuation, capitalization, and repetitions are retained rather than passed through L2/BERT or a Gold rewrite.
- Word timing and native draft text are retained together in extension-origin IndexedDB. Reloads, repeated actions, and Helper segment transcription reuse completed results. Only transcript/timing results are cached there, not the API key or audio bytes.
- Opening an ordinary transcription task performs only a free cache lookup. Audio is uploaded and charged only after an explicit transcription or retry action. The project-specific error-categorization clip workflow below is separate. The key is read by the extension background and sent directly to OpenRouter; Simple requests do not send it to the page or the drafting backend.
- OpenRouter/provider audio processing is cloud-based. At the current approximate $0.10 per audio hour, two one-hour speaker lanes cost about $0.20; provider pricing may change. Long PCM16 WAVs are split into bounded, non-overlapping audio chunks, with offsets retained and a declared text separator between chunk outputs.
- The same native editor, replacement bridge, playback, word navigation, and preview/apply controls remain in use. Babel Helper must be available before Simple starts a paid transcription. As with existing L0 replacement, generating the draft replaces native rows; inspect the result before saving/submitting.
- Helper text redistribution is a separate, explicitly requested OpenRouter text-model action using `google/gemini-3.8-flash` and the same key. It reviews whole-sentence allocation moves; MAI is not used as a chat model. No extra text-model pass runs after transcription.
- MAI does not guarantee Babel-specific audible-event tags or Gold interruption notation. Review verbatim details, punctuation, and timings. Backwards or unusably long word timing metadata is bounded without reordering recognized text; missing word timestamps are reported without inventing timing or silently switching models.

**Advanced** exposes the existing backend, model, reasoning/service-tier, Helper provider, hosted/self-hosted L0, downloaded browser-model, and volunteering controls. Existing nonempty settings without a mode migrate to Advanced, so an installed user's workflow is not silently switched to paid cloud transcription. Switching modes preserves Advanced preferences; Simple ignores their local-model and volunteer flags. For a self-hosted GPU engine, install [L0 Draft Engine](../l0-draft-engine/README.md).

Provider failures are visible and never cause an automatic paid retry or hidden fallback in Simple. An interrupted request whose charge/result is uncertain first shows a warning; another explicit retry may repeat that unfinished chunk, while completed chunks/lanes stay reusable.

## Error-categorization clip alignment and choices

With Babel Helper's native error-focus view, error-categorization tasks use a
separate, explicitly cloud-based path regardless of the ordinary drafting mode.
The saved OpenRouter key remains in the background. Full-recording automatic L0
timing is excluded for these tasks. When native audio is ready, MAI transcribes
only a target-recording mono PCM16 crop, bounded to ten seconds. Proportional text
position selects that rough crop; only actual returned word intervals and
unambiguous neighboring text may establish the final diff/audio context.
Alignment matching uses only letters/digits and attached combining marks.
Punctuation and symbols, including hyphens, commas and underscores, are matching
boundaries; nonspoken tags are excluded. Displayed text is not rewritten. Every
part of a hyphenated or multiword ASR item retains that item's original time
interval; no subword timestamp is synthesized.

**Initial fill** sends that aligned audio context and the cropped Human/Machine
comparison to `cloudflare/clef-omni` at `/api/alpha/decisions`, not chat completions.
The complete typed question set covers the three yes/no choices and every native
category. Validated probabilities use a 0.5 yes threshold, native category order,
and the native maximum-two/pairing restrictions. A missing category decision or
malformed output is reported, not replaced with a guessed answer. Notes and
“Other issues” are never requested, sent, or filled.

Each explicit **Initial fill** loads the current native project's complete style
guide through Babel's own guide endpoint. Missing, invalid, unavailable or
over-64,000-character guides block the paid decision request rather than silently
using no guide or truncating it. Clef receives the guide and separate
`before` / `highlighted` / `after` fragments for each transcript. The first choice
judges the whole highlighted **error**, not necessarily a whole word or sentence;
independent context differences and normalization alone do not justify “No.”
The guide's content/revision and prompt participate in the decision-schema cache
identity: old unguided decisions are not reused. MAI alignment cache identity is
unchanged, so adding the guide does not repeat successful transcription.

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

Local mode uses downloaded, cached models for your own tasks. Advanced also exposes **installed local browser models** and the explicit **Volunteer to process other users' L0 audio** preference. The development supplier build keeps shared jobs disabled regardless of a retained volunteer preference.

Local timing captures complete speaker lanes and publishes a task-bound JSON snapshot containing word timing, acoustic segmentation, e2e-tag output and final rendering state to Babel Helper. Cold-worker restoration validates the current bundle identity and the stored rendering before reuse. Segment actions retain full-lane context rather than rerunning ASR on a cropped recording. Advanced hosted timing retains its task capability and lookup/upload lifecycle. Navigation cancels pending timing waits and releases drafting controls, including while the next route has no transcript.

Replacement verification uses task-scoped recording IDs published by the page bridge, including when an initially empty transcript receives its first rows. Display labels alone are not treated as recording IDs; stale task metadata and ambiguous duplicate labels are rejected rather than guessing a lane.

## Checks

```sh
npm run typecheck
npm test
```

The CPU parity tests include pre-change seeded DSP bitwise fixtures, randomized quote/numeral/percentile comparisons and real Python morphology comparisons. For morphology, set `BABEL_MORPHOLOGY_TS_STAGE` to an accepted conversion run containing `resources/manifest.json` and `frozen-source/`, and `BABEL_MORPHOLOGY_PYTHON` to its Python interpreter. The reference imports the archive's frozen `ru_numerals.py`, not a mutable sibling source file. Tests report an explicit skip when those optional reference assets/interpreter are absent; a skipped parity test is not release-parity evidence.

Browser checks use the [shared browser setup](../../shared/babel-extension-platform/README.md#browser-checks).

Model-authoring FP32 export guards (in the existing Python/ONNX export environment):

```sh
python tests/zipenhancer_precision_policy_test.py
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
