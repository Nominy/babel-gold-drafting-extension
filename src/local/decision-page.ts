import {listenD1} from '@nominy/babel-lfm3/d1-channel';
import {mountD1Workspace} from '@nominy/babel-lfm3/d1-workspace';
import type {D1Questions} from '@nominy/babel-lfm3/d1-choices';
import {resamplePoly} from '@nominy/babel-inference-core/audio-dsp';
import {parseMaiPcmWav} from '../background/mai-audio';
const run=mountD1Workspace(chrome.runtime.getURL('dist/vendor/ort-lfm3/'));
const settings=document.createElement('a');settings.href=chrome.runtime.getURL('options.html');settings.textContent='Gold settings (ASR model and Run on: This PC)';document.querySelector('main')!.append(settings);
listenD1(sender=>!sender.tab && (!sender.url||sender.url===chrome.runtime.getURL('dist/background/ai-broker.js')),async(value,signal)=>{
  const m=value as {kind:string;id:string;wav:string;state:unknown;questions:D1Questions};if(m?.kind!=='gold'||typeof m.wav!=='string')throw Error('Invalid local Gold request.');
  const pcm=await parseMaiPcmWav(Uint8Array.from(atob(m.wav),x=>x.charCodeAt(0)));if(pcm.channels!==1||pcm.durationSeconds>10)throw Error('Expected an aligned mono clip up to 10 seconds.');
  const view=new DataView(pcm.pcm.buffer,pcm.pcm.byteOffset,pcm.pcm.byteLength),samples=Float32Array.from({length:pcm.frameCount},(_,i)=>view.getInt16(i*2,true)/32768);
  return run({title:`Gold error ${m.id} · complete project guide and aligned audio`,state:m.state,samples:pcm.sampleRate===16000?samples:resamplePoly(samples,pcm.sampleRate,16000),approval:true,
    questions:Object.entries(m.questions).map(([id,question])=>({id,label:id,question}))},signal);
}).catch(e=>{document.querySelector('#status')!.textContent=String(e);});
