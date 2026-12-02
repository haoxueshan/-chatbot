import assert from "node:assert/strict";
import { test } from "node:test";
import { applyEvent, initialTranscript, mergeTranscriptSnapshot, orderedSegments } from "../src/lib/events.ts";
import { subtitleGeometry } from "../src/lib/subtitleLayout.ts";
import { translationLanguages, parseTranslationTerms, formatTranslationTerms } from "../src/lib/translationLanguages.ts";
import type { TargetLanguage } from "../src/lib/translationLanguages.ts";
import type { BridgeEvent } from "../src/lib/types.ts";

const event = (type: string, values: Partial<BridgeEvent> = {}): BridgeEvent => ({
  type, event_id: crypto.randomUUID(), event_seq: 0, session_id: "lesson", stream_id: "s", sentence_id: "1",
  source_revision: 1, translation_revision: 1, start_ms: 0, end_ms: 1000, mode: "real", ...values,
});

test("14 targets share the backend registry; source is immediate and translation cannot rewrite it", () => {
  assert.equal(Object.keys(translationLanguages).length, 14);
  for (const code of Object.keys(translationLanguages) as TargetLanguage[]) {
    let state = initialTranscript("lesson", [], [], code);
    state = applyEvent(state, event("transcript.partial", { text: "작업기억 working memory" }));
    assert.equal(orderedSegments(state)[0].text, "작업기억 working memory");
    assert.equal(orderedSegments(state)[0].translation, "");
    const sources = state.sources;
    state = applyEvent(state, event("translation.partial", { translation: "preview", target_language: code, text: "must not replace source" }));
    assert.equal(state.sources, sources);
    assert.equal(orderedSegments(state)[0].translation, "");
    state = applyEvent(state, event("transcript.final", { text: "작업기억 working memory", event_seq: 1 }));
    state = applyEvent(state, event("translation.final", { translation: "final", target_language: code, event_seq: 2 }));
    assert.equal(orderedSegments(state)[0].translation, "final");
    assert.equal(orderedSegments(state)[0].target_language, code);
  }
});

test("wrong-language previews, finals, failures and old untagged events cannot replace an English translation", () => {
  let state = initialTranscript("lesson", [], [], "en");
  state = applyEvent(state, event("transcript.final", { text: "한국어 원문" }));
  state = applyEvent(state, event("translation.final", { translation: "English final", target_language: "en" }));
  const sources=state.sources, translations=state.translations;
  for (const target_language of ["zh-CN", "ja", undefined] as const) {
    for (const type of ["translation.partial", "translation.final", "processing.failed"]) {
      state = applyEvent(state, event(type, { translation: "wrong language", target_language,
        source_revision: 99, translation_revision: 99, task_kind: "translate", message: "late failure" }));
      assert.equal(state.sources,sources);
      assert.equal(state.translations,translations);
    }
  }
  assert.equal(orderedSegments(state)[0].translation,"English final");
});

test("refresh uses persisted language; legacy untagged Chinese only restores in Chinese sessions", () => {
  const snapshot:any={stream_id:"s",sentence_id:"1",text:"한국어",translation:"日本語",source_revision:2,
    translation_revision:1,start_ms:0,end_ms:1000,mode:"real",status:"final",target_language:"ja"};
  let state=initialTranscript("lesson",[snapshot],[],"ja");
  assert.equal(orderedSegments(state)[0].translation,"日本語");
  state=initialTranscript("lesson",[snapshot],[],"en");
  assert.equal(orderedSegments(state)[0].text,"한국어");
  assert.equal(orderedSegments(state)[0].translation,"");
  const legacy={...snapshot,target_language:undefined,translation:"中文历史"};
  assert.equal(orderedSegments(initialTranscript("lesson",[legacy]))[0].translation,"中文历史");
  assert.equal(orderedSegments(initialTranscript("lesson",[legacy],[],"en"))[0].translation,"");
});

test("term editor preserves explicit target labels and rejects unknown codes", () => {
  const terms=["인지심리학",{source:"memory",target:"记忆"},{source:"기억",target:"memory",target_language:"en"}];
  assert.deepEqual(parseTranslationTerms(formatTranslationTerms(terms)),terms);
  assert.throws(()=>parseTranslationTerms("[xx] source = target"),/语言/);
  assert.throws(()=>parseTranslationTerms("[__proto__] source = target"),/语言/);
});

test("multi-target live events, snapshots and old source revisions stay independent", () => {
  let state = initialTranscript("lesson", [], [], ["ko", "en", "ja"]);
  state = applyEvent(state, event("translation.final", { target_language: "en", translation: "First English", event_seq: 4 }));
  assert.equal(orderedSegments(state).length, 0);
  state = applyEvent(state, event("transcript.final", { text: "원문", event_seq: 2 }));
  state = applyEvent(state, event("translation.final", { target_language: "ko", translation: "정식 한국어", translation_revision: 3, event_seq: 5 }));
  state = applyEvent(state, event("processing.failed", { target_language: "ja", task_kind: "translate", message: "timeout", event_seq: 6 }));
  state = applyEvent(state, event("processing.failed", { target_language: "en", task_kind: "translate", message: "late", event_seq: 7 }));
  state = applyEvent(state, event("translation.final", { translation: "unverified language", translation_revision: 5, event_seq: 8 }));
  const row = orderedSegments(state)[0];
  assert.equal(row.translation, "");
  assert.equal(row.translations?.en?.text, "First English");
  assert.equal(row.translations?.ko?.translation_revision, 3);
  assert.equal(row.translations?.ja?.status, "failed");
  state = initialTranscript("lesson", [row], [], ["ko", "en", "ja"]);
  assert.deepEqual(orderedSegments(state)[0].translations, row.translations);
  state = applyEvent(state, event("transcript.final", { text: "원문 수정", source_revision: 2, event_seq: 9 }));
  state = applyEvent(state, event("translation.final", { target_language: "en", translation: "Stale", event_seq: 10 }));
  assert.deepEqual(orderedSegments(state)[0].translations, {});
});

test("explicit zero-target snapshots do not infer a legacy translation", () => {
  const initial = initialTranscript("lesson", [], [], []);
  const source = applyEvent(initial, event("transcript.final", { text: "原文" }));
  const translated = applyEvent(source, event("translation.final", { target_language: "zh-CN", translation: "unexpected" }));
  assert.deepEqual(orderedSegments(translated)[0].translations, {});
  assert.equal(orderedSegments(translated)[0].text, "原文");
});

test("5000 sources share one ordered projection with all 14 translation lanes", () => {
  const targets = Object.keys(translationLanguages) as TargetLanguage[];
  const rows = Array.from({ length: 5000 }, (_, index) => ({
    stream_id: "s", sentence_id: String(index), source_revision: 1, translation_revision: 0,
    start_ms: index * 1000, end_ms: index * 1000 + 900, text: "Original " + index, translation: "",
    status: "final", mode: "real" as const,
    translations: Object.fromEntries(targets.map(code => [code, {
      target_language: code, source_revision: 1, translation_revision: 1, text: code + "-" + index, status: "final",
    }])),
  }));
  const initial = initialTranscript("lesson", rows.reverse() as any, [], targets);
  const oldRows = orderedSegments(initial);
  assert.equal(oldRows.length, 5000);
  assert.equal(oldRows[0].translations?.ar?.text, "ar-0");
  assert.equal(oldRows[4999].translations?.en?.text, "en-4999");
  const next = applyEvent(initial, event("translation.final", {
    sentence_id: "1000", target_language: "en", translation_revision: 2, translation: "English only", event_seq: 20,
  }));
  const current = orderedSegments(next);
  assert.equal(current[1000].translations?.en?.text, "English only");
  assert.equal(current[1000].translations?.ko?.text, "ko-1000");
  assert.equal(current[999], oldRows[999]);
  const refreshed = mergeTranscriptSnapshot(next, rows as any, 10);
  assert.equal(orderedSegments(refreshed)[1000].translations?.en?.text, "English only");
});

test("layout is constrained by workspace dimensions and the number of visible panes", () => {
  assert.deepEqual(subtitleGeometry("auto", 1, 270, 360), { layout: "horizontal", columns: 1 });
  assert.deepEqual(subtitleGeometry("auto", 3, 680, 440), { layout: "horizontal", columns: 3 });
  assert.deepEqual(subtitleGeometry("auto", 4, 680, 440), { layout: "grid", columns: 2 });
  assert.deepEqual(subtitleGeometry("horizontal", 3, 440, 440), { layout: "tabs", columns: 1 });
  assert.deepEqual(subtitleGeometry("auto", 15, 800, 440), { layout: "tabs", columns: 1 });
});
