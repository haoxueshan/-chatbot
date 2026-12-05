from pathlib import Path
from urllib.parse import urlsplit

from sqladmin import Admin, Flash
from sqladmin.authentication import login_required
from starlette.concurrency import run_in_threadpool
from starlette.exceptions import HTTPException
from starlette.responses import RedirectResponse

from app.admin.authentication import ClassBridgeAdminAuth, COOKIE_NAME, checked_form, csrf_token, get_admin
from app.admin.views import AuditAdmin, DeletionAdmin, UserAdmin
from app.config import PASSWORD_VERIFICATION_MAX_LENGTH, settings
from app.db import SessionLocal, engine
from app.models import User, UserDeletionJob
from app.services.accounts import AccountError, UserManagementService, verify_password
from app.services.user_deletion import UserDeletionService, preview

OPERATIONS = {
    'rename': ('修改用户名', ('username',)),
    'disable': ('禁用账户', ()),
    'enable': ('启用账户', ()),
    'reset': ('重置密码', ('password', 'confirm_password', 'admin_password')),
    'revoke': ('撤销全部登录', ()),
    'delete': ('永久删除账户', ('confirm_username', 'irreversible', 'admin_password')),
    'retry': ('重试文件及账户清理', ('admin_password',)),
}


def _operation_context(action, target):
    with SessionLocal() as db:
        if action == 'retry':
            job = db.get(UserDeletionJob, target)
            if not job or job.status != 'failed':
                raise HTTPException(404, '找不到可重试的删除任务')
            return {'username': job.target_user_id}
        user = db.get(User, target)
        if not user:
            raise HTTPException(404, '账户不存在')
        return {'username': user.username, 'impact': preview(db, target) if action == 'delete' else None}


def _apply(cookie, action, target, form):
    with SessionLocal() as db:
        # Reauthenticate inside the mutation transaction so CLI password
        # resets and account actions are ordered against the same credentials.
        administrator = get_admin(db, cookie, lock=True)
        if not administrator:
            raise HTTPException(403, '管理员凭证已失效')
        if 'admin_password' in form:
            password = form['admin_password']
            if not 1 <= len(password) <= PASSWORD_VERIFICATION_MAX_LENGTH or not verify_password(administrator.password_hash, password):
                raise AccountError('reauthentication_failed', '管理员密码有误', 403)
        deletion = UserDeletionService()
        if action == 'delete':
            if form['irreversible'] != 'yes' or not 1 <= len(form['confirm_username']) <= 100:
                raise AccountError('confirmation_required', '请确认目标用户名及不可撤销的删除')
            return deletion.request(db, administrator.id, target, form['confirm_username']).id
        if action == 'retry':
            deletion.retry(db, administrator.id, target)
            return target
        if action == 'reset' and form['password'] != form['confirm_password']:
            raise AccountError('password_mismatch', '两次输入的临时密码不同')
        UserManagementService().apply(db, administrator.id, target, action,
                                      username=form.get('username'), password=form.get('password'))
        return target


class ClassBridgeAdmin(Admin):
    @login_required
    async def logout(self, request):
        if request.method == 'POST':
            return await self.authentication_backend.logout(request)
        return await self.templates.TemplateResponse(request, 'classbridge/logout.html')

    @login_required
    async def unused_resource(self, request):
        raise HTTPException(404, '资源不存在')

    ajax_lookup = file_download = file_preview = unused_resource

    @login_required
    async def account_operation(self, request):
        action, target = request.path_params['action'], request.path_params['target']
        if action not in OPERATIONS or len(target) != 36 or not UserAdmin().is_accessible(request):
            raise HTTPException(404, '操作不存在')
        label, fields = OPERATIONS[action]
        if request.method == 'POST':
            form = await checked_form(request, (*fields, 'target'))
            if form['target'] != target:
                raise HTTPException(400, '确认账户不匹配')
            try:
                result = await run_in_threadpool(_apply, request.cookies.get(COOKIE_NAME), action, target, form)
            except AccountError as exc:
                raise HTTPException(exc.status, str(exc)) from None
            if action in ('delete', 'retry'):
                Flash.info(request, '请求已受理，请查看删除任务进度。')
            else:
                Flash.success(request, f'{label}成功。')
            identity = DeletionAdmin.identity if action in ('delete', 'retry') else UserAdmin.identity
            return RedirectResponse(request.url_for('admin:details', identity=identity, pk=result).path, status_code=303)
        context = await run_in_threadpool(_operation_context, action, target)
        return await self.templates.TemplateResponse(request, 'classbridge/operation.html', {
            **context, 'action': action, 'label': label, 'target': target,
            'back_identity': DeletionAdmin.identity if action == 'retry' else UserAdmin.identity,
            'password_min_length': settings.password_min_length,
            'password_max_length': settings.password_max_length,
            'admin_password_max_length': PASSWORD_VERIFICATION_MAX_LENGTH,
        })


def _valid_origin(value):
    try:
        url = urlsplit(value)
        allowed_schemes = ('https',) if settings.environment == 'production' or settings.cookie_secure else ('http', 'https')
        return (url.scheme in allowed_schemes and bool(url.hostname) and '*' not in url.netloc
                and not url.username and not url.password and value == f'{url.scheme}://{url.netloc}'
                and (url.port is None or url.port > 0))
    except ValueError:
        return False


def mount_admin(app):
    secret = settings.admin_session_secret
    if len(secret) < 32 or secret == settings.secret_key or secret.startswith(('development', 'replace-')):
        raise RuntimeError('ADMIN_ENABLED requires a separate random ADMIN_SESSION_SECRET of at least 32 characters')
    if not settings.admin_origins or not all(map(_valid_origin, settings.admin_origins)):
        raise RuntimeError('ADMIN_ENABLED requires explicit ADMIN_ALLOWED_ORIGINS')
    admin = ClassBridgeAdmin(app, engine, title='ClassBridge Admin',
                             templates_dir=str(Path(__file__).with_name('templates')),
                             authentication_backend=ClassBridgeAdminAuth())
    admin.templates.env.globals['csrf_token'] = csrf_token
    admin.admin.add_route('/logout', admin.logout, methods=['POST'], name='logout_submit')
    admin.admin.add_route('/accounts/{target}/manage/{action}', admin.account_operation,
                          methods=['GET', 'POST'], name='account_operation')
    for view in (UserAdmin, DeletionAdmin, AuditAdmin):
        admin.add_view(view)
    return admin
