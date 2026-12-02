import assert from "node:assert/strict";
import { test } from "node:test";
import { applyEvent, initialTranscript, orderedSegments } from "../src/lib/events.ts";
import { captureLifecycle } from "../src/lib/captureLifecycle.ts";
import { diagnosticReport, healthIsStale, recognitionStatusCode, type CaptureHealth } from "../src/lib/captureHealth.ts";
import type { BridgeEvent } from "../src/lib/types.ts";
import { translate } from "../src/i18n/index.ts";

const event=(type:string, fields:Partial<BridgeEvent>={}):BridgeEvent=>({type,session_id:"lesson",stream_id:"stream",
  sentence_id:"1",source_revision:10,translation_revision:10,event_seq:0,event_id:crypto.randomUUID(),...fields});
const health:CaptureHealth={received_audio_ms:100,sent_audio_ms:100,queued_audio_ms:0,last_audio_age_ms:0,
  last_transcript_age_ms:0,input_dbfs:-20,transcript_events:1};

test("historical preview events cannot attach to a growing source or a formal revision",()=>{
  let state=initialTranscript("lesson");
  for(let revision=1;revision<=30;revision++){
    state=applyEvent(state,event("transcript.partial",{source_revision:revision,text:"RAG "+revision}));
    state=applyEvent(state,event("translation.partial",{source_revision:revision,translation:"old preview"}));
    assert.equal(orderedSegments(state)[0].translation,"");
  }
  state=applyEvent(state,event("transcript.final",{source_revision:31,text:"RAG final"}));
  state=applyEvent(state,event("translation.partial",{source_revision:31,translation:"old partial"}));
  assert.equal(orderedSegments(state)[0].translation_status,"pending");
  state=applyEvent(state,event("translation.final",{source_revision:31,translation:"正式译文"}));
  assert.equal(orderedSegments(state)[0].translation,"正式译文");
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

test("copied diagnostics distinguish provider completion from missing final text", () => {
  const report = diagnosticReport({ ...health, asr_finish_sent: true, asr_task_finished: true,
    asr_results_drained: true, asr_finalization_code: "asr_final_missing", asr_unconfirmed_sentences: 1,
    asr_final_validated: 0, asr_final_consumed: 0, empty_final_events: 2, asr_empty_final_unconfirmed_sentences: 1,
    effective_language_hints: ["zh"], effective_language_hints_source: "model" }, null);
  assert.equal(report.asr_task_finished, true);
  assert.equal(report.asr_finalization_code, "asr_final_missing");
  assert.equal(report.first_failure_code, null);
  assert.equal(report.metrics.asr_unconfirmed_sentences, 1);
  assert.equal(report.metrics.empty_final_events, 2);
  assert.equal(report.metrics.asr_empty_final_unconfirmed_sentences, 1);
  assert.equal(report.metrics.asr_final_consumed, 0);
  assert.deepEqual(report.effective_language_hints, ["zh"]);
  assert.equal(report.effective_language_hints_source, "model");
});

test("runtime diagnostics and finalization labels exist in all UI languages",()=>{
  for(const language of ["zh-CN","en","ko"] as const)
    for(const key of ["diagnostics.stale","diagnostics.phase.ARCHIVE_COMMIT","diagnostics.error.source_storage_failed","diagnostics.manualCopy"] as const)
      assert.notEqual(translate(language,key),key);
});
