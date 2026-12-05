import asyncio
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from threading import Event
from time import monotonic

import pytest
from alembic import command
from fastapi import FastAPI
from fastapi.exceptions import RequestValidationError
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, func, select, text
from sqlalchemy.orm import sessionmaker
from starlette.websockets import WebSocketDisconnect

from app import main
from app.admin import application, authentication
from app.api import auth, knowledge, sessions
from app.cli import create_system_admin
from app.config import settings
from app.db import get_db
from app.db_admin import require_database
from app.db_schema import migration_config
from app.models import (
    ASRProfile, AdminAuditLog, Administrator, AudioAsset, Chat, Chunk, Citation, Document, Outbox,
    ProcessingTask, RecognitionStream, SegmentRevision, Session, SessionFolder, Stage, Translation,
    User, UserDeletionJob, now,
)
from app.providers.aliyun import AliyunProvider
from app.services import user_deletion
from app.services.accounts import hasher
from app.services.storage import LocalStorage
from app.workers import tasks
from app.ws import live

ORIGIN = 'http://127.0.0.1:8000'
PASSWORD = 'fixture only password'
NEXT_PASSWORD = 'fixture new password'


@pytest.fixture
def p9(tmp_path, monkeypatch):
    engine = create_engine(f'sqlite:///{(tmp_path / "p9.db").as_posix()}')

    @event.listens_for(engine, 'connect')
    def configure(connection, _):
        connection.execute('PRAGMA foreign_keys=ON')
        connection.execute('PRAGMA journal_mode=WAL')

    require_database(engine, initialize=True)
    dbs = sessionmaker(engine, expire_on_commit=False)

    def database():
        with dbs() as db:
            yield db

    monkeypatch.setattr(settings, 'registration_enabled', True)
    monkeypatch.setattr(settings, 'admin_allowed_origins', ORIGIN)
    monkeypatch.setattr(settings, 'admin_session_secret', 'dedicated-unit-test-session-signing-key')
    monkeypatch.setattr(settings, 'allowed_origins', ORIGIN)
    monkeypatch.setattr(settings, 'cookie_secure', False)
    monkeypatch.setattr(settings, 'data_dir', str(tmp_path))
    monkeypatch.setattr(settings, 'storage_backend', 'local')
    monkeypatch.setattr(settings, 'dashscope_api_key', '')
    monkeypatch.setattr(settings, 'soniox_api_key', '')
    for module in (application, authentication, live, tasks):
        monkeypatch.setattr(module, 'SessionLocal', dbs)
    monkeypatch.setattr(application, 'engine', engine)
    monkeypatch.setattr(main, 'windows', main.defaultdict(main.deque))

    app = FastAPI()
    app.add_middleware(main.BoundedAccountBodies)
    app.middleware('http')(main.security)
    app.add_exception_handler(RequestValidationError, main.safe_asr_validation)
    app.include_router(auth.router)
    app.include_router(sessions.router)
    app.include_router(knowledge.router)
    app.include_router(live.router)
    app.dependency_overrides[get_db] = database
    with TestClient(app, base_url=ORIGIN) as unmounted:
        assert unmounted.get('/admin/').status_code == 404
    application.mount_admin(app)
    with dbs() as db:
        db.add(Administrator(username='manager', password_hash=hasher.hash(PASSWORD)))
        db.commit()
    yield app, dbs
    engine.dispose()


def client(p9):
    return TestClient(p9[0], base_url=ORIGIN, headers={'Origin': ORIGIN})


def socket(browser, session_id):
    cookie = browser.cookies[auth.COOKIE_NAME]
    return browser.websocket_connect(f'/ws/sessions/{session_id}', headers={'Cookie': f'{auth.COOKIE_NAME}={cookie}'})


def csrf(browser, path):
    page = browser.get(path)
    assert page.status_code == 200
    match = re.search(r'name="csrf" value="([a-f0-9]{64})"', page.text)
    assert match is not None
    assert page.headers['cache-control'] == 'no-store'
    return match[1]


def admin_signin(browser, password=PASSWORD):
    token = csrf(browser, '/admin/login')
    response = browser.post('/admin/login', data={'username': 'manager', 'password': password, 'csrf': token},
                            follow_redirects=False)
    assert response.status_code == 303
    cookie = next(line for line in response.headers.get_list('set-cookie') if line.startswith(authentication.COOKIE_NAME))
    assert all(attribute in cookie.lower() for attribute in ('httponly', 'samesite=strict', 'path=/admin'))


def register(browser, name='学生한국'):
    result = browser.post('/api/auth/register', json={'username': name, 'password': PASSWORD})
    assert result.status_code == 201, result.text
    return result.json()['id']


def operation(browser, user_id, action, **fields):
    route = f'/admin/accounts/{user_id}/manage/{action}'
    data = {'target': user_id, 'csrf': csrf(browser, route), **fields}
    return browser.post(route, data=data, follow_redirects=False)


def isolated_password_policy(tmp_path, env_contents, code):
    backend = Path(__file__).resolve().parents[1]
    isolated_app = tmp_path / 'backend' / 'app'
    isolated_app.mkdir(parents=True)
    # Preserve the real Settings dotenv lookup relative to config.py without reading or editing the project's .env.
    shutil.copyfile(backend / 'app' / 'config.py', isolated_app / 'config.py')
    (tmp_path / '.env').write_text(env_contents, encoding='utf-8')
    settings_keys = {name.upper() for name in type(settings).model_fields}
    env = {key: value for key, value in os.environ.items() if key.upper() not in settings_keys}
    bootstrap = f'import app, sys\napp.__path__.insert(0, {str(isolated_app)!r})\nsys.path.insert(0, "tests")\n'
    return subprocess.run([sys.executable, '-X', 'utf8', '-c', bootstrap + code],
                          cwd=backend, env=env, capture_output=True, encoding='utf-8', timeout=90)


def test_password_policy_defaults_without_env_values(tmp_path):
    result = isolated_password_policy(tmp_path, '', '''
from app.api.auth import registration_policy
assert registration_policy() == {
    'enabled': False, 'username_min_length': 3, 'username_max_length': 32,
    'password_min_length': 12, 'password_max_length': 200,
}
''')
    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize(('env_contents', 'error'), [
    ('PASSWORD_MIN_LENGTH=abc', 'password_min_length'),
    ('PASSWORD_MIN_LENGTH=8.0', 'password_min_length'),
    ('PASSWORD_MAX_LENGTH=64.5', 'password_max_length'),
    ('PASSWORD_MIN_LENGTH=-1', 'password_min_length'),
    ('PASSWORD_MAX_LENGTH=-1', 'password_max_length'),
    ('PASSWORD_MIN_LENGTH=7', 'password_min_length'),
    ('PASSWORD_MAX_LENGTH=201', 'password_max_length'),
    ('PASSWORD_MIN_LENGTH=65\nPASSWORD_MAX_LENGTH=64', 'PASSWORD_MIN_LENGTH must be <= PASSWORD_MAX_LENGTH'),
])
def test_invalid_password_policy_prevents_startup(tmp_path, env_contents, error):
    result = isolated_password_policy(tmp_path, env_contents, 'from app.main import app')
    assert result.returncode != 0 and 'ValidationError' in result.stderr and error in result.stderr, result.stderr


def test_configured_password_policy_in_fresh_process(tmp_path):
    result = isolated_password_policy(tmp_path, f'''
DATABASE_URL=sqlite:///./password-policy.db
DATA_DIR="{tmp_path.as_posix()}"
REGISTRATION_ENABLED=true
ADMIN_ENABLED=true
ADMIN_SESSION_SECRET=dedicated-password-policy-test-key
ADMIN_ALLOWED_ORIGINS={ORIGIN}
ALLOWED_ORIGINS={ORIGIN}
PASSWORD_MIN_LENGTH=8
PASSWORD_MAX_LENGTH=64
''', 'from test_p9_accounts import exercise_configured_password_policy\nexercise_configured_password_policy()')
    assert result.returncode == 0, result.stderr


def exercise_configured_password_policy():
    from app import cli, db_schema
    from app.db import SessionLocal, init_db

    # The isolated config supplies the database path. Migrations live in the checkout.
    db_schema.BACKEND_DIR = Path(__file__).resolve().parents[1]
    init_db()
    legacy = 'L' * 100
    legacy_hash = hasher.hash(legacy)
    with SessionLocal.begin() as db:
        db.add_all([
            Administrator(username='manager', password_hash=legacy_hash),
            User(username='legacy', password_hash=legacy_hash, settings={'fixture': True}),
            User(username='temporary', password_hash=legacy_hash, must_change_password=True),
        ])

    browser, admin = (TestClient(main.app, base_url=ORIGIN, headers={'Origin': ORIGIN}) for _ in range(2))
    assert browser.get('/api/auth/registration-policy').json() == {
        'enabled': True, 'username_min_length': 3, 'username_max_length': 32,
        'password_min_length': 8, 'password_max_length': 64,
    }
    for length, expected in ((7, 422), (8, 201), (64, 201), (65, 422)):
        result = browser.post('/api/auth/register', json={'username': f'student{length}', 'password': 'r' * length})
        assert result.status_code == expected, result.text

    def login(username, password):
        response = browser.post('/api/auth/login', json={'username': username, 'password': password})
        assert response.status_code == 200, response.text
        return response.json()

    def change(current, new):
        return browser.post('/api/auth/change-password', json={'current_password': current, 'new_password': new})

    assert not login('legacy', legacy)['must_change_password']
    with SessionLocal() as db:
        saved = db.scalar(select(User).where(User.username == 'legacy'))
        assert saved.password_hash == legacy_hash and saved.settings == {'fixture': True}
    assert change(legacy, 'a' * 7).status_code == 422
    assert change(legacy, 'a' * 65).status_code == 422
    assert change(legacy, 'a' * 8).status_code == 200
    assert browser.get('/api/auth/me').status_code == 401
    user_id = login('legacy', 'a' * 8)['id']

    assert login('temporary', legacy)['must_change_password']
    assert browser.get('/api/sessions').status_code == 403
    assert change(legacy, 'b' * 64).status_code == 200
    assert not login('temporary', 'b' * 64)['must_change_password']

    admin_signin(admin, legacy)
    assert admin.get('/api/auth/me').status_code == 401
    form = admin.get(f'/admin/accounts/{user_id}/manage/reset')
    assert form.status_code == 200 and '临时密码（8–64 字符）' in form.text
    for name in ('password', 'confirm_password'):
        assert re.search(rf'name="{name}"[^>]*minlength="8" maxlength="64"', form.text)
    assert re.search(r'name="admin_password"[^>]*maxlength="200"', form.text)
    for length, expected in ((7, 400), (65, 400), (64, 303)):
        password = 't' * length
        response = operation(admin, user_id, 'reset', password=password, confirm_password=password, admin_password=legacy)
        assert response.status_code == expected, response.text
        if expected == 400:
            assert '密码须为 8–64 个字符' in response.text
    assert login('legacy', 't' * 64)['must_change_password']
    assert change('t' * 64, 'c' * 8).status_code == 200
    assert not login('legacy', 'c' * 8)['must_change_password']
    with SessionLocal() as db:
        assert db.get(User, user_id).settings == {'fixture': True}
        assert list(db.scalars(select(AdminAuditLog.action).where(AdminAuditLog.target_user_id == user_id))) == ['reset']

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(cli.sys.stdin, 'isatty', lambda: True)
        patch.setattr(cli.getpass, 'getpass', lambda _: 's' * 8)
        with pytest.raises(SystemExit, match='12–200'):
            cli.create_system_admin('new_manager', reset=False)
        patch.setattr(cli.getpass, 'getpass', lambda _: legacy)
        cli.create_system_admin('new_manager', reset=False)

        patch.setattr(cli.sys, 'argv', ['cli', 'create-admin', '--username', 'cli_user'])
        patch.setenv('CLASSBRIDGE_ADMIN_PASSWORD', 'd' * 7)
        with pytest.raises(SystemExit, match='8–64'):
            cli.main()
        patch.setenv('CLASSBRIDGE_ADMIN_PASSWORD', 'd' * 8)
        cli.main()
        login('cli_user', 'd' * 8)
        cli.sys.argv.append('--reset-password')
        patch.setenv('CLASSBRIDGE_ADMIN_PASSWORD', 'e' * 65)
        with pytest.raises(SystemExit, match='8–64'):
            cli.main()
        patch.setenv('CLASSBRIDGE_ADMIN_PASSWORD', 'e' * 64)
        cli.main()
        assert browser.get('/api/auth/me').status_code == 401
        login('cli_user', 'e' * 64)


def test_registration_validation_limit_and_concurrency(p9, monkeypatch):
    browser = client(p9)
    assert browser.get('/api/auth/registration-policy').json() == {
        'enabled': True, 'username_min_length': 3, 'username_max_length': 32,
        'password_min_length': settings.password_min_length, 'password_max_length': settings.password_max_length}
    monkeypatch.setattr(settings, 'registration_enabled', False)
    assert browser.post('/api/auth/register', json={'username': 'manager', 'password': PASSWORD}).status_code == 403
    monkeypatch.setattr(settings, 'registration_enabled', True)
    for data, status in [
        ({'username': 'test', 'password': PASSWORD, 'is_admin': True}, 422),
        ({'username': 'abc.def', 'password': PASSWORD}, 400),
        ({'username': 'test', 'password': 'short'}, 422),
        ({'username': 'test', 'password': PASSWORD * 12}, 422),
    ]:
        response = browser.post('/api/auth/register', json=data)
        assert response.status_code == status and PASSWORD not in response.text
    assert browser.post('/api/auth/register', content=b'x' * 8193).status_code == 413
    assert browser.post('/api/auth/register', json={}).status_code == 429

    main.windows.clear()
    def concurrent_register(_):
        return client(p9).post('/api/auth/register', json={'username': '  学生한국  ', 'password': PASSWORD}).status_code
    with ThreadPoolExecutor(2) as pool:
        assert sorted(pool.map(concurrent_register, range(2))) == [201, 409]
    assert not browser.cookies
    assert browser.post('/api/auth/login', json={'username': '学生한국', 'password': PASSWORD}).status_code == 200
    with p9[1]() as db:
        assert db.scalar(select(func.count()).select_from(Session)) == 0
        assert db.scalar(select(func.count()).select_from(ProcessingTask)) == 0
        assert db.scalar(select(func.count()).select_from(Administrator)) == 1


def test_admin_isolation_and_read_only_surface(p9):
    browser, other = client(p9), client(p9)
    user_id = register(browser, 'manager')
    assert browser.post('/api/auth/login', json={'username': 'manager', 'password': PASSWORD}).status_code == 200
    assert browser.get('/admin/', follow_redirects=False).status_code == 302
    login_token = csrf(browser, '/admin/login')
    csrf(other, '/admin/login')
    assert other.post('/admin/login', data={'username': 'manager', 'password': PASSWORD, 'csrf': login_token}).status_code == 403
    assert other.post('/admin/login', data={'username': 'manager', 'password': PASSWORD}, headers={'Origin': 'https://invalid.example'}).status_code == 403
    admin_signin(other)
    assert other.get('/api/auth/me').status_code == 401
    admin_signin(browser)
    api = '/admin/user'
    assert 'manager' in browser.get(f'{api}/list?search=manager&sortBy=username&sort=asc&pageSize=20').text
    assert browser.get(f'{api}/list?page=2000000000000&pageSize=99999').status_code in (200, 400)
    assert browser.get(f'{api}/list?page=-3').status_code in (200, 400)
    for order in ('password_hash', 'settings', 'username.secret'):
        assert browser.get(f'{api}/list?sortBy={order}').status_code == 400
    for method, route in [
        ('GET', 'create'), ('POST', 'create'), ('GET', f'edit/{user_id}'),
        ('DELETE', f'delete?pks={user_id}'), ('GET', 'export/csv'), ('POST', 'import'),
        ('GET', 'ajax/lookup'), ('GET', f'{user_id}/settings/download/'),
        ('GET', f'{user_id}/password_hash/preview/'),
    ]:
        assert browser.request(method, f'{api}/{route}').status_code in (400, 403, 404, 405)
    detail = browser.get(f'{api}/details/{user_id}')
    assert detail.status_code == 200
    assert all(value not in detail.text for value in ('password_hash', 'token_hash', 'settings', 'argon2id'))
    assert browser.get('/admin/statics/css/tabler.min.css').status_code == 200
    route = f'/admin/accounts/{user_id}/manage/disable'
    assert client(p9).post(route, data={'target': user_id}, follow_redirects=False).status_code == 302
    assert browser.get(route).status_code == 200
    assert browser.get('/api/auth/me').json()['status'] == 'active'
    assert browser.post(route, data={'target': user_id}).status_code in (400, 403)
    assert browser.post(route, data={'target': user_id, 'csrf': csrf(other, route)}).status_code == 403
    assert browser.post('/api/auth/logout').status_code == 200
    assert browser.get('/admin/').status_code == 200
    assert browser.post('/api/auth/login', json={'username': 'manager', 'password': PASSWORD}).status_code == 200
    assert browser.get('/admin/logout').status_code == 200
    assert browser.get('/admin/').status_code == 200
    admin_csrf = csrf(browser, '/admin/logout')
    assert browser.post('/admin/logout', data={'csrf': admin_csrf}, follow_redirects=False).status_code == 303
    assert browser.get('/admin/', follow_redirects=False).status_code == 302
    assert browser.get('/api/auth/me').status_code == 200


@pytest.mark.parametrize('event', ['disable', 'reset', 'revoke', 'personal'])
def test_lifecycle_ends_only_the_revoked_socket(p9, event):
    administrator, browser, other = client(p9), client(p9), client(p9)
    admin_signin(administrator)
    user_id, other_id = register(browser, 'student'), register(other, 'other')
    for logged_in, username in ((browser, 'student'), (other, 'other')):
        assert logged_in.post('/api/auth/login', json={'username': username, 'password': PASSWORD}).status_code == 200
    with p9[1]() as db:
        first, second = Session(user_id=user_id, title='first'), Session(user_id=other_id, title='second')
        db.add_all([first, second])
        db.commit()
    with socket(browser, first.id) as conn, socket(other, second.id) as peer:
        assert conn.receive_json()['type'] == peer.receive_json()['type'] == 'session.state'
        stamp = monotonic()
        if event == 'personal':
            response = browser.post('/api/auth/change-password', json={
                'current_password': PASSWORD, 'new_password': NEXT_PASSWORD})
            assert response.status_code == 200
        else:
            fields = {'password': NEXT_PASSWORD, 'confirm_password': NEXT_PASSWORD, 'admin_password': PASSWORD} if event == 'reset' else {}
            assert operation(administrator, user_id, event, **fields).status_code == 303
        assert conn.receive_json()['type'] == 'authentication.expired'
        assert monotonic() - stamp < 5
        assert conn.receive()['code'] == 4401
        peer.send_json({'type': 'ping'})
        assert peer.receive_json()['type'] == 'connection.pong'
    assert browser.get('/api/auth/me').status_code == 401
    if event == 'disable':
        assert operation(administrator, user_id, 'enable').status_code == 303
        assert browser.get('/api/auth/me').status_code == 401
    if event == 'reset':
        assert browser.post('/api/auth/login', json={'username': 'student', 'password': NEXT_PASSWORD}).json()['must_change_password']
        assert browser.get('/api/auth/me').status_code == 200
        assert browser.get('/api/sessions').status_code == 403
        with pytest.raises(WebSocketDisconnect) as failure:
            with socket(browser, first.id):
                pass
        assert failure.value.code == 4401
        assert browser.post('/api/auth/change-password', json={
            'current_password': NEXT_PASSWORD, 'new_password': PASSWORD}).status_code == 200
        assert browser.get('/api/auth/me').status_code == 401
        assert not browser.post('/api/auth/login', json={'username': 'student', 'password': PASSWORD}).json()['must_change_password']


def test_disabled_recording_drains_mock_asr_and_keeps_final_audio(p9, monkeypatch):
    monkeypatch.setattr(settings, 'asr_provider', 'aliyun')
    monkeypatch.setattr(settings, 'asr_ws_url', '')
    monkeypatch.setattr(settings, 'dashscope_api_key', 'fixture')
    monkeypatch.setattr(settings, 'dashscope_workspace_id', 'fixture')
    captured_pcm = []
    starts = []

    async def provider(self, audio, *, on_ready, **kwargs):
        starts.append(1)
        await on_ready()
        async for frame in audio:
            captured_pcm.append(frame)
        yield {'sentence_id': 'last', 'text': 'accepted audio drained', 'final': True,
               'start_ms': 0, 'end_ms': 40}

    monkeypatch.setattr(AliyunProvider, 'stream_asr', provider)
    administrator, browser = client(p9), client(p9)
    admin_signin(administrator)
    user_id = register(browser, 'recording-student')
    assert browser.post('/api/auth/login', json={'username': 'recording-student', 'password': PASSWORD}).status_code == 200
    with p9[1]() as db:
        session = Session(user_id=user_id, title='recording fixture', mode='real', retain_audio=True)
        db.add(session)
        db.commit()
    with socket(browser, session.id) as conn:
        conn.receive_json()
        conn.send_json({'type': 'start', 'request_id': 'p9-admission'})
        while True:
            message = conn.receive_json()
            assert message['type'] != 'processing.failed'
            if message.get('ready'):
                break
        conn.send_bytes(bytes(640))
        conn.send_bytes(bytes(640))
        conn.send_json({'type': 'ping'})
        while conn.receive_json()['type'] != 'connection.pong':
            pass
        started = monotonic()
        assert operation(administrator, user_id, 'disable').status_code == 303
        while conn.receive_json()['type'] != 'authentication.expired':
            pass
        assert monotonic() - started < 5
        conn.send_bytes(bytes(640))
        assert conn.receive()['code'] == 4401
    with p9[1]() as db:
        assert db.get(Session, session.id).status == 'stopped'
        asset = db.scalar(select(AudioAsset))
        assert asset.status == 'ready' and asset.duration_ms == 40
        assert LocalStorage().exists(asset.storage_key)
        assert db.scalar(select(SegmentRevision.text)) == 'accepted audio drained'
        assert not db.scalar(select(ProcessingTask.id).where(ProcessingTask.kind == 'translate'))
    assert starts == [1] and sum(map(len, captured_pcm)) == 1280


def seed_account_content(db, user_id):
    folder = SessionFolder(user_id=user_id, name='private folder', name_key='private folder')
    profile = ASRProfile(user_id=user_id, provider='aliyun', model_id='fixture', display_name='private profile',
                         credential_ref='fixture')
    db.add_all([folder, profile])
    db.flush()
    session = Session(user_id=user_id, folder_id=folder.id, asr_profile_id=profile.id, title='private session')
    db.add(session)
    db.flush()
    stream = RecognitionStream(session_id=session.id, mode='demo', status='stopped')
    db.add(stream)
    db.flush()
    source = SegmentRevision(session_id=session.id, stream_id=stream.id, sentence_id='source',
                             text='private source', mode='demo', start_ms=0, end_ms=500)
    db.add(source)
    db.flush()
    audio = AudioAsset(session_id=session.id, stream_id=stream.id, storage_key=f'audio/{session.id}/{stream.id}.wav',
                       expires_at=now())
    doc = Document(user_id=user_id, session_id=session.id, storage_key=f'documents/{user_id}/one/v1.pdf',
                   name='private.pdf', content_type='application/pdf', size_bytes=4)
    export = ProcessingTask(user_id=user_id, session_id=session.id, kind='export',
                            idempotency_key=f'export:{user_id}', payload={'format': 'pdf'})
    archive = f'exports/previous-{user_id}/file.pdf'
    db.add_all([audio, doc, export,
                Translation(segment_id=source.id, source_revision=1, translation_revision=1,
                            target_language='en', text='private translation', mode='demo'),
                Translation(segment_id=source.id, source_revision=1, translation_revision=1,
                            target_language='ko', text='private translation', mode='demo'),
                ProcessingTask(user_id=user_id, kind='cleanup_session_files', status='failed',
                               idempotency_key=f'older:{user_id}', payload={'keys': [archive], 'streams': []})])
    chat = Chat(user_id=user_id, session_id=session.id, question='private question', answer='private answer',
                mode='demo', scope='session')
    db.add_all([chat, Stage(user_id=user_id, session_id=session.id, topic='private stage',
                            summary='private summary', mode='demo')])
    db.flush()
    chunk = Chunk(user_id=user_id, document_id=doc.id, session_id=session.id, text='private chunk')
    db.add(chunk)
    db.flush()
    db.add_all([Outbox(task_id=export.id), Citation(chat_id=chat.id, chunk_id=chunk.id, session_id=session.id,
                                                    document_id=doc.id, source_revision=1,
                                                    kind='document', quote='private quote')])
    db.commit()
    return session.id, stream.id, [audio.storage_key, doc.storage_key, f'exports/{session.id}/{export.id}.pdf', archive]


def test_deletion_is_durable_and_retryable(p9, tmp_path, monkeypatch):
    browser = client(p9)
    admin_signin(browser)
    first, second = register(browser, 'remove-me'), register(browser, 'keep-me')
    store = LocalStorage(tmp_path)
    temp = tmp_path / 'audio-temp'
    temp.mkdir()
    with p9[1]() as db:
        session, stream, keys = seed_account_content(db, first)
        kept_session, _, retained = seed_account_content(db, second)
        db.get(Session, session).status = 'processing'
        db.commit()
    for key in keys + retained:
        store.put(key, b'fixture')
    (temp / f'{stream}.wav').write_bytes(b'fixture')
    preview_response = browser.get(f'/admin/accounts/{first}/manage/delete')
    assert preview_response.status_code == 200 and '正式译文' in preview_response.text
    assert 'private source' not in preview_response.text
    fields = {'confirm_username': 'remove-me', 'admin_password': PASSWORD, 'irreversible': 'yes'}
    assert operation(browser, first, 'delete', **{**fields, 'confirm_username': 'keep-me'}).status_code == 400
    response = operation(browser, first, 'delete', **fields)
    assert response.status_code == 303
    job_id = response.headers['location'].split('/')[-1]
    assert operation(browser, first, 'delete', **fields).headers['location'] == response.headers['location']
    assert browser.post('/api/auth/login', json={'username': 'remove-me', 'password': PASSWORD}).status_code == 401
    tasks.process_account_deletions()
    with p9[1]() as db:
        assert db.get(UserDeletionJob, job_id).status == 'pending'
        assert db.get(User, first).status == 'deleting'
        db.get(Session, session).status = 'stopped'
        db.commit()
    real_cleanup = user_deletion.cleanup_session_files

    def storage_failure(manifest, *, verify):
        assert verify
        store.delete(manifest['keys'][0])
        raise OSError('simulated storage failure')

    monkeypatch.setattr(user_deletion, 'cleanup_session_files', storage_failure)
    tasks.process_account_deletions()
    with p9[1]() as db:
        job = db.get(UserDeletionJob, job_id)
        assert job.status == 'failed'
        assert set(job.cleanup_manifest['keys']) == set(keys)
        assert db.get(User, first).status == 'deletion_failed'
        assert db.get(Session, session) is not None
    assert operation(browser, job_id, 'retry', admin_password=PASSWORD).status_code == 303
    monkeypatch.setattr(user_deletion, 'cleanup_session_files', real_cleanup)
    tasks.process_account_deletions()
    tasks.process_account_deletions()
    with p9[1]() as db:
        assert db.get(User, first) is None and db.get(Session, session) is None
        assert db.get(User, second) and db.get(Session, kept_session)
        assert db.scalar(select(func.count()).select_from(Translation)) == 2
        for model in (AudioAsset, Document, Chunk, Chat, Citation, Stage, SessionFolder, ASRProfile, Outbox):
            assert db.scalar(select(func.count()).select_from(model)) == 1
        assert db.get(UserDeletionJob, job_id).status == 'completed'
        assert list(db.scalars(select(AdminAuditLog.action).where(AdminAuditLog.target_user_id == first)
                              .order_by(AdminAuditLog.created_at))) == [
                                  'delete_requested', 'delete_failed', 'delete_retry', 'delete_completed']
        assert db.execute(text('PRAGMA foreign_key_check')).all() == []
    assert not (temp / f'{stream}.wav').exists()
    assert all(not store.path(key).exists() for key in keys)
    assert all(store.read(key) == b'fixture' for key in retained)


def test_cli_resets_only_the_system_admin(p9, monkeypatch):
    from app import cli

    monkeypatch.setattr(cli, 'SessionLocal', p9[1])
    monkeypatch.setattr(cli, 'initialize_database', lambda: None)
    monkeypatch.setattr(cli.sys.stdin, 'isatty', lambda: True)
    monkeypatch.setattr(cli.getpass, 'getpass', lambda _: NEXT_PASSWORD)
    browser = client(p9)
    register(browser, 'manager')
    assert browser.post('/api/auth/login', json={'username': 'manager', 'password': PASSWORD}).status_code == 200
    admin_signin(browser)
    create_system_admin('manager', reset=True)
    assert browser.get('/admin/', follow_redirects=False).status_code == 302
    assert browser.get('/api/auth/me').status_code == 200
    create_system_admin('new_manager', reset=False)
    with p9[1]() as db:
        assert db.scalar(select(func.count()).select_from(User)) == 1
        assert db.scalar(select(func.count()).select_from(Administrator)) == 2


def test_rename_validates_uniqueness_and_preserves_business_session(p9):
    admin, user = client(p9), client(p9)
    admin_signin(admin)
    user_id = register(user, 'rename-me')
    register(user, 'already-there')
    signed_in = user.post('/api/auth/login', json={'username': 'rename-me', 'password': PASSWORD})
    assert signed_in.status_code == 200
    assert operation(admin, user_id, 'rename', username='already-there').status_code == 409
    assert operation(admin, user_id, 'rename', username='  学习계정  ').status_code == 303
    assert user.get('/api/auth/me').json()['id'] == user_id
    assert user.get('/api/auth/me').json()['username'] == '学习계정'
    assert user.post('/api/auth/login', json={'username': 'rename-me', 'password': PASSWORD}).status_code == 401


def test_delete_waits_for_upload_and_removes_its_tracked_key(p9, monkeypatch):
    admin, user = client(p9), client(p9)
    admin_signin(admin)
    user_id = register(user, 'upload-owner')
    assert user.post('/api/auth/login', json={'username': 'upload-owner', 'password': PASSWORD}).status_code == 200
    entered, release = Event(), Event()
    real_put = LocalStorage.put

    def held_put(store, key, data):
        entered.set()
        assert release.wait(5)
        real_put(store, key, data)

    monkeypatch.setattr(LocalStorage, 'put', held_put)
    path = f'/admin/accounts/{user_id}/manage/delete'
    with ThreadPoolExecutor(2) as pool:
        upload = pool.submit(user.post, '/api/documents',
                             files={'file': ('fixture.pdf', b'%PDF synthetic fixture', 'application/pdf')})
        try:
            assert entered.wait(4)
            with p9[1]() as db:
                document = db.scalar(select(Document).where(Document.user_id == user_id))
                assert document.status == 'uploading'
                key = document.storage_key
            deletion = pool.submit(admin.post, path, follow_redirects=False,
                data={'target': user_id, 'csrf': csrf(admin, path), 'admin_password': PASSWORD,
                      'confirm_username': 'upload-owner', 'irreversible': 'yes'})
        finally:
            release.set()
        assert upload.result(timeout=5).status_code == 201
        assert deletion.result(timeout=5).status_code == 303
    assert LocalStorage().exists(key)
    tasks.process_account_deletions()
    assert not LocalStorage().exists(key)
    with p9[1]() as db:
        assert db.get(User, user_id) is None
        assert not db.scalar(select(Document.id).where(Document.user_id == user_id))


@pytest.mark.asyncio
async def test_export_finishing_after_account_deletion_cannot_write_an_object(p9, monkeypatch):
    from app.services import exporting

    browser = client(p9)
    admin_signin(browser)
    user_id = register(browser, 'export-owner')
    rendering, release = Event(), Event()

    def held_render(*args):
        rendering.set()
        assert release.wait(5)
        return b'fixture export content'

    monkeypatch.setattr(exporting, 'render_pdf', held_render)
    with p9[1]() as db:
        session = Session(user_id=user_id, title='temporary export provision')
        db.add(session)
        db.flush()
        task = ProcessingTask(user_id=user_id, session_id=session.id, kind='export',
                              payload={'format': 'pdf'}, idempotency_key='test-export')
        db.add(task)
        db.commit()
    background = asyncio.create_task(tasks.execute_task(task.id))
    try:
        assert await asyncio.to_thread(rendering.wait, 5)
        response = await asyncio.to_thread(operation, browser, user_id, 'delete',
            confirm_username='export-owner', admin_password=PASSWORD, irreversible='yes')
        assert response.status_code == 303
        await asyncio.to_thread(tasks.process_account_deletions)
        with p9[1]() as db:
            assert db.get(User, user_id) is None
            assert db.get(ProcessingTask, task.id) is None
    finally:
        release.set()
        await asyncio.wait_for(background, 5)
    assert not LocalStorage().exists(f'exports/{session.id}/{task.id}.pdf')


def test_delete_commit_failure_preserves_manifest(p9):
    browser = client(p9)
    admin_signin(browser)
    user_id = register(browser, 'commit-failure')
    with p9[1]() as db:
        _, _, keys = seed_account_content(db, user_id)
    for key in keys:
        LocalStorage().put(key, b'fixture')
    response = operation(browser, user_id, 'delete', confirm_username='commit-failure',
                         admin_password=PASSWORD, irreversible='yes')
    assert response.status_code == 303
    job_id = response.headers['location'].split('/')[-1]
    with p9[1]() as db:
        @event.listens_for(db, 'before_commit')
        def simulated_commit_failure(session):
            if any(isinstance(row, UserDeletionJob) and row.status == 'completed' for row in session.dirty):
                raise RuntimeError('simulated failure before final commit')

        user_deletion.UserDeletionService().execute(db, job_id)
        assert db.get(User, user_id).status == 'deletion_failed'
        job = db.get(UserDeletionJob, job_id)
        assert job.status == 'failed' and set(job.cleanup_manifest['keys']) == set(keys)
    assert operation(browser, job_id, 'retry', admin_password=PASSWORD).status_code == 303
    tasks.process_account_deletions()
    with p9[1]() as db:
        assert db.get(User, user_id) is None
        assert db.get(UserDeletionJob, job_id).status == 'completed'


def test_0006_users_keep_exact_old_identity_and_password(tmp_path):
    engine = create_engine(f'sqlite:///{(tmp_path / "legacy.db").as_posix()}')
    encoded = hasher.hash(PASSWORD)
    try:
        with engine.begin() as conn:
            command.upgrade(migration_config(conn), '0006')
            conn.execute(text("INSERT INTO users VALUES ('legacy','Old Name!',:encoded,'{}',CURRENT_TIMESTAMP)"),
                         {'encoded': encoded})
        with engine.begin() as conn:
            command.upgrade(migration_config(conn), 'head')
        with sessionmaker(engine)() as db:
            user = db.get(User, 'legacy')
            assert user.username == 'Old Name!' and user.password_hash == encoded and hasher.verify(encoded, PASSWORD)
            assert user.status == 'active' and not user.must_change_password and user.last_login_at is None
            assert user.updated_at == user.created_at
            assert db.scalar(select(func.count()).select_from(Administrator)) == 0
    finally:
        engine.dispose()
