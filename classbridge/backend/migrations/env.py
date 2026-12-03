from logging.config import fileConfig
from alembic import context
from alembic.util import CommandError
from sqlalchemy import engine_from_config,pool,text
from app.config import settings, sqlite_database_path
from app.db import Base
import app.models
config=context.config
if config.config_file_name and config.attributes.get('configure_logger', True):
    fileConfig(config.config_file_name)
target_metadata=Base.metadata


def migrate(connection):
    context.configure(connection=connection,target_metadata=target_metadata)
    with context.begin_transaction():context.run_migrations()


if context.is_offline_mode():
    context.configure(url=settings.database_url,target_metadata=target_metadata,literal_binds=True,dialect_opts={'paramstyle':'named'})
    with context.begin_transaction():context.run_migrations()
elif config.attributes.get('connection') is not None:
    migrate(config.attributes['connection'])
else:
    config.set_main_option('sqlalchemy.url',settings.database_url.replace('%','%%'))
    connectable=engine_from_config(config.get_section(config.config_ini_section),prefix='sqlalchemy.',poolclass=pool.NullPool)
    try:
        with connectable.connect() as connection:
            if connection.dialect.name=='postgresql':
                connection.execute(text('CREATE EXTENSION IF NOT EXISTS vector'))
                connection.commit()
            elif connection.dialect.name == 'sqlite':
                from app.db_schema import inspect_database

                invocation = getattr(config.cmd_opts, 'cmd', ())
                if invocation and invocation[0].__name__ == 'stamp':
                    raise CommandError('SQLite 旧库请使用 python -m app.db_admin adopt --offline 核对结构并登记版本。')
                status = inspect_database(connection, identify_legacy=True)
                if status.state not in ('fresh', 'outdated', 'current'):
                    raise CommandError(status.describe(sqlite_database_path(connectable.url) or 'SQLite 内存库'))
                connection.rollback()
            migrate(connection)
    finally:
        connectable.dispose()
