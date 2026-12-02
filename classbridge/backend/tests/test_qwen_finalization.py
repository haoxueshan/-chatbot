import asyncio
import json
from unittest.mock import AsyncMock

import httpx
import pytest

from app.config import settings
from app.models import Event, Outbox, ProcessingTask, SegmentRevision, Session, Translation, User
from app.providers import aliyun
from app.services import asr_profiles
from app.services.events import unconfirmed_segments
from app.ws.live import LiveCapture
from app.workers.tasks import execute_task
from test_core import client, factory, seed
from test_providers import install_http


def install_qwen_socket(monkeypatch, *scripts):
    monkeypatch.setattr(settings, 'dashscope_api_key', 'mock-only')
    monkeypatch.setattr(settings, 'dashscope_workspace_id', 'mock-workspace')
    sockets = []
    scripts = iter(scripts)

    class Socket:
        def __init__(self, ending, text):
            self.ending, self.text = ending, text
            self.inbox = asyncio.Queue()
            self.actions = []
            self.audio_bytes = 0

        def event(self, name, sentence=None):
            data = {'header': {'task_id': self.task_id, 'event': name}, 'payload': {}}
            if sentence is not None:
                data['payload']['output'] = {'sentence': sentence}
            self.inbox.put_nowait(json.dumps(data))

        def sentence(self, *, sid=1, text, end=None, final=False):
            self.event('result-generated', dict(sentence_id=sid, text=text, begin_time=0,
                                               end_time=end, sentence_end=final))

        async def send(self, data):
            if isinstance(data, bytes):
                assert self.actions == ['run-task']
                if not self.audio_bytes:
                    for revision in range(1, 10):
                        self.sentence(text=self.text[:revision])
                self.audio_bytes += len(data)
                return
            message = json.loads(data)
            action = message['header']['action']
            self.actions.append(action)
            if action == 'run-task':
                self.task_id = message['header']['task_id']
                self.parameters = message['payload']['parameters']
                self.event('task-started')
                return
            assert action == 'finish-task' and message['header']['task_id'] == self.task_id
            if self.ending in ('empty', 'empty_other', 'empty_then_final'):
                self.sentence(sid=2 if self.ending == 'empty_other' else 1, text=' ', end=200, final=True)
                if self.ending == 'empty':
                    self.sentence(text='', end=200, final=True)
            if self.ending in ('final', 'duplicate', 'one_missing', 'empty_then_final'):
                # The final may already be readable while send() is completing.
                self.sentence(text=self.text, end=200, final=True)
                if self.ending == 'duplicate':
                    self.sentence(text=self.text, end=200, final=True)
                if self.ending == 'one_missing':
                    self.sentence(sid=2, text='另一个待确认片段')
            elif self.ending == 'invalid':
                self.sentence(text=self.text, final=True)  # missing final timestamp
            self.event('task-finished')
            await asyncio.sleep(0)

        async def recv(self):
            return await self.inbox.get()

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

    def connect(*args, **kwargs):
        socket = Socket(*next(scripts))
        sockets.append(socket)
        return socket

    monkeypatch.setattr(aliyun, 'connect', connect)
    return sockets


async def start_capture(session_id, user_id):
    capture = LiveCapture(AsyncMock(), session_id, user_id)
    async with asyncio.timeout(3):
        await capture.start(f'request-{session_id}')
        while not capture.ready:
            assert capture.task is not None and not capture.task.done()
            await asyncio.sleep(.001)
    return capture


def stopped_diagnostics(db, session_id):
    return next(event.payload['diagnostics'] for event in db.query(Event).filter_by(
        session_id=session_id, type='session.state').all() if event.payload.get('state') == 'stopped')


@pytest.mark.asyncio
@pytest.mark.parametrize('ending', ['final', 'missing', 'empty', 'empty_other', 'empty_then_final', 'invalid', 'duplicate', 'one_missing'])
async def test_qwen_final_or_interrupted_source_reaches_correct_destination(factory, monkeypatch, ending):
    original = '今天我们一起学习人工智能。'
    translated = '오늘 우리는 함께 인공지능을 공부합니다.'
    sockets = install_qwen_socket(monkeypatch, (ending, original))
    mt_requests = []

    def mt(request):
        mt_requests.append(json.loads(request.content))
        chunk = {'choices': [{'delta': {'content': translated}, 'finish_reason': 'stop'}]}
        return httpx.Response(200, headers={'Content-Type': 'text/event-stream'},
                              text=f'data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n')

    install_http(monkeypatch, mt)
    with factory() as db:
        user = db.get(User, 'alice')
        user.settings = {'asr_language_mode': 'zh'}
        session = seed(db, mode='real')
        session.target_language = 'ko'
        session.target_languages = ['ko']
        db.commit()

    capture = await start_capture('lesson', 'alice')
    await capture.audio(bytes(640))
    await asyncio.wait_for(capture.stop(), 4)
    assert sockets[0].actions == ['run-task', 'finish-task'] and sockets[0].audio_bytes == 640
    assert sockets[0].parameters['language_hints'] == ['zh']
    assert 'target_lang' not in sockets[0].parameters

    saved_final = ending in ('final', 'duplicate', 'one_missing', 'empty_then_final')
    interrupted_count = int(ending in ('missing', 'empty', 'empty_other', 'invalid', 'one_missing'))
    with factory() as db:
        session = db.get(Session, 'lesson')
        assert session.status == 'stopped' and session.active_stream_id is None
        diagnostics = stopped_diagnostics(db, 'lesson')
        assert diagnostics['finalization_phase'] == 'DONE'
        assert diagnostics['asr_partial_received'] == diagnostics['asr_partial_consumed'] == (10 if ending == 'one_missing' else 9)
        assert diagnostics['asr_final_validated'] == diagnostics['asr_final_received'] == diagnostics['asr_final_consumed'] == (
            2 if ending == 'duplicate' else int(saved_final))
        assert diagnostics['asr_final_committed'] == int(saved_final)
        assert diagnostics['asr_final_rejected'] == diagnostics['asr_protocol_errors'] == int(ending == 'invalid')
        assert diagnostics['empty_final_events'] == {'empty': 2, 'empty_other': 1, 'empty_then_final': 1}.get(ending, 0)
        assert diagnostics['asr_empty_final_unconfirmed_sentences'] == int(ending == 'empty')
        assert 'empty_final_sentence_ids' not in diagnostics
        assert diagnostics['effective_language_hints'] == ['zh']
        assert diagnostics['effective_language_hints_source'] == 'user'
        assert diagnostics['asr_finish_sent'] is True
        assert diagnostics['asr_task_finished'] is (ending != 'invalid')
        assert diagnostics['asr_results_drained'] is (True if ending != 'invalid' else None)
        assert diagnostics['first_failure_code'] == ('protocol_error' if ending == 'invalid' else None)
        assert diagnostics['asr_unconfirmed_sentences'] == interrupted_count
        missing_code = 'asr_final_missing' if ending in ('missing', 'empty', 'empty_other', 'one_missing') else None
        assert diagnostics['asr_finalization_code'] == missing_code
        interrupted = unconfirmed_segments(db, 'lesson')
        assert len(interrupted) == interrupted_count
        if interrupted:
            assert interrupted[0]['text'] == ('另一个待确认片段' if ending == 'one_missing' else original[:9])
            assert interrupted[0]['source_final'] is False
            assert interrupted[0].get('reason_code') == ('asr_empty_final' if ending == 'empty' else missing_code)
        assert db.query(SegmentRevision).count() == int(saved_final)
        assert db.query(ProcessingTask).filter_by(kind='index_segment').count() == int(saved_final)
        tasks = db.query(ProcessingTask).filter_by(kind='translate').all()
        assert len(tasks) == int(saved_final)
        assert not mt_requests
        if not tasks:
            return
        source = db.query(SegmentRevision).one()
        task = tasks[0]
        assert source.text == original
        assert task.payload['target_language'] == 'ko' and task.payload['segment_id'] == source.id
        assert db.query(Outbox).filter_by(task_id=task.id).count() == 1
        task_id = task.id

    await execute_task(task_id)
    await execute_task(task_id)
    assert len(mt_requests) == 1 and mt_requests[0]['translation_options']['target_lang'] == 'Korean'
    assert mt_requests[0]['messages'][0]['content'] == original
    with factory() as db:
        assert db.query(Translation).one().text == translated
        event = db.query(Event).filter_by(type='translation.final').one().payload
        assert event['target_language'] == 'ko' and event['translation'] == translated


@pytest.mark.asyncio
async def test_qwen_finalization_isolated_between_users_and_profiles(factory, monkeypatch):
    sockets = install_qwen_socket(monkeypatch, ('missing', '中文未确认文本至少九字'), ('final', '오늘은 English 수업입니다.'))
    with factory() as db:
        for user_id, hints in (('alice', []), ('bob', ['ko', 'en'])):
            user = db.get(User, user_id)
            user.settings = {'asr_language_mode': 'zh'}
            asr_profiles.bootstrap(db, user)
            profile = db.query(asr_profiles.ASRProfile).filter_by(user_id=user_id).one()
            profile.language_hints = hints
            seed(db, mode='real', owner=user_id, session_id=user_id, stream_id=f'old-{user_id}')

    first = await start_capture('alice', 'alice')
    second = await start_capture('bob', 'bob')
    await asyncio.gather(first.audio(bytes(640)), second.audio(bytes(640)))
    async with asyncio.timeout(4):
        await asyncio.gather(first.stop(), second.stop())
    assert 'language_hints' not in sockets[0].parameters  # Explicit profile auto overrides Chinese preference.
    assert sockets[1].parameters['language_hints'] == ['ko', 'en']
    assert sockets[0].task_id != sockets[1].task_id
    with factory() as db:
        first_result = stopped_diagnostics(db, 'alice')
        second_result = stopped_diagnostics(db, 'bob')
        assert first_result['asr_finalization_code'] == 'asr_final_missing'
        assert second_result['asr_finalization_code'] is None
        assert first_result['asr_final_received'] == 0 and second_result['asr_final_received'] == 1
        assert first_result['effective_language_hints_source'] == second_result['effective_language_hints_source'] == 'model'
        assert db.query(SegmentRevision).one().session_id == 'bob'
        assert db.query(ProcessingTask).filter_by(kind='translate').one().user_id == 'bob'
        assert len(unconfirmed_segments(db, 'alice')) == 1 and not unconfirmed_segments(db, 'bob')


def test_chinese_asr_preference_and_qwen_profile_can_be_saved(client):
    assert client.patch('/api/settings', json={'asr_language_mode': 'zh', 'target_language': 'ko'}).status_code == 200
    profile = next(p for p in client.get('/api/asr/profiles').json() if p['provider'] == 'aliyun')
    response = client.patch(f"/api/asr/profiles/{profile['id']}", json={'language_hints': ['zh']})
    assert response.status_code == 200 and response.json()['language_hints'] == ['zh']
    preferences = client.get('/api/settings').json()
    assert preferences['asr_language_mode'] == 'zh' and preferences['target_language'] == 'ko'
