# P5.2 / P5.4 续作与 P5.5 离线对照审计

日期：2026-11-29。延续 [P4.14–P4.18 报告](ASR_P414_P418_VALIDATION.md)。保留全部上轮未提交代码和用户日志，Git HEAD 仍为 04e11a8。以下是本轮增量，不把原有模块报告为新开发。

## 1. 实际完成

- 长字幕动态行高虚拟窗口：200条以上启用，只挂载视口和上下600px预渲染区；完整数据仍在现有事件状态中。
- 单个 ResizeObserver + 合并 RAF 调度，动态高度索引、历史锚点、引用跳转和自动跟随；延续原 TranscriptSegment.memo / WeakMap 投影缓存。
- 中英韩「复制全部字幕」操作从完整数据生成文字，剪贴板不可用时提供明确包含原文/译文的手动复制框。
- RecognitionRecoveryCoordinator 的有界、显式授权端口实现和25项 Mock 测试；**尚未接入真实 LiveCapture 或供应商**。
- 在现有 providers/asr/evaluation.py 增加离线参数审计，复用原评分和 WAV 回放；未保留第二套 CER/WER 评分器。

## 2. 本轮修复的代码问题

- 历史行全部挂载造成 DOM 随历史线性增长。现改为窗口渲染，不删除记录。
- 虚拟布局下程序调整 scrollTop 会被误当作用户上滚，导致退出自动跟随；现在区分预期的程序滚动。
- 延迟的引用 scrollIntoView 会在新布局后再次居中，破坏阅读锚点；虚拟列表由自身定位，旧定时回调只做高亮。
- 底部实际8px留白未计入跟随目标；现在以真实 scrollHeight 排空到底，避免「回到最新」停在底部上方。
- 高度变化、历史缺口插入或顺序改变会影响阅读位置；现在按稳定行身份恢复锚点，而非只保存绝对滚动值。
- 恢复实验中的采样位置不能固定为断线时位置；端口现在可读取真实采样计数，校验退避及握手期间前进后的 ready-time 起点，不用 wall clock 推算。

## 3. 尚未完成

ARCHIVE_ONLY、真实跨流恢复、完整独立录音生命周期、浏览器后台采集、离线 PCM spool 仍未上线。真实设备、真实模型准确率、真实时间105分钟回放仍未验收。普通网页原生查找/选取只涉及挂载内容；全量复制使用新按钮，完整导出保持原有服务端路径。

## 4. 修改文件（本轮）

后端：`app/services/recognition_recovery.py`、`app/providers/asr/evaluation.py`、`tests/test_recognition_recovery.py`、`tests/test_asr_comparison_controls.py`。
前端：`src/lib/transcriptViewport.ts`、`src/lib/useTranscriptViewport.ts`、`src/components/TranscriptViewportRow.tsx`、`src/components/SessionView.tsx`、`src/components/TranscriptSegment.tsx`（仅身份属性）、`src/i18n/capture.ts`、`src/styles/pages/session.css`、`tests/transcriptViewport.test.ts`、`tests/benchmark_transcript_projection.ts`、`tests/browser/responsive.mjs`。
原 `tests/test_asr_evaluation.py` 已恢复原样，全部原有测试保留。

## 5. 依赖边界

SessionView → useTranscriptViewport → TranscriptHeights（仅身份/像素索引）。视口模块不导入音频、Provider、翻译服务或 useLive；不持有第二份字幕正文。只有可见行保留 DOM/ResizeObserver 引用，离屏即取消观察。
RecoveryCoordinator → 标准 ProviderError + 注入 close_old/connect/close 端口；不访问数据库、不控制麦克风、不修改译文、不拥有 PCM。
离线审计使用现有 evaluation 模块，无新依赖、无循环 import。

## 6. 同机前端性能对照

Windows / i7-8750H / Node24.16.0 / 生产构建 / Chromium，全部业务 API 与 WebSocket 为 Mock。基线从本地04e11a8导出的原代码运行，随后运行当前版本；未调整历史数据或基线源码。
每档20次 partial 与20次原文+译文更新；P50=中位数，P95=nearest-rank。partial仍是事件注入到文本出现后的下一RAF，定义与上轮相同。联合更新为两种事件发出到译文出现后的下一RAF。滚动另采样30帧。DOM在历史滚动后采样，故表示当时视口，不是固定行配额。

| 条数 | 04e11a8 partial P50/P95 ms | 当前 partial P50/P95 ms | 原文+译文 P50/P95 ms | DOM 原→新 | 滚动帧间隔 P95 ms | 稳态长任务数 |
|---|---|---|---|---|---|---|
| 500 | 33.3 / 35.1 | 33.3 / 34.3 | 33.1 / 34.1 | 6012 → 92 | 17.8 | 0 |
| 1000 | 33.3 / 34.0 | 33.2 / 34.5 | 33.1 / 34.1 | 12012 → 92 | 17.9 | 0 |
| 3000 | 33.5 / 34.9 | 33.2 / 34.1 | 33.0 / 33.8 | 36012 → 92 | 17.7 | 0 |
| 5000 | 42.5 / 47.8 | 33.5 / 34.1 | 33.2 / 34.0 | 60012 → 92 | 17.5 | 0 |

本轮5000条 partial P95低于60ms目标。上轮当前分支曾测66.6ms；本轮重新测量04e11a8基线结果见表，不能把两次独立运行混成同一实验。JS heap仍包含全量历史数据，原始数值见 long-transcript.json；不宣称整个课堂会话内存已验收。
长任务观察范围是稳态联合更新和滚动，不包含首次加载。没有React生产Profiler commit数据；没有实际麦克风音量/真实模型共同负载，不能冒充这些场景通过。

## 7. 排序与投影开销

Node微基准每档50次：5000条 reducer P95约2.62ms，orderedSegments+排序约5.18ms，timeline构造+排序约0.59ms。该测量不含React/布局/绘制。
当前证据支持优先减DOM，故未引入第二份历史排序记录或复杂事件索引。高度索引用稳定key+像素数，行高更新/前缀查询为Fenwick树；身份或顺序变化时调整索引，移除已退休身份的高度缓存。

## 8. 历史完整性与可读性

Chromium验证5001条原文记录仍可完整复制，包括未挂载的历史和最新partial；DOM没有被当作数据源。第2500条引用可定位并高亮。上滚后新原文不抢位置；原文显示开关、动态字体高度、插入历史缺口均保持锚点。复制保留临时/未确认标记，不把预览标为正式。
中英韩、明暗主题、手机/平板/桌面视口检查320条记录通过，并增加了上述虚拟窗口断言。见 screenshots/p54/，不是实体iPad验收。

## 9. 恢复协调器完成范围

状态：STREAMING、UPSTREAM_LOST、RECOVERY_PENDING、CONNECTING_NEW_STREAM、RESUMED、RECOVERY_FAILED、STOPPED。只接受标准化错误类别和 retryable 标记，不匹配中文错误文案。
显式 enabled 与 paid_retry_authorized 必须同时为真。默认均false；生产配置安全门禁未修改，真实调用路径未导入该协调器。
最多3次尝试，默认30s、1/2/4s退避；供应商标准化 retry_after_ms 不得绕过时长预算。关闭旧流端口必须返回原文证据已提交，才尝试新连接。
成功必须有新的stream_id和provider_task_id。停止取消等待，迟到握手须关闭；旧代事件不得覆盖新代。失败清理仍保留有界资源owner，禁止启动下一次恢复。

## 10. 安全采样边界与不确定交付

RecoveryRequest不携带PCM，协调器无音频缓存，不重放已发送或不确定PCM。持续采集时调用方必须提供采样账本 checkpoint；新租约的offset_sample必须匹配握手完成时的实际采样位置。停止采集的Mock可使用固定起点。
已确认识别边界若未知，unrecognized_start_sample保持None；发送成功不充当识别确认。Mock验证退避+握手期间32000→56000采样位置变化，缺口终点随实际采样前进。正式课堂时间轴还需要持久化的CaptureSession映射，当前没有。

## 11. 独立归档的实际阻塞

现有 AudioAsset.stream_id 是到单一 RecognitionStream 的非空外键，只有offset_ms/duration_ms，没有统一capture身份和跨流采样区间。Session.active_stream_id同时承载当前正式原文写入所有权；LiveCapture.run的finally负责停止、翻译交接和单流WAV发布。
因此仅在ASR异常时跳过 signal_stop，或新建一个Stream对象，会让归档寿命、PCM接纳账本和正式原文所有权失配。当前没有做这些改动，也没有显示 ARCHIVE_ONLY。
需要单独实施并验收最小的capture身份/采样区间持久化、用户继续保留录音的明确开关，以及拆开的归档/识别接纳预算，才能接入新协调器。既有0005不改，本轮不创建推断性的迁移。

## 12. ASR评测复用

保留已有 score / evaluate_wav / compare_languages / pcm_digest、真实请求的 --allow-paid 安全门禁和原15项测试。只新增 audit_comparison 与 --audit-reports：检查共享PCM摘要、相同控制字段、与基线相比哪些因素变化；两项以上变化标记confounded。
审计的是报告声明，不证明供应商真实采用这些设置；真实回放仍须原工具逐次校验PCM。审计输出不复制原文、译文、完整Provider响应或参数值。

## 13. 韩英混合对照模板

asr-controls-synthetic.json 是明确标记synthetic的7组声明：auto/ko_en/ko、500/800/1200ms VAD、近/远场、故意混杂参数的反例。零SHA256只是占位，不代表实际录音。
asr-controls-synthetic-audit.json由原评测模块的离线入口生成，混杂反例正确标记；没有模型评分、真实CER/WER或延迟数字。已有评分规则不变，不创建第二套MER定义。

## 14. 自动化结果

| 项目 | 最终结果 |
|---|---|
| backend incremental=true | 633 passed, 1 skipped；146.73s |
| backend incremental=false | 633 passed, 1 skipped；146.64s |
| 原ASR评测+新增对照审计+恢复Mock专项 | 43 passed |
| frontend npm test | 160 passed，0 failed |
| npm run typecheck / npm run build | 均通过 |
| Chromium生产构建回归 | 320条布局检查记录通过，并通过新增虚拟列表断言 |
| git diff --check | 通过 |

前端生产JS为460.47KB / gzip141.00KB，没有增加依赖。恢复模块25项Mock与对照审计3项新增后端测试均在全量回归中运行。


原有ASR评测测试没有放宽或删除。新25项恢复Mock覆盖授权/认证/额度/参数/协议/成本错误、有限重试、短期限流、停止期间退避与迟到握手、关闭失败所有权、身份与采样边界。新增3项对照审计测试和3项行高几何测试。

## 15. 延续音频与翻译保障

本轮不修改live.py、PCM传输、ASRResultQueue合并策略、正式版本保护或preview handoff。上轮音频故障注入和加速5/30/60/105分钟PCM证据继续作为上轮结果；本轮没有重新宣称全链路105分钟通过。持续慢网仍可能耗尽8秒有限容量。
原文/译文选择规则不变，虚拟行只消费既有投影；完整导出继续走已有接口。

## 16. 数据库、配置与依赖

无迁移，未改真实用户数据库、.env、API Key。默认ASR仍是qwen-audio-3.1-asr-flash-streaming，保留Soniox。音频容量及生产翻译参数不变。
没有新增npm/Python依赖或消息中间件。200条阈值和600px预渲染是前端策略常量；恢复构造参数只供测试端口，未开放生产配置启用。

## 17. 仍待后续的明确事项

- 真正的CaptureSession/AudioArchive独立生命周期及跨RecognitionStream归档；真实ASR自动恢复和UI授权。
- 可选后台采集、设备暂停缺口检测与移动端实机验收；默认隐藏页面仍保守停止。
- 跨连接应用层序号/确认边界尚不存在，因此不加入离线PCM spool或盲目重放。
- 完整录音FSM、停止后不等待翻译协调器、Celery跨进程压力协调仍未实施；现有保护保留。
- 人工标注韩英PCM、真实付费授权及实体设备未提供，真实识别质量、模型延迟、会后局部补识别仍未验收。

## 18. 复现命令

```powershell
# classbridge/backend
$env:PYTHONUTF8='1'
../.venv/Scripts/python.exe -m pytest -q
../.venv/Scripts/python.exe -m app.providers.asr.evaluation --audit-reports ../docs/asr-controls-synthetic.json
# classbridge/frontend
npm test
npm run typecheck
npm run build
node --import tsx tests/benchmark_transcript_projection.ts ../docs/p54-projection.json
# Production preview + existing playwright-core cache:
# AUDIT_URL / PLAYWRIGHT_MODULE / AUDIT_OUTPUT set to local values;
# AUDIT_LONG_TRANSCRIPT=1 AUDIT_I18N=1 AUDIT_AUDIO_DIAGNOSTICS=1
node tests/browser/responsive.mjs after
```

增量翻译true/false全量回归分别执行；原始日志在.local/p52-backend-*.log、.local/p54-*.log。未调用任何真实付费模型。

## 19. 部署与回退

未创建提交、推送或自动部署。更新前结束当前采集并等待原收尾完成，前端可独立回退到上轮制品；没有数据库回滚步骤。恢复模块未被生产调用，移除它不会撤销任何已提交原文或Outbox任务。保留上轮报告及原始对照JSON，不删除历史记录来获得性能数字。
