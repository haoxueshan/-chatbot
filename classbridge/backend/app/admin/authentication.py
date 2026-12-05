import hmac
import secrets
from datetime import timedelta

from sqlalchemy import delete, select, update
from sqladmin.authentication import AuthenticationBackend
from starlette.concurrency import run_in_threadpool
from starlette.exceptions import HTTPException
from starlette.responses import RedirectResponse

from app.config import PASSWORD_VERIFICATION_MAX_LENGTH, settings
from app.db import SessionLocal
from app.models import Administrator, AdminLoginSession, now
from app.services.accounts import DUMMY_HASH, token_hash, verify_password

COOKIE_NAME = 'classbridge_admin_session'
FRAMEWORK_COOKIE = 'classbridge_admin_state'


def get_admin(db, token, *, lock=False):
    if not token:
        return None
    login = select(AdminLoginSession.administrator_id).where(
        AdminLoginSession.token_hash == token_hash(token), AdminLoginSession.expires_at > now())
    criteria = (Administrator.id == login.scalar_subquery(), Administrator.is_active.is_(True))
    if lock:
        db.execute(update(Administrator).where(*criteria).values(
            updated_at=Administrator.updated_at).execution_options(synchronize_session=False))
    return db.scalar(select(Administrator).where(*criteria))


def csrf_token(request):
    nonce = request.session.get('csrf_nonce')
    if not nonce:
        nonce = request.session['csrf_nonce'] = secrets.token_urlsafe(32)
    return hmac.digest(nonce.encode(), request.cookies.get(COOKIE_NAME, '').encode(), 'sha256').hex()


async def checked_form(request, fields):
    if request.headers.get('content-type', '').partition(';')[0] != 'application/x-www-form-urlencoded':
        raise HTTPException(415, '仅接受管理表单')
    form = await request.form()
    entries = list(form.multi_items())
    expected = {*fields, 'csrf'}
    if len(entries) != len(expected) or set(form) != expected:
        raise HTTPException(400, '管理表单字段无效')
    submitted = form['csrf']
    if (not request.session.get('csrf_nonce') or not isinstance(submitted, str)
        or not submitted.isascii() or not hmac.compare_digest(submitted, csrf_token(request))):
        raise HTTPException(403, '表单已过期，请刷新后重试')
    return form


def _login(username, password, old_cookie):
    with SessionLocal() as db:
        admin = db.scalar(select(Administrator).where(Administrator.username == username))
        encoded = admin.password_hash if admin else DUMMY_HASH
        if not verify_password(encoded, password) or not admin or not admin.is_active:
            return None
        locked = db.execute(update(Administrator).where(
            Administrator.id == admin.id, Administrator.password_hash == encoded,
            Administrator.is_active.is_(True)).values(last_login_at=now()))
        if not locked.rowcount:
            return None
        token = secrets.token_urlsafe(48)
        if old_cookie:
            db.execute(delete(AdminLoginSession).where(AdminLoginSession.token_hash == token_hash(old_cookie)))
        db.execute(delete(AdminLoginSession).where(AdminLoginSession.administrator_id == admin.id,
                                                  AdminLoginSession.expires_at <= now()))
        db.add(AdminLoginSession(administrator_id=admin.id, token_hash=token_hash(token),
                                expires_at=now() + timedelta(hours=settings.admin_session_ttl_hours)))
        db.commit()
        return token


def _authenticate(token):
    with SessionLocal() as db:
        admin = get_admin(db, token)
        return admin.id if admin else None


def _logout(token):
    with SessionLocal() as db:
        db.execute(delete(AdminLoginSession).where(AdminLoginSession.token_hash == token_hash(token)))
        db.commit()


class ClassBridgeAdminAuth(AuthenticationBackend):
    def __init__(self):
        super().__init__(settings.admin_session_secret, session_cookie=FRAMEWORK_COOKIE,
                         max_age=settings.admin_session_ttl_hours * 3600, path='/admin',
                         same_site='strict', https_only=settings.cookie_secure)

    async def login(self, request):
        form = await checked_form(request, ('username', 'password'))
        username, password = form['username'], form['password']
        if not (1 <= len(username) <= 100 and 1 <= len(password) <= PASSWORD_VERIFICATION_MAX_LENGTH):
            return False
        token = await run_in_threadpool(_login, username, password, request.cookies.get(COOKIE_NAME))
        if not token:
            return False
        request.session.clear()
        request.session['csrf_nonce'] = secrets.token_urlsafe(32)
        response = RedirectResponse(request.url_for('admin:index').path, status_code=303)
        response.set_cookie(COOKIE_NAME, token, max_age=settings.admin_session_ttl_hours * 3600,
                            path='/admin', secure=settings.cookie_secure, httponly=True, samesite='strict')
        return response

    async def authenticate(self, request):
        request.state.administrator_id = await run_in_threadpool(_authenticate, request.cookies.get(COOKIE_NAME))
        return bool(request.state.administrator_id)

    async def get_user_id(self, request):
        return request.state.administrator_id

    async def logout(self, request):
        await checked_form(request, ())
        token = request.cookies.get(COOKIE_NAME)
        if token:
            await run_in_threadpool(_logout, token)
        request.session.clear()
        response = RedirectResponse(request.url_for('admin:login').path, status_code=303)
        response.delete_cookie(COOKIE_NAME, path='/admin', secure=settings.cookie_secure,
                               httponly=True, samesite='strict')
        return response
