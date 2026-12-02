import type { TargetLanguage } from "./translationLanguages";
import type {
  BridgeEvent,
  Segment,
  SegmentTranslations,
  SourceState,
  TranslationSnapshot,
} from "./types";
export interface TranscriptState {
  sessionId: string;
  targetLanguages: TargetLanguage[];
  sources: Record<string, SourceState>;
  translations: Record<string, Partial<Record<TargetLanguage, TranslationSnapshot>>>;
  seen: string[];
  lastSeq: number;
  clearedSeq: number;
  controlSeq: number;
  closedStreams: string[];
  activeStream?: string;
}
export const identity = (s: Pick<Segment, "stream_id" | "sentence_id">) =>
  `${s.stream_id}:${s.sentence_id}`;
const keyOf = (e: BridgeEvent) =>
  identity({ stream_id: e.stream_id!, sentence_id: e.sentence_id! });
const seqOf = (e: BridgeEvent) => e.snapshot_seq ?? e.event_seq ?? 0;

export function initialTranscript(
  sessionId: string,
  segments: Segment[] = [],
  unconfirmed: Segment[] = [],
  targets: TargetLanguage | TargetLanguage[] | null = "zh-CN",
): TranscriptState {
  const state: TranscriptState = {
    sessionId,
    targetLanguages: Array.isArray(targets) ? targets : targets === null ? [] : [targets],
    sources: {},
    translations: {},
    seen: [],
    lastSeq: 0,
    clearedSeq: 0,
    controlSeq: 0,
    closedStreams: [],
  };
  return mergeTranscriptSnapshot(state, [...unconfirmed, ...segments]);
}

type SnapshotBatch = { sourceChanged: boolean; translationsChanged: boolean };

export function mergeTranscriptSnapshot(state: TranscriptState, segments: Segment[], sequence?: number): TranscriptState {
  if (!segments.length || (sequence !== undefined && state.clearedSeq > 0 && sequence <= state.clearedSeq)) return state;
  const batch: SnapshotBatch = { sourceChanged: false, translationsChanged: false };
  const next = { ...state, sources: { ...state.sources }, translations: { ...state.translations } };
  for (const segment of segments) {
    const event: BridgeEvent = {
      ...segment,
      session_id: state.sessionId,
      event_id: `snapshot:${identity(segment)}:${segment.source_revision}`,
      event_seq: 0,
      snapshot_seq: sequence ?? segment.source_event_seq,
      type: segment.source_status === "interrupted" || segment.status === "interrupted" ? "transcript.interrupted" : "segment.updated",
    };
    if (!event.stream_id || !event.sentence_id || !afterClear(state, event)) continue;
    if (event.type === "transcript.interrupted") applySourceEvent(next, event, batch);
    else applySegmentUpdated(next, event, batch);
  }
  if (!batch.sourceChanged && !batch.translationsChanged) return state;
  return {
    ...next,
    sources: batch.sourceChanged ? next.sources : state.sources,
    translations: batch.translationsChanged ? next.translations : state.translations,
  };
}

export function withTargetLanguages(state: TranscriptState, languages: TargetLanguage[]): TranscriptState {
  return state.targetLanguages.length === languages.length &&
    state.targetLanguages.every((code, index) => code === languages[index])
    ? state : { ...state, targetLanguages: languages };
}

// This handler owns source lifecycle. It never writes the translation map.
export function applySourceEvent(
  state: TranscriptState,
  event: BridgeEvent,
  batch?: SnapshotBatch,
): TranscriptState {
  const key = keyOf(event),
    old = state.sources[key],
    revision = event.source_revision || 1;
  const partial = event.type === "transcript.partial";
  const interrupted =
    event.type === "transcript.interrupted" ||
    event.source_status === "interrupted";
  if (
    partial &&
    (state.closedStreams.includes(event.stream_id!) ||
      (state.activeStream && state.activeStream !== event.stream_id))
  )
    return state;
  if (
    old &&
    (revision < old.revision ||
      ((partial || interrupted) && ["final", "retired"].includes(old.status)))
  )
    return state;
  if (old?.status === "retired" && revision === old.revision) return state;
  if (partial && old?.status === "interrupted") return state;
  if (old && seqOf(event) && seqOf(event) < (old.source_event_seq || 0))
    return state;
  // A same-version snapshot cannot silently rewrite an already authoritative final.
  if (
    old?.status === "final" &&
    revision === old.revision &&
    event.text !== undefined &&
    event.text !== old.text
  )
    return state;
  const status =
    event.status === "retired"
      ? "retired"
      : interrupted
        ? "interrupted"
        : partial
          ? "partial"
          : "final";
  const text = event.text ?? old?.text ?? "";
  const value: SourceState = {
    sentence_id: event.sentence_id!,
    stream_id: event.stream_id!,
    text,
    revision,
    status,
    start_ms: event.start_ms ?? old?.start_ms ?? 0,
    end_ms: event.end_ms ?? old?.end_ms ?? 0,
    end_time_state: status === "final" ? "confirmed" : event.end_time_state ?? old?.end_time_state,
    mode: event.mode ?? old?.mode ?? "demo",
    source_event_seq: seqOf(event) || old?.source_event_seq,
    speaker: event.speaker ?? old?.speaker,
    provenance: event.provenance ?? old?.provenance,
    latency: { ...old?.latency, ...event.latency },
  };
  if (partial) {
    value.previous_partial =
      old?.status === "partial" && old.text !== text
        ? { text: old.text.slice(0, 2000), revision: old.revision }
        : old?.previous_partial;

  }
  if (old && JSON.stringify(old) === JSON.stringify(value)) return state;
  if (batch) {
    batch.sourceChanged = true;
    state.sources[key] = value;
    return state;
  }
  const sources = { ...state.sources, [key]: value };
  const ordered = orderedSourceCache.get(state.sources);
  if (ordered && old && old.status !== "retired" && value.status !== "retired" && compareSources(old, value) === 0) {
    orderedSourceCache.set(sources, ordered.map(source => source === old ? value : source));
  } else if (ordered && !old && value.status !== "retired" && (!ordered.length || compareSources(ordered[ordered.length - 1], value) <= 0)) {
    orderedSourceCache.set(sources, [...ordered, value]);
  }
  return { ...state, sources };
}

// A translation can be buffered ahead of its final source, but cannot change it.
export function applyTranslationEvent(state: TranscriptState, event: BridgeEvent, batch?: SnapshotBatch): TranscriptState {
  const legacyChinese = state.targetLanguages.length === 1 && state.targetLanguages[0] === "zh-CN";
  const language = event.target_language ?? (legacyChinese ? "zh-CN" : null);
  if (language === null || !state.targetLanguages.includes(language)) return state;
  const key = keyOf(event);
  const source = state.sources[key];
  const previous = state.translations[key]?.[language];
  const sourceRevision = event.source_revision;
  if (sourceRevision === undefined || sourceRevision < 1 ||
      source?.status === "retired" || source?.status === "interrupted" ||
      (source && sourceRevision < source.revision) ||
      (previous && sourceRevision < previous.source_revision)) return state;

  const final = event.type === "translation.final";
  const revision = final ? event.translation_revision ?? 0 : 0;
  if (final && (!event.translation?.trim() || revision < 1)) return state;
  const same = previous?.source_revision === sourceRevision;
  const seq = seqOf(event);
  if (same && ((seq > 0 && seq < (previous.translation_event_seq ?? 0)) ||
      (previous.status === "final" && (!final || revision <= previous.revision)))) return state;

  const value: TranslationSnapshot = {
    target_language: language,
    stream_id: event.stream_id!,
    sentence_id: event.sentence_id!,
    source_revision: sourceRevision,
    revision,
    text: final ? event.translation! : "",
    status: final ? "final" : event.type === "translation.started" ? "translating" :
      event.type === "processing.failed" ? "failed" : "pending",
    translation_event_seq: seq || (same ? previous.translation_event_seq : undefined),
    error: event.type === "processing.failed" ? event.message : undefined,
    latency: event.latency,
  };
  if (previous && JSON.stringify(previous) === JSON.stringify(value)) return state;
  const updated = { ...state.translations[key], [language]: value };
  if (batch) {
    batch.translationsChanged = true;
    state.translations[key] = updated;
    return state;
  }
  const translations = { ...state.translations, [key]: updated };
  if (!source) {
    const orphans = Object.keys(translations).filter(k => !state.sources[k]);
    for (const orphan of orphans.slice(0, Math.max(0, orphans.length - 200))) delete translations[orphan];
  }
  return { ...state, translations };
}

export function applySessionEvent(
  state: TranscriptState,
  event: BridgeEvent,
): TranscriptState {
  if (event.target_languages && (!event.event_seq || event.event_seq >= state.controlSeq))
    state = withTargetLanguages(state, event.target_languages);
  if (event.cleared) {
    const sources = Object.fromEntries(
      Object.entries(state.sources).filter(
        ([, s]) => (s.source_event_seq || 0) > event.event_seq,
      ),
    );
    const translations: TranscriptState["translations"] = {};
    for (const [key, languages] of Object.entries(state.translations)) {
      const retained = Object.entries(languages).filter(([, t]) => (t.translation_event_seq || 0) > event.event_seq);
      if (retained.length) translations[key] = Object.fromEntries(retained);
    }
    return {
      ...state,
      sources,
      translations,
      clearedSeq: Math.max(state.clearedSeq, event.event_seq),
      controlSeq: Math.max(state.controlSeq, event.event_seq),
      closedStreams: [
        ...new Set([
          ...state.closedStreams,
          ...Object.values(state.sources)
            .filter((s) => !sources[identity(s)])
            .map((s) => s.stream_id),
        ]),
      ].slice(-200),
    };
  }
  const status = event.state || event.status || "";
  if (!event.stream_id) return state;
  const starting = ["preparing", "recording"].includes(status),
    ending = ["stopped", "failed"].includes(status);
  if (!starting && !ending) return state;
  if (starting && event.event_seq > 0 && event.event_seq < state.controlSeq)
    return state;
  const sources = { ...state.sources };
  for (const [key, s] of Object.entries(sources)) {
    if (
      s.status === "partial" &&
      (starting
        ? s.stream_id !== event.stream_id
        : s.stream_id === event.stream_id)
    )
      sources[key] = {
        ...s,
        status: "interrupted",
      };
  }
  return {
    ...state,
    sources,
    activeStream: starting ? event.stream_id : state.activeStream,
    controlSeq: Math.max(state.controlSeq, event.event_seq || 0),
    closedStreams: ending
      ? [...new Set([...state.closedStreams, event.stream_id])].slice(-200)
      : state.closedStreams,
  };
}

function applySegmentUpdated(
  state: TranscriptState,
  event: BridgeEvent,
  batch?: SnapshotBatch,
): TranscriptState {
  let next = applySourceEvent(state, event, batch);
  if (
    event.text !== undefined &&
    next.sources[keyOf(event)]?.text !== event.text
  )
    return next;
  if (event.translations !== undefined) {
    if (next.sources[keyOf(event)]?.revision !== event.source_revision) return next;
    for (const snapshot of Object.values(event.translations)) {
      next = applyTranslationEvent(next, {
        ...event, ...snapshot, target_language: snapshot.target_language, translation: snapshot.text,
        type: snapshot.status === "final" ? "translation.final" : snapshot.status === "failed" ? "processing.failed" :
          snapshot.status === "translating" ? "translation.started" : "translation.pending",
        message: snapshot.error ?? undefined, latency: snapshot.latency ?? undefined,
      }, batch);
    }
    return next;
  }
  if (
    event.translation_status === "failed" &&
    next.sources[keyOf(event)]?.revision === event.source_revision
  )
    return applyTranslationEvent(next, {
      ...event,
      type: "processing.failed",
      task_kind: "translate",
      message: event.translation_error,
    }, batch);
  if (event.translation_status === "translating" && next.sources[keyOf(event)]?.revision === event.source_revision)
    return applyTranslationEvent(next, { ...event, type: "translation.started" }, batch);
  if (
    event.translation_final === false || !event.translation ||
    event.status === "retired" ||
    event.source_status === "interrupted"
  )
    return next;
  return applyTranslationEvent(next, { ...event, type: "translation.final" }, batch);
}

function afterClear(state: TranscriptState, event: BridgeEvent): boolean {
  const sequence = seqOf(event);
  return !(sequence > 0 && sequence <= state.clearedSeq) &&
    !(state.clearedSeq > 0 && event.snapshot_seq !== undefined && event.snapshot_seq <= state.clearedSeq) &&
    !(state.clearedSeq > 0 && sequence === 0 && !!event.stream_id && state.closedStreams.includes(event.stream_id));
}

export function applyEvent(
  state: TranscriptState,
  event: BridgeEvent,
): TranscriptState {
  if (
    event.session_id !== state.sessionId ||
    state.seen.includes(event.event_id) ||
    !afterClear(state, event)
  )
    return state;
  const next = {
    ...state,
    lastSeq: Math.max(state.lastSeq, event.event_seq || 0),
    seen: [...state.seen.slice(-2047), event.event_id],
  };
  if (event.type === "session.state") return applySessionEvent(next, event);
  if (!event.sentence_id || !event.stream_id) return next;
  switch (event.type) {
    case "transcript.partial":
    case "transcript.final":
    case "transcript.interrupted":
      return applySourceEvent(next, event);
    case "translation.started":
    case "translation.final":
      return applyTranslationEvent(next, event);
    case "processing.failed":
      return event.task_kind === "translate" &&
        event.source_revision !== undefined
        ? applyTranslationEvent(next, event)
        : next;
    case "segment.updated":
      return applySegmentUpdated(next, event);
    default:
      return next;
  }
}

export function matchesSource(s: SourceState, t: TranslationSnapshot): boolean {
  return identity(s) === identity(t) && s.revision === t.source_revision;
}
const segmentProjection = new WeakMap<SourceState, {
  translations: TranscriptState["translations"][string] | undefined;
  targets: TargetLanguage[];
  segment: Segment;
}>();
const orderedSourceCache = new WeakMap<TranscriptState["sources"], SourceState[]>();
const compareSources = (a: SourceState, b: SourceState) =>
  a.start_ms - b.start_ms || a.end_ms - b.end_ms || identity(a).localeCompare(identity(b));

export function orderedSegments(state: TranscriptState): Segment[] {
  let sources = orderedSourceCache.get(state.sources);
  if (!sources) {
    sources = Object.values(state.sources).filter(s => s.status !== "retired").sort(compareSources);
    orderedSourceCache.set(state.sources, sources);
  }
  const primary = state.targetLanguages.length === 1 ? state.targetLanguages[0] : undefined;
  return sources.map((s): Segment => {
      const translations = state.translations[identity(s)];
      const cached = segmentProjection.get(s);
      if (cached && cached.translations === translations && cached.targets === state.targetLanguages) return cached.segment;
      const current: SegmentTranslations = {};
      if (s.status === "final" && translations) {
        for (const code of state.targetLanguages) {
          const item = translations[code];
          if (item && matchesSource(s, item)) current[code] = {
            target_language: code, source_revision: item.source_revision, translation_revision: item.revision,
            text: item.text, status: item.status, error: item.error, latency: item.latency,
          };
        }
      }
      const t = primary ? translations?.[primary] : undefined;
      const selected = primary && current[primary] ? t : undefined;
      const segment: Segment = {
        target_language: primary,
        translations: current,
        sentence_id: s.sentence_id,
        stream_id: s.stream_id,
        text: s.text,
        source_revision: s.revision,
        source_status: s.status,
        source_final: s.status === "final",
        translation: selected?.text ?? "",
        translation_revision: selected?.revision ?? 0,
        translation_status: selected?.status ?? "pending",
        translation_final: selected?.status === "final",
        translation_error: selected?.error,
        status:
          s.status === "final"
            ? selected?.status === "final"
              ? "final"
              : "translating"
            : s.status,
        start_ms: s.start_ms,
        end_ms: s.end_ms,
        end_time_state: s.end_time_state,
        mode: s.mode,
        speaker: s.speaker,
        provenance: s.provenance,
        source_event_seq: s.source_event_seq,
        translation_event_seq: selected?.translation_event_seq,
        latency: { ...s.latency, ...selected?.latency },
      };
      segmentProjection.set(s, { translations, targets: state.targetLanguages, segment });
      return segment;
    });
}
