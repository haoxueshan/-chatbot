import { initialSessionFilters, sessionListQuery, type SessionNavigation, type SessionPage } from "./lib/sessionWorkspace";
import { sessionTargetLanguages, type TargetLanguage } from "./lib/translationLanguages";
import { useCallback, useEffect, useRef, useState } from "react";
import { LoaderCircle, WifiOff } from "lucide-react";
import { Login } from "./components/Login";
import { ResponsiveSidebar, Titlebar, Toast } from "./components/Shell";
import { Home, NewSession } from "./components/Home";
import { SessionView } from "./components/SessionView";
import { DeferredView } from "./components/DeferredView";
import { ApiError, post, request } from "./lib/api";
import type { Mode, Page, Preferences, Session, SessionFolder, User } from "./lib/types";
import { FolderManager } from "./components/SessionFolders";
import { I18nProvider, useI18n } from "./i18n/I18nProvider";

const loadLibrary = () => import("./components/Library").then(module => module.Library);
const loadSettings = () => import("./components/Settings").then(module => module.Settings);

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
  return <I18nProvider userId={user?.id} loadPreferences={loadPreferences}>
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
  const [folder, setFolder] = useState("");
  const [folderManager, setFolderManager] = useState(false);
  const [moving, setMoving] = useState(false);
  const [filters, setFilters] = useState(initialSessionFilters);
  const [navigation, setNavigation] = useState<SessionNavigation>({ recent: [], pinned: [] });
  const [summary, setSummary] = useState<SessionPage | null>(null);
  const [listState, setListState] = useState<"idle" | "loading" | "more" | "error" | "error-more">("loading");
  const filterRef = useRef({ search, folder, filters });
  filterRef.current = { search, folder, filters };
  const listVersion = useRef(0);
  const listRequest = useRef<AbortController>();
  const navigationListVersion = useRef(0);
  const loadNavigation = useCallback(async () => {
    const version = ++navigationListVersion.current;
    try {
      const result = await request<SessionNavigation | Session[]>("/sessions?view=navigation");
      if (version === navigationListVersion.current)
        setNavigation(Array.isArray(result) ? { recent: result.slice(0, 8), pinned: [] } : result);
    } catch (e) { if (version === navigationListVersion.current) setToast(e instanceof Error ? e.message : ""); }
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
  const routeRef = useRef(false);
  // UI navigation may overlap HTTP reads; only the latest route owns the view.
  const navigationVersion = useRef(0);
  const opening = useRef<{ id: string; version: number }>();
  const notify = useCallback((message: string) => setToast(message), []);
  const loadSessions = useCallback(async (offset = 0) => {
    const version = ++listVersion.current;
    listRequest.current?.abort();
    const controller = new AbortController();
    listRequest.current = controller;
    const { search, folder, filters } = filterRef.current;
    setListState(offset ? "more" : "loading");
    try {
      const params = sessionListQuery(filters, search, folder, offset);
      const response = await request<SessionPage | Session[]>(`/sessions?${params}`, { signal: controller.signal });
      if (version !== listVersion.current) return;
      const result = Array.isArray(response) ? {
        items: response, total: response.length, real: response.filter(row => row.mode === "real").length,
        captured_ms: response.reduce((sum, row) => sum + (row.captured_ms ?? 0), 0), next_offset: null,
      } : response;
      setSummary(result);
      setSessions(previous => offset ? [...previous, ...result.items.filter(row => !previous.some(old => row.id === old.id))]
        : result.items);
      setListState("idle");
    } catch {
      if (controller.signal.aborted || version !== listVersion.current) return;
      setListState(offset ? "error-more" : "error");
    }
  }, []);
  const openSession = useCallback(
    async (id: string) => {
      if (activeRef.current && id !== current.current?.id) return;
      if (opening.current?.id === id && opening.current.version === navigationVersion.current) return;
      const version = ++navigationVersion.current;
      opening.current = { id, version };
      setLoading(true);
      try {
        const value = await request<Session>(`/sessions/${id}?subtitle_protocol=2`);
        if (version !== navigationVersion.current) return;
        if (activeRef.current && id !== current.current?.id) return;
        current.current = value;
        setSession(value);
        setPage("session");
        if (location.hash !== `#session/${id}`) location.hash = `session/${id}`;
      } catch (e) {
        if (version !== navigationVersion.current) return;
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
    if (!user) {
      routeRef.current = false;
      return;
    }
    let cancelled = false;
    void loadNavigation();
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
    if (!user || page !== "home" || loading) return;
    const timer = setTimeout(() => void loadSessions(), search ? 260 : 0);
    return () => {
      clearTimeout(timer);
      listVersion.current++;
      listRequest.current?.abort();
    };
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
    if (!user) return;
    const handle = () => {
      if (activeRef.current) {
        if (current.current)
          history.replaceState(null, "", `#session/${current.current.id}`);
        return;
      }
      const hash = location.hash.slice(1);
      if (hash.startsWith("session/")) {
        if (current.current?.id !== hash.slice(8))
          void openSession(hash.slice(8));
        else setPage("session");
      } else if (["home", "settings", "library"].includes(hash)) {
        navigationVersion.current++;
        setLoading(false);
        setPage(hash as Page);
      }
    };
    window.addEventListener("hashchange", handle);
    return () => window.removeEventListener("hashchange", handle);
  }, [openSession, user]);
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
    const result = await post<Session>(data.target_languages === undefined ? "/sessions" : "/sessions?subtitle_protocol=2", {
      ...data,
      folder_id: filterRef.current.folder && filterRef.current.folder !== "unfiled"
        ? filterRef.current.folder : null,
      retain_audio: data.mode === "demo" ? false : data.retain_audio,
    });
    setNewKind(null);
    await Promise.all([
      openSession(result.id),
      loadNavigation(),
      loadFolders().catch(e => notify(e instanceof Error ? e.message : "无法刷新文件夹")),
    ]);
  };
  const logout = async () => {
    if (activeRef.current) return;
    try {
      await post("/auth/logout");
      navigationVersion.current++;
      listVersion.current++;
      navigationListVersion.current++;
      listRequest.current?.abort();
      folderVersion.current++;
      setUser(null);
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
    } catch (e) {
      notify(e instanceof Error ? e.message : "退出失败");
    }
  };
  const folderNavigation = {
    folders, selected: folder, disabled: active,
    select: (id: string) => {
      if (activeRef.current) return;
      if (id !== folder) {
        listVersion.current++;
        listRequest.current?.abort();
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
    setMoving(true);
    try {
      await post("/session-folders/move-sessions", {
        session_ids: ids, folder_id: folderId || null,
      });
      await Promise.all([loadSessions(), loadFolders(), loadNavigation()]);
      return true;
    } catch (e) {
      notify(e instanceof Error ? e.message : "批量移动失败");
      return false;
    } finally { setMoving(false); }
  };
  const moveSession = async (id: string, folderId: string) => {
    if (moving || activeRef.current) return;
    setMoving(true);
    try {
      await request(`/sessions/${id}/folder`, {
        method: "PATCH", body: JSON.stringify({ folder_id: folderId || null }),
      });
      await Promise.all([loadSessions(), loadFolders(), loadNavigation()]);
    } catch (e) { notify(e instanceof Error ? e.message : "移动失败"); }
    finally { setMoving(false); }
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
          logout={() => void logout()}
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
                setListState("loading");
                setFilters(value);
              }}
              summary={summary}
              listState={listState}
              loadMore={() => summary?.next_offset != null && void loadSessions(summary.next_offset)}
              reloadList={() => void loadSessions()}
              pins={navigation.pinned.map(item => item.id)}
              onManage={async (id, body) => {
                const updated = await request<{ id: string; title: string }>(`/sessions/${id}`, {
                  method: "PATCH", body: JSON.stringify(body),
                });
                setSessions(rows => rows.map(row => row.id === id ? { ...row, title: updated.title } : row));
                setSession(row => row?.id === id ? { ...row, title: updated.title } : row);
                await loadNavigation();
                if (body.title !== undefined) await loadSessions();
              }}
              onRemove={async id => {
                await request(`/sessions/${id}`, { method: "DELETE" });
                setSessions(items => items.filter(item => item.id !== id));
                await Promise.all([loadSessions(), loadNavigation(), loadFolders()]);
              }}
              folderNavigation={folderNavigation}
              moveSession={moveSession}
              moveSessions={moveSessions}
              moving={moving}
              search={search}
              setSearch={value => {
                listVersion.current++;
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
              onActivity={setActive}
              refresh={refresh}
              refreshStatus={refreshStatus}
              back={() => navigate("home")}
              notify={notify}
              openSession={(id) => void openSession(id)}
              deleted={() => {
                setSession(null);
                navigate("home");
                void loadNavigation();
                void loadFolders().catch(e => notify(e instanceof Error ? e.message : "无法刷新文件夹"));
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
          await request(`/session-folders${id ? `/${id}` : ""}`, {
            method: id ? "PATCH" : "POST", body: JSON.stringify({ name }),
          });
          await loadFolders();
        }}
        remove={async id => {
          await request(`/session-folders/${id}`, { method: "DELETE" });
          if (filterRef.current.folder === id) {
            filterRef.current.folder = "";
            setFolder("");
          }
          await Promise.all([loadFolders(), loadSessions()]);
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
      <Toast message={toast} close={() => setToast("")} />
    </div>
  );
}
