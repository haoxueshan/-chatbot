import asyncio
import ssl
import threading
import time

import pytest

from app.providers import transport
from unittest.mock import AsyncMock
from test_core import factory, seed
from app.ws.live import LiveCapture
from app.models import Event


def snapshot(text, *, sid='1', stream='s', final=False):
    return dict(stream_id=stream, sentence_id=sid, text=text, final=final)


@pytest.mark.asyncio
async def test_full_fifo_coalesces_only_unconsumed_partial_tail():
    metrics = {}
    queue = transport.ASRResultQueue(metrics)
    events = [snapshot(str(i)) for i in range(100)]
    for event in events:
        await asyncio.wait_for(queue.put(event), 1)
    assert queue.qsize() == metrics['asr_result_queue_peak'] == 64
    assert metrics['asr_partial_received'] == 100
    assert metrics['asr_partial_coalesced'] == 36
    assert [queue.get_nowait() for _ in range(64)] == events[:63] + events[-1:]
    assert events[63]['text'] == '63'
    assert metrics['asr_partial_consumed'] == 64


@pytest.mark.asyncio
@pytest.mark.parametrize('tail,incoming', [
    (snapshot('first'), snapshot('second', sid='2')),
    (snapshot('old'), snapshot('new', stream='new-task')),
    (snapshot('partial'), snapshot('confirmed', final=True)),
    (snapshot('confirmed', final=True), snapshot('late partial')),
    (snapshot('confirmed', final=True), snapshot('revision', final=True)),
    (dict(type='finished'), snapshot('late')),
])
async def test_nonreplaceable_queue_boundary_waits_and_preserves_fifo(tail, incoming):
    queue = transport.ASRResultQueue({})
    prefix = [snapshot(str(i), sid=str(i + 2), final=True) for i in range(63)]
    for event in [*prefix, tail]:
        await queue.put(event)
    pending = asyncio.create_task(queue.put(incoming))
    try:
        await asyncio.sleep(0)
        assert not pending.done()
        assert queue.get_nowait() == prefix[0]
        await asyncio.wait_for(pending, 1)
        assert [queue.get_nowait() for _ in range(64)] == [*prefix[1:], tail, incoming]
        assert queue.metrics['asr_partial_coalesced'] == 0
    finally:
        pending.cancel()
        await asyncio.gather(pending, return_exceptions=True)


@pytest.mark.asyncio
async def test_result_queue_waits_distinguish_admission_from_residence():
    clock = [0.]
    metrics = {}
    queue = transport.ASRResultQueue(metrics, clock=lambda: clock[0])
    assert metrics['asr_result_queue_wait_p95_ms'] is None
    for i in range(queue.maxsize):
        await queue.put(snapshot(str(i), final=True))
    pending = asyncio.create_task(queue.put(snapshot('cancelled', final=True)))
    await asyncio.sleep(0)
    assert not pending.done()
    clock[0] = .25
    pending.cancel()
    with pytest.raises(asyncio.CancelledError):
        await pending
    assert metrics['asr_result_queue_blocked_ms'] == 250
    for i in range(queue.maxsize):
        assert await queue.get() == snapshot(str(i), final=True)
    assert metrics['asr_result_queue_wait_p95_ms'] == 250
    for i in range(128):
        await queue.put(snapshot(str(i)))
        queue.get_nowait()
    assert metrics['asr_result_queue_wait_p95_ms'] == 0
    assert metrics['asr_result_queue_blocked_ms'] == 250


@pytest.mark.asyncio
async def test_coalesced_snapshot_wait_starts_when_replacement_arrives():
    clock = [0.]
    metrics = {}
    queue = transport.ASRResultQueue(metrics, clock=lambda: clock[0])
    # Repeat so replacements exceed 5% of sampled events. All other events
    # leave immediately; an inherited timestamp would make P95 one second.
    for _ in range(8):
        for i in range(queue.maxsize):
            await queue.put(snapshot(str(i)))
        clock[0] += 1
        await queue.put(snapshot('replacement'))
        for _ in range(queue.maxsize - 1):
            queue.get_nowait()
        assert await queue.get() == snapshot('replacement')
        # Drain timestamps for the prefix were one second, so verify the
        # replacement's individual sample rather than inferring it from P95.
        assert queue._wait_samples_ms[-1] == 0
    assert metrics['asr_partial_coalesced'] == 8
    assert metrics['asr_result_queue_blocked_ms'] == 0


@pytest.mark.asyncio
@pytest.mark.parametrize('backpressure', [False, True])
async def test_revised_term_needs_independent_stable_prefix_sample(backpressure):
    from app.services.stable_prefix import StablePrefixProcessor

    processor = StablePrefixProcessor(min_stable_seconds=.25)
    queue = transport.ASRResultQueue({})

    async def consume_partial(at):
        event = await queue.get()
        return processor.update(event['stream_id'], event['sentence_id'], event['text'], at)

    await queue.put(snapshot('오늘은 Encoder 구조'))
    await consume_partial(0)
    await queue.put(snapshot('오늘은 Encoder 구조를'))
    assert (await consume_partial(.5)).stable_preview == '오늘은 Encoder '

    if backpressure:
        for i in range(queue.maxsize - 1):
            await queue.put(snapshot('다른 문장', sid=f'other-{i}', final=True))
    await queue.put(snapshot('오늘은 Decoder 구조'))
    await queue.put(snapshot('오늘은 Decoder 구조를'))
    if backpressure:
        for i in range(queue.maxsize - 1):
            assert (await queue.get())['sentence_id'] == f'other-{i}'
    else:
        assert (await consume_partial(1)).stable_preview == '오늘은 '

    revised = await consume_partial(1.5)
    assert revised.stable_preview == ('오늘은 ' if backpressure else '오늘은 Decoder ')
    assert not revised.is_final
    assert queue.metrics['asr_partial_coalesced'] == int(backpressure)
    await queue.put(snapshot('오늘은 Decoder 구조를 설명합니다'))
    assert (await consume_partial(2)).stable_preview.startswith('오늘은 Decoder ')


@pytest.mark.asyncio
async def test_subtitle_send_wait_measures_failure_without_logging_content(monkeypatch):
    import app.ws.live as live
    from types import SimpleNamespace
    clock=[10.]
    monkeypatch.setattr(live,'time',SimpleNamespace(monotonic=lambda:clock[0]))
    class Socket:
        async def send_json(self,payload):
            clock[0]+=.025
            raise ConnectionError('mock disconnected')
    capture=LiveCapture(Socket(),'mock-session','mock-user')
    with pytest.raises(ConnectionError):await capture.send({'text':'private fixture, not a diagnostic'})
    diagnostic=capture.diagnostics()
    assert diagnostic['subtitle_send_wait_ms']==25
    assert diagnostic['pending_processing_tasks']==0 and diagnostic['heartbeat_events']==0
    assert 'private' not in str(diagnostic)


@pytest.mark.asyncio
async def test_slow_certificate_load_is_shared_and_does_not_stall_audio_loop(monkeypatch):
    monkeypatch.setattr(transport, '_contexts', {})
    monkeypatch.delenv('SSL_CERT_FILE', raising=False)
    monkeypatch.delenv('SSL_CERT_DIR', raising=False)
    loop_thread = threading.get_ident()
    calls = []
    context = object()

    def slow_store(**kwargs):
        assert threading.get_ident() != loop_thread
        calls.append(kwargs)
        time.sleep(.12)
        return context

    monkeypatch.setattr(transport.ssl, 'create_default_context', slow_store)
    tasks = [asyncio.create_task(transport.tls_context()) for _ in range(4)]
    audio_ticks = 0
    while not all(task.done() for task in tasks):
        audio_ticks += 1
        await asyncio.sleep(.01)
    assert await asyncio.gather(*tasks) == [context] * 4
    assert len(calls) == 1
    assert audio_ticks >= 5, '20 ms PCM handling must keep running during certificate I/O'
    assert await transport.tls_context() is context
    assert len(calls) == 1


@pytest.mark.asyncio
async def test_tls_verification_and_private_ca_precedence_are_preserved(monkeypatch):
    monkeypatch.setattr(transport, '_contexts', {})
    monkeypatch.delenv('SSL_CERT_FILE', raising=False)
    monkeypatch.delenv('SSL_CERT_DIR', raising=False)
    context = await transport.tls_context()
    assert context.check_hostname is True
    assert context.verify_mode == ssl.CERT_REQUIRED
    calls = []
    monkeypatch.setattr(transport.ssl, 'create_default_context', lambda **kw: calls.append(kw) or context)
    monkeypatch.setenv('SSL_CERT_FILE', 'private-ca.pem')
    monkeypatch.setenv('SSL_CERT_DIR', 'private-certs')
    await transport.tls_context()
    assert calls == [{'cafile': 'private-ca.pem', 'capath': None}]


def test_asr_glossary_uses_valid_source_words_without_translation_or_foreign_data():
    from app.services.asr_options import asr_vocabulary
    result = asr_vocabulary([
        {'source': 'working memory', 'target': '工作记忆'}, '인지 부하',
        {'term': 'RAG'}, 'working memory', {'source': None},
        '가' * 16, 'one two three four five six seven eight',
    ])
    assert result == {'working memory': 2, '인지 부하': 2, 'RAG': 2}
    assert len(asr_vocabulary([f'term{i}' for i in range(250)])) == 200


def test_korean_english_classroom_terms_preserve_nfc_case_and_owner_weight():
    import unicodedata
    from app.services.asr_options import asr_language_hints,asr_vocabulary_report
    words=['Retrieval-Augmented Generation','RAG','Machine Learning','Deep Learning',
           '인공지능','자연어 처리','확률 및 큐잉 이론']
    report=asr_vocabulary_report([{'source':w,'target':'not an ASR hint'} for w in words]+[
        unicodedata.normalize('NFD','인공지능'),'  자연어   처리  ',''],3)
    assert report['vocabulary']==dict.fromkeys(words,3)
    assert len(report['skipped'])==3
    assert asr_language_hints('ko_en')==['ko','en'] and asr_language_hints('auto') is None
    assert asr_vocabulary_report([])['vocabulary']=={} # Examples are never injected into sessions.


def test_glossary_reports_skipped_terms_and_normalizes_korean_without_inventing_words():
    import unicodedata
    from app.services.asr_options import asr_vocabulary_report
    word='작업기억'
    report=asr_vocabulary_report([unicodedata.normalize('NFD',word),word,'가'*16,
        'one two three four five six seven eight',{'source':''}, {'source':'인지부하','target':'认知负荷'}],4)
    assert report['vocabulary']=={'작업기억':4,'인지부하':4}
    assert [item['index'] for item in report['skipped']]==[1,2,3,4]
    assert '重复' in report['skipped'][0]['reason']
    assert '15' in report['skipped'][1]['reason']
    assert '7' in report['skipped'][2]['reason']
    assert asr_vocabulary_report([],4)=={'vocabulary':{},'skipped':[]}


@pytest.mark.asyncio
@pytest.mark.parametrize('delay_ms',[100,300,500,1000,2000])
async def test_pcm_jitter_budget_order_and_full_stop(factory,delay_ms,monkeypatch):
    """Hold the first send while exactly delay_ms/20 incoming frames arrive.

    Virtual audio cadence: deterministic queue load, no network/timer randomness.
    """
    from app.config import settings
    # Explicit legacy queue boundary plus one in-flight 20 ms frame.
    monkeypatch.setattr(settings,'audio_queue_max_ms',2020)
    with factory() as db:seed(db,mode='real')
    c=LiveCapture(AsyncMock(),'lesson','alice');c.stream_id='stream';c.mode='real';c.ready=True;c.started=time.monotonic()
    entered=asyncio.Event();release=asyncio.Event();sent=[]
    async def forward():
        async for frame in c.audio_iter():
            entered.set();await release.wait();sent.append(frame)
    c.task=asyncio.create_task(forward())
    frames=[i.to_bytes(2,'little')*320 for i in range(delay_ms//20+1)]
    await c.audio(frames[0]);await entered.wait()
    for frame in frames[1:]:await c.audio(frame)
    assert c.queued_bytes==delay_ms*32 and c.audio_queue_peak<=64000
    if delay_ms==2000:
        failed=asyncio.Event();original=c.fail
        async def fail(*a,**k):await original(*a,**k);failed.set()
        c.fail=fail
        overflow=asyncio.create_task(c.audio(b'\xff\x00'*320))
        await asyncio.wait_for(failed.wait(),2)
        release.set();await overflow
        with factory() as db:
            errors=db.query(Event).filter_by(type='processing.failed').all()
            assert len(errors)==1 and errors[0].payload['code']=='audio_backlog'
            snapshot=errors[0].payload['diagnostics']
            assert snapshot['limit_reason']=='audio_duration_limit'
            assert snapshot['limit_reasons']==['audio_duration_limit']
            assert snapshot['frame_bytes']==640
            assert snapshot['queued_audio_ms']==2000
            assert snapshot['outstanding_audio_ms']==2020
            assert snapshot['server_queue_max_ms']==2020
            assert snapshot['rejected_pcm_bytes']==640
    else:release.set();await c.stop()
    await c.stop() # idempotent; no extra close/failure
    assert sent==frames and c.queued_bytes==0
    assert c.received_audio_ms==len(frames)*20
    assert sum(len(f)//2 for f in sent)==len(frames)*320
    assert c.task.done()
    assert c.diagnostics()['queue_frames']==0


@pytest.mark.asyncio
async def test_ready_commit_failure_does_not_enable_ingress(factory, monkeypatch):
    from sqlalchemy import event
    import app.ws.live as live

    with factory() as db:
        row = seed(db, mode='real')
        row.retain_audio = False
        db.commit()

    def failing_session():
        db = factory()

        @event.listens_for(db, 'before_commit')
        def fail_commit(session):
            raise RuntimeError('injected ready commit failure')

        return db

    capture = LiveCapture(AsyncMock(), 'lesson', 'alice')
    capture.stream_id = 'stream'
    capture.mode = 'real'
    monkeypatch.setattr(live, 'SessionLocal', failing_session)
    with pytest.raises(RuntimeError, match='injected ready commit failure'):
        await capture.mark_ready()
    assert not capture.ready
    with factory() as db:
        assert not any(e.payload.get('ready') for e in db.query(Event).all())


@pytest.mark.asyncio
async def test_audio_ingress_never_queries_database(factory,monkeypatch):
    import app.ws.live as live
    c=LiveCapture(AsyncMock(),'lesson','alice');c.mode='real';c.ready=True;c.started=time.monotonic()
    c.task=asyncio.create_task(asyncio.Event().wait())
    def forbidden():raise AssertionError('Audio ingress must not open a database Session')
    monkeypatch.setattr(live,'SessionLocal',forbidden)
    try:
        for i in range(100):await c.audio(i.to_bytes(2,'little')*320)
        assert c.queued_bytes==64000 and c.received_audio_ms==2000
    finally:
        c.task.cancel();await asyncio.gather(c.task,return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize('user_stopped',[False,True])
async def test_duration_limit_does_not_discard_accepted_tail(factory,monkeypatch,user_stopped):
    from app.config import settings
    with factory() as db:seed(db,mode='real')
    c=LiveCapture(AsyncMock(),'lesson','alice');c.stream_id='stream';c.mode='real';c.ready=True;c.started=time.monotonic()
    c.task=asyncio.create_task(asyncio.Event().wait())
    frames=[i.to_bytes(2,'little')*320 for i in range(10)]
    try:
        for frame in frames:await c.audio(frame)
        monkeypatch.setattr(settings,'capture_max_seconds',1)
        c.started-=2
        if user_stopped:c.signal_stop()
        assert [frame async for frame in c.audio_iter()]==frames
        assert c.stopping and c.queued_bytes==c.queued_frames==0
        with factory() as db:
            errors=db.query(Event).filter_by(type='processing.failed').all()
            assert len(errors)==(0 if user_stopped else 1)
            if errors:assert errors[0].payload['code']=='application_duration_limit'
    finally:c.task.cancel();await asyncio.gather(c.task,return_exceptions=True)


@pytest.mark.asyncio
async def test_slow_final_commit_keeps_audio_ingress_and_atomic_source(factory,monkeypatch):
    import app.ws.live as live
    from app.models import SegmentRevision,Outbox
    with factory() as db:seed(db,mode='real')
    c=LiveCapture(AsyncMock(),'lesson','alice');c.stream_id='stream';c.mode='real';c.ready=True;c.started=time.monotonic()
    c.task=asyncio.create_task(asyncio.Event().wait())
    entered=threading.Event();release=threading.Event();original=live.save_final
    def delayed(*a,**k):
        entered.set();assert release.wait(3);return original(*a,**k)
    monkeypatch.setattr(live,'save_final',delayed)
    pending=asyncio.create_task(c.consume({'sentence_id':'1','text':'Official source','start_ms':0,'end_ms':20,'final':True}))
    try:
        assert await asyncio.to_thread(entered.wait,2)
        for i in range(20):await c.audio(i.to_bytes(2,'little')*320)
        assert c.queued_bytes==12800 and not pending.done() and not c.finalized
        release.set();await pending
        with factory() as db:
            assert db.query(SegmentRevision).count()==1 and db.query(Outbox).count()==2
    finally:
        release.set();await asyncio.gather(pending,return_exceptions=True)
        c.task.cancel();await asyncio.gather(c.task,return_exceptions=True)


@pytest.mark.asyncio
async def test_archive_batches_do_not_block_ingress_and_cancellation_joins_write(factory):
    c=LiveCapture(AsyncMock(),'lesson','alice');c.mode='real';c.ready=True;c.started=time.monotonic()
    c.task=asyncio.create_task(asyncio.Event().wait())
    entered=threading.Event();release=threading.Event();written=[]
    class Disk:
        def writeframesraw(self,data):entered.set();assert release.wait(3);written.append(data)
    c.audio_file=Disk()
    frames=[i.to_bytes(2,'little')*320 for i in range(10)]
    for frame in frames[:5]:await c.audio(frame)
    writer=asyncio.create_task(c.flush_archive())
    try:
        assert await asyncio.to_thread(entered.wait,2)
        for frame in frames[5:]:await c.audio(frame)
        assert c.archive_bytes==6400 and not writer.done()
        writer.cancel();await asyncio.sleep(0)
        assert not writer.done(), 'Must not close WAV while its thread is writing'
        release.set();await asyncio.gather(writer,return_exceptions=True)
        await c.flush_archive()
        assert b''.join(written)==b''.join(frames) and c.audio_bytes==6400 and c.archive_bytes==0
    finally:
        release.set();c.task.cancel();await asyncio.gather(c.task,writer,return_exceptions=True)


@pytest.mark.asyncio
async def test_cancelled_archive_reports_write_failure(factory):
    from app.providers.aliyun import ProviderError
    c=LiveCapture(AsyncMock(),'lesson','alice')
    entered=threading.Event();release=threading.Event()
    class Disk:
        def writeframesraw(self,data):
            entered.set();assert release.wait(3);raise OSError('mock disk full')
    c.audio_file=Disk();c.archive_queue.append(bytes(640));c.archive_bytes=640
    writer=asyncio.create_task(c.flush_archive())
    try:
        assert await asyncio.to_thread(entered.wait,2)
        writer.cancel();await asyncio.sleep(0);release.set()
        with pytest.raises(ProviderError) as error:await writer
        assert error.value.code=='audio_storage_failed' and c.audio_bytes==0
    finally:release.set();await asyncio.gather(writer,return_exceptions=True)


@pytest.mark.asyncio
async def test_slow_commit_serializes_failure_event_without_blocking_loop(factory,monkeypatch):
    import app.ws.live as live
    with factory() as db:seed(db,mode='real')
    c=LiveCapture(AsyncMock(),'lesson','alice');c.stream_id='stream';c.mode='real';c.started=time.monotonic()
    entered=threading.Event();release=threading.Event();original=live.save_final
    def delayed(*a,**k):
        entered.set();assert release.wait(3);return original(*a,**k)
    monkeypatch.setattr(live,'save_final',delayed)
    saving=asyncio.create_task(c.consume({'sentence_id':'1','text':'source','start_ms':0,'end_ms':20,'final':True}))
    failing=None
    try:
        assert await asyncio.to_thread(entered.wait,2)
        failing=asyncio.create_task(c.fail('first_error','mock failure'))
        await asyncio.sleep(0)
        assert not failing.done()
        release.set();await asyncio.gather(saving,failing)
        await c.fail('second_error','must not replace first')
        with factory() as db:
            events=db.query(Event).order_by(Event.event_seq).all()
            assert [e.type for e in events]==['transcript.final','processing.failed']
            assert [e.event_seq for e in events]==[1,2]
            assert events[-1].payload['code']=='first_error'
    finally:
        release.set();await asyncio.gather(saving,*([failing] if failing else []),return_exceptions=True)
