import { useEffect, useState } from "react";
import { useI18n } from "../i18n/I18nProvider";
import { healthIsStale, recognitionStatusCode, type CaptureHealth } from "../lib/captureHealth";
import { finalizationLabel } from "../lib/captureLifecycle";
import { CaptureDiagnostics } from "./CaptureDiagnostics";

export function CaptureStatus({ health:h, observedAt, active, settling, flushing, browserBufferMs,
  translationDelayed, connected, browserBufferWarning }: {
  health:CaptureHealth; observedAt:number | null; active:boolean; settling:boolean; flushing:boolean;
  browserBufferMs:number; translationDelayed:boolean; connected:boolean; browserBufferWarning:boolean;
}) {
  const {t}=useI18n();
  const [now,setNow]=useState(Date.now);
  useEffect(()=>{
    if (!active && !settling)return;
    const timer=setInterval(()=>setNow(Date.now()),1000);
    return ()=>clearInterval(timer);
  },[active,settling]);
  const stale=(active || settling) && (!connected || healthIsStale(observedAt,now));
  const amount=h.outstanding_audio_ms, capacity=h.server_queue_max_ms;
  const valid=typeof amount === "number" && Number.isFinite(amount) && typeof capacity === "number" && capacity>0;
  const limit=h.first_failure_details?.limit_reason ?? h.first_failure_code;
  const known=["audio_duration_limit","session_memory_limit","process_memory_limit","archive_duration_limit",
    "upstream_send_timeout","source_storage_failed"] as const;
  const failure=known.find(v=>v===limit);
  const reasonKeys={unknown:"diagnostics.reason.unknown",upstream_send_slow:"diagnostics.reason.upstream_send_slow",
    result_consumer_backlog:"diagnostics.reason.result_consumer_backlog",database_contention:"diagnostics.reason.database_contention",
    event_loop_delay:"diagnostics.reason.event_loop_delay",archive_backlog:"diagnostics.reason.archive_backlog",
    processing_backlog:"diagnostics.reason.processing_backlog"} as const;
  return <section className="info-box capture-health" data-pressure={h.pressure_state}>
    <p role="status">{settling ? flushing ? t("capture.flushing") : t(`diagnostics.phase.${finalizationLabel(h)}` as "diagnostics.phase.PENDING") :
      !active ? t("diagnostics.stopped") : stale ? t("diagnostics.stale") : browserBufferWarning ? t("diagnostics.browserDelay") :
      t(`diagnostics.${recognitionStatusCode(h)}`,{seconds:Math.floor(h.last_transcript_age_ms/1000)})}</p>
    {settling && stale && <p className="tiny">{t("diagnostics.stale")}</p>}
    <p>{t("diagnostics.backlog")}: {valid ? `${(amount/1000).toFixed(1)} / ${(capacity/1000).toFixed(1)} s` : t("diagnostics.unknown")}</p>
    {valid && <progress aria-label={t("diagnostics.backlog")} value={amount} max={capacity} />}
    {h.estimated_time_to_overflow_ms != null && <p>{t("diagnostics.capacitySoon")}</p>}
    {h.first_failure_code && <p role="alert">{t(`diagnostics.error.${failure ?? "generic"}`)}</p>}
    <p className="tiny">{t(h.archive_state === "SAVED" ? "diagnostics.savedAudio" : h.archive_state === "FAILED" ? "diagnostics.failedAudio" :
      h.archive_state === "WRITING" || h.archive_state === "COMMITTING" ? "diagnostics.savingAudio" : h.archive_state === "DISABLED" ? "diagnostics.noAudio" : "diagnostics.unknown")}</p>
    {(active || settling) && <p className="tiny">{t(translationDelayed ? "diagnostics.translationDelayed" : "diagnostics.translationRunning")}</p>}
    {h.pressure_state && h.pressure_state !== "NORMAL" && <p className="tiny">{t("diagnostics.pressureReason")}: {
      (h.pressure_reason ?? ["unknown"]).map(r=>t(reasonKeys[r as keyof typeof reasonKeys] ?? reasonKeys.unknown)).join(" / ")}</p>}
    <CaptureDiagnostics health={h} observedAt={observedAt} browserBufferMs={browserBufferMs}/>
  </section>;
}
