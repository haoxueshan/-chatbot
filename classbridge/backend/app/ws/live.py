import asyncio
import array
import contextlib
import json
import logging
import math
import sys
import time
import wave
from collections import deque
from pathlib import Path
from datetime import datetime, timedelta, timezone
from fastapi import APIRouter, WebSocket, WebSocketDisconnect, HTTPException
from anyio import CancelScope
from app.api.auth import authenticate_cookie, COOKIE_NAME
from app.config import settings
from app.db import SessionLocal
from app.providers.transport import blocking_call, PCM_BYTES_PER_MS, CaptureTransportMetrics
from app.services.audio_diagnostics import captures, process_buffer_bytes, buffering_state, loop_health, recognition_progress, AudioRateMonitor
from app.services.audio_flow import AudioByteLedger
from app.services.audio_pressure import AudioPressurePolicy, pressure_reasons, set_optional_deferred
from app.services.audio_diagnostics import failure_snapshot
from app.models import Session, RecognitionStream, Event, AudioAsset, User, ProcessingTask, SegmentRevision, uid
from app.services.events import emit, save_final, enqueue, save_interrupted, latest_segments
from app.services.timing import captured_duration_ms
from app.services.retired_tasks import RETIRED_EVENT_TYPE

router=APIRouter()
logger=logging.getLogger('classbridge.ws')
connections={}
_start_admission_lock=asyncio.Lock()
_start_reservations=set()

DEMO_SENTENCES=[
 ('오늘은 인공지능과 검색 증강 생성, RAG에 대해 배워 보겠습니다.', '今天我们学习人工智能与检索增强生成，也就是 RAG。'),
 ('A language model generates an answer from its learned patterns. Retrieval gives it evidence from our own documents.', '语言模型根据学到的模式生成回答；检索则为它提供来自我们自己资料的证据。'),
 ('벡터 검색은 단어가 같지 않아도 의미가 비슷한 내용을 찾습니다.', '向量检索可以找到含义相近的内容，即使使用的词语并不相同。'),
 ('Hybrid search combines keyword matching with semantic similarity. We rerank the candidates before answering.', '混合检索结合关键词匹配与语义相似度，在回答之前还会对候选证据重新排序。'),
 ('답변에는 출처가 필요합니다. 문서 페이지와 수업의 타임스탬프를 확인하세요.', '回答需要附上来源，请核对文档页码与课堂时间戳。'),
 ('For next class, compare keyword search and vector search on the same question. The deadline is next Tuesday.', '下次课请比较同一问题的关键词检索与向量检索，截止时间原话为“下周二”，具体日期待确认。'),
]


class LiveCapture:
    def __init__(self,ws,session_id,user_id):
        self.ws=ws;self.session_id=session_id;self.user_id=user_id
        self.queue=asyncio.Queue(maxsize=4096)
        self.stream_id=None;self.mode=None;self.offset=0;self.started=0;self.task=None
        self.stopping=False;self.reset_source_state();self.translation_tasks={}
        self.last_translation={};self.audio_file=None;self.audio_path=None;self.audio_id=None;self.audio_bytes=0
        self.legacy_inputs={}
        self.final_translations={}
        self.translation_metrics=dict.fromkeys(('asr_partial_events','asr_final_events','translation_preview_requests',
            'translation_preview_completed','translation_preview_cancelled','translation_preview_failed','duplicate_mt_suppressed'),0)
        self.send_lock=asyncio.Lock()
        self.last_backlog_check=0;self.capture_ended=None;self.queued_bytes=0
        self.ready=False;self.request_id=None;self.captured_before=0
        self.audio_rates=AudioRateMonitor()
        self.asr_metrics=CaptureTransportMetrics(self.audio_rates.record,self.input_finished);self.failure_reported=False
        self.asr_provider=None;self.asr_snapshot=None;self.effective_asr=None
        self.asr_language_mode='auto'
        self.asr_acoustic_profile='far'
        self.asr_enhancement={}
        self.ledger=AudioByteLedger();self.last_audio_at=None;self.level_window=deque(maxlen=50)
        self.preview=None
        self.target_language=None
        self.audio_queue_peak=0
        self.delivery=None;self.delivery_pending={};self.delivery_wakeup=asyncio.Event();self.delivery_failed=None
        self.archive_queue=deque();self.archive_bytes=0
        self.preview_terms=None
        self.dispatch_started=asyncio.Event()
        self.ready_transition=None
        self.prepared_start=None
        self.database_lock=asyncio.Lock()
        self.queued_frames=0
        self.subtitle_send_wait_ms=0;self.pending_processing_tasks=0
        self.audio_runtime=settings.audio_runtime()
        self.buffers_released=False;self.stop_announced=False
        self.finalization_phase=None
        self.first_failure_code=None
        self.first_failure_details=None;self.storage_failure_details=None
        self.pressure=AudioPressurePolicy();self.pressure_reason=['unknown']
        self.pressure_checked_at=0;self.health_wakeup=asyncio.Event()
        self.archive_state='DISABLED'
        self.db_samples=deque(maxlen=120)
        self.lookup_samples=deque(maxlen=120)
        self.source_commit_active=False
        self.confirmed_missing_pcm_bytes=0
        self.archived_pcm_bytes=0

    @property
    def received_audio_ms(self):
        # Historical name: duration of accepted PCM, excluding rejected payloads.
        return self.ledger.accepted/PCM_BYTES_PER_MS

    @received_audio_ms.setter
    def received_audio_ms(self,value):
        self.ledger.accepted=round(value*PCM_BYTES_PER_MS)

    @property
    def rejected_pcm_bytes(self):
        return self.ledger.rejected

    def sent_bytes(self):
        if 'upstream_sent_pcm_bytes' in self.asr_metrics:
            return self.asr_metrics['upstream_sent_pcm_bytes']
        # Older adapters and injected test transports expose only the ms counter.
        return round(self.asr_metrics.get('sent_audio_ms',0)*PCM_BYTES_PER_MS)

    def outstanding_bytes(self):
        return self.ledger.outstanding(self.sent_bytes())

    def buffer_bytes(self):
        if self.buffers_released:return 0
        # Conservative allowance for contiguous batch/archive copies and queue nodes.
        return 2*(self.outstanding_bytes()+self.archive_bytes)+(self.queued_frames+len(self.archive_queue))*128+(65536 if self.audio_id else 0)

    async def write_database(self,function):
        # Preserve per-capture transaction ordering, including SQLite, while
        # the actual Session is created and closed entirely in the worker.
        queued=time.monotonic()
        async with self.database_lock:
            self.asr_metrics['capture_db_lock_wait_ms']=round((time.monotonic()-queued)*1000,2)
            started=time.monotonic()
            try:return await blocking_call(function)
            finally:
                # Includes executor dispatch/connection/SQL; not model inference.
                elapsed=(time.monotonic()-started)*1000
                self.db_samples.append(elapsed)
                self.asr_metrics['capture_db_operation_ms']=round(elapsed,2)
                ordered=sorted(self.db_samples)
                self.asr_metrics['capture_db_operation_p95_ms']=round(ordered[math.ceil(.95*len(ordered))-1],2)

    def observe_pressure(self, sample=None, *, rejected=False):
        stamp=time.monotonic()
        if sample is None:
            if not rejected and stamp-self.pressure_checked_at<.1:return
            sample={**self.audio_rates.snapshot(outstanding_bytes=self.outstanding_bytes(),
                capacity_bytes=self.audio_runtime['server_queue_max_ms']*PCM_BYTES_PER_MS),
                **self.asr_metrics,**loop_health.snapshot(),
                'archive_queue_ms':self.archive_bytes/PCM_BYTES_PER_MS,
                'current_send_wait_ms':(stamp-self.asr_metrics['send_started_monotonic'])*1000 if self.asr_metrics.get('send_started_monotonic') else 0}
        self.pressure_checked_at=stamp
        changed=self.pressure.observe(sample,self.audio_runtime,stamp,rejected=rejected)
        self.pressure_reason=pressure_reasons({**self.audio_runtime,**sample})
        set_optional_deferred(self.session_id,self.stream_id,self.pressure.defer_optional,owner=self)
        if self.preview:self.preview.admission_interval_seconds=self.pressure.preview_interval_seconds
        if changed:self.health_wakeup.set()

    def enter_phase(self, phase):
        self.finalization_phase=phase
        self.health_wakeup.set()

    def input_finished(self):
        if self.stopping:self.enter_phase('PROVIDER_FINISH')

    def capture_language(self):
        if self.target_language is None:
            from app.services.translation_languages import target_code
            with SessionLocal() as db:
                row=db.get(Session,self.session_id)
                self.target_language=target_code(row.target_language) if row else 'zh-CN'
        return self.target_language

    def ensure_preview(self):
        if not settings.incremental_translation_enabled or self.mode!='real':return None
        if self.preview is None:
            from app.providers.aliyun import AliyunProvider
            from app.services.incremental_translation import IncrementalTranslator, translation_spec
            terms=self.preview_terms
            if terms is None:
                with SessionLocal() as db:
                    user=db.get(User,self.user_id)
                    terms=(user.settings or {}).get('terms',[]) if user else []
            self.preview=IncrementalTranslator(settings,self.stream_id,translation_spec(settings,terms,self.capture_language()),
                AliyunProvider(),self.publish_preview)
        return self.preview

    async def publish_preview(self,sid,revision,start,end,translated,metadata):
        if self.current_revisions.get(sid)!=revision:return
        if self.stopping and sid in self.finalized:return # drain MT to durable snapshot even after browser stop
        first_at=metadata.pop('preview_first_at')
        latency={key:metadata.pop(key) for key in ('preview_model_first_ms','preview_model_final_ms')}
        latency['preview_first_ms']=max(0,int((first_at-self.started)*1000)-(start-self.offset))
        latency['preview_clock']='server_estimate_from_source_audio_start'
        await self.transient('translation.partial',sentence_id=sid,source_revision=revision,translation_revision=revision,
            start_ms=start,end_ms=end,translation=translated,status='partial',latency=latency,**metadata)

    async def preview_loop(self):
        while True:
            await asyncio.sleep(.1)
            if self.preview and not self.stopping:self.preview.tick()
            elif not self.stopping and not settings.incremental_translation_enabled:self.tick_legacy()

    async def send(self,payload):
        async def locked_send():
            async with self.send_lock:await self.ws.send_json(payload)
        # Include lock acquisition in the deadline, not only the socket write.
        stamp=time.monotonic()
        try:await asyncio.wait_for(locked_send(),timeout=10)
        finally:self.subtitle_send_wait_ms=round((time.monotonic()-stamp)*1000,2)

    async def send_persisted(self,payload):
        # DB commit may be observed by publisher before its worker returns to
        # mark_ready(). Browser-visible readiness must follow loop installation.
        if payload.get('ready') and payload.get('stream_id')==self.stream_id and self.ready_transition is not None:
            await self.ready_transition.wait()
            if not self.ready or self.stopping:return
        await self.send(payload)

    async def transient(self,event_type,**fields):
        payload={'type':event_type,'event_id':uid(),'event_seq':0,'session_id':self.session_id,
          'stream_id':self.stream_id,'mode':self.mode,'target_language':self.capture_language(),**fields}
        if self.delivery is not None and event_type in ('transcript.partial','translation.partial','capture.health'):
            # Full replaceable UI snapshots only. Source revisions/unconfirmed
            # recovery are already maintained independently by consume().
            key=(event_type,fields.get('sentence_id'))
            if key not in self.delivery_pending and len(self.delivery_pending)>=401:
                from app.providers.errors import ProviderError
                self.delivery_failed=ProviderError('subtitle_backlog','字幕接收积压，已停止采集；原文仍按版本保存。')
            elif not self.delivery_failed:self.delivery_pending[key]=payload
            self.delivery_wakeup.set()
        else:await self.send(payload)

    async def deliver_previews(self):
        from app.providers.errors import ProviderError
        try:
            while True:
                await self.delivery_wakeup.wait()
                if self.delivery_failed:raise self.delivery_failed
                while self.delivery_pending:
                    key=('capture.health',None) if ('capture.health',None) in self.delivery_pending else next(iter(self.delivery_pending))
                    await self.send(self.delivery_pending.pop(key))
                    if self.delivery_failed:raise self.delivery_failed
                self.delivery_wakeup.clear()
        except asyncio.CancelledError:raise
        except Exception as exc:
            self.delivery_failed=exc if isinstance(exc,ProviderError) else ProviderError('subtitle_delivery_failed','字幕连接发送失败，已停止采集；已保存原文保留。')
            raise self.delivery_failed from exc

    def signal_stop(self):
        if not self.stopping:
            self.stopping=True;self.capture_ended=time.monotonic()
            self.enter_phase('AUDIO_DRAIN')
            # If full, audio_iter sees stopping after the last queued frame.
            if not self.queue.full():self.queue.put_nowait(None)

    async def maintain_capture(self):
        while True:
            await asyncio.sleep(1)
            if not self.ready or self.stopping:continue
            def check():
                with SessionLocal() as db:
                    row=db.get(Session,self.session_id)
                    allowed=bool(row and row.user_id==self.user_id and row.active_stream_id==self.stream_id and row.status=='recording')
                    pending=db.query(ProcessingTask).filter(ProcessingTask.session_id==self.session_id,ProcessingTask.status.in_(['pending','retry','running'])).count()
                    return allowed,pending
            allowed,pending=await blocking_call(check)
            if self.stopping:continue
            self.pending_processing_tasks=pending
            from app.providers.errors import ProviderError
            if not allowed:raise ProviderError('capture_state_changed','会话已停止或采集权限状态发生变化。')
            if pending>=settings.processing_backlog_hard_limit:
                self.signal_stop()
                raise ProviderError('processing_capacity_exceeded','后台持久化任务达到硬容量上限，已安全停止；已有任务保留。')

    async def archive_audio(self):
        while True:
            await asyncio.sleep(.1)
            await self.flush_archive()

    async def flush_archive(self):
        if not self.archive_queue:return
        # One serialized disk batch, bounded by the configured archive budget. Bytes in flight still
        # count against the archive budget until write completion.
        batch=b''.join(self.archive_queue);self.archive_queue.clear()
        written=False
        def write():
            nonlocal written
            self.audio_file.writeframesraw(batch);written=True
        try:await blocking_call(write)
        except Exception as exc:
            from app.providers.errors import ProviderError
            self.archive_state='FAILED';self.health_wakeup.set()
            raise ProviderError('audio_storage_failed','保留音频写入失败，不能保证音频文件完整。') from exc
        finally:
            if written:self.archive_bytes-=len(batch);self.audio_bytes+=len(batch)

    async def start(self,request_id=None):
        if self.task and not self.task.done():
            await self.transient('processing.failed',request_id=request_id,code='already_recording',message='录音已经开始');return

        # Reserve a process-wide start slot before entering the blocking
        # preparation transaction.  ``self.task`` is created only after that
        # transaction returns, so checking connections/tasks alone leaves a
        # race where several captures can all pass the concurrency limit.
        async with _start_admission_lock:
            active=sum(1 for item in connections.values()
                       if item.task and not item.task.done())
            if id(self) in _start_reservations:
                rejection={'code':'already_recording','message':'录音正在准备中'}
            elif active+len(_start_reservations)>=2:
                rejection={'code':'concurrency_limit','message':'同时采集的会话已达应用上限，请先停止另一会话'}
            else:
                _start_reservations.add(id(self))
                rejection=None
        if rejection is not None:
            await self.transient('processing.failed',request_id=request_id,**rejection)
            return

        previous_stream_id=self.stream_id
        self.prepared_start=None
        try:
            try:
                rejection=await blocking_call(self._prepare_start,request_id)
            except asyncio.CancelledError:
                # blocking_call waits for its worker before propagating cancellation.
                # Only this attempt's newly allocated stream can need compensation.
                if self.prepared_start is not None:self._install_prepared_start()
                if self.stream_id and self.stream_id!=previous_stream_id:
                    await blocking_call(self._cancel_prepared_start,self.stream_id,request_id)
                raise
            if rejection is None:
                self._install_prepared_start()
                self.dispatch_started.clear()
                self.ready_transition=None
                self.task=asyncio.create_task(self.run())
        finally:
            # Reservations are event-loop owned. No suspension between installing
            # the task (or finishing compensation) and releasing its reservation.
            _start_reservations.discard(id(self))
        if rejection is not None:
            await self.transient('processing.failed',request_id=request_id,**rejection)
            return
        # Wait only for local dispatch, never for the paid upstream handshake.
        await self.dispatch_started.wait()
        # Immediate handshakes may have entered mark_ready before dispatch
        # yields back here. Join only that local transaction, never a future
        # provider callback (slow handshakes must remain cancellable).
        transition=self.ready_transition
        if transition is not None:await transition.wait()

    def _cancel_prepared_start(self,stream_id,request_id):
        """Undo a committed preparation that never dispatched a provider."""
        with SessionLocal() as db:
            # Conditional writes also protect against a different process taking
            # ownership between cancellation and this worker obtaining a connection.
            owned=db.query(Session).filter_by(id=self.session_id,user_id=self.user_id,
                active_stream_id=stream_id,status='preparing').update(
                {'active_stream_id':None,'status':'stopped'},synchronize_session=False)
            if not owned:return
            cancelled=db.query(RecognitionStream).filter_by(id=stream_id,session_id=self.session_id,
                status='preparing').update({'status':'cancelled','ended_ms':RecognitionStream.offset_ms},
                synchronize_session=False)
            if not cancelled:return  # closing the uncommitted transaction rolls back both writes
            emit(db,db.get(Session,self.session_id),'session.state',state='stopped',status='stopped',
                 stream_id=stream_id,request_id=request_id,message='已取消准备，未开始采集')
            db.commit()

    def _prepare_start(self,request_id):
        """Worker-owned DB preparation; only the handoff container crosses threads."""
        with SessionLocal() as db:
            from app.services.asr_profiles import lock_owner,select
            from app.providers.asr.factory import create_asr_provider
            lock_owner(db,self.user_id)
            row=db.get(Session,self.session_id)
            if row.status in ('preparing','recording','processing'):
                return {'code':'session_active','message':'会话正在另一连接中录音'}
            if db.query(ProcessingTask).filter(ProcessingTask.session_id==row.id,ProcessingTask.kind=='reprocess',ProcessingTask.status.in_(['pending','retry','running'])).first():
                return {'code':'post_processing_active','message':'会后音频整理尚未完成，请等待处理结束后继续录音'}
            provider=None;snapshot=None;effective=None;preferences={}
            if row.mode=='real':
                from app.providers.errors import ProviderError
                try:
                    profile,snapshot=select(db,db.get(User,self.user_id),row.asr_profile_id)
                    from app.services.asr_config_resolver import resolve_effective_asr_config
                    preferences=(db.get(User,self.user_id).settings or {})
                    effective=resolve_effective_asr_config(settings,snapshot,preferences)
                    snapshot={**snapshot,'effective':effective.public_snapshot()}
                    provider=create_asr_provider(snapshot=snapshot,effective=effective)
                    provider.ensure_configured()
                    row.asr_profile_id=profile.id;row.asr_snapshot=snapshot
                except (ProviderError,HTTPException) as exc:
                    return exc.detail if isinstance(exc,HTTPException) else {'code':exc.code,'message':exc.message}
            captured_before=captured_duration_ms(db,row.id)
            if captured_before>=settings.capture_max_seconds*1000:
                return {'code':'application_duration_limit','message':'此会话已达到105分钟应用限制，请创建新会话'}
            stream_id=uid()
            prepared=dict(stream_id=stream_id,mode=row.mode,offset=row.duration_ms,request_id=request_id,
                target_language=row.target_language,captured_before=captured_before,asr_provider=provider,
                asr_snapshot=snapshot,effective_asr=effective,capture_preferences=dict(preferences))
            stream=RecognitionStream(id=stream_id,session_id=row.id,status='preparing',offset_ms=row.duration_ms,mode=row.mode,asr_snapshot=snapshot)
            db.add(stream);db.flush();row.active_stream_id=stream_id;row.status='preparing'
            emit(db,row,'session.state',state='preparing',status='preparing',request_id=request_id,
                 message='正在准备识别服务，请稍候再说话')
            db.commit()
            self.prepared_start=prepared

    def _install_prepared_start(self):
        prepared=self.prepared_start
        if prepared is None:raise RuntimeError('Missing committed capture preparation')
        for key,value in prepared.items():setattr(self,key,value)
        self.prepared_start=None
        self.started=0;self.stopping=False;self.ready=False
        self.audio_rates=AudioRateMonitor()
        self.asr_metrics=CaptureTransportMetrics(self.audio_rates.record,self.input_finished);self.failure_reported=False
        self.audio_runtime=settings.audio_runtime();self.ledger=AudioByteLedger();self.buffers_released=False
        self.stop_announced=False;self.first_failure_code=None
        self.first_failure_details=None;self.storage_failure_details=None
        self.pressure=AudioPressurePolicy();self.pressure_reason=['unknown'];self.pressure_checked_at=0
        self.health_wakeup.clear();self.archive_state='DISABLED';self.db_samples.clear();self.lookup_samples.clear()
        self.finalization_phase=None
        self.source_commit_active=False
        self.confirmed_missing_pcm_bytes=0
        self.archived_pcm_bytes=0
        self.subtitle_send_wait_ms=0;self.pending_processing_tasks=0
        self.last_audio_at=None;self.level_window.clear()
        self.preview=None
        self.capture_ended=None;self.last_backlog_check=0
        self.queue=asyncio.Queue(maxsize=4096)
        self.queued_bytes=0;self.queued_frames=0;self.audio_queue_peak=0
        self.archive_queue.clear();self.archive_bytes=0
        self.delivery_pending.clear();self.delivery_failed=None;self.preview_terms=None
        self.reset_source_state();self.last_translation={}
        self.legacy_inputs.clear()
        self.translation_metrics=dict.fromkeys(self.translation_metrics,0)
        self.audio_id=None;self.audio_bytes=0

    async def mark_ready(self):
        if self.stopping:raise asyncio.CancelledError()

        prepared={}
        def persist_ready():
            offset=self.offset
            with SessionLocal() as db:
                row=db.get(Session,self.session_id)
                if not row or row.active_stream_id!=self.stream_id:raise asyncio.CancelledError()
                if self.mode=='real':
                    first=db.query(RecognitionStream).filter(RecognitionStream.session_id==row.id,
                        RecognitionStream.ended_ms>RecognitionStream.offset_ms).order_by(RecognitionStream.created_at).first()
                    if first:
                        origin=first.created_at.replace(tzinfo=timezone.utc) if first.created_at.tzinfo is None else first.created_at
                        offset=max(row.duration_ms,int((datetime.now(timezone.utc)-origin).total_seconds()*1000))
                        if offset>row.duration_ms+500:
                            emit(db,row,'capture.gap',stream_id=self.stream_id,start_ms=row.duration_ms,end_ms=offset,
                                 gap_kind='user_paused',incident_id=f'{self.stream_id}:pause',reason_code='between_captures',
                                 duration_ms=offset-row.duration_ms,status='gap',message='两次采集之间的暂停或断线时段没有音频')
                prepared["started"]=time.monotonic()
                prepared["offset"]=offset
                stream=db.get(RecognitionStream,self.stream_id)
                stream.status='active';stream.offset_ms=offset;stream.created_at=datetime.now(timezone.utc)
                row.status='recording';row.duration_ms=offset
                emit(db,row,'session.state',state='recording',status='recording',ready=True,request_id=self.request_id,
                     audio_runtime=self.audio_runtime,
                     offset_ms=offset,captured_ms=self.captured_before,asr_language_mode=self.asr_language_mode,asr_acoustic_profile=self.asr_acoustic_profile,asr_enhancement=self.asr_enhancement,
                     **({'asr_provider':self.asr_snapshot['provider'],'asr_model':self.asr_snapshot['model_id'],
                         'asr_effective_language_hints':list(self.effective_asr.language_hints if self.effective_asr else self.asr_snapshot['language_hints'] or [])} if self.asr_snapshot else {}),
                     message='模拟演示，不调用付费 API' if self.mode=='demo' else '识别服务已就绪，可以开始说话')
                if row.retain_audio and self.mode=='real':
                    temp=Path(settings.data_dir)/'audio-temp';temp.mkdir(parents=True,exist_ok=True)
                    prepared['audio_path']=temp/(self.stream_id+'.wav')
                    audio_file=wave.open(str(prepared['audio_path']),'wb')
                    prepared['audio_file']=audio_file
                    audio_file.setnchannels(1);audio_file.setsampwidth(2);audio_file.setframerate(16000)
                    asset=AudioAsset(id=uid(),session_id=row.id,stream_id=self.stream_id,storage_key=f'audio/{row.id}/{self.stream_id}.wav',offset_ms=offset,expires_at=datetime.now(timezone.utc)+timedelta(days=settings.audio_retention_days))
                    db.add(asset);prepared['audio_id']=asset.id
                db.commit()

        transition=self.ready_transition=asyncio.Event()
        try:
            await blocking_call(persist_ready)
            if self.stopping:raise asyncio.CancelledError()
            self.offset=prepared['offset'];self.started=prepared['started']
            self.ready=True
            self.health_wakeup.set()
        finally:
            # Joined worker resources are installed on the loop before cleanup.
            for key in ('audio_path','audio_file','audio_id'):
                if key in prepared:setattr(self,key,prepared[key])
            if self.audio_file:self.archive_state='WRITING'
            transition.set()

    async def audio(self,data):
        self.audio_rates.record(received=len(data))
        if not self.task or self.task.done() or self.stopping or self.mode!='real':
            self.ledger.reject(len(data))
            return
        if not self.ready:
            self.ledger.reject(len(data))
            await self.fail('capture_not_ready','识别服务尚未就绪，请刷新页面后重新开始，等待准备完成再说话')
            await self.stop();return
        if not data or len(data)>32000 or len(data)%2:
            self.ledger.reject(len(data))
            await self.fail('audio_format','音频必须为 16 kHz 单声道 PCM16LE，单帧不超过一秒');await self.stop();return
        captures.add(self)
        frame_bytes=len(data)
        growth=(2*frame_bytes+128)*(2 if self.audio_file else 1)
        projected=self.buffer_bytes()+growth
        process_projected=process_buffer_bytes()+growth
        outstanding=self.outstanding_bytes()
        server_max=self.audio_runtime['server_queue_max_ms']
        archive_max=self.audio_runtime['archive_queue_max_ms']
        # Keep the existing public error precedence: memory, recognition, archive.
        reasons=[]
        if projected>settings.audio_max_total_buffer_bytes:reasons.append('session_memory_limit')
        if process_projected>settings.audio_process_max_buffer_bytes:reasons.append('process_memory_limit')
        if outstanding+frame_bytes>server_max*PCM_BYTES_PER_MS:reasons.append('audio_duration_limit')
        if self.queue.full():reasons.append('audio_queue_node_limit')
        if self.audio_file:
            if self.archive_bytes+frame_bytes>archive_max*PCM_BYTES_PER_MS:reasons.append('archive_duration_limit')
            if len(self.archive_queue)>=4096:reasons.append('archive_queue_node_limit')
        if reasons:
            primary=reasons[0]
            archive=primary.startswith('archive_')
            code='audio_storage_backlog' if archive else 'audio_memory_limit' if primary.endswith('memory_limit') else 'audio_backlog'
            self.ledger.reject(frame_bytes)
            self.confirmed_missing_pcm_bytes+=frame_bytes
            snapshot={
                **self.diagnostics(), 'first_failure_code':code,
                'limit_reason':primary, 'limit_reasons':reasons, 'frame_bytes':frame_bytes,
                'outstanding_audio_ms':outstanding/PCM_BYTES_PER_MS, 'server_queue_max_ms':server_max,
                'queue_node_limit':self.queue.maxsize, 'archive_queue_nodes':len(self.archive_queue),
                'archive_queue_node_limit':4096, 'archive_queue_max_ms':archive_max,
                'session_projected_buffer_bytes':projected, 'process_projected_buffer_bytes':process_projected,
                'session_buffer_limit_bytes':settings.audio_max_total_buffer_bytes,
                'process_buffer_limit_bytes':settings.audio_process_max_buffer_bytes,
                'asr_model':(self.asr_snapshot or {}).get('model_id'),
            }
            self.signal_stop()  # No await between the admission decision and closing ingress.
            self.observe_pressure(snapshot,rejected=True)
            snapshot.update(pressure_state=self.pressure.state,pressure_reason=self.pressure_reason)
            message='保留音频写入达到容量上限，已停止采集。' if archive else '音频缓冲达到容量上限，已停止接收新音频；正在处理已接收音频。'
            await self.fail(code,message,snapshot)
            await self.gap('音频保存队列已满，当前帧未接收' if archive else '音频缓冲达到上限，当前帧未被接收',
                           frame_bytes/PCM_BYTES_PER_MS,kind='audio_missing',
                           reason_code='archive_admission_rejected' if archive else 'admission_rejected')
            await self.stop();return
        if self.audio_file:
            self.archive_queue.append(data);self.archive_bytes+=len(data)
        self.queue.put_nowait(data);self.queued_bytes+=len(data);self.queued_frames+=1
        self.audio_queue_peak=max(self.audio_queue_peak,self.queued_bytes)
        self.ledger.accept(frame_bytes,self.sent_bytes());self.last_audio_at=time.monotonic()
        self.audio_rates.record(accepted=frame_bytes)
        self.observe_pressure()
        samples=array.array('h',data)
        if sys.byteorder!='little':samples.byteswap()
        if samples:self.level_window.append((self.last_audio_at,sum(x*x for x in samples),len(samples)))
        # VPN/network bursts may arrive without yielding in ws.receive(). Give
        # the upstream sender a turn instead of filling a healthy queue in a loop.
        await asyncio.sleep(0)

    def diagnostics(self):
        stamp=time.monotonic()
        level=[(energy,count) for at,energy,count in self.level_window if stamp-at<=1]
        rms=math.sqrt(sum(e for e,_ in level)/sum(n for _,n in level)) if level else 0
        rates=self.audio_rates.snapshot(outstanding_bytes=self.outstanding_bytes(),
            capacity_bytes=self.audio_runtime['server_queue_max_ms']*PCM_BYTES_PER_MS)
        return {'queue_frames':self.queued_frames,'queued_audio_ms':self.queued_bytes/PCM_BYTES_PER_MS,
                **self.ledger.snapshot(self.asr_metrics,sent=self.sent_bytes(),queued=self.queued_bytes,
                    archive_pending=self.archive_bytes,archived=self.archived_pcm_bytes),
                'server_queued_pcm_bytes':self.queued_bytes,'archive_written_pcm_bytes':self.audio_bytes,
                **rates, **self.audio_runtime,
                'pressure_state':self.pressure.state,'pressure_reason':list(self.pressure_reason),
                'optional_work_deferred':self.pressure.defer_optional,
                'finalization_phase':self.finalization_phase,'archive_state':self.archive_state,
                'asr_provider':(self.asr_snapshot or {}).get('provider'),
                'asr_model':(self.asr_snapshot or {}).get('model_id'),
                'effective_language_hints':list((self.asr_snapshot or {}).get('effective',{}).get('language_hints',
                    (self.asr_snapshot or {}).get('language_hints')) or []),
                'finalization_active':list(dict.fromkeys([*([self.finalization_phase] if self.finalization_phase else []),
                    *(['SOURCE_COMMIT'] if self.stopping and self.source_commit_active else [])])),
                'effective_vad':{k:(self.asr_snapshot or {}).get('effective',{}).get(k) for k in
                    ('vad_model','max_sentence_silence','multi_threshold_mode_enabled','speech_noise_threshold')},
                'peak_outstanding_audio_ms':self.ledger.peak_outstanding/PCM_BYTES_PER_MS,
                'recovery_buffer_pcm_bytes':0,'recovery_attempts':0,'rejected_pcm_bytes':self.rejected_pcm_bytes,
                'uncertain_delivery_pcm_bytes':self.asr_metrics.get('uncertain_delivery_pcm_bytes',0),
                'unsent_pcm_bytes':self.asr_metrics.get('unsent_pcm_bytes',0),
                'buffer_state':buffering_state(self.outstanding_bytes()/PCM_BYTES_PER_MS,
                    self.audio_runtime['server_queue_warning_ms'],self.audio_runtime['server_queue_high_water_ms'],self.audio_runtime['server_queue_max_ms']),
                'buffer_total_bytes':self.buffer_bytes(),'process_buffer_total_bytes':process_buffer_bytes(),
                'current_send_wait_ms':round((stamp-self.asr_metrics['send_started_monotonic'])*1000,2) if self.asr_metrics.get('send_started_monotonic') is not None else 0,
                'first_failure_code':self.first_failure_code,
                'first_failure_details':self.first_failure_details,
                'storage_failure_details':self.storage_failure_details,
                'confirmed_missing_pcm_bytes':self.confirmed_missing_pcm_bytes,
                'capture_state':'STOPPING' if self.stopping else 'CAPTURING' if self.ready else 'PREPARING',
                'asr_state':'FAILED' if self.failure_reported else 'DRAINING' if self.stopping else 'DEGRADED' if self.outstanding_bytes()/32>=self.audio_runtime['server_queue_high_water_ms'] else 'STREAMING' if self.ready else 'CONNECTING',
                'processing_state':buffering_state(self.pending_processing_tasks,settings.processing_backlog_warning,
                    settings.processing_backlog_degraded,settings.processing_backlog_hard_limit),
                **{key:self.asr_metrics.get(key,0) for key in ('asr_result_queue_size','asr_result_queue_peak',
                    'asr_partial_received','asr_partial_coalesced',
                    'asr_partial_consumed','asr_final_received','asr_final_committed','asr_result_queue_blocked_ms')},
                **{key:self.asr_metrics.get(key) for key in ('asr_result_queue_wait_p95_ms','asr_result_consume_ms','asr_result_consume_p95_ms',
                    'capture_db_operation_ms','capture_db_operation_p95_ms','capture_db_lock_wait_ms',
                    'source_lookup_ms','source_lookup_p95_ms','source_commit_ms')},
                **loop_health.snapshot(),
                **recognition_progress(self.asr_metrics,stamp,started=self.started,last_audio=self.last_audio_at,
                    input_dbfs=20*math.log10(max(rms,1)/32768),backlog_ms=self.outstanding_bytes()/32,
                    warning_seconds=settings.asr_stall_warning_seconds),
                **{key:self.asr_metrics.get(key,0) for key in ('unknown_provider_events','empty_final_events','empty_partial_events','final_conflicts')},
                'audio_queue_peak_ms':self.audio_queue_peak/PCM_BYTES_PER_MS,
                'archive_queue_ms':self.archive_bytes/PCM_BYTES_PER_MS,
                'preview_metrics':{**self.translation_metrics,**({**self.preview.metrics,
                    'translation_preview_requests':self.preview.metrics['requests'],
                    'translation_preview_completed':self.preview.metrics['completed'],
                    'translation_preview_cancelled':self.preview.metrics['cancelled'],
                    'translation_preview_failed':self.preview.metrics['failed'],
                    'stable_rollbacks':self.preview.prefix.rollbacks} if self.preview else {})},
                'received_audio_ms':self.received_audio_ms,
                'last_audio_age_ms':int((stamp-self.last_audio_at)*1000) if self.last_audio_at is not None else None,
                'input_dbfs':round(20*math.log10(max(rms,1)/32768),1),
                'transcript_events':self.asr_metrics.get('transcript_events',0),
                'last_transcript_age_ms':int((stamp-self.asr_metrics.get('last_transcript_monotonic',self.started))*1000) if self.started else 0,
                'sent_audio_ms':self.asr_metrics.get('sent_audio_ms',0),
                'send_wait_ms':self.asr_metrics.get('send_wait_ms',0),
                'subtitle_send_wait_ms':self.subtitle_send_wait_ms,
                'pending_processing_tasks':self.pending_processing_tasks,
                'heartbeat_events':self.asr_metrics.get('heartbeat_events',0),
                'foreign_task_events':self.asr_metrics.get('foreign_task_events',0),
                'last_send_age_ms':int((stamp-self.asr_metrics['last_send_monotonic'])*1000) if self.asr_metrics.get('last_send_monotonic') else None,
                'last_upstream_event_age_ms':int((stamp-self.asr_metrics['last_event_monotonic'])*1000) if self.asr_metrics.get('last_event_monotonic') else None}

    async def gap(self,reason,duration_ms=None,*,kind='asr_result_uncertain',reason_code=None,incident_id=None,capture_id=None,browser_diagnostics=None):
        from app.services.capture_incidents import fields
        metadata=fields(capture_id or self.request_id,self.stream_id,kind,reason_code or self.first_failure_code,duration_ms,incident_id)
        browser={k:v for k,v in (browser_diagnostics or {}).items() if k in ('captured_pcm_bytes','rejected_pcm_bytes','buffered_audio_ms_estimated')
            and isinstance(v,(int,float)) and math.isfinite(v) and 0<=v<=2**40}
        if (browser_diagnostics or {}).get('flush_status') in ('timeout','cancelled'):
            browser['flush_status']=browser_diagnostics['flush_status']
        def persist():
            with SessionLocal() as db:
                row=db.get(Session,self.session_id)
                if not row:return
                payload=emit(db,row,'capture.gap',stream_id=self.stream_id,status='gap',
                             start_ms=self.offset+int(self.received_audio_ms) if self.started else row.duration_ms,
                             message=str(reason)[:500],provider=(self.asr_snapshot or {}).get('provider'),
                             browser_diagnostics=browser,**metadata)
                if self.audio_id:
                    asset=db.get(AudioAsset,self.audio_id)
                    if asset:asset.gaps=[*(asset.gaps or []),payload]
                db.commit()
        await self.write_database(persist)

    async def fail(self,code,message,diagnostics=None):
        storage=code in ('audio_storage_failed','source_storage_failed','archive_commit_failed','source_commit_failed')
        if self.failure_reported and (not storage or (self.storage_failure_details or {}).get('code')==code):return
        first=not self.failure_reported
        self.failure_reported=True
        if first:self.first_failure_code=code
        details={**self.diagnostics(),**(diagnostics or {})}
        snapshot=failure_snapshot(code,details,provider=(self.asr_snapshot or {}).get('provider'),
            model_id=(self.asr_snapshot or {}).get('model_id'),occurred_at=datetime.now(timezone.utc).isoformat())
        if first:self.first_failure_details=snapshot
        if storage:self.storage_failure_details=snapshot
        details.update(first_failure_code=self.first_failure_code,first_failure_details=self.first_failure_details,
            storage_failure_details=self.storage_failure_details)
        self.health_wakeup.set()
        logger.warning('capture_failed session_id=%s stream_id=%s code=%s diagnostics=%s',self.session_id,self.stream_id,code,details)
        def persist():
            with SessionLocal() as db:
                row=db.get(Session,self.session_id)
                if row:
                    emit(db,row,'processing.failed',stream_id=self.stream_id,request_id=self.request_id,
                         incident_id=f'{self.request_id or self.stream_id}:failure' if first else f'{self.request_id or self.stream_id}:storage:{code}',
                         code=str(code),message=str(message)[:500],status='failed',diagnostics=details)
                    db.commit()
        await self.write_database(persist)

    async def stop(self):
        first=not self.stop_announced
        self.stop_announced=True
        self.signal_stop()
        if not self.task or self.task.done() or self.task is asyncio.current_task():return
        if first:
            if self.mode=='demo' or not self.ready:
                self.task.cancel()
                await asyncio.gather(self.task,return_exceptions=True)
                return
            else:
                def processing():
                    with SessionLocal() as db:
                        row=db.get(Session,self.session_id)
                        if row and row.active_stream_id==self.stream_id:
                            row.status='processing';emit(db,row,'session.state',state='processing',status='processing',request_id=self.request_id);db.commit()
                await self.write_database(processing)
        drain_timeout=max(settings.model_timeout_seconds,settings.asr_finish_timeout_seconds or settings.model_timeout_seconds)+5
        try:await asyncio.wait_for(asyncio.shield(self.task),timeout=drain_timeout)
        except asyncio.TimeoutError:
            if self.finalization_phase in ('CLEANUP','TRANSLATION_HANDOFF','ARCHIVE_COMMIT','SOURCE_COMMIT'):
                # The caller's deadline does not revoke the finalizer's ownership.
                # run() still publishes the terminal state after the actual commit.
                logger.warning('capture_stop_wait_elapsed session_id=%s stream_id=%s phase=%s',
                               self.session_id,self.stream_id,self.finalization_phase)
                return
            await self.fail('audio_drain_timeout' if self.outstanding_bytes() else 'provider_finish_timeout','音频排空或识别收尾超时，末尾音频可能未识别。')
            self.task.cancel()
            await self.gap('上游收尾超时，末尾音频可能未恢复',None)
            await asyncio.gather(self.task,return_exceptions=True)
        except asyncio.CancelledError:
            if asyncio.current_task().cancelling():
                self.task.cancel();await asyncio.gather(self.task,return_exceptions=True);raise

    async def audio_iter(self):
        while True:
            if self.stopping and self.queue.empty():return
            remaining=settings.capture_max_seconds-self.captured_before/1000-(time.monotonic()-self.started)
            if remaining<=0 and not self.stopping:
                self.signal_stop()
                await self.fail('application_duration_limit','达到应用单次 105 分钟限制（不是账户消费上限）')
                continue # Stop admission; still drain every previously accepted frame.
            try:item=self.queue.get_nowait() if not self.queue.empty() else await asyncio.wait_for(self.queue.get(),timeout=min(remaining,15))
            except asyncio.TimeoutError:
                if time.monotonic()-self.started+self.captured_before/1000>=settings.capture_max_seconds:continue
                await self.fail('audio_interrupted','15 秒未收到音频，采集已中断');await self.gap('设备、后台切换或网络中断',None);return
            if item is None:return
            self.queued_bytes=max(0,self.queued_bytes-len(item))
            self.queued_frames=max(0,self.queued_frames-1)
            yield item

    def update_legacy(self,sid,revision,text,start,end):
        from app.services.incremental_translation import Sentence
        stamp=time.monotonic()
        entry=self.legacy_inputs.get(sid)
        if entry is None:
            entry=Sentence(text,revision,start,end,stamp,stamp);self.legacy_inputs[sid]=entry
        if text!=entry.text:entry.changed_at=stamp
        from app.services.stable_prefix import preview_compatible
        if entry.requested_text and not preview_compatible(text,entry.requested_text):
            entry.request_id+=1;entry.requested_text=''
            task=self.translation_tasks.get(sid)
            if task and not task.done():
                task.cancel();self.translation_metrics['translation_preview_cancelled']+=1
        entry.text=text;entry.revision=revision;entry.start_ms=start;entry.end_ms=end;entry.updated_at=stamp
        self.tick_legacy()

    def tick_legacy(self):
        import hashlib
        from app.services.incremental_translation import preview_budget,worth_refresh
        from app.services.stable_prefix import complete_expression,preview_input_key
        self.translation_tasks={sid:t for sid,t in self.translation_tasks.items() if not t.done()}
        stamp=time.monotonic()
        interval=self.pressure.preview_interval_seconds
        if interval is None:return
        for sid,entry in self.legacy_inputs.items():
            if self.stopping or sid in self.finalized:continue
            if stamp-entry.updated_at>settings.preview_ttl_seconds:continue
            text=entry.text
            if not text or len(text)>settings.preview_max_chars or len(entry.attempted)>=64:continue
            digest=hashlib.sha256(preview_input_key(text).encode()).hexdigest()
            if digest in entry.attempted:
                self.translation_metrics['duplicate_mt_suppressed']+=1;continue
            if sid in self.translation_tasks or len(self.translation_tasks)>=2:continue
            if stamp-entry.last_request_at<max(settings.preview_interval_seconds,interval):continue
            quiet=stamp-(entry.changed_at if entry.changed_at is not None else entry.first_at)
            short_ready=complete_expression(text) and quiet>=max(.35,settings.preview_min_stable_seconds)
            if not entry.requested_text and len(text)<12 and not short_ready and stamp-entry.first_at<settings.preview_max_wait_seconds:continue
            if entry.requested_text and not worth_refresh(entry.requested_text,text,stamp-entry.last_request_at,settings):continue
            if not preview_budget.acquire(stamp,2,settings.preview_calls_per_minute):continue
            entry.request_id+=1;entry.last_request_at=stamp;entry.requested_text=text;entry.attempted.add(digest)
            self.last_translation[sid]=stamp
            self.translation_metrics['translation_preview_requests']+=1
            task=asyncio.create_task(self.partial_translation(sid,entry.revision,text,entry.start_ms,entry.end_ms,entry,entry.request_id))
            self.translation_tasks[sid]=task
            entry.task=task
            task.add_done_callback(lambda _:preview_budget.release())

    async def partial_translation(self,sentence_id,revision,text,start_ms,end_ms,entry=None,request_id=None):
        try:
            from app.providers.aliyun import AliyunProvider
            provider=AliyunProvider()
            translated=''
            def load_terms():
                with SessionLocal() as db:return (db.get(User,self.user_id).settings or {}).get('terms',[])
            terms=await blocking_call(load_terms)
            from app.services.translation_languages import translation_terms,target_name
            language=self.capture_language()
            from app.services.incremental_translation import translation_spec,spec_digest,bounded_translation
            from app.services.stable_prefix import preview_compatible
            digest=spec_digest(translation_spec(settings,terms,language))
            last_emit=float('-inf');last_text=''
            def valid():
                if sentence_id in self.finalized and not (entry and entry.final_revision==self.current_revisions.get(sentence_id)):return False
                return (self.legacy_inputs.get(sentence_id) is entry and entry.request_id==request_id and preview_compatible(entry.text,text)) if entry else self.current_revisions.get(sentence_id)==revision
            async def publish(complete=False):
                nonlocal last_emit,last_text
                if self.stopping and sentence_id in self.finalized:return
                if not valid() or not translated or (translated==last_text and not complete):return
                current=entry.revision if entry else revision
                if entry and entry.first_output_at is None:entry.first_output_at=time.monotonic()
                await self.transient('translation.partial',sentence_id=sentence_id,source_revision=current,translation_revision=current,
                    start_ms=entry.start_ms if entry else start_ms,end_ms=entry.end_ms if entry else end_ms,translation=translated,status='partial',
                    **({'preview_source_text':text,'preview_request_id':request_id,'preview_complete':complete} if entry else {}))
                last_emit=time.monotonic();last_text=translated
            async for delta in bounded_translation(provider,text,settings,terms=translation_terms(terms,language),target_lang=target_name(language),require_complete=True):
                if not valid():return
                if not delta:continue
                translated+=delta
                if len(translated)>settings.preview_max_chars*4:return
                if time.monotonic()-last_emit>=settings.translation_emit_seconds:await publish()
            if entry and valid() and translated.strip():
                entry.completed={'text':text,'translation':translated,'spec_digest':digest,'stream_id':self.stream_id,
                    'sentence_id':sentence_id,'completed_at':time.monotonic(),'complete':True}
                self.translation_metrics['translation_preview_completed']+=1
            await publish(complete=True)
        except asyncio.CancelledError:raise
        except Exception:
            # Final translation task separately reports failures durably. Partial attempts are optional and bounded.
            self.translation_metrics['translation_preview_failed']+=1
            return

    async def finish_final_translation(self,sid,revision,text,entry,lease):
        """Bounded coordinator; never awaited by consume() or the audio sender."""
        from app.services.incremental_translation import reuse_candidate
        from app.services.translation_dispatch import finish_handoff
        request_id=lease['request_id']
        try:
            await asyncio.wait_for(asyncio.shield(entry.task),min(settings.model_timeout_seconds,settings.preview_ttl_seconds))
            stamp=self.preview.clock() if self.preview else time.monotonic()
            candidate=reuse_candidate(entry,text,revision,settings,stamp=stamp)
            def store():
                with SessionLocal() as db:
                    source=db.query(SegmentRevision).filter_by(session_id=self.session_id,stream_id=self.stream_id,
                        sentence_id=sid,source_revision=revision).first()
                    if not source:return
                    task=db.query(ProcessingTask).filter_by(idempotency_key=f'translate:{source.id}').first()
                    if task:finish_handoff(db,task.id,request_id,candidate)
            await self.write_database(store)
        except (asyncio.TimeoutError,asyncio.CancelledError):
            # No proof of completion: retain the durable lease for conservative
            # recovery, never automatically resubmit an uncertain paid request.
            entry.task.cancel()
            raise
        except Exception as exc:
            logger.warning('translation_handoff_failed session_id=%s stream_id=%s code=%s',self.session_id,self.stream_id,type(exc).__name__)
        finally:
            if entry.final_revision==revision:
                if self.preview and self.preview.sentences.get(sid) is entry:self.preview.finalize(sid)
                elif self.legacy_inputs.get(sid) is entry:self.legacy_inputs.pop(sid,None)

    async def drain_final_translations(self):
        if self.final_translations:
            await asyncio.gather(*list(self.final_translations.values()),return_exceptions=True)
        self.final_translations.clear()

    def reset_source_state(self):
        from app.services.transcript_state import HypothesisStore
        self.hypotheses=HypothesisStore()
        # Compatibility aliases for existing callers; one owner of each cache.
        self.current_revisions=self.hypotheses.revisions
        self.finalized=self.hypotheses.finalized
        self.last_results=self.hypotheses.last_results
        self.final_results=self.hypotheses.final_results
        self.unconfirmed=self.hypotheses.unconfirmed
        self.first_seen=self.hypotheses.first_seen

    def trim_source_cache(self):
        for sid in self.hypotheses.trim():self.last_translation.pop(sid,None)

    async def consume(self,event):
        from app.services.transcript_processor import normalize_update,lookup_transcript,persist_final_update
        from app.providers.errors import ProviderError
        update = normalize_update(event, self.stream_id, self.offset)
        if update is None or not update.text:return
        sid,text,final,start,end = update.sentence_id,update.text,update.final,update.start_ms,update.end_ms
        self.asr_metrics['last_final_monotonic' if final else 'last_partial_monotonic']=time.monotonic()
        self.translation_metrics['asr_final_events' if final else 'asr_partial_events']+=1
        from app.services.transcript_state import Decision
        allow_revision=getattr(self.asr_provider,'supports_final_revisions',True)
        decision=self.hypotheses.assess(update,allow_final_revision=allow_revision)
        if decision in (Decision.STALE,Decision.DUPLICATE):return
        if decision == Decision.CONFLICT:
            self.asr_metrics['final_conflicts']=self.asr_metrics.get('final_conflicts',0)+1
            return
        result=update.result
        def lookup():
            with SessionLocal() as db:
                return lookup_transcript(db,self.session_id,self.user_id,self.stream_id,update,sid in self.current_revisions)
        lookup_at=time.monotonic()
        allowed,saved_revision,duplicate=await blocking_call(lookup)
        elapsed=(time.monotonic()-lookup_at)*1000
        self.lookup_samples.append(elapsed)
        self.asr_metrics['source_lookup_ms']=round(elapsed,2)
        self.asr_metrics['source_lookup_p95_ms']=round(sorted(self.lookup_samples)[math.ceil(.95*len(self.lookup_samples))-1],2)
        if not allowed:return
        if saved_revision is not None:
            self.current_revisions[sid]=saved_revision;self.finalized.add(sid);self.trim_source_cache()
            if not final:return
        if duplicate:return
        if saved_revision is not None and final and not allow_revision:
            self.asr_metrics['final_conflicts']=self.asr_metrics.get('final_conflicts',0)+1
            return
        revision=self.current_revisions.get(sid,0)+1
        stamp=time.monotonic();self.first_seen.setdefault(sid,stamp)
        if final:
            preview_entry=self.preview.sentences.get(sid) if self.preview else self.legacy_inputs.get(sid)
            from app.services.incremental_translation import reuse_candidate
            candidate=reuse_candidate(preview_entry,text,revision,settings,
                stamp=self.preview.clock() if self.preview else time.monotonic()) if preview_entry else None
            lease=None
            if (candidate is None and preview_entry and preview_entry.requested_text==text and
                preview_entry.task and not preview_entry.task.done()):
                preview_entry.final_revision=revision
                preview_entry.text=text;preview_entry.revision=revision;preview_entry.start_ms=start;preview_entry.end_ms=end
                lease={'request_id':preview_entry.request_id,'deadline':(datetime.now(timezone.utc)+timedelta(
                    seconds=min(settings.model_timeout_seconds,settings.preview_ttl_seconds)+2)).isoformat()}
            else:
                if self.preview:self.preview.finalize(sid)
                else:
                    self.legacy_inputs.pop(sid,None)
                    if sid in self.translation_tasks:self.translation_tasks[sid].cancel()
            preview_latency={}
            if preview_entry and preview_entry.first_output_at is not None:
                preview_latency={'preview_first_ms':max(0,int((preview_entry.first_output_at-self.started)*1000)-int(event.get('start_ms') or 0)),
                    'preview_clock':'server_estimate_from_source_audio_start'}
            try:
                def persist_final():
                    with SessionLocal() as db:
                        return persist_final_update(db,self.session_id,self.stream_id,update,revision,save=save_final,
                            latency={'source_first_ms':max(0,int((self.first_seen[sid]-self.started)*1000)-int(event.get('start_ms') or 0)),
                                     'source_final_ms':max(0,int((stamp-self.started)*1000)-int(event.get('end_ms') or 0)),**preview_latency},preview_candidate=candidate,preview_handoff=lease)
                commit_at=time.monotonic()
                self.source_commit_active=True
                if self.stopping:self.health_wakeup.set()
                try:persistence = await self.write_database(persist_final)
                finally:
                    self.source_commit_active=False
                    if self.stopping:self.health_wakeup.set()
                self.asr_metrics['source_commit_ms']=round((time.monotonic()-commit_at)*1000,2)
                if persistence is None:return
            except Exception as exc:
                raise ProviderError('source_storage_failed','正式原文保存失败，未标记定稿成功；请检查数据库。',diagnostics={'exception_type':type(exc).__name__}) from exc
            # Only committed or verified idempotent final results own these markers.
            self.hypotheses.commit_final(update,revision)
            if persistence == 'committed':
                self.asr_metrics['asr_final_committed']=self.asr_metrics.get('asr_final_committed',0)+1
            if lease and len(self.final_translations)<settings.preview_max_sentences:
                key=(sid,revision)
                task=asyncio.create_task(self.finish_final_translation(sid,revision,text,preview_entry,lease))
                self.final_translations[key]=task
                def finished(task,key=key):
                    self.final_translations.pop(key,None)
                    if not task.cancelled():task.exception() # retrieve timeout; durable lease records uncertainty
                task.add_done_callback(finished)
            elif lease:
                # Bound coordination memory; leave an uncertain durable outcome
                # rather than cancel and silently launch identical paid work.
                preview_entry.task.cancel()
            self.trim_source_cache()
        else:
            self.hypotheses.check_partial_capacity(sid)
            self.current_revisions[sid]=revision;self.last_results[sid]=result
            self.unconfirmed[sid]={'sentence_id':sid,'source_revision':revision,'text':text,
                'start_ms':start,'end_ms':end,'end_time_state':update.end_state,'last_received_at':datetime.now(timezone.utc).isoformat()}
            self.translation_tasks={sid:t for sid,t in self.translation_tasks.items() if not t.done()}
            preview=self.ensure_preview()
            fields={}
            if preview:
                state=preview.update(sid,revision,text,start,end)
                fields={'stable_preview':state.stable_preview,'unstable_tail':state.unstable_tail,
                    'hypothesis_revision':state.hypothesis_revision}
            await self.transient('transcript.partial',sentence_id=sid,source_revision=revision,translation_revision=0,start_ms=start,end_ms=max(start,end),text=text,status='partial',end_time_state=update.end_state,
                latency={'source_first_ms':max(0,int((self.first_seen[sid]-self.started)*1000)-int(event.get('start_ms') or 0))},**fields)
            if preview:
                preview.tick()
            else:self.update_legacy(sid,revision,text,start,end)

    async def demo(self):
        for i,(original,translation) in enumerate(DEMO_SENTENCES):
            if self.stopping:break
            sid=f'{self.stream_id}:{i}';start=self.offset+i*7000;end=start+6200
            self.unconfirmed[sid]={'sentence_id':sid,'source_revision':1,'text':original[:len(original)//2],'start_ms':start,'end_ms':end,'last_received_at':datetime.now(timezone.utc).isoformat()}
            await self.transient('transcript.partial',sentence_id=sid,source_revision=1,translation_revision=0,start_ms=start,end_ms=end,text=original[:len(original)//2],status='partial')
            await asyncio.sleep(.65)
            await self.transient('translation.partial',sentence_id=sid,source_revision=1,translation_revision=1,start_ms=start,end_ms=end,translation=translation[:len(translation)//2],status='partial')
            await asyncio.sleep(.65)
            with SessionLocal() as db:
                save_final(db,self.session_id,self.stream_id,sid,2,original,start,end,translation=translation,
                  latency={'source_first_ms':0,'source_final_ms':650,'translation_first_ms':650,'translation_final_ms':1300,'synthetic':True})
            self.unconfirmed.pop(sid,None)
            await asyncio.sleep(1.6)

    async def run(self):
        self.capture_language()
        periodic=asyncio.create_task(self.periodic_summary())
        health=asyncio.create_task(self.report_health())
        preview_timer=asyncio.create_task(self.preview_loop()) if self.mode=='real' else None
        maintenance=asyncio.create_task(self.maintain_capture()) if self.mode=='real' else None
        archive=asyncio.create_task(self.archive_audio()) if self.mode=='real' else None
        self.delivery=asyncio.create_task(self.deliver_previews()) if self.mode=='real' else None
        processing=None
        try:
            if self.mode=='demo':
                self.dispatch_started.set()
                await self.mark_ready()
                await self.demo()
            else:
                from app.services.asr_config_resolver import resolve_effective_asr_config
                if self.effective_asr is None: # Existing direct run()/test injection callers.
                    with SessionLocal() as db:
                        user=db.get(User,self.user_id)
                        self.capture_preferences=dict((user.settings or {}) if user else {})
                    self.effective_asr=resolve_effective_asr_config(settings,self.asr_snapshot,self.capture_preferences)
                preferences=self.capture_preferences
                self.preview_terms=preferences.get('terms',[])
                effective=self.effective_asr
                self.asr_enhancement={'hotword_count':len(effective.vocabulary),'weight':effective.vocabulary_weight,'context_chars':len(effective.context)}
                self.asr_language_mode=preferences.get('asr_language_mode','auto')
                self.asr_acoustic_profile='near' if effective.vad_model=='near_meeting_16k' else 'far'
                async def recognize():
                    consume_samples=deque(maxlen=120)
                    self.dispatch_started.set()
                    stream=self.asr_provider.stream_asr(self.audio_iter(),on_ready=self.mark_ready,metrics=self.asr_metrics,
                        **effective.arguments())
                    async with contextlib.aclosing(stream):
                        async for event in stream:
                            stamp=time.monotonic();await self.consume(event)
                            elapsed=(time.monotonic()-stamp)*1000
                            consume_samples.append(elapsed)
                            self.asr_metrics['asr_result_consume_ms']=round(elapsed,2)
                            ordered=sorted(consume_samples)
                            self.asr_metrics['asr_result_consume_p95_ms']=round(ordered[min(len(ordered)-1,int(len(ordered)*.95))],2)
                processing=asyncio.create_task(recognize())
                workers=[t for t in (periodic,health,preview_timer,maintenance,archive,self.delivery) if t]
                done,_=await asyncio.wait([processing,*workers],return_when=asyncio.FIRST_COMPLETED)
                failed=next((t for t in workers if t in done),None)
                if failed:
                    from app.providers.errors import ProviderError
                    error=failed.exception() or ProviderError('capture_worker_failed','采集维护任务意外结束。')
                    # Stop admission, but let accepted PCM and official ASR finals
                    # drain even when browser preview delivery/storage failed.
                    self.signal_stop()
                    await self.fail(error.code if isinstance(error,ProviderError) else 'capture_worker_failed',
                                    error.message if isinstance(error,ProviderError) else '采集维护失败，已停止采集。')
                    await self.gap('采集维护或字幕发送失败，已停止接收新音频',None)
                    try:await asyncio.wait_for(asyncio.shield(processing),settings.model_timeout_seconds+5)
                    except Exception:processing.cancel();await asyncio.gather(processing,return_exceptions=True)
                    raise error
                await processing
        except asyncio.CancelledError:raise
        except Exception as exc:
            from app.providers.errors import ProviderError
            await self.fail(exc.code if isinstance(exc,ProviderError) else 'upstream_error',
                exc.message if isinstance(exc,ProviderError) else '识别处理异常，已停止采集；请检查服务器诊断日志。',
                {**(exc.diagnostics if isinstance(exc,ProviderError) else {}),'exception_type':type(exc).__name__,
                 'retryable':bool(isinstance(exc,ProviderError) and exc.retryable)})
            if self.ready and not self.stopping:await self.gap('识别任务异常结束，部分音频的识别结果尚未确认',None,kind='asr_interrupted')
        finally:
            self.enter_phase('CLEANUP')
            self.dispatch_started.set()
            self.signal_stop()
            children=[t for t in (processing,maintenance,archive) if t]
            for child in children:child.cancel()
            await asyncio.gather(*children,return_exceptions=True)
            periodic.cancel()
            await asyncio.gather(periodic,return_exceptions=True)
            if preview_timer:
                preview_timer.cancel()
                await asyncio.gather(preview_timer,return_exceptions=True)
            self.enter_phase('TRANSLATION_HANDOFF')
            await self.drain_final_translations()
            if self.preview:await self.preview.close()
            for t in self.translation_tasks.values():t.cancel()
            await asyncio.gather(*self.translation_tasks.values(),return_exceptions=True)
            self.translation_tasks.clear()
            self.legacy_inputs.clear()
            if self.audio_file:
                self.enter_phase('ARCHIVE_COMMIT')
                self.archive_state='COMMITTING'
                saved_audio=False
                try:
                    if archive and archive.done() and not archive.cancelled() and archive.exception():raise archive.exception()
                    await self.flush_archive()
                    await blocking_call(self.audio_file.close);self.audio_file=None
                    audio_id=self.audio_id
                    pcm_bytes=self.audio_bytes
                    def read_storage_key():
                        with SessionLocal() as db:
                            asset=db.get(AudioAsset,audio_id)
                            return asset.storage_key if asset else None
                    key=await blocking_call(read_storage_key)
                    if not key:
                        raise RuntimeError('Missing archive storage key')
                    if self.audio_bytes:
                        from app.services.storage import get_storage
                        def store_audio():get_storage().put_file(key,self.audio_path)
                        await blocking_call(store_audio)
                    def commit_archive():
                        with SessionLocal() as db:
                            asset=db.get(AudioAsset,audio_id)
                            if not asset or asset.storage_key!=key:
                                raise RuntimeError('Archive asset missing or changed before commit')
                            asset.status='ready' if pcm_bytes else 'empty'
                            asset.duration_ms=pcm_bytes//32
                            db.commit()
                    await self.write_database(commit_archive)
                    # A stored WAV is not a published recording until its asset commits.
                    self.archived_pcm_bytes=self.audio_bytes
                    saved_audio=True
                    self.archive_state='SAVED'
                except Exception as exc:
                    self.archive_state='FAILED'
                    def mark_archive_failed():
                        with SessionLocal() as db:
                            asset=db.get(AudioAsset,self.audio_id)
                            if asset:
                                asset.status='failed'
                                db.commit()
                    try:
                        await self.write_database(mark_archive_failed)
                    except Exception as status_exc:
                        logger.error('archive_failure_status_not_saved session_id=%s stream_id=%s exception_type=%s',
                            self.session_id,self.stream_id,type(status_exc).__name__)
                    await self.fail('audio_storage_failed','音频文件保存失败，已保存的文字仍保留；请检查服务器存储空间。',{'exception_type':type(exc).__name__})
                    await self.gap('音频文件发布失败；私有临时文件保留，未计入已持久化音频',None,kind='storage_failed',reason_code='audio_storage_failed')
                finally:
                    if self.audio_file:
                        try:await blocking_call(self.audio_file.close)
                        except Exception as exc:
                            logger.error('audio_close_failed session_id=%s stream_id=%s exception_type=%s',self.session_id,self.stream_id,type(exc).__name__)
                            await self.fail('audio_storage_failed','音频文件关闭失败，保留音频可能不完整。')
                    self.audio_file=None
                    if saved_audio:
                        with contextlib.suppress(OSError):
                            await blocking_call(lambda:self.audio_path.unlink(missing_ok=True))
            self.enter_phase('CLEANUP')
            try:
                # Account BEFORE releasing queues. send() completion is not an
                # ASR acknowledgement; an interrupted send remains uncertain.
                self.asr_metrics['unsent_pcm_bytes']=max(0,self.outstanding_bytes()-self.asr_metrics.get('uncertain_delivery_pcm_bytes',0))
                final_diagnostics={**self.diagnostics(),'capture_state':'STOPPED','finalization_phase':'DONE',
                    'asr_state':'FAILED' if self.failure_reported else 'CLOSED'}
                def finalize():
                    with SessionLocal() as db:
                        row=db.get(Session,self.session_id)
                        stream=db.get(RecognitionStream,self.stream_id)
                        ended=self.capture_ended or time.monotonic()
                        elapsed=max(0,int((ended-self.started)*1000)) if self.started else 0
                        if stream:stream.status='stopped' if self.ready else 'cancelled';stream.ended_ms=self.offset+elapsed
                        if row and row.active_stream_id==self.stream_id:
                            row.duration_ms=max(row.duration_ms,self.offset+elapsed)
                            for snapshot in self.unconfirmed.values():save_interrupted(db,row.id,self.stream_id,snapshot)
                            if self.outstanding_bytes():
                                from app.services.capture_incidents import fields
                                payload=emit(db,row,'capture.gap',stream_id=self.stream_id,status='gap',
                                    start_ms=self.offset+int(self.received_audio_ms),
                                    message='部分已接收音频未确认完成发送或识别；请查看收尾诊断与音频保存状态',
                                    diagnostics=final_diagnostics,
                                    **fields(self.request_id,self.stream_id,'asr_result_uncertain',self.first_failure_code,None))
                                if self.audio_id:
                                    asset=db.get(AudioAsset,self.audio_id)
                                    if asset:asset.gaps=[*(asset.gaps or []),payload]
                            row.status='stopped';emit(db,row,'session.state',state='stopped',status='stopped',captured_ms=self.captured_before+elapsed,request_id=self.request_id,diagnostics=final_diagnostics)
                            if self.ready and latest_segments(db,row.id):enqueue(db,row.user_id,'summarize',f'summary:stop:{self.stream_id}',{'session_id':row.id,'user_id':row.user_id},session_id=row.id)
                            row.active_stream_id=None
                        db.commit()
                await self.write_database(finalize)
                self.unconfirmed.clear()
                self.enter_phase('DONE')
            except Exception as exc:
                logger.error('source_cleanup_failed session_id=%s stream_id=%s exception_type=%s',self.session_id,self.stream_id,type(exc).__name__)
                with contextlib.suppress(Exception):
                    await self.fail('source_storage_failed','未确认原文或停止状态保存失败，请检查数据库。')
                with contextlib.suppress(Exception):
                    await self.transient('processing.failed',request_id=self.request_id,code='source_storage_failed',
                        message='未确认原文或停止状态保存失败；不能保证刷新后恢复，请检查数据库。',status='failed',diagnostics=self.diagnostics())
            finally:
                self.asr_metrics['unsent_pcm_bytes']=max(0,self.outstanding_bytes()-self.asr_metrics.get('uncertain_delivery_pcm_bytes',0))
                while not self.queue.empty():self.queue.get_nowait()
                self.queued_bytes=0;self.queued_frames=0;self.archive_queue.clear();self.archive_bytes=0
                self.buffers_released=True;captures.discard(self)
                set_optional_deferred(self.session_id,self.stream_id,False)
                health.cancel()
                if self.delivery:self.delivery.cancel()
                await asyncio.gather(*[t for t in (health,self.delivery) if t],return_exceptions=True)
                self.delivery=None;self.delivery_pending.clear();self.delivery_wakeup.clear()


    async def report_health(self):
        while True:
            try:await asyncio.wait_for(self.health_wakeup.wait(),2)
            except asyncio.TimeoutError:pass
            self.health_wakeup.clear()
            if self.mode=='real' and self.ready and not self.delivery_failed:
                snapshot=self.diagnostics()
                self.observe_pressure(snapshot)
                snapshot.update(pressure_state=self.pressure.state,pressure_reason=list(self.pressure_reason))
                await self.transient('capture.health',request_id=self.request_id,
                    status='processing' if self.stopping else 'recording',diagnostics=snapshot)

    async def periodic_summary(self):
        reported=False
        while True:
            await asyncio.sleep(settings.summary_interval_seconds)
            if not self.ready or self.stopping or self.pressure.defer_optional or self.pending_processing_tasks>=settings.processing_backlog_degraded:continue
            def summarize():
                with SessionLocal() as db:
                    row=db.get(Session,self.session_id)
                    if not row or not latest_segments(db,row.id):return
                    enqueue(db,row.user_id,'summarize',f'summary:{self.stream_id}:{int((time.monotonic()-self.started)//settings.summary_interval_seconds)}',{'session_id':row.id,'user_id':row.user_id},session_id=row.id)
                    db.commit()
            try:
                await self.write_database(summarize)
                reported=False
            except Exception as exc:
                # Ordinary summary scheduling is not an audio failure. Retry
                # scheduling only on the next normal interval (no paid call).
                if not reported:
                    logger.warning('summary_schedule_failed session_id=%s stream_id=%s exception_type=%s',self.session_id,self.stream_id,type(exc).__name__)
                    reported=True


@router.websocket('/ws/sessions/{session_id}')
async def websocket_session(ws:WebSocket,session_id:str,after_seq:int=0):
    origin=ws.headers.get('origin','').rstrip('/')
    if origin not in settings.origins:
        logger.warning('websocket_rejected code=origin_forbidden origin=%r',origin[:256])
        await ws.close(code=4403,reason='Origin forbidden');return
    cookie=ws.cookies.get(COOKIE_NAME)
    def authorize():
        with SessionLocal() as db:
            user=authenticate_cookie(db,cookie)
            if not user:return None,None
            row=db.get(Session,session_id)
            return user.id,row.mode if row and row.user_id==user.id else None

    user_id,mode=await blocking_call(authorize)
    if mode is None:
        code='authentication_required' if user_id is None else 'session_not_accessible'
        logger.warning('websocket_rejected code=%s origin=%r',code,origin[:256])
        await ws.close(code=4401 if user_id is None else 4404,reason=code);return
    await ws.accept()
    if session_id in connections:
        old=connections[session_id]
        await old.gap('新连接替代旧连接，未提交音频无法重放',None)
        await old.stop()
        with contextlib.suppress(Exception):await old.ws.close(code=4001,reason='Replaced by new connection')
    capture=LiveCapture(ws,session_id,user_id);capture.mode=mode;connections[session_id]=capture

    async def publisher():
        seq=max(0,after_seq)
        while True:
            def read_events():
                with SessionLocal() as db:
                    events=db.query(Event).filter(Event.session_id==session_id,Event.event_seq>seq).order_by(Event.event_seq).limit(500).all()
                    return [(e.event_seq,e.type,e.payload) for e in events]
            for number,event_type,payload in await blocking_call(read_events):
                if event_type!=RETIRED_EVENT_TYPE:await capture.send_persisted(payload)
                seq=number
            await asyncio.sleep(.12)

    def read_status():
        from app.services.translation_languages import target_code
        with SessionLocal() as db:
            row=db.get(Session,session_id)
            if not row or row.user_id!=user_id:return None,None
            return row.status,target_code(row.target_language)

    sender=None
    try:
        status,capture.target_language=await blocking_call(read_status)
        if status is None:
            await ws.close(code=4404,reason='session_not_accessible');return
        sender=asyncio.create_task(publisher())
        await capture.transient('session.state',state=status,status=status,recovered=True,message='记录已恢复；麦克风需手动开启')
        while True:
            receiving=asyncio.create_task(ws.receive())
            try:
                done,_=await asyncio.wait((receiving,sender),return_when=asyncio.FIRST_COMPLETED)
                if sender in done:
                    await capture.fail('subtitle_delivery_failed','字幕推送连接失败，采集已停止；已保存原文保留。')
                    break
                message=receiving.result()
            finally:
                receiving.cancel();await asyncio.gather(receiving,return_exceptions=True)
            if message['type']=='websocket.disconnect':break
            if message.get('bytes') is not None:await capture.audio(message['bytes'])
            elif message.get('text'):
                if len(message['text'])>4096:await ws.close(code=1009);break
                try:body=json.loads(message['text'])
                except ValueError:continue
                if body.get('type')=='start':await capture.start(str(body.get('request_id',''))[:100])
                elif body.get('type')=='stop':
                    if body.get('user_initiated') and not capture.stopping:
                        await capture.gap('用户主动停止录音',None,kind='user_paused',reason_code='user_stop',incident_id=f'{capture.request_id or capture.stream_id}:pause')
                    await capture.stop()
                elif body.get('type')=='capture.gap':
                    await capture.gap(body.get('reason','采集中断'),body.get('duration_ms'),
                        kind=body.get('gap_kind','asr_result_uncertain'),reason_code='browser_capture_notice',
                        incident_id=body.get('incident_id'),capture_id=body.get('capture_id'),
                        browser_diagnostics=body.get('browser_diagnostics') if isinstance(body.get('browser_diagnostics'),dict) else None)
                elif body.get('type')=='ping':await capture.transient('connection.pong',queue_size=capture.queued_frames)
    except (WebSocketDisconnect,RuntimeError):pass
    except asyncio.CancelledError:
        logger.debug('capture_connection_cancelled session_id=%s stream_id=%s',session_id,capture.stream_id)
    finally:
        with CancelScope(shield=True):
            try:
                if sender is not None:
                    sender.cancel()
                    await asyncio.gather(sender,return_exceptions=True)
                if capture.task and not capture.task.done():
                    try:await capture.gap('连接断开，未发送的音频无法恢复',None)
                    finally:await capture.stop()
            finally:
                if connections.get(session_id) is capture:connections.pop(session_id,None)
                with contextlib.suppress(WebSocketDisconnect,RuntimeError,TimeoutError):await asyncio.wait_for(ws.close(),timeout=2)
