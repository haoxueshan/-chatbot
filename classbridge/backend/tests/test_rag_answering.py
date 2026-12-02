import json
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from sqlalchemy import select

from app.models import Chat, Citation, RecognitionStream, SegmentRevision, Session, Stage
from app.providers.aliyun import AliyunProvider
from app.providers.errors import ProviderError
from app.services.knowledge import answer_question, demo_vector
from app.services.rag_answering import INSUFFICIENT, question_intent
from test_knowledge import client, db


def transcript(db, count=108, *, session_id="lesson", owner="alice", mode="real", spacing=3000, texts=None):
    db.add(Session(id=session_id, user_id=owner, title="Evidence lab", mode=mode))
    db.flush()
    stream_id = f"stream-{session_id}"
    db.add(RecognitionStream(id=stream_id, session_id=session_id, mode=mode))
    db.flush()
    rows = [
        SegmentRevision(id=f"{session_id}-{n}", session_id=session_id, stream_id=stream_id, sentence_id=f"sentence-{n}",
                        source_revision=1, start_ms=(n - 1) * spacing, end_ms=n * spacing, status="final", mode=mode,
                        text=texts[n-1] if texts else f"Original gradient evidence {n:03d}: formal source and measured result.")
        for n in range(1, count + 1)
    ]
    db.add_all(rows)
    db.commit()
    return rows


def refs(rows):
    return [{"session_id": row.session_id, "sentence_id": row.sentence_id, "source_revision": row.source_revision}
            for row in rows]


def saved_stage(db, rows, title, *, mode="real"):
    sources = refs(rows)
    db.add(Stage(session_id="lesson", user_id="alice", mode=mode, topic=title, summary=title,
                 sources=sources, knowledge_points=[{"text": title + " notes", "sources": [sources[0]]}]))
    db.commit()


@pytest.fixture
def model(monkeypatch):
    calls = SimpleNamespace(generate=[], rerank=[], embeddings=[], rewrite="explain Transformer encoder attention",
                            before_generate=lambda payload: None)

    async def generate(self, prompt, *, system, json_mode, usage):
        payload = json.loads(prompt)
        calls.generate.append((payload, system))
        calls.before_generate(payload)
        assert json_mode
        # Explicit synthetic usage returned by this deterministic stub, not a tokenizer estimate.
        usage.update(prompt_tokens=17, completion_tokens=5)
        if payload["operation"] == "rewrite_followup":
            return json.dumps({"query": calls.rewrite})
        ids = [item["id"] for item in payload["evidence"]]
        picked = list(dict.fromkeys((ids[0], ids[-1])))
        if payload["operation"] != "answer":
            return json.dumps({"notes": "Grounded draft note", "evidence_ids": picked})
        prefix = {"en": "The supported answer", "ko": "근거가 있는 답변", "zh-CN": "有根据的回答"}[payload["answer_language"]]
        return json.dumps({"answer": prefix + " " + " ".join(f"[{key}]" for key in picked),
                           "evidence_ids": picked}, ensure_ascii=False)

    async def embeddings(self, texts):
        calls.embeddings.extend(texts)
        return [demo_vector(text) for text in texts]

    async def rerank(self, question, documents, top_n=8):
        calls.rerank.append((question, len(documents), top_n))
        return [(i, 1.0) for i in range(min(top_n, len(documents)))]

    monkeypatch.setattr(AliyunProvider, "generate", generate)
    monkeypatch.setattr(AliyunProvider, "embeddings", embeddings)
    monkeypatch.setattr(AliyunProvider, "rerank", rerank)
    return calls


@pytest.mark.asyncio
async def test_fact_uses_existing_top_eight_and_no_extra_generation(db, model):
    transcript(db, 30)
    reply = await answer_question(db, "alice", "Which measured gradient result was recorded?", "session", "lesson",
                                  mode="real", include_diagnostics=True)
    stats = reply["diagnostics"]
    assert stats["intent"] == "FACT_QA"
    assert model.rerank[0][1:] == (24, 8)
    assert stats["candidate_count"] == 30 and stats["model_evidence_count"] == 8
    assert [call[0]["operation"] for call in model.generate] == ["answer"]
    assert stats["provider_usage"] == {"prompt_tokens": 17, "completion_tokens": 5}
    assert stats["retrieval_ms"] >= 0 and stats["generation_ms"] >= 0


@pytest.mark.asyncio
async def test_full_session_returns_evidence_from_start_and_end_of_108_rows(db, model):
    transcript(db)
    reply = await answer_question(db, "alice", "请总结完整会话", "session", "lesson", mode="real",
                                  include_diagnostics=True)
    stats = reply["diagnostics"]
    operations = [call[0] for call in model.generate]
    assert [value["operation"] for value in operations] == ["summary_block"] * 3 + ["answer"]
    assert [item["id"] for call in operations[:-1] for item in call["evidence"]] == [f"E{i}" for i in range(1, 109)]
    assert [row["sentence_id"] for row in reply["citations"]] == ["sentence-1", "sentence-108"]
    assert stats["coverage"] == {"start_ms": 0, "end_ms": 324000, "source_count": 108,
                                 "stage_covered_sources": 0, "raw_sources": 108, "reused_stages": 0, "blocks": 3}
    assert stats["provider_usage"] == {"prompt_tokens": 68, "completion_tokens": 20}
    assert not model.embeddings and not model.rerank


@pytest.mark.asyncio
async def test_valid_stage_reused_but_stale_gap_and_uncovered_originals_are_read(db, model):
    rows = transcript(db)
    saved_stage(db, rows[:60], "Stage synopsis from verified sources")
    saved_stage(db, rows[60:80], "Obsolete stage text")
    saved_stage(db, [rows[80], rows[82]], "Stage with a gap in original evidence")
    saved_stage(db, rows[85:95], "Wrong mode stage", mode="demo")
    db.add(SegmentRevision(id="current-correction", session_id="lesson", stream_id="stream-lesson",
                           sentence_id=rows[60].sentence_id, source_revision=2, start_ms=180000, end_ms=183000,
                           status="final", mode="real", text="Corrected separate measurement"))
    db.commit()
    result = await answer_question(db, "alice", "总结本会话", "session", "lesson", mode="real", include_diagnostics=True)
    stats = result["diagnostics"]
    assert stats["coverage"]["stage_covered_sources"] == 60 and stats["coverage"]["raw_sources"] == 48
    calls = [call[0] for call in model.generate]
    assert len(calls) == 3
    raw = [item for call in calls[:-1] for item in call["evidence"]]
    assert [item["id"] for item in raw] == [f"E{i}" for i in range(61, 109)]
    assert raw[0]["text"] == "Corrected separate measurement"
    assert calls[-1]["ranges"][0]["end_ms"] == 180000
    assert "Stage synopsis" in calls[-1]["ranges"][0]["draft_notes"]
    assert all("Stage " not in item["text"] for item in calls[-1]["evidence"])
    assert "Obsolete stage text" not in json.dumps(calls)


@pytest.mark.asyncio
async def test_long_session_reduces_groups_in_time_order(db, model):
    transcript(db, 261)
    await answer_question(db, "alice", "Summarize the whole session", "session", "lesson", mode="real")
    maps = [payload for payload, _ in model.generate if payload["operation"] == "summary_block"]
    reductions = [payload for payload, _ in model.generate if payload["operation"] == "summary_reduce"]
    final, _ = model.generate[-1]
    assert len(maps) == 7 and len(reductions) == 2
    assert {item["id"] for payload in maps for item in payload["evidence"]} == {f"E{i}" for i in range(1, 262)}
    assert all(len(payload["ranges"]) <= 5 for payload in [*reductions, final])
    assert final["ranges"][0]["start_ms"] == 0 and final["ranges"][-1]["end_ms"] == 783000
    assert [item["start_ms"] for item in final["evidence"]] == sorted(item["start_ms"] for item in final["evidence"])


@pytest.mark.asyncio
async def test_recent_summary_and_actions_respect_time_and_use_final_sources(db, model):
    transcript(db, 108, spacing=10000)
    result = await answer_question(db, "alice", "概括最近重点", "session", "lesson", mode="real", include_diagnostics=True)
    assert result["diagnostics"]["intent"] == "RECENT_SUMMARY"
    assert result["diagnostics"]["effective_scope"] == "recent"
    assert result["diagnostics"]["coverage"]["source_count"] == 61
    assert all(item["end_ms"] >= 480000 for payload, _ in model.generate for item in payload["evidence"])
    model.generate.clear()
    result = await answer_question(db, "alice", "列出行动项和负责人", "recent", "lesson", mode="real",
                                   include_diagnostics=True)
    assert result["diagnostics"]["intent"] == "ACTION_EXTRACTION"
    assert "only explicit actions" in model.generate[-1][1]
    assert all(item["end_ms"] >= 480000 for item in result["citations"])


@pytest.mark.asyncio
async def test_concept_keeps_nearby_final_context_without_ranking_more_hits(db, model):
    transcript(db, 4, texts=["배경 신호", "Regularization limits overfitting", "방법의 비교", " unrelated caption "])
    reply = await answer_question(db, "alice", "Explain regularization", "session", "lesson", mode="real",
                                  include_diagnostics=True)
    evidence = model.generate[-1][0]["evidence"]
    assert [item["text"] for item in evidence] == ["배경 신호", "Regularization limits overfitting", "방법의 비교"]
    assert reply["diagnostics"]["intent"] == "CONCEPT_EXPLANATION"
    assert model.rerank[0][1:] == (1, 8)
    assert len(model.generate) == 1


@pytest.mark.parametrize(("question", "requested", "language", "system_name"), [
    ("gradient 测量结果，请用韩语回答", "auto", "ko", "Korean"),
    ("gradient 결과를 영어로 답해 주세요", "auto", "en", "English"),
    ("gradient 测量结果，请用韩语回答", "en", "en", "English"),
])
@pytest.mark.asyncio
async def test_answer_language_does_not_change_original_citations(db, model, question, requested, language, system_name):
    row = transcript(db, 1, texts=["gradient 결정의 원문 근거。"])[0]
    answer = await answer_question(db, "alice", question, "session", "lesson", mode="real",
                                   answer_language=requested, include_diagnostics=True)
    payload, system = model.generate[-1]
    assert f"Answer in {system_name}" in system
    assert payload["answer_language"] == answer["diagnostics"]["answer_language"] == language
    assert answer["citations"][0]["quote"] == row.text and answer["citations"][0]["source_revision"] == 1


@pytest.mark.asyncio
async def test_followup_uses_four_authorized_turns_and_retrieves_standalone_query(db, model):
    source = transcript(db, 1, texts=["Transformer encoder attention is based on token interactions."])[0]
    transcript(db, 1, session_id="other", mode="real")
    now = datetime.now(timezone.utc)
    for n in range(6):
        db.add(Chat(id=f"valid-{n}", user_id="alice", session_id="lesson", mode="real", scope="session",
                    question=f"Discuss the Transformer variants round {n}",
                    answer="1. Decoder\n2. Transformer encoder attention", created_at=now + timedelta(seconds=n)))
    db.add_all([
        Chat(id="foreign", user_id="bob", session_id="lesson", mode="real", scope="session", question="BOB_MARKER", answer="secret"),
        Chat(id="wrong-mode", user_id="alice", session_id="lesson", mode="demo", scope="session", question="DEMO_MARKER", answer="secret"),
        Chat(id="wrong-session", user_id="alice", session_id="other", mode="real", scope="session", question="OTHER_MARKER", answer="secret"),
    ])
    db.flush()
    for n in (4, 5):
        db.add(Citation(chat_id=f"valid-{n}", kind="sentence", session_id="lesson", sentence_id=source.sentence_id,
                        source_revision=1, quote=source.text if n == 5 else "STale answer source"))
    db.commit()
    answer = await answer_question(db, "alice", "继续解释第二个模型", "session", "lesson", mode="real", include_diagnostics=True)
    rewrite, final = [payload for payload, _ in model.generate]
    assert rewrite["operation"] == "rewrite_followup"
    assert answer["diagnostics"]["intent"] == "FOLLOW_UP" and answer["diagnostics"]["history_turns"] == 4
    assert answer["diagnostics"]["history_utf8_bytes"] <= 4096
    assert "round 1" not in json.dumps(rewrite) and "_MARKER" not in json.dumps(rewrite)
    assert "previous_answer" not in rewrite["history"][-2]
    assert "Transformer encoder attention" in rewrite["history"][-1]["previous_answer"]
    assert model.embeddings == [model.rewrite]
    assert final["resolved_question"] == model.rewrite and "history" not in final
    assert answer["citations"][0]["quote"] == source.text


@pytest.mark.asyncio
async def test_overview_rechecks_even_raw_rows_not_selected_for_final_citation(db, model):
    rows = transcript(db, 75)
    def revoke(payload):
        if payload["operation"] == "answer":
            db.delete(rows[22])
            db.commit()
    model.before_generate = revoke
    with pytest.raises(ProviderError, match="证据已更新"):
        await answer_question(db, "alice", "完整总结", "session", "lesson", mode="real")
    assert not db.scalars(select(Chat)).all()


@pytest.mark.asyncio
async def test_no_keyword_or_vector_support_yields_insufficient_demo_in_requested_language(db, model):
    transcript(db, 4, mode="demo", texts=["alpha alpha"] * 4)
    reply = await answer_question(db, "alice", "distinct zebra", "session", "lesson", mode="demo",
                                  answer_language="ko", include_diagnostics=True)
    assert reply["answer"] == INSUFFICIENT["ko"] and not reply["citations"]
    assert reply["diagnostics"]["candidate_count"] == 0
    assert model.generate == model.embeddings == []


def test_api_diagnostics_are_opt_in_and_never_expose_other_modes_or_sessions(db, client):
    transcript(db, 1, mode="demo")
    transcript(db, 1, session_id="foreign", owner="bob", mode="demo")
    data = {"question": "gradient", "session_id": "lesson", "scope": "session", "mode": "demo", "answer_language": "ko"}
    normal = client.post("/api/chat", json=data)
    assert normal.status_code == 200 and "diagnostics" not in normal.json()
    debug = client.post("/api/chat", json={**data, "include_diagnostics": True}).json()["diagnostics"]
    assert debug["answer_language"] == "ko" and debug["final_evidence_count"] == 1
    assert debug["provider_usage"] is None and "gradient" not in json.dumps(debug)
    assert client.post("/api/chat", json={**data, "session_id": "foreign"}).status_code == 404
    assert client.post("/api/chat", json={**data, "mode": "real"}).status_code == 409
    assert client.post("/api/chat", json={**data, "answer_language": "invalid"}).status_code == 422


@pytest.mark.parametrize(("question", "scope", "intent"), [
    ("Who recorded the value?", "session", "FACT_QA"), ("정규화의 개념을 설명해 주세요", "session", "CONCEPT_EXPLANATION"),
    ("会议总结里的最终分数是多少", "session", "FACT_QA"), ("请用韩语总结", "session", "SESSION_SUMMARY"),
    ("整个会议总结", "session", "SESSION_SUMMARY"), ("整个会议总结", "recent", "RECENT_SUMMARY"),
    ("Extract the action items", "session", "ACTION_EXTRACTION"), ("Explain the second model", "session", "FOLLOW_UP"),
])
def test_intent_rules(question, scope, intent):
    assert question_intent(question, scope) == intent
