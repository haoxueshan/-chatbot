import { memo, type ReactNode } from "react";
import { Check } from "lucide-react";
import { useI18n } from "../i18n/I18nProvider";
import { formatTime } from "../lib/api";
import { translationDirection, type TargetLanguage } from "../lib/translationLanguages";
import type { Segment } from "../lib/types";

type Props = {
  segment: Segment;
  target: TargetLanguage;
  targetLabel: string;
  showOriginal: boolean;
  fontSize: number;
  speakerButton?: ReactNode;
  correctionButton?: ReactNode;
};

export const TranscriptSegment = memo(function TranscriptSegment({
  segment: s, target, targetLabel, showOriginal, fontSize, speakerButton, correctionButton,
}: Props) {
  const { t } = useI18n();
  return (
    <article className={`subtitle-segment ${!s.source_final ? "is-partial" : ""}`} id={`sentence-${s.sentence_id}`} data-timeline-key={`segment:${s.stream_id}:${s.sentence_id}`}>
      <div className="segment-meta">
        <span className="segment-time">
          {formatTime(s.start_ms)}<span>—</span>
          {s.end_time_state === "unknown" ? "?" : `${s.end_time_state === "provisional" ? "≈" : ""}${formatTime(s.end_ms)}`}
        </span>
        <span className="segment-status">
          {s.source_status === "interrupted" ? t("transcript.uncertain") : s.source_final ? (
            <><Check size={12} />{t("transcript.final")}</>
          ) : t("transcript.partial")}
        </span>
        {s.mode === "demo" && <span className="demo-mark">{t("transcript.demo")}</span>}
        <span className="revision">v{s.source_revision}</span>
        {speakerButton}
      </div>
      {(showOriginal || s.source_status === "interrupted") && (
        <p className="source-text" lang="und">
          {!s.source_final && s.stable_preview !== undefined ? <>
            <span className="stable-source-preview" title={t("transcript.stable")}>{s.stable_preview}</span>
            <span className="unstable-source-tail" title={t("transcript.unstable")}>{s.unstable_tail}</span>
          </> : s.text || t("transcript.wait")}
        </p>
      )}
      <p lang={target} dir={translationDirection(target)}
         className={`translation-text ${!s.translation_final ? "temporary" : ""}`} style={{ fontSize }}>
        {s.source_status === "interrupted" ? t("translation.unconfirmed") : s.translation ||
          (s.translation_status === "failed" ? t("translation.failed") : (
            <span className="translation-waiting">
              <span className="typing-dots">•••</span> {t("translation.wait", { language: targetLabel })}
            </span>
          ))}
      </p>
      {s.translation && s.translation_status === "failed" &&
        <small className="temporary-label" role="status">{t("translation.updateFailed")}</small>}
      {s.translation_final && <small className="translation-status">{t("translation.done", { language: targetLabel })}</small>}
      {s.translation && !s.translation_final && s.translation_status !== "failed" && (
        <small className="temporary-label">
          {s.source_final ? t("translation.temporary", { language: targetLabel }) :
            s.preview_source_text ? t("translation.preview") : t("translation.revisable")}
        </small>
      )}
      {correctionButton}
    </article>
  );
});
