import { useState } from "react";
import { useI18n } from "../i18n/I18nProvider";
import { diagnosticReport, type CaptureHealth } from "../lib/captureHealth";
import { finalizationLabel } from "../lib/captureLifecycle";

export function ASRFinalizationNotice({ health: h, retryHint = false }: {
  health: CaptureHealth; retryHint?: boolean;
}) {
  const { t } = useI18n();
  if (h.asr_finalization_code !== "asr_final_missing") return null;
  const matched = h.asr_empty_final_unconfirmed_sentences ?? 0;
  const empty = h.empty_final_events ?? 0;
  return <p role="status">
    {t("diagnostics.asrFinalMissing", { count: h.asr_unconfirmed_sentences ?? 0 })}
    {matched > 0 ? ` ${t("diagnostics.asrEmptyFinalMatched", { count: matched })}` :
      empty > 0 ? ` ${t("diagnostics.asrEmptyFinalEvents", { count: empty })}` : null}
    {retryHint && ` ${t("diagnostics.asrRetryInputLanguage")}`}
  </p>;
}

export function CaptureDiagnostics({ health: h, observedAt, browserBufferMs, showFinalization = true }: {
  health: CaptureHealth; observedAt: number | null; browserBufferMs: number | null;
  showFinalization?: boolean;
}) {
  const { t } = useI18n();
  const [copyState,setCopyState] = useState<"idle" | "copied" | "manual">("idle");
  const [manual,setManual] = useState("");
  const unknown=t("diagnostics.unknown");
  const n=(v: number | null | undefined, unit="ms") =>
    typeof v === "number" && Number.isFinite(v) ? `${Math.round(v*10)/10} ${unit}` : unknown;
  const report=() => JSON.stringify(diagnosticReport(h,observedAt),null,2);
  const copy=async () => {
    const text=report();
    try { await navigator.clipboard.writeText(text); setCopyState("copied");setManual(""); }
    catch { setManual(text);setCopyState("manual"); }
  };
  const vad=h.effective_vad;
  const hint = h.effective_language_hints === undefined ? unknown : h.effective_language_hints.join(" / ") || t("settings.asrAuto");
  const hintSource = h.effective_language_hints_source === "model" ? t("diagnostics.asrHintsModel") :
    h.effective_language_hints_source === "user" ? t("diagnostics.asrHintsUser") : null;
  const rows = [
    [t("sessionDetails.currentModel"), h.asr_model ? `${h.asr_provider ?? unknown} / ${h.asr_model}` : unknown],
    [t("settings.asrLanguage"), hintSource ? `${hint} · ${hintSource}` : hint],
    [t("diagnostics.asrFinalCounts"), [h.asr_final_validated ?? h.asr_final_received, h.asr_final_consumed, h.asr_final_committed,
      h.empty_final_events, h.asr_final_rejected].map(value => n(value, "").trim()).join(" / ")],
    ["VAD", vad ? [vad.vad_model,vad.max_sentence_silence,vad.multi_threshold_mode_enabled,vad.speech_noise_threshold]
      .map(v=>v == null ? unknown : String(v)).join(" / ") : unknown],
    [t("diagnostics.receiveRate"),n(h.receive_bytes_per_second_5s,"B/s")],
    [t("diagnostics.acceptRate"),n(h.accept_bytes_per_second_5s,"B/s")],
    [t("diagnostics.sendRate"),n(h.send_bytes_per_second_5s,"B/s")],
    [t("diagnostics.capacity"),n(h.server_queue_max_ms)],
    [t("diagnostics.growth"),n(h.backlog_growth_ms_per_second,"ms/s")],
    [t("diagnostics.browserBuffer"),n(browserBufferMs)],
    [t("diagnostics.queueOnly"),n(h.queued_audio_ms)],
    [t("diagnostics.batch"),n(h.batch_pending_pcm_bytes == null ? null : h.batch_pending_pcm_bytes/32)],
    [t("diagnostics.inflight"),n(h.upstream_inflight_pcm_bytes == null ? null : h.upstream_inflight_pcm_bytes/32)],
    [t("diagnostics.sendWait"),n(h.current_send_wait_ms)],
    [t("diagnostics.archiveQueue"),`${n(h.archive_queue_ms)} / ${n(h.archive_queue_max_ms)}`],
    [t("diagnostics.resultQueue"),n(h.asr_result_queue_size,"")],
    [t("diagnostics.coalesced"),n(h.asr_partial_coalesced,"")],
    [t("diagnostics.resultWait"),n(h.asr_result_queue_wait_p95_ms)],
    [t("diagnostics.resultBlocked"),n(h.asr_result_queue_blocked_ms)],
    [t("diagnostics.consumer"),n(h.asr_result_consume_p95_ms)],
    [t("diagnostics.database"),n(h.source_lookup_p95_ms)],
    [t("sessionExtra.translate"), [
      [t("sessionExtra.pendingTask"), h.translation_pending_tasks],
      [t("sessionExtra.running"), h.translation_running_tasks],
      [t("sessionExtra.completed"), h.translation_completed_tasks],
      [t("sessionExtra.failed"), h.translation_failed_tasks],
    ].map(([label, value]) => `${label} ${typeof value === "number" ? value : unknown}`).join(" / ")],
    [t("diagnostics.eventLoop"),n(h.event_loop_lag_p95_ms)],
    [t("diagnostics.eta"),n(h.estimated_time_to_overflow_ms)],
    [t("diagnostics.firstFailure"),h.first_failure_details?.limit_reasons?.join(" / ") || h.first_failure_code || unknown],
    [t("diagnostics.storageFailure"),h.storage_failure_details?.code || unknown],
    [t("diagnostics.phase"),(h.finalization_active?.length ? h.finalization_active : [finalizationLabel(h)])
      .map(phase=>t(`diagnostics.phase.${phase}` as "diagnostics.phase.PENDING")).join(" / ")],
  ];
  return <details className="capture-diagnostics">
    <summary>{t("diagnostics.advanced")}</summary>
    {showFinalization && <ASRFinalizationNotice health={h}/>}
    <dl>{rows.map(([label,value])=><div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    <p className="tiny muted">{t("diagnostics.levelHint")}</p>
    <button className="secondary" onClick={()=>void copy()}>{t("diagnostics.copy")}</button>
    {copyState === "copied" && <p role="status">{t("diagnostics.copied")}</p>}
    {copyState === "manual" && <label>{t("diagnostics.manualCopy")}
      <textarea readOnly value={manual} onFocus={e=>e.currentTarget.select()} rows={8} />
    </label>}
  </details>;
}
