import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeEnhancementWav } from '@nominy/babel-inference-core/enhancement-dsp';
import { chargeProof } from '../src/background/proof-budget';
import { fetchProofreading } from '../src/background/draft-proofreading';
import { prepareProofreadDraft } from '../src/content/draft-proofreading';
import { normalizeSettings } from '../src/core/settings';
import { RATE } from '../src/core/proof-panel';
import { localProofread } from '../src/core/draft-proofreading';
import { qaEdits } from '../src/core/qa-proof';

test('contract C-PROOF-9: local checks respect annotations and distinguish tagged English from slang',()=>{
  const text='Она сказала: «[смех] кринжевая история!»';
  assert.equal(localProofread(text),'Она сказала: «[смех] Кринжовая история!»');
  const fixed='Он: «<иностранная-речь="EN"> That\'s crazy! </иностранная-речь>»';
  assert.equal(localProofread('Он: «<иностранная-речь="EN"> датс крейзи! </иностранная-речь>»'),fixed);
  assert.equal(localProofread(fixed),fixed);
  assert.equal(localProofread('Я: "— извените, врядли".'),'Я: "— Извините, вряд ли".');
  for(const s of ['Тогда бы было крейзи. Ты доба. Да.','[извените] {СКАЗ: кринжевая} слово «вайлд»',
    '<иностранная-речь="EN"> датс непонятно </иностранная-речь>','<иностранная-речь="DE"> крейзи </иностранная-речь>']){
    assert.equal(localProofread(s),s);
  }
});

const spelling={row:'R1',before:'грильяш',after:'грильяж',kind:'spelling',certainty:99};
test('contract C-PROOF-10: QA requires unique safe spans and ignores filler edits',()=>{
  const edits=(text:string,...patches:unknown[])=>qaEdits([{row:'R1',speaker:'S1',text,ctc:'',babel:'',start:0,end:RATE}],patches);
  const asr={...spelling,kind:'asr',before:'Ты доба',after:'Стыдоба'};
  assert.deepEqual(edits('Ты доба. И грильяш.',asr,spelling),[{row:'R1',text:'Стыдоба. И грильяж.'}]);
  for(const s of ['грильяш и грильяш','[грильяш]','{СКАЗ: грильяш}','грильяшка','<иностранная-речь="EN"> грильяш </иностранная-речь>']){
    assert.deepEqual(edits(s,spelling),[]);
  }
  assert.deepEqual(edits('грильяш',spelling,spelling),[]);
  assert.deepEqual(edits('Да.',{...asr,before:'Да',after:'М-да'}),[]);
  assert.deepEqual(edits('грильяш',{...spelling,certainty:92}),[]);
  const foreign={...spelling,kind:'foreign',before:'датс вайлд',after:'<иностранная-речь="EN"> that\'s wild </иностранная-речь>'};
  assert.deepEqual(edits('Это датс вайлд.',foreign),[{row:'R1',text:'Это '+foreign.after+'.'}]);
  assert.deepEqual(edits('Это датс вайлд.',{...foreign,before:'Это датс вайлд',after:'Там '+foreign.after}),[]);
  assert.deepEqual(edits('датс вайлд',{...foreign,after:foreign.after.replace('wild','вайлд')}),[]);
  assert.deepEqual(edits('датс вайлд',{...foreign,certainty:94}),[]);
});

test('contract C-PROOF-10: QA checks the isolated draft within one budget and handles interruptions',async()=>{
  const settings=normalizeSettings({draftProofreading:'qa',openRouterApiKey:'test',audioInputEnabled:true});
  const row={id:'private-row',lane:'private-lane',startSeconds:0,endSeconds:1,text:'Ты доба. И грильяш.'};
  const blob=new Blob([encodeEnhancementWav(new Float32Array(RATE).fill(.25),RATE,RATE)]);
  const first='Стыдоба. И грильяш.';
  for(const mode of ['ok','budget','disabled','abort','first402','second402','truncated']){
    const controller=new AbortController();
    const keys:string[]=[];
    const requests:string[]=[];
    const charge:typeof chargeProof=async (key,amount,run)=>{
      keys.push(key);
      assert.ok(amount>0);
      if(mode==='budget'&&keys.length===2)throw Error('budget');
      return run();
    };
    const send:typeof fetch=async (_url,init)=>{
      const body=String(init?.body);
      requests.push(body);
      if(mode==='abort')controller.abort();
      if(mode==='first402'||(mode==='second402'&&requests.length===2))return new Response(null,{status:402});
      if(mode==='truncated'&&requests.length===2)return Response.json({choices:[{finish_reason:'length'}]});
      const patches=requests.length===1?[{row:'R1',text:first,kind:'asr',certainty:98}]:[spelling];
      return Response.json({usage:{cost:.01},choices:[{finish_reason:'stop',message:{content:JSON.stringify({patches})}}]});
    };
    const proof=prepareProofreadDraft([row],[],[blob],settings,controller.signal,async()=>{},undefined,
      (input,s)=>fetchProofreading(input,s,async()=>mode==='disabled'&&requests.length?
        {...settings,audioInputEnabled:false}:settings,send,charge),
      {jobId:'private-id',timing:[],lanes:[row.lane]});
    if(mode==='abort'){await assert.rejects(proof,{name:'AbortError'});assert.equal(requests.length,1);continue;}
    if(mode==='ok'){
      const result=await proof;
      assert.equal(keys.length,2);
      assert.match(requests[1],/Стыдоба\. И грильяш\./);
      assert.equal(result.rows[0].text,'Стыдоба. И грильяж.');
      assert.match(result.note,/QA focus changed 1 row/);
    }else{
      const reason=mode==='budget'?/budget/:mode==='disabled'?/Proofreading disabled/:
        mode==='truncated'?/Incomplete panel response/:/Insufficient OpenRouter balance/;
      await assert.rejects(proof,(err:Error)=>{
        assert.match(err.message,reason);
        assert.match(err.message,/No draft inserted/);
        return true;
      });
    }
    assert.equal(requests.length,['ok','second402','truncated'].includes(mode)?2:1);
    assert.doesNotMatch(requests.join(''),/private|taskKey/);
    assert.match(keys[0],/^[a-f0-9]{64}$/);
    assert.equal(new Set(keys).size,1);
  }
});
