import * as ort from '@nominy/babel-ort-webgpu/runtime';
import { runExclusiveGpuInference } from '@nominy/babel-ort-webgpu/queue';
import { resamplePoly } from '@nominy/babel-inference-core/audio-dsp';
import { createEdgeMelReader, vocalGuardDbfs, type EdgeFrontendCoefficients } from '@nominy/babel-inference-core/e2e-edge-frontend';
import { decodeEnhancementWav, encodeEnhancementWav, ZIP_SAMPLE_RATE } from '@nominy/babel-inference-core/enhancement-dsp';
import { throwIfZipCancelled } from '@nominy/babel-inference-core/enhancement-worker-client';

export interface ZipVocalGuardConfig {
  modelPath: string;
  frontendPath: string;
  floorDb: number;
  collapseDb: number;
  guardThresh: number;
  rescueFloor: number;
  padFrames: number;
  smoothFrames: number;
}

interface VocalGuardResources {
  session: ort.InferenceSession;
  frontend: EdgeFrontendCoefficients;
}

let guardPromise: Promise<VocalGuardResources> | null = null;
let guardOrtConfigured = false;

function localRms10ms(samples: Float32Array, winMs = 100): Float32Array {
  const hop = 160;
  const frames = Math.ceil(samples.length / hop);
  const framePow = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    const lo = f * hop, hi = Math.min(samples.length, lo + hop);
    let sum = 0;
    for (let i = lo; i < hi; i++) sum += samples[i]! * samples[i]!;
    framePow[f] = sum / hop;
  }
  const k = Math.max(1, Math.floor(winMs / 10));
  const halfLeft = Math.floor(k / 2);
  const out = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let acc = 0;
    for (let j = 0; j < k; j++) {
      const idx = Math.min(frames - 1, Math.max(0, f - halfLeft + j));
      acc += framePow[idx]!;
    }
    out[f] = Math.sqrt(Math.max(acc / k, 1e-12));
  }
  return out;
}

function percentile(values: Float32Array, q: number): number {
  if (!values.length) return -120;
  const sorted = values.slice().sort();
  const pos = (sorted.length - 1) * (q / 100);
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

function smoothDilate(values: Float32Array, padFrames: number, smoothFrames: number): Float32Array {
  const n = values.length;
  if (!n) return new Float32Array(0);
  let cur = values;
  if (padFrames > 0) {
    const dilated = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let mx = -Infinity;
      const lo = Math.max(0, i - padFrames), hi = Math.min(n - 1, i + padFrames);
      for (let j = lo; j <= hi; j++) if (cur[j]! > mx) mx = cur[j]!;
      dilated[i] = mx;
    }
    cur = dilated;
  }
  if (smoothFrames > 1) {
    const half = Math.floor(smoothFrames / 2);
    const sm = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let acc = 0;
      for (let j = 0; j < smoothFrames; j++) {
        const idx = Math.min(n - 1, Math.max(0, i - half + j));
        acc += cur[idx]!;
      }
      sm[i] = acc / smoothFrames;
    }
    cur = sm;
  }
  return cur;
}

async function getVocalGuardResources(config: ZipVocalGuardConfig, signal?: AbortSignal): Promise<VocalGuardResources> {
  if (!guardPromise) {
    const pending = runExclusiveGpuInference(async () => {
      throwIfZipCancelled(signal);
      const runtime = globalThis.chrome?.runtime;
      if (typeof runtime?.getURL !== 'function') throw new Error('VocalGuard assets are unavailable.');
      const [modelRes, feRes] = await Promise.all([
        fetch(runtime.getURL(`dist/${config.modelPath}`), { signal }),
        fetch(runtime.getURL(`dist/${config.frontendPath}`), { signal })
      ]);
      if (!modelRes.ok || !feRes.ok) throw new Error(`Couldn't load VocalGuard assets (HTTP ${modelRes.status}/${feRes.status}).`);
      const [modelBytes, feJson] = await Promise.all([modelRes.arrayBuffer(), feRes.json() as Promise<{ hann: number[]; filterbank: number[] }>]);
      throwIfZipCancelled(signal);
      if (!guardOrtConfigured) {
        ort.env.wasm.numThreads = 1;
        ort.env.wasm.wasmPaths = runtime.getURL('dist/vendor/ort/');
        guardOrtConfigured = true;
      }
      // ORT's JSEP backend is shared with transcription and creates its device from env.webgpu.adapter.
      // Never hand it ZipEnhancer's adapter: that engine already created its device, so the adapter is
      // consumed and ORT's (cached) backend initialization would fail for VocalGuard and local timing alike.
      // Acquire the adapter exactly as the transcription runtime does when it initializes ORT first.
      if (!ort.env.webgpu.adapter) {
        const ortAdapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance', forceFallbackAdapter: false });
        if (!ortAdapter) throw new Error('VocalGuard could not acquire a WebGPU adapter.');
        ort.env.webgpu.adapter = ortAdapter;
      }
      const session = await ort.InferenceSession.create(modelBytes, {
        executionProviders: [{ name: 'webgpu', preferredLayout: 'NCHW' }],
        graphOptimizationLevel: 'disabled'
      });
      return {
        session,
        frontend: { hann: Float32Array.from(feJson.hann), filterbank: Float32Array.from(feJson.filterbank) }
      };
    }).catch(error => {
      if (guardPromise === pending) guardPromise = null;
      throw error;
    });
    guardPromise = pending;
  }
  return guardPromise;
}

export async function releaseZipVocalGuard(): Promise<void> {
  const prev = guardPromise;
  guardPromise = null;
  if (prev) {
    try {
      const { session } = await prev;
      await runExclusiveGpuInference(() => session.release());
    } catch { /* ignore */ }
  }
}

/** Apply ZipEnhancer v3 clean-lane VocalGuard collapse protection (exact match to gate_zipft_v3.py).
 * On noisy lanes (floor20 >= floorDb, default -75 dBFS), returns the 100% wet enhanced WAV untouched (0% raw mix). */
export async function applyZipVocalGuardIfClean(
  rawSamples: Float32Array,
  sampleRate: number,
  enhancedWavBytes: Uint8Array<ArrayBuffer>,
  frameCount: number,
  config: ZipVocalGuardConfig,
  signal?: AbortSignal
): Promise<Uint8Array<ArrayBuffer>> {
  throwIfZipCancelled(signal);
  const raw16k = sampleRate === ZIP_SAMPLE_RATE ? rawSamples : resamplePoly(rawSamples, sampleRate, ZIP_SAMPLE_RATE);
  if (!raw16k.length) return enhancedWavBytes;
  const rRaw = localRms10ms(raw16k, 100);
  const rRawDb = new Float32Array(rRaw.length);
  for (let i = 0; i < rRaw.length; i++) rRawDb[i] = 20 * Math.log10(Math.max(rRaw[i]!, 1e-6));
  const floor20Db = percentile(rRawDb, 20);
  const cleanLaneGate = Math.min(1, Math.max(0, (config.floorDb - floor20Db) / 8));
  if (cleanLaneGate <= 0) return enhancedWavBytes;

  // Clean/quiet lane: run VocalGuard to rescue near-silent fragile vocalizations (laughs/chuckles).
  const enhancedDecoded = decodeEnhancementWav(enhancedWavBytes.buffer);
  const base16k = enhancedDecoded.sampleRate === ZIP_SAMPLE_RATE
    ? enhancedDecoded.samples
    : resamplePoly(enhancedDecoded.samples, enhancedDecoded.sampleRate, ZIP_SAMPLE_RATE);
  const n = Math.min(raw16k.length, base16k.length);
  const rBase = localRms10ms(base16k.subarray(0, n), 100);
  let anyCollapsed = false;
  for (let i = 0; i < rBase.length; i++) {
    const baseDb = 20 * Math.log10(Math.max(rBase[i]!, 1e-6));
    if (baseDb < config.collapseDb && rRawDb[i]! > -48) { anyCollapsed = true; break; }
  }
  if (!anyCollapsed) return enhancedWavBytes;

  const { session, frontend } = await getVocalGuardResources(config, signal);
  throwIfZipCancelled(signal);
  const reader = createEdgeMelReader(raw16k.subarray(0, n), frontend);
  const guardDb = vocalGuardDbfs(raw16k.subarray(0, n));
  const frames = reader.frames;
  const mel = reader.read(0, frames);
  const pfRaw = new Float32Array(frames);

  const runChunk = async (lo: number, hi: number, keepStart: number, keepEnd: number) => {
    const length = hi - lo;
    const buf = new Float32Array(length * 65);
    for (let t = 0; t < length; t++) {
      const src = (lo + t) * 64, dst = t * 65;
      for (let b = 0; b < 64; b++) buf[dst + b] = mel[src + b]!;
      buf[dst + 64] = guardDb[lo + t] ?? -100;
    }
    const input = new ort.Tensor('float32', buf, [1, length, 65]);
    const outputs = await runExclusiveGpuInference(async () => {
      throwIfZipCancelled(signal);
      try { return await session.run({ mel_db: input }, ['logits']); }
      finally { input.dispose(); }
    });
    try {
      const logits = outputs.logits?.data as Float32Array;
      for (let t = keepStart; t < keepEnd; t++) {
        const base = (t - lo) * 2;
        const pv = 1 / (1 + Math.exp(-logits[base]!));
        const pf = 1 / (1 + Math.exp(-logits[base + 1]!));
        pfRaw[t] = Math.min(pv, pf);
      }
    } finally { for (const t of Object.values(outputs)) t.dispose(); }
  };

  if (frames <= 12000) {
    await runChunk(0, frames, 0, frames);
  } else {
    const core = 6000, ctx = 400;
    for (let s = 0; s < frames; s += core) {
      const e = Math.min(frames, s + core);
      await runChunk(Math.max(0, s - ctx), Math.min(frames, e + ctx), s, e);
    }
  }

  const pf = smoothDilate(pfRaw, config.padFrames, config.smoothFrames);
  const alpha10 = new Float32Array(frames);
  let maxAlpha = 0;
  for (let i = 0; i < frames; i++) {
    const baseDb = 20 * Math.log10(Math.max(rBase[i] ?? 1e-6, 1e-6));
    const rawDb = rRawDb[i] ?? -120;
    const collapseGate = cleanLaneGate * Math.min(1, Math.max(0, (config.collapseDb - baseDb) / 6))
      * Math.min(1, Math.max(0, (rawDb + 48) / 6));
    const pProtect = Math.min(1, Math.max(0, (pf[i]! - config.guardThresh) / 0.10));
    const ratio = (rBase[i] ?? 0) / Math.max(rRaw[i] ?? 1e-6, 1e-6);
    const targetFloor = config.rescueFloor * pProtect * collapseGate;
    const deficit = Math.max(0, targetFloor - ratio);
    const a = pf[i]! < config.guardThresh ? 0 : Math.min(config.rescueFloor, Math.max(0, deficit / Math.max(1 - ratio, 1e-3)));
    alpha10[i] = a;
    if (a > maxAlpha) maxAlpha = a;
  }
  if (maxAlpha <= 1e-4) return enhancedWavBytes;

  // Linearly upsample 10ms alpha from frame centers (k*160 + 80) to 16 kHz samples and blend
  const out16k = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const pos = (i - 80) / 160;
    let a: number;
    if (pos <= 0) a = alpha10[0]!;
    else if (pos >= frames - 1) a = alpha10[frames - 1]!;
    else {
      const lo = Math.floor(pos);
      a = alpha10[lo]! + (alpha10[lo + 1]! - alpha10[lo]!) * (pos - lo);
    }
    out16k[i] = base16k[i]! + a * (raw16k[i]! - base16k[i]!);
  }
  const outNative = sampleRate === ZIP_SAMPLE_RATE ? out16k : resamplePoly(out16k, ZIP_SAMPLE_RATE, sampleRate);
  return encodeEnhancementWav(outNative, sampleRate, frameCount);
}
