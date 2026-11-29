"""Mock-only pressure/replay and DB measurements. No cloud, keys or user DB.

Run from backend: python tests/benchmark_p414.py --output PATH
Long replay uses a virtual 100ms PCM cadence, never real classroom elapsed time.
"""
import argparse
import asyncio
import hashlib
import json
import math
from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from app.config import Settings
from app.services.audio_diagnostics import AudioRateMonitor, captures
from app.services.audio_pressure import set_optional_deferred
from app.providers.transport import record_pcm_sent, ASRResultQueue
from app.ws import live


def process_rss_bytes():
    """Optional Windows working set; independent from ledger memory accounting."""
    if sys.platform!='win32':return None
    import ctypes
    from ctypes import wintypes
    class Counters(ctypes.Structure):
        _fields_=[('cb',wintypes.DWORD),('PageFaultCount',wintypes.DWORD),
            *[(key,ctypes.c_size_t) for key in ('PeakWorkingSetSize','WorkingSetSize','QuotaPeakPagedPoolUsage',
                'QuotaPagedPoolUsage','QuotaPeakNonPagedPoolUsage','QuotaNonPagedPoolUsage','PagefileUsage','PeakPagefileUsage')]]
    counter=Counters();counter.cb=ctypes.sizeof(counter)
    ok=ctypes.windll.psapi.GetProcessMemoryInfo(ctypes.c_void_p(-1),ctypes.byref(counter),counter.cb)
    return counter.WorkingSetSize if ok else None


def pct(values,q=.95):
    return round(sorted(values)[max(0,math.ceil(len(values)*q)-1)],3) if values else None


async def audio_trial(seconds, *, send_cost=.1, pause=0, optional_contention=False, guarded=True):
    clock=[100.];real_time=live.time;old_settings=live.settings
    live.time=SimpleNamespace(monotonic=lambda:clock[0])
    live.settings=Settings(_env_file=None)
    c=live.LiveCapture(AsyncMock(),'mock','mock');c.stream_id='mock';c.mode='real';c.ready=True;c.started=100
    c.target_language='zh-CN';c.audio_rates=AudioRateMonitor(lambda:clock[0]);c.asr_metrics.on_pcm_sent=c.audio_rates.record
    c.task=asyncio.create_task(asyncio.Event().wait())
    # Isolate policies/accounting from DB and socket time; retain evidence in RAM.
    failures=[]
    async def fail(code,message,diagnostics=None):failures.append((code,diagnostics))
    c.fail=fail;c.gap=AsyncMock();c.stop=AsyncMock()
    expected=hashlib.sha256();sent=hashlib.sha256();outstanding=[];states=[];memory=[];tasks_peak=0
    due=[];next_send=100.;frame_ms=100;sent_bytes=0;optional_deferred=0;rejected=0
    started=time.perf_counter()
    rss_start=process_rss_bytes();rss=[rss_start] if rss_start is not None else []
    try:
        for index in range(int(seconds*10)):
            clock[0]=100+index/10
            # Service sends in order; PCM itself remains in the one existing capture queue.
            while due and due[0][0]<=clock[0]+1e-8:
                _,frame=due.pop(0);sent.update(frame);sent_bytes+=len(frame)
                record_pcm_sent(c.asr_metrics,len(frame),send_cost*1000)
            if c.stopping:break
            frame=(index%65536).to_bytes(2,'little')*1600
            before=c.ledger.accepted
            await c.audio(frame)
            if c.ledger.accepted>before:
                expected.update(frame)
                data=c.queue.get_nowait();c.queued_bytes-=len(data);c.queued_frames-=1
                base=max(next_send,clock[0])
                if index==100:base+=pause
                busy=optional_contention and index<300 and (not guarded or not c.pressure.defer_optional)
                optional_deferred+=int(guarded and optional_contention and c.pressure.defer_optional)
                cost=.15 if busy else send_cost
                next_send=base+cost;due.append((next_send,data))
            else:rejected+=1
            outstanding.append(c.outstanding_bytes()/32)
            memory.append(c.buffer_bytes());tasks_peak=max(tasks_peak,len(asyncio.all_tasks()))
            if index%100==0:
                resident=process_rss_bytes()
                if resident is not None:rss.append(resident)
            if not states or states[-1][1]!=c.pressure.state:states.append([round(clock[0]-100,2),c.pressure.state])
        # Graceful drain of all admitted payload, including the final frame.
        for at,frame in due:
            clock[0]=at;sent.update(frame);sent_bytes+=len(frame);record_pcm_sent(c.asr_metrics,len(frame),send_cost*1000)
        assert expected.digest()==sent.digest() and sent_bytes==c.ledger.accepted
        return dict(equivalent_audio_seconds=seconds,mode='accelerated_virtual_clock_mock',
            admitted_pcm_bytes=c.ledger.accepted,sent_pcm_bytes=sent_bytes,sha256=sent.hexdigest(),
            backlog_p95_ms=pct(outstanding),backlog_peak_ms=max(outstanding),
            accounted_buffer_peak_bytes=max(memory),task_peak=tasks_peak,pressure_transitions=states,
            optional_deferred_samples=optional_deferred,rejected_frames=rejected,
            failures=[{'code':code,'limit_reasons':(sample or {}).get('limit_reasons')} for code,sample in failures],
            drain_virtual_ms=round(max(0,next_send-(100+(len(outstanding)-1)/10))*1000,2),
            wall_seconds=round(time.perf_counter()-started,3),
            official_sources=None,translation_tasks=None,process_rss_start_bytes=rss_start,
            process_rss_peak_bytes=max(rss) if rss else None,process_rss_end_bytes=process_rss_bytes())
    finally:
        c.task.cancel();await asyncio.gather(c.task,return_exceptions=True)
        captures.discard(c);set_optional_deferred(c.session_id,c.stream_id,False)
        live.time=real_time;live.settings=old_settings


async def database_trial(kind):
    from sqlalchemy import create_engine,event,text
    from sqlalchemy.orm import sessionmaker
    from app.db import Base
    from app.models import User,Session,RecognitionStream,SegmentRevision,ProcessingTask
    with tempfile.TemporaryDirectory(prefix='classbridge-p414-') as tmp:
        engine=create_engine('sqlite:///'+str(Path(tmp)/'fixture.db'),connect_args={'check_same_thread':False})
        @event.listens_for(engine,'connect')
        def pragmas(conn,_):
            conn.execute('PRAGMA journal_mode=WAL');conn.execute('PRAGMA busy_timeout=10000')
        Base.metadata.create_all(engine);factory=sessionmaker(engine,expire_on_commit=False)
        owners=2 if kind=='dual_sessions' else 1
        with factory() as db:
            db.add(User(id='mock',username='mock',password_hash='mock'))
            for i in range(owners):
                db.add(Session(id=f's{i}',user_id='mock',title='synthetic',mode='real',active_stream_id=f'r{i}'))
                db.add(RecognitionStream(id=f'r{i}',session_id=f's{i}',mode='real'))
            db.commit()
        sql_count=[0];sql_ms=[];dispatch=[];connection=[];transaction=[]
        @event.listens_for(engine,'before_cursor_execute')
        def before(conn,cursor,statement,parameters,ctx,many):
            ctx.probe_at=time.perf_counter()
            if statement.lstrip().upper().startswith('SELECT'):
                sql_count[0]+=1
                if kind=='slow_database':time.sleep(.02)
        @event.listens_for(engine,'after_cursor_execute')
        def after(conn,cursor,statement,parameters,ctx,many):sql_ms.append((time.perf_counter()-ctx.probe_at)*1000)
        def measured_factory():
            db=factory();at=time.perf_counter();db.connection();connection.append((time.perf_counter()-at)*1000)
            commit=db.commit
            def measured_commit():
                at=time.perf_counter()
                try:return commit()
                finally:transaction.append((time.perf_counter()-at)*1000)
            db.commit=measured_commit
            return db
        old_db,old_block,old_settings=live.SessionLocal,live.blocking_call,live.settings
        async def measured_block(fn,*args):
            queued=time.perf_counter()
            def run():dispatch.append((time.perf_counter()-queued)*1000);return fn(*args)
            return await old_block(run)
        live.SessionLocal=measured_factory;live.blocking_call=measured_block;live.settings=Settings(_env_file=None)
        caps=[];latencies=[];consume_times=[];backlog=[];queue_metrics=[];done=asyncio.Event()
        async def writer():
            while not done.is_set():
                def write():
                    with engine.begin() as conn:
                        conn.execute(text("UPDATE sessions SET title='synthetic' WHERE id='s0'"))
                        time.sleep(.04 if kind=='sqlite_write_contention' else .005)
                await asyncio.to_thread(write);await asyncio.sleep(.002)
        background=asyncio.create_task(writer()) if kind in ('sqlite_write_contention','background_worker') else None
        async def session_trial(i):
            c=live.LiveCapture(AsyncMock(),f's{i}','mock');caps.append(c)
            c.mode='real';c.stream_id=f'r{i}';c.ready=True;c.started=time.monotonic();c.target_language='zh-CN'
            c.ensure_preview=lambda:None;c.update_legacy=lambda *args:None
            q=ASRResultQueue(c.asr_metrics);queue_metrics.append(c.asr_metrics)
            stamps={}
            async def consume():
                while True:
                    item=await q.get()
                    if item.get('type')=='done':return
                    at=time.perf_counter();await c.consume(item);consume_times.append((time.perf_counter()-at)*1000)
                    latencies.append((time.perf_counter()-stamps[id(item)])*1000)
            async def sender():
                index=0
                async for frame in c.audio_iter():
                    record_pcm_sent(c.asr_metrics,len(frame),0)
                    item=dict(sentence_id=str(index//11),text=f'Synthetic classroom RAG {index}',
                        start_ms=index//11*220,end_ms=index*20+20,final=index%11==10)
                    stamps[id(item)]=time.perf_counter();await q.put(item);index+=1
                await q.put({'type':'done'})
            c.task=asyncio.create_task(sender());consumer=asyncio.create_task(consume())
            for j in range(132):
                await c.audio(j.to_bytes(2,'little')*320);backlog.append(c.outstanding_bytes()/32)
                await asyncio.sleep(.001)
            c.signal_stop();await c.task;await consumer
            assert c.outstanding_bytes()==0
        try:
            at=time.perf_counter();await asyncio.gather(*(session_trial(i) for i in range(owners)))
            with factory() as db:finals=db.query(SegmentRevision).count();tasks=db.query(ProcessingTask).count()
            return dict(scenario=kind,sessions=owners,wall_ms=round((time.perf_counter()-at)*1000,2),
                sql_select_count=sql_count[0],sql_statement_p95_ms=pct(sql_ms),
                connection_checkout_p95_ms=pct(connection),executor_dispatch_p95_ms=pct(dispatch),
                commit_p95_ms=pct(transaction),result_queue_peak=max(m.get('asr_result_queue_peak',0) for m in queue_metrics),
                result_queue_blocked_ms=round(sum(m.get('asr_result_queue_blocked_ms',0) for m in queue_metrics),2),
                result_queue_wait_p95_ms=max(m.get('asr_result_queue_wait_p95_ms') or 0 for m in queue_metrics),
                consumer_processing_p95_ms=pct(consume_times),
                partials_received=sum(m.get('asr_partial_received',0) for m in queue_metrics),
                partials_consumed=sum(m.get('asr_partial_consumed',0) for m in queue_metrics),
                partials_coalesced=sum(m.get('asr_partial_coalesced',0) for m in queue_metrics),
                finals_received=sum(m.get('asr_final_received',0) for m in queue_metrics),
                finals_committed=sum(m.get('asr_final_committed',0) for m in queue_metrics),
                backlog_peak_ms=max(backlog),result_created_to_consume_complete_p95_ms=pct(latencies),
                formal_sources=finals,durable_tasks=tasks,paid_calls=0,
                note='Coupled mock sender/ASR-result producer; background worker fixture writes SQL only.')
        finally:
            done.set()
            if background:await background
            live.SessionLocal=old_db;live.blocking_call=old_block;live.settings=old_settings
            for c in caps:captures.discard(c);set_optional_deferred(c.session_id,c.stream_id,False)
            engine.dispose()


async def main():
    parser=argparse.ArgumentParser();parser.add_argument('--output',required=True);args=parser.parse_args()
    report={'kind':'synthetic Mock, no real-time/cloud acceptance','audio':{},'database':[]}
    for minutes in (5,30,60,105):report['audio'][f'{minutes}min']=await audio_trial(minutes*60)
    for pause in (1,3,5):report['audio'][f'pause_{pause}s']=await audio_trial(60,pause=pause,send_cost=.02)
    report['audio']['sustained_slow']=await audio_trial(60,send_cost=.15)
    for guarded in (False,True):
        report['audio'][f'local_contention_guarded_{guarded}']=await audio_trial(60,send_cost=.08,optional_contention=True,guarded=guarded)
    for kind in ('normal','slow_database','sqlite_write_contention','dual_sessions','background_worker'):
        report['database'].append(await database_trial(kind))
    Path(args.output).write_text(json.dumps(report,indent=2),encoding='utf-8')
    print(json.dumps(report,indent=2))


if __name__=='__main__':asyncio.run(main())
