import { build } from 'esbuild';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inferenceRuntimeBuildOptions } from './inference-runtime-build.mjs';
import { ortRuntimeAssetNames, resolveOrtRuntimeAsset } from '@nominy/babel-ort-webgpu/assets';
import { prepareZipWebGpuArtifact, resolveZipWebGpuAsset, zipWebGpuAssets } from '@nominy/babel-zipenhancer/assets';
import { inferenceSourceIdentityPlugin } from './inference-source-identity.mjs';
import { ortLfm3RuntimeAssets } from '@nominy/babel-lfm3/assets';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8'));
const destination = path.join(root, '.artifacts/inference-backend/extension');
await mkdir(destination, { recursive: true });
await prepareZipWebGpuArtifact();
await build({ ...inferenceRuntimeBuildOptions, entryPoints: [path.join(root, 'src/backend/inference-page.ts')], outfile: path.join(destination, 'inference.js'),
  bundle: true, platform: 'browser', format: 'esm', target: 'chrome114', conditions: ['onnxruntime-web-use-extern-wasm'],
  plugins: [...inferenceRuntimeBuildOptions.plugins, inferenceSourceIdentityPlugin(root)],
  inject: [path.join(root, 'scripts/inference-source-identity.mjs')],
  define: { ...inferenceRuntimeBuildOptions.define, __BABEL_DEV_LOCAL_MODEL_URL__: JSON.stringify(process.env.BABEL_DEV_LOCAL_MODEL_URL || ''),
    __BABEL_PRIVATE_VALIDATION_BUILD__: process.env.BABEL_PRIVATE_VALIDATION_BUILD === '1' ? 'true' : 'false' }
});
await build({ entryPoints: [path.join(root, 'src/workers/audio-enhancement.ts')],
  outfile: path.join(destination, 'dist/workers/audio-enhancement.js'), bundle: true,
  platform: 'browser', format: 'iife', target: 'chrome114' });
await build({ entryPoints: [path.join(root, 'src/workers/local-asr-frontend.ts')],
  outfile: path.join(destination, 'dist/workers/local-asr-frontend.js'), bundle: true,
  platform: 'browser', format: 'iife', target: 'chrome114' });
await rm(path.join(destination, 'dist/models'), { recursive: true, force: true });
await mkdir(path.join(destination, 'dist/models'), { recursive: true });
for (const name of zipWebGpuAssets) {
  await copyFile(resolveZipWebGpuAsset(name), path.join(destination, 'dist/models', name));
}
// Transcription Studio hosts this page in WebView2 and maps lane audio to the https://studio-audio.example virtual host.
// A fixed public key (not the store extension's) pins the id lpheeelinpiegglaogcfhnenmjiebadd, so the origin owning
// the cached model bundle survives install-path changes. Unpacked loading needs no private key; none is kept.
const BACKEND_EXTENSION_KEY = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA8/EczXM+oDWjjP2AbSlWFre68CfcO9m0I/B4NWefskYGYTxxG5U1uXT9cYwKy+G9ggzUUbJSU5wLxOUkxP4B1Wao7amYn1T4/DUXGp+/FvWf/oheaH93b5n+3vgHQGG4ycmVBnN7h909YHwtcYsqrRKud/thsEz385m+ODlkTKzNSVpXGkQxxBx8KnM7BMubXpsqTX37TLWrRvfmZ2ElwjZuvg86P56R1RiG+AuLW1GnVCA952Rpach2UblgYxLWv97ugqdf146HQSrDYvyX9DyrBcIIu5yqY6vZBCB+zstiyQK8JASlsagws8yOkIWIaIKB3I1pGQloHIIO3kNMtQIDAQAB';
await writeFile(path.join(destination, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Babel trusted e2e-tag runtime', version,
  key: BACKEND_EXTENSION_KEY,
  permissions: ['storage', 'unlimitedStorage'],
  host_permissions: ['https://reviewgen.ovh/*', 'http://127.0.0.1/*', 'http://localhost/*', 'https://studio-audio.example/*'],
  background: { service_worker: 'background.js' },
  content_security_policy: { extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'; connect-src 'self' https://reviewgen.ovh http://127.0.0.1:* http://localhost:* https://studio-audio.example" }
}, null, 2));
await writeFile(path.join(destination, 'background.js'), 'chrome.runtime.onInstalled.addListener(() => {});');
await writeFile(path.join(destination, 'inference.html'), '<!doctype html><meta charset="utf-8"><title>Babel inference</title><script type="module" src="inference.js"></script>');
await mkdir(path.join(destination, 'dist/vendor/ort'), { recursive: true });
for (const name of ortRuntimeAssetNames) {
  await copyFile(resolveOrtRuntimeAsset(name), path.join(destination, 'dist/vendor/ort', name));
}
// The LFM3 text decoder (LLM Draft text, model test) runs on ORT 1.30's native WebGPU loader/WASM pair.
await mkdir(path.join(destination, 'dist/vendor/ort-lfm3'), { recursive: true });
for (const { name, sourcePath } of ortLfm3RuntimeAssets) {
  await copyFile(sourcePath, path.join(destination, 'dist/vendor/ort-lfm3', name));
}
await copyFile(path.join(root, 'model-release.json'), path.join(root, '.artifacts/inference-backend/model-release.json'));
await copyFile(path.join(root, 'scripts/inference-backend-worker.mjs'), path.join(root, '.artifacts/inference-backend/worker.mjs'));
// The server imports the shared lane limits/errors from @nominy/babel-inference-core; bundle them into server.mjs.
await build({ entryPoints: [path.join(root, 'scripts/inference-backend-server.mjs')], outfile: path.join(root, '.artifacts/inference-backend/server.mjs'),
  bundle: true, platform: 'node', format: 'esm', target: 'node20' });
console.log(`Trusted backend runtime: ${destination}`);
