"""Run against current backend or P6_BACKEND pointing to an extracted Git baseline.

Uses only temporary SQLite and a synthetic PCM/MT stream. Long runs advance
100 ms per packet without real-time sleep. The short SSE case uses real delays.
"""
import argparse
import asyncio
from collections import Counter
from contextvars import ContextVar
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import time
import tracemalloc


async def replay(minutes, languages):
    from sqlalchemy import event
    from app.config import settings
    from app.db import Base, SessionLocal, engine
    from app.models import Event, ProcessingTask, RecognitionStream, SegmentRevision, Session, Translation, User
    from app.providers.aliyun import AliyunProvider
    from app.providers.transport import record_input_finished, record_pcm_sent
    from app.ws.live import LiveCapture
    from app.workers.tasks import execute_task

    Base.metadata.create_all(engine)
    replay_id = f'm{minutes}-languages-{len(languages)}'
    stream_id = f'{replay_id}:stream'
    with SessionLocal() as db:
        if db.get(User, 'benchmark') is None:
            db.add(User(id='benchmark', username='benchmark', password_hash='unused'))
            db.flush()
        target = {'target_languages': languages} if hasattr(Session, 'target_languages') else {}
        db.add(Session(id=replay_id, user_id='benchmark', title='Synthetic replay', mode='real',
                       active_stream_id=stream_id, target_language=languages[0] if len(languages) == 1 else '', **target))
        db.flush()
        db.add(RecognitionStream(id=stream_id, session_id=replay_id, mode='real'))
        db.commit()

    counts = Counter()
    sql_scope = ContextVar('sql_scope', default='capture')
    display_stamps = {}
    display_delays = []
    queue_delays = []
    translation_latencies = {}
    save_delays = []
    final_commits = []
    workers_busy = 0
    workers_peak = 0
    stopped = asyncio.Event()
    packets = minutes * 60 * 10 if minutes else 300
    audio_ms = 0
    progressed = asyncio.Event()

    def sql(_conn, _cursor, statement, *_args):
        if statement.lstrip().upper().startswith('SELECT'):
            counts[f'{sql_scope.get()}_selects'] += 1

    def committed(_conn):
        counts[f'{sql_scope.get()}_commits'] += 1

    class Socket:
        async def send_json(self, payload):
            if payload['type'] == 'transcript.partial':
                stamp = display_stamps.pop(payload['text'], None)
                if stamp is not None:
                    display_delays.append((time.perf_counter() - stamp) * 1000)

    async def mock_mt(self, text, **kwargs):
        formal = text.startswith('FINAL ')
        counts['formal_mt' if formal else 'partial_mt'] += 1
        for token in ('완', '整', '译', '文', '。'):
            if not minutes:
                await asyncio.sleep(.11)
            yield token

    async def recognize(audio, *, on_ready, metrics, **kwargs):
        nonlocal audio_ms
        await on_ready()
        async for frame in audio:
            audio_ms += len(frame) // 32
            record_pcm_sent(metrics, len(frame), 0)
            sentence = str((audio_ms-1)//30000)
            start_ms = (audio_ms-1)//30000*30000
            if audio_ms % 30000 == 0:
                counts['asr_final'] += 1
                text = f'FINAL {sentence} 한국어 technical terms'
                yield dict(sentence_id=sentence, start_ms=start_ms, end_ms=audio_ms, text=text, final=True)
            elif audio_ms % 5000 == 0:
                counts['asr_partial'] += 1
                text = f'한국어 technical terms {sentence} partial at {audio_ms}'
                display_stamps[text] = time.perf_counter()
                yield dict(sentence_id=sentence, start_ms=start_ms, end_ms=audio_ms, text=text, final=False)
                # Allow due Mock preview coroutines to run at the same event boundary.
                for _ in range(5):
                    await asyncio.sleep(0)
            progressed.set()
        record_input_finished(metrics)

    async def run_task(task_id):
        nonlocal workers_busy, workers_peak
        workers_busy += 1
        workers_peak = max(workers_peak, workers_busy)
        await asyncio.sleep(0)
        try:
            await execute_task(task_id)
            with SessionLocal() as db:
                completed = db.get(ProcessingTask, task_id)
                result = completed.result or {}
                if result.get('translation_queue_ms') is not None:
                    queue_delays.append(result['translation_queue_ms'])
                delay = result.get('final_source_to_translation_ms')
                if delay is not None:
                    translation_latencies.setdefault(completed.payload.get('target_language', languages[0]), []).append(delay)
        finally:
            workers_busy -= 1

    async def work():
        token = sql_scope.set('translation')
        try:
            while True:
                with SessionLocal() as db:
                    batch = db.query(ProcessingTask.id).filter_by(session_id=replay_id, kind='translate', status='pending')
                    ids = [row.id for row in batch.order_by(ProcessingTask.created_at, ProcessingTask.id).limit(2)]
                if ids:
                    await asyncio.gather(*(run_task(task_id) for task_id in ids))
                elif stopped.is_set():
                    return
                else:
                    await asyncio.sleep(.01)
        finally:
            sql_scope.reset(token)

    class MeasuredCapture(LiveCapture):
        async def consume(self, event):
            started = time.perf_counter()
            await super().consume(event)
            if event.get('final'):
                save_delays.append((time.perf_counter() - started) * 1000)
                commit = getattr(self, 'asr_metrics', {}).get('source_commit_ms')
                if commit is not None:
                    final_commits.append(commit)

    capture = MeasuredCapture(Socket(), replay_id, 'benchmark')
    capture.stream_id = stream_id
    capture.mode = 'real'
    counts["asr_connections"] = 1
    capture.asr_provider = type('MockASR', (), {'stream_asr': staticmethod(recognize)})()
    if hasattr(capture, 'ensure_preview'):
        original_preview = capture.ensure_preview

        def replay_preview():
            preview = original_preview()
            if preview is not None:
                preview.clock = lambda: 100 + audio_ms / 1000
            return preview

        capture.ensure_preview = replay_preview

    original_model = AliyunProvider.translate_stream
    AliyunProvider.translate_stream = mock_mt
    event.listen(engine, 'before_cursor_execute', sql)
    event.listen(engine, 'commit', committed)
    tracemalloc.start()
    worker = asyncio.create_task(work())
    try:
        capture.task = asyncio.create_task(capture.run())
        async with asyncio.timeout(420):
            while not capture.ready:
                await asyncio.sleep(.001)
            frame = bytes(3200)
            for _ in range(packets):
                progressed.clear()
                await capture.audio(frame)
                await progressed.wait()
            started = time.perf_counter()
            await capture.stop()
            stop_ms = (time.perf_counter() - started) * 1000
            stopped.set()
            await worker
            drain_ms = (time.perf_counter() - started) * 1000
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        if not worker.done():
            worker.cancel()
            await asyncio.gather(worker, return_exceptions=True)
        if capture.task is not None and not capture.task.done():
            capture.task.cancel()
            await asyncio.gather(capture.task, return_exceptions=True)
        tracemalloc.stop()
        event.remove(engine, 'before_cursor_execute', sql)
        event.remove(engine, 'commit', committed)
        AliyunProvider.translate_stream = original_model

    with SessionLocal() as db:
        final_count = db.query(SegmentRevision).filter_by(session_id=replay_id, status='final').count()
        translation_count = db.query(Translation).join(SegmentRevision).filter_by(session_id=replay_id).count()
        task_rows = db.query(ProcessingTask).filter_by(session_id=replay_id).all()
        tasks = Counter(task.kind for task in task_rows)
        translation_states = Counter(task.status for task in task_rows if task.kind == 'translate')
        events = Counter(e.type for e in db.query(Event).filter_by(session_id=replay_id))
    assert final_count == counts['asr_final'] == tasks['index_segment']
    assert translation_count == tasks['translate'] == final_count * len(languages), (translation_count, dict(tasks), dict(translation_states))
    assert translation_states['completed'] == counts['formal_mt'] == translation_count
    assert not counts['partial_mt'] and workers_peak <= 2
    assert capture.ledger.accepted == capture.sent_bytes() == packets * 3200
    assert capture.ledger.rejected == 0 and capture.buffers_released and not capture.failure_reported
    if not hasattr(settings, 'incremental_translation_enabled'):
        assert not counts['partial_mt'] and not events['translation.partial']

    def p95(values):
        return round(sorted(values)[int((len(values)-1)*.95)], 2) if values else None

    return dict(minutes=minutes, target_languages=languages, pcm_bytes=capture.sent_bytes(), **counts,
                partial_mt_requests=counts['partial_mt'], final_mt_requests=counts['formal_mt'],
                worker_commits=counts['translation_commits'], worker_selects=counts['translation_selects'],
                events=dict(events), tasks=dict(tasks), memory_peak_bytes=peak, stop_ms=round(stop_ms, 2),
                displayed_partials=len(display_delays), source_display_p95_ms=p95(display_delays),
                queue_p95_ms=p95(queue_delays), final_consume_p95_ms=p95(save_delays), source_commit_p95_ms=p95(final_commits),
                translation_states=dict(translation_states), worker_peak=workers_peak, stop_and_drain_ms=round(drain_ms, 2),
                per_language_source_to_translation_p95_ms={language: p95(values) for language, values in translation_latencies.items()},
                audio_backlog_peak_ms=capture.ledger.peak_outstanding/32)


async def main():
    source = Path(os.environ.get('P6_BACKEND', Path(__file__).resolve().parents[1])).resolve()
    sys.path.insert(0, str(source))
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('minutes', nargs='*', type=int, default=[0, 5, 30, 60, 105])
    parser.add_argument('--languages', default='zh-CN', help='comma-separated registry codes or all')
    parser.add_argument('--matrix', action='store_true', help='short 0, 1, 2, 3 and all-language runs')
    args = parser.parse_args()
    with TemporaryDirectory(prefix='classbridge-p7-') as work:
        os.environ.update(DATABASE_URL='sqlite:///'+str(Path(work, 'replay.db')), DATA_DIR=work,
                          TASK_MODE='disabled', DASHSCOPE_API_KEY='', SONIOX_API_KEY='',
                          INCREMENTAL_TRANSLATION_ENABLED='true')
        from app.db import engine
        from app.services.translation_languages import LANGUAGES
        try:
            requested = list(LANGUAGES) if args.languages == 'all' else [code for code in args.languages.split(',') if code]
            if any(code not in LANGUAGES for code in requested):
                parser.error('unknown language code')
            cases = [(0, list(LANGUAGES)[:count]) for count in (0, 1, 2, 3, len(LANGUAGES))] if args.matrix else [
                (minutes, requested) for minutes in args.minutes
            ]
            for minutes, languages in cases:
                print(json.dumps(await replay(minutes, languages)), flush=True)
        finally:
            engine.dispose()


if __name__ == '__main__':
    asyncio.run(main())
