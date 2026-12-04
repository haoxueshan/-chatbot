import { asrLanguageKeys, type ASRLanguageMode } from "../lib/asrLanguages";
import { sessionTargetLanguages, translationLanguageLabel, translationLanguages } from "../lib/translationLanguages";
import { initialSessionFilters, type SessionFilters, type SessionPage } from "../lib/sessionWorkspace";
import { useEffect, useRef, useState } from "react";
import { useASRProfiles } from "../lib/asrProfiles";
import { ASRSelector } from "./ASRModels";
import { TranslationTargetPicker } from "./TranslationTargetPicker";
import { ArrowRight, AudioLines, Clock, FileText, GraduationCap, MessagesSquare, Mic, Plus, Search, Sparkles, Users, X, Upload } from "lucide-react";
import { formatTime } from "../lib/api";
import { formatDate, formatNumber } from "../i18n";
import { safeDiagnostic } from "../i18n/errors";
import { useI18n } from "../i18n/I18nProvider";
import type { Mode, Session } from "../lib/types";
import type { TargetLanguage } from "../lib/translationLanguages";
import { Button } from "./ui/button";
import { Card } from "./ui/card";
import { Input } from "./ui/input";
import { Badge } from "./ui/badge";
import { Dialog } from "./ui/dialog";
import { SessionDeleteDetails } from "./SessionDeleteDetails";
import { FolderNavigation, type FolderNavigationProps } from "./SessionFolders";

const kinds = ["classroom", "meeting", "interview"] as const;
const statuses = ["idle", "preparing", "recording", "processing", "stopped", "completed", "failed"] as const;
const sorts = ["newest", "oldest", "longest", "shortest", "title_asc", "title_desc"] as const;
const days = ["today", "week", "month", "custom"] as const;

function closeSessionMenu(control: HTMLElement, restoreFocus = true) {
  const menu = control.closest("details");
  const trigger = menu?.querySelector("summary") ?? null;
  if (menu) menu.open = false;
  if (restoreFocus) trigger?.focus({ preventScroll: true });
  return trigger;
}

export function Home({
  sessions, folderNavigation, moveSession, moveSessions, moving, search, setSearch, create, select, library,
  filters = initialSessionFilters, updateFilters, summary, listState = "idle", loadMore, reloadList, pins = [], onManage, onRemove,
}: {
  sessions: Session[];
  folderNavigation?: FolderNavigationProps;
  moveSession?: (id: string, folderId: string) => Promise<void>;
  moveSessions?: (ids: string[], folderId: string) => Promise<boolean>;
  moving?: boolean;
  search: string;
  setSearch: (value: string) => void;
  create: (kind?: string) => void;
  select: (session: Session) => void;
  library: () => void;
  settings: () => void;
  filters?: SessionFilters;
  updateFilters?: (filters: SessionFilters) => void;
  summary?: SessionPage | null;
  listState?: "idle" | "loading" | "refreshing" | "more" | "error" | "error-more";
  loadMore?: () => void;
  reloadList?: () => void;
  pins?: string[];
  onManage?: (id: string, body: { title?: string; pinned?: boolean }) => Promise<void>;
  onRemove?: (id: string) => Promise<void>;
}) {
  const { t, language } = useI18n();
  const [batch, setBatch] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [destination, setDestination] = useState("");
  const [compact, setCompact] = useState(() => {
    try { return localStorage.getItem("classbridge.sessions.compact") === "true"; } catch { return false; }
  });
  const [dialog, setDialog] = useState<{
    type: "rename" | "info" | "delete"; row: Session; trigger: HTMLElement | null;
  } | null>(null);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const openMenu = useRef<HTMLDetailsElement | null>(null);
  useEffect(() => {
    const closeOutside = (event: PointerEvent) => {
      const current = openMenu.current;
      if (current && !current.contains(event.target as Node)) {
        current.open = false;
        openMenu.current = null;
      }
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, []);
  useEffect(() => { setSelectedIds([]); }, [search, folderNavigation?.selected, filters]);
  useEffect(() => {
    setSelectedIds(ids => ids.every(id => sessions.some(row => row.id === id))
      ? ids : ids.filter(id => sessions.some(row => row.id === id)));
  }, [sessions]);
  useEffect(() => {
    try { localStorage.setItem("classbridge.sessions.compact", String(compact)); } catch { /* optional storage */ }
  }, [compact]);
  const visibleIds = selectedIds.filter(id => sessions.some(session => session.id === id));
  const batchDisabled = moving || folderNavigation?.disabled || listState === "loading" || listState === "error";
  const count = summary?.total ?? sessions.length;
  const real = summary?.real ?? sessions.filter(session => session.mode === "real").length;
  const total = summary?.captured_ms ?? sessions.reduce((sum, row) => sum + (row.captured_ms ?? 0), 0);
  const minutes = Math.floor(total / 60000);
  const durationUnit = (value: number, unit: "hour" | "minute") =>
    new Intl.NumberFormat(language, { style: "unit", unit, unitDisplay: "short" }).format(value);
  const duration = minutes < 60 ? durationUnit(minutes, "minute")
    : durationUnit(Math.floor(minutes / 60), "hour") + " " + durationUnit(minutes % 60, "minute");
  const filtered = Boolean(search || folderNavigation?.selected || Object.entries(filters).some(
    ([key, value]) => key !== "sort" && Boolean(value)));
  const stateLabel = (status: string) =>
    status === "preparing" ? t("workspace.preparing")
      : statuses.includes(status as typeof statuses[number]) ? t(`home.${status as Exclude<typeof statuses[number], "preparing">}`) : status;
  const names = (session: Session) => sessionTargetLanguages(session).map(code => translationLanguageLabel(code));
  const change = (key: keyof SessionFilters, value: string) => updateFilters?.({ ...filters, [key]: value });
  const filterSelect = (key: keyof SessionFilters, label: string, options: readonly (readonly [string, string])[], any = true) =>
    <label>{label}<select value={filters[key]} onChange={e => change(key, e.target.value)}>
      {any && <option value="">{t("workspace.any")}</option>}
      {options.map(([value, title]) => <option key={value} value={value}>{title}</option>)}
    </select></label>;
  const run = async (action: () => Promise<void>, close = false) => {
    if (busy) return;
    setBusy(true); setError("");
    try { await action(); if (close) setDialog(null); }
    catch (e) { setError(e instanceof Error ? safeDiagnostic(e.message) : t("common.error")); }
    finally { setBusy(false); }
  };
  const showSessionDialog = (control: HTMLElement, type: "rename" | "info" | "delete", row: Session) => {
    const trigger = closeSessionMenu(control, false);
    if (type === "rename") setTitle(row.title);
    setError("");
    setDialog({ type, row, trigger });
  };
  return <div className={`home page-scroll${compact ? " home-compact" : ""}`}>
    <div className="page-width">
      <section className="dashboard-actions" aria-label={t("home.types")}>
        {[[kinds[0], GraduationCap, "home.classroomNew"], [kinds[1], Users, "home.meetingNew"],
          [kinds[2], MessagesSquare, "home.interviewNew"]].map(([kind, Icon, label]) => {
          const Symbol = Icon as typeof Users;
          return <button className="dashboard-action" key={String(kind)} onClick={() => create(String(kind))}>
            <Symbol size={17}/><strong>{t(label as "home.classroomNew")}</strong>
          </button>;
        })}
        <button className="dashboard-action" onClick={library}><Upload size={17}/><strong>{t("home.import")}</strong></button>
      </section>
      <section className="workspace-stats" aria-label={t("home.stats")}>
        <span>{filtered ? t("workspace.result") : t("workspace.all")}</span>
        <strong>{t("sessions.count", { count })}</strong>
        <span>{t("home.real")} {formatNumber(language, real)}</span>
        <span>{t("home.demo")} {formatNumber(language, count - real)}</span>
        <span title={t("workspace.collected")}><Clock size={14}/> {duration}</span>
      </section>
      <section className="recent-section" aria-label={t("home.history")}>
        <div className="section-heading"><h2>{t("home.history")}</h2></div>
        <div className="workspace-list-tools">
          <label className="search-field">
            <Search size={17}/>
            <Input aria-label={t("home.search")} placeholder={t("home.searchPlaceholder")}
              value={search} maxLength={250} onChange={e => setSearch(e.target.value)}/>
            {search && <Button size="icon" variant="ghost" aria-label={t("home.clearSearch")} onClick={() => setSearch("")}><X size={14}/></Button>}
          </label>
          {folderNavigation && <FolderNavigation {...folderNavigation}/>}
          {updateFilters && <>
            <details className="workspace-filter"><summary>{t("workspace.filter")}</summary>
              <div className="workspace-filter-options">
                {filterSelect("kind", t("workspace.kind"), kinds.map(key => [key, t(`home.${key}`)]))}
                {filterSelect("mode", t("home.mode"), [["real", t("home.real")], ["demo", t("home.demo")]])}
                {filterSelect("status", t("home.status"), statuses.map(key => [key, stateLabel(key)]))}
                {filterSelect("language", t("workspace.language"), [["none", t("workspace.noLanguage")],
                  ...Object.entries(translationLanguages).map(([code, item]) => [code, item.label] as const)])}
                {filterSelect("audio", t("workspace.audio"), [["available", t("workspace.saved")],
                  ["not_saved", t("workspace.unsaved")], ["recording", t("home.recording")]])}
                {filterSelect("date", t("workspace.date"), days.map(day => [day, t(`workspace.${day}`)]))}
                {filters.date === "custom" && <>
                  <label>{t("workspace.from")}<input type="date" value={filters.from} onChange={e => change("from", e.target.value)}/></label>
                  <label>{t("workspace.until")}<input type="date" value={filters.until} onChange={e => change("until", e.target.value)}/></label>
                </>}
              </div>
            </details>
            {filterSelect("sort", t("workspace.sort"), sorts.map(sort => [sort, t(`workspace.${sort}`)]), false)}
            {filtered && <button className="text-button" onClick={() => {
              updateFilters(initialSessionFilters); setSearch(""); folderNavigation?.select("");
            }}>{t("workspace.clear")}</button>}
          </>}
          {reloadList && <button className="text-button" onClick={reloadList}>{t("workspace.refresh")}</button>}
          <button className="text-button" aria-pressed={compact} onClick={() => setCompact(!compact)}>{t("workspace.compact")}</button>
          {moveSessions && <button className="text-button" aria-pressed={batch} onClick={() => {
            setBatch(!batch); setSelectedIds([]);
          }}>{t("workspace.batch")}</button>}
        </div>
        {batch && folderNavigation && moveSessions && sessions.length > 0 && (
          <div className="folder-batch-actions has-selection" role="group" aria-label={t("home.batchMove")}>
            <label><input type="checkbox" aria-label={t("home.select100")} disabled={batchDisabled}
              checked={sessions.slice(0, 100).every(row => visibleIds.includes(row.id))}
              onChange={e => setSelectedIds(e.target.checked ? sessions.slice(0, 100).map(row => row.id) : [])}/>
              {t("home.selectList")}</label>
            <span role="status">{t("home.selected", { count: visibleIds.length })}</span>
            {visibleIds.length > 0 && <>
              <select aria-label={t("home.destination")} value={destination} disabled={batchDisabled} onChange={e => setDestination(e.target.value)}>
                <option value="">{t("folders.unfiled")}</option>
                {folderNavigation.folders.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
              </select>
              <Button disabled={batchDisabled} onClick={async () => {
                if (await moveSessions(visibleIds, destination)) setSelectedIds([]);
              }}>{t("home.moveSelected")}</Button>
              <Button variant="ghost" onClick={e => {
                e.currentTarget.closest(".folder-batch-actions")?.querySelector("input")?.focus();
                setSelectedIds([]);
              }}>{t("home.deselect")}</Button>
            </>}
          </div>
        )}
        {(listState === "loading" || listState === "more" || listState === "refreshing") && <p role="status" className="muted tiny">{t("workspace.loading")}</p>}
        {(listState === "error" || listState === "error-more") && <p role="alert">{t("workspace.error")} <button className="text-button" onClick={
          listState === "error-more" ? loadMore : reloadList
        }>{t("workspace.refresh")}</button></p>}
        {!dialog && error && <p role="alert">{error}</p>}
        {sessions.length ? <div className="session-list">
          {sessions.map((session) => {
            const languages = names(session);
            const pinned = pins.includes(session.id);
            return <div key={session.id} data-session-id={session.id} className={`session-entry${visibleIds.includes(session.id) ? " is-selected" : ""}`}>
              {batch && <label className="session-select">
                <input type="checkbox" aria-label={t("home.selectSession", { title: session.title })}
                  checked={visibleIds.includes(session.id)}
                  disabled={batchDisabled || (!visibleIds.includes(session.id) && visibleIds.length >= 100)}
                  onChange={e => setSelectedIds(e.target.checked ? [...visibleIds, session.id] : visibleIds.filter(id => id !== session.id))}/>
              </label>}
              <button type="button" className="session-row" onClick={() => select(session)} title={session.title}>
                <span className="session-symbol">{session.kind === "meeting" ? <Users size={17}/> :
                  session.kind === "interview" ? <MessagesSquare size={17}/> : <GraduationCap size={17}/>}</span>
                <span className="session-title"><strong>{session.title}</strong><small>
                  {formatDate(language, session.created_at)} · {formatTime(session.captured_ms ?? session.duration_ms)} ·
                  {" "}{t(session.kind === "meeting" ? "home.meeting" : session.kind === "interview" ? "home.interview" : "home.classroom")}
                </small></span>
                <span className="workspace-row-languages" aria-label={languages.join(", ") || t("workspace.noLanguage")}>
                  {languages.slice(0, 2).join(" / ") || t("workspace.noLanguage")}
                  {languages.length > 2 && ` +${languages.length - 2}`}
                </span>
                <Badge className={session.mode === "demo" ? "amber" : "blue"}>{t(session.mode === "demo" ? "home.demo" : "home.real")}</Badge>
                <span className="row-state">{stateLabel(session.status)}</span>
              </button>
              {folderNavigation && moveSession && <details className="session-row-tools"
                onToggle={e => {
                  const next = e.currentTarget;
                  if (next.open) {
                    if (openMenu.current && openMenu.current !== next) openMenu.current.open = false;
                    openMenu.current = next;
                  } else if (openMenu.current === next) openMenu.current = null;
                }}
                onBlur={e => {
                  // A touch can blur the summary without giving its target focus.
                  // Pointer dismissal is handled separately by closeOutside.
                  if (e.relatedTarget instanceof Node && !e.currentTarget.contains(e.relatedTarget))
                    e.currentTarget.open = false;
                }}
                onKeyDown={e => { if (e.key === "Escape") {
                  e.preventDefault(); closeSessionMenu(e.currentTarget);
                } }}>
                <summary aria-label={t("home.actionsTitle", { title: session.title })} title={t("home.actions")}
                  onClick={e => {
                    const rect = e.currentTarget.getBoundingClientRect();
                    e.currentTarget.parentElement?.classList.toggle("opens-up", window.innerHeight - rect.bottom < 300 && rect.top > 240);
                  }}><span aria-hidden="true">•••</span></summary>
                <div className="session-move">
                  {onManage && <>
                    <button type="button" disabled={batchDisabled} onClick={e => {
                      closeSessionMenu(e.currentTarget);
                      select(session);
                    }}>{t("workspace.open")}</button>
                    <button type="button" disabled={busy || batchDisabled || ["recording", "preparing", "processing"].includes(session.status)}
                      onClick={e => showSessionDialog(e.currentTarget, "rename", session)}>{t("workspace.rename")}</button>
                    <button type="button" disabled={busy || batchDisabled} onClick={e => {
                      closeSessionMenu(e.currentTarget);
                      void run(() => onManage(session.id, { pinned: !pinned }));
                    }}>
                      {t(pinned ? "workspace.unpin" : "workspace.pin")}
                    </button>
                    <button type="button" onClick={e => showSessionDialog(e.currentTarget, "info", session)}>{t("workspace.info")}</button>
                  </>}
                  <label>{t("home.moveTo")}<select aria-label={t("home.moveSession", { title: session.title })}
                    value={session.folder_id || ""} disabled={batchDisabled} onChange={e => {
                      const destination = e.currentTarget.value;
                      closeSessionMenu(e.currentTarget);
                      void moveSession(session.id, destination);
                    }}>
                    <option value="">{t("folders.unfiled")}</option>
                    {folderNavigation.folders.map(folder => <option key={folder.id} value={folder.id}>{folder.name}</option>)}
                  </select></label>
                  {onManage && <a href={`/api/sessions/${encodeURIComponent(session.id)}/export?format=md`} download
                    onClick={e => closeSessionMenu(e.currentTarget)}>{t("sessionTools.export")} Markdown</a>}
                  {onRemove && <button type="button" className="danger" disabled={busy || batchDisabled || ["recording", "preparing", "processing"].includes(session.status)}
                    onClick={e => showSessionDialog(e.currentTarget, "delete", session)}>{t("workspace.remove")}</button>}
                </div>
              </details>}
            </div>;
          })}
        </div> : listState === "idle" && <Card className="empty-state">
          <FileText size={28}/><h3>{t(filtered ? "home.noMatches" : "home.empty")}</h3>
          {!filtered && <Button onClick={() => create()}><Plus size={16}/>{t("home.create")}</Button>}
        </Card>}
        {summary?.next_offset != null && <div className="workspace-pagination">
          <span>{formatNumber(language, sessions.length)} / {formatNumber(language, count)}</span>
          <Button variant="secondary" disabled={listState !== "idle"} onClick={loadMore}>{t("workspace.load")}</Button>
        </div>}
      </section>
    </div>
    {dialog && <Dialog title={t(dialog.type === "rename" ? "workspace.rename" : dialog.type === "delete" ? "workspace.remove" : "workspace.info")}
      busy={busy} returnFocusTo={dialog.trigger} close={() => setDialog(null)}>
      <h2>{dialog.row.title}</h2>
      {dialog.type === "info" ? <>
        <p>{names(dialog.row).join(" / ") || t("workspace.noLanguage")} · {stateLabel(dialog.row.status)}
          {" · "}{formatDate(language, dialog.row.created_at)}</p>
        <Button variant="secondary" onClick={() => setDialog(null)}>{t("common.dismiss")}</Button>
      </> : <form onSubmit={e => {
        e.preventDefault();
        if (batchDisabled) return;
        if (dialog.type === "rename" && title.trim() && onManage) void run(() => onManage(dialog.row.id, { title }), true);
        if (dialog.type === "delete" && onRemove) void run(() => onRemove(dialog.row.id), true);
      }}>
        {dialog.type === "rename" ? <Input aria-label={t("newSession.name")} required maxLength={250} value={title}
          onChange={e => setTitle(e.target.value)}/> : <SessionDeleteDetails session={dialog.row}/>}
        {error && <p role="alert">{error}</p>}
        <Button type="button" variant="secondary" disabled={busy} onClick={() => setDialog(null)}>{t("folders.cancel")}</Button>
        <Button disabled={busy || batchDisabled || (dialog.type === "rename" && !title.trim())}
          variant={dialog.type === "delete" ? "destructive" : "primary"}
          type="submit">{t(dialog.type === "rename" ? "workspace.rename" : busy ? "workspace.removing" : "workspace.remove")}</Button>
      </form>}
    </Dialog>}
  </div>;
}

export function NewSession({
  kind: initial,
  close,
  submit,
  defaultRetain = false,
  defaultTarget = "zh-CN",
  defaultTargets,
  retention = 7,
  accountId,
  recognitionMode = "auto",
  openSettings,
}: {
  kind: string;
  close: () => void;
  submit: (data: {
    title: string;
    kind: string;
    mode: Mode;
    retain_audio: boolean;
    target_language?: TargetLanguage;
    target_languages?: TargetLanguage[];
    asr_profile_id?: string;
  }) => Promise<void>;
  defaultRetain?: boolean;
  defaultTarget?: TargetLanguage;
  defaultTargets?: TargetLanguage[];
  retention?: number;
  accountId?: string;
  recognitionMode?: ASRLanguageMode;
  openSettings?: () => void;
}) {
  const { t, language } = useI18n();
  const memoryKey = accountId ? `classbridge.creation.v1:${accountId}` : null;
  const [last] = useState(() => {
    try {
      return memoryKey ? JSON.parse(localStorage.getItem(memoryKey) ?? "null") as {
        kind: string; mode: Mode; retain: boolean; targets: TargetLanguage[]; profile: string
      } : null;
    } catch { return null; }
  });
  const [remember, setRemember] = useState(() => {
    try { return Boolean(last) || (!!accountId && localStorage.getItem(`classbridge.creation.remember:${accountId}`) === "true"); }
    catch { return Boolean(last); }
  });
  const submitting = useRef(false);
  const [kind, setKind] = useState(initial === "default" && last && kinds.some(value => value === last.kind)
    ? last.kind : initial === "default" ? "classroom" : initial),
    [title, setTitle] = useState(""),
    [mode, setMode] = useState<Mode>(last?.mode === "real" ? "real" : "demo"),
    [retain, setRetain] = useState(typeof last?.retain === "boolean" ? last.retain : defaultRetain),
    [target, setTarget] = useState<TargetLanguage>(() => {
      const previous = Array.isArray(last?.targets) && last.targets.length === 1 ? last.targets[0] : undefined;
      return previous && Object.prototype.hasOwnProperty.call(translationLanguages, previous) ? previous : defaultTarget;
    }),
    [targets, setTargets] = useState(() => last && Array.isArray(last.targets) && defaultTargets !== undefined
      ? last.targets.filter(code => Object.prototype.hasOwnProperty.call(translationLanguages, code)) : defaultTargets ?? [defaultTarget]),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [errorDetail, setErrorDetail] = useState("");
  const {profiles}=useASRProfiles();
  const [asrProfile,setASRProfile]=useState(() => typeof last?.profile === "string" ? last.profile : "");
  const titleKind = kind === "meeting" ? "meeting" : kind === "interview" ? "interview" : "classroom";
  const generatedTitle = `${t(`home.${titleKind}`)} · ${new Date().toLocaleDateString(language, { dateStyle: "medium" })}`;
  useEffect(()=>{if(!asrProfile){const profile=profiles.find(p=>p.is_default && p.enabled && p.validation.valid);if(profile)setASRProfile(profile.id);}},[profiles,asrProfile]);
  return (
    <Dialog
      title={t("sessions.new")}
      description={t("newSession.description")}
      close={close}
      busy={busy}
    >
      <div className="modal-title">
        <span className="quick-icon purple">
          <AudioLines size={23} />
        </span>
        <button
          className="icon-button"
          aria-label={t("newSession.close")}
          disabled={busy}
          onClick={close}
        >
          <X size={20} />
        </button>
      </div>
      <h2 aria-hidden="true">{t("sessions.new")}</h2>
      <p className="muted">{t("newSession.hint")}</p>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (submitting.current) return;
          if (defaultTargets === undefined && mode === "demo" && target !== "zh-CN") { setError("demo"); return; }
          if (mode === "real" && !profiles.some(p=>p.id===asrProfile && p.enabled && p.validation.valid)) {setError("model");return;}
          submitting.current = true;
          setBusy(true);
          setError("");
          setErrorDetail("");
          try {
            await submit({
              title: title.trim() || generatedTitle,
              kind,
              mode,
              retain_audio: retain,
              ...(defaultTargets === undefined ? { target_language: target } : { target_languages: targets }),
              ...(mode==="real"?{asr_profile_id:asrProfile}:{}),
            });
            if (memoryKey) {
              try {
                localStorage.setItem(`classbridge.creation.remember:${accountId}`, String(remember));
                if (remember) localStorage.setItem(memoryKey, JSON.stringify({
                  kind, mode, retain, targets: defaultTargets === undefined ? [target] : targets, profile: asrProfile,
                }));
                else localStorage.removeItem(memoryKey);
              } catch { /* User preference storage is optional. */ }
            }
          } catch (err) {
            submitting.current = false;
            setError("failed");
            setErrorDetail(safeDiagnostic(err instanceof Error ? err.message : ""));
            setBusy(false);
          }
        }}
      >
        <fieldset disabled={busy} className="new-session-fields">
          <div className="segmented">
            {[
              ["classroom", t("home.classroom")],
              ["meeting", t("home.meeting")],
              ["interview", t("home.interview")],
            ].map(([k, t]) => (
              <button
                type="button"
                key={k}
                className={kind === k ? "active" : ""}
                onClick={() => setKind(k)}
              >
                {t}
              </button>
            ))}
          </div>
          <label>
            {t("newSession.name")}
            <Input
              autoFocus
              maxLength={160}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={generatedTitle}
            />
          </label>
          <div className="mode-choices">
            <button
              type="button"
              className={mode === "demo" ? "mode-choice chosen" : "mode-choice"}
              onClick={() => setMode("demo")}
            >
              <Sparkles size={20} />
              <strong>{t("home.demo")}</strong>
              <small>
                {t("newSession.noPaid")}
                <br />
                {t("newSession.noMic")}
              </small>
            </button>
            <button
              type="button"
              className={mode === "real" ? "mode-choice chosen" : "mode-choice"}
              onClick={() => setMode("real")}
            >
              <Mic size={20} />
              <strong>{t("newSession.real")}</strong>
              <small>
                {t("newSession.mic")}
                <br />
                {t("newSession.keys")}
              </small>
            </button>
          </div>
          {mode === "real" && <>
            <p className="tiny muted">{t("workspace.recognition")} · {t(asrLanguageKeys[recognitionMode])}</p>
            <ASRSelector value={asrProfile} onChange={setASRProfile} disabled={busy}/>
            {openSettings && !profiles.some(profile => profile.enabled && profile.validation.valid) &&
              <button type="button" className="text-button" onClick={openSettings}>{t("settings.asrNav")}</button>}
          </>}
          {defaultTargets !== undefined ? <><TranslationTargetPicker value={targets} disabled={busy} change={setTargets}/>
            <small>{t(targets.length ? "subtitles.locked" : "workspace.onlyRecognition")}</small></> : <label>
            {t("newSession.target")}
            <select aria-label={t("newSession.target")} value={target} onChange={e=>setTarget(e.target.value as TargetLanguage)}>
              {Object.entries(translationLanguages).map(([code,language])=><option key={code} value={code}>{language.label}</option>)}
            </select>
            <small>{t("newSession.fixed")}</small>
          </label>}
          {mode === "demo" && defaultTargets === undefined && <p role="status">{t("newSession.demoHint")}</p>}
          <details className="new-session-advanced"><summary>{t("workspace.advanced")}</summary>
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={retain}
              disabled={mode === "demo"}
              onChange={(e) => setRetain(e.target.checked)}
            />
            <span>
              {t("newSession.retain")}
              <small>
                {mode === "demo"
                  ? t("newSession.noAudio")
                  : t("newSession.retention", { days: retention })}
              </small>
            </span>
          </label>
          </details>
          {memoryKey && <label className="checkbox-label"><input type="checkbox" checked={remember}
            onChange={e => setRemember(e.target.checked)}/><span>{t("workspace.remember")}</span></label>}
        </fieldset>
        {error && (
          <div className="error-box" role="alert">
            {t(error === "demo" ? "newSession.demoError" : error === "model" ? "newSession.modelError" : "newSession.failed")}
            {error === "failed" && errorDetail && <details><summary>{t("newSession.details")}</summary>{errorDetail}</details>}
          </div>
        )}
        <Button type="submit" className="full" disabled={busy || (defaultTargets === undefined && mode === "demo" && target !== "zh-CN")}>
          {t(busy ? "newSession.busy" : "home.create")}
          <ArrowRight size={17} />
        </Button>
      </form>
    </Dialog>
  );
}
