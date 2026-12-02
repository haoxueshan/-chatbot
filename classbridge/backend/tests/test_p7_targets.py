import os
import asyncio
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from pathlib import Path
from threading import Barrier

import pytest
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.exc import IntegrityError

from app.config import settings
from app.models import Event, ProcessingTask, SegmentRevision, Session, Translation, now
from app.providers.errors import ProviderError
from app.services.events import enqueue, save_final, save_translation, serialize_segment
from app.services.translation_languages import LANGUAGES, requested_target_codes
from app.schemas.sessions import CreateSession
from app.workers.tasks import execute_task, pending_task_ids, recover_abandoned
from test_core import client, factory, seed


def test_target_lists_preserve_empty_and_order_and_reject_invalid():
    fallback = lambda: ['ko']
    assert requested_target_codes(CreateSession(), fallback) == ['ko']
    assert requested_target_codes(CreateSession(target_languages=[]), fallback) == []
    assert requested_target_codes(CreateSession(target_languages=[*LANGUAGES, 'en']), fallback) == list(LANGUAGES)
    for body in ({'target_languages': None}, {'target_languages': ['unknown']}):
        with pytest.raises(ValueError):
            CreateSession(**body)
    with pytest.raises(ValueError, match='不一致'):
        requested_target_codes(CreateSession(target_language='en', target_languages=[]), fallback)


def test_api_target_changes_and_version_gate(client, factory, monkeypatch):
    monkeypatch.setattr(settings, 'multilingual_subtitles_enabled', False)
    old = client.post('/api/sessions', json={'target_language': 'zh-CN'})
    assert old.status_code == 201
    sid = old.json()['id']
    assert old.json()['target_languages'] == ['zh-CN']
    assert client.post('/api/sessions?subtitle_protocol=2', json={'target_languages': []}).json()['detail']['code'] == 'multilingual_subtitles_disabled'
    assert client.post('/api/sessions', json={'target_languages': None}).status_code == 422
    assert client.post('/api/sessions', json={'target_languages': ['en'], 'target_language': 'ko'}).status_code == 422
    assert client.patch('/api/settings', json={'target_languages': []}).json()['target_languages'] == []
    assert client.get(f'/api/sessions/{sid}').json()['target_languages'] == ['zh-CN']
    monkeypatch.setattr(settings, 'multilingual_subtitles_enabled', True)
    empty = client.post('/api/sessions?subtitle_protocol=2', json={})
    assert empty.status_code == 201 and empty.json()['target_languages'] == []
    assert empty.json()['target_language'] is None
    assert client.get('/api/sessions/' + empty.json()['id']).status_code == 409
    url = f'/api/sessions/{sid}/target-languages?subtitle_protocol=2'
    assert client.patch(url, json={'target_languages': ['ko', 'en', 'ko']}).json()['target_languages'] == ['ko', 'en']
    with factory() as db:
        db.get(Session, sid).target_languages_locked = True
        db.commit()
    assert client.patch(url, json={'target_languages': []}).json()['detail']['code'] == 'translation_targets_locked'


@pytest.mark.parametrize('targets', [[], ['zh-CN', 'en', 'ar']])
def test_protocol_two_demo_reconnect_recovers_every_completed_lane(client, factory, monkeypatch, targets):
    monkeypatch.setattr(settings, 'multilingual_subtitles_enabled', True)
    response = client.post('/api/sessions?subtitle_protocol=2', json={'target_languages': targets, 'mode': 'demo'})
    assert response.status_code == 201
    sid = response.json()['id']
    url = f'/ws/sessions/{sid}?subtitle_protocol=2'
    headers = {'Origin': 'http://localhost:5173'}
    received = {}
    with client.websocket_connect(url, headers=headers) as ws:
        ws.send_json({'type': 'start'})
        while True:
            event = ws.receive_json()
            if event['type'] == 'transcript.final':
                final = event
                ws.send_json({'type': 'stop'})
                break
        while True:
            event = ws.receive_json()
            if event['type'] == 'translation.final':
                received[event['target_language']] = event['translation']
            if event['type'] == 'session.state' and event.get('state') == 'stopped':
                break
    assert list(received) == targets
    detail = client.get(f'/api/sessions/{sid}?subtitle_protocol=2').json()
    assert detail['target_languages_locked'] and detail['target_languages'] == targets
    first, = detail['segments']
    assert first['sentence_id'] == final['sentence_id']
    assert {code: lane['text'] for code, lane in first['translations'].items()} == received
    with client.websocket_connect(f"{url}&after_seq={final['event_seq']}", headers=headers) as ws:
        replay = {}
        while True:
            event = ws.receive_json()
            if event['type'] == 'translation.final':
                replay[event['target_language']] = event['translation']
            if event['type'] == 'session.state' and event.get('state') == 'stopped' and event.get('event_seq'):
                break
        assert replay == received
    with factory() as db:
        assert db.query(ProcessingTask).filter_by(session_id=sid, kind='translate').count() == 0


def test_export_scope_is_independent_of_visible_lanes_and_uses_formal_versions(client, factory):
    with factory() as db:
        session = seed(db, mode='real')
        session.target_languages = ['zh-CN', 'en', 'ar']
        db.commit()
        row = save_final(db, session.id, 'stream', 'sentence', 1, '공식 원문', 0, 1200)
        assert row is not None
        source_id = db.query(SegmentRevision).one().id
        save_translation(db, source_id, '正式中文译文', target_language='zh-CN')
        save_translation(db, source_id, 'Final English translation', target_language='en')
        db.commit()
        sid = session.id
    path = f'/api/sessions/{sid}/export'
    all_text = client.get(path).text
    assert all(word in all_text for word in ['공식 원문', '正式中文译文', 'Final English translation', '译文处理中'])
    english = client.get(path, params={'include_source': 'false', 'target_languages': 'en'}).text
    assert 'Final English translation' in english and '공식 원문' not in english and '正式中文译文' not in english
    source = client.get(path, params={'include_translations': 'false'}).text
    assert '공식 원문' in source and 'Final English translation' not in source and '译文处理中' not in source
    assert client.get(path, params={'target_languages': 'ko'}).status_code == 422
    full = client.post(path + 's', json={'format': 'md'}).json()['task_id']
    filtered = client.post(path + 's', json={'format': 'md', 'include_source': False, 'target_languages': ['en']}).json()['task_id']
    assert full != filtered
    assert client.post(path + 's', json={'format': 'md', 'include_source': False, 'target_languages': ['en']}).json()['task_id'] == filtered


def test_two_sqlite_writers_allocate_different_event_sequences(factory):
    with factory() as db:
        session = seed(db, mode='real')
        session.target_languages = ['zh-CN', 'en']
        db.commit()
        save_final(db, session.id, 'stream', 'sentence', 1, 'original', 0, 1200)
        source_id = db.query(SegmentRevision).one().id
    barrier = Barrier(2, timeout=5)

    def store(language):
        with factory() as db:
            db.get(SegmentRevision, source_id)
            barrier.wait()
            result = save_translation(db, source_id, f'final {language}', target_language=language)
            db.commit()
            return result

    with ThreadPoolExecutor(max_workers=2) as pool:
        final = list(pool.map(store, ['zh-CN', 'en']))
    assert len({event['event_seq'] for event in final}) == 2
    assert {event['target_language'] for event in final} == {'zh-CN', 'en'}
    with factory() as db:
        assert db.query(Translation).filter_by(segment_id=source_id).count() == 2


def test_0006_preserves_history_and_rejects_lossy_downgrade(tmp_path):
    root = Path(__file__).resolve().parents[1]
    url = f'sqlite:///{(tmp_path / "history.db").as_posix()}'
    env = {**os.environ, 'DATABASE_URL': url, 'DATA_DIR': str(tmp_path), 'DASHSCOPE_API_KEY': ''}

    def migrate(*args, success=True):
        result = subprocess.run([sys.executable, '-m', 'alembic', *args], cwd=root, env=env,
                                capture_output=True, encoding='utf-8', errors='replace')
        assert (result.returncode == 0) == success, result.stderr

    migrate('upgrade', '0005')
    engine = create_engine(url)
    with engine.begin() as db:
        db.execute(text('PRAGMA foreign_keys=ON'))
        db.execute(text("INSERT INTO users(id,username,password_hash,settings,created_at) VALUES('u','u','unused','{}',CURRENT_TIMESTAMP)"))
        db.execute(text("""INSERT INTO sessions(id,user_id,title,kind,mode,status,target_language,retain_audio,duration_ms,event_seq,created_at,updated_at)
                        VALUES ('s','u','Session','classroom','real','stopped','ko',0,100,0,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)"""))
        db.execute(text("""INSERT INTO recognition_streams(id,session_id,status,offset_ms,mode,created_at)
                        VALUES ('r','s','stopped',0,'real',CURRENT_TIMESTAMP)"""))
        db.execute(text("""INSERT INTO segment_revisions(id,session_id,stream_id,sentence_id,source_revision,start_ms,end_ms,text,mode,status,provenance,latency,created_at)
                        VALUES ('v','s','r','sentence',1,0,100,'original','real','final','realtime','{}',CURRENT_TIMESTAMP)"""))
        translation = text("""INSERT INTO translations(id,segment_id,source_revision,translation_revision,target_language,text,status,mode,created_at)
                        VALUES (:id,'v',1,1,:lang,'original translation','final','real',CURRENT_TIMESTAMP)""")
        db.execute(translation, {'id': 'ko', 'lang': 'ko'})
    migrate('upgrade', 'head')
    with engine.begin() as db:
        assert db.execute(text('SELECT target_languages, target_languages_locked FROM sessions')).one() == ('["ko"]', 1)
        assert db.execute(text("SELECT text FROM translations WHERE id='ko'")).scalar_one() == 'original translation'
        assert inspect(db).get_foreign_keys('translations')[0]['referred_table'] == 'segment_revisions'
        assert any(index['column_names'] == ['segment_id'] for index in inspect(db).get_indexes('translations'))
        db.execute(translation, {'id': 'en', 'lang': 'en'})
        with pytest.raises(IntegrityError):
            db.execute(translation, {'id': 'en-copy', 'lang': 'en'})
    migrate('downgrade', '0005', success=False)
    with engine.begin() as db:
        assert db.scalar(text('SELECT count(*) FROM translations')) == 2
        assert db.scalar(text('SELECT version_num FROM alembic_version')) == '0006'
        db.execute(text("DELETE FROM translations WHERE id='en'"))
    migrate('downgrade', '0005')
    with engine.connect() as db:
        assert db.scalar(text('SELECT text FROM segment_revisions')) == 'original'
        assert db.scalar(text('SELECT text FROM translations')) == 'original translation'
    engine.dispose()


@pytest.mark.parametrize('languages', [[], ['en'], ['ja', 'zh-CN'], list(LANGUAGES)])
def test_final_fans_out_once_per_language_and_keeps_one_source(factory, languages):
    with factory() as db:
        session = seed(db, mode='real')
        session.target_languages = languages
        db.commit()
        assert save_final(db, session.id, 'stream', 's1', 1, 'Original', 0, 800)
        assert save_final(db, session.id, 'stream', 's1', 1, 'Original', 0, 800) is None
        source = db.query(SegmentRevision).one()
        tasks = db.query(ProcessingTask).filter_by(kind='translate').all()
        assert {task.idempotency_key for task in tasks} == {f'translate:{source.id}:{code}' for code in languages}
        assert {task.payload['target_language'] for task in tasks} == set(languages)
        assert all(task.max_attempts == 1 for task in tasks)
        assert db.query(ProcessingTask).filter_by(kind='index_segment').count() == 1
        assert list(serialize_segment(db, source)['translations']) == languages


@pytest.mark.asyncio
async def test_each_language_commits_independently_and_failed_delivery_is_idempotent(factory, monkeypatch):
    calls = []
    async def fake(self, text, *, target_lang, **kwargs):
        calls.append(target_lang)
        await asyncio.sleep(0)
        if target_lang == 'English':
            raise ProviderError('translation_timeout','timeout',retryable=True)
        yield f'complete {target_lang}'
    monkeypatch.setattr('app.providers.aliyun.AliyunProvider.translate_stream', fake)
    with factory() as db:
        session = seed(db, mode='real')
        session.target_languages = ['ja', 'ko', 'en']
        db.commit()
        save_final(db, session.id, 'stream', 's1', 1, 'Original', 0, 800)
        ids = [task.id for task in db.query(ProcessingTask).filter_by(kind='translate')]
    await asyncio.gather(*(execute_task(tid) for tid in ids[:2]))
    await execute_task(ids[2])
    await execute_task(ids[2])
    assert set(calls) == {'English','Japanese','Korean'} and len(calls) == 3
    with factory() as db:
        assert {(t.target_language,t.translation_revision) for t in db.query(Translation)} == {('ja',1),('ko',1)}
        snapshot = serialize_segment(db, db.query(SegmentRevision).one())['translations']
        assert {k: v['status'] for k, v in snapshot.items()} == {'ja':'final','ko':'final','en':'failed'}
        error = db.query(Event).filter_by(type='processing.failed').one().payload
        assert (error['target_language'],error['stream_id'],error['source_revision']) == ('en','stream',1)


@pytest.mark.asyncio
async def test_legacy_key_keeps_ownership_and_abandoned_result_is_not_resubmitted(factory, monkeypatch):
    calls = []
    async def fake(self, text, **kwargs):
        calls.append(text)
        yield 'complete'
    monkeypatch.setattr('app.providers.aliyun.AliyunProvider.translate_stream', fake)
    with factory() as db:
        session=seed(db,mode='real')
        save_final(db,session.id,'stream','s1',1,'Original',0,900)
        source=db.query(SegmentRevision).one()
        old=db.query(ProcessingTask).filter_by(kind='translate').one()
        old.idempotency_key=f'translate:{source.id}'
        old.payload={'segment_id':source.id,'source_revision':1}
        duplicate=enqueue(db,session.user_id,'translate',f'translate:{source.id}:zh-CN',
                          {**old.payload,'target_language':'zh-CN'},session_id=session.id)
        old.status='running';old.attempts=1;old.updated_at=now()-timedelta(minutes=20)
        db.commit()
        old_id, new_id = old.id, duplicate.id
    recover_abandoned()
    await execute_task(old_id)
    await execute_task(new_id)
    assert calls == []
    with factory() as db:
        assert db.query(Translation).count()==0
        assert serialize_segment(db,db.query(SegmentRevision).one())['translations']['zh-CN']['status']=='failed'
        assert db.query(Event).filter_by(type='processing.failed').one().payload['code']=='worker_interrupted'


def test_translation_backlog_does_not_exclude_index_or_other_session(factory):
    with factory() as db:
        first=seed(db,mode='real');first.status='recording'
        second=seed(db,mode='real',session_id='other',stream_id='other-stream')
        for n in range(settings.processing_backlog_degraded + 5):
            enqueue(db,'alice','translate',f'busy-{n}',{},session_id=first.id)
        index=enqueue(db,'alice','index_segment','protected-index',{},session_id=first.id)
        other=enqueue(db,'alice','translate','other-translation',{},session_id=second.id)
        db.commit()
        ids=pending_task_ids(db)
        assert set(ids[:3]) & {index.id,other.id} == {index.id,other.id}
