"""Credentials and transactional account lifecycle operations."""
import hashlib
import unicodedata
from datetime import timezone
from threading import BoundedSemaphore

from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerificationError
from fastapi import HTTPException
from sqlalchemy import delete, select, update
from sqlalchemy.exc import IntegrityError

from app.config import PASSWORD_VERIFICATION_MAX_LENGTH, settings
from app.models import AdminAuditLog, LoginSession, User

hasher = PasswordHasher()
# A dummy hash ensures unknown usernames take the normal verification path.
DUMMY_HASH = '$argon2id$v=19$m=65536,t=3,p=4$JRL/sI9wt/8eWkJM8yRHrQ$GfABgbNOuAMbCvwJKfzYgpQg63xfnwVYXsN/3Ho+5xs'
USERNAME_MIN, USERNAME_MAX = 3, 32
SYSTEM_ADMIN_PASSWORD_MIN_LENGTH = 12
FINALIZING = ('active', 'disabled', 'deleting', 'deletion_failed')
ACCEPT_RESULTS = ('active', 'disabled')
registration_hash_slots = BoundedSemaphore(2)


class AccountError(Exception):
    def __init__(self, code, message, status=400):
        super().__init__(message)
        self.code, self.status = code, status


def token_hash(token):
    return hashlib.sha256(token.encode()).hexdigest()


def utc(value):
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value


def verify_password(encoded, password):
    try:
        return hasher.verify(encoded, password)
    except (VerificationError, InvalidHashError, UnicodeError):
        return False


def username_for_new_account(value):
    if any(unicodedata.category(char).startswith('C') for char in value):
        raise AccountError('invalid_username', '用户名不能包含控制字符')
    value = value.strip()
    if USERNAME_MIN <= len(value) <= USERNAME_MAX and all(
        (c.isascii() and (c.isalnum() or c in '_-')) or
        unicodedata.name(c, '').startswith(('CJK UNIFIED IDEOGRAPH-', 'CJK COMPATIBILITY IDEOGRAPH-', 'HANGUL '))
        and unicodedata.category(c).startswith('L')
        for c in value
    ):
        return value
    raise AccountError('invalid_username', '用户名须为 3–32 个英文字母、数字、下划线、连字符、中文或韩文字符')


def validate_password(password):
    _validate_password(password, settings.password_min_length, settings.password_max_length)


def validate_system_admin_password(password):
    _validate_password(password, SYSTEM_ADMIN_PASSWORD_MIN_LENGTH, PASSWORD_VERIFICATION_MAX_LENGTH)


def _validate_password(password, minimum, maximum):
    if not minimum <= len(password) <= maximum:
        raise AccountError('invalid_password', f'密码须为 {minimum}–{maximum} 个字符')
    try:
        password.encode('utf-8')
    except UnicodeError:
        raise AccountError('invalid_password', '密码包含无效字符') from None


def revoke_sessions(db, user_id):
    db.execute(delete(LoginSession).where(LoginSession.user_id == user_id))


def lock_account(db, user_id, *, statuses=('active',), hash_matches=None, business=False):
    # PostgreSQL takes a row lock. SQLite serializes this write against account
    # mutations and file writers, even when SELECT FOR UPDATE has no effect.
    criteria = [User.id == user_id, User.status.in_(statuses)]
    if hash_matches is not None:
        criteria.append(User.password_hash == hash_matches)
    if business:
        criteria.append(User.must_change_password.is_(False))
    return db.execute(update(User).where(*criteria).values(
        status=User.status, updated_at=User.updated_at).execution_options(synchronize_session=False)).rowcount == 1


def audit(db, actor, target, action, result='success'):
    db.add(AdminAuditLog(actor_admin_id=actor, target_user_id=target, action=action, result=result))


def require_business_lock(db, user_id):
    if not lock_account(db, user_id, business=True):
        raise HTTPException(403, detail={'code': 'account_unavailable', 'message': '账户当前不可用'})


def business_access(db, user_id):
    return db.scalar(select(User.id).where(
        User.id == user_id, User.status == 'active', User.must_change_password.is_(False))) is not None


def commit_unique_username(db):
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        diagnostic = getattr(exc.orig, 'diag', None)
        if getattr(diagnostic, 'constraint_name', None) == 'users_username_key' or 'UNIQUE constraint failed: users.username' in str(exc.orig):
            raise AccountError('username_taken', '用户名已被使用', 409) from None
        raise


class RegistrationService:
    def register(self, db, username, password):
        username = username_for_new_account(username)
        validate_password(password)
        if db.scalar(select(User.id).where(User.username == username)):
            raise AccountError('username_taken', '用户名已被使用', 409)
        if not registration_hash_slots.acquire(blocking=False):
            raise AccountError('rate_limited', '注册繁忙，请稍后重试', 429)
        try:
            encoded = hasher.hash(password)
        finally:
            registration_hash_slots.release()
        user = User(username=username, password_hash=encoded, settings={})
        db.add(user)
        commit_unique_username(db)
        return user


class UserManagementService:
    def apply(self, db, actor, user_id, action, *, username=None, password=None):
        statuses = {'disable': ('active',), 'enable': ('disabled',), 'rename': ('active', 'disabled'),
                    'reset': ('active', 'disabled'), 'revoke': ('active', 'disabled')}
        if action == 'rename':
            username = username_for_new_account(username)
        if action == 'reset':
            validate_password(password)
            encoded = hasher.hash(password)
        if not lock_account(db, user_id, statuses=statuses[action]):
            raise AccountError('invalid_account_state', '账户不存在或状态已变更', 409)
        user = db.get(User, user_id, populate_existing=True)
        if action == 'rename':
            user.username = username
        elif action == 'disable':
            user.status = 'disabled'
        elif action == 'enable':
            user.status = 'active'
        elif action == 'reset':
            user.password_hash = encoded
            user.must_change_password = True
        if action != 'rename':
            revoke_sessions(db, user_id)
        audit(db, actor, user_id, action)
        commit_unique_username(db)
