// Isolated lab only: imports the same production graph, DSP, segmentation and mixer.
// No content scripts, task transport, save endpoint, or editor mutation is installed.
import './inference-page';
import { base64ToBytes, bytesToBase64 } from '../core/base64';
import { getAudioEnhancementModel } from '../core/audio-enhancement-runtime';
import { getCachedBundleDescriptor } from '../core/local-model-bundle';
import { LOCAL_MODEL_BASE_URL } from '../core/settings';
import { readSourceWavHeader, mixEnhancementWav } from '../../../../babel-helper-extension-repo/src/content/audio-enhancement-mix';

Object.assign(globalThis, { babelAppliedReplay: {
  describe: async () => ({ enhancement: getAudioEnhancementModel(), modelBaseUrl: LOCAL_MODEL_BASE_URL,
    bundle: await getCachedBundleDescriptor(LOCAL_MODEL_BASE_URL) }),
  header: (audio: string) => readSourceWavHeader(base64ToBytes(audio).buffer),
  mix: (original: string, enhanced: string, strength: number) =>
    bytesToBase64(new Uint8Array(mixEnhancementWav(base64ToBytes(original).buffer, base64ToBytes(enhanced).buffer, strength)))
} });
