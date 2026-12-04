"""Compare database metadata with the checked-in migration chain."""
from dataclasses import dataclass
from functools import lru_cache
from itertools import groupby

from alembic.config import Config
from alembic.migration import MigrationContext
from alembic.operations import Operations
from alembic.script import ScriptDirectory
from sqlalchemy import PrimaryKeyConstraint, UniqueConstraint, create_engine, inspect

from app.config import BACKEND_DIR

VERSION_TABLE = 'alembic_version'


@dataclass(frozen=True)
class DatabaseStatus:
    state: str
    heads: tuple[str, ...]
    required: str
    differences: tuple[str, ...] = ()
    match: str | None = None

    def describe(self, location):
        current = ', '.join(self.heads) or '未记录'
        lines = [
            f'ClassBridge 数据库检查 [{self.state}]',
            f'数据库：{location}',
            f'当前数据库版本：{current}，程序要求版本：{self.required}',
        ]
        if self.differences:
            lines.extend(self.differences[:12])
        if self.state == 'outdated':
            lines.append('本地 SQLite 请停止 API、Worker 和数据库浏览器，再执行 python -m app.db_admin upgrade --offline。')
            lines.append('生产请先备份，再由管理员执行 python -m alembic upgrade head。')
        elif self.state == 'unversioned' and self.match:
            lines.append(f'结构符合 {self.match}。停止其他进程后，使用 python -m app.db_admin adopt --offline 验证数据、备份并登记版本。')
        elif self.state in ('unversioned', 'inconsistent', 'incomplete'):
            lines.append('请保留原库和备份，在副本上核对迁移日志与表结构后再处理。')
        elif self.state == 'unsupported':
            lines.append('请使用支持此数据库版本的 ClassBridge。')
        return '\n'.join(lines)


class DatabaseStartupError(RuntimeError):
    """A database preflight failure safe to print without connection secrets."""


def migration_config(connection=None):
    config = Config(str(BACKEND_DIR / 'alembic.ini'))
    config.attributes.update(connection=connection, configure_logger=False)
    return config


@lru_cache(maxsize=1)
def migration_revisions():
    script = ScriptDirectory.from_config(migration_config())
    return script.get_current_head(), tuple(item.revision for item in reversed(list(script.walk_revisions())))


def schema_objects(inspector):
    tables = set(inspector.get_table_names()) - {VERSION_TABLE}
    return tables, set(inspector.get_view_names())


def _column_type(column, dialect):
    return column.compile(dialect=dialect).upper()


def _default(column):
    value = column.get('default')
    if value is None:
        return None
    result = str(value).strip()
    if str(column['type']).upper() in ('BOOLEAN', 'INTEGER'):
        return result.strip("'")
    return result


def _sqlite_foreign_keys(connection, table):
    quoted = connection.dialect.identifier_preparer.quote(table)
    rows = connection.exec_driver_sql(f'PRAGMA foreign_key_list({quoted})').all()
    result = set()
    for _, group in groupby(sorted(rows), key=lambda row: row[0]):
        parts = list(group)
        _, _, target, _, _, on_update, on_delete, match = parts[0]
        result.add((tuple(row[3] for row in parts), target, tuple(row[4] for row in parts),
                    on_update, on_delete, match))
    return result


def _sqlite_shape(connection):
    reader = inspect(connection)
    tables, views = schema_objects(reader)
    shapes = {}
    for table in sorted(tables):
        def get(name):
            return getattr(reader, name)(table)
        shapes[table] = {
            'columns': {i['name']: (_column_type(i['type'], connection.dialect), i['nullable'], _default(i),
                                    bool(i.get('computed'))) for i in get('get_columns')},
            'primary': tuple(get('get_pk_constraint')['constrained_columns']),
            'uniques': {tuple(obj['column_names']) for obj in get('get_unique_constraints')},
            'foreign': _sqlite_foreign_keys(connection, table),
            'indexes': {(
                obj['name'], tuple(obj['column_names']), bool(obj['unique']),
                str(obj.get('dialect_options', {}).get('sqlite_where', '')),
            ) for obj in get('get_indexes')},
            'checks': {i['sqltext'] for i in get('get_check_constraints')},
        }
    triggers = set(connection.exec_driver_sql("SELECT name FROM sqlite_schema WHERE type='trigger'").scalars())
    indexes = set(connection.exec_driver_sql("SELECT name FROM sqlite_schema WHERE type='index' AND sql IS NOT NULL").scalars())
    return shapes, views, triggers, indexes


@lru_cache(maxsize=1)
def _sqlite_references():
    _, revisions = migration_revisions()
    script = ScriptDirectory.from_config(migration_config())
    engine = create_engine('sqlite://')
    references = {}
    try:
        with engine.connect() as connection:
            for revision in revisions:
                with connection.begin():
                    connection.exec_driver_sql('BEGIN')
                    with Operations.context(MigrationContext.configure(connection)):
                        script.get_revision(revision).module.upgrade()
                references[revision] = _sqlite_shape(connection)
                connection.rollback()
    finally:
        engine.dispose()
    return references


def _sqlite_differences(actual, expected):
    tables, views, triggers, indexes = actual
    expected_tables, expected_views, expected_triggers, expected_indexes = expected
    differences = [f'缺少表：{name}' for name in sorted(expected_tables.keys() - tables.keys())]
    differences.extend(f'额外表：{name}' for name in sorted(tables.keys() - expected_tables.keys()))
    for name in sorted(tables.keys() & expected_tables.keys()):
        table, wanted = tables[name], expected_tables[name]
        columns, expected_columns = table['columns'], wanted['columns']
        differences.extend(f'缺少字段：{name}.{col}' for col in sorted(expected_columns.keys() - columns.keys()))
        differences.extend(f'额外字段：{name}.{col}' for col in sorted(columns.keys() - expected_columns.keys()))
        differences.extend(f'字段定义不一致：{name}.{col}' for col in sorted(columns.keys() & expected_columns.keys())
                           if columns[col] != expected_columns[col])
        for key, label in (('primary', '主键'), ('uniques', '唯一约束'), ('foreign', '外键'),
                           ('indexes', '索引'), ('checks', '检查约束')):
            if table[key] != wanted[key]:
                differences.append(f'{label}不一致：{name}')
    if views != expected_views or triggers != expected_triggers:
        differences.append('视图或触发器不符合迁移记录')
    if indexes != expected_indexes:
        differences.append('数据库索引清单不符合迁移记录')
    return tuple(differences)


def _sqlite_matches(actual, expected, revision):
    if actual == expected:
        return True
    if revision not in ('0004', '0005', '0006', '0007'):
        return False
    # Frozen variants produced by the historical ORM's create_all(). All
    # other columns, types, defaults, keys and indexes must still match.
    tables, *other = expected
    citations = tables['citations']
    asr = tables['asr_profiles']
    columns = {**citations['columns'], 'position': ('INTEGER', False, None, False)}
    indexes = {(*index[:3], 'is_default IS 1') if index[0] == 'uq_asr_default_owner' else index
               for index in asr['indexes']}
    orm_tables = {**tables, 'citations': {**citations, 'columns': columns},
                  'asr_profiles': {**asr, 'indexes': indexes}}
    return actual == (orm_tables, *other)


def _required_model_differences(reader):
    # The migrated production catalog can contain platform-owned indexes and extensions.
    from app.db import Base
    import app.models  # noqa: F401
    available = set(reader.get_table_names())
    differences = []
    for table in Base.metadata.sorted_tables:
        name = table.name
        if name not in available:
            differences.append(f'缺少表：{name}')
            continue
        columns = {col['name']: col for col in reader.get_columns(name)}
        for column in table.columns:
            actual = columns.get(column.name)
            if actual is None:
                differences.append(f'缺少字段：{name}.{column.name}')
            elif (_column_type(actual['type'], reader.bind.dialect) != _column_type(column.type, reader.bind.dialect)
                  or actual['nullable'] != column.nullable):
                differences.append(f'字段定义不一致：{name}.{column.name}')
        for cls, read in ((PrimaryKeyConstraint, [reader.get_pk_constraint(name)]),
                          (UniqueConstraint, reader.get_unique_constraints(name))):
            existing = {tuple(obj.get('column_names', obj.get('constrained_columns', ()))) for obj in read}
            if any(tuple(item.columns.keys()) not in existing for item in table.constraints if isinstance(item, cls)):
                differences.append(f'主键或唯一约束不一致：{name}')
        if reader.bind.dialect.name == 'sqlite':
            foreign = {(local, remote, cols, None if action == 'NO ACTION' else action)
                       for local, remote, cols, _, action, _ in _sqlite_foreign_keys(reader.bind, name)}
        else:
            foreign = {(tuple(obj['constrained_columns']), obj['referred_table'], tuple(obj['referred_columns']),
                        obj['options'].get('ondelete')) for obj in reader.get_foreign_keys(name)}
        for item in table.foreign_key_constraints:
            required = (tuple(key.parent.name for key in item.elements), item.referred_table.name,
                        tuple(key.column.name for key in item.elements), item.ondelete)
            if required not in foreign:
                differences.append(f'缺少外键：{name}.{", ".join(required[0])}')
        indexes = {(tuple(item['column_names']), bool(item['unique'])) for item in reader.get_indexes(name)}
        if any((tuple(index.columns.keys()), bool(index.unique)) not in indexes for index in table.indexes):
            differences.append(f'缺少索引：{name}')
    return tuple(differences)


def inspect_database(connection, *, identify_legacy=False):
    required, revisions = migration_revisions()
    reader = inspect(connection)
    tables, views = schema_objects(reader)
    if reader.has_table(VERSION_TABLE) and {c['name'] for c in reader.get_columns(VERSION_TABLE)} != {'version_num'}:
        return DatabaseStatus('incomplete', (), required, ('Alembic 版本表结构异常',))
    heads = MigrationContext.configure(connection).get_current_heads()
    if any(revision not in revisions for revision in heads):
        return DatabaseStatus('unsupported', heads, required)
    if any(name.startswith('_alembic_tmp_') for name in tables) or len(heads) > 1:
        return DatabaseStatus('incomplete', heads, required, ('存在迁移残留表或多个不兼容的版本标记',))
    if not (heads or tables or views):
        return DatabaseStatus('fresh', heads, required)
    if connection.dialect.name == 'sqlite':
        actual = _sqlite_shape(connection)
        references = _sqlite_references()
        if not heads:
            matches = [rev for rev, shape in references.items() if _sqlite_matches(actual, shape, rev)] if identify_legacy else []
            return DatabaseStatus('unversioned', heads, required, match=matches[0] if len(matches) == 1 else None)
        recorded = heads[0]
        if not _sqlite_matches(actual, references[recorded], recorded):
            columns = actual[0].get('sessions', {}).get('columns', {})
            partial_0006 = recorded == '0005' and bool({'target_languages', 'target_languages_locked'} & columns.keys())
            state = 'incomplete' if partial_0006 and not _sqlite_matches(actual, references['0006'], '0006') else 'inconsistent'
            return DatabaseStatus(state, heads, required, _sqlite_differences(actual, references[recorded]))
        if recorded != required:
            # The recorded schema has already matched, including supported
            # historical ORM variants. Report only changes between revisions.
            return DatabaseStatus('outdated', heads, required,
                                  _sqlite_differences(references[recorded], references[required]))
        differences = _required_model_differences(reader)
        if differences:
            return DatabaseStatus('inconsistent', heads, required, differences)
    elif not heads:
        return DatabaseStatus('unversioned', heads, required)
    else:
        differences = _required_model_differences(reader)
        if heads != (required,):
            return DatabaseStatus('outdated', heads, required, differences)
        if differences:
            return DatabaseStatus('inconsistent', heads, required, differences)
    return DatabaseStatus('current', heads, required)
