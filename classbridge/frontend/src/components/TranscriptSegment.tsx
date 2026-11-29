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
          {s.text || t("transcript.wait")}
        </p>
      )}
      {s.source_final && (
        <p lang={target} dir={translationDirection(target)} className="translation-text" style={{ fontSize }}>
          {s.translation_final ? s.translation : s.translation_status === "failed" ? t("translation.failed") :
            t(s.translation_status === "translating" ? "translation.running" : "translation.wait", { language: targetLabel })}
        </p>
      )}
      {s.translation_final && <small className="translation-status">{t("translation.done", { language: targetLabel })}</small>}
      {correctionButton}
    </article>
  );
});
