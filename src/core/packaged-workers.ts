import type { ZipDspWorkerPort } from '@nominy/babel-inference-core/enhancement-worker-protocol';

/** The extension's packaged ASR frontend worker (src/workers/local-asr-frontend.ts). */
export function createPackagedAsrFrontendWorker(): Worker {
  return new Worker(chrome.runtime.getURL('dist/workers/local-asr-frontend.js'));
}

/** The extension's packaged ZipEnhancer CPU DSP worker (src/workers/audio-enhancement.ts). */
export function createPackagedZipDspWorker(): ZipDspWorkerPort {
  const runtime = globalThis.chrome?.runtime;
  if (typeof runtime?.getURL !== 'function' || typeof Worker !== 'function') throw new Error('ZipEnhancer cannot locate its packaged CPU DSP worker.');
  return new Worker(runtime.getURL('dist/workers/audio-enhancement.js'), { name: 'zipenhancer-cpu-dsp' });
}
