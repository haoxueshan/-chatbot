import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { applyEvent, initialTranscript, orderedSegments } from "../src/lib/events.ts";
import type { BridgeEvent } from "../src/lib/types.ts";

test("retired suggestion replay is ignored while cursor and formal versions remain valid", () => {
  const base = {session_id:"lesson",stream_id:"s",sentence_id:"1",source_revision:1,mode:"real" as const};
  let state=applyEvent(initialTranscript("lesson"),{...base,type:"transcript.final",event_seq:1,event_id:"a",text:"ASR 原文"});
  const before=orderedSegments(state);
  const legacy={...base,type:"segment.suggestion",event_id:"old",event_seq:2,suggestion:{suggested_text:"不应显示"}};
  state=applyEvent(state,legacy as BridgeEvent);
  assert.deepEqual(orderedSegments(state),before);
  assert.equal(state.lastSeq,2);
  state=applyEvent(state,{...base,type:"translation.final",event_id:"b",event_seq:3,translation_revision:1,translation:"正式翻译"});
  assert.equal(orderedSegments(state)[0].text,"ASR 原文");
  assert.equal(orderedSegments(state)[0].translation,"正式翻译");
  assert.equal(state.lastSeq,3);
});

test("segment projection reuses unaffected rows and invalidates the row receiving a final translation", () => {
  const base = { session_id: "lesson", stream_id: "s", source_revision: 1, mode: "real" as const };
  let state = applyEvent(initialTranscript("lesson"), {
    ...base, type: "transcript.final", sentence_id: "history", event_seq: 1, event_id: "a", text: "첫 문장",
  });
  const history = orderedSegments(state)[0];
  state = applyEvent(state, {
    ...base, type: "transcript.partial", sentence_id: "live", event_seq: 2, event_id: "b", text: "다음",
  });
  const rows = orderedSegments(state);
  assert.strictEqual(rows.find(row => row.sentence_id === "history"), history);
  const live = rows.find(row => row.sentence_id === "live");
  assert.ok(live);
  state = applyEvent(state, {
    ...base, type: "translation.final", sentence_id: "history", event_seq: 3, event_id: "c",
    translation_revision: 1, translation: "第一句",
  });
  const translated = orderedSegments(state);
  const updated = translated.find(row => row.sentence_id === "history");
  assert.ok(updated);
  assert.notStrictEqual(updated, history);
  assert.equal(updated.translation, "第一句");
  assert.equal(updated.translation_final, true);
  assert.strictEqual(translated.find(row => row.sentence_id === "live"), live);
});

test("removed UI entrypoints stay absent and audio reprocessing and source text remain", () => {
  const read=(p:string)=>readFileSync(new URL(p,import.meta.url),"utf8");
  const settings=read("../src/components/Settings.tsx");
  const session=read("../src/components/SessionView.tsx");
  const segment=read("../src/components/TranscriptSegment.tsx");
  assert.doesNotMatch(settings,/上下文辅助校正|asr_assist_enabled|correction:/);
  const workspace=read("../src/components/SubtitleWorkspace.tsx");
  for (const component of [session, workspace, segment]) {
    assert.doesNotMatch(component,/CorrectionCard|推测校正|\/corrections\//);
  }
  assert.match(settings,/asr_context/);
  assert.match(session,/\/reprocess/);
  assert.match(session,/<SubtitleWorkspace\b/);
  assert.match(workspace,/<TranscriptSegment\b/);
  assert.match(segment,/className="source-text"/);
  assert.doesNotMatch(segment,/stable_preview|unstable_tail/);
  assert.match(session,/user_correction/); // historical version provenance remains traceable
});
