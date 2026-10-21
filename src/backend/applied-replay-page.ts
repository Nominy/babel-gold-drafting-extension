// Isolated lab only: imports the same production graph, DSP, segmentation and mixer.
// No content scripts, task transport, save endpoint, or editor mutation is installed.
import './inference-page';
import { getAudioEnhancementModel } from '../core/audio-enhancement-runtime';
import { getCachedBundleDescriptor } from '../core/local-model-bundle';
import { LOCAL_MODEL_BASE_URL } from '../core/settings';
import { readSourceWavHeader, mixEnhancementWav } from '../../../../babel-helper-extension-repo/src/content/audio-enhancement-mix';

function decode(value: string): ArrayBuffer {
  return Uint8Array.from(atob(value), char => char.charCodeAt(0)).buffer;
}
function encode(value: ArrayBuffer): string {
  const bytes = new Uint8Array(value);
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(binary);
}
Object.assign(globalThis, { babelAppliedReplay: {
  describe: async () => ({ enhancement: getAudioEnhancementModel(), modelBaseUrl: LOCAL_MODEL_BASE_URL,
    bundle: await getCachedBundleDescriptor(LOCAL_MODEL_BASE_URL) }),
  header: (audio: string) => readSourceWavHeader(decode(audio)),
  mix: (original: string, enhanced: string, strength: number) => encode(mixEnhancementWav(decode(original), decode(enhanced), strength))
} });
