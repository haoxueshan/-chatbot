# HTTP 与 WebSocket 接口

本地在线OpenAPI：<http://127.0.0.1:8000/api/docs>。以 `/api/openapi.json` 自动生成的字段约束为准。API与前端同源；Cookie为HttpOnly、SameSite=Strict，生产Secure。所有写请求需要匹配 `ALLOWED_ORIGINS` 的Origin。不存在公开注册接口。

## HTTP

| 方法 / 路径 | 用途 |
| --- | --- |
| GET `/api/health` | 数据库连接和服务版本，不含密钥 |
| POST `/api/auth/login` | `{username,password}` 登录 |
| GET `/api/auth/me` / POST `/api/auth/logout` | 当前身份 / 撤销登录 |
| GET `/api/sessions?q=` | 私有会话及原文/译文搜索 |
| POST `/api/sessions` | `{title,kind,mode,retain_audio,target_language}`，kind为classroom/meeting/interview，mode为demo/real |
| GET `/api/sessions/{id}` | 最新稳定字幕、阶段、任务、缺口、音频状态、事件序号 |
| DELETE `/api/sessions/{id}/segments` | 清空字幕及其派生内容，保留资料；录音中拒绝 |
| DELETE `/api/sessions/{id}` | 删除会话、关联资料及私有文件、派生内容；录音中拒绝 |
| POST `/api/sessions/{id}/summarize` | 提交阶段提取 |
| POST `/api/sessions/{id}/reprocess` | 对可用保留音频提交会后校正 |
| GET `/api/sessions/{id}/versions/{sentence_id}` | 查具体原文身份的历史版本 |
| PATCH `/api/sessions/{id}/speakers` | `{mapping:{编号:人工名称}}` |
| POST `/api/sessions/{id}/exports` | `{format:"md"或"txt"或"pdf"}`，返回task_id |
| GET `/api/sessions/{id}/exports/{task_id}` | 导出状态和完成后的download_url |
| GET `/api/sessions/{id}/exports/{task_id}/file` | 私有文件下载，验证所属会话 |
| GET `/api/sessions/{id}/export?format=md` | 兼容直接导出，小样本测试使用 |
| GET / PATCH `/api/settings` | 字幕字号、主题、术语、保留策略、只读模型状态 |
| GET `/api/documents?session_id=` | 当前用户资料 |
| POST `/api/documents` | multipart：file、可选session_id、mode；PDF/PPTX/DOCX，40MB |
| GET `/api/documents/{id}` / `/{id}/file` | 提取文本及位置 / 私有原始文件 |
| DELETE `/api/documents/{id}` | 文件、块、向量及关联派生引用删除 |
| POST `/api/chat` | `{question,scope,session_id,document_ids,mode,answer_language?,include_diagnostics?}` |
| GET `/api/chat?session_id=&mode=` | 私有问答历史及已验证引用 |

问答scope为recent（最近10分钟）、session、documents、history。session/recent必须提供会话；documents必须明确选择资料。服务端验证所有权及模式，不能靠传ID越权。真实模式缺失密钥返回明确503，不生成模拟回答。

- `answer_language` 可选 `auto`、`zh-CN`、`ko`、`en`。默认 `auto` 优先采用问题里的明确语言要求，否则按问题文本判断。此设置独立于识别、字幕和界面语言。引用始终保留原句及版本。
- `include_diagnostics=true` 为高级调用附加 `diagnostics`。包含意图、实际范围、回答语言、候选和引用数量、覆盖时间、耗时、模型调用次数、提示词 UTF-8 字节数以及供应商返回的生成 Token。供应商未提供的计数为 `null`。普通请求的响应结构保持原有格式，历史接口无需变更。
- `session` 和 `recent` 范围的概括根据正式原文时间顺序处理。阶段总结仅在引用版本和覆盖范围匹配时复用作草稿线索。区块容量不足时返回 `rag_summary_too_large`，避免将截断结果标成完整总结。
- 追问最多读取同一用户、会话、模式和检索范围内最近四轮，历史字段采用 4,096 UTF-8 字节预算。历史回答仅通过仍然有效的资料版本检查后用于理解指代。重新检索到的原文才可成为引用。

## 本站WebSocket

### 字幕目标语言

`GET/PATCH /api/settings` 的 `target_language` 是新建会话的默认值。允许 `zh-CN, zh-TW, en, ko, ja, fr, de, es, ru, pt, it, th, vi, ar`，未知代码返回 422。`POST /api/sessions` 显式字段优先；省略时读取用户默认值，无历史字段则 zh-CN。创建时锁定并保存到 Session；不存在修改已有会话语言的接口。列表、详情、字幕快照返回 `target_language`，修改偏好不会更改旧会话或排队任务。

Demo 仅支持 zh-CN，其他语言返回 422 / `demo_language_unsupported`，不会切换真实计费模式。术语字典可含 `target_language`，无标签默认 zh-CN：`{"source":"기억","target":"memory","target_language":"en"}`。单独原文热词仍用于 ASR，翻译只使用匹配目标语言的词对。

`session.state` ready、`translation.started`、`translation.final` 和 `segment.updated` 带会话目标语言。缺少语言字段的历史事件只兼容 zh-CN。译文按会话、识别流、句子、原文版本和目标语言匹配。正式翻译 Outbox 关联 `segment_id, source_revision, target_language`。

### 传输与恢复

`/ws/sessions/{session_id}?after_seq=最后已处理的持久化序号`，需要登录Cookie和合法Origin。连接成功只恢复记录，不开启麦克风。

客户端控制消息：

```json
{"type":"start","request_id":"当前页面本次开始请求的唯一编号"}
{"type":"stop"}
{"type":"ping"}
{"type":"capture.gap","reason":"页面切到后台","duration_ms":null}
```

真实模式先进入preparing：申请麦克风并初始化暂停的AudioWorklet，不产生PCM帧。后端收到上游task-started后发送session.state（state=recording、ready=true、request_id、offset_ms、captured_ms）；前端仅接受当前开始请求的就绪事件，随后开启Worklet并计时，再发送二进制PCM16LE、16000Hz、单声道；每帧20ms/640bytes。取消准备立即释放麦克风并取消上游准备，不产生假录音时长。旧版客户端在就绪前发送音频会明确拒绝，更新时需重启后端并刷新前端。

模拟模式不发送音频。音频原始队列最多约2秒；超限明确停止并记录缺口，不无限积压。新的识别任务获得新的stream_id。后端负责将阿里云原生事件转换成本站格式。

Session返回captured_ms（已结束识别流的累计采音时长），与duration_ms（含暂停间隔的证据时间轴终点）分开。105分钟限制使用累计采音时长，字幕、引用和音频仍使用原时间轴offset_ms，不改写历史来源时间。

事件公共字段：`type,event_id,event_seq,session_id,stream_id,mode`；按适用性附 `sentence_id,source_revision,translation_revision,start_ms,end_ms,status,text,translation`。时间单位毫秒，时间范围相对会话，音频连接有独立偏移。事件示意值不代表真实识别结果：

```json
{"type":"transcript.final","event_id":"uuid","event_seq":12,"session_id":"uuid","stream_id":"new-stream-uuid","sentence_id":"stream-uuid:0","source_revision":2,"translation_revision":0,"start_ms":0,"end_ms":3500,"status":"final","mode":"real","text":"source text"}
```

| type | 处理 |
| --- | --- |
| transcript.partial | 当前句临时原文，可替换，不入索引 |
| transcript.final | 稳定原文，新版本持久化；同时事务创建后续任务 |
| transcript.interrupted | 最后收到但未定稿的 ASR 原文，持久恢复事件；不是正式证据，不触发翻译、索引或摘要任务 |
| translation.started | 正式 Worker 已开始执行翻译，事件只含任务与原文身份 |
| translation.final | 绑定原文版本的最终译文 |
| segment.updated | 版本更新或retired墓碑，不能简单字符串追加 |
| processing.failed | 可读错误code/message；带task_kind的后台失败不等同麦克风断线 |
| capture.gap | 已知或未知时长缺口，不能恢复未上传音频 |
| capture.health | 真实采集中每2秒的瞬时诊断，不入数据库、不重放；前端仅接收当前stream_id |
| session.state | 连接/采集/收尾/停止/恢复状态及队列信息 |
| connection.pong | 对ping的瞬时回应，event_seq=0，不改变会话/录音状态、不投递模型任务 |

持久化事件序号严格递增，按after_seq重放。瞬时中间事件 `event_seq=0` 不重放；最终原文和最终译文、收尾状态、缺口可恢复。稳定原文翻译中的持久化partial允许在停止后完成，但低版本结果不能覆盖定稿。清空保留序号单调性并发送cleared标记，防止旧消息复活。关闭页面后恢复必须手动再次开启采音。

浏览器建连超时为10秒，连续失败最多自动重试6次；快速连接后立即断开的循环不会重置次数。连接稳定30秒后重置失败次数。每10秒发送一次ping，等待响应最长45秒（留出后端收尾时间），任意服务端消息都可确认连接仍可用。回到前台或网络恢复时主动检查连接，旧连接回调被丢弃；任何连接恢复均不自动开始采音。断线状态下可随时点击“重新连接”。

音频发送和识别接收任务共同监测，发送失败立即传播，不等待下一条识别消息。单次发送的应用超时由ASR_SEND_TIMEOUT_SECONDS配置，默认5秒；它不是传给阿里云的参数。网络包突发到达时让出事件循环供发送任务消费。退出时先取消并回收发送/接收子任务，再关闭连接，保留首次失败，不让清理错误覆盖原始积压原因。processing.failed可带diagnostics：队列帧数/时长、已发送音频时长、发送耗时、距上次发送/上游事件的时长和上游关闭码；不包含音频、字幕、密钥、原始响应或关闭原因文本。

## 引用与错误

capture.health携带diagnostics：received_audio_ms、sent_audio_ms、queued_audio_ms、last_audio_age_ms（未收到时为null）、last_transcript_age_ms（尚无结果时从采集就绪计时）、transcript_events、input_dbfs（最近一秒收到的PCM电平，不是语音概率）。供应商心跳只更新last_upstream_event_age_ms，不冒充文本结果。已发送表示交给WebSocket发送操作，不表示云端完成识别。当前stream_id不匹配的诊断不会更新页面。

GET/PATCH /api/settings支持asr_language_mode：auto（默认，省略云端language_hints）、ko_en（["ko","en"]）、ko（["ko"]），其他值422。PATCH仅更新显式传入字段，保留术语和人工说话人映射等其他偏好。此选项是输入语种提示，不是翻译目标；target_language仍为zh-CN。每次新建上游任务读取当前用户的设置，在session.state的ready事件中回传asr_language_mode，前端显示实际采用值。中途修改不改变正在进行的上游任务，下次开始录音时生效；旧后端没有报告时显示“服务端未报告”。

新增asr_hotword_weight（2/3/4，默认2）及asr_context（字符串，最多400字符，默认空）。字段超限返回422，不修改已有设置。课程背景仅使用当前用户明确填写的内容，不自动使用可能错误的历史ASR字幕。GET返回只读asr_terms_status={enabled_count,skipped:[{index,reason}]}，index为原术语列表0基索引；无效词条在原列表保留便于编辑/翻译，但不送入识别热词。NFC规范化后按官方长度规则过滤，重复原词合并。session.state ready携带asr_enhancement={hotword_count,weight,context_chars}，只显示本次请求采用的数量，不宣称模型一定遵循或准确率提高。

翻译/向量等HTTP请求复用经过校验的TLS上下文，首次证书加载在线程执行，避免阻塞实时收发；每个HTTP客户端仍按请求关闭。课程术语的原词映射到ASR官方vocabulary，默认权重2、最多200项，语种提示按用户asr_language_mode配置；不符合官方热词长度规则的项不送入ASR。

采音控制事件以request_id和stream_id绑定本次开始，包含开始拒绝、preparing、ready、processing、processing.failed和stopped。前端保留身份直至收尾结束，同时检查请求前event_seq，重放旧停止/失败事件不会影响新采音。后台任务失败仍通过task_kind区分。识别源空结果/重复回调不增长版本，定稿后忽略同句partial；同流同句已见定稿按原文及时间戳去重。真实不同的定稿保留新版本；历史人工采纳版本仍可通过 versions 接口追溯。

引用返回服务端分配的id/label、原句或chunk_id、来源版本、时间范围或页码/位置和quote。服务端只接受候选集内的模型证据编号，并重复验证用户权限、版本、原文；没有可验证引用的模型回答改为证据不足。引用不是可执行指令。

常见错误使用 `detail:{code,message}`（参数验证保留FastAPI标准422）：origin_forbidden、mode_mismatch、missing_api_key、missing_workspace、authentication_failed、model_permission、region_mismatch、model_unavailable、quota_exhausted、rate_limited、timeout、format_error、invalid_citation、source_deleted。未知资源/他人资源返回404，未登录401。日志不记录密钥、整段音频或模型完整输入。

`/api/storage/signed` 是仅供云端读取特定文件的短期签名能力路由，默认不公开目录；验证签名、过期与数据库资源存活状态。反向代理必须关闭此路径的访问日志。它不替代普通用户文件接口的登录鉴权。


## 2026-11-03 原文与翻译通道隔离

`GET /api/sessions/{session_id}` 继续返回正式 `segments`，另返回 `unconfirmed_segments`（无记录为空数组）。后者从该会话的持久 `transcript.interrupted` 事件恢复，按 `stream_id + sentence_id` 去重，排除已有正式/退休版本的身份；沿用归属鉴权。清空会话删除这些事件，清空响应新增 `event_seq`，原 `ok` 字段保留。

原文状态 `source_status` 为 `partial/final/interrupted/retired`；翻译状态 `translation_status` 为 `pending/partial/final/failed`。正式快照保留旧 `status`、版本和文本字段，并补充两个独立状态；失败译文有 `translation_error`。没有中文时原文仍可显示。

`transcript.interrupted` 示例（模式来自真实会话，不作为模拟降级）：

```json
{"type":"transcript.interrupted","event_id":"uuid","event_seq":25,"session_id":"lesson","stream_id":"stream","sentence_id":"stream:1","source_revision":3,"translation_revision":0,"text":"오늘은 인공지능에 대해서","start_ms":12000,"end_ms":15000,"source_status":"interrupted","source_final":false,"status":"interrupted","mode":"real","message":"识别结束前未收到正式定稿；原文待确认，不能作为正式证据"}
```

正常停止先排空 ASR 并等待官方 final，再将剩余 partial 写入恢复事件，最后与 stopped 状态在同一事务提交。意外网络结束也走该结算。未确认记录不写入 `SegmentRevision`、`Translation` 或正式知识索引；默认导出、摘要和 RAG 仍只读取正式来源。数据库故障报告 `source_storage_failed`，不伪造保存成功。硬终止进程可能来不及结算内存中的 partial，不能保证恢复。

翻译任务 `processing.failed` 在来源仍存在时附 `stream_id/sentence_id/source_revision/task_kind=translate`，只更新对应中文状态。无法可靠定位时只显示一般错误。翻译事件的 `text/source_status` 不再有权建立原文或将原文升级为 final。

前端使用独立 `sources/translations`，`orderedSegments()` 是以原文为主的派生视图。无原文的乱序译文最多暂存 200 条，不生成空字幕。正式中文精确匹配来源版本；完整、兼容的前缀预览可跨 partial 修订继续显示，但始终为临时中文。快照携带内部 `snapshot_seq`（响应水位），禁止清空前的快照复活旧字幕。停止、断线后的本地 partial 仅标记待确认，持久恢复以服务端事件和快照为准。

完整实现与回归证据见 [双流水线验收报告](ASR_DUAL_PIPELINE.md)。

## 多语言字幕协议

- `POST /api/sessions?subtitle_protocol=2` 接受 `target_languages`，例如 `["zh-CN","en"]`。缺省继承用户目标列表，空数组关闭翻译，`null` 无效，重复代码按首次出现去重。旧的 `target_language` 仍可发送，两个字段同时发送时必须表示同一个单语言配置。
- `PATCH /api/sessions/{id}/target-languages?subtitle_protocol=2` 可在首次采集前更新目标集合。采集启动后变更目标返回 `409`，并提供 `translation_targets_locked` 或当前采集状态的错误代码。
- `GET /api/settings` 、`PATCH /api/settings` 提供 `target_languages`。修改偏好只影响后续创建且未提供语言字段的会话。读取设置提供 `multilingual_subtitles_enabled` 能力标识。
- `GET /api/sessions/{id}?subtitle_protocol=2` 和 `/ws/sessions/{id}?subtitle_protocol=2&after_seq=N` 支持零目标和多目标会话。会话采用 `target_languages` 与 `target_languages_locked`。旧标量只有配置为单目标时有效。旧客户端打开零目标或多目标会话会收到 `subtitle_protocol_required`。
- 会话快照的每个正式原文包含 `translations` 对象，键为语言代码。条目含 `target_language`、`source_revision`、`translation_revision`、`text`、`status`、`error`、`latency`。状态为 `pending`、`translating`、`final` 或 `failed`。
- `translation.started`、`translation.final` 和翻译类 `processing.failed` 均可通过原文标识、源版本和 `target_language` 投影。开始及失败事件包含 `task_id`。历史事件仅在语言可验证时补齐标签。原文事件和重放游标继续共用现有 WebSocket。
- `POST /api/sessions/{id}/exports` 支持 `include_source`、`include_unconfirmed`、`target_languages` 和 `format`。默认导出正式原文以及全部配置语言中的正式译文。空语言数组可用于仅原文，`include_source=false` 与指定语言列表可导出仅译文。`GET /api/sessions/{id}/export` 可通过重复 `target_languages` 参数选择语言，或用 `include_translations=false` 只导出原文。未完成状态和音频缺口具有独立标记。
