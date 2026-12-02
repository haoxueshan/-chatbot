import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

export function useSubtitleFullscreen(workspace: RefObject<HTMLElement>, restore: () => void) {
  type Mode = "pending" | "native" | "css";
  const [mode, setMode] = useState<Mode | null>(null);
  const current = useRef<Mode | null>(null);
  const generation = useRef(0);
  const restoreRef = useRef(restore);
  restoreRef.current = restore;
  const set = useCallback((next: Mode | null) => {
    current.current = next;
    setMode(next);
  }, []);
  const close = useCallback(() => {
    if (!current.current) return;
    generation.current++;
    set(null);
    restoreRef.current();
    if (workspace.current && document.fullscreenElement === workspace.current) {
      void document.exitFullscreen().catch(() => {});
    }
  }, [set, workspace]);
  const enter = useCallback(() => {
    if (current.current || !workspace.current) return;
    const element = workspace.current;
    const token = ++generation.current;
    if (!element.requestFullscreen) {
      set("css");
      return;
    }
    set("pending");
    void element.requestFullscreen().then(() => {
      if (generation.current !== token) {
        if (document.fullscreenElement === element) void document.exitFullscreen().catch(() => {});
        return;
      }
      set(document.fullscreenElement === element ? "native" : "css");
    }).catch(() => {
      if (generation.current === token) set("css");
    });
  }, [set, workspace]);

  useEffect(() => {
    const element = workspace.current;
    const onChange = () => {
      if (element && document.fullscreenElement === element && current.current) set("native");
      else if (current.current === "native") close();
    };
    const onError = () => {
      if (current.current === "pending") set("css");
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && (current.current === "css" || current.current === "pending") && !event.defaultPrevented) close();
    };
    document.addEventListener("fullscreenchange", onChange);
    document.addEventListener("fullscreenerror", onError);
    document.addEventListener("keydown", onKey);
    return () => {
      generation.current++;
      current.current = null;
      document.removeEventListener("fullscreenchange", onChange);
      document.removeEventListener("fullscreenerror", onError);
      document.removeEventListener("keydown", onKey);
      if (element && document.fullscreenElement === element) void document.exitFullscreen().catch(() => {});
    };
  }, [close, set, workspace]);
  return { mode, enter, close };
}
