"""Atomic stable versions, durable event sequence and transactional task outbox."""
from collections import defaultdict
from sqlalchemy import select, update
from sqlalchemy.orm.attributes import set_committed_value
from app.models import Session, Event, SegmentRevision, Translation, ProcessingTask, Outbox, uid
from app.services.accounts import business_access
from app.services import translation_dispatch  # register commit/rollback hooks
from app.services.translation_languages import legacy_target, task_target, translation_task_key


def lock_transcript_session(db, session_id):
    # SQLite has no SELECT FOR UPDATE. Acquire its writer lock before checking
    # the current version so a separately running API or worker cannot change it.
    if db.get_bind().dialect.name == 'sqlite':
        db.execute(update(Session).where(Session.id == session_id).values(event_seq=Session.event_seq))
    return db.execute(select(Session).where(Session.id == session_id).with_for_update()
                      .execution_options(populate_existing=True)).scalar_one_or_none()


def emit(db, session, event_type, **fields):
    # Increment in the database so concurrent workers cannot allocate the same sequence.
    sequence = db.execute(update(Session).where(Session.id == session.id)
                          .values(event_seq=Session.event_seq + 1)
                          .execution_options(synchronize_session=False)
                          .returning(Session.event_seq)).scalar_one()
    set_committed_value(session, 'event_seq', sequence)
    event_id = uid()
    payload = {'type':event_type,'event_id':event_id,'event_seq':sequence,
               'session_id':session.id,'stream_id':session.active_stream_id,
               'mode':session.mode,'target_language':legacy_target(session.target_languages), **fields}
    if event_type=='session.state':
        payload['target_languages']=list(session.target_languages)
    db.add(Event(id=event_id, session_id=session.id,event_seq=sequence,type=event_type,payload=payload))
    db.flush()
    return payload


def enqueue(db, user_id, kind, key, payload, session_id=None, document_id=None):
    task = db.query(ProcessingTask).filter_by(idempotency_key=key).first()
    if task: return task
    task = ProcessingTask(id=uid(),user_id=user_id,kind=kind,idempotency_key=key,payload=payload,
                          session_id=session_id,document_id=document_id)
    db.add(task); db.flush()
    db.add(Outbox(task_id=task.id)); db.flush()
    if kind=='translate':db.info['translation_pending']=True
    return task


def latest_segments(db, session_id):
    revisions = db.query(SegmentRevision).filter_by(session_id=session_id).order_by(SegmentRevision.start_ms,SegmentRevision.source_revision).all()
    latest = {}
    for row in revisions:
        if row.sentence_id not in latest or row.source_revision > latest[row.sentence_id].source_revision:
            latest[row.sentence_id] = row
    return sorted((r for r in latest.values() if r.status=='final'),key=lambda r:(r.start_ms,r.sentence_id))


def serialize_segment(db, row, *, session=None, snapshots=None):
    if session is None:
        session=db.get(Session,row.session_id)
    language=legacy_target(session.target_languages)
    translations=segment_translations(db,row,session) if snapshots is None else snapshots
    selected=translations.get(language, {})
    return {'target_language':language,'translations':translations,
            'sentence_id':row.sentence_id,'stream_id':row.stream_id,'source_revision':row.source_revision,
            'translation_revision':selected.get('translation_revision',0),
            'start_ms':row.start_ms,'end_ms':row.end_ms,'text':row.text,
            'translation':selected.get('text',''),
            'status':('translating' if language and row.status=='final' and selected.get('status')!='final' else row.status),
            'source_status':row.status,'source_final':row.status=='final',
            'translation_status':selected.get('status'),'translation_final':selected.get('status')=='final',
            'translation_error':selected.get('error'),
            'mode':row.mode,'speaker':row.speaker,'latency':selected.get('latency') or row.latency,'provenance':row.provenance}


def serialize_segments(db, session, rows):
    """Batch snapshot dependencies so a history refresh does not query per language or row."""
    if not rows:
        return []
    translations, tasks = defaultdict(list), defaultdict(list)
    ids = [row.id for row in rows]
    if session.target_languages:
        for start in range(0,len(ids),400):
            group = ids[start:start+400]
            for item in db.query(Translation).filter(Translation.segment_id.in_(group)).order_by(
                Translation.translation_revision.desc()
            ):
                translations[item.segment_id].append(item)
            keys = [key for sid in group for key in (
                f'translate:{sid}', *(translation_task_key(sid, code) for code in session.target_languages)
            )]
            for offset in range(0,len(keys),800):
                for task in db.query(ProcessingTask).filter(ProcessingTask.idempotency_key.in_(keys[offset:offset+800])):
                    tasks[task.payload.get('segment_id')].append(task)
    return [serialize_segment(db,row,session=session,snapshots=serialize_translation_snapshots(
        row,session,translations[row.id],tasks[row.id])) for row in rows]


def segment_translations(db, row, session):
    return serialize_translation_snapshots(
        row, session,
        db.query(Translation).filter_by(segment_id=row.id).order_by(Translation.translation_revision.desc()),
        db.query(ProcessingTask).filter(ProcessingTask.idempotency_key.in_([
            f'translate:{row.id}', *(translation_task_key(row.id, code) for code in session.target_languages)
        ])),
    )


def serialize_translation_snapshots(row, session, translations, tasks):
    by_language, pending = {}, {}
    for translation in translations:
        if translation.source_revision == row.source_revision and translation.status == 'final':
            by_language.setdefault(translation.target_language, translation)
    for task in tasks:
        language = task_target(task, session, row.id)
        if (language and task.payload.get('source_revision', row.source_revision) == row.source_revision
                and (language not in pending or task.idempotency_key == f'translate:{row.id}')):
            pending[language] = task
    result={}
    for language in session.target_languages:
        final, task = by_language.get(language), pending.get(language)
        status = ('final' if final else 'failed' if task and task.status=='failed'
                  else 'translating' if task and task.status=='running' else 'pending')
        result[language] = dict(target_language=language,source_revision=row.source_revision,
            translation_revision=final.translation_revision if final else 0,
            text=final.text if final else '',status=status,error=task.error if status=='failed' else None,
            latency=(task.result or {}).get('latency') if task else None)
    return result


def save_final(db, session_id, stream_id, sentence_id, revision, text, start_ms, end_ms, translation=None, latency=None, provenance='realtime', force=False, commit=True):
    session = lock_transcript_session(db, session_id)
    if not session or (not force and session.active_stream_id != stream_id): return None
    old = db.query(SegmentRevision).filter_by(session_id=session_id,sentence_id=sentence_id).order_by(SegmentRevision.source_revision.desc()).first()
    if old and revision <= old.source_revision: return None
    row = SegmentRevision(id=uid(),session_id=session_id,stream_id=stream_id,sentence_id=sentence_id,
                          source_revision=revision,text=text,start_ms=start_ms,end_ms=end_ms,mode=session.mode,
                          latency=latency or {},provenance=provenance)
    db.add(row); db.flush()
    payload = emit(db,session,'transcript.final',sentence_id=sentence_id,stream_id=stream_id,
                  source_revision=revision,translation_revision=0,start_ms=start_ms,end_ms=end_ms,text=text,status='final',latency=latency or {})
    may_queue = business_access(db, session.user_id)
    if may_queue:
        enqueue(db,session.user_id,'index_segment',f'index:{row.id}',{'segment_id':row.id},session_id=session_id)
    ready = translation if isinstance(translation, dict) else (
        {legacy_target(session.target_languages): translation} if translation is not None else {})
    for language in session.target_languages:
        if language in ready:
            save_translation(db,row.id,ready[language],target_language=language)
            continue
        if not may_queue:
            continue
        task_payload={'segment_id':row.id,'source_revision':revision,'target_language':language}
        task=enqueue(db,session.user_id,'translate',translation_task_key(row.id,language),task_payload,session_id=session_id)
        # A final translation has at most one paid attempt.
        task.max_attempts=1
    session.duration_ms = max(session.duration_ms,end_ms)
    session.target_languages_locked = True
    if commit:db.commit()
    return payload


def save_translation(db, segment_id, text, revision=1, *, target_language=None, latency=None):
    row = db.get(SegmentRevision,segment_id)
    if not row: return None
    session = lock_transcript_session(db, row.session_id)
    if not session: return None
    language=target_language if target_language is not None else legacy_target(session.target_languages)
    if language not in session.target_languages:raise ValueError('译文目标语言与会话不一致')
    latest = db.query(SegmentRevision).filter_by(session_id=row.session_id,sentence_id=row.sentence_id).order_by(SegmentRevision.source_revision.desc()).first()
    if latest.id != row.id or latest.status!='final': return None
    previous = db.query(Translation).filter_by(segment_id=row.id,target_language=language).order_by(Translation.translation_revision.desc()).first()
    if previous and previous.translation_revision >= revision: return None
    db.add(Translation(segment_id=row.id,source_revision=row.source_revision,translation_revision=revision,text=text,mode=row.mode,target_language=language))
    session = db.get(Session,row.session_id)
    return emit(db,session,'translation.final',sentence_id=row.sentence_id,stream_id=row.stream_id,
                source_revision=row.source_revision,translation_revision=revision,start_ms=row.start_ms,end_ms=row.end_ms,
                text=row.text,translation=text,status='final',target_language=language,latency=latency if latency is not None else row.latency)


def save_interrupted(db, session_id, stream_id, snapshot):
    """Recovery-only event. Never enqueue work or create a formal source revision."""
    session=db.execute(select(Session).where(Session.id==session_id).with_for_update()).scalar_one_or_none()
    if not session or session.active_stream_id!=stream_id:return None
    sid=snapshot['sentence_id']
    if db.query(SegmentRevision.id).filter_by(session_id=session_id,stream_id=stream_id,sentence_id=sid).first():return None
    # Only called during bounded cleanup, not once per audio frame or partial.
    prior=db.query(Event).filter_by(session_id=session_id,type='transcript.interrupted').order_by(Event.event_seq.desc())
    for event in prior:
        p=event.payload
        if p.get('stream_id')==stream_id and p.get('sentence_id')==sid:
            if p.get('source_revision',0)>=snapshot['source_revision']:return None
            break
    return emit(db,session,'transcript.interrupted',stream_id=stream_id,**snapshot,
        source_status='interrupted',status='interrupted',source_final=False,translation_revision=0,
        message='识别结束前未收到正式定稿；原文待确认，不能作为正式证据')


def unconfirmed_segments(db, session_id):
    """Caller must check session ownership; formal evidence queries stay unchanged."""
    confirmed=set(db.query(SegmentRevision.stream_id,SegmentRevision.sentence_id).filter_by(session_id=session_id).all())
    latest={}
    for event in db.query(Event).filter_by(session_id=session_id,type='transcript.interrupted').order_by(Event.event_seq):
        p=event.payload;key=(p.get('stream_id'),p.get('sentence_id'))
        if key not in confirmed and all(key):
            previous=latest.get(key)
            if not previous or p.get('source_revision',0)>=previous.get('source_revision',0):
                latest[key]={**p,'translation':'','translation_status':'pending','translation_final':False,
                             'source_status':'interrupted','source_final':False,'source_event_seq':event.event_seq}
    return sorted(latest.values(),key=lambda p:(p.get('start_ms',0),p.get('end_ms',0),p['sentence_id']))
