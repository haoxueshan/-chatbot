"""Regression coverage for database preflight and offline maintenance."""
from contextlib import closing
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
from unittest.mock import AsyncMock

from alembic import command
import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.orm import Session as OrmSession
from sqlalchemy.pool import NullPool

from app.config import Settings, settings, sqlite_database_path
from app.db import Base
from app.db_admin import database_status, maintain_sqlite, require_database
from app.db_schema import DatabaseStartupError, migration_config
from migrations import schema_v1 as old

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def sqlite_file(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, 'environment', 'development')
    path = tmp_path / '数据库 fixture.db'
    engine = create_engine(f'sqlite:///{path.as_posix()}', poolclass=NullPool)
    try:
        yield path, engine
    finally:
        engine.dispose()


def migrate_fixture(engine, revision):
    with engine.begin() as connection:
        connection.exec_driver_sql('BEGIN')
        command.upgrade(migration_config(connection), revision)


def seed_old(engine):
    with OrmSession(engine) as db:
        db.add(old.User(id='u', username='history', password_hash='fixture'))
        db.flush()
        db.add(old.Session(id='s', user_id='u', title='历史会话', mode='real', duration_ms=1200))
        db.flush()
        db.add(old.RecognitionStream(id='r', session_id='s', mode='real', status='stopped'))
        db.flush()
        db.add(old.SegmentRevision(id='v', session_id='s', stream_id='r', sentence_id='line',
                                   source_revision=4, start_ms=0, end_ms=1200, text='원문 evidence', mode='real'))
        db.flush()
        db.add_all([
            old.Translation(id='t', segment_id='v', source_revision=4, text='正式译文', mode='real'),
            old.Stage(id='stage', session_id='s', user_id='u', topic='课堂', summary='阶段总结',
                      sources=[{'sentence_id': 'line', 'source_revision': 4}], mode='real'),
            old.Chunk(id='chunk', user_id='u', session_id='s', sentence_id='line', source_revision=4, text='原文证据'),
            old.Chat(id='chat', user_id='u', session_id='s', question='问题', answer='答案', mode='real', scope='session'),
        ])
        db.flush()
        db.add(old.Citation(id='citation', chat_id='chat', chunk_id='chunk', session_id='s', sentence_id='line',
                            source_revision=4, kind='sentence', quote='原文证据'))
        db.execute(text("UPDATE sessions SET target_language='ja' WHERE id='s'"))
        db.execute(text("UPDATE translations SET target_language='ja' WHERE id='t'"))
        db.commit()


def test_fresh_and_repeat_start(sqlite_file):
    path, engine = sqlite_file
    assert database_status(engine).state == 'fresh'
    assert not path.exists()
    with pytest.raises(DatabaseStartupError, match='fresh'):
        require_database(engine)
    with pytest.raises(DatabaseStartupError, match='数据库不存在'):
        maintain_sqlite(engine, 'upgrade')
    assert not path.exists()
    assert require_database(engine, initialize=True).heads == ('0006',)
    assert require_database(engine, initialize=True).state == 'current'
    assert maintain_sqlite(engine, 'upgrade')[1] is None
    assert not (path.parent / 'backups').exists()


def test_offline_upgrade_keeps_all_evidence_and_checks_language_uniqueness(sqlite_file):
    path, engine = sqlite_file
    with closing(sqlite3.connect(path)) as db:
        assert db.execute('PRAGMA journal_mode=WAL').fetchone() == ('wal',)
    migrate_fixture(engine, '0005')
    seed_old(engine)
    with pytest.raises(DatabaseStartupError) as rejected:
        require_database(engine, initialize=True)
    message = str(rejected.value)
    assert '0005' in message and '0006' in message and 'sessions.target_languages' in message
    assert not (path.parent / 'backups').exists()
    upgraded, backup = maintain_sqlite(engine, 'upgrade')
    assert upgraded.heads == ('0006',) and backup.is_file()
    with closing(sqlite3.connect(backup)) as saved:
        assert saved.execute('PRAGMA integrity_check').fetchone() == ('ok',)
        assert saved.execute('SELECT version_num FROM alembic_version').fetchone() == ('0005',)
        assert saved.execute('SELECT text FROM translations').fetchone() == ('正式译文',)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute('SELECT title,target_languages,target_languages_locked FROM sessions').fetchone() == (
            '历史会话', '["ja"]', 1)
        assert db.execute('SELECT text,source_revision FROM segment_revisions').fetchone() == ('원문 evidence', 4)
        assert db.execute('SELECT text,target_language FROM translations').fetchone() == ('正式译文', 'ja')
        assert db.execute('SELECT summary FROM stages').fetchone() == ('阶段总结',)
        assert db.execute('SELECT text,source_revision FROM chunks').fetchone() == ('原文证据', 4)
        assert db.execute('SELECT quote,source_revision FROM citations').fetchone() == ('原文证据', 4)
        assert not db.execute('PRAGMA foreign_key_check').fetchall()
        insert = """INSERT INTO translations (id,segment_id,source_revision,translation_revision,text,status,mode,created_at,target_language)
                    VALUES (?,'v',4,1,'test','final','real',CURRENT_TIMESTAMP,?)"""
        db.execute(insert, ('t-en', 'en'))
        with pytest.raises(sqlite3.IntegrityError):
            db.execute(insert, ('t-en-duplicate', 'en'))
        db.commit()
    assert maintain_sqlite(engine, 'upgrade')[1] is None


def test_unversioned_create_all_schema_requires_explicit_adoption(sqlite_file):
    path, engine = sqlite_file
    Base.metadata.create_all(engine)
    assert database_status(engine, identify_legacy=True).match == '0006'
    assert database_status(engine).state == 'unversioned'
    with pytest.raises(DatabaseStartupError, match='unversioned'):
        require_database(engine, initialize=True)
    with pytest.raises(DatabaseStartupError, match='unversioned'):
        maintain_sqlite(engine, 'upgrade')
    adopted, backup = maintain_sqlite(engine, 'adopt')
    assert adopted.heads == ('0006',) and backup.is_file()
    with closing(sqlite3.connect(backup)) as previous:
        assert previous.execute("SELECT name FROM sqlite_schema WHERE name='alembic_version'").fetchone() is None


def test_direct_launch_reports_only_the_missing_upgrade_for_a_supported_orm_variant(sqlite_file):
    path, engine = sqlite_file
    Base.metadata.create_all(engine)
    maintain_sqlite(engine, 'adopt')
    with engine.begin() as connection:
        connection.exec_driver_sql('BEGIN')
        command.downgrade(migration_config(connection), '0005')

    env = {**os.environ, 'ENVIRONMENT': 'development', 'TASK_MODE': 'local', 'PYTHONUTF8': '1',
           'DATABASE_URL': f'sqlite:///{path.as_posix()}', 'DASHSCOPE_API_KEY': '', 'SONIOX_API_KEY': ''}
    process = subprocess.run([sys.executable, str(ROOT / 'main.py')], cwd=path.parent, env=env,
                             capture_output=True, encoding='utf-8', timeout=20)
    assert process.returncode == 1
    assert '当前数据库版本：0005，程序要求版本：0006' in process.stderr
    assert '缺少字段：sessions.target_languages' in process.stderr
    assert '唯一约束不一致：translations' in process.stderr
    for misleading in ('Traceback', 'Started server process', 'asr_profiles', 'citations.position'):
        assert misleading not in process.stderr + process.stdout
    assert database_status(engine).heads == ('0005',)
    status, backup = maintain_sqlite(engine, 'upgrade')
    assert status.heads == ('0006',) and backup.is_file()


def test_unversioned_0005_must_be_adopted_before_upgrade(sqlite_file):
    path, engine = sqlite_file
    migrate_fixture(engine, '0005')
    seed_old(engine)
    with engine.begin() as conn:
        conn.exec_driver_sql('DROP TABLE alembic_version')
    assert database_status(engine, identify_legacy=True).match == '0005'
    status, _ = maintain_sqlite(engine, 'adopt')
    assert status.state == 'outdated' and status.heads == ('0005',)
    maintain_sqlite(engine, 'upgrade')
    with closing(sqlite3.connect(path)) as db:
        assert db.execute('SELECT text FROM translations').fetchone() == ('正式译文',)


@pytest.mark.parametrize('tamper', ['DROP INDEX ix_sessions_folder_id',
                                    'CREATE TRIGGER extra_trigger AFTER INSERT ON sessions BEGIN SELECT 1; END'])
def test_unknown_unversioned_shape_is_not_stamped(sqlite_file, tamper):
    path, engine = sqlite_file
    migrate_fixture(engine, '0005')
    with engine.begin() as db:
        db.exec_driver_sql('DROP TABLE alembic_version')
        db.exec_driver_sql(tamper)
    assert database_status(engine, identify_legacy=True).match is None
    with pytest.raises(DatabaseStartupError, match='unversioned'):
        maintain_sqlite(engine, 'adopt')
    assert not (path.parent / 'backups').exists()


def test_fk_integrity_must_pass_before_stamping(sqlite_file):
    path, engine = sqlite_file
    migrate_fixture(engine, '0005')
    with engine.begin() as conn:
        conn.exec_driver_sql('DROP TABLE alembic_version')
        conn.exec_driver_sql("""INSERT INTO session_folders(id,user_id,name,name_key,created_at,updated_at)
                               VALUES ('orph','missing','x','x',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)""")
    with pytest.raises(DatabaseStartupError, match='外键检查'):
        maintain_sqlite(engine, 'adopt')
    assert database_status(engine).state == 'unversioned'


@pytest.mark.parametrize('sql,expected', [
    ("UPDATE alembic_version SET version_num='0006'", 'inconsistent'),
    ("UPDATE alembic_version SET version_num='9999'", 'unsupported'),
    ('CREATE TABLE _alembic_tmp_translations (id TEXT)', 'incomplete'),
    ("ALTER TABLE sessions ADD COLUMN target_languages JSON NOT NULL DEFAULT '[]'", 'incomplete'),
])
def test_unusable_schema_never_runs_upgrade(sqlite_file, sql, expected):
    path, engine = sqlite_file
    migrate_fixture(engine, '0005')
    with engine.begin() as conn:
        conn.exec_driver_sql(sql)
    assert database_status(engine).state == expected
    with pytest.raises(DatabaseStartupError, match=expected):
        maintain_sqlite(engine, 'upgrade')
    assert not (path.parent / 'backups').exists()


def test_backup_failure_does_not_touch_schema(sqlite_file):
    path, engine = sqlite_file
    migrate_fixture(engine, '0005')
    bad_folder = path.parent / 'regular file'
    bad_folder.write_text('not a directory')
    with pytest.raises(DatabaseStartupError, match='备份失败'):
        maintain_sqlite(engine, 'upgrade', backup_dir=bad_folder)
    assert database_status(engine).heads == ('0005',)
    assert database_status(engine).state == 'outdated'


@pytest.mark.asyncio
async def test_failed_migration_rolls_back_ddl_and_api_worker_does_not_launch(sqlite_file, monkeypatch):
    import app.db as db_module
    import app.main as main_module
    import app.workers.tasks as tasks

    path, engine = sqlite_file
    migrate_fixture(engine, '0005')
    seed_old(engine)
    # The preflight builds reference databases separately before injection.
    assert database_status(engine).state == 'outdated'
    def fail(config, revision):
        connection = config.attributes['connection']
        connection.exec_driver_sql("ALTER TABLE sessions ADD COLUMN target_languages JSON NOT NULL DEFAULT '[]'")
        connection.exec_driver_sql("UPDATE sessions SET title='unexpected change'")
        raise RuntimeError('simulated migration failure')
    monkeypatch.setattr(command, 'upgrade', fail)
    with pytest.raises(DatabaseStartupError, match='迁移失败') as failure:
        maintain_sqlite(engine, 'upgrade')
    assert 'database.sqlite3' in str(failure.value)
    assert database_status(engine).state == 'outdated'
    with closing(sqlite3.connect(path)) as db:
        assert db.execute('SELECT title FROM sessions').fetchone() == ('历史会话',)
        assert 'target_languages' not in {col[1] for col in db.execute('PRAGMA table_info(sessions)')}
    monkeypatch.setattr(db_module, 'engine', engine)
    monkeypatch.setattr(settings, 'task_mode', 'local')
    worker = AsyncMock()
    monkeypatch.setattr(tasks, 'isolated_local_worker_loop', worker)
    with pytest.raises(DatabaseStartupError, match='outdated'):
        async with main_module.lifespan(main_module.app):
            pytest.fail('API accepted an incompatible schema')
    worker.assert_not_called()


@pytest.mark.parametrize('mode', ['DELETE', 'WAL'])
def test_another_connection_blocks_exclusive_backup_upgrade(sqlite_file, mode):
    path, engine = sqlite_file
    with closing(sqlite3.connect(path)) as active:
        active.execute(f'PRAGMA journal_mode={mode}')
    migrate_fixture(engine, '0005')
    with closing(sqlite3.connect(path)) as active:
        active.execute('BEGIN')
        active.execute('SELECT version_num FROM alembic_version').fetchone()
        with pytest.raises(DatabaseStartupError, match='无法独占'):
            maintain_sqlite(engine, 'upgrade')
    assert not (path.parent / 'backups').exists()


def test_check_only_refuses_celery_start(sqlite_file, monkeypatch):
    from types import SimpleNamespace

    import app.db as db_module
    from app.workers.tasks import _require_worker_database, celery_app

    _, engine = sqlite_file
    migrate_fixture(engine, '0005')
    monkeypatch.setattr(db_module, 'engine', engine)
    with pytest.raises(SystemExit, match='0005'):
        _require_worker_database(SimpleNamespace(app=celery_app))
    assert database_status(engine).state == 'outdated'


@pytest.mark.parametrize('service', ['worker', 'beat'])
def test_celery_command_refuses_outdated_database_before_consuming(sqlite_file, service):
    path, engine = sqlite_file
    migrate_fixture(engine, '0005')
    env = {**os.environ, 'PYTHONUTF8': '1', 'DATABASE_URL': f'sqlite:///{path.as_posix()}',
           'ENVIRONMENT': 'development', 'TASK_MODE': 'celery', 'REDIS_URL': 'redis://127.0.0.1:1/0',
           'DASHSCOPE_API_KEY': '', 'SONIOX_API_KEY': ''}
    args = ['--pool=solo'] if service == 'worker' else ['--schedule', str(path.parent / 'beat')]
    process = subprocess.run([sys.executable, '-m', 'celery', '-A', 'app.workers.tasks:celery_app',
                              service, *args], env=env, cwd=ROOT, capture_output=True, encoding='utf-8', timeout=20)
    assert process.returncode != 0
    assert '当前数据库版本：0005' in process.stderr
    assert 'sessions.target_languages' in process.stderr
    assert database_status(engine).state == 'outdated'


def test_windows_unicode_path_resolution_is_independent_of_cwd(tmp_path, monkeypatch):
    from app import config

    base = tmp_path / '数据库 包含空格'
    base.mkdir()
    monkeypatch.setattr(config, 'BACKEND_DIR', base)
    expected = base / 'nested' / 'test.db'
    for cwd in (base, tmp_path):
        monkeypatch.chdir(cwd)
        cfg = Settings(_env_file=None, database_url='sqlite:///./nested/test.db')
        assert sqlite_database_path(create_engine(cfg.database_url).url) == expected
    assert not expected.exists()


def test_uri_sqlite_path_is_normalized_without_losing_readonly_mode(tmp_path, monkeypatch):
    from app import config

    monkeypatch.setattr(config, 'BACKEND_DIR', tmp_path)
    path = tmp_path / '共享 db.sqlite'
    with closing(sqlite3.connect(path)) as db:
        db.execute('CREATE TABLE fixture(id)')
    cfg = Settings(_env_file=None, database_url='sqlite:///file:共享%20db.sqlite?mode=ro&uri=true')
    engine = create_engine(cfg.database_url)
    try:
        assert sqlite_database_path(engine.url) == path
        with engine.connect() as db:
            assert db.exec_driver_sql('SELECT * FROM fixture').all() == []
        with pytest.raises(DatabaseStartupError, match='只读'):
            maintain_sqlite(engine, 'upgrade')
    finally:
        engine.dispose()


def test_alembic_and_preflight_share_relative_database_from_different_cwds(tmp_path):
    with TemporaryDirectory(prefix='数据库 检查 ', dir=ROOT) as tmp:
        path = Path(tmp) / 'history.db'
        relative = path.relative_to(ROOT).as_posix()
        env = {**os.environ, 'PYTHONPATH': str(ROOT), 'ENVIRONMENT': 'development', 'PYTHONUTF8': '1',
               'DATABASE_URL': f'sqlite:///{relative}', 'DATA_DIR': str(tmp_path / 'files'),
               'DASHSCOPE_API_KEY': '', 'SONIOX_API_KEY': ''}
        def run(*args, cwd=tmp_path):
            run_env = {key: value for key, value in env.items() if key != 'PYTHONPATH'} if args[0] == 'alembic' else env
            return subprocess.run([sys.executable, '-m', *args], env=run_env, cwd=cwd,
                                  capture_output=True, encoding='utf-8', timeout=25)
        result = run('alembic', '-c', str(ROOT / 'alembic.ini'), 'upgrade', '0005')
        assert result.returncode == 0, result.stderr
        result = run('app.db_admin', 'check', cwd=ROOT)
        assert result.returncode == 1 and 'outdated' in result.stdout and str(path) in result.stdout
        assert not (tmp_path / relative).exists()
        result = run('app.db_admin', 'upgrade', '--offline')
        assert result.returncode == 0 and 'current' in result.stdout and '已校验' in result.stdout, result.stderr
        assert run('app.db_admin', 'check').returncode == 0
        with closing(sqlite3.connect(path)) as db:
            db.execute('DROP TABLE alembic_version')
        for arguments in (('upgrade', 'head'), ('stamp', 'head')):
            result = run('alembic', '-c', str(ROOT / 'alembic.ini'), *arguments)
            assert result.returncode != 0
            assert 'app.db_admin adopt' in result.stderr + result.stdout
        with closing(sqlite3.connect(path)) as db:
            assert db.execute("SELECT name FROM sqlite_schema WHERE name='alembic_version'").fetchone() is None
