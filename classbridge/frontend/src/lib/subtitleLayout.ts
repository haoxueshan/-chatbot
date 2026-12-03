import type { TargetLanguage } from "./translationLanguages";

export type SubtitlePanelId = "source" | `translation:${TargetLanguage}`;
export const subtitleLayouts = ["auto", "horizontal", "vertical", "grid", "tabs"] as const;
export type SubtitleLayout = typeof subtitleLayouts[number];
export type SubtitleDisplay = {
  source: boolean;
  hidden: TargetLanguage[];
  layout: SubtitleLayout;
  active: SubtitlePanelId;
  ratios: Record<string, number>;
  sync: boolean;
  follow?: boolean;
  reading: Partial<Record<SubtitlePanelId, { size?: number; time?: boolean }>>;
};
export type SubtitleGeometry = { layout: Exclude<SubtitleLayout, "auto">; columns: number };

export const subtitlePresets = ["source", "bilingual", "translation", "multilingual", "projection", "study", "chat"] as const;
export type SubtitlePreset = typeof subtitlePresets[number];

export function applySubtitlePreset(display: SubtitleDisplay, preset: SubtitlePreset, languages: TargetLanguage[],
                                    preferred?: TargetLanguage): SubtitleDisplay | null {
  const chosen = preferred && languages.includes(preferred) ? preferred : languages[0];
  if ((preset === "bilingual" || preset === "translation" || preset === "multilingual") && !chosen) return null;
  if (preset === "source") return { ...display, source: true, hidden: languages, active: "source" };
  if (preset === "bilingual") return { ...display, source: true, hidden: languages.filter(code => code !== chosen), layout: "auto", active: "source" };
  if (preset === "translation") {
    const selected = languages.filter(code => !display.hidden.includes(code));
    return { ...display, source: false, hidden: selected.length ? display.hidden : languages.filter(code => code !== chosen),
      active: `translation:${selected[0] ?? chosen!}` };
  }
  if (preset === "multilingual") return { ...display, source: true, hidden: [], layout: "auto" };
  if (preset === "projection") {
    const reading = { ...display.reading };
    for (const panel of ["source", ...languages.map(code => `translation:${code}`)] as SubtitlePanelId[]) {
      reading[panel] = { ...reading[panel], size: Math.max(32, reading[panel]?.size ?? 0) };
    }
    return { ...display, reading, source: display.source || languages.every(code => display.hidden.includes(code)) };
  }
  return { ...display, source: true };
}

export function subtitleGeometry(layout: SubtitleLayout, count: number, width: number, height: number): SubtitleGeometry {
  const tabs: SubtitleGeometry = { layout: "tabs", columns: 1 };
  const columns = Math.max(1, Math.floor(width / 215));
  if (count <= 1) return { layout: "horizontal", columns: 1 };
  if (layout === "tabs" || width < 440) return tabs;
  if (layout === "horizontal") return count <= columns ? { layout, columns: count } : tabs;
  if (layout === "vertical") return height >= count * 145 ? { layout, columns: 1 } : tabs;
  if (layout === "grid" || count >= 4) {
    const gridColumns = Math.min(columns, count === 4 ? 2 : 3, count);
    return height >= Math.ceil(count / gridColumns) * 145 ? { layout: "grid", columns: gridColumns } : tabs;
  }
  return count <= columns ? { layout: "horizontal", columns: count } : tabs;
}

export const displayDefaultsKey = "classbridge.subtitle-defaults.v1";
export type DisplayDefaults = { layout: SubtitleLayout; sync: boolean; follow: boolean; time: boolean; hidden: TargetLanguage[] };
export const initialDisplayDefaults: DisplayDefaults = { layout: "auto", sync: false, follow: true, time: true, hidden: [] };

export function readDisplayDefaults(): DisplayDefaults {
  try {
    const value = JSON.parse(localStorage.getItem(displayDefaultsKey) || "null");
    if (!value) return initialDisplayDefaults;
    return {
      layout: subtitleLayouts.includes(value.layout) ? value.layout : "auto",
      sync: value.sync === true, follow: value.follow !== false, time: value.time !== false,
      hidden: Array.isArray(value.hidden) ? value.hidden.filter((code: unknown) => typeof code === "string") : [],
    };
  } catch { return initialDisplayDefaults; }
}

export function readSubtitleDisplay(id: string, showSource: boolean, languages: TargetLanguage[] = []): SubtitleDisplay {
  const { layout, sync, follow, time, hidden } = readDisplayDefaults();
  const defaults: SubtitleDisplay = {
    source: showSource, hidden, layout, active: "source", ratios: {}, sync, follow,
    reading: Object.fromEntries(["source", ...languages.map(code => `translation:${code}`)].map(id => [id, { time }])),
  };
  try {
    const saved = JSON.parse(window.localStorage.getItem(`classbridge.subtitles.v1:${id}`) || "null");
    if (!saved || typeof saved !== "object") return defaults;
    return {
      ...defaults,
      source: typeof saved.source === "boolean" ? saved.source : showSource,
      layout: subtitleLayouts.includes(saved.layout) ? saved.layout : "auto",
      active: typeof saved.active === "string" ? saved.active : "source",
      hidden: Array.isArray(saved.hidden) ? saved.hidden.filter((code: unknown) => typeof code === "string") : [],
      sync: saved.sync === true,
      follow: typeof saved.follow === "boolean" ? saved.follow : defaults.follow,
      reading: saved.reading && typeof saved.reading === "object" ? saved.reading : {},
      ratios: saved.ratios && typeof saved.ratios === "object" ? saved.ratios : {},
    };
  } catch {
    return defaults;
  }
}
