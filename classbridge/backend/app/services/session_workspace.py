"""Lightweight session management queries, without transcript snapshots."""
from datetime import datetime, timezone

from fastapi import HTTPException
from sqlalchemy import case, cast, exists, func, or_, select
from sqlalchemy.dialects.postgresql import JSONB

from app.models import AudioAsset, RecognitionStream, SegmentRevision, Session, Translation
from app.services.translation_languages import legacy_target


def pinned_ids(user):
    return list((user.settings or {}).get('workspace_pins', ()))


def search_sessions(query, term, user_id):
    if not term:
        return query
    sources = select(SegmentRevision.session_id).join(Session, Session.id == SegmentRevision.session_id).where(
        Session.user_id == user_id, SegmentRevision.text.contains(term, autoescape=True))
    translations = select(SegmentRevision.session_id).join(Translation, Translation.segment_id == SegmentRevision.id).join(
        Session, Session.id == SegmentRevision.session_id).where(
        Session.user_id == user_id, Translation.text.contains(term, autoescape=True))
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
    item['created_at'] = item['created_at'].isoformat()
    item['target_language'] = legacy_target(item['target_languages'])
    return item


def _list_projection():
    return select(Session.id, Session.title, Session.kind, Session.mode, Session.status, Session.folder_id,
                  Session.created_at, Session.target_languages, Session.duration_ms, Session.retain_audio,
                  _captured().label('captured_ms'), _audio_status().label('audio_status'))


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
    query = search_sessions(_list_projection().where(Session.user_id == user.id), term, user.id)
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
