# ClassBridge P9 用户注册与后台管理

## 开发基线与依赖

开发基线为 `63bbde62d68db38472f60d65ce6be8837cade9e3`（修复前端删除漏洞）。工作区起始状态干净，仓库内无适用的 `AGENTS.md`，原 Alembic head 为 `0006`。业务前端继续使用 React、TypeScript 和 Vite，后台由同一个 FastAPI 进程在 `/admin/` 提供 SQLAdmin 页面。

本机验证使用 Python 3.13.5、FastAPI 0.162.0、Starlette 1.10.0、SQLAlchemy 2.0.55、Pydantic 2.14.1、Jinja2 3.1.6、itsdangerous 2.2.0、WTForms 3.2.2 和 SQLAdmin 0.32.0。SQLAdmin 0.32.0 的约束为 Starlette `>=0.50,<2.0`、SQLAlchemy `>=2.0` 及 WTForms `>=3.1,<3.3`。本次沿用 FastAPI、Starlette 和 SQLAlchemy 版本，在依赖列表与锁文件固定 SQLAdmin，锁文件也补齐 Jinja2 和 WTForms。[SQLAdmin 0.32.0 发布记录](https://github.com/smithyhq/sqladmin/releases/tag/0.32.0) · [PyPI](https://pypi.org/project/sqladmin/0.32.0/)

| 已检查公告 | 修复起点 | 本项目防护 |
| --- | --- | --- |
| [GHSA-h6cj-3759-22v4](https://github.com/smithyhq/sqladmin/security/advisories/GHSA-h6cj-3759-22v4) | 0.31.1 | 管理操作校验独立凭证，写入事务重新确认管理员身份 |
| [GHSA-54mc-gghv-4cfj](https://github.com/smithyhq/sqladmin/security/advisories/GHSA-54mc-gghv-4cfj) | 0.25.1 | 后台未开放关联 AJAX 查找 |
| [GHSA-ccg5-9c8w-xh6v](https://github.com/smithyhq/sqladmin/security/advisories/GHSA-ccg5-9c8w-xh6v) | 0.27.1 | 使用显式排序、搜索及筛选白名单 |

## 配置、迁移与 Windows 启动

| 配置 | 默认值 | 用途 |
| --- | --- | --- |
| `REGISTRATION_ENABLED` | `false` | 控制业务端自主注册 |
| `PASSWORD_MIN_LENGTH` | `12` | 普通业务用户新密码的最少字符数 |
| `PASSWORD_MAX_LENGTH` | `200` | 普通业务用户新密码的最多字符数 |
| `ADMIN_ENABLED` | `false` | 控制 SQLAdmin 路由挂载 |
| `ADMIN_ALLOWED_ORIGINS` | `http://127.0.0.1:8000` | 管理表单允许来源，逗号分隔的完整 Origin |
| `ADMIN_SESSION_TTL_HOURS` | `8` | 管理员数据库凭证和管理 Cookie 的有效期 |
| `ADMIN_SESSION_SECRET` | 空 | 至少 32 字符的独立随机签名密钥 |
| `COOKIE_SECURE` | `false`（开发） | 生产 HTTPS 必须开启，同时保护用户与管理 Cookie |

`0007` 接续 `0006`，添加账户状态和独立的管理员、管理员凭证、审计、删除任务表。原账户迁移为 `active`，强制改密标志为 `false`，最近登录留空，`updated_at` 初始化为原注册时间。迁移保留原账户 ID、密码哈希、设置及业务表。数据库启动预检继续校验结构和版本，SQLite 离线升级通过既有工具备份并验证外键。涉及管理记录或受限账户的降级会拒绝执行。

Windows 上先停掉 API、Worker 和数据库浏览器。项目根目录下执行以下命令。生产 PostgreSQL 由运维先备份再执行 `python -m alembic upgrade head`，保留 pgvector 和 Celery 配置。

```powershell
cd classbridge/backend
$py = "..\.venv\Scripts\python.exe"
& $py -m pip install -r requirements.lock.txt
& $py -m pip check
& $py -m alembic current
& $py -m alembic heads
# 仅用于已有 SQLite 库
& $py -m app.db_admin upgrade --offline
# 全新开发库可直接运行 init-db
# & $py -m app.cli init-db
& $py -m app.cli create-system-admin --username system_admin
```

用密码管理器生成独立的管理签名密钥并填入本地 `.env`，按需设置 `ADMIN_ENABLED=true` 和 `REGISTRATION_ENABLED=true`。启用后台时，缺少独立签名密钥或合法管理来源会阻止启动。创建管理员时，CLI 从交互式终端读取并确认密码。显式重置使用 `create-system-admin --username system_admin --reset-password`，会撤销此管理员的旧凭证。旧命令 `create-admin` 继续创建普通业务账户，普通账户名称与管理员名称各自独立。

后端目录运行 `& $py main.py`，管理地址为 `http://127.0.0.1:8000/admin/`。另一个 PowerShell 终端在 `classbridge/frontend` 运行 `npm ci` 和 `npm run dev`，访问 `http://localhost/`。

## 注册、登录与账户维护

- `GET /api/auth/registration-policy` 仅提供开放状态及公开长度规则。`POST /api/auth/register` 拒绝未知字段，注册成功返回公开资料并引导登录。业务账户的用户名先去除首尾空白，拒绝控制字符，接受 3–32 个英文字母、数字、下划线、连字符、汉字或韩文字母。唯一性按原字符串精确比较，区分大小写，采用数据库唯一约束。历史用户名继续按原值登录。
- 普通业务用户的新密码默认为 12–200 个 Unicode 字符。可在 `classbridge/.env` 中设置整数长度，须满足 `8 <= PASSWORD_MIN_LENGTH <= PASSWORD_MAX_LENGTH <= 200`。注册、改密、后台重置和 `create-admin` 共用该范围。已有密码仍可按 1–200 字符验证，独立的 `create-system-admin` 始终要求 12–200 字符。
- 密码保留原始空白、大小写和字符形式。注册按来源每分钟 6 次，每进程最多两个注册请求同时计算 Argon2。凭证表单限制为 8 KiB，验证错误仅返回安全的错误代码和说明。
- 业务 `classbridge_session` 仍为七天、HttpOnly、SameSite=Strict 的随机令牌 Cookie。成功登录更新最近登录时间。业务工作台右上角可查看账户状态与日期、改密码和退出，支持简体中文、英文和韩语。
- `POST /api/auth/change-password` 要求当前密码正确且新密码不同。事务中更新密码、清除强制改密标志并撤销全部旧凭证。管理员重置后，临时密码登录只开放个人资料、改密和退出。业务 HTTP 和 WebSocket 都检查这一限制。
- 管理员使用独立的 `administrators`、`admin_login_sessions` 和 `classbridge_admin_session`。数据库只存令牌哈希，每次管理请求核验启用状态和有效期。`classbridge_admin_state` 只存签名辅助状态和提示信息。两枚管理 Cookie 均使用 `Path=/admin`、HttpOnly、SameSite=Strict，生产开启 Secure，省略 Domain。两个系统可在同一浏览器各自退出。

## SQLAdmin 视图与权限

后台只注册「用户管理」「删除任务」「管理日志」。用户列表用原生搜索、状态筛选、排序和分页，默认每页 40 条，最大 80 条；详情展示账户白名单字段。内置创建、编辑、删除、导入与导出由 ModelView 权限关闭，关联 AJAX 与文件下载或预览端点关闭。密码哈希、令牌哈希、用户完整设置、文件清单以及私人业务正文不展示。

账户操作的 GET 仅显示表单，实际变更由 POST 执行。登录和退出同样校验 CSRF。签名辅助会话的随机值与当前管理凭证绑定，登录成功时轮换，退出时清除。每个管理 POST 校验独立配置的 Origin，拒绝缺少或重复的 Origin。重置、删除和重试还须输入当前管理员密码。管理页保留 `no-store`、`nosniff`、同源 Referrer 策略和拒绝内嵌的响应头。管理员登录和管理写操作分别按来源限流，限流窗口由进程持有，多进程或多实例各自计数。

修改用户名保留原用户 ID。禁用在同一事务中撤销普通登录凭证，启用只能从 `disabled` 返回 `active`，已撤销的凭证不可复用。删除中或删除失败的账户不可启用。改名、禁用、启用、重置、撤销、删除申请、结果和重试写入审计。审计仅保留管理员和目标账户 ID、动作、结果与时间，保留 180 天，由定期维护任务清理。任务列表保留完成记录，完成后清空文件清单。

## 实时连接与删除任务

实时连接每两秒读取一次数据库凭证状态，单次复核等待上限两秒。失效时立即停止接收新音频和发送后续字幕，发出 `authentication.expired`，按现有逻辑排空已接收数据、收尾 ASR、保存可确认的正式原文和归档，再以 `4401` 关闭。连接关闭时间由原有收尾上限决定。后台 Worker 暂停领取禁用和强制改密账户的待处理业务任务，允许已开始的操作按状态收尾。已提交给外部服务的请求仍可能收费。

删除前可预览九项统计。确认表单要求输入目标用户名、确认不可撤销并重新验证管理员密码。受理后撤销登录、取消未开始的业务任务，等待活动录音离开收尾状态。删除 Worker 将录音、上传资料、导出结果和候选键、临时 WAV 及以前未完成的清理任务纳入独立清单，提交清单后再删文件。上传提前提交键，上传、音频归档和导出实际写入与生命周期操作共用数据库写入边界。服务核验目标归属，存储删除后用对象存在性检查验证，再由外键级联删除账户内部数据。其他账户的记录保留。

Local Worker 及 Celery Beat 都能发现持久任务。任务加锁防止并发执行，清理操作可重复。清理失败将账户标记为 `deletion_failed` 并保留清单，管理员可从任务详情重试。处理中断后，新的 Worker 会继续处理待执行和进行中的任务。活动录音等待超过 15 分钟会失败并留待管理员复核。SQLite 执行本地存储清理时持有写事务，宜与 Local Worker 一起用于本地或小规模环境。PostgreSQL 路径使用行锁和同样的数据库状态判断。

对象存储账户需具备删除及检查对象是否存在的权限。清理校验覆盖当前可见对象、已知导出候选和临时文件。历史备份、对象版本、保留策略、未到期的外部签名链接和已计费请求各自受对应系统的策略约束。

## 宝塔与 Nginx

本地访问地址不代表网络隔离。生产部署时，将 API 端口限制在反向代理或私有网络内，业务站点只转发 `/api/`、`/ws/` 和既有健康入口。可在业务服务器块给 `/admin` 和 `/admin/` 显式返回 404。管理站点单独配置有效 HTTPS 证书、VPN 或可信 IP 网段，并将该站点的精确 HTTPS Origin 写入 `ADMIN_ALLOWED_ORIGINS`。宝塔通过管理站点的 Nginx 配置写入对应 `location`，保持 `/admin` 前缀，使用真实反向代理地址配置应用对转发标头的信任。示例片段放在管理站点的 HTTPS `server` 块中。

```nginx
location = /admin { return 308 /admin/; }
location ^~ /admin/ {
    allow 10.0.0.0/24;
    deny all;
    client_max_body_size 8k;
    proxy_pass http://127.0.0.1:8000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Forwarded-For $remote_addr;
}
location / { return 404; }
```

替换示例网段和私有后端地址，并按部署的反代拓扑配置受信代理。应用限流使用可信客户端地址，Nginx 可按部署要求为后台登录和注册补充分布式入口控制。

## 修改文件

| 范围 | 文件 |
| --- | --- |
| 数据与配置 | `.env.example`、`backend/requirements.txt`、`backend/requirements.lock.txt`、`backend/app/config.py`、`db.py`、`db_schema.py`、`models/__init__.py`、`migrations/versions/0007_accounts.py` |
| 注册、后台与账号生命周期 | `backend/app/main.py`、`cli.py`、`api/auth.py`、`admin/`、`services/accounts.py`、`services/user_deletion.py` |
| 业务写入与 Worker | `backend/app/api/knowledge.py`、`services/asr_profiles.py`、`services/session_folders.py`、`services/events.py`、`services/knowledge.py`、`services/storage.py`、`workers/tasks.py`、`ws/live.py` |
| 业务界面 | `frontend/src/App.tsx`、`components/Login.tsx`、`components/AccountSettings.tsx`、`components/Shell.tsx`、`components/SessionView.tsx`、`i18n/accounts.ts`、`i18n/index.ts`、`lib/types.ts`、`lib/useLive.ts`、`styles/layout.css` |
| 测试 | `backend/tests/test_p9_accounts.py`、`test_core.py`、`test_database_startup.py`、`frontend/tests/uiInteraction.test.ts`、`tests/browser/accounts.mjs`、`tests/browser/session-mutations.mjs` |

## 验收记录

| 检查 | 状态 | 范围 |
| --- | --- | --- |
| 安装兼容性、API 与 SQLAdmin 临时库启动 | PASS | `pip check` 无依赖错误，真实浏览器通过 API 启动和后台页面 |
| 后端全量与 SQLite 迁移 | PASS | `python -m pytest -q -rs` 为 620 通过、1 跳过。覆盖临时 SQLite 新建和历史升级、账户隔离、真实 WebSocket 加 Mock ASR 收尾、文件清单、上传和导出竞争、失败重试，以及数据库提交失败后的恢复 |
| 前端测试、类型与构建 | PASS | `npm test` 133 通过，`npm run typecheck`、`npm run build` 通过。Vite 提示主包超过 500 kB |
| 普通用户注册与独立后台 | PASS | Chromium、WebKit 使用真实 FastAPI、临时 SQLite、Local Worker 和 SQLAdmin。覆盖个人账户、主动改密、分页、查找、排序、独立登录、禁用、启用、强制改密、撤销、删除进度及失败重试，验证手机及 iPad 横竖向视口 |
| 会话同步及 Safari 菜单 | PASS | Chromium 会话变更脚本，WebKit 触摸菜单专项及账户隔离场景 |
| 聊天工作台浏览器回归 | PASS | Chromium，业务 API 和 WebSocket 使用模拟数据 |
| 旧工作台、ASR 设置、响应式脚本 | FAIL | 三个 Chromium 脚本分别在「选择前100个会话」「模型语言提示」和 `.translation-text[dir="rtl"]` 的选择器处超时。同样的问题在基线 `63bbde6` 复现 |
| PostgreSQL `0006 → 0007` 离线 SQL 生成 | PASS | 仅验证 Alembic 生成 PostgreSQL DDL，未连接数据库 |
| 生产 PostgreSQL、pgvector、Celery/Redis 集群 | BLOCKED | 本机无隔离生产依赖服务，后端全量测试中相关 PostgreSQL 测试跳过 |
| OSS/S3 真正对象及版本清理 | SKIPPED | 产品代码使用对应存储实现；本次运行只验证本地存储及注入失败 |
| 第三方付费模型与实体 iPad | SKIPPED | ASR、翻译、总结和 RAG 回归使用演示或 Mock，移动端使用浏览器触摸与视口模拟 |
| 工作区空白检查 | PASS | `git diff --check` |
| RBAC、组织、额度、计费、邮件和短信、OAuth、找回密码 | NOT_IMPLEMENTED | 本阶段范围外 |

验收使用临时库和测试账户。真实 `.env` 和数据库未修改，工作区更改未部署或推送。
