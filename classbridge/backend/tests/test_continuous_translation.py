import asyncio
import pytest
from app.config import settings
from app.models import ProcessingTask, Event, SegmentRevision, Translation
from app.workers.tasks import execute_task
from test_core import factory


@pytest.mark.asyncio
async def test_fallback_timeout_never_saves_partial_or_retries(factory,monkeypatch):
    from app.providers.aliyun import AliyunProvider
    from test_translation_scheduling import prepare
    tid,_=prepare(factory);calls=[];closed=[]
    monkeypatch.setattr(settings,'model_timeout_seconds',.03)
    async def mt(self,text,**kwargs):
        calls.append(text)
        try:yield '部分';await asyncio.Event().wait()
        finally:closed.append(True)
    monkeypatch.setattr(AliyunProvider,'translate_stream',mt)
    await execute_task(tid);await execute_task(tid)
    with factory() as db:
        assert db.get(ProcessingTask,tid).status=='failed'
        assert db.query(Event).filter_by(type='processing.failed').one().payload['code']=='timeout'
        assert db.query(SegmentRevision).count()==1 and db.query(Translation).count()==0
        assert db.query(Event).filter_by(type='translation.final').count()==0
    assert len(calls)==1 and closed==[True]
