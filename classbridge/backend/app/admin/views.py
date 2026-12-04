from sqladmin import ModelView
from sqladmin.filters import StaticValuesFilter

from app.models import AdminAuditLog, User, UserDeletionJob

USER_STATES = {'active': '正常', 'disabled': '已禁用', 'deleting': '正在删除', 'deletion_failed': '删除未完成'}
JOB_STATES = {'pending': '等待执行', 'running': '正在清理', 'failed': '清理失败', 'completed': '已完成'}
AUDIT_ACTIONS = {'rename': '修改用户名', 'disable': '禁用账户', 'enable': '启用账户', 'reset': '重置密码',
                 'revoke': '撤销登录', 'delete_requested': '申请删除', 'delete_retry': '重试清理',
                 'delete_completed': '完成删除', 'delete_failed': '删除失败'}


def translated(field, values):
    return lambda row, _: values.get(getattr(row, field), '未知')


class ReadOnlyView(ModelView):
    can_create = can_edit = can_delete = can_export = can_import = False
    can_view_details = True
    page_size = 40
    page_size_options = [20, 40, 80]

    def is_accessible(self, request):
        return bool(getattr(request.state, 'administrator_id', None))


class UserAdmin(ReadOnlyView, model=User):
    name = '账户'
    name_plural = '用户管理'
    icon = 'fa-solid fa-users'
    details_template = 'classbridge/user_details.html'
    column_list = [User.username, User.status, User.created_at, User.last_login_at]
    column_sortable_list = column_list
    column_searchable_list = [User.username]
    column_details_list = [User.id, User.username, User.status, User.created_at, User.updated_at,
                           User.last_login_at, User.must_change_password]
    column_default_sort = [(User.created_at, True), (User.id, False)]
    column_filters = [StaticValuesFilter(User.status, list(USER_STATES.items()), title='账户状态')]
    column_labels = {User.id: '用户 ID', User.username: '用户名', User.status: '账户状态',
                     User.created_at: '注册时间', User.updated_at: '更新时间', User.last_login_at: '最近登录',
                     User.must_change_password: '须修改密码'}
    column_formatters = {User.status: translated('status', USER_STATES)}
    column_formatters_detail = {**column_formatters, User.must_change_password: lambda row, _: '是' if row.must_change_password else '否'}


class DeletionAdmin(ReadOnlyView, model=UserDeletionJob):
    name = '删除任务'
    name_plural = '删除任务'
    icon = 'fa-solid fa-list-check'
    details_template = 'classbridge/deletion_details.html'
    column_list = [UserDeletionJob.target_user_id, UserDeletionJob.status, UserDeletionJob.phase,
                   UserDeletionJob.attempts, UserDeletionJob.updated_at]
    column_details_list = [UserDeletionJob.id, *column_list, UserDeletionJob.error,
                           UserDeletionJob.created_at, UserDeletionJob.completed_at]
    column_sortable_list = [UserDeletionJob.status, UserDeletionJob.updated_at]
    column_default_sort = (UserDeletionJob.updated_at, True)
    column_labels = {UserDeletionJob.id: '任务 ID', UserDeletionJob.target_user_id: '目标账户 ID',
                     UserDeletionJob.status: '任务状态', UserDeletionJob.phase: '阶段', UserDeletionJob.attempts: '清理次数',
                     UserDeletionJob.error: '错误类别', UserDeletionJob.updated_at: '更新时间',
                     UserDeletionJob.created_at: '创建时间', UserDeletionJob.completed_at: '完成时间'}
    column_formatters = {UserDeletionJob.status: translated('status', JOB_STATES),
                         UserDeletionJob.phase: translated('phase', {'waiting_activity': '等待录音收尾',
                             'cleaning_storage': '清理文件和账户数据', 'completed': '已完成'})}
    column_formatters_detail = {**column_formatters, UserDeletionJob.error: lambda row, _: {
        'activity_timeout': '等待录音收尾超时', 'cleanup_failed': '文件或数据库清理失败'}.get(row.error, '')}


class AuditAdmin(ReadOnlyView, model=AdminAuditLog):
    name = '管理日志'
    name_plural = '管理日志'
    icon = 'fa-solid fa-clipboard-list'
    column_list = [AdminAuditLog.created_at, AdminAuditLog.actor_admin_id, AdminAuditLog.target_user_id,
                   AdminAuditLog.action, AdminAuditLog.result]
    column_details_list = [AdminAuditLog.id, *column_list]
    column_sortable_list = [AdminAuditLog.created_at, AdminAuditLog.action]
    column_default_sort = (AdminAuditLog.created_at, True)
    column_labels = {AdminAuditLog.id: '日志 ID', AdminAuditLog.created_at: '记录时间',
                     AdminAuditLog.actor_admin_id: '管理员 ID', AdminAuditLog.target_user_id: '目标账户 ID',
                     AdminAuditLog.action: '操作', AdminAuditLog.result: '结果'}
    column_formatters = {AdminAuditLog.action: translated('action', AUDIT_ACTIONS),
                         AdminAuditLog.result: translated('result', {'success': '成功', 'failed': '失败'})}
    column_formatters_detail = column_formatters
