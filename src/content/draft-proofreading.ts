import { D1_LOCAL_BUILD } from '@nominy/babel-lfm3/d1-channel';
import { decodeEnhancementWav, encodeEnhancementWav } from '@nominy/babel-inference-core/enhancement-dsp';
import { resamplePoly } from '@nominy/babel-inference-core/audio-dsp';
import { makePanelAudio, RATE as rate, type PanelTrack, type PanelRow } from '../core/proof-panel';
import type { L0DraftRow } from '@nominy/babel-inference-core/contracts';
import { draftContext, PROOFREAD_PORT, proofreadRows, type ProofreadInput } from '../core/draft-proofreading';
import { rankedReviewSpots } from '../core/proof-evidence';
import { encodeAudioChunk } from '../core/local-model-offscreen-protocol';
import type { ExtensionSettings, TranscriptRow } from '../core/types';

interface ProofSource { jobId:string; lanes:string[]; timing:PanelTrack[] }
async function isolate(rows:L0DraftRow[], original:TranscriptRow[], audio:(Blob|undefined)[],
  source:ProofSource, signal:AbortSignal) {
  const channels = new Map<string,Float32Array>();
  for (const [i,lane] of source.lanes.entries()) {
    signal.throwIfAborted();
    const blob = audio[i];
    if (!blob?.size) throw new Error('Missing speaker audio.');
    const bytes=await blob.arrayBuffer();
    let decoded;
    try { decoded=decodeEnhancementWav(bytes); }
    catch {
      const buffer=await new OfflineAudioContext(1,1,rate).decodeAudioData(bytes);
      if (buffer.numberOfChannels!==1) throw new Error('Unsupported speaker audio.');
      decoded={samples:buffer.getChannelData(0),sampleRate:rate};
    }
    if (decoded.samples.length>780*decoded.sampleRate) throw new Error('Unsupported duration.');
    channels.set(lane,resamplePoly(decoded.samples,decoded.sampleRate,rate));
  }
  const montage=makePanelAudio(rows,original,source.timing,channels);
  return {panel:montage.rows, draft:'', original:'', speakers:channels.size, wav:encodeWav(montage.samples)};
}

export async function mixOriginals(blobs: (Blob | undefined)[], signal: AbortSignal): Promise<string> {
  const decoder = new OfflineAudioContext(1, 1, rate);
  let mix = new Float32Array(0);
  for (const blob of blobs) {
    signal.throwIfAborted();
    if (!blob?.size) throw new Error('Missing original audio.');
    const buffer = await decoder.decodeAudioData(await blob.arrayBuffer());
    if (!buffer.length || buffer.length > 740 * rate) throw new Error('Unsupported duration.');
    if (buffer.length > mix.length) {
      const next = new Float32Array(buffer.length);
      next.set(mix);
      mix = next;
    }
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
      const samples = buffer.getChannelData(channel);
      for (let i = 0; i < samples.length; i++) mix[i] += samples[i] / buffer.numberOfChannels;
    }
  }
  signal.throwIfAborted();
  return encodeWav(mix);
}

function encodeWav(mix:Float32Array) {
  const wav = encodeEnhancementWav(mix, rate, mix.length);
  const chunks: string[] = [];
  // Multiples of three keep the intermediate base64 chunks free of padding.
  for (let i = 0; i < wav.length; i += 491520) chunks.push(encodeAudioChunk(wav.subarray(i, i + 491520)));
  return chunks.join('');
}

export function requestProofreading(input: ProofreadInput, signal: AbortSignal): Promise<unknown[]> {
  signal.throwIfAborted();
  return new Promise((resolve,reject) => {
    const port = chrome.runtime.connect({name: PROOFREAD_PORT});
    const cancel = () => finish(undefined, signal.reason);
    const timer = setTimeout(() => finish(undefined, new Error('Proofreading timed out.')), input.panel ? 300000 : 120000);
    let done = false;
    function finish(patches?: unknown[], error?: unknown) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort',cancel);
      port.disconnect();
      if (patches) resolve(patches);
      else reject(error ?? new Error('Proofreading disconnected.'));
    }
    signal.addEventListener('abort',cancel,{once:true});
    port.onDisconnect.addListener(() => finish());
    port.onMessage.addListener(response => {
      if(response?.qaSkipped)finish(undefined,new Error('QA second pass failed.'));
      else if(!response?.error&&Array.isArray(response?.patches))finish(response.patches);
      else finish(undefined, new Error(response?.error || 'Proofreading unavailable.'));
    });
    try { port.postMessage(input); } catch (error) { finish(undefined,error); }
  });
}

export function reviewSpots(rows:L0DraftRow[], context:PanelRow[]) {
  const issues=rankedReviewSpots(rows,context).map(({seconds:s,reason})=>
    Math.floor(s/60)+':'+String(s%60).padStart(2,'0')+' '+reason);
  return issues.length?' Check '+issues.slice(0,3).join(', ')+(issues.length>3?' (+'+(issues.length-3)+')':'')+'.':'';
}

export async function prepareProofreadDraft(rows: L0DraftRow[], original: TranscriptRow[],
  audio: (Blob | undefined)[], settings: ExtensionSettings, signal: AbortSignal,
  checkCurrent: () => Promise<void>, mix = mixOriginals, request = requestProofreading, source?:ProofSource) {
  signal.throwIfAborted();
  if (!settings.draftProofreading || settings.llmRefinementEnabled || !rows.length) return {rows, note:''};
  let patches: unknown[] = [];
  let label = 'Local proofreading';
  const isolated=settings.draftProofreading==='isolated';
  const qa=settings.draftProofreading==='qa';
  const panel=isolated||qa||settings.draftProofreading==='panel';
  let context:PanelRow[]=[];
  if (settings.draftProofreading === 'hydrogen' || panel) {
    label=qa?'QA focus':isolated?'Isolated Hydrogen':panel?'Gemini panel':'Hydrogen';
    if (D1_LOCAL_BUILD || !settings.audioInputEnabled || !settings.openRouterApiKey.trim()) {
      throw new Error('Paid proofreading requires the standard build, Include audio and an OpenRouter key.');
    }
    let input:ProofreadInput;
    if(panel){
      if(!source)throw new Error('Missing speaker audio for proofreading.');
      input=await isolate(rows,original,audio,source,signal);
    }else{
      const wav=await mix(audio,signal);
      if(!wav)throw new Error('Missing original audio for proofreading.');
      input={...draftContext(rows,original),wav};
    }
    signal.throwIfAborted();
    context=input.panel??[];
    const key=source?.jobId.trim();
    if (key) {
      const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(key));
      input.taskKey=Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('');
    }
    await checkCurrent();
    signal.throwIfAborted();
    try {
      patches=await request({...input,isolated,qa},signal);
    } catch (error) {
      signal.throwIfAborted();
      const reason=error instanceof Error?error.message:'Proofreading unavailable.';
      throw new Error(label+' failed. '+reason+' No draft inserted.');
    }
  }
  signal.throwIfAborted();
  const result = proofreadRows(rows,patches);
  return {rows: result.rows, note: ' ' + label + ' changed ' + result.changed + (result.changed === 1 ? ' row.' : ' rows.') +
    (result.rejected ? ' Skipped ' + result.rejected + ' unsafe corrections.' : '')+
    (context.length?reviewSpots(result.rows,context):'')};
}
