"""Preserve legacy subtitle evidence while adding language-scoped revisions."""
from alembic import op
import sqlalchemy as sa

revision = '0006'
down_revision = '0005'
branch_labels = None
depends_on = None

OLD_COLUMNS = ['segment_id', 'translation_revision']
NEW_COLUMNS = ['segment_id', 'target_language', 'translation_revision']
OLD_NAME = 'uq_translations_segment_revision'
NEW_NAME = 'uq_translations_segment_language_revision'
SQLITE_NAMING = {'uq': 'uq_%(table_name)s_%(column_0_name)s'}


def _change_unique(bind, old_columns, new_columns, new_name):
    old = next(item for item in sa.inspect(bind).get_unique_constraints('translations')
               if item['column_names'] == old_columns)
    if bind.dialect.name == 'sqlite':
        # Translations is a leaf table, so batch recreation cannot cascade to source data.
        with op.batch_alter_table('translations', naming_convention=SQLITE_NAMING) as batch:
            batch.drop_constraint(old['name'] or 'uq_translations_segment_id', type_='unique')
            batch.create_unique_constraint(new_name, new_columns)
    else:
        op.drop_constraint(old['name'], 'translations', type_='unique')
        op.create_unique_constraint(new_name, 'translations', new_columns)


def _tables():
    return sa.table('sessions', sa.column('id', sa.String), sa.column('target_language', sa.String),
                    sa.column('target_languages', sa.JSON), sa.column('duration_ms', sa.Integer),
                    sa.column('target_languages_locked', sa.Boolean))


def upgrade():
    bind = op.get_bind()
    op.add_column('sessions', sa.Column('target_languages', sa.JSON(), nullable=False, server_default='[]'))
    op.add_column('sessions', sa.Column('target_languages_locked', sa.Boolean(), nullable=False,
                                         server_default=sa.false()))
    sessions = _tables()
    streams = sa.table('recognition_streams', sa.column('session_id'), sa.column('status'))
    sources = sa.table('segment_revisions', sa.column('session_id'))
    for row in bind.execute(sa.select(sessions.c.id, sessions.c.target_language)):
        bind.execute(sessions.update().where(sessions.c.id == row.id).values(target_languages=[row.target_language]))
    recorded = sa.exists(sa.select(1).select_from(streams).where(
        streams.c.session_id == sessions.c.id, streams.c.status.not_in(('cancelled', 'preparing'))))
    has_source = sa.exists(sa.select(1).select_from(sources).where(sources.c.session_id == sessions.c.id))
    bind.execute(sessions.update().where(sa.or_(sessions.c.duration_ms > 0, recorded, has_source))
                 .values(target_languages_locked=True))
    _change_unique(bind, OLD_COLUMNS, NEW_COLUMNS, NEW_NAME)


def downgrade():
    bind = op.get_bind()
    sessions = _tables()
    for row in bind.execute(sa.select(sessions.c.target_language, sessions.c.target_languages)):
        if row.target_languages != [row.target_language]:
            raise RuntimeError('会话包含无法由旧版本表示的翻译目标，拒绝丢失语言信息的降级。')
    preferences = sa.table('users', sa.column('settings', sa.JSON))
    for settings in bind.scalars(sa.select(preferences.c.settings)):
        if isinstance(settings, dict) and 'target_languages' in settings and (
            settings['target_languages'] != [settings.get('target_language', 'zh-CN')]
        ):
            raise RuntimeError('用户设置包含无法由旧版本表示的翻译目标，拒绝丢失语言信息的降级。')
    translations = sa.table('translations', sa.column('segment_id'), sa.column('target_language'))
    mixed = sa.select(translations.c.segment_id).group_by(translations.c.segment_id).having(
        sa.func.count(sa.distinct(translations.c.target_language)) > 1)
    if bind.execute(mixed.limit(1)).first():
        raise RuntimeError('译文包含多个独立语言版本，拒绝丢失语言信息的降级。')
    _change_unique(bind, NEW_COLUMNS, OLD_COLUMNS, OLD_NAME)
    op.drop_column('sessions', 'target_languages_locked')
    op.drop_column('sessions', 'target_languages')
