import { memo, type ReactNode } from "react";
import { Ellipsis } from "lucide-react";
import { useI18n } from "../i18n/I18nProvider";
import { formatTime } from "../lib/api";
import { translationDirection, translationLanguageLabel, type TargetLanguage } from "../lib/translationLanguages";
import type { Segment } from "../lib/types";

type Props = {
  segment: Segment;
  language?: TargetLanguage;
  fontSize: number;
  highlighted?: boolean;
  showTime?: boolean;
  detailsOpen?: boolean;
  onDetailsToggle?: (open: boolean) => void;
  actions?: ReactNode;
};

export const TranscriptSegment = memo(function TranscriptSegment({
  segment: s, language, fontSize, highlighted, showTime = true, detailsOpen, onDetailsToggle, actions,
}: Props) {
  const { t } = useI18n();
  const lane = language ? s.translations?.[language] : undefined;
  const translated = lane?.status === "final";
  const sourceStatus = t(s.source_status === "interrupted" ? "transcript.uncertain" : s.source_final ? "transcript.final" : "transcript.partial");
  const targetStatus = language && t(translated ? "translation.done" : lane?.status === "failed" ? "translation.failed" :
    lane?.status === "translating" ? "translation.running" : "translation.wait", { language: translationLanguageLabel(language) });
  return (
    <article className={`subtitle-segment${!s.source_final ? " is-partial" : ""}${highlighted ? " highlight-source" : ""}`}
      id={language ? undefined : `sentence-${s.sentence_id}`} data-timeline-key={`segment:${s.stream_id}:${s.sentence_id}`}>
      <div className="segment-meta">
        {showTime && <span className="segment-time">
          {formatTime(s.start_ms)}<span>—</span>
          {s.end_time_state === "unknown" ? "?" : `${s.end_time_state === "provisional" ? "≈" : ""}${formatTime(s.end_ms)}`}
        </span>}
        {!language && (!s.source_final || s.source_status === "interrupted") && <span className="segment-status">{sourceStatus}</span>}
        <details className="segment-details" open={detailsOpen} onToggle={event => onDetailsToggle?.(event.currentTarget.open)}>
          <summary aria-label={t("transcript.details", { time: formatTime(s.start_ms) })}>
            <Ellipsis size={16} aria-hidden="true"/>
          </summary>
          <div className="segment-detail-content">
            <dl>
              <div><dt>{t("transcript.sourceStatus")}</dt><dd>{sourceStatus} · v{s.source_revision}</dd></div>
              {language && <div><dt>{t("transcript.translationStatus")}</dt><dd>{targetStatus}
                {lane && lane.translation_revision > 0 && ` · v${lane.translation_revision}`}
                {lane?.error && ` · ${lane.error}`}
              </dd></div>}
            </dl>
            {s.mode === "demo" && <span className="demo-mark">{t("transcript.demo")}</span>}
            {actions}
          </div>
        </details>
      </div>
      {language ? <p lang={language} dir={translationDirection(language)} className={translated ? "translation-text" : "translation-status"}
        style={translated ? { fontSize } : undefined}>{translated ? lane.text : targetStatus}</p>
        : <p className="source-text" lang="und" style={{ fontSize }}>{s.text || t("transcript.wait")}</p>}
    </article>
  );
});
