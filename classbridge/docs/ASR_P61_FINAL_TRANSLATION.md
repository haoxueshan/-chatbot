# ClassBridge P6.1 正式翻译链路交付报告

参考提交 `0de65eafa5d614fd2016d77b960ee6e128bc95c9`。每条 ASR partial 只更新实时原文及未确认缓存。原文定稿后，原文版本、正式事件、索引任务与幂等翻译任务一起提交。现有 Worker 独立消费 Outbox，内部读取 SSE，校验正常结束、非空和输出长度，再把完整译文、正式事件与任务完成状态一起提交。

## 代码与配置

| 范围 | 文件与变化 |
| --- | --- |
| 采集 | `backend/app/ws/live.py` 删除 `ensure_preview`、`publish_preview`、`preview_loop`、`update_legacy`、`tick_legacy`、`partial_translation`、`finish_final_translation`、`drain_final_translations`。保留有界原文推送、版本校验、PCM 排空、ASR 收尾与音频归档。 |
| 正式翻译 | `workers/tasks.py` 继续执行正式任务。`services/translation.py` 保留 `translation_spec`、`spec_digest`、`bounded_translation`，以及历史完整候选读取校验。删除 `incremental_translation.py` 和 `stable_prefix.py`。 |
| 数据与调度 | `services/events.py`、`translation_dispatch.py` 复用 `persist_final_update`、`save_final`、`enqueue`、`save_translation`。保留 `translate:{segment_id}` 幂等键。提交后唤醒本地 Worker，失败与回滚保持原有安全边界。Celery Beat 继续从 Outbox 调度，周期为 0.5 秒。 |
| 音频压力 | `audio_pressure.py` 移除翻译预览频率控制。保留 8 秒容量、压力滞回、可延迟索引及摘要策略。正式翻译积压独立计数，采集硬停止仍保护其他后台积压。 |
| 字幕 | `events.ts`、`types.ts`、`TranscriptSegment.tsx`、`SessionView.tsx`、`useLive.ts` 删除旧请求、可读性门槛、跨版本临时译文和回退逻辑。仅在 Worker 实际执行时显示「正在翻译」。原文隐藏时合并临时状态，保留正式卡片、复制全部、引用跳转和中英韩提示。 |
| 虚拟列表 | `useTranscriptViewport.ts` 在正式字幕插入后、浏览器处理滚动事件前重新跟随底部。用户阅读历史时继续保持锚点。 |
| 诊断 | `CaptureDiagnostics.tsx`、`captureHealth.ts` 读取正式任务的排队、运行、完成与失败计数。保留 Worker 排队和模型时间，并记录原文定稿至译文完成的实际服务端耗时。 |
| 配置 | `config.py`、`api/settings.py`、`.env.example` 删除 `INCREMENTAL_TRANSLATION_ENABLED`、全部 `PREVIEW_*` 和 `TRANSLATION_EMIT_SECONDS`。保留 `TRANSLATION_POLL_SECONDS`（0.1 秒）、`TRANSLATION_MODEL`、`MODEL_TIMEOUT_SECONDS`，新增 `TRANSLATION_MAX_CHARS`（默认 65536 Unicode 字符）。现有 Compose 使用共享的 `.env` 配置。 |

按 `backend/app` 和 `frontend/src` 下的 `.py/.ts/.tsx/.css/.js` 物理行计算，后端 **6912 → 6258**，前端 **12386 → 12143**，合计净减少 **897 行**。此计数不包含测试、文档或构建产物。

历史任务继续可读。已有正式译文可以幂等确认，旧 `preview_candidate` 只有在完成标记、有效期、原文身份、版本及完整翻译配置摘要一致时才允许复用。生效中的旧租约等待截止时间，过期或结果不确定的历史请求记录失败并保留原文。WebSocket 跳过历史 `translation.partial`，历史记录仍留在数据库。新任务只含 `segment_id`、`source_revision`、`target_language`。当前没有针对交付不确定请求的自动重试入口。

## 加速 Mock 对照

使用同一台机器和同一脚本，分别加载参考提交与当前代码。每 100ms 合成 PCM 喂入一块，5 秒产出一个 partial，30 秒定稿一句。短 SSE 样例的五个 token 间隔为 110ms。长时样例加速运行，使用相同的确定性音频、MT 文本、SQLite 结构和任务执行方式。成功的 MT 请求均由 Mock 计数。

| 音频样例 | ASR 事件 | 正式原文 / 翻译任务 | MT 总请求 | Worker SELECT | Worker 提交 | 数据库事件 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 短 SSE 样例，30 秒音频 | 6 | 1 / 1 | 2 → 1 | 41 → 17 | 9 → 3 | 10 → 6 |
| 5 分钟 | 60 | 10 / 10 | 20 → 10 | 210 → 170 | 50 → 30 | 33 → 33 |
| 30 分钟 | 360 | 60 / 60 | 120 → 60 | 1260 → 1020 | 300 → 180 | 183 → 183 |
| 60 分钟 | 720 | 120 / 120 | 218 → 120 | 2520 → 2040 | 600 → 360 | 363 → 363 |
| 105 分钟 | 1260 | 210 / 210 | 338 → 210 | 4410 → 3570 | 1050 → 630 | 633 → 633 |

长时场景的 Mock 输出足够快，旧版每句仅发出一条 token 事件。新版每句保留一条正式任务开始事件，因此这些场景的事件总数持平。短样例的旧版五条 token 事件降为零。所有场景均保留完整正式原文和译文，partial MT 调用均降为零。5/30/60/105 分钟录音侧提交分别为 13/63/123/213 次，前后相同。

| 音频样例 | 原文发送 P95（ms） | 翻译排队 P95（ms） | 音频积压峰值（ms） | 停止耗时（ms） | Python 分配峰值（字节） |
| --- | ---: | ---: | ---: | ---: | ---: |
| 短 SSE 样例 | 39.26 → 3.16 | 80 → 40 | 100 → 100 | 46.12 → 29.18 | 1723683 → 1404325 |
| 5 分钟 | 7.33 → 3.19 | 44 → 18 | 100 → 100 | 42.07 → 25.76 | 281908 → 306367 |
| 30 分钟 | 5.40 → 3.15 | 30 → 21 | 100 → 100 | 28.20 → 27.28 | 725310 → 575426 |
| 60 分钟 | 3.98 → 3.58 | 23 → 22 | 100 → 100 | 33.41 → 35.93 | 892671 → 853274 |
| 105 分钟 | 4.79 → 5.89 | 28 → 34 | 100 → 100 | 39.78 → 52.41 | 1112301 → 1163500 |

原文发送从 Mock 提交识别事件量至服务端 WebSocket 写入。停止耗时从输入发送完毕后调用 `stop()` 量至采集收尾完成。峰值内存是 Python `tracemalloc`，不包含进程 RSS、浏览器或供应商内存。数字为单轮本地实测。最长样例前后均发送 201.6 MB PCM，无拒绝或丢包。本轮未观察到积压峰值改善，尾延迟和内存也有部分场景回升。持续上游限速、网络抖动和真实课堂下的耗时仍待实测。

复现用 `backend/tests/benchmark_final_translation.py`。在同一解释器分别指向现行源码和用 `git archive` 提取的参考提交 `classbridge/backend/app`，基线设置 `P6_BACKEND` 为提取出的 `classbridge/backend`。脚本自行创建临时数据库并注入 Mock。原始结果见 `test-results/p6-benchmark-before.log` 和 `p6-benchmark-after.log`。

## 回归和部署边界

后端 `pytest -q -rs` 为 **507 通过、1 跳过**，耗时 122.48 秒。跳过项为缺少隔离 PostgreSQL + pgvector 服务的集成测试。前端 `npm test` 为 **116 通过**，`npm run typecheck`、`npm run build`、Chromium `responsive.mjs` 扩展回归和 `git diff --check` 均通过。原有双模式参数化合并为一条正式翻译路径。仅针对已删除预览实现的测试及回放脚本已移除，数据安全与版本保护由保留及更新的用例覆盖。

覆盖 1000 条 partial 零 MT、100 partial 后定稿一次、重复 final、迟到 partial、原文身份及目标语言、输出长度与超时、旧任务交付不确定、Outbox 唤醒与回滚、PCM 在翻译等待期间继续发送。Chromium 验证 11 个视口、中英韩、音频诊断和 5000 条字幕的虚拟列表、历史定位、引用跳转与复制全部。所有服务调用使用测试替身。

数据库迁移仍为 0005。本次未修改用户 `.env`、数据库或历史译文。未执行部署或推送。真实 Qwen/Soniox、实际课堂网络、实体 Safari、独立 Celery/Redis 服务和 PostgreSQL + pgvector 尚未进行实机验收。
