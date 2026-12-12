import assert from 'node:assert/strict';
import test from 'node:test';
import { draftContext, localProofread, proofreadRows } from '../src/core/draft-proofreading';
import { prepareProofreadDraft } from '../src/content/draft-proofreading';
import { fetchProofreading } from '../src/background/draft-proofreading';
import { DEFAULT_SETTINGS, normalizeSettings } from '../src/core/settings';

const row = {id:'private',lane:'lane-secret',startSeconds:5,endSeconds:7,text:'Ты доба. Да, с-- ты доба. Ну вот как-то так.'};
const first = {...row,id:'first',startSeconds:1,endSeconds:3,text:'Он сказал: "датс крейзи".'};
const english = 'Он сказал: "<иностранная-речь="EN"> that\'s crazy </иностранная-речь>".';
const patches = [{row:'R1',text:english},{row:'R2',text:'Стыдоба. Да, стыдоба. Ну вот как-то так.'}];
const settings = normalizeSettings({...DEFAULT_SETTINGS,openRouterApiKey:'test-key',draftProofreading:'hydrogen'});
const controller = new AbortController();
const input = {draft:'draft',original:'original',speakers:2,wav:'UklGRg=='};

test('contract C-PROOF-1: checking a draft preserves row identity, order and timings and accepts only unique safe edits',()=>{
  const result = proofreadRows([row,first],patches);
  assert.deepEqual(result.rows,[{...row,text:patches[1].text},{...first,text:english.replace("that's","That's")}]);
  assert.equal(result.changed,2);
  assert.equal(proofreadRows([row],[...patches,patches[0]]).rows[0],row);
  for (const text of ['', ' ', '<иностранная-речь="EN"> wild','<script> danger </script>',
    'один два три четыре пять шесть семь восемь девять десять', 'Поменять [смех] всё.','Да\nнет']) {
    assert.equal(proofreadRows([row],[{row:'R1',text}]).rejected,1);
  }
  for(const [a,b] of [['1 {СКАЗ: один}', '1 {СКАЗ: два}'], ['[смех] ой','ой'],
    ['<смех-в-речи> ну </смех-в-речи>', 'ну'],['[смех]','[смех] он']]){
    assert.equal(proofreadRows([{...row,text:a}],[{row:'R1',text:b}]).rejected,1);
  }
});

test('direct speech, spelling, and markup repairs are narrow and idempotent',()=>{
  for(const [a,b] of [
    ['Я говорю: «ну да». И он: "ладно".','Я говорю: «Ну да». И он: "Ладно".'],
    ['Она: <смех-в-речи> "вот!" </смех-в-речи>', 'Она: <смех-в-речи> "Вот!" </смех-в-речи>'],
    ['Кринжевый, кринжевое, кринжевая.', 'Кринжовый, кринжовое, кринжовая.'],
    ['<смех-в-речи> Да. </смех-в-речи','<смех-в-речи> Да. </смех-в-речи>'],
    ['<иностранная-речь="EN"> <иностранная-речь="EN"> wild </иностранная-речь>', '<иностранная-речь="EN"> wild </иностранная-речь>']
  ]) {
    assert.equal(localProofread(a),b);
    assert.equal(localProofread(b),b);
  }
  const untouched='Слово "год". Тогда бы да-да-да-да. {СКАЗ: кринжевый} [смех] И вайб. BMW. «да».';
  assert.equal(localProofread(untouched),untouched);
});

test('context uses pseudonyms, keeps chronological row numbers and excludes other tracks',()=>{
  const r={rowId:'native-secret',index:0,speakerKey:row.lane,text:'пример',startSeconds:2,endSeconds:4};
  const context=draftContext([row,first],[r,{...r,speakerKey:'untimed',text:'private'}]);
  assert.match(context.draft,/^R1 \| S1 \| 1\.0/);
  assert.equal(context.original,'S1 | 2.0–4.0 | пример');
  assert.doesNotMatch(JSON.stringify(context),/private|secret/);
});

test('contract C-PROOF-2: no paid check without separate consent, original audio and a current uncancelled task',async()=>{
  let sent=0;
  const mix=async()=>input.wav, request=async()=>{sent++;return patches};
  const check=async()=>{};
  for(const s of [normalizeSettings({openRouterApiKey:'stored'}),normalizeSettings({...settings,draftProofreading:'local'}),
    normalizeSettings({...settings,llmRefinementEnabled:true})]){
    await prepareProofreadDraft([row],[],[],s,controller.signal,check,mix,request);
  }
  for(const s of [{...settings,audioInputEnabled:false},{...settings,openRouterApiKey:''}]){
    await assert.rejects(prepareProofreadDraft([row],[],[],s,controller.signal,check,mix,request),/requires/);
  }
  await assert.rejects(prepareProofreadDraft([row],[],[],settings,controller.signal,check,async()=>{throw Error('missing')},request),/missing/);
  await assert.rejects(prepareProofreadDraft([row],[],[],settings,controller.signal,async()=>{throw Error('stale')},mix,request),/stale/);
  await assert.rejects(prepareProofreadDraft([row],[],[],settings,AbortSignal.abort(),check,mix,request),{name:'AbortError'});
  assert.equal(sent,0);
  const result=await prepareProofreadDraft([row,first],[],[],settings,controller.signal,check,mix,request);
  assert.equal(result.rows[0].text,patches[1].text);
  assert.equal(sent,1);
  await assert.rejects(prepareProofreadDraft([row],[],[],settings,controller.signal,check,mix,async()=>{throw Error('Offline.')}),
    /Offline.*No draft inserted/);
  const abort=new AbortController();
  await assert.rejects(prepareProofreadDraft([row],[],[],settings,abort.signal,check,mix,async()=>{abort.abort();return []}),{name:'AbortError'});
});

test('contract C-PROOF-11: paid proofreading rejects insufficient balance even with partial data',async()=>{
  const charge:typeof import('../src/background/proof-budget').chargeProof=async (_id,_amount,run)=>run();
  const error={code:402,message:'sensitive provider text'};
  const success={finish_reason:'stop',message:{content:JSON.stringify({patches})}};
  for(const response of [
    new Response('sensitive provider text',{status:402}),
    Response.json({error,choices:[success]}),
    Response.json({choices:[{...success,error:{...error,code:'402'}}]})
  ]){
    await assert.rejects(fetchProofreading(input,controller.signal,async()=>settings,async()=>response,charge),
      {message:'Insufficient OpenRouter balance (HTTP 402). Add credits and try again.'});
  }
});

test('broker rechecks opt-in, uses the fixed endpoint and refuses truncated responses',async()=>{
  let calls=0;
  const charge:typeof import('../src/background/proof-budget').chargeProof=async (_id,_amount,run)=>run();
  const send:typeof fetch=async(url,init)=>{
    calls++;
    assert.equal(url,'https://openrouter.ai/api/v1/chat/completions');
    const req=JSON.parse(String(init?.body));
    assert.equal(req.model,'google/gemini-4-hydrogen');
    assert.equal(req.reasoning.effort,'medium');
    assert.equal(req.messages[1].content[1].input_audio.data,input.wav);
    assert.ok(!JSON.stringify(req).includes(settings.openRouterApiKey));
    return Response.json({choices:[{finish_reason:calls===1?'stop':'length',message:{content:JSON.stringify({patches})}}]});
  };
  await assert.rejects(fetchProofreading(input,controller.signal,async()=>DEFAULT_SETTINGS,send));
  assert.equal(calls,0);
  assert.deepEqual(await fetchProofreading(input,controller.signal,async()=>settings,send,charge),patches);
  await assert.rejects(fetchProofreading(input,controller.signal,async()=>settings,send,charge),/Incomplete/);
});
