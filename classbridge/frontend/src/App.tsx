import { initialSessionFilters, sessionListQuery, type SessionNavigation, type SessionPage } from "./lib/sessionWorkspace";
import { sessionTargetLanguages, type TargetLanguage } from "./lib/translationLanguages";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { LoaderCircle, WifiOff } from "lucide-react";
import { Login } from "./components/Login";
import { AccountSettings } from "./components/AccountSettings";
import { ResponsiveSidebar, Titlebar, Toast } from "./components/Shell";
import { Home, NewSession } from "./components/Home";
import { SessionView } from "./components/SessionView";
import { DeferredView } from "./components/DeferredView";
import { ApiError, post, request, requestWithTimeout } from "./lib/api";
import type { Mode, Page, Preferences, Session, SessionFolder, User } from "./lib/types";
import { FolderManager } from "./components/SessionFolders";
import { I18nProvider, useI18n } from "./i18n/I18nProvider";
import type { TranslationKey } from "./i18n";

const loadLibrary = () => import("./components/Library").then(module => module.Library);
const loadSettings = () => import("./components/Settings").then(module => module.Settings);
type WorkspaceResource = "list" | "folders" | "nav";

const defaultPreferences: Preferences = {
  ui_language: "zh-CN",
  asr_language_mode: "auto",
  theme: "light",
  subtitle_size: 24,
  show_original: true,
  retain_audio: false,
  audio_retention_days: 7,
  terms: [],
};
export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const preferenceRead = useRef<{ userId?: string; pending: Promise<Preferences> }>();
  const loadPreferences = useCallback(() => {
    if (preferenceRead.current?.userId === user?.id && preferenceRead.current) return preferenceRead.current.pending;
    const pending = request<Preferences>("/settings");
    const read = { userId: user?.id, pending };
    preferenceRead.current = read;
    const release = () => { if (preferenceRead.current === read) preferenceRead.current = undefined; };
    void pending.then(release, release);
    return pending;
  }, [user?.id]);
  return <I18nProvider userId={user?.must_change_password ? undefined : user?.id} loadPreferences={loadPreferences}>
    <Workspace user={user} setUser={setUser} loadPreferences={loadPreferences}/>
  </I18nProvider>;
}
function Workspace({ user, setUser, loadPreferences }: {
  user: User | null; setUser: (user: User | null) => void; loadPreferences: () => Promise<Preferences>;
}) {
  const { t } = useI18n();
  const [authLoading, setAuthLoading] = useState(true),
    [page, setPage] = useState<Page>("home"),
    [sessions, setSessions] = useState<Session[]>([]),
    [session, setSession] = useState<Session | null>(null),
    [preferences, setPreferences] = useState(defaultPreferences),
    [search, setSearch] = useState(""),
    [toast, setToast] = useState(""),
    [newKind, setNewKind] = useState<string | null>(null),
    [active, setActive] = useState(false),
    [loading, setLoading] = useState(false),
    [navigationOpen, setNavigationOpen] = useState(false),
    [collapsed, setCollapsed] = useState(() => {
      try { return localStorage.getItem("classbridge.sidebar.collapsed") === "true"; }
      catch { return false; }
    }),
    [online, setOnline] = useState(navigator.onLine);
  const [folders, setFolders] = useState<SessionFolder[]>([]);
  const [accountOpen, setAccountOpen] = useState(false);
  const [folder, setFolder] = useState("");
  const [folderManager, setFolderManager] = useState(false);
  const [moving, setMoving] = useState(false);
  const [filters, setFilters] = useState(initialSessionFilters);
  const [navigation, setNavigation] = useState<SessionNavigation>({ recent: [], pinned: [] });
  const workspaceRows = useRef({ sessions, navigation });
  workspaceRows.current = { sessions, navigation };
  const [summary, setSummary] = useState<SessionPage | null>(null);
  const [listState, setListState] = useState<"idle" | "loading" | "refreshing" | "more" | "error" | "error-more">("loading");
  const [syncFailed, setSyncFailed] = useState<WorkspaceResource[]>([]);
  const accountVersion = useRef(0);
  const loadedList = useRef({ key: "", size: 0 });
  const invalidList = useRef(false);
  const deleting = useRef(new Set<string>());
  const managing = useRef(new Map<string, object>());
  const scrollAnchor = useRef<{ key: string; candidates: { id: string; top: number }[] }>();
  const captureAnchor = useCallback(() => {
    const area = document.querySelector(".home.page-scroll");
    if (!area) return;
    const top = area.getBoundingClientRect().top;
    const rows = Array.from(area.querySelectorAll<HTMLElement>("[data-session-id]"));
    const index = rows.findIndex(row => row.getBoundingClientRect().bottom > top);
    if (index < 0) return;
    scrollAnchor.current = {
      key: loadedList.current.key,
      candidates: [...rows.slice(index), ...rows.slice(0, index).reverse()].map(row => ({
        id: row.dataset.sessionId!, top: row.getBoundingClientRect().top - top,
      })),
    };
  }, []);
  useLayoutEffect(() => {
    const anchor = scrollAnchor.current;
    scrollAnchor.current = undefined;
    const area = document.querySelector(".home.page-scroll");
    if (!anchor || !area || anchor.key !== loadedList.current.key) return;
    const rows = new Map(Array.from(area.querySelectorAll<HTMLElement>("[data-session-id]"))
      .map(row => [row.dataset.sessionId, row]));
    for (const candidate of anchor.candidates) {
      const row = rows.get(candidate.id);
      if (!row) continue;
      area.scrollTop += row.getBoundingClientRect().top - area.getBoundingClientRect().top - candidate.top;
      break;
    }
  }, [sessions]);
  const filterRef = useRef({ search, folder, filters });
  filterRef.current = { search, folder, filters };
  const listVersion = useRef(0);
  const listRequest = useRef<AbortController>();
  const pendingListKey = useRef<string>();
  const navigationListVersion = useRef(0);
  const loadNavigation = useCallback(async () => {
    const version = ++navigationListVersion.current;
    try {
      const result = await request<SessionNavigation | Session[]>("/sessions?view=navigation");
      if (version === navigationListVersion.current)
        setNavigation(Array.isArray(result) ? { recent: result.slice(0, 8), pinned: [] } : result);
    } catch (e) { if (version === navigationListVersion.current) throw e; }
  }, []);
  useEffect(() => {
    try { localStorage.setItem("classbridge.sidebar.collapsed", String(collapsed)); } catch { /* optional storage */ }
  }, [collapsed]);
  const folderVersion = useRef(0);
  const loadFolders = useCallback(async () => {
    const version = ++folderVersion.current;
    try {
      const rows = await request<SessionFolder[]>("/session-folders");
      if (version === folderVersion.current) setFolders(rows);
    } catch (error) {
      if (version === folderVersion.current) throw error;
    }
  }, []);
  const current = useRef<Session | null>(session);
  current.current = session;
  const activeRef = useRef(active);
  activeRef.current = active;
  const onActivity = useCallback((value: boolean) => {
    if (value) invalidList.current = true;
    setActive(value);
  }, []);
  const routeRef = useRef(false);
  // UI navigation may overlap HTTP reads; only the latest route owns the view.
  const navigationVersion = useRef(0);
  const opening = useRef<{ id: string; version: number; controller: AbortController }>();
  const notify = useCallback((message: string) => setToast(message), []);
  const loadSessions = useCallback(async (offset = 0, preserve = false, reportFailure = false) => {
    const version = ++listVersion.current;
    listRequest.current?.abort();
    const controller = new AbortController();
    listRequest.current = controller;
    const { search, folder, filters } = filterRef.current;
    const key = sessionListQuery(filters, search, folder).toString();
    pendingListKey.current = key;
    const retained = loadedList.current.key === key ? loadedList.current.size : 0;
    const wanted = preserve || invalidList.current ? Math.max(40, retained) : 40;
    if (invalidList.current) offset = 0;
    setListState(offset ? "more" : preserve && retained ? "refreshing" : "loading");
    try {
      let result: SessionPage;
      const items = new Map<string, Session>();
      let cursor = offset;
      do {
        const params = new URLSearchParams(key);
        params.set("offset", String(cursor));
        if (wanted > 40 && !offset) params.set("limit", String(Math.min(100, wanted - cursor)));
        const response = await request<SessionPage | Session[]>(`/sessions?${params}`, { signal: controller.signal });
        if (version !== listVersion.current) return;
        const latest = filterRef.current;
        if (key !== sessionListQuery(latest.filters, latest.search, latest.folder).toString()) return;
        result = Array.isArray(response) ? {
          items: response, total: response.length, real: response.filter(row => row.mode === "real").length,
          captured_ms: response.reduce((sum, row) => sum + (row.captured_ms ?? 0), 0), next_offset: null,
        } : response;
        for (const row of result.items) items.set(row.id, row);
        if (offset || result.next_offset === null || result.next_offset <= cursor || result.next_offset >= wanted) break;
        cursor = result.next_offset;
      } while (true);
      const rows = [...items.values()];
      if (preserve && loadedList.current.key === key) captureAnchor();
      loadedList.current = { key, size: offset + rows.length };
      invalidList.current = false;
      setSummary(result);
      setSessions(previous => offset ? [...previous, ...rows.filter(row => !previous.some(old => row.id === old.id))] : rows);
      setListState("idle");
    } catch (error) {
      if (controller.signal.aborted || version !== listVersion.current) return;
      setListState(offset ? "error-more" : "error");
      if (reportFailure) throw error;
    } finally {
      if (listRequest.current === controller) pendingListKey.current = undefined;
    }
  }, [captureAnchor]);
  const openSession = useCallback(
    async (id: string) => {
      if (activeRef.current && id !== current.current?.id) return;
      if (opening.current?.id === id && opening.current.version === navigationVersion.current) return;
      const version = ++navigationVersion.current;
      opening.current?.controller.abort();
      const controller = new AbortController();
      opening.current = { id, version, controller };
      setLoading(true);
      try {
        const value = await request<Session>(`/sessions/${id}?subtitle_protocol=2`, { signal: controller.signal });
        if (version !== navigationVersion.current) return;
        if (activeRef.current && id !== current.current?.id) return;
        current.current = value;
        setSession(value);
        setPage("session");
        if (location.hash !== `#session/${id}`) location.hash = `session/${id}`;
      } catch (e) {
        if (version !== navigationVersion.current) return;
        if (e instanceof ApiError && e.status === 404 && location.hash === `#session/${id}`) {
          history.replaceState(null, "", "#home");
          setPage("home");
          setSession(previous => previous?.id === id ? null : previous);
        }
        notify(e instanceof Error ? e.message : "会话不存在");
      } finally {
        if (opening.current?.version === version) opening.current = undefined;
        if (version === navigationVersion.current) setLoading(false);
      }
    },
    [notify],
  );
  const reads = useRef(new Map<string, AbortController>());
  const readOrder = useRef(0);
  const metadataOrder = useRef(0);
  useEffect(() => () => {
    for (const request of reads.current.values()) request.abort();
    reads.current.clear();
  }, [page, session?.id, user?.id]);
  const refreshSession = useCallback((statusOnly: boolean) => {
    const id = current.current?.id;
    const route = navigationVersion.current;
    const key = `${route}:${id}:${statusOnly}`;
    if (!id || reads.current.has(key)) return;
    const controller = new AbortController();
    reads.current.set(key, controller);
    const order = ++readOrder.current;
    void request<Session>(`/sessions/${id}${statusOnly ? "/status" : ""}?subtitle_protocol=2`, { signal: controller.signal })
      .then(value => {
        if (controller.signal.aborted || route !== navigationVersion.current || value.id !== id) return;
        const updateMetadata = order > metadataOrder.current;
        if (updateMetadata) metadataOrder.current = order;
        const previous = current.current;
        if (updateMetadata && previous?.id === id && (
          previous.status !== value.status || previous.captured_ms !== value.captured_ms ||
          previous.audio_status !== value.audio_status
        )) invalidList.current = true;
        const { segments, unconfirmed_segments, gaps, event_seq, cleared_seq, ...metadata } = value;
        setSession(previous => {
          if (previous?.id !== id) return previous;
          let next = previous;
          if (updateMetadata && (event_seq ?? 0) >= (previous.event_seq ?? 0)) {
            for (const name of Object.keys(metadata) as (keyof typeof metadata)[]) {
              const field = metadata[name];
              if (JSON.stringify(field) !== JSON.stringify(previous[name])) next = { ...next, [name]: field };
            }
          }
          if (!statusOnly && (event_seq ?? 0) >= (previous.event_seq ?? 0))
            next = { ...next, segments, unconfirmed_segments, gaps, event_seq, cleared_seq };
          return next;
        });
      })
      .catch(error => {
        if (controller.signal.aborted || route !== navigationVersion.current) return;
        if (!statusOnly) notify(error instanceof Error ? error.message : t("common.error"));
      })
      .finally(() => { if (reads.current.get(key) === controller) reads.current.delete(key); });
  }, [notify, t]);
  const refresh = useCallback(() => refreshSession(false), [refreshSession]);
  const refreshStatus = useCallback(() => refreshSession(true), [refreshSession]);
  const navigate = useCallback(
    (target: Page) => {
      if (activeRef.current) return;
      navigationVersion.current++;
      opening.current?.controller.abort();
      opening.current = undefined;
      setLoading(false);
      setPage(target);
      location.hash = target;
    },
    [],
  );
  const initialAuth = useRef<Promise<User>>();
  useEffect(() => {
    let disposed = false;
    initialAuth.current ??= request<User>("/auth/me");
    initialAuth.current
      .then(value => { if (!disposed) setUser(value); })
      .catch((e) => {
        if (!disposed && !(e instanceof ApiError && e.status === 401))
          notify("无法连接服务器，请确认 API 已启动");
      })
      .finally(() => { if (!disposed) setAuthLoading(false); });
    return () => { disposed = true; };
  }, [notify]);
  useEffect(() => {
    if (!user || user.must_change_password) {
      routeRef.current = false;
      return;
    }
    let cancelled = false;
    void loadNavigation().catch(e => notify(e.message));
    void loadFolders().catch(e => notify(e.message));
    void loadPreferences().then(p => {
      if (!cancelled) setPreferences({ ...defaultPreferences, ...p, terms: p.terms || [] });
    }).catch(e => { if (!cancelled) notify(e.message); });
    if (!routeRef.current) {
      routeRef.current = true;
      const route = location.hash.slice(1);
      if (route.startsWith("session/")) void openSession(route.slice(8));
      else if (["home", "settings", "library"].includes(route))
        setPage(route as Page);
    }
    return () => { cancelled = true; };
  }, [user, loadNavigation, loadFolders, loadPreferences, notify, openSession]);
  useEffect(() => {
    if (!user || user.must_change_password || page !== "home" || loading) return;
    const key = sessionListQuery(filters, search, folder).toString();
    const timer = setTimeout(() => {
      if (pendingListKey.current === key) return;
      if (invalidList.current || loadedList.current.key !== key)
        void loadSessions(0, loadedList.current.key === key);
      else setListState(state => state === "loading" ? "idle" : state);
    }, search ? 260 : 0);
    return () => clearTimeout(timer);
  }, [search, folder, filters, user, page, loading, loadSessions]);
  useEffect(() => {
    document.documentElement.dataset.theme = preferences.theme;
    document.documentElement.classList.toggle(
      "dark",
      preferences.theme === "dark",
    );
  }, [preferences.theme]);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const root = document.documentElement;
    let frame = 0;
    const update = () => {
      const input = document.activeElement?.closest(".chat-compose textarea");
      if (input && viewport.scale === 1 && viewport.height < window.innerHeight - 70)
        root.style.setProperty("--cb-visual-height", `${Math.round(viewport.height)}px`);
      else root.style.removeProperty("--cb-visual-height");
    };
    const schedule = () => { window.cancelAnimationFrame(frame); frame = window.requestAnimationFrame(update); };
    viewport.addEventListener("resize", schedule);
    document.addEventListener("focusin", schedule);
    document.addEventListener("focusout", schedule);
    return () => {
      window.cancelAnimationFrame(frame);
      viewport.removeEventListener("resize", schedule);
      document.removeEventListener("focusin", schedule);
      document.removeEventListener("focusout", schedule);
      root.style.removeProperty("--cb-visual-height");
    };
  }, []);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);
  useEffect(() => {
    if (!user || user.must_change_password) return;
    const handle = () => {
      if (activeRef.current) {
        if (current.current)
          history.replaceState(null, "", `#session/${current.current.id}`);
        return;
      }
      const hash = location.hash.slice(1);
      if (hash.startsWith("session/")) {
        if (page !== "session" || current.current?.id !== hash.slice(8))
          void openSession(hash.slice(8));
        else if (opening.current && opening.current.id !== hash.slice(8)) {
          navigationVersion.current++;
          opening.current.controller.abort();
          setLoading(false);
        }
      } else if (["home", "settings", "library"].includes(hash)) {
        navigationVersion.current++;
        opening.current?.controller.abort();
        opening.current = undefined;
        setLoading(false);
        setPage(hash as Page);
      }
    };
    window.addEventListener("hashchange", handle);
    return () => window.removeEventListener("hashchange", handle);
  }, [openSession, page, user]);
  const savePreferences = async (value: Partial<Preferences>) => {
    const { ui_language: _language, ...otherPreferences } = value;
    const next = await request<Preferences>("/settings", {
      method: "PATCH",
      body: JSON.stringify(otherPreferences),
    });
    setPreferences({ ...defaultPreferences, ...next });
  };
  const create = async (data: {
    title: string;
    kind: string;
    mode: Mode;
    retain_audio: boolean;
    target_language?: TargetLanguage;
    target_languages?: TargetLanguage[];
  }) => {
    const account = accountVersion.current;
    const result = await post<Session>(data.target_languages === undefined ? "/sessions" : "/sessions?subtitle_protocol=2", {
      ...data,
      folder_id: filterRef.current.folder && filterRef.current.folder !== "unfiled"
        ? filterRef.current.folder : null,
      retain_audio: data.mode === "demo" ? false : data.retain_audio,
    });
    if (account !== accountVersion.current) return;
    setNewKind(null);
    invalidList.current = true;
    void syncWorkspace({ list: false, folders: true });
    await openSession(result.id);
  };
  const endAccount = (message?: TranslationKey) => {
    accountVersion.current++;
    navigationVersion.current++;
    listVersion.current++;
    navigationListVersion.current++;
    listRequest.current?.abort();
    pendingListKey.current = undefined;
    folderVersion.current++;
    opening.current?.controller.abort();
    opening.current = undefined;
    deleting.current.clear();
    managing.current.clear();
    current.current = null;
    loadedList.current = { key: "", size: 0 };
    invalidList.current = false;
    setSyncFailed([]);
    setToast(message ? t(message) : "");
    setNewKind(null);
    setLoading(false);
    setMoving(false);
    setFilters(initialSessionFilters);
    setUser(null);
    setActive(false);
    setAccountOpen(false);
    setNavigationOpen(false);
    setPreferences(defaultPreferences);
    setFolders([]);
    setFolder("");
    setSearch("");
    setFolderManager(false);
    setSession(null);
    setSessions([]);
    setNavigation({ recent: [], pinned: [] });
    setSummary(null);
    setPage("home");
    location.hash = "home";
  };
  const logout = async () => {
    if (activeRef.current) return;
    try {
      await post("/auth/logout");
      endAccount();
    } catch (e) {
      notify(e instanceof Error ? e.message : "退出失败");
    }
  };
  const syncVersion = useRef({ list: 0, folders: 0, nav: 0 });
  const syncWorkspace = async ({ list = true, folders = false, nav = true } = {}) => {
    const account = accountVersion.current;
    if (list) invalidList.current = true;
    const requests: [WorkspaceResource, () => Promise<void>][] = [];
    if (list) requests.push(["list", () => loadSessions(0, true, true)]);
    if (nav) requests.push(["nav", loadNavigation]);
    if (folders) requests.push(["folders", loadFolders]);
    await Promise.allSettled(requests.map(async ([resource, load]) => {
      const version = ++syncVersion.current[resource];
      let failed = false;
      try { await load(); }
      catch { failed = true; }
      if (account !== accountVersion.current || version !== syncVersion.current[resource]) return;
      setSyncFailed(previous => failed ? [...new Set([...previous, resource])] : previous.filter(key => key !== resource));
    }));
  };
  const updateSessionRows = (update: (row: Session) => Session | null) => {
    const apply = (rows: Session[]) => rows.flatMap(row => update(row) ?? []);
    if (current.current) current.current = update(current.current);
    setSession(row => row ? update(row) : null);
    setSessions(apply);
    setNavigation(rows => ({ recent: apply(rows.recent), pinned: apply(rows.pinned) }));
  };
  const retireReads = (id: string, removed = false) => {
    for (const [key, controller] of reads.current) {
      if (key.split(":")[1] !== id) continue;
      controller.abort();
      reads.current.delete(key);
    }
    if (opening.current?.id === id) {
      navigationVersion.current++;
      opening.current.controller.abort();
      opening.current = undefined;
      setLoading(false);
      if (!removed) void openSession(id);
    }
  };
  const removeSession = async (id: string) => {
    if ((activeRef.current && current.current?.id === id) || deleting.current.has(id)) return;
    const account = accountVersion.current;
    const pending = deleting.current;
    pending.add(id);
    try {
      try {
        await requestWithTimeout(`/sessions/${id}`, { method: "DELETE" });
      } catch (error) {
        if (error instanceof ApiError && error.status < 500) throw error;
        if (account !== accountVersion.current) return;
        try {
          await requestWithTimeout(`/sessions/${id}/exists`);
        } catch (verification) {
          if (!(verification instanceof ApiError && verification.status === 404 && verification.code === "not_found"))
            throw new Error(t("workspace.removeUncertain"));
          // This endpoint returns not_found only for a session unavailable to the authenticated owner.
          if (account !== accountVersion.current) return;
          error = null;
        }
        if (error) throw new Error(t("workspace.removeUnconfirmed"));
      }
      if (account !== accountVersion.current) return;
      const { sessions, navigation } = workspaceRows.current;
      const visible = sessions.find(row => row.id === id);
      const query = filterRef.current;
      const inCurrentList = visible && loadedList.current.key === sessionListQuery(query.filters, query.search, query.folder).toString();
      const removed = visible ?? navigation.recent.find(row => row.id === id)
        ?? navigation.pinned.find(row => row.id === id) ?? (current.current?.id === id ? current.current : null);
      captureAnchor();
      retireReads(id, true);
      managing.current.delete(id);
      updateSessionRows(row => row.id === id ? null : row);
      if (inCurrentList) setSummary(value => value && ({
        ...value, total: Math.max(0, value.total - 1), real: Math.max(0, value.real - Number(visible.mode === "real")),
        captured_ms: Math.max(0, value.captured_ms - (visible.captured_ms ?? 0)), next_offset: null,
      }));
      if (removed?.folder_id) setFolders(rows => rows.map(row => row.id === removed.folder_id
        ? { ...row, session_count: Math.max(0, row.session_count - 1) } : row));
      if (location.hash === `#session/${id}`) {
        history.replaceState(null, "", "#home");
        setPage("home");
      }
      notify(t("workspace.removed"));
      void syncWorkspace({ folders: true });
    } finally {
      pending.delete(id);
    }
  };
  const manageSession = async (id: string, body: { title?: string; pinned?: boolean }) => {
    const account = accountVersion.current;
    const token = {};
    managing.current.set(id, token);
    try {
      const updated = await request<{ id: string; title: string; pinned: boolean }>(`/sessions/${id}`, {
        method: "PATCH", body: JSON.stringify(body),
      });
      if (account !== accountVersion.current || managing.current.get(id) !== token) return;
      const { sessions, navigation } = workspaceRows.current;
      const row = [current.current, ...sessions, ...navigation.recent, ...navigation.pinned].find(row => row?.id === id);
      retireReads(id);
      if (body.title !== undefined) {
        captureAnchor();
        updateSessionRows(row => row.id === id ? { ...row, title: updated.title } : row);
      }
      if (body.pinned !== undefined && row) setNavigation(old => ({
        ...old, pinned: updated.pinned ? [{ ...row, title: updated.title }, ...old.pinned.filter(item => item.id !== id)]
          : old.pinned.filter(item => item.id !== id),
      }));
      void syncWorkspace({ list: body.title !== undefined });
    } finally {
      if (managing.current.get(id) === token) managing.current.delete(id);
    }
  };
  const folderNavigation = {
    folders, selected: folder, disabled: active,
    select: (id: string) => {
      if (activeRef.current) return;
      if (id !== folder) {
        listVersion.current++;
        listRequest.current?.abort();
        pendingListKey.current = undefined;
        filterRef.current.folder = id;
        setListState("loading");
        setFolder(id);
      }
      if (page !== "home" || loading) navigate("home");
    },
    manage: () => { if (!activeRef.current) setFolderManager(true); },
  };
  const moveSessions = async (ids: string[], folderId: string): Promise<boolean> => {
    if (moving || activeRef.current || !ids.length) return false;
    const account = accountVersion.current;
    setMoving(true);
    try {
      await post("/session-folders/move-sessions", {
        session_ids: ids, folder_id: folderId || null,
      });
      if (account !== accountVersion.current) return false;
      applyMove(ids, folderId);
      return true;
    } catch (e) {
      if (account === accountVersion.current) notify(e instanceof Error ? e.message : "批量移动失败");
      return false;
    } finally { if (account === accountVersion.current) setMoving(false); }
  };
  const applyMove = (ids: string[], folderId: string) => {
    const matches = new Set(ids);
    const selected = filterRef.current.folder;
    const destination = folderId || "unfiled";
    const { sessions, navigation } = workspaceRows.current;
    const lookup = new Map([...navigation.pinned, ...navigation.recent, ...sessions].map(row => [row.id, row]));
    if (current.current) lookup.set(current.current.id, current.current);
    const deltas = new Map<string, number>();
    for (const id of ids) {
      const row = lookup.get(id);
      if (!row || (row.folder_id || "") === folderId) continue;
      if (row.folder_id) deltas.set(row.folder_id, (deltas.get(row.folder_id) ?? 0) - 1);
      if (folderId) deltas.set(folderId, (deltas.get(folderId) ?? 0) + 1);
    }
    const patch = (row: Session) => matches.has(row.id) ? { ...row, folder_id: folderId || null } : row;
    ids.forEach(id => retireReads(id));
    captureAnchor();
    updateSessionRows(patch);
    if (selected && selected !== destination) setSessions(rows => rows.filter(row => !matches.has(row.id)));
    setFolders(rows => rows.map(row => deltas.has(row.id)
      ? { ...row, session_count: Math.max(0, row.session_count + deltas.get(row.id)!) } : row));
    void syncWorkspace({ folders: true });
  };
  const moveSession = async (id: string, folderId: string) => {
    if (moving || activeRef.current) return;
    const account = accountVersion.current;
    setMoving(true);
    try {
      await request(`/sessions/${id}/folder`, {
        method: "PATCH", body: JSON.stringify({ folder_id: folderId || null }),
      });
      if (account === accountVersion.current) applyMove([id], folderId);
    } catch (e) { if (account === accountVersion.current) notify(e instanceof Error ? e.message : "移动失败"); }
    finally { if (account === accountVersion.current) setMoving(false); }
  };
  if (authLoading)
    return (
      <div className="app-loading">
        <LoaderCircle className="spin" size={28} />
        <p>{t("common.opening")}</p>
      </div>
    );
  if (!user)
    return (
      <>
        <Login done={setUser} />
        <Toast message={toast} close={() => setToast("")} />
      </>
    );
  if (user.must_change_password)
    return <>
      <AccountSettings user={user} close={() => {}} logout={() => void logout()} onSignedOut={endAccount} />
      <Toast message={toast} close={() => setToast("")} />
    </>;
  return (
    <div className="app-shell">
      <ResponsiveSidebar
        open={navigationOpen}
        setOpen={setNavigationOpen}
        collapsed={collapsed}
        page={page}
        sessions={navigation.recent}
        pinnedSessions={navigation.pinned}
        folderNavigation={folderNavigation}
        activeId={session?.id}
        navigate={navigate}
        allSessions={() => {
          if (activeRef.current) return;
          if (search || filters !== initialSessionFilters) setListState("loading");
          setFilters(initialSessionFilters);
          setSearch("");
          folderNavigation.select("");
        }}
        select={(s) => void openSession(s.id)}
        create={() => setNewKind("default")}
        disabled={active}
      />
      <div className="main-shell">
        <Titlebar
          online={online}
          username={user.username}
          menu={() => setNavigationOpen(true)}
          menuOpen={navigationOpen}
          collapse={() => setCollapsed(!collapsed)}
          collapsed={collapsed}
          title={
            page === "home"
              ? t("navigation.home")
              : page === "library"
                ? t("navigation.library")
                : page === "settings"
                  ? t("navigation.settings")
                  : session?.title || t("navigation.live")
          }
          dark={preferences.theme === "dark"}
          toggle={() => {
            const next = {
              ...preferences,
              theme:
                preferences.theme === "dark"
                  ? ("light" as const)
                  : ("dark" as const),
            };
            setPreferences(next);
            void savePreferences(next).catch((e) => notify(e.message));
          }}
          openAccount={() => setAccountOpen(true)}
          disabled={active}
        />
        {!online && (
          <div className="offline-banner" role="alert">
            <WifiOff size={15} />
            {t("common.offline")}
          </div>
        )}
        <main className="main-content">
          {loading && (
            <div className="view-loading">
              <LoaderCircle className="spin" />
              {t("common.loadingSession")}
            </div>
          )}
          {page === "home" && (
            <Home
              sessions={sessions}
              filters={filters}
              updateFilters={value => {
                listVersion.current++;
                listRequest.current?.abort();
                pendingListKey.current = undefined;
                filterRef.current.filters = value;
                setListState("loading");
                setFilters(value);
              }}
              summary={summary}
              listState={listState}
              loadMore={() => summary?.next_offset != null && void loadSessions(summary.next_offset)}
              reloadList={() => void loadSessions(0, true)}
              pins={navigation.pinned.map(item => item.id)}
              onManage={manageSession}
              onRemove={removeSession}
              folderNavigation={folderNavigation}
              moveSession={moveSession}
              moveSessions={moveSessions}
              moving={moving}
              search={search}
              setSearch={value => {
                listVersion.current++;
                listRequest.current?.abort();
                pendingListKey.current = undefined;
                filterRef.current.search = value;
                setListState("loading");
                setSearch(value);
              }}
              create={(kind) => setNewKind(kind || "classroom")}
              select={(s) => void openSession(s.id)}
              library={() => navigate("library")}
              settings={() => navigate("settings")}
            />
          )}{" "}
          {page === "session" && session && (
            <SessionView
              key={session.id}
              session={session}
              preferences={preferences}
              saveRecognitionLanguage={(asr_language_mode) => savePreferences({ asr_language_mode })}
              changeTargets={async target_languages => {
                const updated = await request<Session>(`/sessions/${session.id}/target-languages?subtitle_protocol=2`, {
                  method: "PATCH", body: JSON.stringify({ target_languages }),
                });
                metadataOrder.current = ++readOrder.current;
                setSession(current => current?.id === updated.id ? {
                  ...current, target_language: updated.target_language, target_languages: updated.target_languages,
                  target_languages_locked: updated.target_languages_locked,
                } : current);
              }}
              onActivity={onActivity}
              onAuthenticationExpired={() => endAccount("account.expired")}
              refresh={refresh}
              refreshStatus={refreshStatus}
              back={() => navigate("home")}
              notify={notify}
              openSession={(id) => void openSession(id)}
              deleteSession={removeSession}
              resetSession={async id => {
                const account = accountVersion.current;
                const result = await request<{ event_seq?: number }>(`/sessions/${id}/segments`, { method: "DELETE" });
                if (account === accountVersion.current) {
                  retireReads(id);
                  updateSessionRows(row => row.id === id ? {
                    ...row, status: "idle", duration_ms: 0, captured_ms: 0, audio_status: "not_saved",
                    capture_diagnostic_event: undefined, capture_diagnostic_history: [],
                  } : row);
                  void syncWorkspace();
                  if (current.current?.id === id) refresh();
                }
                return result;
              }}
            />
          )}
          {page === "library" && <DeferredView key="library" load={loadLibrary} props={{ notify }}/>}{" "}
          {page === "settings" && (
            <DeferredView key="settings" load={loadSettings} props={{ accountId: user.id, collapsed,
              toggleCollapsed: () => setCollapsed(!collapsed), preferences, save: savePreferences,
              lastDiagnostic: session?.capture_diagnostic_event }}/>
          )}
        </main>
      </div>
      {folderManager && <FolderManager
        folders={folders}
        close={() => setFolderManager(false)}
        save={async (id, name) => {
          const account = accountVersion.current;
          const saved = await request<SessionFolder>(`/session-folders${id ? `/${id}` : ""}`, {
            method: id ? "PATCH" : "POST", body: JSON.stringify({ name }),
          });
          if (account !== accountVersion.current) return;
          setFolders(rows => id ? rows.map(row => row.id === id ? saved : row) : [...rows, saved]);
          void syncWorkspace({ list: false, folders: true, nav: false });
        }}
        remove={async id => {
          const account = accountVersion.current;
          await request(`/session-folders/${id}`, { method: "DELETE" });
          if (account !== accountVersion.current) return;
          if (current.current?.folder_id === id) retireReads(current.current.id);
          updateSessionRows(row => row.folder_id === id ? { ...row, folder_id: null } : row);
          setFolders(rows => rows.filter(row => row.id !== id));
          if (filterRef.current.folder === id) {
            filterRef.current.folder = "";
            setListState("loading");
            setFolder("");
            void syncWorkspace({ list: false, folders: true });
          } else {
            void syncWorkspace({ folders: true });
          }
        }}
      />}
      {newKind && (
        <NewSession
          kind={newKind}
          accountId={user.id}
          recognitionMode={preferences.asr_language_mode}
          openSettings={() => { setNewKind(null); navigate("settings"); }}
          close={() => setNewKind(null)}
          submit={create}
          defaultRetain={preferences.retain_audio}
          defaultTarget={preferences.target_language || "zh-CN"}
          defaultTargets={preferences.multilingual_subtitles_enabled ? sessionTargetLanguages(preferences) : undefined}
          retention={preferences.audio_retention_days}
        />
      )}
      {accountOpen && <AccountSettings user={user} close={() => setAccountOpen(false)}
        logout={() => void logout()} onSignedOut={endAccount} />}
      <Toast message={toast} close={() => setToast("")} />
      {syncFailed.length > 0 && <div className="workspace-sync" role="status">
        {t("workspace.syncFailed")}{" "}
        <button className="text-button" onClick={() => {
          const failed = syncFailed;
          setSyncFailed([]);
          void syncWorkspace({ list: failed.includes("list"), folders: failed.includes("folders"), nav: failed.includes("nav") });
        }}>{t("workspace.retrySync")}</button>
      </div>}
    </div>
  );
}
