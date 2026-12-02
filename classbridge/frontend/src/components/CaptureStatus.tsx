import { useEffect, useState } from "react";
import { AlertTriangle, ChevronDown } from "lucide-react";
import { useI18n } from "../i18n/I18nProvider";
import { healthIsStale, recognitionStatusCode, type CaptureHealth } from "../lib/captureHealth";
import { finalizationLabel } from "../lib/captureLifecycle";
import { ASRFinalizationNotice, CaptureDiagnostics } from "./CaptureDiagnostics";
import type { BridgeEvent } from "../lib/types";

export function CaptureStatus({ health:h, observedAt, active, preparing, settling, flushing, browserBufferMs,
  translationDelayed, connected, browserBufferWarning, queue, history }: {
  health?:CaptureHealth; observedAt:number | null; active:boolean; preparing:boolean; settling:boolean; flushing:boolean;
  browserBufferMs:number; translationDelayed:boolean; connected:boolean; browserBufferWarning:boolean;
  queue:number; history?: BridgeEvent[];
}) {
  const {t}=useI18n();
  const [now,setNow]=useState(Date.now);
  useEffect(()=>{
    if (!active && !settling)return;
    const timer=setInterval(()=>setNow(Date.now()),1000);
    return ()=>clearInterval(timer);
  },[active,settling]);
  const stale=!preparing && (active || settling) && (!connected || (h && healthIsStale(observedAt,now)));
  const amount=h?.outstanding_audio_ms, capacity=h?.server_queue_max_ms;
  const valid=typeof amount === "number" && Number.isFinite(amount) && typeof capacity === "number" && capacity>0;
  const limit=h?.first_failure_details?.limit_reason ?? h?.first_failure_code;
  const known=["audio_duration_limit","session_memory_limit","process_memory_limit","archive_duration_limit",
    "upstream_send_timeout","source_storage_failed"] as const;
  const failure=known.find(v=>v===limit);
  const reasonKeys={unknown:"diagnostics.reason.unknown",upstream_send_slow:"diagnostics.reason.upstream_send_slow",
    result_consumer_backlog:"diagnostics.reason.result_consumer_backlog",database_contention:"diagnostics.reason.database_contention",
    event_loop_delay:"diagnostics.reason.event_loop_delay",archive_backlog:"diagnostics.reason.archive_backlog",
    processing_backlog:"diagnostics.reason.processing_backlog"} as const;
  const recognition = active && h ? recognitionStatusCode(h) : null;
  const recognitionLabel = recognition && h ? t(`diagnostics.${recognition}`, {seconds:Math.floor(h.last_transcript_age_ms/1000)}) : null;
  const status = preparing ? t("capture.preparingShort") : settling
    ? flushing ? t("capture.flushing") : t(`diagnostics.phase.${finalizationLabel(h)}` as "diagnostics.phase.PENDING")
    : active ? t("capture.recording") : t("diagnostics.stopped");
  const warnings = [
    h?.first_failure_code ? t(`diagnostics.error.${failure ?? "generic"}`) : null,
    stale ? t("diagnostics.stale") : null,
    active && browserBufferWarning ? t("diagnostics.browserDelay") : null,
    recognition && !["streaming", "quiet", "awaiting_transcript", "stopped"].includes(recognition) && !stale ? recognitionLabel : null,
    h?.estimated_time_to_overflow_ms != null ? t("diagnostics.capacitySoon") : null,
    h?.archive_state === "FAILED" ? t("diagnostics.failedAudio") : null,
    !active && !settling && h?.asr_finalization_code === "asr_final_missing" ? t("diagnostics.unconfirmedShort") : null,
    (active || settling) && translationDelayed ? t("diagnostics.translationDelayed") : null,
    h?.pressure_state && !["NORMAL", "BUFFERING"].includes(h.pressure_state) ? t("diagnostics.pressureShort") : null,
  ].filter(Boolean);
  return <details className="info-box capture-health capture-disclosure" data-pressure={h?.pressure_state}>
    <summary className="capture-disclosure-heading">
      <span role="status">{status}</span>
      {!!warnings.length && <span className="capture-warning" role="alert"><AlertTriangle size={14} aria-hidden="true"/>{warnings.join(" · ")}</span>}
      <ChevronDown className="disclosure-chevron" size={15} aria-hidden="true"/>
      <span className="sr-only">{t("diagnostics.title")}</span>
    </summary>
    <div className="capture-disclosure-body">
      <p>{t("capture.queue", { count: queue })}</p>
      {preparing && <p>{t("capture.preparing")}</p>}
      {settling && <p>{t("diagnostics.finalizingHint")}</p>}
      {recognitionLabel && <p>{recognitionLabel}</p>}
      {h && <>
        <p>{t("diagnostics.backlog")}: {valid ? `${(amount/1000).toFixed(1)} / ${(capacity/1000).toFixed(1)} s` : t("diagnostics.unknown")}</p>
        {valid && <progress aria-label={t("diagnostics.backlog")} value={amount} max={capacity} />}
        <p className="tiny">{t(h.archive_state === "SAVED" ? "diagnostics.savedAudio" : h.archive_state === "FAILED" ? "diagnostics.failedAudio" :
          h.archive_state === "WRITING" || h.archive_state === "COMMITTING" ? "diagnostics.savingAudio" : h.archive_state === "DISABLED" ? "diagnostics.noAudio" : "diagnostics.unknown")}</p>
        {h.pressure_state && h.pressure_state !== "NORMAL" && <p className="tiny">{t("diagnostics.pressureReason")}: {
          (h.pressure_reason ?? ["unknown"]).map(r=>t(reasonKeys[r as keyof typeof reasonKeys] ?? reasonKeys.unknown)).join(" / ")}</p>}
        {!active && !settling && <ASRFinalizationNotice health={h} retryHint/>}
        <CaptureDiagnostics health={h} observedAt={observedAt} browserBufferMs={browserBufferMs} showFinalization={false}/>
      </>}
      {!!history?.length && <details className="capture-history">
        <summary>{t("diagnostics.history")}</summary>
        {history.slice(0,10).map(item => item.diagnostics && <details key={item.event_id}>
          <summary>{item.diagnostic_saved_at} · {item.diagnostics.asr_model ?? t("diagnostics.unknown")}</summary>
          <CaptureDiagnostics health={item.diagnostics} observedAt={null} browserBufferMs={null}/>
        </details>)}
      </details>}
    </div>
  </details>;
}
