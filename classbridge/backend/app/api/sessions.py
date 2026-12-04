from io import BytesIO
from html import escape
from datetime import datetime, timezone
import hashlib
import json
import logging
import unicodedata
from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import Response
from app.schemas.sessions import CreateSession, ExportRequest, SessionTargets
from typing import Literal
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import func
from sqlalchemy.orm import Session as DBSession
from app.api.auth import current_user
from app.config import settings
from app.db import get_db
from app.models import User, Session, SegmentRevision, Translation, Event, Stage, AudioAsset, RecognitionStream, Chunk, Chat, Citation, ProcessingTask, Outbox, Fact, ActionItem, Document, uid
from app.services.events import latest_segments, serialize_segment, serialize_segments, enqueue, emit, unconfirmed_segments, lock_transcript_session
from app.services.timing import captured_duration_ms
from app.services.retired_tasks import RETIRED_TASK_KIND
from app.schemas.stages import stage_text
from app.services.translation_languages import default_target_codes, legacy_target, requested_target_codes, SupportedTargetLanguage, LANGUAGES
from app.services.session_folders import FolderSelection, lock_owner, owned_folder
from app.services.session_workspace import list_workspace, navigation, pinned_ids, search_sessions, utc_iso

router = APIRouter(prefix='/api/sessions', tags=['Sessions'])
logger = logging.getLogger(__name__)


def owned_session(db, session_id, user_id):
    row = db.query(Session).filter_by(id=session_id,user_id=user_id).first()
    if not row: raise HTTPException(404,detail={'code':'not_found','message':'会话不存在'})
    return row


def stage_dict(row,current_versions=None):
    return {'id':row.id,'topic':stage_text(row.topic,'阶段重点'),'summary':stage_text(row.summary),'knowledge_points':row.knowledge_points,
            'terms':row.terms,'decisions':row.decisions,'action_items':row.action_items,'sources':row.sources,
            'source_sentence_ids':[s.get('sentence_id') for s in row.sources if s.get('sentence_id')],
            'mode':row.mode,'created_at':row.created_at.isoformat(),
            'superseded':current_versions is not None and any(current_versions.get(s.get('sentence_id'))!=s.get('source_revision') for s in row.sources)}


def session_dict(db, row, detail=False, *, status_only=False):
    audio = db.query(AudioAsset).filter_by(session_id=row.id).all()
    result = {'id':row.id,'folder_id':row.folder_id,'title':row.title,'kind':row.kind,'mode':row.mode,'status':row.status,
      'target_language':legacy_target(row.target_languages), 'target_languages':row.target_languages,
      'target_languages_locked':row.target_languages_locked,
      'retain_audio':row.retain_audio,'created_at':utc_iso(row.created_at),'duration_ms':row.duration_ms,
      'asr_profile_id':row.asr_profile_id,'asr_snapshot':row.asr_snapshot,
      'event_seq':row.event_seq,'active_stream_id':row.active_stream_id,'captured_ms':captured_duration_ms(db,row.id),
      'audio_status':'available' if any(a.status=='ready' for a in audio) else ('recording' if any(a.status=='writing' for a in audio) else 'not_saved')}
    if detail:
        recent=db.query(Event).filter(Event.session_id==row.id,Event.type.in_(['session.state','processing.failed'])).order_by(Event.event_seq.desc()).limit(30).all()
        diagnostic_events=[e for e in recent if e.payload.get('diagnostics') and not e.payload.get('task_kind')]
        current=next((e for e in diagnostic_events if not row.active_stream_id or e.payload.get('stream_id')==row.active_stream_id),None)
        result['capture_diagnostic_event']=current.payload if current else None
        history={}
        for e in diagnostic_events:
            history.setdefault(e.payload.get('stream_id'),{**e.payload,'diagnostic_saved_at':e.created_at.replace(tzinfo=timezone.utc).isoformat()})
        result['capture_diagnostic_history']=list(history.values())[:10]
        owner=db.get(User,row.user_id)
        result['speaker_names']=(owner.settings or {}).get('speaker_maps',{}).get(row.id,{}) if owner else {}
        stages = db.query(Stage).filter_by(session_id=row.id).order_by(Stage.created_at).all()
        if status_only:
            cited = list({source['sentence_id'] for stage in stages for source in stage.sources if source.get('sentence_id')})
            current_versions = {}
            latest = func.max(SegmentRevision.source_revision).over(partition_by=SegmentRevision.sentence_id)
            # Only read versions for citations that can affect a stage's status.
            for index in range(0, len(cited), 500):
                revisions = db.query(SegmentRevision.sentence_id, SegmentRevision.source_revision,
                                     SegmentRevision.status, latest.label('latest')).filter(
                    SegmentRevision.session_id == row.id,
                    SegmentRevision.sentence_id.in_(cited[index:index + 500]),
                ).subquery()
                current_versions.update(db.query(revisions.c.sentence_id, revisions.c.source_revision).filter(
                    revisions.c.source_revision == revisions.c.latest, revisions.c.status == 'final',
                ).all())
        else:
            current_segments=latest_segments(db,row.id)
            current_versions={s.sentence_id:s.source_revision for s in current_segments}
            result['segments'] = serialize_segments(db,row,current_segments)
            result['unconfirmed_segments'] = unconfirmed_segments(db,row.id)
            result['cleared_seq'] = db.query(func.max(Event.event_seq)).filter(
                Event.session_id == row.id, Event.type == 'session.state', Event.payload['cleared'].as_boolean().is_(True),
            ).scalar()
            result['gaps'] = [e.payload for e in db.query(Event).filter_by(session_id=row.id,type='capture.gap').order_by(Event.event_seq).all()]
        result['stages'] = [stage_dict(s,current_versions) for s in stages]
        result['asr_streams']=[{'stream_id':s.id,'offset_ms':s.offset_ms,'snapshot':s.asr_snapshot} for s in db.query(RecognitionStream).filter_by(session_id=row.id).order_by(RecognitionStream.created_at)]
        result['tasks'] = [{'id':t.id,'kind':t.kind,'status':t.status,'error':t.error} for t in db.query(ProcessingTask).filter_by(session_id=row.id).filter(ProcessingTask.kind!=RETIRED_TASK_KIND).order_by(ProcessingTask.created_at.desc()).limit(30)]
        result['audio'] = [{'id':a.id,'offset_ms':a.offset_ms,'duration_ms':a.duration_ms,'status':a.status,'expires_at':a.expires_at.isoformat(),'gaps':a.gaps} for a in audio]
    return result


@router.get('')
def list_sessions(q: str = Query('',max_length=250), user: User = Depends(current_user), db: DBSession=Depends(get_db),
                  folder_id: str | None = Query(None, max_length=36), unfiled: bool = False,
                  view: Literal['legacy','workspace','navigation'] = 'legacy',
                  kind: Literal['classroom','meeting','interview'] | None = None,
                  mode: Literal['real','demo'] | None = None,
                  status: Literal['idle','preparing','recording','processing','stopped','completed','failed'] | None = None,
                  language: SupportedTargetLanguage | Literal['none'] | None = None,
                  audio: Literal['available','not_saved','recording'] | None = None,
                  created_from: datetime | None = None, created_before: datetime | None = None,
                  sort: Literal['newest','oldest','longest','shortest','title_asc','title_desc'] = 'newest',
                  limit: int = Query(40, ge=1, le=100), offset: int = Query(0, ge=0)):
    if view == 'navigation':
        return navigation(db, user)
    query = db.query(Session).filter_by(user_id=user.id)
    if folder_id is not None and unfiled:
        raise HTTPException(422, detail='不能同时指定文件夹和未分类')
    if folder_id is not None:
        owned_folder(db, user.id, folder_id)
        query = query.filter(Session.folder_id == folder_id)
    elif unfiled:
        query = query.filter(Session.folder_id.is_(None))
    if view == 'workspace':
        return list_workspace(db, user, term=q.strip(), folder_id=folder_id, unfiled=unfiled,
                              kind=kind, mode=mode, status=status, language=language, audio=audio,
                              created_from=created_from, created_before=created_before, sort=sort,
                              limit=limit, offset=offset)
    query = search_sessions(query, q.strip(), user.id, dialect=db.bind.dialect.name)
    return [session_dict(db,s) for s in query.order_by(Session.created_at.desc()).limit(500)]


class SessionManagement(BaseModel):
    model_config = {'extra': 'forbid'}
    title: str | None = None
    pinned: bool | None = None

    @field_validator('title')
    @classmethod
    def validate_title(cls, value):
        if value is None or not 1 <= len(value.strip()) <= 250 or any(
            unicodedata.category(char) == 'Cc' for char in value
        ):
            raise ValueError('会话名称须包含 1 到 250 个字符，且不能包含控制字符')
        return value.strip()


@router.patch('/{session_id}')
def update_session(session_id: str, body: SessionManagement, user: User = Depends(current_user),
                   db: DBSession = Depends(get_db)):
    lock_owner(db, user.id)
    row = owned_session(db, session_id, user.id)
    if body.title is not None:
        prevent_active(row)
        row.title = body.title
    if body.pinned is not None:
        db.refresh(user)
        ids = [item for item in pinned_ids(user) if item != row.id]
        user.settings = {**user.settings, 'workspace_pins': [row.id, *ids] if body.pinned else ids}
    db.commit()
    return {'id': row.id, 'title': row.title, 'pinned': row.id in pinned_ids(user)}


@router.post('',status_code=201)
def create_session(body: CreateSession,user: User=Depends(current_user),db:DBSession=Depends(get_db),
                   subtitle_protocol: int = Query(1, ge=1, le=2)):
    try:languages=requested_target_codes(body, lambda: default_target_codes(user.settings or {}))
    except ValueError as exc:raise HTTPException(422,detail=str(exc))
    require_subtitle_protocol(languages, subtitle_protocol)
    if body.mode=='demo' and languages!=['zh-CN'] and subtitle_protocol == 1:
        raise HTTPException(422,detail={'code':'demo_language_unsupported','message':'模拟演示仅支持简体中文；其他目标语言请选择真实模式。'})
    if body.mode=='demo' and languages!=['zh-CN'] and not settings.multilingual_subtitles_enabled:
        raise HTTPException(409, detail={'code':'multilingual_subtitles_disabled','message':'多语言字幕尚未启用'})
    if body.folder_id is not None:
        # Serialize with folder deletion and validate ownership before insertion.
        lock_owner(db, user.id)
        owned_folder(db, user.id, body.folder_id)
    asr_snapshot=None
    if body.mode=='real':
        from app.services.asr_profiles import select
        profile,asr_snapshot=select(db,user,body.asr_profile_id)
        body.asr_profile_id=profile.id
    else:body.asr_profile_id=None
    row = Session(user_id=user.id,**{**body.model_dump(),'target_languages':languages,
                                   'target_language':legacy_target(languages) or ''})
    row.asr_snapshot=asr_snapshot
    db.add(row);db.commit()
    return session_dict(db,row)


@router.patch('/{session_id}/folder')
def move_session(session_id: str, body: FolderSelection, user: User = Depends(current_user),
                 db: DBSession = Depends(get_db)):
    lock_owner(db, user.id)
    row = owned_session(db, session_id, user.id)
    if body.folder_id is not None:
        owned_folder(db, user.id, body.folder_id)
    row.folder_id = body.folder_id
    db.commit()
    return session_dict(db, row)


@router.get('/{session_id}')
def get_session(session_id:str,user:User=Depends(current_user),db:DBSession=Depends(get_db),
                subtitle_protocol: int = Query(1, ge=1, le=2)):
    row = owned_session(db,session_id,user.id)
    require_subtitle_protocol(row.target_languages, subtitle_protocol, writing=False)
    return session_dict(db,row,True)


@router.get('/{session_id}/status')
def get_session_status(session_id: str, user: User = Depends(current_user), db: DBSession = Depends(get_db),
                       subtitle_protocol: int = Query(1, ge=1, le=2)):
    row = owned_session(db, session_id, user.id)
    require_subtitle_protocol(row.target_languages, subtitle_protocol, writing=False)
    return session_dict(db, row, True, status_only=True)


@router.get('/{session_id}/exists')
def verify_session(session_id: str, user: User = Depends(current_user), db: DBSession = Depends(get_db)):
    owned_session(db, session_id, user.id)
    return {'id': session_id}


def require_subtitle_protocol(languages, protocol, *, writing=True):
    if len(languages) == 1:
        return
    if protocol != 2:
        raise HTTPException(409, detail={'code':'subtitle_protocol_required','message':'此会话需要新版字幕工作台'})
    if writing and not settings.multilingual_subtitles_enabled:
        raise HTTPException(409, detail={'code':'multilingual_subtitles_disabled','message':'多语言字幕尚未启用'})


@router.patch('/{session_id}/target-languages')
def change_session_targets(session_id: str, body: SessionTargets, user: User=Depends(current_user),
                           db: DBSession=Depends(get_db), subtitle_protocol: int = Query(1, ge=1, le=2)):
    # Capture preparation and language configuration share the owner lock.
    lock_owner(db, user.id)
    row = owned_session(db, session_id, user.id)
    row = lock_transcript_session(db, row.id)
    if row is None:
        raise HTTPException(404, detail={'code': 'not_found', 'message': '会话不存在'})
    prevent_active(row)
    try:
        languages = requested_target_codes(body, lambda: row.target_languages)
    except ValueError as exc:
        raise HTTPException(422, detail=str(exc)) from exc
    if row.target_languages_locked and languages != row.target_languages:
        raise HTTPException(409, detail={'code':'translation_targets_locked','message':'首次录音后翻译目标已固定'})
    require_subtitle_protocol(languages, subtitle_protocol)
    if row.mode == 'demo' and languages != ['zh-CN'] and (
        subtitle_protocol == 1 or not settings.multilingual_subtitles_enabled
    ):
        raise HTTPException(422, detail={'code':'demo_language_unsupported','message':'旧版演示仅支持简体中文'})
    row.target_languages = languages
    row.target_language = legacy_target(languages) or ''
    db.commit()
    return session_dict(db, row, True)


def prevent_active(row):
    if row.status in ('preparing','recording','processing'):
        raise HTTPException(409,detail={'code':'session_active','message':'请先停止录音并等待收尾后再操作'})


class ASRSelection(BaseModel):
    model_config={'extra':'forbid'}
    asr_profile_id: str=Field(min_length=1,max_length=36)


@router.patch('/{session_id}/asr-profile')
def change_asr(session_id:str,body:ASRSelection,user:User=Depends(current_user),db:DBSession=Depends(get_db)):
    from app.services.asr_profiles import lock_owner,select
    lock_owner(db,user.id);row=owned_session(db,session_id,user.id);prevent_active(row)
    if row.mode!='real':raise HTTPException(409,detail='模拟会话不使用付费 ASR 模型')
    profile,snapshot=select(db,user,body.asr_profile_id)
    row.asr_profile_id=profile.id;row.asr_snapshot=snapshot
    db.commit();return session_dict(db,row,True)


def remove_derived(db,row):
    referenced_chats=db.query(Citation.chat_id).filter_by(session_id=row.id)
    db.query(Chat).filter(Chat.id.in_(referenced_chats)).delete(synchronize_session=False)
    db.query(Chunk).filter_by(session_id=row.id,document_id=None).delete(synchronize_session=False)
    for cls in (Citation,Chat,Stage,ProcessingTask,Event,SegmentRevision):
        db.query(cls).filter_by(session_id=row.id).delete(synchronize_session=False)


def lock_owned_session(db, session_id, user_id):
    lock_owner(db, user_id)
    owned_session(db, session_id, user_id)
    row = lock_transcript_session(db, session_id)
    if row is None:
        raise HTTPException(404, detail={'code': 'not_found', 'message': '会话不存在'})
    return row


def queue_session_file_cleanup(db, row, *, documents):
    keys = set()
    for task in db.query(ProcessingTask).filter_by(session_id=row.id, kind='export'):
        keys.add((task.result or {}).get('storage_key') or f"exports/{row.id}/{task.id}.{task.payload.get('format', 'pdf')}")
    audio = db.query(AudioAsset).filter_by(session_id=row.id).all()
    keys.update(asset.storage_key for asset in audio)
    keys.update(doc.storage_key for doc in documents)
    cleanup = enqueue(db, row.user_id, 'cleanup_session_files', f'cleanup:{row.id}:{uid()}',
                      {'keys': sorted(keys), 'streams': [asset.stream_id for asset in audio]}) if keys or audio else None
    return audio, cleanup


def commit_session_removal(db, cleanup):
    db.commit()
    if cleanup is None:
        return
    from app.services.storage import cleanup_session_files
    task_id = cleanup.id
    try:
        cleanup_session_files(cleanup.payload)
        db.query(ProcessingTask).filter_by(id=task_id, status='pending').update(
            {'status': 'completed', 'result': {'cleaned': True}}, synchronize_session=False)
        db.commit()
    except Exception:
        db.rollback()
        logger.warning('session_file_cleanup_deferred task_id=%s', task_id)


@router.delete('/{session_id}/segments')
def clear_segments(session_id:str,user:User=Depends(current_user),db:DBSession=Depends(get_db)):
    row=lock_owned_session(db,session_id,user.id);prevent_active(row)
    audio, cleanup = queue_session_file_cleanup(db, row, documents=[])
    remove_derived(db,row)
    for asset in audio:
        db.delete(asset)
    db.query(RecognitionStream).filter_by(session_id=row.id).delete(synchronize_session=False)
    # event_seq never resets: reconnect cursors cannot confuse old and new generations.
    row.duration_ms=0
    row.status='idle';row.active_stream_id=None
    event_data = emit(db,row,'session.state',state='idle',status='idle',cleared=True)
    commit_session_removal(db, cleanup)
    return {'ok': True, 'event_seq': event_data['event_seq']}


@router.delete('/{session_id}')
def delete_session(session_id:str,user:User=Depends(current_user),db:DBSession=Depends(get_db)):
    row=lock_owned_session(db,session_id,user.id);prevent_active(row)
    db.refresh(user)
    if row.id in pinned_ids(user):
        user.settings = {**user.settings, 'workspace_pins': [item for item in pinned_ids(user) if item != row.id]}
    documents = db.query(Document).filter_by(session_id=row.id).all()
    _, cleanup = queue_session_file_cleanup(db, row, documents=documents)
    referenced_chats=db.query(Citation.chat_id).filter_by(session_id=row.id)
    db.query(Chat).filter(Chat.id.in_(referenced_chats)).delete(synchronize_session=False)
    # Delete session-linked documents alongside their originals; no orphan private files.
    for doc in documents:
        db.delete(doc)
    db.delete(row)
    commit_session_removal(db, cleanup)
    return {'ok':True}


@router.post('/{session_id}/summarize',status_code=202)
def summarize(session_id:str,user:User=Depends(current_user),db:DBSession=Depends(get_db)):
    row=lock_owned_session(db,session_id,user.id)
    rows=latest_segments(db,row.id)
    if not rows: raise HTTPException(409,detail={'code':'no_evidence','message':'尚无稳定原文可提取'})
    fingerprint=':'.join(f'{s.id}' for s in rows)
    key=hashlib.sha256(fingerprint.encode()).hexdigest()
    task=enqueue(db,user.id,'summarize',f'summary:{row.id}:{key}',{'session_id':row.id,'user_id':user.id},session_id=row.id)
    db.commit();return {'task_id':task.id,'status':task.status}


@router.post('/{session_id}/reprocess',status_code=202)
def reprocess(session_id:str,user:User=Depends(current_user),db:DBSession=Depends(get_db)):
    row=lock_owned_session(db,session_id,user.id);prevent_active(row)
    if row.mode!='real': raise HTTPException(409,detail={'code':'demo_audio_unavailable','message':'模拟会话没有真实音频，无法会后转写'})
    audio=db.query(AudioAsset).filter(AudioAsset.session_id==row.id,AudioAsset.status=='ready',AudioAsset.expires_at>datetime.now(timezone.utc)).all()
    if not audio: raise HTTPException(409,detail={'code':'audio_unavailable','message':'未保留可用音频，无法会后转写'})
    if not settings.dashscope_api_key: raise HTTPException(503,detail={'code':'missing_api_key','message':'服务器未配置模型密钥'})
    task=enqueue(db,user.id,'reprocess',f'reprocess:{row.id}:'+':'.join(a.id for a in audio),{'session_id':row.id,'user_id':user.id,'audio_ids':[a.id for a in audio]},session_id=row.id)
    db.commit();return {'task_id':task.id,'status':task.status}


@router.get('/{session_id}/versions/{sentence_id}')
def versions(session_id:str,sentence_id:str,user:User=Depends(current_user),db:DBSession=Depends(get_db)):
    owned_session(db,session_id,user.id)
    return [serialize_segment(db,r) for r in db.query(SegmentRevision).filter_by(session_id=session_id,sentence_id=sentence_id).order_by(SegmentRevision.source_revision)]


@router.patch('/{session_id}/speakers')
def map_speaker(session_id:str,body:dict,user:User=Depends(current_user),db:DBSession=Depends(get_db)):
    lock_owner(db, user.id)
    row=owned_session(db,session_id,user.id);prevent_active(row)
    mapping=body.get('mapping',{})
    if not isinstance(mapping,dict) or len(mapping)>100: raise HTTPException(422,'无效说话人映射')
    db.refresh(user)
    prefs=dict(user.settings or {});speakers=dict(prefs.get('speaker_maps',{}));speakers[session_id]={str(k)[:100]:str(v)[:100] for k,v in mapping.items()};prefs['speaker_maps']=speakers;user.settings=prefs
    db.commit();return {'mapping':speakers[session_id]}


def export_languages(row, requested, include_source):
    languages = list(row.target_languages) if requested is None else list(dict.fromkeys(requested))
    if any(code not in row.target_languages for code in languages) or not (include_source or languages):
        raise HTTPException(422, detail={'code': 'invalid_export_scope', 'message': '请选择原文或本会话配置的译文语言'})
    return languages


def export_time(start, end=None):
    def stamp(ms):
        return f'{ms // 60000:02}:{ms // 1000 % 60:02}'
    return stamp(start) if end is None else f'{stamp(start)}–{stamp(end)}'


def export_text(db, row, markdown=True, *, include_source=True, include_unconfirmed=False, target_languages=None, title=None):
    languages = export_languages(row, target_languages, include_source)
    heading = '## ' if markdown else ''
    labels = ' / '.join(LANGUAGES[code]['label'] for code in languages) or '无'
    lines = [('# ' if markdown else '') + (row.title if title is None else title),
             f'模式：{"模拟演示" if row.mode == "demo" else "真实识别"}', f'字幕翻译目标语言：{labels}', '']
    sources = latest_segments(db, row.id)
    segments = serialize_segments(db, row, sources)
    timeline = [(s.start_ms, 1, s, data) for s, data in zip(sources, segments, strict=True)]
    if include_source:
        timeline.extend((s['start_ms'], 2, None, s) for s in unconfirmed_segments(db, row.id))
    for event in db.query(Event).filter_by(session_id=row.id, type='capture.gap').order_by(Event.event_seq):
        data = event.payload
        timeline.append((data.get('start_ms') or data.get('end_ms') or 0, 0, None, data))
    for start, kind, source, data in sorted(timeline, key=lambda item: item[:2]):
        if kind == 0:
            lines.extend([f'{heading}{export_time(start)} · 录音事件', data.get('message') or data.get('gap_kind') or '采集状态待确认', ''])
            continue
        if kind == 2:
            end = data['end_ms'] if data.get('end_time_state') != 'unknown' else None
            lines.append(f'{heading}{export_time(start, end)} · 识别未完成，待确认')
            if include_unconfirmed:
                lines.append(data['text'])
            lines.append('')
            continue
        lines.append(f'{heading}{export_time(start, source.end_ms)} · 来源版本 {source.source_revision}')
        if include_source:
            lines.extend(['原文：', source.text])
        for code in languages:
            lane = data['translations'].get(code, {})
            status = lane.get('status')
            translated = lane.get('text') if status == 'final' else None
            lines.extend([f'{LANGUAGES[code]["label"]}：',
                          translated or ('（翻译失败）' if status == 'failed' else '（译文处理中）')])
        lines.append('')
    current_versions = {s.sentence_id: s.source_revision for s in sources}
    for stage in db.query(Stage).filter_by(session_id=row.id):
        if stage_dict(stage,current_versions)['superseded']:
            lines.append('【历史阶段：来源已更新，以下结论基于旧版本；请查看新版阶段及原句。】')
        lines.extend([f'{"## " if markdown else ""}{stage_text(stage.topic,"阶段重点")}',stage_text(stage.summary),''])
        for label, items in [('知识点',stage.knowledge_points),('术语',stage.terms),('明确决议',stage.decisions),('行动项',stage.action_items)]:
            if not items:continue
            lines.append(f'{"### " if markdown else ""}{label}')
            for item in items:
                text=item.get('text','')
                if item.get('owner'):text+=f" · 负责人：{item['owner']}"
                if item.get('due_original'):text+=f" · 日期原话：{item['due_original']}（{item.get('due_basis') or '待确认'}）"
                refs=', '.join(f"{source['sentence_id']} v{source['source_revision']}" for source in item.get('sources',[]))
                lines.append(f'- {text}' + (f' [来源：{refs}]' if refs else ''))
            lines.append('')
    return '\n'.join(lines)


@router.get('/{session_id}/export')
def export(session_id: str, format: Literal['md', 'txt', 'pdf'] = 'md', include_source: bool = True,
           include_unconfirmed: bool = False,
           include_translations: bool = True, target_languages: list[SupportedTargetLanguage] | None = Query(None),
           user: User = Depends(current_user), db: DBSession = Depends(get_db)):
    row=owned_session(db,session_id,user.id)
    content = export_text(db, row, format == 'md', include_source=include_source, include_unconfirmed=include_unconfirmed,
                          target_languages=target_languages if include_translations else [])
    headers={'Content-Disposition':f'attachment; filename="classbridge-{row.id}.{format}"'}
    if format!='pdf': return Response(content,media_type='text/markdown' if format=='md' else 'text/plain',headers=headers)
    from app.services.exporting import render_pdf
    return Response(render_pdf(content,row.title),media_type='application/pdf',headers=headers)


@router.post('/{session_id}/exports',status_code=202)
def queue_export(session_id:str,body:ExportRequest,user:User=Depends(current_user),db:DBSession=Depends(get_db)):
    row=lock_owned_session(db,session_id,user.id)
    requested = body.target_languages if 'target_languages' in body.model_fields_set else None
    languages = export_languages(row, requested, body.include_source)
    payload = {'title': row.title, 'format': body.format, 'include_source': body.include_source,
               'include_unconfirmed': body.include_unconfirmed, 'target_languages': languages}
    stage_ids = [id for id, in db.query(Stage.id).filter_by(session_id=row.id).order_by(Stage.id)]
    fingerprint = hashlib.sha256(json.dumps([1, row.event_seq, stage_ids, payload], sort_keys=True).encode()).hexdigest()
    task = enqueue(db, user.id, 'export', f'export:{row.id}:{fingerprint}', payload, session_id=row.id)
    db.commit();return {'task_id':task.id,'status':task.status}


def owned_export(db,session_id,task_id,user_id):
    owned_session(db,session_id,user_id)
    task=db.query(ProcessingTask).filter_by(id=task_id,session_id=session_id,user_id=user_id,kind='export').first()
    if not task:raise HTTPException(404,'导出任务不存在')
    return task


@router.get('/{session_id}/exports/{task_id}')
def export_status(session_id:str,task_id:str,user:User=Depends(current_user),db:DBSession=Depends(get_db)):
    task=owned_export(db,session_id,task_id,user.id)
    return {'task_id':task.id,'status':task.status,'error':task.error,
            'download_url':f'/api/sessions/{session_id}/exports/{task_id}/file' if task.status=='completed' else None}


@router.get('/{session_id}/exports/{task_id}/file')
def export_file(session_id:str,task_id:str,user:User=Depends(current_user),db:DBSession=Depends(get_db)):
    task=owned_export(db,session_id,task_id,user.id)
    if task.status!='completed':raise HTTPException(409,'导出尚未完成')
    from app.services.storage import get_storage
    try:content=get_storage().read(task.result['storage_key'])
    except (FileNotFoundError,KeyError):raise HTTPException(404,'导出文件不存在')
    format=task.payload.get('format','pdf')
    return Response(content,media_type={'pdf':'application/pdf','md':'text/markdown','txt':'text/plain'}[format],headers={'Content-Disposition':f'attachment; filename="classbridge-{session_id}.{format}"'})
