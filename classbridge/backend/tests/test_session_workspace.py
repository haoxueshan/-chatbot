from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import asyncio
import threading
import json

import pytest

from sqlalchemy import event, insert

from app.models import Chat, Citation, ProcessingTask, RecognitionStream, SegmentRevision, Session, Stage, Translation, User
from app.services.translation_languages import LANGUAGES
from test_core import client, factory, seed


def test_search_matches_current_source_and_translation(client, factory):
    with factory() as db:
        seed(db)
        for index in (1, 2):
            source = SegmentRevision(id=f'r{index}', session_id='lesson', stream_id='stream',
                                     sentence_id='shared', source_revision=index, start_ms=0, end_ms=1000,
                                     text=f'source-{index}', mode='demo')
            db.add(source)
            db.flush()
            db.add(Translation(segment_id=source.id, source_revision=index, translation_revision=1,
                               text=f'translated-{index}', mode='demo', target_language='zh-CN'))
        db.add(Translation(segment_id='r2', source_revision=2, translation_revision=2,
                           text='latest translation', mode='demo', target_language='zh-CN'))
        db.commit()
    for term in ('source-1', 'translated-1', 'translated-2'):
        assert workspace(client, q=term)['total'] == 0
    for term in ('source-2', 'latest translation'):
        assert workspace(client, q=term)['total'] == 1


@pytest.mark.parametrize('offset', ['+00:00', '+08:00', '+09:00'])
def test_workspace_dates_serialize_as_utc_and_filter_local_midnight(client, factory, offset):
    start = datetime.fromisoformat('2026-12-01T00:00:00' + offset)
    with factory() as db:
        for id, date in [('inside', start), ('outside', start - timedelta(seconds=1))]:
            db.add(Session(id=id, user_id='alice', title=id, mode='demo', created_at=date.astimezone(timezone.utc)))
        db.commit()
    rows = workspace(client, created_from=start.isoformat(), created_before=(start + timedelta(days=1)).isoformat())['items']
    assert [row['id'] for row in rows] == ['inside']
    assert datetime.fromisoformat(rows[0]['created_at']) == start


@pytest.mark.parametrize('suffix', ['', '/segments'])
def test_removal_preserves_unrelated_questions_and_sessions(client, factory, suffix):
    with factory() as db:
        seed(db)
        seed(db, session_id='other', stream_id='other-stream')
        for id in ('referencing', 'unrelated'):
            db.add(Chat(id=id, session_id='other', user_id='alice', question=id,
                        answer=id, mode='demo', scope='all'))
        db.flush()
        db.add(Citation(chat_id='referencing', session_id='lesson', kind='segment',
                        sentence_id='example', source_revision=1, quote='original'))
        db.commit()
    response = client.delete('/api/sessions/lesson' + suffix)
    assert response.status_code == 200, response.text
    with factory() as db:
        assert db.get(Session, 'other') is not None
        assert db.get(Chat, 'unrelated') is not None
        assert db.get(Chat, 'referencing') is None
    check = client.get('/api/sessions/lesson/exists')
    assert check.status_code == (200 if suffix else 404)
    if not suffix:
        assert check.json()['detail']['code'] == 'not_found'


def test_export_cache_changes_on_rename_and_reuses_same_result(client, factory):
    from app.workers.tasks import execute_task
    with factory() as db:
        seed(db)
    def queue():
        response = client.post('/api/sessions/lesson/exports', json={'format': 'md'})
        assert response.status_code == 202, response.text
        return response.json()['task_id']
    first = queue()
    asyncio.run(execute_task(first))
    assert client.get(f'/api/sessions/lesson/exports/{first}/file').text.startswith('# 课堂')
    assert client.patch('/api/sessions/lesson', json={'title': 'New export title'}).status_code == 200
    second = queue()
    assert second != first and queue() == second
    asyncio.run(execute_task(second))
    assert client.get(f'/api/sessions/lesson/exports/{second}/file').text.startswith('# New export title')


def test_delete_during_pdf_render_prevents_late_storage_write(client, factory, monkeypatch):
    from app.services import exporting
    from app.services.storage import get_storage
    from app.workers.tasks import execute_task
    started, finished = threading.Event(), threading.Event()
    def render(*args):
        started.set()
        assert finished.wait(10)
        return b'%PDF sample'
    monkeypatch.setattr(exporting, 'render_pdf', render)
    with factory() as db:
        seed(db)
    tid = client.post('/api/sessions/lesson/exports', json={'format': 'pdf'}).json()['task_id']
    async def race():
        task = asyncio.create_task(execute_task(tid))
        try:
            assert await asyncio.to_thread(started.wait, 10)
            assert client.delete('/api/sessions/lesson').status_code == 200
        finally:
            finished.set()
            await task
    asyncio.run(race())
    with pytest.raises(FileNotFoundError):
        get_storage().read(f'exports/lesson/{tid}.pdf')
    with factory() as db:
        assert db.get(ProcessingTask, tid) is None
        assert db.query(ProcessingTask).filter_by(kind='cleanup_session_files', status='completed').count() == 1


def test_storage_failure_after_deletion_keeps_a_queued_retry(client, factory, monkeypatch):
    from app.services import storage
    from app.workers.tasks import execute_task
    with factory() as db:
        seed(db)
    tid = client.post('/api/sessions/lesson/exports', json={'format': 'md'}).json()['task_id']
    asyncio.run(execute_task(tid))
    key = f'exports/lesson/{tid}.md'
    with monkeypatch.context() as patch:
        def fail_once(self, key):
            raise OSError('mock storage unavailable')
        patch.setattr(storage.LocalStorage, 'delete', fail_once)
        assert client.delete('/api/sessions/lesson').status_code == 200
    with factory() as db:
        assert db.get(Session, 'lesson') is None
        cleanup = db.query(ProcessingTask).filter_by(kind='cleanup_session_files', status='pending').one()
        cleanup_id = cleanup.id
    assert storage.get_storage().read(key)
    asyncio.run(execute_task(cleanup_id))
    with pytest.raises(FileNotFoundError):
        storage.get_storage().read(key)
    with factory() as db:
        assert db.get(ProcessingTask, cleanup_id).status == 'completed'


@pytest.mark.parametrize('suffix', ['', '/segments'])
def test_late_translation_cannot_restore_removed_content(client, factory, monkeypatch, suffix):
    from app.services import translation
    from app.services.events import save_final
    from app.workers.tasks import execute_task
    with factory() as db:
        seed(db, mode='real')
        save_final(db, 'lesson', 'stream', 'late', 1, 'Late response fixture', 0, 1000)
        tid = db.query(ProcessingTask).filter_by(kind='translate').one().id
    calls = []
    async def race():
        started, release = asyncio.Event(), asyncio.Event()
        async def provider(*args, **kwargs):
            calls.append('translate')
            started.set()
            await release.wait()
            yield '模拟译文'
        monkeypatch.setattr(translation, 'bounded_translation', provider)
        task = asyncio.create_task(execute_task(tid))
        try:
            await asyncio.wait_for(started.wait(), timeout=5)
            assert client.delete('/api/sessions/lesson' + suffix).status_code == 200
        finally:
            release.set()
            await task
    asyncio.run(race())
    assert calls == ['translate']
    with factory() as db:
        assert db.query(Translation).count() == 0
        assert db.query(SegmentRevision).filter_by(session_id='lesson').count() == 0
        assert db.get(ProcessingTask, tid) is None


def workspace(client, **query):
    response = client.get('/api/sessions', params={'view': 'workspace', **query})
    assert response.status_code == 200, response.text
    return response.json()


def test_workspace_filters_pagination_navigation_and_sql_budget(client, factory):
    with factory() as db:
        db.add_all([
            Session(id='a', user_id='alice', title='Alpha', kind='classroom', mode='real',
                    status='stopped', target_languages=['en', 'ko'], created_at=datetime(2026, 12, 3, tzinfo=timezone.utc)),
            Session(id='b', user_id='alice', title='Beta', kind='meeting', mode='demo',
                    target_languages=[], created_at=datetime(2026, 12, 2, tzinfo=timezone.utc)),
            Session(id='foreign', user_id='bob', title='Alpha', mode='real', target_languages=['en']),
        ])
        db.flush()
        db.add(RecognitionStream(session_id='a', mode='real', offset_ms=2000, ended_ms=6500))
        db.commit()
    calls = []
    def record(conn, cursor, statement, *args):
        if statement.lstrip().upper().startswith('SELECT'):
            calls.append(statement)
    event.listen(factory.kw['bind'], 'before_cursor_execute', record)
    try:
        one = workspace(client, limit=1)
        single = len(calls)
        calls.clear()
        both = workspace(client)
        assert len(calls) == single
    finally:
        event.remove(factory.kw['bind'], 'before_cursor_execute', record)
    assert one['next_offset'] == 1 and one['total'] == both['total'] == 2
    assert [row['id'] for row in workspace(client, offset=1, limit=1)['items']] == ['b']
    assert both['captured_ms'] == 4500 and both['real'] == 1
    assert workspace(client, language='none')['items'][0]['id'] == 'b'
    assert workspace(client, q='Alpha', language='ko', kind='classroom', status='stopped', mode='real',
                     audio='not_saved', created_from='2026-12-03T00:00:00+09:00')['total'] == 1
    assert workspace(client, created_before='2026-12-03T00:00:00+09:00')['total'] == 1
    assert workspace(client, sort='shortest')['items'][0]['id'] == 'b'
    assert client.get('/api/sessions?view=workspace&limit=101').status_code == 422
    assert client.get('/api/sessions?view=workspace&created_from=2026-12-03T00:00:00').status_code == 422
    assert client.patch('/api/sessions/foreign', json={'title': 'Denied', 'pinned': True}).status_code == 404
    assert client.patch('/api/sessions/a', json={'title': ' '}).status_code == 422
    assert client.patch('/api/sessions/a', json={'title': 'x' * 251}).status_code == 422
    assert client.patch('/api/sessions/a', json={'status': 'recording'}).status_code == 422
    assert client.patch('/api/sessions/a', json={'title': ' New name ', 'pinned': True}).json()['title'] == 'New name'
    assert client.patch('/api/sessions/a', json={'pinned': True}).json()['pinned']
    nav = client.get('/api/sessions?view=navigation').json()
    assert [item['id'] for item in nav['pinned']] == ['a']
    assert nav['recent'][0]['title'] == 'New name'
    assert workspace(client, q='Beta')['total'] == 1
    assert client.patch('/api/sessions/a', json={'pinned': False}).json()['pinned'] is False
    client.patch('/api/sessions/a', json={'pinned': True})
    assert client.delete('/api/sessions/a').status_code == 200
    with factory() as db:
        assert not db.get(User, 'alice').settings['workspace_pins']


@pytest.mark.parametrize('count', [20, 100, 500, 1000])
def test_workspace_list_sql_and_payload_budget(client, factory, count):
    with factory() as db:
        db.execute(insert(Session), [{'user_id': 'alice', 'title': f'Lecture {index:04}', 'mode': 'demo'}
                                     for index in range(count)])
        db.commit()
    calls = []

    def record(conn, cursor, statement, *args):
        if statement.lstrip().upper().startswith('SELECT'):
            calls.append(statement)

    with event_listener(factory.kw['bind'], record):
        baseline = client.get('/api/sessions')
        baseline_selects = len(calls)
        calls.clear()
        page = client.get('/api/sessions?view=workspace')
        workspace_selects = len(calls)
    assert baseline.status_code == page.status_code == 200
    assert len(baseline.json()) == min(count, 500)
    assert page.json()['total'] == count and len(page.json()['items']) == min(count, 40)
    assert workspace_selects <= 4
    print('P8_LIST', json.dumps({'sessions': count, 'legacy_selects': baseline_selects,
                                'workspace_selects': workspace_selects, 'legacy_bytes': len(baseline.content),
                                'workspace_bytes': len(page.content)}))


@contextmanager
def event_listener(engine, callback):
    event.listen(engine, 'before_cursor_execute', callback)
    try:
        yield
    finally:
        event.remove(engine, 'before_cursor_execute', callback)


@pytest.mark.parametrize('count', [500, 2000, 5000])
@pytest.mark.parametrize('language_count', [0, 1, 2, 3, len(LANGUAGES)])
def test_status_transfer_budget(client, factory, count, language_count):
    languages = list(LANGUAGES)[:language_count]
    with factory() as db:
        session = seed(db)
        session.target_languages = languages
        db.execute(insert(SegmentRevision), [dict(id=f'caption-{n}', sentence_id=str(n), session_id='lesson',
            stream_id='stream', start_ms=n * 1000, end_ms=n * 1000 + 920,
            text='한국어 원문 and English source text ' * 3, mode='demo') for n in range(count)])
        if languages:
            db.execute(insert(Translation), [dict(segment_id=f'caption-{n}', source_revision=1,
                target_language=language, text='Sample translation ' * 3, mode='demo')
                for n in range(count) for language in languages])
        db.add(Stage(session_id='lesson', user_id='alice', topic='Review', summary='Stage summary', mode='demo',
                     sources=[{'sentence_id': '0', 'source_revision': 1}, {'sentence_id': str(count - 1), 'source_revision': 1}]))
        db.commit()

    detail = client.get('/api/sessions/lesson?subtitle_protocol=2')
    status = client.get('/api/sessions/lesson/status?subtitle_protocol=2')
    assert detail.status_code == status.status_code == 200
    snapshot, metadata = detail.json(), status.json()
    assert len(snapshot['segments']) == count and len(snapshot['segments'][0]['translations']) == language_count
    assert metadata['stages'] == snapshot['stages'] and not metadata['stages'][0]['superseded']
    assert {key for key in snapshot if key not in metadata} == {'segments', 'unconfirmed_segments', 'gaps', 'cleared_seq'}
    assert '한국어 원문' not in status.text and len(status.content) < 2048
    # The legacy snapshot had the same contents except for the new clear cursor.
    snapshot.pop('cleared_seq')
    baseline_bytes = len(json.dumps(snapshot, ensure_ascii=False, separators=(',', ':')).encode())
    print('P8_STATUS', json.dumps({'captions': count, 'languages': language_count, 'legacy_bytes': baseline_bytes,
                                  'status_bytes': len(status.content)}))


def test_status_ownership_pending_tasks_and_superseded_stage(client, factory):
    with factory() as db:
        seed(db)
        seed(db, owner='bob', session_id='foreign', stream_id='foreign-stream')
        db.add(ProcessingTask(id='job', user_id='alice', session_id='lesson', kind='export', idempotency_key='export-test'))
        db.add(Stage(session_id='lesson', user_id='alice', topic='Old', summary='Old text',
                     mode='demo', sources=[{'sentence_id': 'edit', 'source_revision': 1}]))
        for revision, status in [(1, 'final'), (2, 'interrupted')]:
            db.add(SegmentRevision(session_id='lesson', stream_id='stream', sentence_id='edit', source_revision=revision,
                                   start_ms=0, end_ms=1400, text='source', mode='demo', status=status))
        db.commit()
    status = client.get('/api/sessions/lesson/status?subtitle_protocol=2').json()
    assert status['tasks'][0]['status'] == 'pending'
    assert status['stages'][0]['superseded']
    assert client.get('/api/sessions/foreign/status?subtitle_protocol=2').status_code == 404
    cleared = client.delete('/api/sessions/lesson/segments').json()
    assert client.get('/api/sessions/lesson?subtitle_protocol=2').json()['cleared_seq'] == cleared['event_seq']
