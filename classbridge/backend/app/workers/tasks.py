"""Persistent outbox and bounded, idempotent background task execution."""
import asyncio
import contextlib
import logging
import hashlib
from datetime import datetime, timedelta, timezone
from celery import Celery, signals
from sqlalchemy import select, case, and_, or_, update, func
from app.config import settings
from app.db import SessionLocal, check_db
from app.db_schema import DatabaseStartupError
from app.models import ProcessingTask, Outbox, Session, SegmentRevision, Translation, AudioAsset, RecognitionStream, User, now
from app.services.accounts import ACCEPT_RESULTS, business_access, lock_account
from app.services.events import emit, save_translation, save_final, enqueue, latest_segments, lock_transcript_session
from app.services.translation_timing import TranslationTiming, wall_queue_ms
from app.services.translation_languages import task_target, translation_task_key
from app.services.retired_tasks import RETIRED_TASK_KIND, cancel_retired_task, cancel_retired_tasks

logger=logging.getLogger('classbridge.tasks')
celery_app=Celery('classbridge',broker=settings.redis_url,backend=settings.redis_url)
celery_app.conf.update(task_serializer='json',accept_content=['json'],result_serializer='json',
    task_acks_late=True,worker_prefetch_multiplier=1,task_reject_on_worker_lost=True,
    task_soft_time_limit=720,task_time_limit=750,broker_connection_retry_on_startup=True,
    broker_transport_options={'queue_order_strategy':'priority','priority_steps':[0,3,6,9]},
    beat_schedule={'outbox':{'task':'classbridge.dispatch','schedule':.5},'expire-audio':{'task':'classbridge.expire_audio','schedule':3600.0},
                   'recover-abandoned':{'task':'classbridge.recover_abandoned','schedule':60.0},
                   'account-deletions':{'task':'classbridge.account_deletions','schedule':5.0,'options':{'expires':5}}})


@signals.worker_init.connect
@signals.beat_init.connect
def _require_worker_database(sender, **kwargs):
    if sender.app is not celery_app:
        return
    try:
        check_db()
    except DatabaseStartupError as exc:
        # Celery's signal dispatcher catches Exception. SystemExit aborts the
        # command before a worker or scheduler can access business tables.
        raise SystemExit(str(exc)) from None


class PendingRemoteTask(Exception):pass


async def translate(db,task):
    from app.providers.aliyun import AliyunProvider
    from app.providers.errors import ProviderError
    from app.services.translation import (
        bounded_translation, spec_digest, translation_spec, validated_legacy_translation,
    )
    from app.services.translation_languages import target_name, translation_terms

    row = db.get(SegmentRevision, task.payload['segment_id'])
    if not row:
        return {'skipped': 'source_deleted'}
    session = db.get(Session, row.session_id)
    if not session or task.session_id != session.id or task.user_id != session.user_id:
        raise ProviderError('translation_source_mismatch', '翻译任务与原文归属不一致。')
    latest = db.query(SegmentRevision).filter_by(session_id=row.session_id, sentence_id=row.sentence_id).order_by(
        SegmentRevision.source_revision.desc()).first()
    if latest.id != row.id or latest.status != 'final':
        return {'skipped': 'superseded_source'}
    language = task_target(task, session, row.id)
    if language is None or task.payload.get('source_revision', row.source_revision) != row.source_revision:
        raise ValueError('翻译任务语言或原文版本与会话不一致')
    if task.idempotency_key != f'translate:{row.id}':
        legacy = db.query(ProcessingTask).filter_by(idempotency_key=f'translate:{row.id}', kind='translate').first()
        if (legacy and legacy.user_id == task.user_id and legacy.session_id == task.session_id
                and task_target(legacy, session, row.id) == language):
            return {'skipped': 'legacy_translation_task_owns_language'}
    if db.query(Translation).filter_by(segment_id=row.id, target_language=language).first():
        return {'skipped': 'translation_already_saved'}
    if session.mode == 'demo':
        return {'skipped': 'demo_translation_committed_atomically'}
    user = db.get(User, session.user_id)
    if not user or user.status != 'active' or user.must_change_password:
        return {'skipped': 'account_unavailable'}
    terms = (user.settings or {}).get('terms', [])
    reused = None
    spec = translation_spec(settings, terms, language)
    digest = spec_digest(spec)
    # A timestamp-only formal correction still gets its own source/translation
    # versions and events. Reuse only a proven complete, same-spec formal result.
    prior=db.query(Translation,SegmentRevision).join(SegmentRevision,Translation.segment_id==SegmentRevision.id).filter(
        SegmentRevision.session_id==row.session_id,SegmentRevision.stream_id==row.stream_id,
        SegmentRevision.sentence_id==row.sentence_id,SegmentRevision.source_revision<row.source_revision,
        SegmentRevision.text==row.text,SegmentRevision.status=='final',Translation.target_language==language
    ).order_by(SegmentRevision.source_revision.desc(),Translation.translation_revision.desc()).first()
    if prior:
        previous=db.query(ProcessingTask).filter(ProcessingTask.idempotency_key.in_([
            translation_task_key(prior[1].id, language), f'translate:{prior[1].id}'
        ])).filter_by(status='completed',user_id=session.user_id,session_id=session.id).all()
        for completed in previous:
            if task_target(completed,session,prior[1].id)!=language:continue
            proof=completed.result or {}
            if (proof.get('translation_complete') is True and proof.get('translation_spec_digest')==digest
                and proof.get('translation_text_digest')==hashlib.sha256(prior[0].text.encode()).hexdigest()
                and prior[0].text.strip()):
                reused=prior[0].text
                break
    if reused is None:
        reused = validated_legacy_translation(task.payload.get('preview_candidate'), row, spec, now())
    if reused is None and ('preview_handoff' in task.payload or task.payload.get('preview_failed')):
        raise ProviderError('preview_outcome_unknown', '历史翻译结果不确定，已保留原文并停止自动重复请求。')

    source_id, source_text, session_id, task_id = row.id, row.text, session.id, task.id
    execution_time = now()
    queue_wait, clock_skew = wall_queue_ms(task.created_at, execution_time)
    source_wait, _ = wall_queue_ms(row.created_at, execution_time)
    if reused is not None:
        translated = reused
        model_timing = {}
    else:
        emit(db, session, 'translation.started', stream_id=row.stream_id, sentence_id=row.sentence_id,
             source_revision=row.source_revision, task_id=task.id, target_language=language)
        db.commit()  # Release transaction before waiting for the provider.
        timing = TranslationTiming()
        pieces = []
        size = 0
        async with contextlib.aclosing(bounded_translation(
            AliyunProvider(), source_text, settings, terms=translation_terms(terms, language),
            target_lang=target_name(language), require_complete=True,
        )) as stream:
            async for delta in stream:
                if not delta:
                    continue
                timing.token()
                size += len(delta)
                if size > settings.translation_max_chars:
                    raise ProviderError('translation_too_long', '译文超过长度上限，未保存不完整结果。')
                pieces.append(delta)
        translated = ''.join(pieces)
        model_timing = timing.finish()
    if not translated.strip():
        raise ProviderError('format_error', '翻译服务未返回文本，原文已保留。')

    user_id = session.user_id
    db.expire_all()
    if not lock_account(db, user_id, statuses=ACCEPT_RESULTS):
        return {'skipped': 'account_deleting'}
    current = lock_transcript_session(db, session_id)
    row = db.get(SegmentRevision, source_id)
    if not row:
        return {'skipped': 'source_deleted'}
    current_task = db.get(ProcessingTask, task_id)
    if (not current or not current_task or current_task.status != 'running'
            or not _matches_translation_source(current_task, current, row)
            or task_target(current_task, current, row.id) != language):
        return {'skipped': 'source_or_task_changed'}
    source_to_translation, _ = wall_queue_ms(row.created_at, now())
    previous_latency = row.latency or {}
    source_delay = max(0, int(previous_latency.get('source_final_ms', 0)))
    latency = {
        **previous_latency,
        'translation_final_ms': source_delay + source_to_translation,
        'final_source_to_translation_ms': source_to_translation,
        'translation_queue_ms': queue_wait,
        **model_timing,
        'translation_reused': reused is not None,
        'translation_clock': 'server_estimate_from_source_audio_end',
        'translation_queue_clock': 'wall_task_created_to_attempt_start',
        'translation_queue_clock_skew': clock_skew,
    }
    if len(current.target_languages)==1:
        row.latency=latency  # Legacy single-target consumer and historical latency reports.
    saved = save_translation(db, source_id, translated, target_language=language, latency=latency)
    if saved is None:
        db.rollback()
        return {'skipped': 'source_superseded_or_translation_saved'}
    # execute_task commits the complete translation, event, and task result together.
    return {
        'segment_id': source_id, 'target_language': language, 'latency':latency,
        'reused': reused is not None, 'translation_queue_ms': queue_wait,
        'translation_reused': int(reused is not None), 'translation_fallback_requests': int(reused is None),
        'translation_spec_digest': digest, 'translation_text_digest': hashlib.sha256(translated.encode()).hexdigest(),
        'translation_complete': True, 'final_source_to_translation_ms': source_to_translation, **model_timing,
    }


async def reprocess(db,task):
    from app.providers.aliyun import AliyunProvider, ProviderError, normalize_filetrans
    from app.services.storage import get_storage
    provider=AliyunProvider();payload=dict(task.payload)
    session=db.get(Session,task.session_id)
    if not session:return {'skipped':'session_deleted'}
    if session.status in ('preparing','recording','processing'):raise ValueError('请停止录音并等待收尾后再执行会后校正')
    session_id=session.id;task_id=task.id;user_id=task.user_id
    if session.user_id!=user_id:raise ValueError('会后校正任务归属不匹配')
    jobs=dict(payload.get('remote_jobs',{}));done=list(payload.get('completed_audio_ids',[]))
    for audio_id in payload['audio_ids']:
        if audio_id in done:continue
        audio=db.get(AudioAsset,audio_id)
        if not audio or audio.status!='ready':continue
        if audio.session_id!=session_id:raise ValueError('音频不属于当前会话')
        expiry=audio.expires_at.replace(tzinfo=timezone.utc) if audio.expires_at.tzinfo is None else audio.expires_at
        if expiry<=now():raise ValueError('音频已超过保留期限，不能进行会后校正')
        snapshots=dict(payload.get('source_snapshots',{}))
        if audio_id not in snapshots:
            snapshots[audio_id]={s.sentence_id:s.source_revision for s in latest_segments(db,session_id) if s.stream_id==audio.stream_id}
            payload['source_snapshots']=snapshots;task.payload=dict(payload);db.commit()
        job=jobs.get(audio_id)
        if job=='submission_uncertain':
            raise ValueError('文件转写提交结果不确定，已停止自动重试以避免重复付费；请先检查云端任务')
        if not job:
            if not business_access(db,user_id):
                return {'skipped':'account_unavailable'}
            # Persist intent before submission. A process crash in this window must not silently submit again.
            jobs[audio_id]='submission_uncertain';payload['remote_jobs']=jobs;task.payload=dict(payload);db.commit()
            job=await provider.submit_filetrans(get_storage().signed_url(audio.storage_key,ttl=3600))
            jobs[audio_id]=job;payload['remote_jobs']=dict(jobs);task.payload=dict(payload);db.commit()
        result=await provider.poll_filetrans(job)
        if result is None:raise PendingRemoteTask()
        # Validate the complete result before touching any stable source version.
        sentences=normalize_filetrans(result)
        if not sentences:
            raise ProviderError('empty_transcript','会后识别未返回可用文字，已保留现有字幕；不会用空结果替换原文。')
        db.expire_all()
        if not lock_account(db, user_id, statuses=ACCEPT_RESULTS):
            return {'skipped': 'account_deleting'}
        session=lock_transcript_session(db,session_id);audio=db.get(AudioAsset,audio_id);task=db.get(ProcessingTask,task_id)
        if not session or not audio or not task:return {'skipped':'source_deleted'}
        if session.user_id!=user_id or audio.session_id!=session_id:raise ValueError('音频归属已变更')
        if session.status in ('preparing','recording','processing'):raise ValueError('录音重新开始，会后校正结果未覆盖当前字幕')
        # File timestamps are relative to each recorded connection; preserve its true offset.
        old_rows=[s for s in latest_segments(db,session.id) if s.stream_id==audio.stream_id]
        if {s.sentence_id:s.source_revision for s in old_rows}!=snapshots[audio_id]:
            raise ProviderError('source_changed','转写期间原文版本已变化，已保留新版本；请核对后再整理。')
        matched=set()
        for index,sentence in enumerate(sentences):
            text=sentence['text'].strip()
            start=audio.offset_ms+sentence['start_ms'];end=audio.offset_ms+sentence['end_ms']
            # Match by overlap where possible; inserted sentences get a durable new identity.
            matches=[s for s in old_rows if s.sentence_id not in matched and max(s.start_ms,start)<min(s.end_ms,end)]
            best=max(matches,key=lambda s:min(s.end_ms,end)-max(s.start_ms,start)) if matches else None
            if best:matched.add(best.sentence_id)
            sid=best.sentence_id if best else f'{audio.stream_id}:file:{job}:{index}'
            latest=db.query(SegmentRevision).filter_by(session_id=session.id,sentence_id=sid).order_by(SegmentRevision.source_revision.desc()).first()
            revision=latest.source_revision+1 if latest else 1
            save_final(db,session.id,audio.stream_id,sid,revision,text,start,end,provenance='filetrans',force=True,commit=False)
            corrected=db.query(SegmentRevision).filter_by(session_id=session.id,sentence_id=sid,source_revision=revision).one()
            corrected.speaker=sentence['speaker']
        # A split/merge may leave original sentence identities unmatched. A new retired
        # revision removes them from current reading/retrieval without erasing old citations.
        for old in old_rows:
            if old.sentence_id in matched:continue
            retired=SegmentRevision(session_id=session.id,stream_id=audio.stream_id,sentence_id=old.sentence_id,
                source_revision=old.source_revision+1,start_ms=old.start_ms,end_ms=old.end_ms,text=old.text,
                mode=session.mode,status='retired',provenance='filetrans',latency={})
            db.add(retired);db.flush()
            emit(db,session,'segment.updated',stream_id=audio.stream_id,sentence_id=old.sentence_id,
                source_revision=retired.source_revision,translation_revision=0,start_ms=old.start_ms,end_ms=old.end_ms,
                status='retired',message='会后校正已合并或替换此片段，原引用仍可追溯')
        done.append(audio_id);payload['completed_audio_ids']=done;task.payload=dict(payload);db.commit()
    enqueue(db,session.user_id,'summarize',f'summary:reprocess:{task.id}',{'session_id':session.id,'user_id':session.user_id},session_id=session.id)
    db.commit();return {'corrected_audio_ids':done,'source':'filetrans','original_revisions_preserved':True}


def _matches_translation_source(task, session, source):
    return (task.payload.get('segment_id') == source.id and source.session_id == session.id
            and task.session_id == session.id and task.user_id == session.user_id
            and task.payload.get('source_revision', source.source_revision) == source.source_revision)


def _task_failed_event(db, task, code):
    session=db.get(Session,task.session_id) if task.session_id else None
    if not session or session.user_id!=task.user_id:return
    fields={}
    if task.kind=='translate':
        source=db.get(SegmentRevision,task.payload.get('segment_id')) if task.payload.get('segment_id') else None
        if not source or not _matches_translation_source(task,session,source):return
        language=task_target(task,session,source.id)
        if language is None:return
        fields=dict(stream_id=source.stream_id,sentence_id=source.sentence_id,
                    source_revision=source.source_revision,target_language=language)
    emit(db,session,'processing.failed',code=code,message=task.error,status=task.status,
         task_id=task.id,task_kind=task.kind,**fields)


async def execute_task(task_id):
    with SessionLocal() as db:
        task=db.get(ProcessingTask,task_id)
        if task and task.kind==RETIRED_TASK_KIND:
            # Broker deliveries from the old release must never reach a model,
            # even when a retry or an abandoned running task is replayed.
            cancel_retired_task(task);db.commit();return
        if not task or task.status not in ('pending','retry'):return
        if task.kind != 'cleanup_session_files':
            if not lock_account(db, task.user_id, business=True):return
            task = db.get(ProcessingTask, task_id, populate_existing=True)
            if not task or task.status not in ('pending','retry'):return
        from app.services.audio_pressure import deferred_sessions
        if task.kind in ('summarize','index_segment') and task.session_id in deferred_sessions():return
        if task.kind == 'translate' and (task.attempts or task.payload.get('preview_handoff')):
            # Recover an older release that saved the result before completing the task.
            source = db.get(SegmentRevision, task.payload['segment_id']) if task.payload.get('segment_id') else None
            session = db.get(Session, task.session_id) if source else None
            language=task_target(task,session,source.id) if session and _matches_translation_source(task,session,source) else None
            if (language
                and db.query(Translation).filter_by(segment_id=source.id, source_revision=source.source_revision,
                    target_language=language).first()):
                task.status = 'completed'
                task.result = {**(task.result or {}), 'skipped': 'translation_already_saved'}
                task.error = None
                db.commit()
                return
        if task.kind == 'translate' and task.payload.get('preview_handoff'):
            from app.services.translation_dispatch import handoff_pending
            if handoff_pending(task.payload, now()):
                return
        if task.attempts>=task.max_attempts or (task.kind=='translate' and task.attempts):
            task.status='failed';task.error='已达到有限重试上限'
            _task_failed_event(db,task,'task_attempt_limit')
            db.commit();return
        claimed=db.execute(update(ProcessingTask).where(ProcessingTask.id==task_id,
            ProcessingTask.status.in_(['pending','retry'])).values(status='running',attempts=ProcessingTask.attempts+1,updated_at=now()))
        if claimed.rowcount!=1:db.rollback();return
        db.commit()
        task=db.get(ProcessingTask,task_id,populate_existing=True)
        if not task or task.status!='running':return
        export_key = None
        try:
            if task.kind=='translate': result=await translate(db,task)
            elif task.kind=='reprocess': result=await reprocess(db,task)
            elif task.kind=='export':
                from app.api.sessions import export_text
                from app.services.exporting import render_pdf
                from app.services.storage import get_storage
                row=db.get(Session,task.session_id)
                if not row or row.user_id!=task.user_id:return
                session_id=task.session_id
                user_id=task.user_id
                format=task.payload.get('format','pdf')
                title=task.payload.get('title',row.title)
                content = export_text(db, row, format == 'md', include_source=task.payload.get('include_source', True),
                                      include_unconfirmed=task.payload.get('include_unconfirmed', False),
                                      target_languages=task.payload.get('target_languages'), title=title)
                key = f'exports/{row.id}/{task.id}.{format}'
                db.commit()
                value=await asyncio.to_thread(render_pdf,content,title) if format=='pdf' else content.encode('utf-8')
                db.expire_all()
                if not lock_account(db,user_id,statuses=ACCEPT_RESULTS):return
                row=lock_transcript_session(db,session_id)
                task=db.get(ProcessingTask,task_id)
                if not row or row.user_id!=user_id or not task or task.status!='running':return
                # Reset and delete use the same database lock. Render before taking it.
                export_key=key
                get_storage().put(key,value);result={'storage_key':key}
            elif task.kind=='cleanup_session_files':
                from app.services.storage import cleanup_session_files
                await asyncio.to_thread(cleanup_session_files, task.payload)
                result={'cleaned':True}
            else:
                from app.services.knowledge import handle_task
                result=await handle_task(task.kind,task.payload,db)
            task=db.get(ProcessingTask,task_id)
            if task and task.status=='running':
                task.status='completed';task.result=result or {};task.error=None;task.updated_at=now()
                if 'preview_candidate' in task.payload:task.payload={k:v for k,v in task.payload.items() if k!='preview_candidate'}
                db.commit()
        except PendingRemoteTask:
            db.rollback();task=db.get(ProcessingTask,task_id)
            if task and lock_account(db,task.user_id,statuses=ACCEPT_RESULTS):
                polls=int(task.payload.get('poll_count',0))+1
                task.payload={**task.payload,'poll_count':polls}
                # Polling an existing cloud job does not submit another paid inference.
                task.attempts=max(0,task.attempts-1);task.status='retry' if polls<180 else 'failed'
                task.error=None if polls<180 else '文件转写等待超过允许轮询次数';task.updated_at=now();db.commit()
        except Exception as exc:
            db.rollback();task=db.get(ProcessingTask,task_id)
            if export_key and task and task.status=='running':
                from app.services.storage import get_storage
                try:
                    get_storage().delete(export_key)
                except Exception:
                    logger.warning('export_cleanup_failed task_id=%s',task_id)
            if not task:return
            if task.kind!='cleanup_session_files' and not lock_account(db,task.user_id,statuses=ACCEPT_RESULTS):return
            from app.providers.errors import ProviderError
            retryable=task.kind=='cleanup_session_files' or (task.kind!='translate' and isinstance(exc,ProviderError) and exc.retryable)
            task.error=exc.message if isinstance(exc,ProviderError) else (str(exc)[:500] if isinstance(exc,ValueError) else '后台处理失败，请查看服务端错误类型')
            task.status='retry' if retryable and task.attempts<task.max_attempts else 'failed'
            task.updated_at=now()
            _task_failed_event(db,task,getattr(exc,'code','task_failed'))
            db.commit();logger.warning('task_failed kind=%s code=%s attempt=%d',task.kind,getattr(exc,'code',type(exc).__name__),task.attempts)


@celery_app.task(name='classbridge.execute')
def process_task(task_id):asyncio.run(execute_task(task_id))


def pending_task_ids(db):
    if cancel_retired_tasks(db):db.commit()
    current=now()
    query=db.query(ProcessingTask).join(User,User.id==ProcessingTask.user_id).filter(
        ProcessingTask.status.in_(['pending','retry']),
        or_(ProcessingTask.kind=='cleanup_session_files',and_(User.status=='active',User.must_change_password.is_(False))))
    from app.services.audio_pressure import deferred_sessions
    pressured=deferred_sessions()
    if pressured:
        query=query.filter(or_(ProcessingTask.kind.notin_(['summarize','index_segment']),
            ProcessingTask.session_id.is_(None),ProcessingTask.session_id.notin_(pressured)))
    # Defer, never delete, optional work while a recording has substantial backlog.
    busy=select(ProcessingTask.session_id).join(Session,Session.id==ProcessingTask.session_id).where(
        Session.status.in_(['preparing','recording','processing']),
        ProcessingTask.kind!='translate',
        ProcessingTask.status.in_(['pending','retry','running'])).group_by(ProcessingTask.session_id).having(
        func.count(ProcessingTask.id)>=settings.processing_backlog_degraded)
    query=query.filter(or_(ProcessingTask.kind.notin_(['summarize','index_segment']),
        ProcessingTask.session_id.is_(None),ProcessingTask.session_id.notin_(busy)))
    # Filter retry backoff before limit so sleeping retries cannot hide ready work.
    due = or_(
        *[and_(ProcessingTask.attempts==n, ProcessingTask.updated_at<=current-timedelta(seconds=min(30,2**max(1,n))))
          for n in range(5)],
        and_(ProcessingTask.attempts>=5, ProcessingTask.updated_at<=current-timedelta(seconds=30)),
    )
    query=query.filter(or_(ProcessingTask.status=='pending',due))
    priority=case((ProcessingTask.kind=='translate',0),
        (ProcessingTask.kind.in_(['export','reprocess','parse_document']),1),else_=2)
    # Rotate ready work across sessions and let non-translation work enter each round.
    rank=func.row_number().over(
        partition_by=(func.coalesce(ProcessingTask.session_id,ProcessingTask.id), priority),
        order_by=(ProcessingTask.created_at,ProcessingTask.id))
    rows=query.order_by(rank,priority,ProcessingTask.created_at,ProcessingTask.id).limit(50).all()
    return [t.id for t in rows if t.status=='pending' or (current-(t.updated_at.replace(tzinfo=timezone.utc) if t.updated_at.tzinfo is None else t.updated_at)).total_seconds()>=min(30,2**max(1,t.attempts))]


@celery_app.task(name='classbridge.dispatch')
def dispatch_outbox():
    with SessionLocal() as db:
        for task_id in pending_task_ids(db):
            box=db.query(Outbox).filter_by(task_id=task_id).first()
            if box and box.dispatched_at:
                age,_=wall_queue_ms(box.dispatched_at,now())
                if age<30000:continue # Durable outbox recovers lost broker delivery.
            task=db.get(ProcessingTask,task_id)
            if not task:continue
            waiting_ms,_=wall_queue_ms(task.created_at,now())
            process_task.apply_async(args=[task_id],priority=0 if task.kind=='translate' or waiting_ms>=30000 else 6)
            if box:box.dispatched_at=now()
            db.commit()


@celery_app.task(name='classbridge.expire_audio')
def expire_audio():
    from app.services.storage import delete_audio_files
    from app.services.user_deletion import purge_audit
    with SessionLocal() as db:
        purge_audit(db)
        for asset in db.query(AudioAsset).filter(AudioAsset.status.in_(['ready','failed','empty']),AudioAsset.expires_at<now()).all():
            delete_audio_files(asset);asset.status='expired'
        db.commit()


@celery_app.task(name='classbridge.recover_abandoned')
def recover_abandoned():
    with SessionLocal() as db:
        cancel_retired_tasks(db)
        overdue = db.query(ProcessingTask).join(User,User.id==ProcessingTask.user_id).filter(
            ProcessingTask.status=='running', ProcessingTask.updated_at<now()-timedelta(minutes=15),
            or_(ProcessingTask.kind=='cleanup_session_files', User.status.in_(ACCEPT_RESULTS)))
        for task in overdue:
            if task.kind=='cleanup_session_files' and task.attempts<task.max_attempts:
                task.status='retry'
                continue
            # Recovery is deliberately conservative for chargeable operations.
            task.status='failed';task.error='后台进程中断，结果不确定；已停止自动重试以避免重复调用'
            _task_failed_event(db,task,'worker_interrupted')
        db.commit()


@celery_app.task(name='classbridge.account_deletions', ignore_result=True)
def process_account_deletions():
    from app.services.user_deletion import UserDeletionService, pending_deletions
    with SessionLocal() as db:
        job_ids = pending_deletions(db)
    for job_id in job_ids:
        with SessionLocal() as db:
            UserDeletionService().execute(db, job_id)


async def local_worker_loop():
    active={};last_cleanup=0
    deletion_worker=None;last_deletion_check=0
    from app.services import translation_dispatch
    wakeup=asyncio.Event()
    translation_dispatch.worker_loop=asyncio.get_running_loop()
    translation_dispatch.worker_wakeup=wakeup
    try:
        while True:
            wakeup.clear()
            active={tid:pair for tid,pair in active.items() if not pair[1].done()}
            if len(active)<2:
                with SessionLocal() as db:
                    ids=pending_task_ids(db)
                    kinds=dict(db.execute(select(ProcessingTask.id,ProcessingTask.kind)
                                          .where(ProcessingTask.id.in_(ids))).all())
                ids=[tid for tid in ids if tid in kinds]
                if any(kind=='translate' for kind,_ in active.values()):
                    ids=sorted(ids,key=lambda tid:kinds[tid]=='translate')
                for tid in ids:
                    if tid in active:continue
                    if len(active)>=2:break
                    # Keep total concurrency at two; reserve capacity for final
                    # translation instead of starting more paid workers.
                    if (kinds[tid]!='translate'
                        and any(kind!='translate' for kind,_ in active.values())):continue
                    active[tid]=(kinds[tid],asyncio.create_task(execute_task(tid)))
            if asyncio.get_running_loop().time()-last_cleanup>60:
                for maintain in (expire_audio,recover_abandoned):
                    try:maintain()
                    except Exception as exc:
                        logger.warning('maintenance_failed task=%s error_type=%s',maintain.name,type(exc).__name__)
                last_cleanup=asyncio.get_running_loop().time()
            if (deletion_worker is None or deletion_worker.done()) and asyncio.get_running_loop().time()-last_deletion_check>=5:
                if deletion_worker:
                    try:deletion_worker.result()
                    except Exception:logger.error('account_deletion_worker_failed')
                last_deletion_check=asyncio.get_running_loop().time()
                deletion_worker=asyncio.create_task(asyncio.to_thread(process_account_deletions))
            try:await asyncio.wait_for(wakeup.wait(),timeout=settings.translation_poll_seconds)
            except asyncio.TimeoutError:pass
    finally:
        translation_dispatch.worker_loop=None;translation_dispatch.worker_wakeup=None
        for _,task in active.values():task.cancel()
        for _,task in active.values():
            with contextlib.suppress(asyncio.CancelledError):await task
        if deletion_worker is not None:
            await asyncio.gather(deletion_worker,return_exceptions=True)


async def isolated_local_worker_loop():
    """One owned thread/loop; DB Sessions and transactions never cross threads.

    Local concurrency and Outbox behavior remain unchanged. Cancellation reaches
    the owned loop, and joins it before API shutdown can release resources.
    """
    import threading
    stop=threading.Event();owned={}
    async def entry():
        owned.update(loop=asyncio.get_running_loop(),task=asyncio.current_task())
        if stop.is_set():return
        try:await local_worker_loop()
        except asyncio.CancelledError:
            if not stop.is_set():raise
    runner=asyncio.create_task(asyncio.to_thread(lambda:asyncio.run(entry())))
    try:await asyncio.shield(runner)
    except asyncio.CancelledError:
        stop.set()
        loop=owned.get('loop');task=owned.get('task')
        if loop and not loop.is_closed():
            try:loop.call_soon_threadsafe(task.cancel)
            except RuntimeError:
                if not loop.is_closed():raise
        await runner
        raise
