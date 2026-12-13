import test from 'node:test';
import assert from 'node:assert/strict';
import { chargeProof } from '../src/background/proof-budget';
import { makePanelAudio, panelBatches, selectAudio, panelCases, decide, runPanel, prepareCall, RATE } from '../src/core/proof-panel';
import { normalizeSettings } from '../src/core/settings';
import { proofreadRows } from '../src/core/draft-proofreading';
import { fetchProofreading } from '../src/background/draft-proofreading';
import { prepareProofreadDraft } from '../src/content/draft-proofreading';
import { encodeEnhancementWav } from '@nominy/babel-inference-core/enhancement-dsp';

const hash='f'.repeat(64);
test('contract C-PROOF-3: paid calls share one durable task budget and uncertain charges stay reserved',async()=>{
  const values:Record<string,number>={};
  const ledger={get:async()=>({...values}),set:async (data:Record<string,number>)=>{Object.assign(values,data);}};
  let tail=Promise.resolve();
  const locks={request:(_key:string,fn:()=>Promise<void>)=>{
    const result=tail.then(fn);
    tail=result.catch(()=>{});
    return result;
  }} as unknown as LockManager;
  let sent=0;
  const call=(n:number,key=hash)=>chargeProof(key,n,async()=>{sent++;return {}},ledger,locks);
  await assert.rejects(call(1,'missing'),/identity/);
  await assert.rejects(call(500001),/budget/);
  await chargeProof(hash,300000,async()=>({usage:{cost:0.0200001}}),ledger,locks);
  await assert.rejects(chargeProof(hash,100000,async()=>{throw Error('timeout')},ledger,locks),/timeout/);
  assert.deepEqual(Object.values(values),[120001]);
  const attempts=await Promise.allSettled([call(190000),call(190000)]);
  assert.deepEqual(attempts.map(x=>x.status),['fulfilled','rejected']);
  assert.equal(sent,1);
  await call(189999);
  await assert.rejects(call(1),/budget/);
  await call(500000,'e'.repeat(64));
  assert.deepEqual(Object.values(values),[500000,500000]);
});

const row={id:'private',lane:'private-lane',startSeconds:0,endSeconds:1,text:'Ты доба.'};
const rows=[row,{...row,id:'another',lane:'second',text:'Ага.'}];
const channels=new Map(rows.map((r,i)=>[r.lane,new Float32Array(RATE).fill(i?0.25:0.5)]));
const audio=makePanelAudio(rows,[],[],channels);
const edit={row:'R1',text:'Стыдоба.',kind:'asr',certainty:96};
const vote={row:'R1',choice:1,certainty:92};

test('contract C-PROOF-4: panel replays isolated disputed rows and accepts only supported choices',async()=>{
  assert.equal(audio.samples[0],0.5);
  assert.equal(audio.samples[RATE],0);
  assert.equal(audio.samples[audio.rows[1].start],0.25);
  const split=panelBatches(audio,1.3);
  assert.equal(split.length,2);
  assert.equal(split[1].rows[0].start,0);
  assert.deepEqual(split[1],selectAudio(audio,new Set(['R2'])));
  const passes:string[]=[];
  const result=await runPanel(audio,async(batch,expert,cases,terms)=>{
    passes.push(expert);
    const spec=prepareCall(expert,batch,cases,terms);
    assert.doesNotMatch(JSON.stringify(spec.body('')),/private|second/);
    if(expert==='judge'){
      assert.deepEqual(batch.rows.map(r=>r.row),['R1']);
      assert.deepEqual(terms,['term']);
      return {votes:[vote]};
    }
    return {patches:expert==='speech'?[]:[edit,{...edit,row:'R99'}],glossary:['term','<tag>']};
  });
  assert.deepEqual(passes,['language','speech','judge']);
  assert.deepEqual(result.patches,[{row:edit.row,text:edit.text}]);
  for(const votes of [[vote,vote],[{...vote,choice:2}],[{...vote,certainty:60}],[{...vote,choice:0}],[]]){
    assert.deepEqual(decide(result.cases,{votes}),[]);
  }
  assert.deepEqual(panelCases(audio.rows,[{patches:[edit,edit]}]).cases,[]);
  assert.deepEqual(panelCases(audio.rows,[{patches:[{...edit,text:'[смех] Ой.'}]}]).cases,[]);
  assert.deepEqual(decide(panelCases(audio.rows,[{patches:[edit]},{patches:[edit]}]).cases,{}),[edit]);
  assert.equal(proofreadRows([row],[{row:'R1',text:'<иностранная-речь> wit </иностранная-речь>'}]).rejected,0);
});

test('contract C-PROOF-12: isolated QA carries first-pass edits across a 15-minute recording',async()=>{
  const settings=normalizeSettings({draftProofreading:'qa',openRouterApiKey:'test',audioInputEnabled:true});
  const rows=[0,450].map(startSeconds=>({...row,id:String(startSeconds),startSeconds,endSeconds:startSeconds+450}));
  const blob=new Blob([encodeEnhancementWav(new Float32Array(900*RATE),RATE,900*RATE)]);
  const keys=new Set<string>();
  const charge:typeof chargeProof=async (key,_amount,send)=>{keys.add(key);return send();};
  const seen:string[]=[];
  const send:typeof fetch=async (_url,init)=>{
    const body=String(init?.body);
    assert.ok(Buffer.byteLength(body)<19999000);
    const content=JSON.parse(body).messages[1].content;
    // The specialist prefixes its JSON lines with a glossary; QA sends rows only.
    const lines=content[0].text.split('\n');
    if(seen.length%2===0) assert.deepEqual(JSON.parse(lines.shift()),[]);
    assert.equal(lines.length,1);
    const [id,,start,end,text]=JSON.parse(lines[0]);
    assert.equal(start,0);
    assert.equal(end,450);
    assert.equal(Buffer.from(content[1].input_audio.data,'base64').length,44+450*RATE*2);
    seen.push(id+':'+text);
    const patches=seen.length%2?[{...edit,row:id}]:[];
    return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({patches})}}]});
  };
  const result=await prepareProofreadDraft(rows,[],[blob],settings,new AbortController().signal,async()=>{},undefined,
    (input,s)=>fetchProofreading(input,s,async()=>settings,send,charge),
    {jobId:'task',timing:[],lanes:[row.lane]});
  assert.deepEqual(seen,['R1:Ты доба.','R1:Стыдоба.','R2:Ты доба.','R2:Стыдоба.']);
  assert.equal(keys.size,1);
  assert.deepEqual(result.rows,rows.map(r=>({...r,text:edit.text})));
});

test('panel consent is checked before each upload and the task key stays local',async()=>{
  const settings=normalizeSettings({draftProofreading:'panel',openRouterApiKey:'test',audioInputEnabled:true});
  const blob=new Blob([encodeEnhancementWav(channels.get(row.lane)!,RATE,RATE)]);
  let calls=0;
  const charge:typeof chargeProof=async (key,_amount,send)=>{
    assert.match(key,/^[a-f0-9]{64}$/);
    return send();
  };
  const send:typeof fetch=async (_url,init)=>{
    assert.doesNotMatch(String(init?.body),/private|taskKey/);
    calls++;
    return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({patches:[edit]})}}]});
  };
  const signal=new AbortController().signal;
  await assert.rejects(prepareProofreadDraft([row],[],[blob],settings,signal,async()=>{},undefined,
    (input,s)=>fetchProofreading(input,s,async()=>calls?{...settings,audioInputEnabled:false}:settings,send,charge),
    {jobId:'private-id',timing:[],lanes:[row.lane]}),/Proofreading disabled.*No draft inserted/);
  assert.equal(calls,1);
});

test('speech-only changes require same-position evidence and repeated beats require a separate transcript',async()=>{
  const {supported,repeatedWords,screenPanel}=await import('../src/core/proof-evidence');
  const r={...audio.rows[0],text:'Вот я говорю да.',ctc:'Вот я и говорю да.',babel:'И вот я говорю да.'};
  assert.ok(supported(r,'Вот я и говорю да.'));
  assert.ok(!supported(r,'Вот я говорю и да.'));
  assert.ok(!supported(r,'Вот я и говорю нет.'));
  assert.deepEqual(screenPanel([r],[],[{...edit,text:'Вот я говорю и да.'}]),[]);
  assert.deepEqual(screenPanel([r],[],[{...edit,text:'Вот я и говорю да.'}]),[{row:r.row,text:'Вот я и говорю да.'}]);
  const run='Да-да-да-да.';
  assert.equal(repeatedWords(run,'Да, да, да.'),run);
  assert.equal(repeatedWords(run,'Да, да, да, да.'),'Да- да- да- да.');
  const protectedRun='[да-да-да-да] {СКАЗ: да-да-да-да}';
  assert.equal(repeatedWords(protectedRun,'Да, да, да, да.'),protectedRun);
});

test('review spots use original timeline seconds and never include transcript excerpts',async()=>{
  const {reviewSpots}=await import('../src/content/draft-proofreading');
  const r={...row,text:'<иностранная-речь="EN"> датс </иностранная-речь>',startSeconds:72.4,endSeconds:75};
  assert.equal(reviewSpots([r],audio.rows),' Check 1:12 English spelling.');
  assert.equal(reviewSpots([{...r,text:'<иностранная-речь="EN"> wild </иностранная-речь>'}],audio.rows),'');
  const long='а вот это совсем другая длинная реплика';
  assert.equal(reviewSpots([row],[{...audio.rows[0],ctc:long,babel:long}]),' Check 0:00 possible omission.');
});

test('contract C-PROOF-7: rank language disagreements without exposing or rewriting the draft',async()=>{
  const {reviewSpots}=await import('../src/content/draft-proofreading');
  const draft=['Фильм Example.', 'Вайлд.', 'Слово.', '<иностранная-речь="EN"> датс </иностранная-речь>']
    .map((text,j)=>({...row,text,startSeconds:j*10,endSeconds:j*10+1}));
  const context=draft.map(({text},j)=>({...audio.rows[0],text,
    ctc:j===1?'wild':text,babel:j===1?'wild':j===2?'term':text}));
  const snapshot=structuredClone(draft);
  assert.equal(reviewSpots(draft,context),' Check 0:30 English spelling, 0:10 foreign spelling, 0:20 foreign spelling (+1).');
  assert.deepEqual(draft,snapshot);
  assert.equal(reviewSpots([{...row,text:'[noise] {background}'}],[audio.rows[0]]),'');
});

test('contract C-PROOF-8: prioritize ambiguous language tags and multiword phrases without global replacement',async()=>{
  const {reviewSpots}=await import('../src/content/draft-proofreading');
  const make=(text:string,j:number)=>({...row,text,lane:'lane'+j,startSeconds:10*j,endSeconds:10*j+1});
  const check=(texts:string[])=>{
    const draft=texts.map(make),before=structuredClone(draft);
    const result=reviewSpots(draft,texts.map(text=>({...audio.rows[0],text,ctc:text,babel:text})));
    assert.deepEqual(draft,before);
    return result;
  };
  assert.equal(check(['Название Product.', '<иностранная-речь="EN"> Too close </иностранная-речь>',
    '<иностранная-речь="FR"> Bonjour </иностранная-речь>', '<иностранная-речь> Слово </иностранная-речь>']),
    ' Check 0:20 language tag, 0:30 language tag, 0:10 foreign phrase (+1).');
  assert.equal(check(['Название Wild.', '<иностранная-речь="EN"> wild </иностранная-речь>']),
    ' Check 0:00 language tag, 0:10 language tag.');
  assert.equal(check(['[Wild] {Wild}', '<иностранная-речь="EN"> wild </иностранная-речь>']),'');
});

test('contract C-PROOF-5: isolated Hydrogen uses only the language pass and rejects uncertain corrections',async()=>{
  for (const certainty of [50,97]){
    const calls:string[]=[];
    const result=await runPanel(audio,async(_batch,expert)=>{
      calls.push(expert);
      return {patches:[{...edit,certainty}]};
    },true);
    assert.deepEqual(calls,['language']);
    assert.equal(result.patches.length,certainty===97?1:0);
  }
  const cutoff='Ой, <искаженная-речь> ска--';
  assert.equal(proofreadRows([{...row,text:cutoff}]).rows[0].text,cutoff+' </искаженная-речь>');
  const unclear='Ой, <искаженная-речь> скажи это--';
  assert.equal(proofreadRows([{...row,text:unclear}]).rows[0].text,unclear);
});

test('contract C-PROOF-6: English spelling carries only to nearby exact echoes of an explained tagged term',async()=>{
  const {restoreEchoes}=await import('../src/core/proof-evidence');
  const tag=(s:string)=>'<иностранная-речь="EN"> '+s+' </иностранная-речь>';
  const before=tag('вайлд')+' — это слово. Вайлд и вайлд, но вайлдовый. [смех] вайлд';
  const after=before.replace('вайлд','wild');
  assert.equal(restoreEchoes(before,after),tag('wild')+' — это слово. '+tag('Wild')+' и '+tag('wild')+', но вайлдовый. [смех] вайлд');
  for(const tail of ['. Вайлд и вайлд.', ' — это слово. Вайлдовый ВАЙЛД вайлд-а.',
    ' — это слово. {СКАЗ: вайлд}', ' — это слово. <смех-в-речи> вайлд </смех-в-речи>',
    ' — это слово. '+'это '.repeat(30)+'вайлд', ' — это слово. '+tag('вайлд')]){
    assert.equal(restoreEchoes(tag('вайлд')+tail,tag('wild')+tail),tag('wild')+tail);
  }
  assert.equal(restoreEchoes(before,after+'!'),after+'!');
  assert.equal(restoreEchoes('Это слово вайлд.',after),after);
});

test('low confidence Russian lexical changes require both specialists, independent of unrelated English',async()=>{
  const {panelEdits,isolatedEdits}=await import('../src/core/proof-panel');
  const uncertain={...edit,certainty:90};
  const proposed={patches:[uncertain]};
  assert.deepEqual(isolatedEdits(audio.rows,proposed),[]);
  assert.deepEqual(panelEdits(audio.rows,proposed,{},[uncertain]),[]);
  assert.deepEqual(panelEdits(audio.rows,proposed,proposed,[uncertain]),[{row:'R1',text:edit.text}]);
  assert.deepEqual(panelEdits(audio.rows,proposed,proposed,[]),[]);
  const quoted={...audio.rows[0],text:'Ты доба. <иностранная-речь="EN"> Wild </иностранная-речь>'};
  const other={...uncertain,text:quoted.text.replace('Ты доба','Стыдоба')};
  assert.deepEqual(isolatedEdits([quoted],{patches:[other]}),[]);
  const english={...uncertain,text:'<иностранная-речь="EN"> Wild </иностранная-речь>'};
  assert.equal(isolatedEdits([{...quoted,text:'Вайлд'}],{patches:[english]}).length,1);
});
