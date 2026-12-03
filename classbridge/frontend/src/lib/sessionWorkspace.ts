import type { Session } from "./types";

export const initialSessionFilters = {
  kind: "", mode: "", status: "", language: "", audio: "", sort: "newest", date: "", from: "", until: "",
};
export type SessionFilters = typeof initialSessionFilters;
export type SessionNavigation = { recent: Session[]; pinned: Session[] };
export type SessionPage = {
  items: Session[]; total: number; real: number; captured_ms: number; next_offset: number | null;
};

export function sessionListQuery(filters: SessionFilters, search: string, folder: string, offset = 0, now = new Date()) {
  const params = new URLSearchParams({ view: "workspace", offset: String(offset), sort: filters.sort });
  if (search.trim()) params.set("q", search.trim());
  if (folder === "unfiled") params.set("unfiled", "true");
  else if (folder) params.set("folder_id", folder);
  for (const key of ["kind", "mode", "status", "language", "audio"] as const) {
    if (filters[key]) params.set(key, filters[key]);
  }
  const from = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const before = new Date(from);
  before.setDate(before.getDate() + 1);
  switch (filters.date) {
    case "week":
      from.setDate(from.getDate() - ((from.getDay() + 6) % 7));
      before.setTime(from.getTime());
      before.setDate(before.getDate() + 7);
      break;
    case "month":
      from.setDate(1);
      before.setTime(from.getTime());
      before.setMonth(before.getMonth() + 1);
      break;
    case "custom": {
      if (filters.from) params.set("created_from", new Date(filters.from + "T00:00:00").toISOString());
      if (filters.until) {
        const last = new Date(filters.until + "T00:00:00");
        last.setDate(last.getDate() + 1);
        params.set("created_before", last.toISOString());
      }
      return params;
    }
    case "today": break;
    default: return params;
  }
  params.set("created_from", from.toISOString());
  params.set("created_before", before.toISOString());
  return params;
}
