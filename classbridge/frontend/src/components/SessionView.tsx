import { translationLanguageLabel, type TargetLanguage } from "../lib/translationLanguages";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronLeft,
  Download,
  Expand,
  FileText,
  Focus,
  Languages,
  LoaderCircle,
  MessageSquare,
  Mic,
  PanelRightClose,
  PanelRightOpen,
  RefreshCw,
  Sparkles,
  Square,
  Trash2,
  Volume2,
  X,
} from "lucide-react";
import { formatTime, post, request } from "../lib/api";
import { formatDate } from "../i18n";
import { useLive } from "../lib/useLive";
import { SubtitleWorkspace } from "./SubtitleWorkspace";
import { TranslationTargetPicker } from "./TranslationTargetPicker";
import { CaptureStatus } from "./CaptureStatus";
import { finalizationLabel } from "../lib/captureLifecycle";
import { asrLanguageKeys, type ASRLanguageMode } from "../lib/asrLanguages";
import type { Citation, Preferences, Segment, Session, Stage } from "../lib/types";
import { Chat, type ChatLayout } from "./Chat";
import { DeferredView } from "./DeferredView";
import { Dialog } from "./ui/dialog";
import { SessionDeleteDetails } from "./SessionDeleteDetails";
import { Button } from "./ui/button";
import { ASRSelector } from "./ASRModels";
import { useI18n } from "../i18n/I18nProvider";

const loadSessionLibrary = () => import("./Library").then(module => module.Library);
const loadDocumentPreview = () => import("./Library").then(module => module.DocumentPreview);

function sourceReferences(
  item: unknown,
): { sentence_id: string; source_revision: number }[] {
  if (!item || typeof item !== "object") return [];
  const value = (item as Record<string, unknown>).sources;
  if (!Array.isArray(value)) return [];
  return value.filter(
    (source): source is { sentence_id: string; source_revision: number } =>
      source != null &&
      typeof source.sentence_id === "string" &&
      typeof source.source_revision === "number",
  );
}
function readable(item: unknown, labels: { owner: string; date: string; pending: string }): string {
  if (typeof item === "string") return item;
  if (!item || typeof item !== "object") return "";
  const v = item as Record<string, unknown>;
  const text = String(
    v.text ||
      v.summary ||
      v.description ||
      v.term ||
      v.title ||
      v.topic ||
      v.content ||
      "",
  );
  const meaning = v.definition || v.meaning;
  return `${text}${meaning ? `: ${meaning}` : ""}${v.owner ? ` · ${labels.owner}: ${v.owner}` : ""}${v.due_original ? ` · ${labels.date}: ${v.due_original} (${v.due_basis || labels.pending})` : ""}`;
}
function stageEvidence(stage: Stage) {
  const links = new Map<string, { number: number; sentence_id: string; source_revision?: number }>();
  const key = (id: string, revision?: number) => id + ":" + (revision ?? "");
  const add = (id: string, revision?: number) => {
    const identity = key(id, revision);
    if (!links.has(identity)) links.set(identity, { number: links.size + 1, sentence_id: id, source_revision: revision });
  };
  for (const id of stage.source_sentence_ids ?? []) {
    add(id, stage.sources?.find(source => source.sentence_id === id)?.source_revision);
  }
  for (const source of stage.sources ?? []) add(source.sentence_id, source.source_revision);
  for (const items of [stage.knowledge_points, stage.terms, stage.decisions, stage.action_items]) {
    if (Array.isArray(items)) for (const item of items) {
      for (const source of sourceReferences(item)) add(source.sentence_id, source.source_revision);
    }
  }
  return { links, key };
}

function StagePanel({ stages, segments, generate, busy, jump }: {
  segments: Segment[];
  stages: Stage[];
  generate: () => void;
  busy: boolean;
  jump: (id: string, revision?: number) => void;
}) {
  const { t } = useI18n();
  const latest = stages[stages.length - 1]?.id;
  const [openStages, setOpenStages] = useState<Record<string, boolean>>(() => latest ? { [latest]: true } : {});
  useEffect(() => {
    if (latest) setOpenStages(current => current[latest] === undefined ? { ...current, [latest]: true } : current);
  }, [latest]);
  const evidence = useMemo(() => {
    const times = new Map<string, Segment>();
    for (const row of segments) if (row.source_final) times.set(`${row.sentence_id}:${row.source_revision}`, row);
    return times;
  }, [segments]);
  const expand = (open: boolean) => setOpenStages(Object.fromEntries(stages.map(stage => [stage.id, open])));
  return (
    <div className="stage-panel">
      <div className="panel-intro">
        <span className="eyebrow">{t("stage.eyebrow")}</span>
        <p>{t("stage.intro")}</p>
        <button className="secondary full" disabled={busy} onClick={generate}>
          {busy ? <LoaderCircle size={15} className="spin" /> : <RefreshCw size={15} />}
          {t("stage.generate")}
        </button>
      </div>
      {stages.length > 1 && <div className="stage-expand">
        <button type="button" className="text-button" onClick={() => expand(true)}>{t("workspace.expandAll")}</button>
        <button type="button" className="text-button" onClick={() => expand(false)}>{t("workspace.collapseAll")}</button>
      </div>}
      {stages.length ? stages.map((s, index) => {
        const open = openStages[s.id] ?? s.id === latest;
        const { links, key } = stageEvidence(s);
        const cited = Array.from(links.keys(), id => evidence.get(id));
        const range = cited.length > 0 && cited.every(row => row !== undefined)
          ? `${formatTime(Math.min(...cited.map(row => row!.start_ms)))}–${formatTime(Math.max(...cited.map(row => row!.end_ms)))}` : "";
        return <details className="stage-card" key={s.id} open={open} onToggle={event => {
          const expanded = event.currentTarget.open;
          if (expanded !== open) setOpenStages(current => ({ ...current, [s.id]: expanded }));
        }}>
          <summary className="stage-heading">
            {range && <small title={t("workspace.referenceTime")}>{range}</small>}
            <span>{s.topic && !/^(none|null|undefined)$/i.test(s.topic.trim()) ? s.topic : t("stage.number", { count: index + 1 })}</span>
            <ChevronDown className="disclosure-chevron" size={14} aria-hidden="true"/>
          </summary>
          <p>{s.summary}</p>
          {s.superseded && <p className="info-box">{t("stage.historical")}</p>}
          {([
            ["stage.knowledge", s.knowledge_points], ["stage.terms", s.terms],
            ["stage.decisions", s.decisions], ["stage.actions", s.action_items],
          ] as const).map(([label, items]) => Array.isArray(items) && !!items.length &&
            <details className="stage-items" key={label}>
              <summary>{t(label)}</summary>
              <ul>
                {items.map((item, i) => {
                  const numbers = new Set(sourceReferences(item).map(source =>
                    links.get(key(source.sentence_id, source.source_revision))!.number));
                  return <li key={i}>
                    {readable(item, { owner: t("stage.owner"), date: t("stage.originalDate"), pending: t("stage.unconfirmed") })}
                    {!!numbers.size && <small className="stage-source-numbers">
                      {Array.from(numbers, number => t("stage.source", { count: number })).join(" · ")}
                    </small>}
                  </li>;
                })}
              </ul>
            </details>
          )}
          {!!links.size && <details className="stage-items stage-sources">
            <summary>{t("stage.sources", { count: links.size })}</summary>
            <div className="source-chips">
              {Array.from(links, ([identity, source]) => (
                <button key={identity} onClick={() => jump(source.sentence_id, source.source_revision)}>
                  <BookOpen size={11} aria-hidden="true"/> {t("stage.source", { count: source.number })}
                  {source.source_revision !== undefined && " · v" + source.source_revision}
                </button>
              ))}
            </div>
          </details>}
        </details>;
      }) : (
        <div className="empty-state compact">
          <Sparkles size={29} />
          <h3>{t("stage.empty")}</h3>
          <p>{t("stage.emptyHint")}</p>
        </div>
      )}
      <div className="panel-footnote">{t("stage.footnote")}</div>
    </div>
  );
}

export function SessionView({
  session,
  preferences,
  saveRecognitionLanguage,
  changeTargets,
  onActivity,
  onAuthenticationExpired,
  refresh,
  refreshStatus = refresh,
  back,
  notify,
  openSession,
  deleteSession,
  resetSession,
}: {
  session: Session;
  preferences: Preferences;
  saveRecognitionLanguage: (language: ASRLanguageMode) => Promise<void>;
  changeTargets?: (languages: TargetLanguage[]) => Promise<void>;
  onActivity: (active: boolean) => void;
  onAuthenticationExpired: () => void;
  refresh: () => void;
  refreshStatus?: () => void;
  back: () => void;
  notify: (m: string) => void;
  openSession: (id: string) => void;
  deleteSession: (id: string) => Promise<void>;
  resetSession: (id: string) => Promise<{ event_seq?: number }>;
}) {
  const { t, language } = useI18n();
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [resetBusy, setResetBusy] = useState(false);
  const [microphoneId, setMicrophoneId] = useState(() => {
    try { return typeof window === "undefined" ? "" : window.localStorage.getItem("classbridge.microphone.v1") || ""; }
    catch { return ""; }
  });
  const [microphones, setMicrophones] = useState<{ deviceId: string; label: string }[]>([]);
  const [deviceError,setDeviceError]=useState<"" | "sessionDetails.devicesUnsupported" | "sessionDetails.devicesFailed">("");
  const [exportScope, setExportScope] = useState({ source: true, unconfirmed: false, hidden: [] as TargetLanguage[] });
  const [languageBusy, setLanguageBusy] = useState(false);
  const [modelBusy,setModelBusy]=useState(false),[selectedModel,setSelectedModel]=useState(session.asr_profile_id || "");
  useEffect(()=>setSelectedModel(session.asr_profile_id || ""),[session.id,session.asr_profile_id]);
  const deviceGeneration=useRef(0);
  const devicesMounted=useRef(true);
  const live = useLive(session, refreshStatus, {
    deviceId: microphoneId,
    processingMode: preferences.audio_processing_mode || "standard",
  }, preferences.audio_runtime, refresh, onAuthenticationExpired);
  const refreshMicrophones = () => {
    const generation=++deviceGeneration.current;
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) {
      setDeviceError("sessionDetails.devicesUnsupported");return;
    }
    void navigator.mediaDevices.enumerateDevices().then((items) => {
      if(!devicesMounted.current || generation!==deviceGeneration.current)return;
      setMicrophones(items.filter((item) => item.kind === "audioinput" && item.deviceId)
        .map((item) => ({ deviceId: item.deviceId, label: item.label })));
      setDeviceError("");
    }).catch(() => {if(devicesMounted.current && generation===deviceGeneration.current)setDeviceError("sessionDetails.devicesFailed");});
  };
  useEffect(() => {
    if (session.mode !== "real" || typeof navigator === "undefined") return;
    devicesMounted.current=true;
    refreshMicrophones();
    navigator.mediaDevices?.addEventListener?.("devicechange", refreshMicrophones);
    return () => {devicesMounted.current=false;deviceGeneration.current++;navigator.mediaDevices?.removeEventListener?.("devicechange", refreshMicrophones);};
  }, [session.mode]);
  useEffect(()=>{if(session.mode==="real" && live.active)refreshMicrophones();},[live.preparing,live.active]);
  const chooseMicrophone = (id: string) => {
    if(live.active || live.settling)return;
    setMicrophoneId(id);
    try { window.localStorage.setItem("classbridge.microphone.v1", id); }
    catch { /* private mode/storage restrictions */ }
  };
  const [tab, setTab] = useState<"subtitles" | "summary" | "chat">("subtitles"),
    [sideTab, setSideTab] = useState<"summary" | "chat">("summary"),
    [sidebar, setSidebar] = useState(true),
    [focus, setFocus] = useState(false),
    [subtitleJump, setSubtitleJump] = useState<{ id: string; token: number } | null>(null),
    [selectedSource, setSelectedSource] = useState<Citation | null>(null),
    [busy, setBusy] = useState(false),
    [exporting, setExporting] = useState(false),
    [exportBusy, setExportBusy] = useState(false),
    [documentsOpen, setDocumentsOpen] = useState(false);
  const [chatLayout, setChatLayout] = useState<ChatLayout>("transcript");
  const knowledgeBeforePreset = useRef<{ tab: typeof tab; sideTab: typeof sideTab; sidebar: boolean; focus: boolean; chatLayout: ChatLayout }>();
  const applyKnowledgePreset = (panel: "summary" | "chat" | null) => {
    if (panel) {
      knowledgeBeforePreset.current ??= { tab, sideTab, sidebar, focus, chatLayout };
      setFocus(false); setSidebar(true); setTab(panel); setSideTab(panel);
      setChatLayout(panel === "chat" ? "balanced" : "transcript");
    } else if (knowledgeBeforePreset.current) {
      const previous = knowledgeBeforePreset.current;
      setTab(previous.tab); setSideTab(previous.sideTab); setSidebar(previous.sidebar);
      setFocus(previous.focus); setChatLayout(previous.chatLayout);
      knowledgeBeforePreset.current = undefined;
    }
  };
  const previousChatLayout = useRef<Exclude<ChatLayout, "focus">>("transcript");
  const changeChatLayout = (layout: ChatLayout) => {
    if (layout === "focus") {
      setFocus(false);
      setSideTab("chat");
      setTab("chat");
    } else {
      previousChatLayout.current = layout;
    }
    setChatLayout(layout);
  };
  useEffect(() => {
    onActivity(live.active || live.settling);
    return () => onActivity(false);
  }, [live.active, live.settling, onActivity]);
  useEffect(() => {
    const timer = setInterval(() => { if (!document.hidden) refreshStatus(); }, 5000);
    return () => clearInterval(timer);
  }, [refreshStatus]);
  const jump = (sentenceId: string) => {
    setTab("subtitles");
    setSubtitleJump(previous => ({ id: sentenceId, token: (previous?.token ?? 0) + 1 }));
  };
  const citation = (c: Citation) => {
    setSelectedSource(c);
    if (
      c.kind === "sentence" &&
      (!c.session_id || c.session_id === session.id) &&
      c.sentence_id
    ) {
      if (chatLayout === "focus") changeChatLayout(previousChatLayout.current);
      jump(c.sentence_id);
    }
  };
  const jumpEvidence = async (id: string, revision?: number) => {
    jump(id);
    if (revision) {
      try {
        const versions = await request<
          { text: string; source_revision: number }[]
        >(`/sessions/${session.id}/versions/${encodeURIComponent(id)}`);
        const source = versions.find((v) => v.source_revision === revision);
        if (source)
          setSelectedSource({
            id,
            kind: "sentence",
            sentence_id: id,
            session_id: session.id,
            source_revision: revision,
            quote: source.text,
          });
      } catch (e) {
        notify(t("common.error"));
      }
    }
  };
  const summarize = async () => {
    setBusy(true);
    try {
      await post(`/sessions/${session.id}/summarize`);
      notify(t("sessionDetails.summaryQueued"));
      refreshStatus();
    } catch (e) {
      notify(t("common.error"));
    } finally {
      setBusy(false);
    }
  };
  const audioAvailable =
    ["available", "ready", "saved"].includes(session.audio_status || "") ||
    !!session.audio_assets?.length;
  const downloadReport = async (format: string) => {
    setExporting(false);
    setExportBusy(true);
    try {
      const job = await post<{ task_id: string }>(
        `/sessions/${session.id}/exports`,
        { format, include_source: exportScope.source, include_unconfirmed: exportScope.source && exportScope.unconfirmed,
          target_languages: live.targetLanguages.filter(code => !exportScope.hidden.includes(code)) },
      );
      notify(t("sessionDetails.exportQueued"));
      for (let i = 0; i < 60; i++) {
        const state = await request<{
          status: string;
          error?: string;
          download_url?: string;
        }>(`/sessions/${session.id}/exports/${job.task_id}`);
        if (state.status === "completed" && state.download_url) {
          const a = document.createElement("a");
          a.href = state.download_url;
          a.download = "";
          a.click();
          notify(t("sessionDetails.exportReady"));
          return;
        }
        if (state.status === "failed")
          throw new Error("export_failed");
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      notify(t("sessionDetails.exportPending"));
      refreshStatus();
    } catch (e) {
      notify(t("common.error"));
    } finally {
      setExportBusy(false);
    }
  };
  const targetNames = live.targetLanguages.map(translationLanguageLabel).join(" / ");
  const targetLabel = live.targetLanguages.length > 2 ? t("subtitles.selectedCount", { count: live.targetLanguages.length })
    : targetNames || t("subtitles.none");
  const activeHints = live.effectiveASR?.hints;
  const canEditRecognition = !live.active && !live.settling &&
    !["preparing", "recording", "processing"].includes(session.status);
  const changeRecognitionLanguage = async (mode: ASRLanguageMode) => {
    setLanguageBusy(true);
    try { await saveRecognitionLanguage(mode); }
    catch { notify(t("sessionDetails.saveRecognitionLanguageFailed")); }
    finally { setLanguageBusy(false); }
  };
  const captureControls = (
        <div className="capture-main">
          {live.active ? (
            <button className="stop-button" disabled={live.flushing} onClick={() => live.stop()}>
              <Square size={16} fill="currentColor" />
              {live.flushing ? t("capture.flushing") : live.preparing ? t("capture.cancel") : t(session.mode === "demo" ? "capture.stopDemo" : "capture.stop")}
            </button>
          ) : (
            <button
              className="primary capture-start"
              disabled={
                modelBusy || languageBusy || live.settling ||
                live.connection !== "connected" ||
                live.elapsed >= 105 * 60 * 1000
              }
              onClick={() => void live.start()}
            >
              {session.mode === "demo" ? (
                <Sparkles size={18} />
              ) : (
                <Mic size={18} />
              )}
              <span>{live.settling ? t(`diagnostics.phase.${finalizationLabel(live.health)}` as "diagnostics.phase.PENDING") :
                live.elapsed>0 && session.mode === "real" ? t("diagnostics.continue") : t(session.mode === "demo" ? "capture.startDemo" : "capture.start")}</span>
            </button>
          )}
          {live.connection !== "connected" && !live.active && (
            <button className="secondary" onClick={live.retry}>
              {t("capture.retry")}
            </button>
          )}
        </div>
  );
  return (
    <div className={`session-view ${focus ? "focus-mode" : ""} ${chatLayout === "focus" ? "chat-focus-mode" : ""}`}>
      <div className="session-heading">
        <div className="session-title-group">
          <h1 title={session.title}>{session.title}</h1>
          <div className="session-reading-meta">
            <span className={`badge ${session.mode === "demo" ? "amber" : "blue"}`}>
              {t(session.mode === "demo" ? "sessionTools.demo" : "sessionTools.real")}
            </span>
            <span title={targetNames}>
              <Languages size={13} />
              {t("sessionDetails.targetLabel", { target: targetLabel })}
            </span>
            {preferences.multilingual_subtitles_enabled && changeTargets && (
              session.target_languages_locked ? <small>{t("subtitles.locked")}</small>
              : <TranslationTargetPicker value={live.targetLanguages} disabled={!canEditRecognition} change={changeTargets}/>
            )}
            {session.mode === "real" && (canEditRecognition ? (
              <label className="session-recognition-language" title={t("settings.asrHint")}>
                {t("sessionDetails.recognitionPreference")}
                <select value={preferences.asr_language_mode ?? "auto"} disabled={languageBusy || modelBusy}
                  onChange={(event) => void changeRecognitionLanguage(event.target.value as ASRLanguageMode)}>
                  {(Object.keys(asrLanguageKeys) as ASRLanguageMode[]).map(mode =>
                    <option key={mode} value={mode}>{t(asrLanguageKeys[mode])}</option>)}
                </select>
              </label>
            ) : live.active && !live.preparing && activeHints !== undefined ? (
              <span>{t("sessionDetails.recognitionApplied", { hint: activeHints.join(" / ") || t("settings.asrAuto") })}</span>
            ) : null)}
          </div>
        </div>
        <details
          className="session-details"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.currentTarget.open = false;
              event.currentTarget.querySelector("summary")?.focus();
            }
          }}
        >
          <summary aria-label={t("sessionTools.details")} title={t("sessionTools.details")}>
            <ChevronDown size={18} />
            <span>{t("sessionTools.tools")}</span>
          </summary>
          <div className="session-details-content">
            {session.mode==="real" && <ASRSelector value={selectedModel} historical={session.asr_snapshot?.display_name}
              disabled={live.active || live.settling || modelBusy || ["preparing","recording","processing"].includes(session.status)}
              onChange={id=>{setModelBusy(true);void request(`/sessions/${session.id}/asr-profile`,{method:"PATCH",body:JSON.stringify({asr_profile_id:id})})
                .then(()=>{setSelectedModel(id);refreshStatus();}).catch(e=>notify(e.message)).finally(()=>setModelBusy(false));}}/>}
            {session.asr_streams?.length ? <details><summary>{t("sessionDetails.history")}</summary>{session.asr_streams.map(s=><p key={s.stream_id} className="tiny muted">{formatTime(s.offset_ms)} · {s.snapshot?.provider || t("sessionDetails.legacy")} / {s.snapshot?.model_id || t("sessionDetails.unknownModel")}{s.snapshot?.provenance==="legacy_environment_assumed"?t("sessionDetails.assumed"):""}</p>)}</details> : null}
            <p className="session-full-title">{session.title}</p>
            <button
              className="back-link"
              onClick={back}
              disabled={live.active || live.settling}
            >
              <ChevronLeft size={14} />
              {t("sessionTools.all")}
            </button>
            <div className="session-meta">
              <span>{formatDate(language, session.created_at)}</span>
              <span>·</span>
              <span>
                <Languages size={13} />
                {session.mode === "demo"
                  ? t("sessionDetails.demoHint", { target: targetLabel })
                  : live.active
                    ? t("sessionDetails.currentHint", { hint: live.preparing ? t("sessionDetails.waiting") : live.effectiveASR?.hints === undefined ? t("settings.unreported") : live.effectiveASR.hints.length ? live.effectiveASR.hints.join(" / ") : t("settings.asrAuto"), target: targetLabel })
                    : t("sessionDetails.nextHint", { hint: t(asrLanguageKeys[preferences.asr_language_mode ?? "auto"] ?? asrLanguageKeys.auto), target: targetLabel })}
              </span>
              {live.active && live.effectiveASR?.model && (
                <span>{t("sessionDetails.currentModel")} {live.effectiveASR.provider} / {live.effectiveASR.model}</span>
              )}
              {live.active && live.translationTarget && (
                <span>
                  {t("sessionDetails.serverTarget")} {translationLanguageLabel(live.translationTarget)}
                </span>
              )}
              <span
                className={`badge ${session.mode === "demo" ? "amber" : "blue"}`}
              >
                {t(session.mode === "demo" ? "sessionTools.demo" : "sessionTools.real")}
              </span>
            </div>
            <div className="session-tools">
              <button
                className="icon-button"
                title={t("sessionTools.documents")}
                aria-label={t("sessionTools.documents")}
                disabled={live.active || live.settling}
                onClick={() => setDocumentsOpen(true)}
              >
                <BookOpen size={17} />
              </button>
              <button
                className="icon-button danger"
                title={t("sessionTools.delete")}
                aria-label={t("sessionTools.delete")}
                disabled={live.active || live.settling || ["preparing", "recording", "processing"].includes(session.status)}
                onClick={() => { setDeleteError(""); setDeleteOpen(true); }}
              >
                <Trash2 size={17} />
              </button>
              <div className="dropdown">
                <button
                  className="secondary"
                  disabled={exportBusy}
                  onClick={() => setExporting(!exporting)}
                >
                  <Download size={15} />
                  <span>{t(exportBusy ? "sessionTools.exporting" : "sessionTools.export")}</span>
                  <ChevronDown size={13} />
                </button>
                {exporting && (
                  <div className="dropdown-menu subtitle-export-options">
                    <fieldset>
                      <legend>{t("subtitles.exportScope")}</legend>
                      <label><input type="checkbox" checked={exportScope.source} onChange={() => setExportScope(old => ({ ...old, source: !old.source }))}/>
                        {t("subtitles.includeSource")}
                      </label>
                      {exportScope.source && <label><input type="checkbox" checked={exportScope.unconfirmed}
                        onChange={() => setExportScope(old => ({ ...old, unconfirmed: !old.unconfirmed }))}/>
                        {t("subtitles.includeUnconfirmed")}
                      </label>}
                      {live.targetLanguages.map(code => <label key={code}><input type="checkbox" checked={!exportScope.hidden.includes(code)}
                        onChange={() => setExportScope(old => ({ ...old, hidden: old.hidden.includes(code) ?
                          old.hidden.filter(item => item !== code) : [...old.hidden, code] }))}/>
                        {translationLanguageLabel(code)}
                      </label>)}
                    </fieldset>
                    {[
                      ["md", "Markdown"],
                      ["txt", t("sessionTools.txt")],
                      ["pdf", t("sessionTools.pdf")],
                    ].map(([value, label]) => (
                      <button key={value} type="button" className="text-button"
                        disabled={!exportScope.source && !live.targetLanguages.some(code => !exportScope.hidden.includes(code))}
                        onClick={() => void downloadReport(value)}>{label}</button>
                    ))}
                  </div>
                )}
              </div>
              <button
                className="icon-button"
                title={t(focus ? "sessionTools.exitFocus" : "sessionTools.focus")}
                aria-label={t("sessionTools.toggleFocus")}
                onClick={() => {
                  if (chatLayout === "focus") changeChatLayout(previousChatLayout.current);
                  setFocus(!focus);
                }}
              >
                {focus ? <Expand size={18} /> : <Focus size={18} />}
              </button>
              <button
                className="icon-button desktop-side-toggle"
                title={t(sidebar ? "sessionTools.collapse" : "sessionTools.expand")}
                aria-label={t("sessionTools.toggleSidebar")}
                onClick={() => setSidebar(!sidebar)}
              >
                {sidebar ? (
                  <PanelRightClose size={18} />
                ) : (
                  <PanelRightOpen size={18} />
                )}
              </button>
            </div>
            <div
              className={`mode-banner ${session.mode === "demo" ? "demo" : "real"}`}
            >
              <span>
                {session.mode === "demo" ? (
                  <Sparkles size={15} />
                ) : (
                  <Mic size={15} />
                )}
                <strong>
                  {session.mode === "demo"
                    ? t("sessionExtra.demo")
                    : t("sessionExtra.real")}
                </strong>
                {live.active && !live.preparing && live.translationTarget && (
                  <small>
                    {t("sessionDetails.translation")} {translationLanguageLabel(live.translationTarget)}
                  </small>
                )}
                {session.mode === "real" &&
                  live.active &&
                  !live.preparing &&
                  live.asrEnhancement && (
                    <small>
                      {t("sessionDetails.enhancement", { count: live.asrEnhancement.hotword_count, chars: live.asrEnhancement.context_chars })}
                    </small>
                  )}
                <span>
                  {t(session.mode === "demo" ? "sessionDetails.demoNotice" : "sessionDetails.foreground")}
                </span>
              </span>
              <span className="saved-indicator">
                <Check size={14} />
                {t("sessionTools.saved")}
              </span>
            </div>
            <div className="subtitle-footer">
              <span>
                <Check size={13} />
                {t("sessionTools.restore")}
              </span>
              <div>
                <button
                  className="text-button"
                  disabled={live.active || live.settling || resetBusy || (!live.segments.length &&
                    session.audio_status !== "available" && !session.tasks?.length && !session.stages?.length)}
                  onClick={async () => {
                    if (
                      confirm(t("sessionTools.clearConfirm"))
                    ) {
                      setResetBusy(true);
                      try {
                        live.clear((await resetSession(session.id)).event_seq);
                      } catch (e) {
                        notify(e instanceof Error ? e.message : t("common.error"));
                      } finally { setResetBusy(false); }
                    }
                  }}
                >
                  <Trash2 size={13} />
                  {t("sessionTools.clear")}
                </button>
              </div>
            </div>
            {session.mode === "real" && (
              <details className="microphone-options">
                <summary>
                  {t("sessionDetails.microphone")} ·{" "}
                  {t(live.asrAcousticProfile === "near" ? "sessionDetails.near" : live.asrAcousticProfile === "far" ? "sessionDetails.far" : "sessionDetails.waiting")}
                </summary>
                <div className="microphone-controls">
                  <label htmlFor="classbridge-microphone">{t("sessionTools.microphone")}</label>
                  <select
                    id="classbridge-microphone"
                    aria-label={t("sessionTools.recordingMicrophone")}
                    disabled={live.active || live.settling}
                    value={microphoneId}
                    onChange={(event) => chooseMicrophone(event.target.value)}
                  >
                    <option value="">{t("sessionTools.defaultMicrophone")}</option>
                    {microphoneId &&
                      !microphones.some((m) => m.deviceId === microphoneId) && (
                        <option value={microphoneId}>
                          {t("sessionTools.previousDevice")}
                        </option>
                      )}
                    {microphones
                      .filter((m) => m.deviceId !== "default")
                      .map((m, index) => (
                        <option key={m.deviceId} value={m.deviceId}>
                          {m.label || t("sessionTools.device", { number: index + 1 })}
                        </option>
                      ))}
                  </select>
                  <button
                    className="text-button"
                    type="button"
                    onClick={refreshMicrophones}
                    disabled={live.active || live.settling}
                  >
                    {t("sessionTools.refreshDevices")}
                  </button>
                  <span className="tiny muted">
                    {t("sessionDetails.current")}
                    {t(live.asrAcousticProfile === "near" ? "settings.near" : live.asrAcousticProfile === "far" ? "settings.far" : "sessionDetails.waiting")}{" "}
                    · {t("sessionDetails.next")}
                    {t(preferences.audio_processing_mode === "natural" ? "settings.natural" : "settings.standard")}
                  </span>
                  {deviceError && <span role="status">{t(deviceError)}</span>}
                  {live.appliedAudio && (
                    <span className="tiny muted">
                      {t("sessionDetails.browser")}
                      {(
                        [
                          ["echoCancellation", t("sessionDetails.echo")],
                          ["noiseSuppression", t("sessionDetails.noise")],
                          ["autoGainControl", t("sessionDetails.gain")],
                        ] as const
                      )
                        .map(
                          ([key, label]) =>
                            `${label}: ${t(live.appliedAudio?.[key] === undefined ? "settings.unreported" : live.appliedAudio[key] ? "sessionDetails.on" : "sessionDetails.off")}`,
                        )
                        .join(" · ")}
                      {t("sessionDetails.hardware")}
                    </span>
                  )}
                  {live.active && live.audioQuality && (
                    <span className="tiny muted">
                      {t("sessionDetails.peak", { peak: live.inputPeak.toFixed(2), window: Math.round(live.audioQuality.peak_window_ms) })}
                    </span>
                  )}
                  {live.active && live.audioQuality?.possible_clipping && (
                    <strong role="status">
                      {t("sessionDetails.clipping")}
                    </strong>
                  )}
                </div>
              </details>
            )}
            <div className="capture-right">
              <span>
                {session.retain_audio
                  ? session.mode === "demo"
                    ? t("sessionDetails.noDemoAudio")
                    : t("sessionDetails.retention", { count: preferences.audio_retention_days })
                  : t("sessionDetails.textOnly")}
              </span>
              <button
                className="text-button"
                disabled={live.active || live.settling || !audioAvailable}
                title={
                  audioAvailable
                    ? t("sessionDetails.reprocessHint")
                    : t("sessionDetails.noAudio")
                }
                onClick={async () => {
                  try {
                    await post(`/sessions/${session.id}/reprocess`);
                    notify(t("sessionDetails.reprocessQueued"));
                    refreshStatus();
                  } catch (e) {
                    notify(t("common.error"));
                  }
                }}
              >
                <RefreshCw size={12} />
                {t("sessionDetails.reprocess")}
              </button>
            </div>
            {!!Object.keys(live.latency).length && (
              <div className="latency-strip">
                {session.mode === "demo"
                  ? t("sessionExtra.simulatedLatency")
                  : t("sessionExtra.latency")}
                {Object.entries(live.latency)
                  .filter(
                    ([key, value]) =>
                      [
                        "source_first_ms",
                        "source_final_ms",
                        "final_source_to_translation_ms",
                        "translation_final_ms",
                        "translation_queue_ms",
                        "translation_model_first_ms",
                        "translation_model_final_ms",
                      ].includes(key) && typeof value === "number",
                  )
                  .map(([key, value]) => (
                    <span key={key}>
                      {(
                        {
                          source_first_ms: t("sessionExtra.source_first_ms"),
                          source_final_ms: t("sessionExtra.source_final_ms"),
                          final_source_to_translation_ms: t("sessionExtra.final_source_to_translation_ms"),
                          translation_final_ms: t("sessionExtra.translation_final_ms"),
                          translation_queue_ms: t("sessionExtra.translation_queue_ms"),
                          translation_model_first_ms: t("sessionExtra.translation_model_first_ms"),
                          translation_model_final_ms: t("sessionExtra.translation_model_final_ms"),
                        } as Record<string, string>
                      )[key] || key}{" "}
                      {Math.max(0, Math.round(Number(value)))}ms
                    </span>
                  ))}
              </div>
            )}
          </div>
        </details>
      </div>
      <CaptureStatus health={live.health} preparing={live.preparing} queue={live.queue}
        observedAt={live.healthObservedAt} active={live.active} settling={live.settling} flushing={live.flushing}
        browserBufferMs={live.browserBufferMs} connected={live.connection === "connected"}
        browserBufferWarning={live.browserBufferWarning}
        translationDelayed={live.segments.some(s => Object.values(s.translations ?? {}).some(lane => lane?.status === "failed"))}
        history={session.capture_diagnostic_history}/>
      {live.notice && (
        <div className="session-notice" role="alert">
          <span>{live.notice}</span>
          <button
            className="icon-button"
            aria-label={t("common.dismiss")}
            onClick={() => live.setNotice("")}
          >
            <X size={15} />
          </button>
        </div>
      )}
      <div className="mobile-tabs">
        {[
          ["subtitles", t("transcript.title"), FileText],
          ["summary", t("stage.highlights"), Sparkles],
          ["chat", t("chat.tab"), MessageSquare],
        ].map(([key, label, Icon]) => {
          const I = Icon as typeof FileText;
          return (
            <button
              key={String(key)}
              className={tab === key ? "active" : ""}
              onClick={() => {
                const next = key as typeof tab;
                setTab(next);
                if (next !== "subtitles") setSideTab(next);
              }}
            >
              <I size={16} />
              {String(label)}
            </button>
          );
        })}
      </div>
      <div
        className={`session-body ${!sidebar ? "side-collapsed" : ""} mobile-${tab} ${!focus && sideTab === "chat" && chatLayout === "balanced" ? "chat-balanced" : ""}`}
      >
        <SubtitleWorkspace onKnowledgePreset={applyKnowledgePreset} key={session.id} sessionId={session.id} notify={notify} segments={live.segments} gaps={live.gaps} languages={live.targetLanguages}
          fullscreenControls={<><span>{t(live.active && !live.preparing && !live.flushing ? "capture.recording" :
            live.flushing ? "capture.flushing" : `capture.${live.connection}`)} · {formatTime(live.elapsed)}</span>{captureControls}</>}
          showSource={preferences.show_original} jump={subtitleJump} fontSize={preferences.subtitle_size || 24} demo={session.mode === "demo"}
          controls={<>
            <h2>
              <AudioMark />
              {t("transcript.title")}<span>{t("transcript.count", { count: live.segments.length })}</span>
            </h2>
          </>} sourceActions={s => <>
                {s.speaker != null && (
                    <button
                      className="text-button"
                      disabled={live.active || live.settling}
                      title={t("sessionExtra.speakerHint")}
                      onClick={async () => {
                        const name = prompt(
                          t("sessionExtra.speakerPrompt", { speaker: s.speaker! }),
                          session.speaker_names?.[s.speaker!] || "",
                        );
                        if (name !== null) {
                          try {
                            await request(`/sessions/${session.id}/speakers`, {
                              method: "PATCH",
                              body: JSON.stringify({
                                mapping: {
                                  ...session.speaker_names,
                                  [s.speaker!]: name,
                                },
                              }),
                            });
                            refreshStatus();
                          } catch (e) {
                            notify(t("common.error"));
                          }
                        }
                      }}
                    >
                      {session.speaker_names?.[s.speaker] ||
                        t("sessionExtra.speaker", { speaker: s.speaker })}
                    </button>
                  )}
                {s.provenance === "user_correction" && <button className="text-button" onClick={() => void jumpEvidence(s.sentence_id, s.source_revision - 1)}>
                  {t("sessionExtra.corrected", { revision: s.source_revision - 1 })}
                </button>}

          </>}/>
        <aside className="insight-sidebar">
          <div className="insight-tabs">
            <button
              className={sideTab === "summary" ? "active" : ""}
              onClick={() => { setSideTab("summary"); setTab("summary"); }}
            >
              <Sparkles size={16} />
              {t("stage.highlights")}
            </button>
            <button
              className={sideTab === "chat" ? "active" : ""}
              onClick={() => { setSideTab("chat"); setTab("chat"); }}
            >
              <MessageSquare size={16} />
              {t("chat.tab")}
            </button>
          </div>
          <div
            className={`summary-container ${sideTab === "summary" ? "side-active" : ""}`}
          >
            <StagePanel
              stages={session.stages || []}
              segments={live.segments}
              busy={busy}
              generate={() => void summarize()}
              jump={(id, revision) => void jumpEvidence(id, revision)}
            />
          </div>
          <div
            className={`chat-container ${sideTab === "chat" ? "side-active" : ""}`}
          >
            <Chat
              sessionId={session.id}
              mode={session.mode}
              kind={session.kind}
              onCitation={citation}
              layout={chatLayout}
              onLayout={changeChatLayout}
              onToggleFocus={() => changeChatLayout(chatLayout === "focus" ? previousChatLayout.current : "focus")}
            />
          </div>
        </aside>
      </div>
      <div className="capture-bar" aria-label={t("capture.controls")}>
        <div className="capture-left">
          <span
            className={`connection-dot ${live.connection === "connected" ? "connected" : ""}`}
          />
          <strong className="capture-connection">{t(`capture.${live.connection}`)}</strong>
          <div className="capture-divider" />
          <span className="capture-time" title={t("capture.time")}>
            {formatTime(live.elapsed)}
            <small>/ 105:00</small>
          </span>
          {session.mode === "real" && (
            <div
              className="volume-meter"
              title={t("capture.volume", { value: Math.round(live.level * 100) })}
            >
              <Volume2 size={16} />
              <div>
                <i style={{ width: `${Math.min(100, live.level * 400)}%` }} />
              </div>
            </div>
          )}
        </div>
        {captureControls}
      </div>
      {!!session.tasks?.some(
        (t) =>
          t.kind === "export" || t.status === "failed" || t.status === "retry",
      ) && (
        <details className="task-status">
          <summary>
            {t("sessionExtra.tasks", { count: session.tasks.filter(
              (task) => task.status === "failed" || task.status === "retry",
            ).length })}
          </summary>
          {session.tasks
            .filter(
              (t) =>
                t.kind === "export" ||
                t.status === "failed" ||
                t.status === "retry",
            )
            .map((task) => (
              <p key={task.id}>
                {(
                  {
                    translate: t("sessionExtra.translate"),
                    index_segment: t("sessionExtra.index_segment"),
                    summarize: t("sessionExtra.summarize"),
                    reprocess: t("sessionExtra.reprocess"),
                    export: t("sessionExtra.export"),
                  } as Record<string, string>
                )[task.kind] || task.kind}{" "}
                ·{" "}
                {(
                  {
                    retry: t("sessionExtra.retry"),
                    failed: t("sessionExtra.failed"),
                    completed: t("sessionExtra.completed"),
                    pending: t("sessionExtra.pendingTask"),
                    running: t("sessionExtra.running"),
                  } as Record<string, string>
                )[task.status] || task.status}
                {task.error && `: ${t("common.error")}`}
                {task.kind === "export" && task.status === "completed" && (
                  <a
                    className="text-button"
                    href={`/api/sessions/${session.id}/exports/${task.id}/file`}
                    download
                  >
                    {t("sessionExtra.download")}
                  </a>
                )}
              </p>
            ))}
        </details>
      )}
      {selectedSource?.kind === "document" && selectedSource.document_id && (
        <DeferredView key="document-preview" load={loadDocumentPreview} props={{ documentId: selectedSource.document_id,
          chunkId: selectedSource.chunk_id, page: selectedSource.page, quote: selectedSource.quote,
          close: () => setSelectedSource(null) }}/>
      )}
      {deleteOpen && <Dialog title={t("workspace.remove")} busy={deleteBusy} close={() => setDeleteOpen(false)}>
        <SessionDeleteDetails session={session}/>
        {deleteError && <p role="alert">{deleteError}</p>}
        <Button variant="secondary" disabled={deleteBusy} onClick={() => setDeleteOpen(false)}>{t("folders.cancel")}</Button>
        <Button variant="destructive" disabled={deleteBusy || live.active || live.settling} onClick={async () => {
          setDeleteBusy(true);
          setDeleteError("");
          try {
            await deleteSession(session.id);
            setDeleteOpen(false);
          } catch (error) {
            setDeleteError(error instanceof Error ? error.message : t("common.error"));
          } finally { setDeleteBusy(false); }
        }}>{t(deleteBusy ? "workspace.removing" : "workspace.remove")}</Button>
      </Dialog>}
      {documentsOpen && (
        <Dialog title={t("sessionTools.documents")} className="session-documents" close={() => setDocumentsOpen(false)}>
            <div className="modal-title">
              <h2>{t("sessionTools.documents")}</h2>
              <button
                className="icon-button"
                aria-label={t("sessionExtra.closeDocuments")}
                onClick={() => setDocumentsOpen(false)}
              >
                <X size={20} />
              </button>
            </div>
            <DeferredView key="session-library" load={loadSessionLibrary} props={{ sessionId: session.id,
              defaultMode: session.mode, notify }}/>
        </Dialog>
      )}
      {selectedSource?.kind === "sentence" && (
        <div className="source-popover" role="dialog" aria-label={t("sessionExtra.quote")}>
          <div>
            <strong>
              {t("sessionExtra.evidence", { revision: selectedSource.source_revision || 1 })}
            </strong>
            <button
              className="icon-button"
              aria-label={t("sessionExtra.closeQuote")}
              onClick={() => setSelectedSource(null)}
            >
              <X size={16} />
            </button>
          </div>
          <blockquote>{selectedSource.quote}</blockquote>
          {selectedSource.session_id &&
            selectedSource.session_id !== session.id && (
              <button
                className="text-button"
                disabled={live.active || live.settling}
                onClick={() => {
                  openSession(selectedSource.session_id!);
                  setSelectedSource(null);
                }}
              >
                {t("sessionExtra.openSource")}
              </button>
            )}
        </div>
      )}
    </div>
  );
}
function AudioMark() {
  return (
    <span className="audio-mark">
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}
