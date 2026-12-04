"""Durable account deletion, with file references preserved before cascading rows."""
from datetime import timedelta
from pathlib import PurePosixPath

from sqlalchemy import delete, func, select, update

from app.models import (
    AdminAuditLog, AudioAsset, Chat, Document, ProcessingTask, RecognitionStream,
    SegmentRevision, Session, Stage, Translation, User, UserDeletionJob, now,
)
from app.services.accounts import AccountError, audit, lock_account, revoke_sessions, utc
from app.services.storage import cleanup_session_files, validate_key

LIVE_STATES = ('preparing', 'recording', 'processing')
TASK_STATES = ('pending', 'retry', 'running')
AUDIT_RETENTION_DAYS = 180


def preview(db, user_id):
    sessions = select(Session.id).where(Session.user_id == user_id)
    sources = select(SegmentRevision.id).where(SegmentRevision.session_id.in_(sessions))
    counts = {
        '历史会话': select(Session.id).where(Session.user_id == user_id),
        '录音文件': select(AudioAsset.id).where(AudioAsset.session_id.in_(sessions)),
        '上传资料': select(Document.id).where(Document.user_id == user_id),
        '正式原文': sources.where(SegmentRevision.status == 'final'),
        '正式译文': select(Translation.id).where(Translation.segment_id.in_(sources), Translation.status == 'final'),
        '阶段总结': select(Stage.id).where(Stage.user_id == user_id),
        'RAG 问答': select(Chat.id).where(Chat.user_id == user_id),
        '活动录音': sessions.where(Session.status.in_(LIVE_STATES)),
        '活动后台任务': select(ProcessingTask.id).where(ProcessingTask.user_id == user_id,
                                                        ProcessingTask.status.in_(TASK_STATES)),
    }
    return {label: db.scalar(select(func.count()).select_from(query.subquery())) for label, query in counts.items()}


def _collect_manifest(db, user_id):
    sessions = select(Session.id).where(Session.user_id == user_id)
    keys = set(db.scalars(select(Document.storage_key).where(Document.user_id == user_id)))
    keys.update(db.scalars(select(AudioAsset.storage_key).where(AudioAsset.session_id.in_(sessions))))
    streams = set(db.scalars(select(RecognitionStream.id).where(RecognitionStream.session_id.in_(sessions))))
    for task in db.scalars(select(ProcessingTask).where(ProcessingTask.user_id == user_id)):
        if task.kind == 'export':
            key = (task.result or {}).get('storage_key')
            if key:
                keys.add(key)
            if task.session_id:
                keys.add(f"exports/{task.session_id}/{task.id}.{task.payload.get('format', 'pdf')}")
        elif task.kind == 'cleanup_session_files' and task.status != 'completed':
            keys.update(task.payload['keys'])
            streams.update(task.payload['streams'])
    session_ids = set()
    for key in keys:
        validate_key(key)
        parts = PurePosixPath(key).parts
        if len(parts) < 3 or '/'.join(parts) != key or parts[0] not in ('documents', 'audio', 'exports'):
            raise ValueError('Unknown account storage namespace')
        namespace, owner = parts[:2]
        if namespace == 'documents' and owner != user_id:
            raise ValueError('Document namespace belongs to a different account')
        if namespace != 'documents':
            session_ids.add(owner)
    sql_checks = [(session_ids, Session.id, select(Session.id)),
                  (streams, RecognitionStream.id, select(RecognitionStream.id).join(Session))]
    for identifiers, column, query in sql_checks:
        ids = sorted(identifiers)
        for start in range(0, len(ids), 400):
            if db.scalar(query.where(Session.user_id != user_id, column.in_(ids[start:start + 400])).limit(1)):
                raise ValueError('Recording or export belongs to a different account')
    return {'keys': sorted(keys), 'streams': sorted(streams)}


def pending_deletions(db):
    return list(db.scalars(select(UserDeletionJob.id).where(
        UserDeletionJob.status.in_(('pending', 'running'))).order_by(UserDeletionJob.updated_at).limit(20)))


def purge_audit(db):
    db.execute(delete(AdminAuditLog).where(AdminAuditLog.created_at < now() - timedelta(days=AUDIT_RETENTION_DAYS)))
    db.commit()


class UserDeletionService:
    def request(self, db, actor, user_id, confirmed_username):
        if not lock_account(db, user_id, statuses=('active', 'disabled', 'deleting')):
            raise AccountError('invalid_account_state', '账户不存在或状态已变更', 409)
        user = db.get(User, user_id, populate_existing=True)
        if user.username != confirmed_username:
            raise AccountError('target_mismatch', '确认用户名不匹配')
        existing = db.scalar(select(UserDeletionJob).where(UserDeletionJob.target_user_id == user_id))
        if existing:
            db.commit()
            return existing
        user.status = 'deleting'
        revoke_sessions(db, user_id)
        db.execute(update(ProcessingTask).where(ProcessingTask.user_id == user_id,
            ProcessingTask.status.in_(('pending', 'retry')), ProcessingTask.kind != 'cleanup_session_files'
        ).values(status='cancelled', error='账户正在删除', updated_at=now()))
        job = UserDeletionJob(target_user_id=user_id, requested_by_admin_id=actor)
        db.add(job)
        audit(db, actor, user_id, 'delete_requested')
        db.commit()
        return job

    def retry(self, db, actor, job_id):
        job = db.get(UserDeletionJob, job_id)
        if not job or not lock_account(db, job.target_user_id, statuses=('deletion_failed',)):
            raise AccountError('invalid_job_state', '删除任务不可重试', 409)
        db.refresh(job)
        if job.status != 'failed':
            raise AccountError('invalid_job_state', '删除任务不可重试', 409)
        db.get(User, job.target_user_id).status = 'deleting'
        job.status = 'pending'
        if job.phase == 'cleaning_storage':
            job.attempts += 1
        job.error = None
        audit(db, actor, job.target_user_id, 'delete_retry')
        db.commit()

    def execute(self, db, job_id):
        # The no-op update claims this job across processes, and SQLite's
        # writer transaction substitutes for PostgreSQL's row lock.
        try:
            job = self._claim(db, job_id)
            if not job:
                return
            if job.phase == 'waiting_activity':
                if not lock_account(db, job.target_user_id, statuses=('deleting',)):
                    raise RuntimeError('Missing deleting account')
                busy = db.scalar(select(Session.id).where(Session.user_id == job.target_user_id,
                                                           Session.status.in_(LIVE_STATES)).limit(1))
                if busy:
                    if now() - utc(job.updated_at) >= timedelta(minutes=15):
                        raise TimeoutError('Recording did not finish')
                    db.rollback()
                    return
                job.cleanup_manifest = _collect_manifest(db, job.target_user_id)
                job.status = 'running'
                job.phase = 'cleaning_storage'
                job.attempts += 1
                db.commit()
                job = self._claim(db, job_id)
                if not job:
                    return
            # Keep the job locked until both storage and database work finish.
            # All storage deletions are idempotent on restart after a crash.
            if not lock_account(db, job.target_user_id, statuses=('deleting',)):
                raise RuntimeError('Missing deleting account')
            cleanup_session_files(job.cleanup_manifest, verify=True)
            db.execute(delete(User).where(User.id == job.target_user_id, User.status == 'deleting'))
            job.status = job.phase = 'completed'
            job.cleanup_manifest = {}
            job.completed_at = now()
            audit(db, job.requested_by_admin_id, job.target_user_id, 'delete_completed')
            db.commit()
        except Exception as exc:
            db.rollback()
            job = self._claim(db, job_id)
            if not job:
                return
            if lock_account(db, job.target_user_id, statuses=('deleting',)):
                db.get(User, job.target_user_id).status = 'deletion_failed'
            job.status = 'failed'
            job.error = 'activity_timeout' if isinstance(exc, TimeoutError) else 'cleanup_failed'
            audit(db, job.requested_by_admin_id, job.target_user_id, 'delete_failed', 'failed')
            db.commit()

    @staticmethod
    def _claim(db, job_id):
        found = db.execute(update(UserDeletionJob).where(
            UserDeletionJob.id == job_id, UserDeletionJob.status.in_(('pending', 'running'))).values(
            updated_at=UserDeletionJob.updated_at).execution_options(synchronize_session=False))
        return db.get(UserDeletionJob, job_id, populate_existing=True) if found.rowcount else None
