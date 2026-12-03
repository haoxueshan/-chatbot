import { applySubtitlePreset, subtitlePresets, type SubtitlePreset, type SubtitleDisplay } from "../lib/subtitleLayout";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowDown, Eye, EyeOff, Maximize2, Mic, Minimize2 } from "lucide-react";
import { useI18n } from "../i18n/I18nProvider";
import { formatTime } from "../lib/api";
import { buildTimeline, incidentCode, type TimelineEntry } from "../lib/timeline";
import { translationLanguageLabel, type TargetLanguage } from "../lib/translationLanguages";
import { readSubtitleDisplay, subtitleGeometry, subtitleLayouts, type SubtitleLayout, type SubtitlePanelId } from "../lib/subtitleLayout";
import type { BridgeEvent, Segment } from "../lib/types";
import { useSubtitleFullscreen } from "../lib/useSubtitleFullscreen";
import { useTranscriptViewport } from "../lib/useTranscriptViewport";
import { TranscriptSegment } from "./TranscriptSegment";
import { TranscriptViewportRow } from "./TranscriptViewportRow";

type Jump = { id: string; token: number };
type Anchor = { key: string; time: number; inside: number };
type ReadingPosition = { following: boolean; anchor?: Anchor };
type PanelReading = { size?: number; time?: boolean };

function anchorIndex(items: TimelineEntry[], anchor: Anchor): number {
  const exact = items.findIndex(item => item.key === anchor.key);
  if (exact >= 0) return exact;
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (items[middle].time < anchor.time) low = middle + 1;
    else high = middle;
  }
  return Math.min(low, items.length - 1);
}
type PanelProps = {
  id: SubtitlePanelId;
  items: TimelineEntry[];
  positions: Map<SubtitlePanelId, ReadingPosition>;
  detailKeys: Set<string>;
  restore: number;
  subscribe: (id: SubtitlePanelId, apply: (anchor: Anchor) => void) => () => void;
  onAnchor: (id: SubtitlePanelId, anchor: Anchor) => void;
  showTime: boolean;
  defaultFollow?: boolean;
  defaultFontSize: number;
  updateReading: (settings: PanelReading) => void;
  openFullscreen: () => void;
  copyPanel: () => void;
  language?: TargetLanguage;
  fontSize: number;
  demo: boolean;
  jump?: Jump | null;
  sourceActions?: (source: Segment) => ReactNode;
  divider?: ReactNode;
};

function SubtitlePanel({ id, items, language, fontSize, demo, jump, sourceActions, divider, positions, detailKeys, restore, subscribe,
  onAnchor, showTime, defaultFollow, defaultFontSize, updateReading, openFullscreen, copyPanel,
}: PanelProps) {
  const { t, language: locale } = useI18n();
  const list = useRef<HTMLDivElement>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const following = useRef(positions.get(id)?.following ?? defaultFollow ?? true);
  const [followingView, setFollowing] = useState(following.current);
  const expectedTop = useRef<number>();
  const lastAnchor = useRef("");
  const appliedRestore = useRef<number>();
  const [highlight, setHighlight] = useState("");
  const viewport = useTranscriptViewport(items, list, following, `${fontSize}:${locale}`);
  const isSource = language === undefined;
  const label = isSource ? t("subtitles.source") : t("subtitles.language", { language: translationLanguageLabel(language) });

  const followLatest = () => {
    positions.set(id, { following: true });
    following.current = true;
    setFollowing(true);
    if (viewport.enabled) viewport.scrollToIndex(items.length - 1);
    else bottom.current?.scrollIntoView({ behavior: "auto" });
  };
  const seek = (anchor: Anchor) => {
    const index = anchorIndex(items, anchor);
    if (index < 0) return;
    following.current = false;
    setFollowing(false);
    const item = items[index];
    const inside = item.key === anchor.key ? anchor.inside : 0;
    const el = list.current;
    if (viewport.enabled) viewport.scrollToIndex(index, Math.max(0, inside));
    else if (el) {
      const node = [...el.querySelectorAll<HTMLElement>("[data-timeline-key]")].find(row => row.dataset.timelineKey === item.key);
      if (node && el.scrollTo) {
        const top = el.scrollTop + node.getBoundingClientRect().top - el.getBoundingClientRect().top + inside;
        el.scrollTo({ top, behavior: "auto" });
        expectedTop.current = el.scrollTop;
      }
    }
    positions.set(id, { following: false, anchor: { key: item.key, time: item.time, inside } });
  };
  const remember = () => {
    const el = list.current;
    if (!el?.clientHeight) return;
    const geometry = viewport.enabled ? viewport.anchor() : undefined;
    const panelTop = el.getBoundingClientRect().top;
    const row = geometry ? undefined : [...el.querySelectorAll<HTMLElement>("[data-timeline-key]")]
      .find(node => node.getBoundingClientRect().bottom > panelTop);
    const entry = geometry ? items[geometry.index] : items.find(item => item.key === row?.dataset.timelineKey);
    if (!entry) return;
    const inside = geometry?.inside ?? (row ? panelTop - row.getBoundingClientRect().top : 0);
    const anchor = { key: entry.key, time: entry.time, inside };
    positions.set(id, { following: following.current, anchor });
    return anchor;
  };
  const rememberRef = useRef(remember);
  rememberRef.current = remember;
  const seekRef = useRef(seek);
  seekRef.current = seek;
  useLayoutEffect(() => {
    const unsubscribe = subscribe(id, anchor => seekRef.current({ ...anchor, inside: 0 }));
    return () => { rememberRef.current(); unsubscribe(); };
  }, [id, subscribe]);
  useLayoutEffect(() => {
    const token = restore;
    if (appliedRestore.current === token) return;
    const position = positions.get(id);
    if (position?.anchor && !items.length) return;
    appliedRestore.current = token;
    if (position?.following !== false) {
      if (restore) followLatest();
    } else if (position.anchor) seek(position.anchor);
  }, [restore, id, items.length]);
  useLayoutEffect(() => {
    const el = list.current;
    if (!el || viewport.enabled || !following.current) return;
    let frame: number | undefined;
    const schedule = () => {
      if (frame !== undefined) return;
      frame = window.requestAnimationFrame(() => {
        frame = undefined;
        const top = Math.max(0, el.scrollHeight - el.clientHeight);
        if (following.current && Math.abs(top - el.scrollTop) > 1) el.scrollTo({ top, behavior: "auto" });
      });
    };
    const resize = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : undefined;
    resize?.observe(el);
    const tail = bottom.current?.previousElementSibling;
    if (tail) resize?.observe(tail);
    schedule();
    return () => {
      resize?.disconnect();
      if (frame !== undefined) window.cancelAnimationFrame(frame);
    };
  }, [items, viewport.enabled, followingView]);
  const handledJump = useRef<number>();
  useLayoutEffect(() => {
    if (!isSource || !jump || handledJump.current === jump.token) return;
    const index = items.findIndex(item => item.kind === "segment" && item.segment.sentence_id === jump.id);
    if (index < 0) return;
    following.current = false;
    setFollowing(false);
    handledJump.current = jump.token;
    setHighlight(items[index].key);
    positions.set(id, { following: false, anchor: { key: items[index].key, time: items[index].time, inside: 0 } });
    if (viewport.enabled) viewport.scrollToIndex(index);
    else document.getElementById(`sentence-${jump.id}`)?.scrollIntoView({ behavior: "auto", block: "center" });
  }, [isSource, jump, items, viewport.enabled, viewport.scrollToIndex]);
  useLayoutEffect(() => {
    if (!highlight) return;
    const timer = setTimeout(() => setHighlight(""), 5000);
    return () => clearTimeout(timer);
  }, [highlight, jump]);

  return (
    <section className="subtitle-pane" data-subtitle-panel={isSource ? "source" : `translation:${language}`} aria-label={label}>
      <header className="subtitle-pane-header">
        <h3>{label}</h3>
        {!followingView && !!items.length ? <button type="button" className="follow-button" onClick={followLatest}>
          <ArrowDown size={14}/>{t("transcript.latest")}
        </button> : <span>{t("transcript.count", { count: items.length })}</span>}
        <details className="subtitle-view-options subtitle-reading-options">
          <summary>{t("subtitles.font")}</summary>
          <div className="subtitle-view-menu">
            <label>{t("subtitles.font")} <input type="range" min={14} max={64} value={fontSize}
              onChange={event => updateReading({ size: Number(event.target.value) })}/><output>{fontSize}</output></label>
            <button type="button" className="text-button" onClick={() => updateReading({ size: defaultFontSize })}>{t("subtitles.resetFont")}</button>
            <label><input type="checkbox" checked={showTime} onChange={() => updateReading({ time: !showTime })}/>{t("subtitles.time")}</label>
            <button type="button" className="text-button" disabled={!items.length} onClick={copyPanel}>{t("subtitles.copyPanel")}</button>
            <button type="button" className="text-button" onClick={followLatest}>{t("subtitles.follow")}</button>
          </div>
        </details>
        <button type="button" className="icon-button" aria-label={`${t("subtitles.fullscreenPanel")} · ${label}`} onClick={openFullscreen}><Maximize2 size={15}/></button>
      </header>
      <div className={`${isSource ? "subtitle-list" : "language-subtitle-list"} subtitle-scroller${viewport.enabled ? " is-virtualized" : ""}`}
        role="region" aria-label={isSource ? t("transcript.region") : label} tabIndex={0} ref={list}
        data-total-count={items.length} data-virtualized={viewport.enabled}
        onScroll={() => {
          const el = list.current;
          if (!el) return;
          viewport.onScroll();
          const programmatic = (viewport.enabled && viewport.programmaticScroll()) ||
            (expectedTop.current !== undefined && Math.abs(expectedTop.current - el.scrollTop) < 1);
          expectedTop.current = undefined;
          if (!programmatic) {
            following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
            setFollowing(following.current);
          }
          const anchor = remember();
          if (!programmatic && anchor && lastAnchor.current !== anchor.key) {
            lastAnchor.current = anchor.key;
            onAnchor(id, anchor);
          }
        }}>
        {!items.length && (isSource ? <div className="subtitle-empty">
          <span className="empty-mic"><Mic size={35}/></span>
          <span className="eyebrow">{t("sessionExtra.ready")}</span>
          <h2>{t("transcript.empty")}</h2>
          <p>{t(demo ? "transcript.demoHint" : "transcript.realHint")}</p>
        </div> : <p className="subtitle-wait">{t("subtitles.waitFinal")}</p>)}
        {viewport.enabled && <div aria-hidden="true" style={{ height: viewport.before }}/>}
        {items.slice(viewport.start, viewport.end).map(item => {
          const content = item.kind === "gap" ? <div key={item.key} className="gap-marker" data-timeline-key={item.key}>
            {formatTime(item.time)} · {t(`diagnostics.incident.${incidentCode(item.related)}`)}
            {incidentCode(item.related) === "unknown" && <> · {Array.from(new Set(item.related.map(e => e.message).filter(Boolean))).join(" · ") || t("diagnostics.incident.pending")}</>}
          </div> : <TranscriptSegment key={item.key} segment={item.segment} language={language} fontSize={fontSize} showTime={showTime}
            highlighted={item.key === highlight} detailsOpen={detailKeys.has(item.key)}
            onDetailsToggle={open => open ? detailKeys.add(item.key) : detailKeys.delete(item.key)}
            actions={isSource ? sourceActions?.(item.segment) : undefined}/>;
          return viewport.enabled ?
            <TranscriptViewportRow key={item.key} id={item.key} register={viewport.register}>{content}</TranscriptViewportRow> : content;
        })}
        {viewport.enabled && <div aria-hidden="true" style={{ height: viewport.after }}/>}
        <div ref={bottom} className="subtitle-bottom"/>
      </div>
      {divider}
    </section>
  );
}

export function SubtitleWorkspace({ sessionId, segments, gaps, languages, showSource, jump, fontSize, demo, sourceActions, controls, fullscreenControls, notify, onKnowledgePreset }: {
  sessionId: string;
  segments: Segment[];
  gaps: BridgeEvent[];
  languages: TargetLanguage[];
  showSource: boolean;
  jump: Jump | null;
  fontSize: number;
  demo: boolean;
  sourceActions: (segment: Segment) => ReactNode;
  controls: ReactNode;
  fullscreenControls: ReactNode;
  notify: (message: string) => void;
  onKnowledgePreset?: (panel: "summary" | "chat" | null) => void;
}) {
  const { t } = useI18n();
  const [manualCopy, setManualCopy] = useState<string | null>(null);
  const [normalDisplay, setNormalDisplay] = useState(() => readSubtitleDisplay(sessionId, showSource, languages));
  const [fullDisplay, setFullDisplay] = useState<typeof normalDisplay | null>(null);
  const [preset, setPreset] = useState<SubtitlePreset | "">("");
  const beforeProjection = useRef<SubtitlePreset | "">("");
  const [presetLanguage, setPresetLanguage] = useState<TargetLanguage | undefined>(languages[0]);
  const originalLayout = useRef<SubtitleDisplay>();
  const display = fullDisplay ?? normalDisplay;
  const setDisplay: typeof setNormalDisplay = fullDisplay ? update => setFullDisplay(old =>
    old ? typeof update === "function" ? update(old) : update : old) : setNormalDisplay;
  const workspace = useRef<HTMLElement>(null);
  const positions = useRef(new Map<SubtitlePanelId, ReadingPosition>());
  const details = useRef(new Map<SubtitlePanelId, Set<string>>());
  const subscribers = useRef(new Map<SubtitlePanelId, (anchor: Anchor) => void>());
  const subscribe = useRef((id: SubtitlePanelId, apply: (anchor: Anchor) => void) => {
    subscribers.current.set(id, apply);
    return () => { subscribers.current.delete(id); };
  }).current;
  const snapshot = useRef<Map<SubtitlePanelId, ReadingPosition>>();
  const [restore, setRestore] = useState(0);
  const trigger = useRef<HTMLElement | null>(null);
  const fullscreen = useSubtitleFullscreen(workspace, () => {
    setFullDisplay(null);
    const previousPreset = beforeProjection.current;
    setPreset(old => old === "projection" ? previousPreset : old);
    const prior = snapshot.current;
    if (prior) {
      positions.current = new Map(prior);
      setRestore(old => old + 1);
    }
    snapshot.current = undefined;
    window.requestAnimationFrame(() => {
      if (trigger.current?.isConnected) trigger.current.focus();
      else workspace.current?.querySelector<HTMLButtonElement>(".subtitle-fullscreen-button")?.focus();
    });
  });
  const openFullscreen = (kind?: SubtitlePanelId | "translations", override = display) => {
    if (!fullscreen.mode) {
      trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      snapshot.current = new Map(positions.current);
    }
    const next = (kind === "translations") ? { ...display, source: false } : kind ? {
      ...display, source: kind === "source", active: kind,
      hidden: languages.filter(code => `translation:${code}` !== kind),
    } : override;
    setFullDisplay(next);
    fullscreen.enter();
  };
  const switchPreset = (next: SubtitlePreset | "") => {
    if (!next) {
      if (originalLayout.current) setNormalDisplay(originalLayout.current);
      originalLayout.current = undefined;
      setPreset("");
      onKnowledgePreset?.(null);
      return;
    }
    const layout = applySubtitlePreset(display, next, languages, presetLanguage);
    if (!layout) return;
    if (next === "projection") {
      beforeProjection.current = preset;
      setPreset(next);
      openFullscreen(undefined, layout);
      return;
    }
    originalLayout.current ??= normalDisplay;
    setPreset(next);
    setDisplay(layout);
    onKnowledgePreset?.(next === "study" ? "summary" : next === "chat" ? "chat" : null);
  };
  const grid = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 900, height: 600 });
  const drag = useRef<{ id: SubtitlePanelId; right: SubtitlePanelId; x: number; leftWeight: number; rightWeight: number }>();
  useLayoutEffect(() => {
    const el = grid.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const { clientWidth: width, clientHeight: height } = el;
      if (width && height) setSize(old => old.width === width && old.height === height ? old : { width, height });
    };
    const observer = new ResizeObserver(update);
    observer.observe(el);
    update();
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    try { window.localStorage.setItem(`classbridge.subtitles.v1:${sessionId}`, JSON.stringify(normalDisplay)); }
    catch { /* Layout preferences can be used without storage. */ }
  }, [normalDisplay, sessionId]);
  useEffect(() => {
    if (jump) {
      fullscreen.close();
      setNormalDisplay(old => ({ ...old, source: true, active: "source" }));
    }
  }, [jump]);
  const timeline = useMemo(() => buildTimeline(segments, gaps), [segments, gaps]);
  const finalized = useMemo(() => timeline.filter(item => item.kind === "segment" && item.segment.source_final), [timeline]);
  const panels: { id: SubtitlePanelId; language?: TargetLanguage; label: string }[] = [
    ...(display.source ? [{ id: "source" as const, label: t("subtitles.source") }] : []),
    ...languages.filter(language => !display.hidden.includes(language)).map(language => ({
      id: `translation:${language}` as const, language, label: translationLanguageLabel(language),
    })),
  ];
  const geometry = subtitleGeometry(display.layout, panels.length, size.width, size.height);
  const selected = panels.find(panel => panel.id === display.active) ?? panels[0];
  const rendered = geometry.layout === "tabs" && selected ? [selected] : panels;
  const adjust = geometry.layout === "horizontal" && rendered.length > 1;
  const weights = rendered.map(({ id }) => {
    const value = display.ratios[id];
    return typeof value === "number" && Number.isFinite(value) ? Math.max(0.05, Math.min(3, value)) : 1;
  });
  const total = weights.reduce((a, b) => a + b, 0);
  const resize = (left: SubtitlePanelId, right: SubtitlePanelId, leftWeight: number, rightWeight: number, change: number) => {
    const min = Math.min(0.45 * (leftWeight + rightWeight), 150 * total / size.width);
    const newLeft = Math.max(min, Math.min(leftWeight + rightWeight - min, leftWeight + change));
    setDisplay(old => ({ ...old, ratios: { ...old.ratios, [left]: newLeft, [right]: leftWeight + rightWeight - newLeft } }));
  };
  const copy = async (source: boolean, targets: TargetLanguage[]) => {
    const text = timeline.flatMap(item => {
      if (item.kind === "gap") return source ? [`${formatTime(item.time)} · ${t(`diagnostics.incident.${incidentCode(item.related)}`)}`] : [];
      const segment = item.segment;
      const lines = source ? [
        `${t("subtitles.source")} · ${t(segment.source_status === "interrupted" ? "transcript.uncertain" : segment.source_final ? "transcript.final" : "transcript.partial")}`,
        segment.text,
      ] : [];
      for (const language of targets) {
        const lane = segment.translations?.[language];
        if (lane?.status === "final" && lane.text) lines.push(translationLanguageLabel(language), lane.text);
      }
      return lines.length ? [[formatTime(item.time), ...lines].join("\n")] : [];
    }).join("\n\n");
    if (!text) return;
    try { await navigator.clipboard.writeText(text); notify(t("transcript.copied")); }
    catch { setManualCopy(text); }
  };
  const toggleSource = () => setDisplay(old => ({ ...old, source: !old.source }));
  return <section ref={workspace} className={`subtitle-panel subtitle-workspace${fullscreen.mode === "css" ? " subtitle-maximized" : ""}`}
    data-fullscreen={fullscreen.mode ?? undefined} data-preset={preset || undefined} aria-label={t("subtitles.workspace")}>
    {fullDisplay && <div className="subtitle-fullscreen-status">{fullscreenControls}</div>}
    <div className="subtitle-toolbar">
      {controls}
      {!fullDisplay && <details className="subtitle-view-options subtitle-preset-options">
        <summary>{t("workspace.preset")}</summary>
        <div className="subtitle-view-menu">
          {languages.length > 1 && <label>{t("workspace.language")}
            <select value={languages.includes(presetLanguage!) ? presetLanguage : languages[0]}
              onChange={e => setPresetLanguage(e.target.value as TargetLanguage)}>
              {languages.map(code => <option key={code} value={code}>{translationLanguageLabel(code)}</option>)}
            </select>
          </label>}
          {!languages.length && <small>{t("workspace.noLanguage")}</small>}
          {subtitlePresets.map(item => <button className="text-button" type="button" key={item}
            aria-pressed={preset === item} disabled={!languages.length && ["bilingual", "translation", "multilingual"].includes(item)}
            onClick={e => {
              const details = e.currentTarget.closest("details");
              if (details) details.open = false;
              switchPreset(item);
            }}>{t(`workspace.${item}`)}</button>)}
          <button className="text-button" type="button" disabled={!originalLayout.current} onClick={() => switchPreset("")}>
            {t("workspace.restore")}
          </button>
        </div>
      </details>}
      <details className="subtitle-view-options subtitle-copy-options">
        <summary>{t("subtitles.copy")}</summary>
        <div className="subtitle-view-menu">
          <button type="button" className="text-button" disabled={!segments.length} onClick={() => void copy(true, languages)}>{t("transcript.copyAll")}</button>
          <button type="button" className="text-button" disabled={!segments.length || !panels.length}
            onClick={() => void copy(rendered.some(panel => panel.id === "source"), rendered.flatMap(panel => panel.language ? [panel.language] : []))}>{t("subtitles.copyVisible")}</button>
        </div>
      </details>
      <button type="button" className="text-button" aria-pressed={display.source}
        aria-label={t(display.source ? "transcript.hide" : "transcript.show")} onClick={toggleSource}>
        {display.source ? <Eye size={15}/> : <EyeOff size={15}/>}
        <span>{t(display.source ? "transcript.hide" : "transcript.show")}</span>
      </button>
      <details className="subtitle-view-options">
        <summary>{t("subtitles.visibility")}</summary>
        <div className="subtitle-view-menu">
          <label><input type="checkbox" checked={display.source} onChange={toggleSource}/>{t("subtitles.source")}</label>
          {languages.map(language => <label key={language}><input type="checkbox" checked={!display.hidden.includes(language)}
            onChange={() => setDisplay(old => ({ ...old, hidden: old.hidden.includes(language) ?
              old.hidden.filter(code => code !== language) : [...old.hidden, language] }))}/>
            {translationLanguageLabel(language)}
          </label>)}
          <button type="button" className="text-button" onClick={() => setDisplay(old => ({ ...old, source: true, hidden: [] }))}>{t("subtitles.showAll")}</button>
          <label className="subtitle-layout-control">{t("subtitles.layout")}
            <select value={display.layout} onChange={event => {
              const layout = event.target.value as SubtitleLayout;
              setDisplay(old => ({ ...old, layout }));
            }}>
              {subtitleLayouts.map(layout => <option key={layout} value={layout}>{t(`subtitles.${layout}`)}</option>)}
            </select>
          </label>
          <label><input type="checkbox" checked={display.sync} onChange={() => setDisplay(old => ({ ...old, sync: !old.sync }))}/>{t("subtitles.sync")}</label>
          {languages.some(language => !display.hidden.includes(language)) && <button type="button" className="text-button"
            onClick={() => openFullscreen("translations")}>{t("subtitles.translationsFullscreen")}</button>}
        </div>
      </details>
      <button type="button" className="text-button subtitle-fullscreen-button" onClick={() => fullDisplay ? fullscreen.close() : openFullscreen()}>
        {fullDisplay ? <Minimize2 size={15}/> : <Maximize2 size={15}/>}
        {t(fullDisplay ? "subtitles.exitFullscreen" : "subtitles.fullscreen")}
      </button>
    </div>
    {manualCopy !== null && <div className="subtitle-manual-copy">
      <label>{t("transcript.manualCopy")}<textarea aria-label={t("transcript.copyAll")} rows={5} value={manualCopy} readOnly
        onFocus={event => event.currentTarget.select()}/></label>
      <button type="button" className="text-button" onClick={() => setManualCopy(null)}>{t("common.dismiss")}</button>
    </div>}
    {geometry.layout === "tabs" && panels.length > 1 && <div className="subtitle-panel-tabs" aria-label={t("subtitles.visibility")}>
      {panels.length > 5 || size.width < 550 ? <select aria-label={t("subtitles.activePanel")} value={selected?.id}
        onChange={event => {
          const id = event.target.value as SubtitlePanelId;
          setDisplay(old => ({ ...old, active: id }));
        }}>
        {panels.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
      </select> : panels.map(({ id, label }) => <button type="button" key={id} aria-pressed={id === selected?.id}
        onClick={() => setDisplay(old => ({ ...old, active: id }))}>{label}</button>)}
    </div>}
    <div ref={grid} className="subtitle-grid" data-subtitle-layout={geometry.layout} style={{
      gridTemplateColumns: adjust ? weights.map(weight => `minmax(0, ${weight}fr)`).join(" ") : `repeat(${geometry.columns}, minmax(0, 1fr))`,
    }}>
      {!rendered.length && <div className="subtitle-no-panels">
        <p>{t("subtitles.empty")}</p>
        <button type="button" className="secondary" onClick={toggleSource}>{t("transcript.show")}</button>
        <button type="button" className="text-button" onClick={() => setDisplay(old => ({ ...old, source: true, hidden: [] }))}>{t("subtitles.showAll")}</button>
      </div>}
      {rendered.map(({ id, language }, index) => {
        const right = adjust ? rendered[index + 1]?.id : undefined;
        let detailKeys = details.current.get(id);
        if (!detailKeys) { detailKeys = new Set(); details.current.set(id, detailKeys); }
        return <SubtitlePanel key={id} id={id} language={language} items={id === "source" ? timeline : finalized}
          fontSize={typeof display.reading[id]?.size === "number" ? Math.max(14, Math.min(64, display.reading[id]!.size!)) : fontSize}
          defaultFontSize={fontSize} defaultFollow={display.follow} showTime={display.reading[id]?.time !== false}
          updateReading={settings => setDisplay(old => ({ ...old, reading: {
            ...old.reading, [id]: { ...old.reading[id], ...settings },
          } }))}
          demo={demo} jump={jump} sourceActions={sourceActions} positions={positions.current} detailKeys={detailKeys} restore={restore}
          subscribe={subscribe} onAnchor={(origin, anchor) => {
            if (display.sync) for (const [other, seek] of subscribers.current) if (other !== origin) seek(anchor);
          }} openFullscreen={() => openFullscreen(id)}
          copyPanel={() => void copy(id === "source", language ? [language] : [])}
          divider={right && <button type="button" role="separator" aria-orientation="vertical" tabIndex={0}
            aria-label={t("subtitles.resize")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(100 * weights[index] / (weights[index] + weights[index + 1]))}
            className="subtitle-divider"
            onPointerDown={event => {
              event.currentTarget.setPointerCapture(event.pointerId);
              drag.current = { id, right, x: event.clientX, leftWeight: weights[index], rightWeight: weights[index + 1] };
            }}
            onPointerMove={event => {
              const start = drag.current;
              if (start?.id === id) resize(start.id, start.right, start.leftWeight, start.rightWeight, (event.clientX - start.x) * total / size.width);
            }}
            onLostPointerCapture={() => { drag.current = undefined; }}
            onKeyDown={event => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              event.preventDefault();
              resize(id, right, weights[index], weights[index+1], event.key === "ArrowRight" ? 0.075 : -0.075);
            }}/>}
        />;
      })}
    </div>
  </section>;
}
