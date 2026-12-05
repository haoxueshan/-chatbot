# 部署、迁移与备份

生产架构为 Nginx/静态 React → FastAPI（单进程 WebSocket）→ PostgreSQL + pgvector，Redis/Celery worker/beat 负责可靠后台处理。开发环境的 SQLite/进程内 outbox 执行器只是无需 Docker 的本地入口，不等于生产容器验证。

## Linux 服务器 / 宝塔 / 1Panel

1. 将 `classbridge/` 放在独立目录，安装 Docker Engine 和 Compose v2。复制 `.env.example` 为 `.env`，生成独立的 `SECRET_KEY`（至少32字符）和 URL 安全的 `POSTGRES_PASSWORD`。设置 `COOKIE_SECURE=true`、`ALLOWED_ORIGINS=https://你的域名`、`PUBLIC_BASE_URL=https://你的域名`。不要把 `.env` 放在静态站点根目录；权限 `chmod 600 .env`。模型密钥只在该文件或服务器密钥配置中提供。Compose 显式选择 PostgreSQL 和 Celery。
2. 在项目根目录运行 `docker compose --env-file .env -f deploy/compose.yaml up -d --build`。`migrate` 服务会先执行 `alembic upgrade head`；其成功后 API/worker 启动。运行 `docker compose --env-file .env -f deploy/compose.yaml exec api python -m app.cli create-admin --username admin` 并在终端交互设置密码。没有公开注册接口。
3. 在面板创建站点、配置证书和 HTTPS，将域名反向代理到 `http://127.0.0.1:8080`，开启 WebSocket，保留 `Origin`，传递 `Host`、`Upgrade`、`Connection`。上传上限至少40 MB，超时至少6600秒。只开放 443（80用于证书/跳转）；PostgreSQL/Redis/API不发布主机端口。访问 `/api/health`，登录后先进行模拟验收，再进行短样本真实测试。

容器端口默认只绑定回环。手机/iPad使用服务器的 HTTPS 域名，个人电脑可关机。手机访问 `localhost` 指手机本身，不能使用开发电脑的回环地址。HTTP 局域网地址通常不能获取麦克风；不要关闭浏览器安全限制。锁屏和后台录音不受保证，回到前台后检查缺口记录。

面板外层 Nginx 示例（TLS证书由面板管理）：

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 6600s;
    proxy_buffering off;
    client_max_body_size 50m;
}
```

Nginx的WebSocket头和超时依据[官方代理文档](https://nginx.org/en/docs/http/websocket.html)。Compose的依赖使用健康状态与迁移完成状态，依据[官方启动顺序文档](https://docs.docker.com/compose/how-tos/startup-order/)。

外层面板Nginx也应对 `/api/storage/signed` 单独配置 `access_log off` 并保留相同代理目标，避免短期文件访问令牌被写入访问日志。仓库内层Nginx已禁用该路径日志。不要把完整带签名的URL复制到公开日志或聊天。

### 调整普通用户密码长度

首次发布此功能时更新 API 和前端。宝塔直接管理进程时，重新构建并发布 `frontend/dist`，再重启 API。使用仓库 Compose 的现有安装可从 `classbridge/` 执行 `docker compose --env-file .env -f deploy/compose.yaml up -d --no-deps --build api frontend`。此功能无需数据库迁移。

日后在 `classbridge/.env` 中编辑以下两项，保留其他设置。未设置时默认 12–200，取值须满足 `8 <= PASSWORD_MIN_LENGTH <= PASSWORD_MAX_LENGTH <= 200`。

```dotenv
PASSWORD_MIN_LENGTH=8
PASSWORD_MAX_LENGTH=200
```

- 宝塔直接管理 API 进程时，在面板重启该服务。进程环境中同名变量的优先级高于 `.env`。
- 使用仓库 Compose 时，执行下列命令让 API 容器读取更新后的 `env_file`。Docker Compose 的 `restart` 会保留容器原有环境变量。若容器地址改变后内层 Nginx 仍指向旧地址，可执行 `docker compose --env-file .env -f deploy/compose.yaml exec frontend nginx -s reload`。 [Docker Compose restart](https://docs.docker.com/reference/cli/docker/compose/restart/) · [Compose 容器网络](https://docs.docker.com/compose/how-tos/networking/)

```sh
docker compose --env-file .env -f deploy/compose.yaml up -d --no-deps --no-build --force-recreate api
```

访问 `/api/health` 和 `/api/auth/registration-policy` 验证服务状态及实际长度。重新打开注册、改密和 SQLAdmin 重置页面即可看到新规则。日常调整无需重新构建前端。

要恢复默认策略，删除这两个变量或设为 `12` 和 `200`，再按相同方式重启。若要回退代码，恢复上一版 API 与前端构建产物。两种回退方式均可继续使用当前数据库及已有凭据。

## 升级与数据库

先备份，再更新源码并运行上述 `up -d --build`。手动迁移：

```sh
docker compose --env-file .env -f deploy/compose.yaml run --rm api alembic upgrade head
docker compose --env-file .env -f deploy/compose.yaml exec api alembic current
```

首次迁移创建业务表；数据库初始化脚本启用 `vector` 扩展。向量固定1024维，改变维度需新建索引/重建向量及数据库迁移，不能只更改环境变量。当前单用户规模采用精确向量召回；扩大规模前测量查询计划再建立HNSW索引。单API进程避免内存中的实时连接状态分裂，Celery worker可单独扩展。不要增加 Uvicorn workers 而不先引入跨进程实时连接协调。

### 文件夹迁移与翻译配置（2026-11-25）

- 文件夹迁移版本为 `0005`（上游 `0004`）。SQLite 使用原生 `ALTER TABLE` 添加可空外键列，不重建会话父表；已有会话保持未分类。升级前仍须停止写入并备份。
- 文件夹非空时迁移拒绝降级，避免丢失分类。不要绕过检查；需要回滚时优先在隔离环境验证升级前备份恢复方案。临时 SQLite 回归不能代替生产 PostgreSQL 迁移及恢复演练。
- P6.1 仅翻译已提交的正式原文。现有 Compose 通过 `.env` 向服务传递配置。`TRANSLATION_MODEL`、`MODEL_TIMEOUT_SECONDS` 继续生效，`TRANSLATION_POLL_SECONDS` 默认 0.1 秒，`TRANSLATION_MAX_CHARS` 默认 65536 字符。
- 旧的 `INCREMENTAL_TRANSLATION_ENABLED`、`PREVIEW_*` 和 `TRANSLATION_EMIT_SECONDS` 会被忽略。已有 `.env` 可直接沿用。登录后的 `GET /api/settings` 可检查 API 的 `translation_runtime`，独立 Worker 使用它自身进程的环境。
- 发布时先结束活动录音，再同步更新 API、Worker、Celery Beat 和前端。P6.1 无数据库迁移。已有译文保留，旧翻译任务按原有身份校验和不确定交付保护处理。

## 备份和恢复

Linux运行 `bash deploy/backup.sh`；短暂停止写入服务，备份 PostgreSQL（包括向量、事件、任务、引用）与本地文件卷，再恢复服务。备份文件包含私人记录，应加密并复制到受控备份介质；`.env` 另存安全位置。S3/OSS后端应启用存储桶版本与独立备份，本地文件卷备份不能替代云对象备份。

先在隔离服务器演练恢复。启动空的同版本PostgreSQL/Redis服务后执行：

```sh
bash deploy/restore.sh backups/时间目录 --replace-database
```

该命令替换目标数据库内容。使用新的文件卷，避免历史孤立文件残留。恢复后检查管理员登录、文本搜索、文件下载、引用跳转和模型配置。Redis不是业务真相源，允许清空后从数据库 outbox 恢复任务；运行中的付费模型任务需检查任务状态，不能无上限自动重放。

本地SQLite备份需停止API后复制 `backend/data/`（默认）及设置的文件存储目录。生产禁止依赖浏览器localStorage备份。

## 本次环境限制

本机未安装可用 Docker Engine/CLI，WSL报告缺少Linux内核；没有可用服务器、域名和TLS证书。本仓库会执行本地启动、构建和自动测试，容器运行及公网部署的验证状态以 `TEST_RESULTS.md` 为准，不将静态配置检查写成容器启动成功。
