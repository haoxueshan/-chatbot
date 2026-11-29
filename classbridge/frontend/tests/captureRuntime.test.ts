import assert from "node:assert/strict";
import { test } from "node:test";
import { applyEvent, initialTranscript, orderedSegments, readablePreview } from "../src/lib/events.ts";
import { captureLifecycle } from "../src/lib/captureLifecycle.ts";
import { diagnosticReport, healthIsStale, recognitionStatusCode, type CaptureHealth } from "../src/lib/captureHealth.ts";
import type { BridgeEvent } from "../src/lib/types.ts";
import { translate } from "../src/i18n/index.ts";

const event=(type:string, fields:Partial<BridgeEvent>={}):BridgeEvent=>({type,session_id:"lesson",stream_id:"stream",
  sentence_id:"1",source_revision:10,translation_revision:10,event_seq:0,event_id:crypto.randomUUID(),...fields});
const health:CaptureHealth={received_audio_ms:100,sent_audio_ms:100,queued_audio_ms:0,last_audio_age_ms:0,
  last_transcript_age_ms:0,input_dbfs:-20,transcript_events:1};

test("new readable preview stays visible while revisions and stable prefix keep growing",()=>{
  const input="We study RAG today.";
  let s=applyEvent(initialTranscript("lesson"),event("transcript.partial",{text:input}));
  s=applyEvent(s,event("translation.partial",{preview_source_text:input,preview_request_id:1,preview_complete:true,translation:"旧的完整译文比新的预览更长。"}));
  s=applyEvent(s,event("transcript.partial",{source_revision:11,text:input+" Next",stable_preview:input,unstable_tail:" Next"}));
  const next={preview_source_text:input,preview_request_id:2,source_revision:10,preview_complete:false};
  s=applyEvent(s,event("translation.partial",{...next,translation:"新"}));
  assert.equal(orderedSegments(s)[0].preview_request_id,1);
  s=applyEvent(s,event("translation.partial",{...next,translation:"学习 RAG"}));
  assert.equal(orderedSegments(s)[0].preview_request_id,2);
  for(let revision=12;revision<30;revision++) {
    const text=input+" Next topic "+"grows ".repeat(revision);
    s=applyEvent(s,event("transcript.partial",{source_revision:revision,text,stable_preview:input+" Next topic",unstable_tail:text.slice((input+" Next topic").length)}));
    assert.equal(orderedSegments(s)[0].translation,revision===12 ? "学习 RAG" : "学习 RAG 并讨论");
    s=applyEvent(s,event("translation.partial",{...next,translation:"学习 RAG 并讨论"}));
    assert.equal(orderedSegments(s)[0].translation,"学习 RAG 并讨论");
  }
  s=applyEvent(s,event("translation.partial",{...next,preview_request_id:1,translation:"迟到"}));
  assert.equal(orderedSegments(s)[0].translation,"学习 RAG 并讨论");
  s=applyEvent(s,event("processing.failed",{...next,task_kind:"translate",message:"mock"}));
  assert.equal(orderedSegments(s)[0].preview_request_id,1);
  assert.equal(orderedSegments(s)[0].translation_status,"failed");
});

for(const [input,changed] of [
  ["We can","We cannot"],["Is this correct?","Is this correct."],
  ["공부합니다","공부합니다만"],["We study 10 models","We study 100 models"],
  ["Use neural networks","Use neural network architectures"],
  ["오늘 공부합니다.","오늘 공부하지 않습니다."],
]) test(`source revision invalidates preview and late/reverted requests: ${input}`,()=>{
  let s=applyEvent(initialTranscript("lesson"),event("transcript.partial",{text:input}));
  const preview={preview_source_text:input,preview_request_id:1,preview_complete:false,translation:"旧预览"};
  s=applyEvent(s,event("translation.partial",preview));
  assert.equal(orderedSegments(s)[0].translation,"旧预览");
  s=applyEvent(s,event("transcript.partial",{text:changed,source_revision:11}));
  assert.equal(orderedSegments(s)[0].translation,"");
  s=applyEvent(s,event("transcript.partial",{text:input,source_revision:12}));
  s=applyEvent(s,event("translation.partial",{...preview,source_revision:12,translation:"迟到"}));
  assert.equal(orderedSegments(s)[0].translation,"");
  s=applyEvent(s,event("translation.partial",{...preview,source_revision:12,preview_request_id:2,translation:"新请求"}));
  assert.equal(orderedSegments(s)[0].translation,"新请求");
});

test("unverified string prefixes are not sufficient to adopt an older preview",()=>{
  let s=applyEvent(initialTranscript("lesson"),event("transcript.partial",{text:"We study RAG today",source_revision:12}));
  s=applyEvent(s,event("translation.partial",{preview_source_text:"We study RAG",source_revision:10,
    preview_request_id:1,translation:"不得显示"}));
  assert.equal(orderedSegments(s)[0].translation,"");
  s=applyEvent(s,event("translation.partial",{preview_source_text:"We study RAG",source_revision:12,
    preview_request_id:1,translation:"同版本也不代表前缀已经验证"}));
  assert.equal(orderedSegments(s)[0].translation,"");
});

test("a delayed first token may use a prefix contained in the current verified stable span",()=>{
  const text="We study RAG today and compare models";
  let s=applyEvent(initialTranscript("lesson"),event("transcript.partial",{text,source_revision:12,
    stable_preview:"We study RAG today and ",unstable_tail:"compare models"}));
  s=applyEvent(s,event("translation.partial",{preview_source_text:"We study RAG today",source_revision:10,
    preview_request_id:2,translation:"今天学习 RAG",preview_complete:false}));
  assert.equal(orderedSegments(s)[0].translation,"今天学习 RAG");
  assert.equal(orderedSegments(s)[0].translation_final,false);
});

test("readability is lightweight and has no render clock",()=>{
  for(const language of ["zh-CN","en","ko"] as const){
    for(const text of [" ","!?","…"])assert.equal(readablePreview(text,language),false);
  }
  assert.equal(readablePreview("中","zh-CN"),false);
  assert.equal(readablePreview("中文","zh-CN"),true);
  assert.equal(readablePreview("학습","ko"),true);
  assert.equal(readablePreview("I","en"),false);
  assert.equal(readablePreview("RAG","en"),true);
});

test("lifecycle separates pressure, preparation, flushing and actual finalization",()=>{
  const flags={active:false,preparing:false,flushing:false,settling:false,elapsed:0};
  assert.equal(captureLifecycle(flags),"IDLE");
  assert.equal(captureLifecycle({...flags,active:true,preparing:true}),"PREPARING");
  assert.equal(captureLifecycle({...flags,active:true},{...health,pressure_state:"CRITICAL"}),"RECORDING");
  assert.equal(captureLifecycle({...flags,active:true,flushing:true,settling:true}),"FLUSHING");
  assert.equal(captureLifecycle({...flags,settling:true},{...health,finalization_phase:"AUDIO_DRAIN"}),"AUDIO_DRAINING");
  assert.equal(captureLifecycle({...flags,settling:true},{...health,finalization_phase:"PROVIDER_FINISH"}),"ASR_FINISHING");
  assert.equal(captureLifecycle({...flags,settling:true},{...health,finalization_phase:"ARCHIVE_COMMIT"}),"FINALIZING");
  assert.equal(captureLifecycle({...flags,elapsed:100}),"STOPPED");
  assert.equal(captureLifecycle(flags,{...health,first_failure_code:"audio_backlog"}),"FAILED");
});

test("diagnostic clipboard schema excludes arbitrary nested payloads and unknown remains null",()=>{
  const malicious={...health,asr_model:"qwen-audio-3.1-asr-flash-streaming",outstanding_audio_ms:2400,
    Authorization:"secret",text:"private source",translation:"private translation",pcm:"recording",url:"private endpoint",
    first_failure_details:{code:"audio_backlog",response:"raw provider response",Authorization:"secret"}};
  const report=diagnosticReport(malicious,null),text=JSON.stringify(report);
  for(const forbidden of ["secret","private","raw provider","recording","Authorization"])
    assert.ok(!text.includes(forbidden));
  assert.equal(report.metrics.outstanding_audio_ms,2400);
  assert.equal(report.metrics.send_bytes_per_second_5s,null);
  assert.equal(report.observed_at,null);
  assert.equal(healthIsStale(1000,7000),false);
  assert.equal(healthIsStale(1000,7001),true);
  assert.equal(healthIsStale(null,0),true);
  assert.equal(recognitionStatusCode({...health,asr_state:"FAILED"}),"recognition_failed");
});

test("runtime diagnostics and finalization labels exist in all UI languages",()=>{
  for(const language of ["zh-CN","en","ko"] as const)
    for(const key of ["diagnostics.stale","diagnostics.phase.ARCHIVE_COMMIT","diagnostics.error.source_storage_failed","diagnostics.manualCopy"] as const)
      assert.notEqual(translate(language,key),key);
});
