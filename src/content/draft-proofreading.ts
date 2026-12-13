import { D1_LOCAL_BUILD } from '@nominy/babel-lfm3/d1-channel';
import { decodeEnhancementWav, encodeEnhancementWav } from '@nominy/babel-inference-core/enhancement-dsp';
import { resamplePoly } from '@nominy/babel-inference-core/audio-dsp';
import { makePanelAudio, panelBatches, PROOF_BATCH_SECONDS, PROOF_RECORDING_SECONDS, RATE as rate, type PanelTrack, type PanelRow } from '../core/proof-panel';
import type { L0DraftRow } from '@nominy/babel-inference-core/contracts';
import { draftContext, orderedRows, PROOFREAD_PORT, proofreadRows, type ProofreadInput } from '../core/draft-proofreading';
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
    if (decoded.samples.length>PROOF_RECORDING_SECONDS*decoded.sampleRate) throw new Error('Unsupported duration.');
    channels.set(lane,resamplePoly(decoded.samples,decoded.sampleRate,rate));
  }
  return makePanelAudio(rows,original,source.timing,channels);
}

export async function mixOriginals(blobs: (Blob | undefined)[], signal: AbortSignal) {
  const decoder = new OfflineAudioContext(1, 1, rate);
  let mix = new Float32Array(0);
  for (const blob of blobs) {
    signal.throwIfAborted();
    if (!blob?.size) throw new Error('Missing original audio.');
    const buffer = await decoder.decodeAudioData(await blob.arrayBuffer());
    if (!buffer.length || buffer.length > PROOF_RECORDING_SECONDS * rate) throw new Error('Unsupported duration.');
    if (!mix.length && buffer.numberOfChannels === 1) {
      mix = buffer.getChannelData(0);
      continue;
    }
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
  // Keep long recordings as PCM until each window is ready for dispatch.
  return mix.length <= PROOF_BATCH_SECONDS * rate ? encodeWav(mix) : mix;
}

function encodeWav(mix:Float32Array) {
  const wav = encodeEnhancementWav(mix, rate, mix.length);
  const chunks: string[] = [];
  // Multiples of three keep the intermediate base64 chunks free of padding.
  for (let i = 0; i < wav.length; i += 491520) chunks.push(encodeAudioChunk(wav.subarray(i, i + 491520)));
  return chunks.join('');
}

// Windows can overlap in audio, never in row ownership. If a speaker straddles
// the cut, start the next window at that row rather than sending half a word.
function* mixedBatches(rows:L0DraftRow[], original:TranscriptRow[], mix:string|Float32Array) {
  if (typeof mix === 'string') {
    yield {...draftContext(rows,original),wav:mix,first:0,last:rows.length};
    return;
  }
  const sorted=orderedRows(rows);
  const max=PROOF_BATCH_SECONDS*rate;
  let end=0;
  for(let first=0;first<sorted.length;){
    const rowStart=Math.round(sorted[first].startSeconds*rate);
    if(rowStart>=mix.length) throw new Error('Missing audio for a draft row.');
    // Consume leading silence only as needed to fit more complete rows.
    let start=Math.min(end,rowStart), last=first;
    while(last<sorted.length){
      const required=Math.min(mix.length,Math.round(sorted[last].endSeconds*rate))-max;
      if(required>rowStart)break;
      start=Math.max(start,required);
      last++;
    }
    if(last===first) throw new Error('Single row exceeds provider capacity.');
    end=Math.min(mix.length,start+max);
    const context=draftContext(sorted,original,{first,last,start:start/rate,end:end/rate});
    yield {...context,wav:encodeWav(mix.subarray(start,end)),first,last};
    first=last;
  }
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
  const patches: unknown[] = [];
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
    const key=source?.jobId.trim();
    let taskKey:string|undefined;
    if (key) {
      const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(key));
      taskKey=Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('');
    }
    async function send(input:ProofreadInput,first:number,last:number) {
      signal.throwIfAborted();
      await checkCurrent();
      signal.throwIfAborted();
      try {
        const response=await request({...input,taskKey,isolated,qa},signal);
        signal.throwIfAborted();
        for(const patch of response) {
          if(!patch || typeof patch!=='object' || !('row' in patch) || typeof patch.row!=='string') continue;
          const id=Number(patch.row.slice(1));
          if(id>first && id<=last) patches.push(patch);
        }
      } catch (error) {
        signal.throwIfAborted();
        const reason=error instanceof Error?error.message:'Proofreading unavailable.';
        throw new Error(label+' failed. '+reason+' No draft inserted.');
      }
    }
    if(panel){
      if(!source)throw new Error('Missing speaker audio for proofreading.');
      const montage=await isolate(rows,original,audio,source,signal);
      context=montage.rows;
      let first=0;
      for(const batch of panelBatches(montage)){
        const last=first+batch.rows.length;
        await send({panel:batch.rows,draft:'',original:'',speakers:source.lanes.length,wav:encodeWav(batch.samples)},first,last);
        first=last;
      }
    }else{
      const mixed=await mix(audio,signal);
      if(!mixed)throw new Error('Missing original audio for proofreading.');
      for(const {first,last,...input} of mixedBatches(rows,original,mixed)) await send(input,first,last);
    }
  }
  signal.throwIfAborted();
  const result = proofreadRows(rows,patches);
  return {rows: result.rows, note: ' ' + label + ' changed ' + result.changed + (result.changed === 1 ? ' row.' : ' rows.') +
    (result.rejected ? ' Skipped ' + result.rejected + ' unsafe corrections.' : '')+
    (context.length?reviewSpots(result.rows,context):'')};
}
