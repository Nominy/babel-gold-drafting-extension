import assert from 'node:assert/strict';
import test from 'node:test';
import type { ErrorTaskRequest } from '../src/core/error-task-protocol';

// This file runs in its own node:test process, as the separately compiled local flavor does.
test('contract C-D1-1: a closed local decision workspace never spends the saved key or returns a paid draft', async () => {
  Object.assign(globalThis, { __BABEL_LOCAL_D1__: true });
  try {
    const {createErrorTaskBroker} = await import('../src/background/error-task-broker');
    const {DEFAULT_SETTINGS} = await import('../src/core/settings');
    let requests = 0;
    const broker = createErrorTaskBroker({extensionId:'gold',loadSettings:async()=>({...DEFAULT_SETTINGS,openRouterApiKey:'sk-or-unused'}),
      fetch:async()=>{requests++; throw Error('Unexpected external request');},store:{get:async()=>undefined,set:async()=>{throw Error('Must not save an unapproved result');}},
      transcribeLocal:async()=>{throw Error('An aligned decision must not transcribe again');}});
    const wav=Buffer.alloc(46);wav.write('RIFF');wav.writeUInt32LE(38,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);
    wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(16000,24);wav.writeUInt32LE(32000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(2,40);
    const input:ErrorTaskRequest={operation:'draft',identity:{reviewActionId:'r',diffId:'d',annotationId:'a',trackId:'t'},audio:{wavBase64:wav.toString('base64'),startSeconds:0,endSeconds:1/16000},
      comparison:{language:'ru',humanText:'да',machineText:'нет',humanSpanStart:0,humanSpanEnd:2,machineSpanStart:0,machineSpanEnd:3,asrText:'да',styleGuide:{projectId:'p',id:'g',version:1,createdAt:'2026-10-23T00:00:00Z',content:'Use the audio.'}}};
    await assert.rejects(broker.handle(input,{id:'gold',url:'https://dashboard.babel.audio/task',origin:'https://dashboard.babel.audio',frameId:0,tab:{id:1}} as chrome.runtime.MessageSender),{code:'local-decision-failed'});
    assert.equal(requests,0);
  } finally { Reflect.deleteProperty(globalThis,'__BABEL_LOCAL_D1__'); }
});
