import { version } from "../../package.json";

export interface CaptureHealth {
  received_audio_ms: number;
  sent_audio_ms: number;
  queued_audio_ms: number;
  last_audio_age_ms: number | null;
  last_transcript_age_ms: number;
  input_dbfs: number;
  transcript_events: number;
  buffer_state?: "NORMAL" | "BUFFERING" | "DEGRADED" | "OVERFLOW";
  capture_state?: string;
  asr_state?: string;
  batch_pending_pcm_bytes?: number;
  upstream_inflight_pcm_bytes?: number;
  archived_pcm_bytes?: number;
  archive_written_pcm_bytes?: number;
  archive_pending_pcm_bytes?: number;
  current_send_wait_ms?: number;
  asr_result_queue_size?: number;
  asr_result_queue_peak?: number;
  event_loop_lag_ms?: number;
  event_loop_lag_p95_ms?: number;
  pending_processing_tasks?: number;
  translation_pending_tasks?: number;
  translation_running_tasks?: number;
  translation_completed_tasks?: number;
  translation_failed_tasks?: number;
  processing_state?: string;
  first_failure_code?: string | null;
  recognition_stall_suspected?: boolean;
  last_provider_heartbeat_age_ms?: number | null;
  last_asr_partial_age_ms?: number | null;
  last_asr_final_age_ms?: number | null;
  outstanding_audio_ms?: number | null;
  peak_outstanding_audio_ms?: number | null;
  server_queue_max_ms?: number | null;
  server_queue_warning_ms?: number | null;
  server_queue_high_water_ms?: number | null;
  archive_queue_max_ms?: number | null;
  receive_bytes_per_second_5s?: number | null;
  accept_bytes_per_second_5s?: number | null;
  send_bytes_per_second_5s?: number | null;
  backlog_growth_ms_per_second?: number | null;
  estimated_time_to_overflow_ms?: number | null;
  pressure_state?: "NORMAL" | "BUFFERING" | "DEGRADED" | "CRITICAL" | "OVERFLOW";
  pressure_reason?: string[];
  optional_work_deferred?: boolean;
  archive_queue_ms?: number | null;
  archive_state?: string;
  finalization_phase?: string | null;
  finalization_active?: string[];
  asr_partial_received?: number;
  asr_partial_consumed?: number;
  asr_partial_coalesced?: number;
  asr_final_received?: number;
  asr_final_validated?: number | null;
  asr_final_consumed?: number;
  asr_final_committed?: number;
  asr_final_rejected?: number | null;
  asr_protocol_errors?: number | null;
  empty_final_events?: number;
  asr_unconfirmed_sentences?: number;
  asr_empty_final_unconfirmed_sentences?: number;
  asr_finish_sent?: boolean | null;
  asr_task_finished?: boolean | null;
  asr_results_drained?: boolean | null;
  asr_finalization_code?: string | null;
  asr_result_queue_wait_p95_ms?: number | null;
  asr_result_queue_blocked_ms?: number | null;
  asr_result_consume_p95_ms?: number | null;
  source_lookup_p95_ms?: number | null;
  capture_db_operation_p95_ms?: number | null;
  source_commit_ms?: number | null;
  capture_db_lock_wait_ms?: number | null;
  asr_provider?: string | null;
  asr_model?: string | null;
  effective_language_hints?: string[];
  effective_language_hints_source?: "user" | "model" | null;
  effective_vad?: Record<string, unknown>;
  first_failure_details?: FailureDetails | null;
  storage_failure_details?: FailureDetails | null;
}

export interface FailureDetails {
  code?: string; limit_reason?: string | null; limit_reasons?: string[];
  occurred_at?: string; provider?: string | null; model_id?: string | null;
  outstanding_audio_ms?: number | null; server_queue_max_ms?: number | null;
}

const numericDiagnostics = [
  "translation_pending_tasks","translation_running_tasks","translation_completed_tasks","translation_failed_tasks","outstanding_audio_ms", "peak_outstanding_audio_ms", "server_queue_max_ms",
  "server_queue_warning_ms", "server_queue_high_water_ms", "archive_queue_max_ms",
  "receive_bytes_per_second_5s", "accept_bytes_per_second_5s", "send_bytes_per_second_5s",
  "backlog_growth_ms_per_second", "estimated_time_to_overflow_ms", "queued_audio_ms",
  "archive_queue_ms", "asr_result_queue_size", "asr_result_queue_peak", "asr_partial_received",
  "asr_partial_consumed", "asr_partial_coalesced", "asr_final_received", "asr_final_consumed", "asr_final_committed",
  "asr_final_validated", "asr_final_rejected", "asr_protocol_errors", "empty_final_events", "asr_unconfirmed_sentences",
  "asr_empty_final_unconfirmed_sentences",
  "asr_result_queue_wait_p95_ms", "asr_result_queue_blocked_ms", "asr_result_consume_p95_ms",
  "source_lookup_p95_ms", "source_commit_ms", "capture_db_lock_wait_ms", "event_loop_lag_p95_ms"] as const;
const safeId = (v: unknown) => typeof v === "string" && /^[\w.:-]{1,120}$/.test(v) ? v : null;
const finite = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? v : null;
function safeFailure(v?: FailureDetails | null) {
  if (!v) return null;
  return { code:safeId(v.code),limit_reason:safeId(v.limit_reason),
    limit_reasons:(v.limit_reasons ?? []).slice(0,8).map(safeId).filter(Boolean),
    occurred_at:typeof v.occurred_at === "string" && /^[\dT:.+Z-]{10,40}$/.test(v.occurred_at) ? v.occurred_at : null,
    provider:safeId(v.provider),model_id:safeId(v.model_id),
    outstanding_audio_ms:finite(v.outstanding_audio_ms),server_queue_max_ms:finite(v.server_queue_max_ms) };
}

export function diagnosticReport(h: CaptureHealth, observedAt: number | null) {
  // Construct explicitly: no transcript, audio, endpoints, arbitrary state or provider payload.
  return {
    diagnostic_schema:1, app_version:version,
    observed_at:observedAt === null ? null : new Date(observedAt).toISOString(),
    asr_provider:safeId(h.asr_provider),asr_model:safeId(h.asr_model),
    effective_language_hints:(h.effective_language_hints ?? []).slice(0,10).map(safeId).filter(Boolean),
    effective_language_hints_source:safeId(h.effective_language_hints_source),
    asr_finish_sent:typeof h.asr_finish_sent === "boolean" ? h.asr_finish_sent : null,
    asr_task_finished:typeof h.asr_task_finished === "boolean" ? h.asr_task_finished : null,
    asr_results_drained:typeof h.asr_results_drained === "boolean" ? h.asr_results_drained : null,
    asr_finalization_code:safeId(h.asr_finalization_code),
    finalization_phase:safeId(h.finalization_phase),archive_state:safeId(h.archive_state),
    pressure_state:safeId(h.pressure_state),first_failure_code:safeId(h.first_failure_code),
    metrics:Object.fromEntries(numericDiagnostics.map(k=>[k,finite(h[k])])),
    first_failure_details:safeFailure(h.first_failure_details),storage_failure_details:safeFailure(h.storage_failure_details),
  };
}

export function healthIsStale(observedAt: number | null, now: number) {
  return observedAt === null || now-observedAt > 6000;
}

export function recognitionStatusCode(h: CaptureHealth) {
  if (h.asr_state === "FAILED") return "recognition_failed";
  if (h.asr_state === "CLOSED") return "stopped";
  if (h.last_audio_age_ms === null || h.last_audio_age_ms > 4000)
    return "missing_audio";
  if (h.buffer_state === "DEGRADED") return "network_buffering";
  if (h.buffer_state === "BUFFERING") return "forwarding_delay";
  if (h.processing_state === "DEGRADED" || h.processing_state === "BUFFERING")
    return "processing_delay";
  if (h.received_audio_ms - h.sent_audio_ms > 1000) return "forwarding_queue";
  if (h.last_transcript_age_ms < 10_000) return "streaming";
  if (h.input_dbfs < -50) return "quiet";
  if (h.recognition_stall_suspected) return "recognition_stall_suspected";
  return "awaiting_transcript";
}

// Compatibility for non-localized callers; UI renders the stable code.
export function recognitionStatus(h: CaptureHealth): string {
  const labels = {
    recognition_failed: "实时识别中断；已保存原文保留，未确认内容请查看诊断。",
    stopped: "录音已停止",
    recognition_stall_suspected: "音频和心跳仍在传输，但长时间没有新原文；这是诊断提示，不能确认模型故障。",
    missing_audio: "服务器未持续收到麦克风音频，请检查设备和 VPN 连接。",
    network_buffering: "正在录音 · 音频传输延迟，正在缓冲音频；字幕可能暂时落后。",
    forwarding_delay: "正在录音 · 音频转发稍有延迟",
    processing_delay: "音频持续传输 · 翻译或知识处理暂时延迟",
    forwarding_queue: "音频正在等待转发到识别服务，字幕可能延迟。",
    streaming: "音频持续传输中",
    quiet: "当前输入音量很低或处于静音；若正在说话，请检查麦克风是否收到声音。",
    awaiting_transcript: `音频已转发，${Math.floor(h.last_transcript_age_ms / 1000)} 秒未收到新原文；正在等待识别服务返回文本。`,
  };
  return labels[recognitionStatusCode(h)];
}
