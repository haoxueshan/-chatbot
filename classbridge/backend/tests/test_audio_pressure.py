import asyncio
import threading
import time
from unittest.mock import AsyncMock

import pytest

from app.services.audio_pressure import AudioPressurePolicy, pressure_reasons, set_optional_deferred, deferred_sessions
from app.services.audio_diagnostics import failure_snapshot
from app.ws.live import LiveCapture
from app.models import Event, Session, ProcessingTask
from test_core import factory, seed, client

RUNTIME = dict(server_queue_warning_ms=1500, server_queue_high_water_ms=3000, server_queue_max_ms=8000)


@pytest.mark.parametrize(('old','new'),[('We can','We cannot'),('공부합니다','공부합니다만'),
    ('10','100'),('Is this correct?','Is this correct.')])
def test_request_input_semantic_changes_invalidate_preview(old,new):
    from app.services.stable_prefix import preview_compatible
    assert not preview_compatible(new,old)
    assert preview_compatible(old+' next topic',old)


@pytest.mark.parametrize(('backlog','state'),[(0,'NORMAL'),(1500,'BUFFERING'),(3000,'DEGRADED'),(6400,'CRITICAL'),(8000,'CRITICAL')])
def test_pressure_thresholds(backlog,state):
    p=AudioPressurePolicy()
    p.observe({'outstanding_audio_ms':backlog},RUNTIME,0)
    assert p.state==state
    p.observe({'outstanding_audio_ms':backlog},RUNTIME,0,rejected=True)
    assert p.state=='OVERFLOW'  # Actual rejection, not simply reaching a gauge.


def test_runtime_capacity_eta_and_sustained_growth():
    p=AudioPressurePolicy()
    p.observe({'outstanding_audio_ms':3200},{**RUNTIME,'server_queue_max_ms':4000},0)
    assert p.state=='CRITICAL'
    p=AudioPressurePolicy()
    p.observe({'outstanding_audio_ms':100,'estimated_time_to_overflow_ms':4999},RUNTIME,0)
    assert p.state=='CRITICAL'
    p=AudioPressurePolicy()
    sample={'outstanding_audio_ms':100,'backlog_growth_ms_per_second':50}
    p.observe(sample,RUNTIME,0);assert p.state=='NORMAL'
    p.observe(sample,RUNTIME,1);assert p.state=='DEGRADED'
    p.observe(sample,RUNTIME,20);assert p.state=='DEGRADED'


def test_recovery_is_stable_monotonic_and_gradual():
    p=AudioPressurePolicy()
    p.observe({'outstanding_audio_ms':6500},RUNTIME,0)
    assert p.preview_interval_seconds is None
    for at in (1,2,3.9):p.observe({'outstanding_audio_ms':200},RUNTIME,at)
    assert p.state=='CRITICAL'
    p.observe({'outstanding_audio_ms':200,'backlog_growth_ms_per_second':10},RUNTIME,4)
    p.observe({'outstanding_audio_ms':200},RUNTIME,5)
    p.observe({'outstanding_audio_ms':200},RUNTIME,8)
    assert p.state=='DEGRADED' and p.preview_interval_seconds==2 and p.defer_optional
    p.observe({'outstanding_audio_ms':200},RUNTIME,11)
    assert p.state=='BUFFERING' and p.preview_interval_seconds==1 and p.defer_optional
    p.observe({'outstanding_audio_ms':200},RUNTIME,14)
    assert p.state=='NORMAL' and not p.defer_optional


def test_causes_are_multiple_suspicions_not_network_assumptions():
    assert pressure_reasons({})==['unknown']
    reasons=pressure_reasons(dict(accept_bytes_per_second_5s=32000,send_bytes_per_second_5s=20000,
        send_wait_p95_ms=160,asr_result_queue_size=64,source_lookup_p95_ms=200,
        event_loop_lag_p95_ms=130,archive_queue_ms=2000,processing_state='DEGRADED'))
    assert reasons==['upstream_send_slow','result_consumer_backlog','database_contention',
                     'event_loop_delay','archive_backlog','processing_backlog']


def test_failure_evidence_has_strict_bounded_schema():
    value=failure_snapshot('audio_backlog',dict(limit_reasons=['audio_duration_limit']*100,
        outstanding_audio_ms=float('inf'),Authorization='secret',text='private',response='raw'),
        provider='https://private/token',model_id='qwen-audio-3.1-asr-flash-streaming')
    assert len(value['limit_reasons'])==8 and value['outstanding_audio_ms'] is None and value['provider'] is None
    assert not any(word in str(value) for word in ('secret','private','raw','Authorization'))


@pytest.mark.asyncio
async def test_first_root_cause_survives_archive_failure_and_refresh(factory,client):
    with factory() as db:seed(db,mode='real')
    c=LiveCapture(AsyncMock(),'lesson','alice');c.stream_id='stream';c.mode='real';c.target_language='zh-CN'
    c.asr_snapshot={'provider':'aliyun','model_id':'qwen-audio-3.1-asr-flash-streaming'}
    await c.fail('audio_backlog','capacity',dict(limit_reason='audio_duration_limit',
        limit_reasons=['audio_duration_limit','archive_duration_limit'],frame_bytes=640,outstanding_audio_ms=8000))
    first=dict(c.first_failure_details)
    await c.fail('upstream_error','secondary')
    await c.fail('audio_storage_failed','archive failed')
    assert c.first_failure_details==first and c.first_failure_code=='audio_backlog'
    assert c.diagnostics()['storage_failure_details']['code']=='audio_storage_failed'
    # Recover evidence even before a terminal state can commit (e.g. slow/failing cleanup).
    pending=client.get('/api/sessions/lesson').json()['capture_diagnostic_event']['diagnostics']
    assert pending['first_failure_details']==first and pending['storage_failure_details']['code']=='audio_storage_failed'
    with factory() as db:
        errors=db.query(Event).filter_by(type='processing.failed').order_by(Event.event_seq).all()
        assert [e.payload['code'] for e in errors]==['audio_backlog','audio_storage_failed']
        assert errors[1].payload['diagnostics']['first_failure_details']==first
        from app.services.events import emit
        emit(db,db.get(Session,'lesson'),'session.state',state='stopped',stream_id='stream',diagnostics=c.diagnostics())
        db.commit()
    detail=client.get('/api/sessions/lesson').json()
    restored=detail['capture_diagnostic_event']['diagnostics']
    assert restored['first_failure_details']==first and restored['storage_failure_details']['code']=='audio_storage_failed'
    assert len(detail['capture_diagnostic_history'])==1
    assert detail['capture_diagnostic_history'][0]['diagnostics']['first_failure_details']==first


@pytest.mark.asyncio
async def test_ready_publication_waits_for_loop_install_and_accepts_immediate_first_frame(factory,monkeypatch):
    from app.ws import live
    with factory() as db:seed(db,mode='real')
    c=LiveCapture(AsyncMock(),'lesson','alice');c.stream_id='stream';c.mode='real';c.target_language='zh-CN'
    committed=asyncio.Event();release=threading.Event();loop=asyncio.get_running_loop()
    original=live.blocking_call
    async def delayed(function,*args):
        def commit_then_pause():
            result=function(*args)
            loop.call_soon_threadsafe(committed.set)
            assert release.wait(5)
            return result
        return await original(commit_then_pause)
    monkeypatch.setattr(live,'blocking_call',delayed)
    ready=asyncio.create_task(c.mark_ready());c.task=asyncio.create_task(asyncio.Event().wait())
    try:
        await asyncio.wait_for(committed.wait(),2)
        assert c.started==0 and not c.ready
        with factory() as db:payload=next(e.payload for e in db.query(Event).all() if e.payload.get('ready'))
        async def first_frame(_):
            assert c.ready
            await c.audio(bytes(640))
        c.ws.send_json.side_effect=first_frame
        publish=asyncio.create_task(c.send_persisted(payload))
        await asyncio.sleep(0)
        assert not publish.done() and not c.ws.send_json.called
        release.set();await ready;await publish
        assert c.ledger.accepted==640 and c.ledger.rejected==0
    finally:
        release.set();c.task.cancel();await asyncio.gather(ready,c.task,return_exceptions=True)


@pytest.mark.asyncio
async def test_finalization_health_is_replaceable_and_immediate():
    c=LiveCapture(AsyncMock(),'lesson','alice');c.stream_id='stream';c.mode='real';c.target_language='zh-CN'
    c.ready=True;c.stopping=True;c.delivery=asyncio.create_task(c.deliver_previews())
    delivered=asyncio.Event()
    c.ws.send_json.side_effect=lambda _:delivered.set()
    reporter=asyncio.create_task(c.report_health())
    try:
        c.enter_phase('TRANSLATION_HANDOFF')
        await asyncio.wait_for(delivered.wait(),1)
        payload=c.ws.send_json.call_args.args[0]
        assert payload['type']=='capture.health' and payload['status']=='processing'
        assert payload['diagnostics']['finalization_phase']=='TRANSLATION_HANDOFF'
        assert len(c.delivery_pending)<=1
    finally:
        reporter.cancel();c.delivery.cancel();await asyncio.gather(reporter,c.delivery,return_exceptions=True)


def test_optional_defer_is_scoped_and_keeps_durable_tasks(factory):
    from app.services.events import enqueue
    from app.workers.tasks import pending_task_ids
    with factory() as db:
        seed(db,mode='real')
        seed(db,mode='real',session_id='other',stream_id='other-stream')
        for sid in ('lesson','other'):
            for kind in ('summarize','index_segment','translate'):
                enqueue(db,'alice',kind,f'{sid}:{kind}',{'session_id':sid},session_id=sid)
        db.commit()
    set_optional_deferred('lesson','stream',True)
    try:
        with factory() as db:
            ids=set(pending_task_ids(db))
            included={(t.session_id,t.kind) for t in db.query(ProcessingTask) if t.id in ids}
            assert included=={('lesson','translate'),('other','summarize'),('other','index_segment'),('other','translate')}
            assert db.query(ProcessingTask).count()==6
        set_optional_deferred('lesson','old-stream',False)
        assert 'lesson' in deferred_sessions()
    finally:set_optional_deferred('lesson','stream',False)


@pytest.mark.asyncio
async def test_preparation_installs_runtime_on_loop_and_resets_only_current_failure(factory):
    from app.providers.transport import blocking_call
    with factory() as db:
        row=seed(db);row.status='stopped';db.commit()
    c=LiveCapture(AsyncMock(),'lesson','alice');c.stream_id='stream';c.mode='demo';c.target_language='zh-CN'
    await c.fail('audio_backlog','mock',{'limit_reason':'audio_duration_limit'})
    first=c.first_failure_details
    assert await blocking_call(c._prepare_start,'next') is None
    # The worker committed only preparation data, without installing live state.
    assert c.stream_id=='stream' and c.first_failure_details is first
    c._install_prepared_start()
    assert c.stream_id!='stream' and c.first_failure_details is None and c.first_failure_code is None
    assert c.pressure.state=='NORMAL' and not c.ready
    with factory() as db:
        assert db.query(Event).filter_by(type='processing.failed').one().payload['diagnostics']['first_failure_details']==first


@pytest.mark.asyncio
async def test_critical_pressure_pauses_new_previews_without_cancelling_paid_request():
    from app.config import Settings
    from app.services.incremental_translation import IncrementalTranslator,PreviewBudget,translation_spec
    config=Settings(_env_file=None,preview_max_wait_seconds=.5)
    clock=[100.]
    entered=asyncio.Event();release=asyncio.Event();cancelled=[];calls=[]
    class MockMT:
        async def translate_stream(self,text,**kwargs):
            calls.append(text);entered.set()
            try:await release.wait()
            except asyncio.CancelledError:cancelled.append(text);raise
            yield '临时译文'
    c=LiveCapture(AsyncMock(),'mock-pressure','mock');c.stream_id='stream'
    c.preview=IncrementalTranslator(config,'stream',translation_spec(config,[]),MockMT(),AsyncMock(),budget=PreviewBudget(),clock=lambda:clock[0])
    try:
        c.preview.update('1',1,'We study neural networks today.',0,1000)
        clock[0]=101.;c.preview.tick()
        await asyncio.wait_for(entered.wait(),1)
        c.observe_pressure({'outstanding_audio_ms':6500})
        assert c.pressure.state=='CRITICAL' and c.preview.admission_interval_seconds is None
        c.preview.update('2',1,'Another sentence is ready.',1000,2000);c.preview.tick()
        release.set()
        await asyncio.gather(*list(c.preview.tasks))
        for _ in range(3):await asyncio.sleep(0)
        assert len(calls)==1 and not cancelled and c.preview.metrics['completed']==1
    finally:
        release.set();await c.preview.close();set_optional_deferred(c.session_id,c.stream_id,False)


@pytest.mark.asyncio
async def test_run_preserves_upstream_root_and_independent_archive_failure_in_terminal_state(factory,monkeypatch):
    from app.config import settings
    from app.providers.aliyun import AliyunProvider
    from app.providers.errors import ProviderError
    from app.services.storage import LocalStorage
    monkeypatch.setattr(settings,'dashscope_api_key','mock-only')
    monkeypatch.setattr(settings,'dashscope_workspace_id','mock-only')
    with factory() as db:
        row=seed(db,mode='real');row.retain_audio=True;db.commit()
    async def provider(self,audio,**kwargs):
        await kwargs['on_ready']()
        async for _ in audio:
            raise ProviderError('upstream_send_timeout','mock upstream failure')
        if False:yield {}
    def failed_store(*args):raise OSError('mock storage full')
    monkeypatch.setattr(AliyunProvider,'stream_asr',provider)
    monkeypatch.setattr(LocalStorage,'put_file',failed_store)
    c=LiveCapture(AsyncMock(),'lesson','alice')
    await c.start('mock-failure');await c.audio(bytes(640))
    await asyncio.wait_for(c.task,3)
    with factory() as db:
        errors=db.query(Event).filter_by(type='processing.failed').order_by(Event.event_seq).all()
        assert [e.payload['code'] for e in errors]==['upstream_send_timeout','audio_storage_failed']
        terminal=db.query(Event).filter_by(type='session.state').order_by(Event.event_seq.desc()).first().payload
        assert terminal['state']=='stopped'
        final=terminal['diagnostics']
        assert final['first_failure_details']==errors[0].payload['diagnostics']['first_failure_details']
        assert final['first_failure_code']=='upstream_send_timeout'
        assert final['storage_failure_details']['code']=='audio_storage_failed'
        assert final['archive_state']=='FAILED' and final['archived_pcm_bytes']==0
        assert c.buffers_released and c.finalization_phase=='DONE'
