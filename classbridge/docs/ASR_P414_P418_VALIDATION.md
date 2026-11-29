# ClassBridge P4.14–P4.18 实施与验证

后续实施与最新结果见 [P5.2/P5.4续作报告](ASR_P52_P54_CONTINUATION.md)。本文件保留上轮结果。

日期：2026-11-29。参考提交：`04e11a87359035dc2a469514479f55c0943fdf7b`。
本轮优先实施前三阶段的核心修复。以下区分实际代码、Mock 证据和仍待验收能力；不作为真实 105 分钟课堂验收。

## 1. 实际完成

- 复用 AudioByteLedger、AudioRateMonitor 和现有 64 项 ASRResultQueue；补齐诊断白名单、接纳速率、运行时容量、首次故障、归档结果及收尾阶段。
- 新增独立积压策略，升级立即生效，降级恢复使用单调时钟、3 秒稳定观察并逐级恢复；保留旧 buffer_state。
- 在协调器限制新的翻译预览和当前会话可选摘要/索引调度。保留 PCM、原文消费、正式持久化、正式翻译及已开始请求。
- 修复稳定前缀预览跨 revision 的接纳、显示和回退；保留一个有界 fallback 和当前可见请求标记。
- 提取运行状态/高级诊断组件，支持中英韩、容量进度条、过期提示、脱敏复制及剪贴板失败后的手动复制。
- 停止后保留模型和故障；REST 恢复最近诊断并提供有界历史查看。提取录音生命周期纯投影，保留 useLive 公开兼容属性。
- 持续报告翻译交接、归档提交等真实收尾状态；未把尚未提交的 WAV 计作已保存。

## 2. 明确修复的缺陷

1. fail() 的统一去重吞掉首次故障后的独立音频保存失败。现在保留首次根因，同时持久化独立保存失败事件。
2. 后续 session.state 缺少首次容量触发细节。现在保留脱敏、有界的 first_failure_details，并随最终事件保存。
3. 队列已有 partial consumed / enqueue blocked / snapshot residence 指标没有进入 LiveCapture.diagnostics()。现在直接透传，未重复计算。
4. ready 数据库提交可能先被 publisher 观察，而 ready 尚未在事件循环安装。发布当前流 ready 前等待本地 transition；立即首帧回归验证接纳成功。
5. _prepare_start 在线程中修改运行状态。现在工作线程只提交准备结果，运行状态由事件循环安装；取消准备仍执行补偿。
6. 收尾开始即取消 health / delivery，导致归档慢时状态不再更新。现在保持有界快照直到真实收尾结束，health 在可替换队列中优先投递。
7. 持续讲话导致 revision 变化后，新译文退回旧 fallback。现在验证完整输入或稳定跨度中的安全前缀，并保持已可见请求；真实修订使该请求永久失效，旧请求不得因 ASR 回改而复活。
8. 字符前缀可能把 We can → We cannot、数字或韩语词尾扩展误当作兼容增长。后端请求连续性与前端投影均增加词边界保护；正式翻译仍要求正式版本精确匹配。
9. stopped 清空有效模型、stopping 不接纳 health。现在保留最后配置并按 request / stream 身份更新收尾诊断。
10. 降级信号可能超过采集任务寿命。现在使用弱引用和任务寿命检查，清理结束任务的协调信号，避免后续可选任务被错误延后。

## 3. 尚未解决 / 受限事项

- 持续发送速率低于采集速率仍会耗尽有限缓冲，并安全停止；没有扩大 8 秒容量。
- 可选 Worker 延后信号仅在同一 Python 进程及其现有 Worker 线程可见。独立 Celery 进程继续使用原有持久化 backlog 策略，没有新增跨进程压力广播。
- 生命周期是纯投影与现有 Hook 的兼容层，尚未替换全部控制变量为独立事件状态机。
- 未提前结束 translation handoff，也未证明旧 capture 对象关闭后能够安全继续其未完成付费请求。
- 结果消费基准的后台 Worker 是 SQL 写入负载，不是真实摘要/Embedding Worker 的吞吐证明。
- 长字幕未虚拟化；React commit、主线程 long task、持续滚动/音量/翻译共同负载尚未完成专项测量。
- P5 独立归档、自动恢复、后台采集、浏览器离线 spool、真实韩英 CER/WER 仍属后续受控阶段。

## 4. 实际修改文件

- `classbridge/backend/app/api/sessions.py`
- `classbridge/backend/app/providers/aliyun.py`
- `classbridge/backend/app/providers/asr/soniox.py`
- `classbridge/backend/app/providers/transport.py`
- `classbridge/backend/app/services/audio_diagnostics.py`
- `classbridge/backend/app/services/audio_pressure.py`
- `classbridge/backend/app/services/incremental_translation.py`
- `classbridge/backend/app/services/stable_prefix.py`
- `classbridge/backend/app/workers/tasks.py`
- `classbridge/backend/app/ws/live.py`
- `classbridge/backend/tests/benchmark_p414.py`
- `classbridge/backend/tests/benchmark_preview_variants.py`
- `classbridge/backend/tests/test_audio_pressure.py`
- `classbridge/backend/tests/test_core.py`
- `classbridge/frontend/src/components/CaptureDiagnostics.tsx`
- `classbridge/frontend/src/components/CaptureStatus.tsx`
- `classbridge/frontend/src/components/SessionView.tsx`
- `classbridge/frontend/src/i18n/diagnostics.ts`
- `classbridge/frontend/src/i18n/diagnosticsRuntime.ts`
- `classbridge/frontend/src/lib/captureHealth.ts`
- `classbridge/frontend/src/lib/captureLifecycle.ts`
- `classbridge/frontend/src/lib/events.ts`
- `classbridge/frontend/src/lib/types.ts`
- `classbridge/frontend/src/lib/useLive.ts`
- `classbridge/frontend/src/styles/pages/session.css`
- `classbridge/frontend/tests/benchmark_preview_visibility.ts`
- `classbridge/frontend/tests/browser/responsive.mjs`
- `classbridge/frontend/tests/captureRuntime.test.ts`
- `classbridge/frontend/tests/uiInteraction.test.ts`

新增验证资料：本文件、`docs/p414-benchmark.json`、`docs/p414-preview-variants.json`、`docs/p414-preview-variants.trace.json`、`docs/p414-preview-visibility.json`，以及 `docs/screenshots/p414/`、`docs/screenshots/p414-baseline/` 中的 Mock Chromium 证据。
原有未跟踪日志保留；未覆盖用户已有修改。未创建 Git 提交、推送或部署。

## 5. 模块依赖与职责

```mermaid
flowchart LR
  Live[LiveCapture / 协调器] --> Ledger[AudioByteLedger 字节账本]
  Live --> Rates[AudioRateMonitor 速率观察]
  Live --> Pressure[AudioPressurePolicy 纯策略]
  Live --> Preview[现有 IncrementalTranslator 调度参数]
  Worker[现有 Worker] --> Gate[audio_pressure 进程内有界协调信号]
  Live --> Gate
  Provider[Qwen / Soniox Adapter] --> Transport[现有 transport 指标 / 输入排空通知]
  Transport -.事件循环回调.-> Live
  Live --> Processor[现有 TranscriptProcessor / DB 正式版本]
  Hook[useLive] --> Reducer[现有事件 Reducer / 兼容预览验证]
  Hook --> Lifecycle[captureLifecycle 纯投影]
  Status[CaptureStatus / CaptureDiagnostics] --> Health[captureHealth 白名单 / 状态投影]
```

Pressure 策略不持有 PCM，不调用 Provider 或数据库。Provider 未引入业务数据库依赖。翻译服务接收协调器发出的调度间隔，不读取 PCM 队列。未增加循环 import、第二套音频队列或翻译系统。

## 6. 音频积压复现实验

入口：`backend/tests/benchmark_p414.py`。100ms / 3200B 合成 PCM，虚拟单调时钟；使用现有接纳和账本，Mock 服务完成发送。逐帧摘要校验所有已接纳数据的发送顺序和 SHA256。一秒暂停指一次服务停顿；暂停后发送有 20ms/100ms 的恢复余量。持续慢速为 150ms/100ms。

| 场景 | 接纳 PCM B | 积压峰值 ms | 积压 P95 ms | 拒绝帧 | 可选降级采样数 |
|---|---|---|---|---|---|
| 5min | 9600000 | 100.0 | 100.0 | 0 | 0 |
| 30min | 57600000 | 100.0 | 100.0 | 0 | 0 |
| 60min | 115200000 | 100.0 | 100.0 | 0 | 0 |
| 105min | 201600000 | 100.0 | 100.0 | 0 | 0 |
| pause_1s | 1920000 | 1100.0 | 100.0 | 0 | 0 |
| pause_3s | 1920000 | 3100.0 | 700.0 | 0 | 0 |
| pause_5s | 1920000 | 5100.0 | 2700.0 | 0 | 0 |
| sustained_slow | 761600 | 8000.0 | 7700.0 | 1 | 0 |
| local_contention_guarded_False | 761600 | 8000.0 | 7700.0 | 1 | 0 |
| local_contention_guarded_True | 1920000 | 2200.0 | 1800.0 | 0 | 303 |

持续慢速在虚拟 23.8s 拒绝下一帧，limit_reason=audio_duration_limit；拒绝先关闭接纳再等待通知。所有已接纳 PCM 校验一致，拒绝帧明确记录，没有宣称被拒绝帧已保存。
暂停 1/3/5s 的积压峰值分别为 1.1/3.1/5.1s，最终恢复 NORMAL。真实网络、真实时间回放和供应商确认不在此证据范围内。

长回放仅为加速等效 5 / 30 / 60 / 105 分钟，分别校验 9,600,000 / 57,600,000 / 115,200,000 / 201,600,000B。正常积压峰值和 P95 均为 100ms。105 分钟样本测得脚本工作集峰值约 83.0 MiB；该进程还持有统计样本，不能据此判定生产内存泄漏或完整 ASR 会话内存。
此回放没有执行完整供应商任务、前端、正式原文和归档发布；这些数量在 JSON 中使用 null，没有以 0 冒充已测量。

## 7. 首次故障诊断完整性

first_failure_details 保存 code、limit_reason、最多 8 项 limit_reasons、outstanding_audio_ms、server_queue_max_ms、frame_bytes、接收/发送 5s 速率、增长速度、结果队列规模、loop P95、归档队列、provider、model_id 和 UTC occurred_at。
数值只接受有限数字，标识最多 120 字符；不复制认证头、密钥、供应商原始响应、音频或字幕正文。第一次故障不可被后续普通诊断替换。新流准备完成后在事件循环重置当前故障，历史 Event 保留。

自动化覆盖单项/组合容量原因、慢诊断期间关闭接纳、首次根因后归档失败、真正 run() 的最终 session.state、REST 刷新恢复和新流隔离。storage_failure_details 有界保存额外保存结果，独立保存失败继续写原有 Event，未建新事件总线。历史界面最多展示最近扫描 30 个状态/故障事件中、按识别流去重的最多 10 份诊断；终态提交前也可从已有 processing.failed 事件恢复首次证据。

## 8. 主动降级实际效果

本地争用注入将未开始的可选负载映射为额外服务成本：未降级时每 100ms 音频耗时 150ms；降级允许基础成本回到 80ms。保护关闭时 23.8s 溢出；启用后峰值 2.2s、无拒绝帧，并经稳定观察恢复 NORMAL。
这是可恢复的本地调度争用模型，**不是**暂停真实 RAG/摘要能够提升网络带宽的测量。150ms 持续慢网对照仍溢出。已开始请求不取消；Mock 回归验证 CRITICAL 只暂停新预览，一个正在运行的请求正常完成。

NORMAL / BUFFERING / DEGRADED / CRITICAL / OVERFLOW 使用运行时容量。CRITICAL 为最大时长的 80% 或由 RateMonitor 提供的充分采样 ETA ≤ 5s；OVERFLOW 仅由实际接纳拒绝触发。buffer_state 仍兼容原语义。
恢复每级至少 3s，正向增长期间不恢复。预览新请求附加间隔 NORMAL=0、BUFFERING=1s、DEGRADED=2s、CRITICAL/OVERFLOW=暂停；可选摘要/索引延后至 NORMAL。正式任务和其他会话不删除、不取消。

## 9. ASR 结果消费与数据库性能

每会话 120 partial + 12 final，使用真实临时 SQLite / 原有 lookup 和正式版本保存，隔离全部模型调用。慢 DB 对 SELECT 注入 20ms；写竞争持有 40ms SQLite 写事务。双会话同时运行。后台负载仅模拟独立 SQL Worker。

| 场景 | SELECT 次数 | 结果队列峰值 | 消费 partial | 合并 partial | 正式原文 | 消费 P95 ms | 结果创建→消费完成 P95 ms |
|---|---|---|---|---|---|---|---|
| normal | 206 | 8 | 120 | 0 | 12 | 7.371 | 14.325 |
| slow_database | 183 | 64 | 97 | 23 | 12 | 152.922 | 2340.397 |
| sqlite_write_contention | 206 | 38 | 120 | 0 | 12 | 49.566 | 198.194 |
| dual_sessions | 410 | 60 | 240 | 0 | 24 | 14.957 | 194.228 |
| background_worker | 206 | 18 | 120 | 0 | 12 | 19.345 | 52.554 |

各场景 final 全部保存；没有扩大 partial 合并范围。慢 DB 的累计生产者阻塞约 287.26ms，当前快照驻留 P95 约 2319.2ms，音频积压峰值 140ms。
正常 SQL statement P95=0.095ms；连接 checkout P95=0.107ms、executor dispatch P95=0.197ms、实际 commit P95=2.354ms。全场景原始数据见 JSON。

队列驻留测量当前快照入队/尾部替换到出队；blocked 是生产者累计入队等待；consumed 是出队计数；consumer processing 是实际消费函数耗时；source lookup 包括线程调度、连接和查询。它们都不是供应商推理时间。
正常库中未观察到足以取消校验的依据，故保留用户归属、active_stream_id、正式证据查询。未引入 TTL 权限缓存或更宽合并。

## 10. 中文译文跟随与参数对照

后端 `benchmark_preview_variants.py` 用同一 60s 合成韩英轨迹、虚拟 450ms 模型首 token，回放至 76s。前端 `benchmark_preview_visibility.ts` 用同一轨迹对照 04e11a8 和当前 Reducer。可见表示投影中出现文本，**不包含浏览器绘制或真实模型**。

A：0.25 / 0.5 / 2.4s，1 并发，40次/分钟。
B：0.25 / 0.4 / 1.5s，1 并发，40次/分钟。
C：0.2 / 0.4 / 1.2s，2 并发，60次/分钟。

| 变体 | 会话数 | 每会话请求 | 估算输入字符 | 候选→首事件 P50 ms | 候选→首事件 P95 ms | 候选→Reducer可见 P50 ms | 增长时退回旧请求次数 |
|---|---|---|---|---|---|---|---|
| A | 1 | 45 | 2485 | 700.0 | 15860.0 | 850 | 0 |
| B | 1 | 45 | 2485 | 700.0 | 15860.0 | 850 | 0 |
| C | 1 | 63 | 3348 | 690.0 | 1100.0 | 840 | 0 |
| A | 2 | 26 / 24 | 3045 | 790.0 | 22590.0 | 940 | 0 |
| B | 2 | 26 / 24 | 3118 | 780.0 | 22590.0 | 940 | 0 |
| C | 2 | 35 / 35 | 3994 | 700.0 | 21250.0 | 800 | 0 |

生产默认未改。所有变体重复请求为 0，清理前取消为 0；模型首 token 固定 450ms。A/B 的预算饱和尾延迟没有改善，C 增加请求和字符；双会话仍有明显预算/排队尾延迟，不能据此选择新生产默认。
候选形成起点是原有 candidate() 第一次产生该输入，排队终点是 Mock translate_stream 启动；预算等待单独记录为预算准入尝试等待。首事件终点为 publish 回调，首可见终点为前端投影。候选形成相对合成句子开始的 P50/P95 均为 1200ms。
C 的旧请求回退单会话 5→0、双会话 8→0；A/B 本轨迹没有该回退。未将减少回退报告为模型加速。长期持续跟随的声学端到端延迟仍未知。

可读性采用轻量字符门槛和词边界，中文/韩语与拉丁字符分别测试；不调用 LLM 判断可读性，不新增渲染计时器。保留单字首次流式输出的旧行为，对已有 fallback 的替换使用可读门槛；没有启用额外 100–300ms 延迟。

## 11. 录音停止与保存状态

实际阶段：AUDIO_DRAIN → PROVIDER_FINISH（Provider 确实排空聚合后通知）→ 现有翻译交接 / 归档 / 清理 → DONE。SOURCE_COMMIT 作为可能与 Provider 收尾并行的活动项显示，不伪装严格串行进度，没有完成百分比。

stop() 区分音频排空等待和 Provider 收尾等待，进入真正持久化收尾阶段后仍保留旧保护：用户等待超时不撤销保存任务的资源所有权。blocking_call 的重复取消保护保留。健康状态继续以原 2s 周期或阶段变化立即通知，队列内有界替换；连接失败不无限重试。前端超过 6s 没有新 health 提示过期。

现有 preview handoff 依赖 capture 持有的请求任务与有期限的持久化 lease。进程失去 owner 后，过期结果被保守标为 unknown/failed，而不是自动重付费。因此本轮保留 drain_final_translations() 和停止等待，没有宣称停止耗时已缩短。
音频只有 storage 发布及 AudioAsset 提交成功才显示 SAVED；存储失败不把 WAV 临时写入量当成可下载音频。新录音仍受 processing / 旧任务收尾边界限制。

## 12. 独立归档

未实现跨 RecognitionStream 的独立 CaptureSession / AudioArchive。未启用 ARCHIVE_ONLY。ASR 故障仍可能终止整体采集。
现有 AudioAsset 属于单一 stream 的 WAV；本轮没有证明跨流采样边界、归档不重复和未识别区间持久化关系，故不强行扩展。retain_audio=false 仍不持久化完整录音。完整 reprocess 不能冒充局部缺口补识别。

## 13. 自动恢复

未实现 RecoveryCoordinator 或真实重连。ASR_RECOVERY_ENABLED 生产默认 false，未删除原安全门禁；自动重放 uncertain PCM 仍关闭。没有新恢复缓冲，也没有在 8s 外添加 30s 隐藏队列。界面只展示现有可用的继续/重连操作，没有假恢复按钮。

## 14. 前端性能与浏览器验收

环境：Windows、i7-8750H 6核12线程、Node v24.16.0、Python 3.13.5；Chromium 生产构建，全部业务 HTTP/WebSocket 使用 Mock。
同一脚本、同一 fixture，baseline 从本地 04e11a8 导出并单独构建，未改基线源码。每档 20 项，P50=中位数，P95=nearest-rank 第19项。

| 字幕数 | baseline P50 / P95 ms | 当前 P50 / P95 ms | 当前 DOM 元素 | 当前 JS heap B |
|---|---|---|---|---|
| 500 | 33.5 / 34.1 | 33.1 / 34.0 | 6012 | 18200000 |
| 1000 | 33.0 / 35.1 | 33.1 / 34.3 | 12012 | 18200000 |
| 3000 | 33.4 / 34.8 | 33.2 / 37.2 | 36012 | 18200000 |
| 5000 | 48.1 / 52.0 | 50.4 / 66.6 | 60012 | 18200000 |

最终 5000 行 P95=66.6ms，高于60ms目标；本轮没有通过这一性能目标。基线与当前在同一设备顺序执行，最后一轮浏览器测量期间没有同时运行后端全量回归。

DOM 仍为每行约 12 个元素，没有删除历史数据或实现虚拟列表。此前并发回归期间还测到 5000 行 P95=89.2ms，说明单次低于 60ms 不能证明所有长期使用场景达标。此测试仅 partial 事件注入→DOM文本出现后的下一 RAF；不是 React commit，也不是麦克风→字幕。尚缺持续译文/音量/滚动联合负载及 long-task 专项。

响应式检查覆盖中英韩、明暗主题、桌面/手机/平板尺寸、同一录音连接跨旋转/主题/页面工具操作、错误提示、诊断容量及完整历史列表。最终 JSON / 截图见 screenshots；实体设备结论见第18项。

## 15. 自动化测试

| 检查 | 最终结果 |
|---|---|
| backend / incremental=true | 605 passed, 1 skipped；145.39s |
| backend / incremental=false | 605 passed, 1 skipped；145.08s |
| 诊断、容量、启动和核心 Worker 组合回归 | 75 passed |
| frontend npm test | 157 passed，0 failed |
| frontend npm run typecheck | 通过 |
| frontend npm run build | 通过（生产构建） |
| Chromium 响应式 / i18n / 生命周期 / 诊断检查 | 320 项检查记录通过；脚本退出码0 |
| 基线 04e11a8 生产构建与 Chromium 对照 | 通过；长列表原始20项样本已保存 |
| git diff --check | 通过 |

后端相对历史基线新增20项通过测试，前端相对142项基线新增15项。所有数据是本地结果。测试与基准原始日志归档于 `.local/p414-runlogs/`（忽略目录）；本轮启动的两个生产预览进程均已停止。


Windows 使用 PYTHONUTF8=1，从 backend 执行虚拟环境解释器 `python -m pytest -q`；分别设置 INCREMENTAL_TRANSLATION_ENABLED=true/false。前端执行 npm test、npm run typecheck、npm run build。系统 python 是 Windows Store alias，实际使用仓库 `.venv/Scripts/python.exe`。
旧测试对新增结构化诊断逐字段明确断言，没有放宽容量、正式版本或字节完整性断言。原 1 个 skipped 保留。
新增边界包括：阈值/运行时容量/趋势/滞回、首次根因与独立归档失败、ready 事务发布竞态、正在运行的翻译不取消、Worker 会话隔离、词尾/否定/数字修订、旧请求回改不复活、收尾 health、剪贴板失败、旧流 health 隔离。

## 16. 数据库迁移与数据安全

无数据库迁移；未修改 0005 或现有表结构。新诊断保存在原 Event JSON 与现有 Session REST 响应中。测试数据使用临时 SQLite，基准隔离 DB / Provider，无真实模型调用。未修改真实数据库、API Key 或 .env。

## 17. 配置与未知值语义

没有新增部署环境配置或依赖。默认 ASR 仍为 qwen-audio-3.1-asr-flash-streaming，Soniox 保留；VAD / 热词 / context 仍归 Adapter 与 Resolver。
容量默认保持：warning=1500ms、high=3000ms、max=8000ms、单会话字节限制=4194304、进程限制=16777216。
恢复观察 3s、持续增长观察 1s、预览降级间隔是应用策略常量，不是 Provider 参数。

| 字段组 | 单位 / 来源 | 未知语义 |
|---|---|---|
| receive / accept / send *_5s | PCM payload B/s，现有100ms桶完整窗口 | 满5s前为 null |
| outstanding / queue / archive / capacity | ms；32B/ms，账本/队列owner/运行时配置 | owner未测量时 null；queued 不是总积压 |
| backlog_growth | ms/s，accept5-send5 换算 | 无完整窗口为 null |
| estimated_time_to_overflow | ms；五个连续1s均增长才给估计 | 证据不足/非正增长为 null，不显示精确倒计时 |
| send wait / queue wait / consume / lookup | ms，分别测发送、当前快照驻留、消费函数、查询路径 | 无样本为 null；不冒充模型延迟 |
| partial/final/coalesced/queue counters | 次数/项，现有 ASRResultQueue 与保存结果 | 已初始化计数0代表尚无事件 |
| capture_db_operation / lock wait | ms，现有串行DB入口，含线程调度/连接/SQL | 无操作为 null；不称为纯SQL或模型耗时 |
| source_commit_ms | ms，正式原文保存函数整体耗时 | 不等同单个数据库COMMIT；无操作为 null |
| loop lag P95 | ms，现有 LoopHealth 有界样本 | 无样本改为 null |
| first_failure_details / finalization | 首次证据/实际阶段；UTC故障时间 | 无故障/未收尾为 null |

前端复制只构造白名单对象，含 package.json 应用版本、时间、模型、语言、容量、速率、队列和首次故障；不 stringify 应用状态。不自动上传诊断。

## 18. 未验证的真实设备与真实模型事项

未测试实体 iPad Safari、Android Chrome、macOS Safari、真实桌面录音设备、锁屏、后台切换、蓝牙断开、VPN切换或真实网络中断。Chromium viewport 不代表实体设备。
没有人工标注 PCM、付费授权或真实云端请求，因此 Korean CER、English WER、Mixed Error Rate、术语召回、实际 First Partial / Final Latency、真实 Translation Lag 均未知。
没有执行 5/30/60/105 分钟真实时间 Mock 或真实云端课堂。产品 P50/P95 目标不作为已有供应商承诺或本次端到端实测结论。
页面隐藏仍使用原保守停止策略；没有默认启用后台采集、IndexedDB PCM spool 或跨连接重放。

## 19. 部署与安全回退

未部署、未推送。部署前先结束活动采集并等待真实持久化收尾，使用已有部署方式配套更新后端和生产前端。
回退使用已知 04e11a8 的应用制品；新 Event 字段和 REST 字段是附加字段，旧客户端可忽略，无 schema 回滚。不要清空 Outbox、删除未确认的音频临时文件，或把未确认请求重新付费提交。用户数据和 .env 不参与代码回退。

复现命令（仓库 classbridge 下）：

```powershell
cd backend
$env:PYTHONUTF8='1'
$env:INCREMENTAL_TRANSLATION_ENABLED='true'
../.venv/Scripts/python.exe -m pytest -q
$env:INCREMENTAL_TRANSLATION_ENABLED='false'
../.venv/Scripts/python.exe -m pytest -q
../.venv/Scripts/python.exe tests/benchmark_p414.py --output ../docs/p414-benchmark.json
../.venv/Scripts/python.exe tests/benchmark_preview_variants.py --output ../docs/p414-preview-variants.json
cd ../frontend
npm test
npm run typecheck
npm run build
node --import tsx tests/benchmark_preview_visibility.ts ../docs/p414-preview-variants.trace.json ../docs/p414-preview-visibility.json
```

Chromium 脚本使用已有 playwright-core 缓存（PLAYWRIGHT_MODULE），生产 preview 本地端口通过 AUDIT_URL 指定；AUDIT_I18N=1、AUDIT_AUDIO_DIAGNOSTICS=1、AUDIT_LONG_TRANSCRIPT=1。不是启动真实录音或付费模型的授权。
