import asyncio
from datetime import timedelta
import time
from unittest.mock import AsyncMock

import pytest
from app.config import settings
from app.models import Event, Outbox, ProcessingTask, SegmentRevision, Translation, now
from app.providers.aliyun import AliyunProvider
from app.providers.errors import ProviderError
from app.ws.live import LiveCapture
from app.workers.tasks import execute_task
from test_core import client, factory, seed
from test_translation_scheduling import prepare


def hypothesis(index, sentence='1', *, final=False):
    return dict(sentence_id=sentence, text=f'한국어 RAG {sentence} update {index}',
                start_ms=0, end_ms=1000+index, final=final)


def test_websocket_replays_final_without_historical_partial_translation(client, factory):
    from app.services.events import emit, save_final
    with factory() as db:
        row = seed(db)
        emit(db, row, 'translation.partial', stream_id='stream', sentence_id='old', translation='old preview')
        db.commit()
        save_final(db, row.id, 'stream', 'final', 1, 'final source', 0, 500, translation='final translation')
    with client.websocket_connect('/ws/sessions/lesson') as ws:
        events = []
        for _ in range(3):
            events.append(ws.receive_json())
            if events[-1]['type'] == 'translation.final':
                break
    assert {e['type'] for e in events} == {'session.state', 'transcript.final', 'translation.final'}
    with factory() as db:
        assert db.query(Event).filter_by(type='translation.partial').count() == 1


@pytest.mark.asyncio
async def test_thousand_partials_display_and_stop_without_mt(factory, monkeypatch):
    with factory() as db:
        seed(db, mode='real')
    mt = AsyncMock(side_effect=AssertionError('partials must never call MT'))
    monkeypatch.setattr(AliyunProvider, 'translate_stream', mt)
    capture = LiveCapture(AsyncMock(), 'lesson', 'alice')
    capture.mode = 'real'
    capture.stream_id = 'stream'
    capture.started = time.monotonic()
    for i in range(1000):
        await capture.consume(hypothesis(i))
    published = [call.args[0] for call in capture.ws.send_json.call_args_list]
    assert len(published) == 1000 and all(e['type'] == 'transcript.partial' for e in published)
    assert published[-1]['source_revision'] == 1000
    assert not hasattr(capture, 'preview') and not hasattr(capture, 'translation_tasks')
    with factory() as db:
        assert db.query(ProcessingTask).count() == db.query(SegmentRevision).count() == 0

    async def drain(audio, *, on_ready, **kwargs):
        await on_ready()
        async for _ in audio:
            pass
        if False:
            yield {}

    capture.asr_provider = type('MockASR', (), {'stream_asr': staticmethod(drain)})()
    capture.task = asyncio.create_task(capture.run())
    await asyncio.wait_for(capture.dispatch_started.wait(), 2)
    async with asyncio.timeout(2):
        while not capture.ready:
            await asyncio.sleep(.001)
    await asyncio.wait_for(capture.stop(), 3)
    with factory() as db:
        assert db.query(Event).filter_by(type='transcript.interrupted').one().payload['source_revision'] == 1000
        assert db.query(ProcessingTask).filter_by(kind='translate').count() == 0
    mt.assert_not_called()


@pytest.mark.asyncio
async def test_final_outbox_and_pcm_continue_while_translation_is_blocked(factory, monkeypatch):
    with factory() as db:
        seed(db, mode='real')
    c = LiveCapture(AsyncMock(), 'lesson', 'alice')
    c.stream_id = 'stream'
    c.mode = 'real'
    c.ready = True
    c.task = asyncio.current_task()
    c.started = time.monotonic()
    entered, release = asyncio.Event(), asyncio.Event()
    calls = []

    async def model(self, text, **kwargs):
        calls.append(text)
        if len(calls) == 1:
            entered.set()
            await release.wait()
            raise ProviderError('timeout', 'mock upstream timeout')
        yield '正式译文'

    monkeypatch.setattr(AliyunProvider, 'translate_stream', model)
    for i in range(100):
        await c.consume(hypothesis(i))
    assert calls == []
    final = hypothesis(100, final=True)
    await c.consume(final)
    await c.consume(final)
    await c.consume(hypothesis(101))
    with factory() as db:
        row = db.query(SegmentRevision).one()
        first = db.query(ProcessingTask).filter_by(kind='translate').one()
        assert first.payload == dict(segment_id=row.id, source_revision=101, target_language='zh-CN')
        assert db.query(Outbox).filter_by(task_id=first.id).count() == 1
        first_id = first.id
    background = asyncio.create_task(execute_task(first_id))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        from app.providers.transport import record_pcm_sent
        audio = c.audio_iter()
        async with asyncio.timeout(3):
            for sentence in ('2', '3'):
                await c.audio(bytes(640))
                frame = await anext(audio)
                assert frame == bytes(640)
                record_pcm_sent(c.asr_metrics, len(frame), 0)
                await c.consume(hypothesis(0, sentence))
                await c.consume(hypothesis(1, sentence, final=True))
        await audio.aclose()
        assert c.sent_bytes() == 1280 and c.queued_bytes == 0 and not background.done() and not c.stopping
        with factory() as db:
            assert db.query(SegmentRevision).count() == 3
            tasks = db.query(ProcessingTask).filter_by(kind='translate').all()
            assert len(tasks) == 3 and db.query(Translation).count() == 0
            next_ids = [task.id for task in tasks if task.id != first_id]
    finally:
        release.set()
        await asyncio.wait_for(background, 3)
    assert not c.stopping
    await execute_task(first_id)
    for task_id in next_ids:
        await execute_task(task_id)
    with factory() as db:
        assert db.get(ProcessingTask, first_id).status == 'failed'
        assert {t.segment_id for t in db.query(Translation)} == {
            task.payload['segment_id'] for task in db.query(ProcessingTask).filter(ProcessingTask.id.in_(next_ids))
        }
        assert db.query(Event).filter_by(type='translation.partial').count() == 0
    assert len(calls) == 3


@pytest.mark.asyncio
@pytest.mark.parametrize('legacy', ['preview_handoff', 'preview_failed'])
async def test_uncertain_legacy_tasks_never_reissue_mt(factory, monkeypatch, legacy):
    task_id, _ = prepare(factory)
    mt = AsyncMock(side_effect=AssertionError('unknown delivery must never retry'))
    monkeypatch.setattr(AliyunProvider, 'translate_stream', mt)
    with factory() as db:
        task = db.get(ProcessingTask, task_id)
        value = {'deadline': (now()+timedelta(seconds=30)).isoformat()} if legacy == 'preview_handoff' else True
        task.payload = {**task.payload, legacy: value}
        db.commit()
    if legacy == 'preview_handoff':
        await execute_task(task_id)
        with factory() as db:
            task = db.get(ProcessingTask, task_id)
            assert task.status == 'pending' and task.attempts == 0
            task.payload = {**task.payload, legacy: {'deadline': (now()-timedelta(seconds=1)).isoformat()}}
            db.commit()
    await execute_task(task_id)
    with factory() as db:
        assert db.get(ProcessingTask, task_id).status == 'failed'
        assert db.query(Event).filter_by(type='processing.failed').one().payload['code'] == 'preview_outcome_unknown'
        assert db.query(Translation).count() == 0
    mt.assert_not_called()


@pytest.mark.asyncio
async def test_formal_output_limit_closes_stream_and_saves_no_text(factory, monkeypatch):
    task_id, _ = prepare(factory)
    monkeypatch.setattr(settings, 'translation_max_chars', 1024)
    closed = []

    async def model(*args, **kwargs):
        try:
            yield 'x'*1024
            yield 'extra'
            pytest.fail('worker consumed beyond configured output limit')
        finally:
            closed.append(True)

    monkeypatch.setattr(AliyunProvider, 'translate_stream', model)
    await execute_task(task_id)
    with factory() as db:
        assert db.get(ProcessingTask, task_id).status == 'failed'
        assert db.query(Event).filter_by(type='processing.failed').one().payload['code'] == 'translation_too_long'
        assert db.query(Translation).count() == 0
    assert closed == [True]
