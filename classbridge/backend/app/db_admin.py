"""Database startup checks and an explicit local SQLite maintenance command."""
import argparse
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from pathlib import Path
import os
import sqlite3
import tempfile

from alembic import command
from sqlalchemy import create_engine
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.pool import NullPool

from app.config import settings, sqlite_database_path
from app.db_schema import DatabaseStartupError, DatabaseStatus, inspect_database, migration_config, migration_revisions


def database_location(bind):
    path = sqlite_database_path(bind.url)
    if path is not None:
        return str(path)
    return 'SQLite 内存库' if bind.dialect.name == 'sqlite' else f'{bind.dialect.name}（连接配置已隐藏）'


def _error_kind(exc):
    cause = getattr(exc, 'orig', exc)
    code = getattr(cause, 'sqlite_errorname', None)
    return f'{type(cause).__name__} [{code}]' if code else type(cause).__name__


def _file_exists(path):
    try:
        path.stat()
    except FileNotFoundError:
        return False
    if not path.is_file():
        raise DatabaseStartupError(f'配置的 SQLite 路径不是数据库文件：{path}')
    return True


@contextmanager
def _sqlite_connection(path, mode, *, exclusive=False):
    def connect():
        db = sqlite3.connect(f'{path.as_uri()}?mode={mode}', uri=True, timeout=1)
        try:
            db.execute('PRAGMA foreign_keys=ON')
            if exclusive:
                if db.execute('PRAGMA locking_mode=EXCLUSIVE').fetchone()[0] != 'exclusive':
                    raise DatabaseStartupError('SQLite 未能设置独占锁。')
                db.execute('BEGIN EXCLUSIVE')
                # The connection keeps the exclusive lock across this commit so
                # backup can run outside a write transaction.
                db.commit()
            return db
        except BaseException:
            db.close()
            raise

    engine = create_engine('sqlite://', creator=connect, poolclass=NullPool)
    try:
        with engine.connect() as connection:
            yield connection
    finally:
        engine.dispose()


def database_status(bind, *, identify_legacy=False):
    path = sqlite_database_path(bind.url)
    try:
        if path is not None and not _file_exists(path):
            return DatabaseStatus('fresh', (), migration_revisions()[0])
        scope = _sqlite_connection(path, 'ro') if path is not None else bind.connect()
        with scope as connection:
            if path is not None:
                connection.exec_driver_sql('BEGIN')
            return inspect_database(connection, identify_legacy=identify_legacy)
    except (SQLAlchemyError, sqlite3.Error, OSError) as exc:
        raise DatabaseStartupError(f'ClassBridge 无法读取数据库结构：{database_location(bind)}\n'
                                   f'底层错误：{_error_kind(exc)}') from None


def _check_integrity(db):
    if db.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
        raise DatabaseStartupError('SQLite 完整性检查失败。')
    if db.execute('PRAGMA foreign_key_check').fetchone() is not None:
        raise DatabaseStartupError('SQLite 外键检查发现现有记录不完整。')


def _backup(db, path, directory=None):
    directory = directory if directory is not None else path.parent / 'backups'
    try:
        directory.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')
        folder = Path(tempfile.mkdtemp(prefix=f'{path.stem}-{stamp}-', dir=directory))
        pending = folder / 'database.partial'
        with closing(sqlite3.connect(pending)) as destination:
            db.backup(destination)
            _check_integrity(destination)
        with pending.open('rb+') as stream:
            os.fsync(stream.fileno())
        backup = pending.with_suffix('.sqlite3')
        pending.rename(backup)
        return backup
    except (DatabaseStartupError, sqlite3.Error, OSError) as exc:
        failure = str(exc) if isinstance(exc, DatabaseStartupError) else _error_kind(exc)
        raise DatabaseStartupError(f'SQLite 备份失败，未执行迁移：{directory}\n底层错误：{failure}') from None


def _apply_sqlite(connection, status, *, adopt=False, backup=None):
    command_to_run = command.stamp if adopt else command.upgrade
    revision = status.match if adopt else 'head'
    expected = revision if adopt else status.required
    connection.rollback()
    try:
        with connection.begin():
            connection.exec_driver_sql('BEGIN EXCLUSIVE')
            command_to_run(migration_config(connection), revision)
            verified = inspect_database(connection)
            valid = verified.state in ('current', 'outdated') if adopt else verified.state == 'current'
            if not valid or verified.heads != (expected,):
                raise DatabaseStartupError(verified.describe('SQLite'))
            _check_integrity(connection.connection.driver_connection)
    except Exception as exc:
        reason = str(exc) if isinstance(exc, DatabaseStartupError) else _error_kind(exc)
        info = f'\n迁移前备份：{backup}' if backup else ''
        raise DatabaseStartupError(f'SQLite 迁移失败，业务服务未启动。\n底层错误：{reason}{info}') from None


def maintain_sqlite(bind, action, *, backup_dir=None, fresh_only=False):
    path = sqlite_database_path(bind.url)
    if path is None or settings.environment == 'production':
        raise DatabaseStartupError('此维护命令仅适用于非生产的文件型 SQLite。生产请使用显式迁移流程。')
    if bind.url.query.get('mode') == 'ro' or bind.url.query.get('immutable') == '1':
        raise DatabaseStartupError(f'SQLite 连接配置为只读，不能使用此维护命令：{path}')
    try:
        exists = _file_exists(path)
        if not exists and not fresh_only:
            raise DatabaseStartupError(f'SQLite 数据库不存在：{path}\n如需初始化新库，请运行 python -m app.cli init-db。')
        if not exists:
            path.parent.mkdir(parents=True, exist_ok=True)
        mode = 'rw' if exists or bind.url.query.get('mode') == 'rw' else 'rwc'
        with _sqlite_connection(path, mode, exclusive=True) as connection:
            status = inspect_database(connection, identify_legacy=action == 'adopt')
            if action == 'upgrade' and status.state == 'current':
                return status, None
            if action == 'adopt' and (status.state != 'unversioned' or not status.match):
                raise DatabaseStartupError(status.describe(path))
            if action == 'upgrade' and status.state not in (('fresh',) if fresh_only else ('fresh', 'outdated')):
                raise DatabaseStartupError(status.describe(path))
            db = connection.connection.driver_connection
            _check_integrity(db)
            backup = _backup(db, path, backup_dir) if status.state != 'fresh' or action == 'backup' else None
            if action != 'backup':
                _apply_sqlite(connection, status, adopt=action == 'adopt', backup=backup)
                status = inspect_database(connection)
            return status, backup
    except (SQLAlchemyError, sqlite3.Error, OSError) as exc:
        raise DatabaseStartupError(f'无法独占或访问 SQLite 数据库：{path}\n'
                                   f'请停止 API、Worker 和数据库浏览器后重试。底层错误：{_error_kind(exc)}') from None


def require_database(bind, *, initialize=False):
    status = database_status(bind, identify_legacy=True)
    if status.state == 'fresh' and initialize and bind.dialect.name == 'sqlite':
        if sqlite_database_path(bind.url) is not None:
            status, _ = maintain_sqlite(bind, 'upgrade', fresh_only=True)
        else:
            with bind.connect() as connection:
                _apply_sqlite(connection, status)
                status = inspect_database(connection)
    if status.state != 'current':
        raise DatabaseStartupError(status.describe(database_location(bind)))
    return status


def main():
    from app.db import engine

    parser = argparse.ArgumentParser(description='ClassBridge 数据库检查与离线 SQLite 维护')
    parser.add_argument('action', choices=('check', 'backup', 'upgrade', 'adopt'))
    parser.add_argument('--offline', action='store_true', help='已停止所有访问此数据库的服务')
    parser.add_argument('--backup-dir', type=Path, help='SQLite 备份目录')
    args = parser.parse_args()
    try:
        if args.action == 'check':
            status = database_status(engine, identify_legacy=True)
            print(status.describe(database_location(engine)))
            return 0 if status.state in ('current', 'fresh') else 1
        if not args.offline:
            parser.error('请先停止所有数据库使用方，再指定 --offline。')
        status, backup = maintain_sqlite(engine, args.action, backup_dir=args.backup_dir)
        print(status.describe(database_location(engine)))
        if backup:
            print(f'已校验的 SQLite 备份：{backup}')
        return 0
    except DatabaseStartupError as exc:
        parser.exit(1, f'{exc}\n')


if __name__ == '__main__':
    raise SystemExit(main())
