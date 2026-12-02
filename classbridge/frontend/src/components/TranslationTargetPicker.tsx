import { useState } from "react";
import { useI18n } from "../i18n/I18nProvider";
import { translationLanguages, translationLanguageLabel, type TargetLanguage } from "../lib/translationLanguages";

export function TranslationTargetPicker({ value, disabled, change }: {
  value: TargetLanguage[];
  disabled?: boolean;
  change: (languages: TargetLanguage[]) => void | Promise<void>;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<TargetLanguage[]>([]);
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const codes = (Object.keys(translationLanguages) as TargetLanguage[]).filter(
    code => `${code} ${translationLanguageLabel(code)} ${translationLanguages[code].mt_name}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
  );
  return <div className="translation-target-picker">
    <button type="button" className="secondary" aria-expanded={open} disabled={disabled || saving}
      title={value.map(translationLanguageLabel).join(" / ")}
      onClick={() => { setOpen(!open); setDraft(value); setQuery(""); setFailed(false); }}>
      {t("subtitles.targets")} · {value.length > 2 ? t("subtitles.selectedCount", { count: value.length }) :
        value.length ? value.map(translationLanguageLabel).join(" / ") : t("subtitles.none")}
    </button>
    {open && <div className="translation-target-options" onKeyDown={event => {
      if (event.key === "Escape" && !saving) { event.stopPropagation(); setOpen(false); }
      if (event.key === "Enter" && event.target instanceof HTMLInputElement) event.preventDefault();
    }}>
      <input type="search" aria-label={t("subtitles.search")} placeholder={t("subtitles.search")} value={query} onChange={event => setQuery(event.target.value)}/>
      <div className="translation-target-choices">
        {codes.map(code => <label key={code}><input type="checkbox" disabled={disabled || saving} checked={draft.includes(code)}
          onChange={() => setDraft(draft.includes(code) ? draft.filter(item => item !== code) : [...draft, code])}/>
          {translationLanguageLabel(code)}
        </label>)}
      </div>
      <div className="translation-target-actions">
        <button type="button" className="text-button" disabled={disabled || saving} onClick={() => setDraft([])}>{t("subtitles.clear")}</button>
        <button type="button" className="secondary" disabled={disabled || saving} onClick={async () => {
          setSaving(true);
          setFailed(false);
          try { await change(draft); setOpen(false); }
          catch { setFailed(true); }
          finally { setSaving(false); }
        }}>{t("subtitles.apply", { count: draft.length })}</button>
      </div>
      {draft.length > 1 && <small>{t("subtitles.cost")}</small>}
      {failed && <p role="alert">{t("common.error")}</p>}
    </div>}
  </div>;
}
