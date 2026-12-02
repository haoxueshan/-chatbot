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
  reading: Partial<Record<SubtitlePanelId, { size?: number; time?: boolean }>>;
};
export type SubtitleGeometry = { layout: Exclude<SubtitleLayout, "auto">; columns: number };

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

export function readSubtitleDisplay(id: string, showSource: boolean): SubtitleDisplay {
  const defaults: SubtitleDisplay = { source: showSource, hidden: [], layout: "auto", active: "source", ratios: {}, sync: false, reading: {} };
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
      reading: saved.reading && typeof saved.reading === "object" ? saved.reading : {},
      ratios: saved.ratios && typeof saved.ratios === "object" ? saved.ratios : {},
    };
  } catch {
    return defaults;
  }
}
