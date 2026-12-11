# Browser-local model hosting

This guide covers static hosting for the Local model release `local-e2e-tag-v4g-2026-10-27-r1` (`model-release.json` `id`).

The model bundle is about 492 MB (schema `babel-e2e-tag-bundle-v2`, under the 600,000,000-byte target): one GigaAM-v3 e2e-tag FP16 WebGPU graph (`e2e/e2e-tag.fp16.onnx`, about 445 MB) sharing its encoder with the learned segmentation/edge heads (`e2e/segmentation.onnx`, `e2e/edges.onnx`, `e2e/segmentation.json`), with its sidecar, frontend coefficients, GPU placement, verification receipts, text resources, word-trigram LM (`e2e/e2e-lm.json`) and decoder config (`e2e/decoder.json`) under `e2e/`, plus the morphology dictionaries under `morphology/`. The single graph maps original audio directly to annotated text (punctuation, case, numerals, event and angle tags); the LM beam search only reranks its CTC paths. The browser runtime does not fall back to neural CPU inference.

## Browser-local static download

The immutable supplier is `https://reviewgen.ovh/browser-model/local-e2e-tag-v4g-2026-10-27-r1/` (`modelBaseUrl`). It contains `manifest.json` and exactly the files pinned by `model-release.json` `graphs` and `resources`, in the `e2e/`, `morphology/` and `licenses/` subdirectories. The manifest `files` closure, byte total, `targetBytes` and `source.e2e` (checkpoint, checkpoint config, graph and sidecar SHA-256) must equal the release; the extension rejects any extra, missing or mismatched file and checks that the sidecar's `graphSha256`/`graphBytes` describe the downloaded graph before activation.

Publish the sealed export with the experiment repository's `scripts/Start-StaticModelPublish.ps1`. The launcher prints its unique detached psmux attach route and writes `launch.json` containing exact stop/resume controls. It exercises an actual SSH chunk STOP/resume before bulk work, reuses remote files only after full SHA-256 agreement, and persists per-4-MiB chunk receipts. `STOP` drains the current RPC within its 120-second transport deadline; resume reconciles uncertain chunks and never reuploads verified completed files. Preserve `events.jsonl`, `status.json`, `exit.json`, and `remote-sha256-inventory.json` as publication evidence.

The block in `apache-models.conf` belongs inside the existing TLS vhost before its broad `/browser-model/` alias and frontend proxy. Keep older aliases unchanged. Run `apache2ctl configtest` before a graceful reload. Verify public GET/HEAD/OPTIONS, `Access-Control-Allow-Headers: Range`, exact 206/Content-Range and byte contents, identity encoding, MIME and Content-Length. Do not activate a partial inventory or overwrite this immutable URL.

The experiment controller `python scripts/activate_static_model_route.py --run-dir PUBLICATION_RUN_DIRECTORY --source SEALED_DIRECTORY --config FULL_PATH_TO_APACHE_MODELS_CONF` performs that static-only configtest/reload and public verification under a second detached psmux session. `route-launch.json` records its attach, `ROUTE_STOP`, and `--resume` controls. It waits for the source-bound full SHA inventory, archives chunk receipts outside the public directory, checkpoints each HTTP check in `public-checks.json`, and retains terminal evidence in `route-exit.json`. Its restart unit is the config transaction or one bounded HTTP request; it never starts or changes an inference service.

The public URL also serves the authorized 15-second mono 16-kHz PCM16 sample and its LibriVox public-domain license (`sample-russian-15s.wav`, SHA-256 `38aaa62e76a2c81a09a3de1b4f883494cc0807e48f88bf6ef56aec21781c49be`; `sample-russian-15s-license.txt`, SHA-256 `196ca757dcd724059c22b8c80801973118a2e005435216a733a06719a411586a`). They are not part of the model manifest.

For loopback development, `npm run models:serve-dev -- --bundle EXPORT_DIRECTORY [--port 8798]` (`scripts/serve-dev-local-model.mjs`) serves the same pinned bytes at `/local-model/`; build with `BABEL_DEV_LOCAL_MODEL_URL=http://127.0.0.1:8798/local-model`. The supplier verifies the manifest schema, release, target, `source.e2e` and exact file closure, and every file's bytes/SHA against `model-release.json`; the sample WAV/license pair is optional. If either sample file or `--sample-dir` is supplied, both files and the existing public-domain license/audio constraints remain required. This command exposes no inference or upload API.

## Extension rollout

After verifying the public model URL, build the Gold ZIP with `npm run build:zip` and submit it through the existing release workflow. The production build points at the immutable model URL; localhost builds are prohibited in store packaging. The candidate version must exceed every published or pending store version at submission time.

New Local clients open model setup automatically. Updated Local clients also open setup if their current bundle is missing, outdated, or untested. SHA-matching cached files are reused across the old and new supplier URLs; changed files are downloaded and verified in a staging cache. Inference remains blocked until the current release passes the user's WebGPU test. Existing mode, API key, LLM, and volunteer preferences remain intact.

Local transcription is followed by Gold drafting when a key is configured and “Don't run the LLM” is unchecked. This uses the saved backend/model and audio-input preference. Volunteering remains opt-in.

Monitor model download and WebGPU setup failures. Retain older immutable model URLs for older extension versions. A Chrome Store update cannot be rolled back instantly; do not remove client caches or user settings during a correction.
