"""Lightweight session management queries, without transcript snapshots."""
from datetime import datetime, timezone

from fastapi import HTTPException
from sqlalchemy import case, cast, exists, func, or_, select
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import aliased

from app.models import AudioAsset, ProcessingTask, RecognitionStream, SegmentRevision, Session, Translation
from app.services.retired_tasks import RETIRED_TASK_KIND
from app.services.translation_languages import legacy_target


def pinned_ids(user):
    return list((user.settings or {}).get('workspace_pins', ()))


def search_sessions(query, term, user_id, *, dialect):
    if not term:
        return query
    newer = aliased(SegmentRevision)
    current = select(SegmentRevision.session_id).join(Session, Session.id == SegmentRevision.session_id).where(
        Session.user_id == user_id, SegmentRevision.status == 'final',
        ~exists().where(newer.session_id == SegmentRevision.session_id,
                        newer.sentence_id == SegmentRevision.sentence_id,
                        newer.source_revision > SegmentRevision.source_revision))
    sources = current.where(SegmentRevision.text.contains(term, autoescape=True))
    later = aliased(Translation)
    if dialect == 'postgresql':
        enabled = cast(Session.target_languages, JSONB).op('?')(Translation.target_language)
    else:
        languages = func.json_each(Session.target_languages).table_valued('value')
        enabled = exists(select(1).select_from(languages).where(languages.c.value == Translation.target_language)
                         .correlate(Session, Translation))
    translations = current.join(Translation, Translation.segment_id == SegmentRevision.id).where(
        Translation.status == 'final', Translation.source_revision == SegmentRevision.source_revision,
        Translation.text.contains(term, autoescape=True), enabled,
        ~exists().where(later.segment_id == Translation.segment_id, later.status == 'final',
                        later.source_revision == Translation.source_revision,
                        later.target_language == Translation.target_language,
                        later.translation_revision > Translation.translation_revision))
    return query.where(or_(Session.title.contains(term, autoescape=True),
                           Session.id.in_(sources), Session.id.in_(translations)))


def _captured():
    elapsed = RecognitionStream.ended_ms - RecognitionStream.offset_ms
    total = select(func.sum(case((elapsed > 0, elapsed), else_=0))).where(
        RecognitionStream.session_id == Session.id, RecognitionStream.ended_ms.is_not(None))
    return func.coalesce(total.scalar_subquery(), 0)


def _audio_status():
    def exists_status(status):
        return exists().where(AudioAsset.session_id == Session.id, AudioAsset.status == status)
    return case((exists_status('ready'), 'available'), (exists_status('writing'), 'recording'), else_='not_saved')


def _item(row):
    item = dict(row)
    item['created_at'] = utc_iso(item['created_at'])
    item['target_language'] = legacy_target(item['target_languages'])
    return item


def utc_iso(value):
    return (value if value.tzinfo else value.replace(tzinfo=timezone.utc)).astimezone(timezone.utc).isoformat()


def _list_projection():
    return select(Session.id, Session.title, Session.kind, Session.mode, Session.status, Session.folder_id,
                  Session.created_at, Session.target_languages, Session.duration_ms, Session.retain_audio,
                  _captured().label('captured_ms'), _audio_status().label('audio_status'),
                  exists().where(ProcessingTask.session_id == Session.id,
                                 ProcessingTask.kind != RETIRED_TASK_KIND,
                                 ProcessingTask.status.in_(['pending', 'retry', 'running'])).label('has_pending_tasks'))


def navigation(db, user):
    base = _list_projection().where(Session.user_id == user.id)
    recent = db.execute(base.order_by(Session.created_at.desc(), Session.id.desc()).limit(8)).mappings()
    pins = pinned_ids(user)
    by_id = {row['id']: _item(row) for row in db.execute(base.where(Session.id.in_(pins))).mappings()} if pins else {}
    return {'recent': [_item(row) for row in recent], 'pinned': [by_id[pin] for pin in pins if pin in by_id]}


def list_workspace(db, user, *, term, folder_id, unfiled, kind, mode, status, language, audio,
                   created_from, created_before, sort, limit, offset):
    if any(date and date.tzinfo is None for date in (created_from, created_before)):
        raise HTTPException(422, detail={'code': 'timezone_required', 'message': '日期必须包含时区'})
    if created_from and created_before and created_from >= created_before:
        raise HTTPException(422, detail={'code': 'invalid_date_range', 'message': '结束时间须晚于开始时间'})
    query = search_sessions(_list_projection().where(Session.user_id == user.id), term, user.id,
                            dialect=db.bind.dialect.name)
    if folder_id or unfiled:
        query = query.where(Session.folder_id == folder_id)
    for col, value in ((Session.kind, kind), (Session.mode, mode), (Session.status, status), (_audio_status(), audio)):
        if value is not None:
            query = query.where(col == value)
    for date, compare in ((created_from, Session.created_at.__ge__), (created_before, Session.created_at.__lt__)):
        if date:
            utc = date.astimezone(timezone.utc)
            query = query.where(compare(utc.replace(tzinfo=None) if db.bind.dialect.name == 'sqlite' else utc))
    if language == 'none':
        query = query.where(func.json_array_length(Session.target_languages) == 0)
    elif language:
        if db.bind.dialect.name == 'postgresql':
            query = query.where(cast(Session.target_languages, JSONB).contains([language]))
        else:
            entries = func.json_each(Session.target_languages).table_valued('value')
            query = query.where(exists(select(1).select_from(entries).where(entries.c.value == language)))
    countable = query.subquery()
    total, real, captured = db.execute(select(func.count(), func.coalesce(func.sum(
        case((countable.c.mode == 'real', 1), else_=0)), 0), func.coalesce(func.sum(countable.c.captured_ms), 0))).one()
    order = {
        'newest': Session.created_at.desc(), 'oldest': Session.created_at.asc(),
        'longest': _captured().desc(), 'shortest': _captured().asc(),
        'title_asc': func.lower(Session.title).asc(), 'title_desc': func.lower(Session.title).desc(),
    }
    rows = db.execute(query.order_by(order[sort], Session.id.desc()).offset(offset).limit(limit)).mappings()
    return {'items': [_item(row) for row in rows], 'total': total, 'real': real, 'captured_ms': captured,
            'next_offset': offset + limit if offset + limit < total else None}
