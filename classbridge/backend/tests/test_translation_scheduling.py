import asyncio
import contextlib
import time
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock
import pytest
from app.config import settings
from app.models import ProcessingTask,Outbox,SegmentRevision,Translation,Event,User,now
from app.services.events import save_final,enqueue
from app.services.translation import validated_legacy_translation,translation_spec,spec_digest
from app.services import translation_dispatch
from app.workers import tasks
from test_core import factory,seed


def prepare(factory,candidate=None):
    with factory() as db:
        seed(db,mode='real')
        save_final(db,'lesson','stream','stream:1',2,'Hello world.',0,1000)
        row=db.query(SegmentRevision).one()
        task=db.query(ProcessingTask).filter_by(kind='translate').one()
        if candidate is not None:
            task.payload={**task.payload,'preview_candidate':candidate}
            db.commit()
        return task.id,row.id


@pytest.mark.asyncio
async def test_hundred_tokens_persist_only_complete_translation(factory,monkeypatch):
    tid,sid=prepare(factory);clock=[100.];first=[]
    monkeypatch.setattr(time,'monotonic',lambda:clock[0])
    async def model(self,text,**kwargs):
        for i in range(100):
            clock[0]=100+i*.01
            yield str(i%10)
            if i==0:
                with factory() as db:first.extend(e.type for e in db.query(Event).filter(Event.type.like('translation.%')))
    monkeypatch.setattr('app.providers.aliyun.AliyunProvider.translate_stream',model)
    await tasks.execute_task(tid)
    with factory() as db:
        events=db.query(Event).filter_by(type='translation.partial').order_by(Event.event_seq).all()
        assert events==[] and first==['translation.started']
        assert db.query(Translation).one().text==''.join(str(i%10) for i in range(100))
        assert db.query(Event).filter_by(type='translation.final').count()==1


@pytest.mark.asyncio
async def test_timestamp_final_revision_reuses_exact_completed_translation(factory,monkeypatch):
    tid,sid=prepare(factory);calls=[]
    async def model(self,text,**kwargs):calls.append(text);yield '完整译文'
    monkeypatch.setattr('app.providers.aliyun.AliyunProvider.translate_stream',model)
    await tasks.execute_task(tid)
    with factory() as db:
        save_final(db,'lesson','stream','stream:1',3,'Hello world.',0,1500)
        row=db.query(SegmentRevision).filter_by(source_revision=3).one()
        tid2=db.query(ProcessingTask).filter_by(idempotency_key=f'translate:{row.id}:zh-CN').one().id
    await tasks.execute_task(tid2)
    assert calls==['Hello world.']
    with factory() as db:
        assert db.query(Translation).count()==2
        events=db.query(Event).filter_by(type='translation.final').order_by(Event.event_seq).all()
        assert [e.payload['source_revision'] for e in events]==[2,3]
        assert events[-1].payload['end_ms']==1500


@pytest.mark.asyncio
@pytest.mark.parametrize('mismatch',['spec','incomplete','missing_proof','text','language','translation'])
async def test_formal_reuse_requires_content_language_spec_and_completion(factory,monkeypatch,mismatch):
    from app.models import Session
    tid,sid=prepare(factory);calls=[]
    async def model(self,text,**kwargs):calls.append((text,kwargs['target_lang']));yield 'translated'
    monkeypatch.setattr('app.providers.aliyun.AliyunProvider.translate_stream',model)
    await tasks.execute_task(tid)
    if mismatch=='spec':monkeypatch.setattr(settings,'translation_model','mock-new-model')
    with factory() as db:
        previous=db.get(ProcessingTask,tid)
        if mismatch=='incomplete':previous.result={**previous.result,'translation_complete':False}
        if mismatch=='missing_proof':previous.result={}
        if mismatch=='language':
            session=db.get(Session,'lesson');session.target_language='en';session.target_languages=['en']
        if mismatch=='translation':db.query(Translation).one().text='unverified replacement'
        db.commit()
        text='Different source.' if mismatch=='text' else 'Hello world.'
        save_final(db,'lesson','stream','stream:1',3,text,0,1500)
        row=db.query(SegmentRevision).filter_by(source_revision=3).one()
        tid2=db.query(ProcessingTask).filter_by(idempotency_key=f'translate:{row.id}:{"en" if mismatch=="language" else "zh-CN"}').one().id
    await tasks.execute_task(tid2)
    assert len(calls)==2


def candidate(text='Hello world.'):
    record={'text':text,'translation':'你好世界。','spec_digest':spec_digest(translation_spec(settings,[])),
        'stream_id':'stream','sentence_id':'stream:1','saved_at':now().isoformat(),'expires_at':(now()+timedelta(seconds=30)).isoformat(),
        'source_revision':2,'complete':True}
    return record


@pytest.mark.asyncio
async def test_safe_reuse_is_durable_formal_idempotent_and_not_paid(factory,monkeypatch):
    tid,sid=prepare(factory,candidate())
    def forbidden(*args,**kwargs):raise AssertionError('no paid call for exact reuse')
    monkeypatch.setattr('app.providers.aliyun.AliyunProvider.translate_stream',forbidden)
    await tasks.execute_task(tid);await tasks.execute_task(tid)
    with factory() as db:
        assert db.query(Translation).count()==1
        event=db.query(Event).filter_by(type='translation.final').one().payload
        assert event['source_revision']==2 and event['translation_revision']==1
        assert event['latency']['translation_reused'] is True
        task=db.get(ProcessingTask,tid)
        assert task.status=='completed' and task.attempts==1 and 'preview_candidate' not in task.payload
        # Crash after translation commit but before task completion: no repeated paid call.
        task.status='retry';db.commit()
    await tasks.execute_task(tid)
    with factory() as db:assert db.get(ProcessingTask,tid).result['skipped']=='translation_already_saved'


@pytest.mark.parametrize('field,value',[
    ('text','Different text'),('stream_id','old'),('sentence_id','other'),('source_revision',1),
    ('spec_digest','changed'),('complete',False),('translation',' '),
    ('expires_at','2000-01-01T00:00:00+00:00'),('saved_at','2100-01-01T00:00:00+00:00')])
def test_reuse_validation_rejects_mismatch(field,value):
    c=candidate();c[field]=value
    row=SimpleNamespace(text='Hello world.',stream_id='stream',sentence_id='stream:1',source_revision=2)
    assert validated_legacy_translation(c,row,translation_spec(settings,[]),now()) is None


@pytest.mark.parametrize('field,value',[
    ('model','changed'),('terms',[{'source':'hello','target':'您好'}]),('context','new'),
    ('source_lang','Korean'),('target_lang','English'),('memory',[{'source':'x','target':'y'}])])
def test_reuse_checks_all_translation_configuration(field,value):
    spec=translation_spec(settings,[]);spec[field]=value
    row=SimpleNamespace(text='Hello world.',stream_id='stream',sentence_id='stream:1',source_revision=2)
    assert validated_legacy_translation(candidate(),row,spec,now()) is None


@pytest.mark.asyncio
async def test_mismatch_falls_back_to_one_formal_request_without_token_events(factory,monkeypatch):
    c=candidate();c['text']='not final source';tid,sid=prepare(factory,c)
    calls=[]
    async def model(self,text,**kwargs):
        calls.append(text)
        for _ in range(100):yield '中'
    monkeypatch.setattr('app.providers.aliyun.AliyunProvider.translate_stream',model)
    await tasks.execute_task(tid)
    with factory() as db:
        assert calls==['Hello world.']
        assert db.query(Event).filter_by(type='translation.partial').count()==0
        assert len(db.query(Translation).one().text)==100
        assert db.get(SegmentRevision,sid).latency['translation_reused'] is False
        assert db.get(SegmentRevision,sid).latency['translation_queue_ms']>=0


def test_priority_and_backoff_filter_before_limit(factory,monkeypatch):
    with factory() as db:
        seed(db)
        for i in range(60):
            t=enqueue(db,'alice','index_segment',f'index-{i}',{},session_id='lesson')
            t.status='retry';t.attempts=1;t.updated_at=now()
        normal=enqueue(db,'alice','summarize','summary',{},session_id='lesson')
        urgent=enqueue(db,'alice','translate','urgent',{},session_id='lesson');db.commit()
        assert tasks.pending_task_ids(db)==[urgent.id,normal.id]


@pytest.mark.asyncio
async def test_only_committed_outbox_wakes_worker(factory,monkeypatch):
    wake=asyncio.Event()
    monkeypatch.setattr(translation_dispatch,'worker_loop',asyncio.get_running_loop())
    monkeypatch.setattr(translation_dispatch,'worker_wakeup',wake)
    with factory() as db:
        seed(db)
        enqueue(db,'alice','translate','rolled-back',{},session_id='lesson')
        assert not wake.is_set();db.rollback();await asyncio.sleep(0);assert not wake.is_set()
        assert db.query(Outbox).count()==0
        enqueue(db,'alice','translate','committed',{},session_id='lesson')
        db.commit();await asyncio.sleep(0);assert wake.is_set()
        assert db.query(Outbox).count()==1


@pytest.mark.asyncio
async def test_local_worker_reserves_capacity_without_adding_workers(factory,monkeypatch):
    monkeypatch.setattr(tasks,'expire_audio',lambda:None)
    monkeypatch.setattr(tasks,'recover_abandoned',lambda:None)
    started=[];block=asyncio.Event();translated=asyncio.Event()
    async def execute(tid):
        with factory() as db:
            t=db.get(ProcessingTask,tid);t.status='running';kind=t.kind;db.commit()
        started.append(kind)
        if kind=='translate':translated.set()
        await block.wait()
    monkeypatch.setattr(tasks,'execute_task',execute)
    with factory() as db:
        seed(db)
        for i in range(3):enqueue(db,'alice','index_segment',f'index-{i}',{},session_id='lesson')
        db.commit()
    worker=asyncio.create_task(tasks.local_worker_loop())
    try:
        await asyncio.sleep(.03)
        with factory() as db:enqueue(db,'alice','translate','urgent',{},session_id='lesson');db.commit()
        await asyncio.wait_for(translated.wait(),1)
        assert started==['index_segment','translate']
    finally:
        worker.cancel()
        with contextlib.suppress(asyncio.CancelledError):await worker




def test_celery_priority_and_duplicate_dispatch_bound(factory,monkeypatch):
    calls=[]
    monkeypatch.setattr(tasks.process_task,'apply_async',lambda **kwargs:calls.append(kwargs))
    with factory() as db:
        seed(db)
        background=enqueue(db,'alice','summarize','summary',{},session_id='lesson')
        urgent=enqueue(db,'alice','translate','urgent',{},session_id='lesson');db.commit()
        ids=[urgent.id,background.id]
    tasks.dispatch_outbox();tasks.dispatch_outbox()
    assert [c['args'][0] for c in calls]==ids
    assert [c['priority'] for c in calls]==[0,6]






@pytest.mark.asyncio
async def test_concurrent_delivery_claims_one_paid_translation(factory,monkeypatch):
    tid,_=prepare(factory)
    calls=[]
    async def model(self,text,**kwargs):
        calls.append(text);await asyncio.sleep(.02);yield '正式译文'
    monkeypatch.setattr('app.providers.aliyun.AliyunProvider.translate_stream',model)
    await asyncio.gather(tasks.execute_task(tid),tasks.execute_task(tid))
    assert len(calls)==1
    with factory() as db:assert db.query(Translation).count()==1
