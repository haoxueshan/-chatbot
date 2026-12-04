"""Add independent administrator credentials and account lifecycle records."""
from alembic import op
import sqlalchemy as sa

revision = '0007'
down_revision = '0006'
branch_labels = None
depends_on = None


def identifier(name='id', **kwargs):
    return sa.Column(name, sa.String(36), nullable=False, **kwargs)


def timestamp(name, nullable=False):
    return sa.Column(name, sa.DateTime(timezone=True), nullable=nullable)


def upgrade():
    op.add_column('users', sa.Column('status', sa.String(20), nullable=False, server_default='active'))
    op.add_column('users', sa.Column('must_change_password', sa.Boolean(), nullable=False, server_default=sa.false()))
    op.add_column('users', timestamp('last_login_at', nullable=True))
    op.add_column('users', timestamp('updated_at', nullable=True))
    users = sa.table('users', sa.column('updated_at'), sa.column('created_at'))
    op.execute(users.update().values(updated_at=users.c.created_at))

    op.create_table('administrators', identifier(primary_key=True),
        sa.Column('username', sa.String(100), unique=True, nullable=False),
        sa.Column('password_hash', sa.Text(), nullable=False),
        sa.Column('is_active', sa.Boolean(), nullable=False),
        timestamp('last_login_at', nullable=True), timestamp('created_at'), timestamp('updated_at'))
    op.create_table('admin_login_sessions', identifier(primary_key=True),
        sa.Column('administrator_id', sa.String(36), sa.ForeignKey('administrators.id', ondelete='CASCADE'), nullable=False),
        sa.Column('token_hash', sa.String(64), unique=True, nullable=False),
        timestamp('created_at'), timestamp('expires_at'))
    op.create_index('ix_admin_login_sessions_administrator_id', 'admin_login_sessions', ['administrator_id'])
    op.create_table('admin_audit_logs', identifier(primary_key=True),
        identifier('actor_admin_id'), identifier('target_user_id'),
        sa.Column('action', sa.String(40), nullable=False), sa.Column('result', sa.String(20), nullable=False),
        sa.Column('metadata_json', sa.JSON(), nullable=False), timestamp('created_at'))
    op.create_index('ix_admin_audit_logs_created_at', 'admin_audit_logs', ['created_at'])
    op.create_index('ix_admin_audit_logs_target_user_id', 'admin_audit_logs', ['target_user_id'])
    op.create_table('user_deletion_jobs', identifier(primary_key=True),
        identifier('target_user_id', unique=True), identifier('requested_by_admin_id'),
        sa.Column('status', sa.String(20), nullable=False), sa.Column('phase', sa.String(30), nullable=False),
        sa.Column('cleanup_manifest', sa.JSON(), nullable=False), sa.Column('attempts', sa.Integer(), nullable=False),
        sa.Column('error', sa.String(80)), timestamp('created_at'), timestamp('updated_at'),
        timestamp('completed_at', nullable=True))
    op.create_index('ix_user_deletion_jobs_status', 'user_deletion_jobs', ['status'])


def downgrade():
    bind = op.get_bind()
    users = sa.table('users', sa.column('status'), sa.column('must_change_password'))
    restricted = sa.select(1).select_from(users).where(
        sa.or_(users.c.status != 'active', users.c.must_change_password.is_(True))).limit(1)
    protected = ('user_deletion_jobs', 'admin_audit_logs', 'administrators')
    if bind.scalar(restricted) or any(bind.scalar(sa.select(1).select_from(sa.table(name)).limit(1)) for name in protected):
        raise RuntimeError('存在账户限制或管理记录，拒绝丢失管理状态的降级。')
    for table in ('user_deletion_jobs', 'admin_audit_logs', 'admin_login_sessions', 'administrators'):
        op.drop_table(table)
    for name in ('updated_at', 'last_login_at', 'must_change_password', 'status'):
        op.drop_column('users', name)
