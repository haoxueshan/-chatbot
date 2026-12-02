# ClassBridge P7 多语言字幕工作台交付报告

## 基线与范围

在 `main` 的 `56529d86844e1a45941abacc9c7dbe483fd03b6a` 上实施。保留开始时的 ASR、RAG、问答和界面工作区修改。P7 沿用一次采集、一次 ASR 和一个 WebSocket，并从同一正式原文派生翻译、索引和总结。未改动模型选择、PCM 核心、证据校验、数据库历史迁移或真实运行环境。

## 阶段结果

| 阶段 | 实施范围 | 验证 |
| --- | --- | --- |
| P7.1 | 会话目标数组、兼容标量、持久锁、0006 迁移 | 临时 SQLite 旧库升级和降级防护、默认偏好及 API 冲突测试 |
| P7.2 | 正式原文事务派发语言级任务，历史键保护，独立失败和有界调度 | 0、1、2、3 与全部目标测试，重投、迟到、失败、停机恢复和并发写入 |
| P7.3 | v2 会话和 WebSocket，语言级 reducer 和快照批处理 | 断线重放、译文先到、旧源版本、语言隔离、5,000×14 投影 |
| P7.4 | 单一原文面板和语言面板模板，复用原字幕虚拟列表 | 原文、部分原文、正式状态、RTL 和引用定位 |
| P7.5 | 目标多选、只读锁、显示组合、比例调整和自适应 | 宽度与面板数量单元测试，真实 Chromium 与 Mock 业务 |
| P7.6 | 原生全屏与 CSS 最大化、独立跟随、句子锚点同步 | 全屏降级、进入期间的实时事件、退出恢复和复用连接 |
| P7.7 | 历史快照、独立导出范围、完整数据复制、保留知识侧栏 | 旧会话、零目标和多目标导出，保留未确认标记及原证据 |
| P7.8 | 全量套件、真实浏览器布局、Mock 加速测试 | 实际结果见下文 |

## 数据、任务与协议

新客户端在会话创建、详情、修改目标和 WebSocket 使用 `subtitle_protocol=2`。目标列表按选择顺序去重。未提供时继承用户默认值，`null` 返回 422，`[]` 保持空集合。兼容字段 `target_language` 只在单目标会话有值，两种请求字段同时传入时必须一致。首次采集准备成功后持久锁定会话目标，会后恢复录音沿用同一集合。显示选择和界面语言均由浏览器独立管理。

迁移 0006 回填旧会话的目标列表和目标锁，使用 `segment_id, target_language, translation_revision` 约束译文。保留已有任务和 Outbox，迁移期间无需重新翻译。检测到旧版本无法表达的目标配置或译文时，降级将中止。

每个原文版本沿用一个 `SegmentRevision` 和一个索引任务。新的翻译任务键为 `translate:{segment_id}:{target_language}`。旧任务可证明归属同一语言时仍有优先权。Worker 每次收费尝试前后重新检查任务归属、语言和正式原文版本。结果不确定的历史任务保留失败状态。API 和 Worker 在数据库中原子分配会话事件序号，避免并发语言级提交冲突。Local Worker 总并发保持 2，按会话和任务类别轮转。每种语言增加相应模型请求量，多目标会增加翻译积压和费用。

快照在每条原文下返回 `translations[language]`。译文及字幕状态通过同一事件流按语言更新。前端按原文的 stream、sentence、source revision 投影，语言版本与事件序号只在各自语言内比较。HTTP 快照按批归并。可见性、布局以及全屏切换均复用同一会话状态和连接。

## 字幕与历史

原文和各语种面板分别使用现有可变高度虚拟列表。同一目标语言的状态、字号、时间戳和自动跟随独立。视口较小时以标签选择器提供可读宽度。工作区全屏继承可见面板配置，单面板全屏和仅译文全屏使用同一工作区。原生 API 失败时使用 CSS 最大化，Esc 或退出按钮可恢复原布局。同步滚动使用同一句子或时间相邻的锚点。

阶段总结及 RAG 索引沿用正式原文和已有验证。点击引用时恢复原文面板并定位对应句子，历史版本仍可追溯。复制可选全量、当前显示或一个面板，并使用共享数据中心。导出默认包含所有正式原文和已保存译文。待确认与缺口保留标记，可额外选择导出待确认正文。PDF、Markdown、TXT 均使用同一导出范围，与布局独立。

## P7 文件清单

| 类型 | 文件 |
| --- | --- |
| 新迁移 | `backend/migrations/versions/0006_multiple_translation_targets.py` |
| 新后端模块 | `backend/app/data/demo_translations.py` |
| 新前端组件和状态 | `SubtitleWorkspace.tsx`、`TranslationTargetPicker.tsx`、`subtitleLayout.ts`、`useSubtitleFullscreen.ts`、`i18n/subtitles.ts` |
| 后端改动 | `app/config.py`、`app/models/__init__.py`、`app/schemas/sessions.py`、`app/api/sessions.py`、`app/api/settings.py`、`app/services/events.py`、`app/services/translation_languages.py`、`app/workers/tasks.py`、`app/ws/live.py` |
| 前端改动 | `App.tsx`、`Home.tsx`、`Settings.tsx`、`SessionView.tsx`、`TranscriptSegment.tsx`、`i18n/index.ts`、`i18n/capture.ts`、`events.ts`、`types.ts`、`translationLanguages.ts`、`useLive.ts`、`useTranscriptViewport.ts`、`session.css` |
| 新测试 | `backend/tests/test_p7_targets.py` |
| 更新的测试和基准 | `test_multilingual_migration.py`、`test_multilingual_translation.py`、`test_translation_scheduling.py`、`benchmark_final_translation.py`、`multilingual.test.ts`、`sessionView.test.ts`、`uiInteraction.test.ts`、`retiredCorrection.test.ts`、`tests/browser/responsive.mjs` |
| 文档 | `docs/API.md`、本报告 |
| 删除 | 无文件删除。会话页里的旧双语混排和单列表状态由字幕工作区替代 |

## 验证结果

| 检查 | 结果 |
| --- | --- |
| 后端全量 | PASS，552 通过，1 跳过。P7 定向回归新增 14 项，已有迁移和兼容测试继续保留 |
| 前端单元及交互 | PASS，130 项。新增 5,000×14 投影、布局及收尾期间的面板状态保护 |
| TypeScript、生产构建、`git diff --check` | PASS。Vite 提示一个最小化后的 JS 分块略高于 500 kB |
| 临时 SQLite 迁移与历史 | PASS。核对译文内容、外键、索引、版本约束和拒绝有损降级 |
| PostgreSQL 集成 | SKIPPED。缺少隔离的 PostgreSQL 与 pgvector 测试环境 |
| Chromium 基础响应式与虚拟列表 | PASS。验证 5,000 条历史、引用跳转、隐藏后恢复锚点、复制全部和三语双主题 |
| Chromium 多语言视口 | PASS。9 个视口 × 9 种显示组合。含 320×568、390×844、768×1024、1024×768、1280×720、1366×768、1440×900、1920×1080、2560×1440 |
| Chromium 原生全屏与 CSS 降级 | PASS。浏览器主动退出、拒绝 API 后降级、Esc 退出和连接数量校验 |
| Chromium 录音交互与问答 | PASS。独立和同步滚动、键盘调比例和全屏切换期间 Mock 会话只发送一次启动，Socket 保持 1 个。独立问答浏览器回归也通过 |
| Markdown、TXT 和 PDF | PASS。测试覆盖默认、指定语言和仅原文。合成 PDF 共 4 页，核对了中日韩各 12 段、96 个长英文词及 12 个结尾标记，检查 Windows 字体环境的阿拉伯语换行与右向排版 |
| 真实设备和网络环境 | SKIPPED。实体 iPad Safari、真实课堂、VPN、Qwen、Soniox 和生产 PostgreSQL 未验收 |

初次压力回归暴露了并发事件序号冲突。改用数据库原子序号分配后，60 和 105 分钟场景完成。浏览器额外检查了短视口至少显示一行完整字幕。320×568 的历史视口显示 2 行，844×390 显示 1 行，录音栏均可见。

### Mock 性能

同一 Windows 环境使用临时 SQLite 和合成 PCM。30 秒短样本覆盖 0、1、2、3、14 种语言，模型调用分别为 0、1、2、3、14，均为正式译文请求。每个场景只启动一个 Mock ASR。加速样本每段音频 30 秒生成一条正式原文，Worker 并发上限 2。下列耗时单位为毫秒。

| 音频时长 | 目标数 | 正式原文 / 译文 / 索引任务 | 原文 Partial 显示 P95 | 正式提交 P95 | 翻译排队 P95 | 停止 / 翻译排空 |
| --- | ---: | --- | ---: | ---: | ---: | ---: |
| 5 分钟 | 3 | 10 / 30 / 10 | 5.43 | 52.06 | 113 | 144.37 / 164.80 |
| 30 分钟 | 3 | 60 / 180 / 60 | 5.54 | 102.88 | 115 | 138.93 / 149.71 |
| 60 分钟 | 3 | 120 / 360 / 120 | 6.39 | 113.27 | 122 | 105.49 / 128.75 |
| 105 分钟 | 3 | 210 / 630 / 210 | 5.99 | 102.07 | 115 | 141.54 / 165.70 |
| 105 分钟 | 14 | 210 / 2,940 / 210 | 15.05 | 164.49 | 563 | 405.75 / 670.77 |

105 分钟、14 语种场景接收和发送 201,600,000 字节 PCM，音频积压峰值 100 ms，收到 1,050 条 Partial，临时翻译调用为 0。Python 跟踪峰值约 3.07 MB，Worker 并发峰值 2。原文定稿到译文完成 P95 为 132 至 744 ms，取决于语言。三语和 14 语种的 105 分钟样本各只产生一个阶段总结任务。

相同 5 分钟、单目标的对比中，捕获 SELECT 从 138 到 112，Worker SELECT 从 292 到 272。Partial P95 从 4.84 到 5.01 ms，正式提交 P95 从 19.81 到 52.88 ms，停止从 70.01 到 75.37 ms。单次样本可复现请求和音频总量，延迟数据不代表生产 SLA。高扇出下正式提交和翻译排队时间有可测增长。

5,000 条字幕场景中，Chromium 采样的原文列表挂载了 255 个 DOM 元素，覆盖首尾字幕、引用定位和整场复制。短样本与长样本的 Mock 任务均已释放音频资源并完整发送 PCM。

复现命令在 `classbridge/backend` 执行。

```sh
python -m pytest -q -rs
python tests/benchmark_final_translation.py --matrix
python tests/benchmark_final_translation.py --languages zh-CN,en,ja 5 30 60 105
python tests/benchmark_final_translation.py --languages all 105
```

前端使用 `npm test`、`npm run typecheck`、`npm run build`。启动本地构建预览后执行 `node tests/browser/responsive.mjs after`，用 `AUDIT_MULTILINGUAL=1`、`AUDIT_LONG_TRANSCRIPT=1`、`AUDIT_I18N=1`、`AUDIT_AUDIO_DIAGNOSTICS=1` 开启扩展场景。测试产物包括响应式截图、全屏截图、原始 JSONL、虚拟列表采样、PDF 渲染和文本提取，存于本次任务的本地验证目录。

### 最终验收清单

- **A 多语言业务** PASS。支持零到全部目标。语言级幂等、部分失败隔离、单源保存、索引计数和有界并发都有独立断言。
- **B 字幕布局** PASS。源与译文分屏、隐藏恢复、自动布局和断点组合通过。窄屏用选择器切换所选面板。
- **C 全屏及交互** PASS。浏览器原生全屏、CSS 降级、Esc、隐藏后恢复和相同连接通过。
- **D 信息完整性** PASS。历史源及译文、RAG 引用、总结、诊断、版本、导出和统一复制有现有或新增回归覆盖。
- **E 工程质量** PASS，PostgreSQL 与真实设备验收单独标记 SKIPPED。

## 上线与回退

1. 备份数据库和私有资产，记录当前 Alembic 版本。
2. 停止旧 API 及 Worker。使用新代码先在数据库副本执行 `python -m alembic upgrade head`，检查版本 0006、历史字幕、索引和任务。
3. 使用同一版本启动 API 和 Worker，并发布新构建的前端。新版默认启用多语言入口，无需更新 `.env`。旧 Worker 无法解释语言级任务，部署期间避免新旧 Worker 并行消费。
4. 用模拟会话核对零语种、多语种、重连、停止、字幕和全屏。按现行权限另行安排真实环境验证。
5. 如需暂停新多语言写入和采集，可设置 `MULTILINGUAL_SUBTITLES_ENABLED=false` 并重启，历史 v2 快照仍可读取。数据库已经包含零语种或多语种数据时，保留 0006 和相容的应用版本，或恢复升级前的完整备份。迁移会拒绝有信息损失风险的直接降级。

开发验证仅使用临时 SQLite、Mock 模型和 Chromium。没有对实际运行环境执行升级、部署或推送。
