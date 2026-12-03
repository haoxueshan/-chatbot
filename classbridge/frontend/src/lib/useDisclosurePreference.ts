import { useState } from "react";

export function useDisclosurePreference(section: "folders" | "recent" | "pinned") {
  const key = "classbridge.sidebar." + section + ".v1";
  const [expanded, setExpanded] = useState(() => {
    try { return window.localStorage.getItem(key) !== "closed"; }
    catch { return true; }
  });
  const toggle = () => {
    const next = !expanded;
    setExpanded(next);
    try { window.localStorage.setItem(key, next ? "open" : "closed"); }
    catch { /* The current view still works if storage is unavailable. */ }
  };
  return [expanded, toggle] as const;
}
