import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AudioCapture, audioBufferFits, type AudioInputOptions, type AudioQuality, type AppliedAudioSettings } from "./audio";
import { connectLive, type ConnectionState } from "./liveConnection";
import { isCurrentCaptureEvent } from "./captureEvents";
import { applyEvent, initialTranscript, mergeTranscriptSnapshot, orderedSegments, withTargetLanguages } from "./events";
import { sessionTargetLanguages } from "./translationLanguages";
import type { BridgeEvent, Session } from "./types";
import type { CaptureHealth } from "./captureHealth";
import { captureLifecycle } from "./captureLifecycle";
import type { ASRLanguageMode } from "./asrLanguages";
import { browserAudioLimits, type AudioRuntime } from "./audioRuntime";

export function useLive(session: Session, onSaved: () => void, audioOptions: AudioInputOptions = {}, runtime?: AudioRuntime,
                        onRecovery?: () => void, onAuthenticationExpired?: () => void) {
  const audioLimits=useRef(browserAudioLimits(runtime));
  const browserMetrics=useRef({captured_pcm_bytes:0,rejected_pcm_bytes:0,buffered_audio_ms_estimated:0});
  const [browserBufferMs,setBrowserBufferMs]=useState(0);
  const lostIncident=useRef<{incident_id:string;capture_id:string}|null>(null);
  const captureFailed=useRef(false);
  const [transcript, setTranscript] = useState(() =>
    initialTranscript(session.id, session.segments, session.unconfirmed_segments, sessionTargetLanguages(session)),
  );
  const [translationTarget, setTranslationTarget] = useState<Session["target_language"]>();
  const [connection, setConnection] = useState<ConnectionState>("connecting");
  const [active, setActive] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [settling, setSettling] = useState(false);
  const [flushing, setFlushing] = useState(false);
  const flushGeneration = useRef<number | null>(null);
  const captureCutoff = useRef<number | null>(null);
  const [level, setLevel] = useState(0);
  const [inputPeak, setInputPeak] = useState(0);
  const [audioQuality,setAudioQuality]=useState<AudioQuality>();
  const [appliedAudio,setAppliedAudio]=useState<AppliedAudioSettings>();
  const [asrAcousticProfile, setAsrAcousticProfile] = useState<"far" | "near">();
  const [queue, setQueue] = useState(0);
  const [elapsed, setElapsed] = useState(
    session.captured_ms ?? session.duration_ms ?? 0,
  );
  const [notice, setNotice] = useState("");
  const [health, setHealth] = useState<CaptureHealth | undefined>(session.capture_diagnostic_event?.diagnostics);
  const [healthObservedAt,setHealthObservedAt] = useState<number | null>(null);
  const healthSequence = useRef(session.capture_diagnostic_event?.event_seq ?? 0);
  const recordHealth = useCallback((value: CaptureHealth, seq = 0) => {
    healthSequence.current=Math.max(healthSequence.current,seq);
    setHealth(value);setHealthObservedAt(Date.now());
  },[]);
  const [asrLanguageMode, setAsrLanguageMode] = useState<ASRLanguageMode>();
  const [effectiveASR, setEffectiveASR] = useState<{provider?: string; model?: string; hints?: string[]} | undefined>({
    provider:session.capture_diagnostic_event?.diagnostics?.asr_provider ?? undefined,
    model:session.capture_diagnostic_event?.diagnostics?.asr_model ?? session.asr_snapshot?.model_id,
    hints:session.capture_diagnostic_event?.diagnostics?.effective_language_hints,
  });
  const [asrEnhancement, setAsrEnhancement] =
    useState<BridgeEvent["asr_enhancement"]>();
  const [gaps, setGaps] = useState<BridgeEvent[]>(session.gaps || []);
  const [latency, setLatency] = useState<NonNullable<BridgeEvent["latency"]>>(
    {},
  );
  const [reconnect, setReconnect] = useState(0);
  const ws = useRef<WebSocket | null>(null),
    audio = useRef<AudioCapture | null>(null),
    activeRef = useRef(false),
    sequence = useRef(session.event_seq || 0),
    missingThrough = useRef(0),
    clearSequence = useRef(session.cleared_seq ?? 0),
    generation = useRef(0),
    startSent = useRef(false),
    requestSequence = useRef(0),
    captureRequest = useRef<string | null>(null),
    activeStream = useRef<string | null>(null),
    readyTimer = useRef<ReturnType<typeof setTimeout>>(),
    started = useRef(0),
    total = useRef(session.captured_ms ?? session.duration_ms ?? 0),
    saved = useRef(onSaved),
    recover = useRef(onRecovery),
    wake = useRef<{ release: () => Promise<void> } | null>(null),
    lastGap = useRef<string | null>(null);
  saved.current = onSaved;
  recover.current = onRecovery;
  const authenticationExpired = useRef(onAuthenticationExpired);
  authenticationExpired.current = onAuthenticationExpired;
  const stop = useCallback((reason?: string) => {
    generation.current++;
    flushGeneration.current = null;
    setFlushing(false);
    clearTimeout(readyTimer.current);
    setPreparing(false);
    audio.current?.stop();
    audio.current = null;
    activeRef.current = false;
    setActive(false);
    setLevel(0);
    setInputPeak(0);
    setAudioQuality(undefined);
    total.current += started.current ? (captureCutoff.current ?? Date.now()) - started.current : 0;
    started.current = 0;
    setElapsed(total.current);
    const hadStarted = startSent.current;
    startSent.current = false;
    if (ws.current?.readyState === WebSocket.OPEN && hadStarted) {
      try {
        if (reason)
          ws.current.send(JSON.stringify({ type: "capture.gap", reason, duration_ms: null,
            capture_id:captureRequest.current,incident_id:`${captureRequest.current}:failure`,
            browser_diagnostics:browserMetrics.current }));
        ws.current.send(JSON.stringify({ type: "stop",user_initiated:!reason && !captureFailed.current }));
        setSettling(true);
      } catch {
        setSettling(false);
        reason ||= "录音已停止，但连接中断，未能发送停止指令；服务端将清理断开的采集。";
        ws.current.close();
      }
    } else if (!hadStarted) {
      captureRequest.current = null;
      activeStream.current = null;
    }
    if (reason) setNotice(reason);
    void wake.current?.release();
    wake.current = null;
  }, []);
  const finish = useCallback(() => {
    if (flushGeneration.current !== null) return;
    if (!activeRef.current) return;
    if (!audio.current || !started.current || !startSent.current) { stop(); return; }
    const current = generation.current;
    const socket = ws.current;
    const capture = audio.current;
    flushGeneration.current = current;
    captureCutoff.current = Date.now();
    setFlushing(true);
    setSettling(true);
    void capture.finish().then((result) => {
      if (generation.current !== current || flushGeneration.current !== current) return;
      if (result.status !== "complete" && socket === ws.current && socket?.readyState === WebSocket.OPEN) {
        // Structured diagnostic, localized through the existing gap renderer.
        try { socket.send(JSON.stringify({type: "capture.gap", reason: "audio_flush_uncertain",
          duration_ms: null, capture_id: captureRequest.current,
          incident_id: `${captureRequest.current}:flush`, browser_diagnostics: {
            ...browserMetrics.current, flush_status: result.status,
          }})); } catch { /* stop() handles a closed transport */ }
      }
      stop(); // All accepted port frames have already reached socket.send().
    });
  }, [stop]);
  useEffect(() => {
    const event=session.capture_diagnostic_event;
    if (!captureRequest.current && event?.diagnostics && event.event_seq >= healthSequence.current) {
      healthSequence.current=event.event_seq;
      setHealth(event.diagnostics);
    }
  },[session.capture_diagnostic_event]);
  useEffect(() => {
    if (!activeRef.current) {
      total.current = session.captured_ms ?? session.duration_ms;
      setElapsed(total.current);
    }
  }, [session.captured_ms, session.duration_ms]);
  useEffect(() => {
    const snapshot = [...(session.unconfirmed_segments || []), ...(session.segments || [])];
    for (let index = snapshot.length - 1; index >= 0; index--) {
      const current = snapshot[index].latency;
      if (current && Object.keys(current).length) {
        setLatency(current);
        break;
      }
    }
    setTranscript(previous => {
      const observed = session.event_seq ?? 0;
      const cleared = session.cleared_seq ?? 0;
      let next = cleared > previous.clearedSeq ? applyEvent(previous, {
        type: "session.state", event_id: `snapshot-clear:${cleared}`, event_seq: cleared,
        session_id: session.id, cleared: true,
      }) : previous;
      if (observed >= next.controlSeq) next = withTargetLanguages(next, sessionTargetLanguages(session));
      return mergeTranscriptSnapshot(next, snapshot, observed);
    });
  }, [session.segments, session.unconfirmed_segments, session.event_seq, session.cleared_seq,
      session.target_language, session.target_languages, session.id]);
  useEffect(() => {
    const observed = session.event_seq ?? 0;
    sequence.current = Math.max(sequence.current, observed);
    clearSequence.current = Math.max(clearSequence.current, session.cleared_seq ?? 0);
    if (session.gaps) {
      const floor = clearSequence.current;
      setGaps(previous => observed < floor ? previous : [
        ...session.gaps!.filter(event => event.event_seq > floor),
        ...previous.filter(event => event.event_seq > observed),
      ]);
    }
  }, [session.event_seq, session.gaps, session.cleared_seq]);
  useEffect(() => {
    let connectionNotice = "";
    const transport = connectLive({
      url: () =>
        `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/ws/sessions/${session.id}?after_seq=${sequence.current}&subtitle_protocol=2`,
      onSocket: (socket) => {
        ws.current = socket;
      },
      onState: (state) => {
        setConnection(state);
        if (state === "connected" && lastGap.current && ws.current) {
          ws.current.send(
            JSON.stringify({
              type: "capture.gap",
              reason: lastGap.current,
              duration_ms: null,
              gap_kind:"connection_recovered",
              ...lostIncident.current,
            }),
          );
          lastGap.current = null;
          lostIncident.current=null;
        }
      },
      onNotice: (message) => {
        const previous = connectionNotice;
        connectionNotice = message;
        setNotice((old) => (!message && old !== previous ? old : message));
      },
      onMessage: (data) => {
        let e: BridgeEvent;
        try {
          e = JSON.parse(data);
        } catch {
          setNotice("收到无法识别的服务端消息");
          return;
        }
        if (e.session_id && e.session_id !== session.id) return;
        if (e.type === "authentication.expired") {
          authenticationExpired.current?.();
          return;
        }
        if (e.type === "connection.pong") {
          if (missingThrough.current > sequence.current) recover.current?.();
          return;
        }
        if (e.type === "capture.health") {
          if (
            !!captureRequest.current &&
            isCurrentCaptureEvent(e,captureRequest.current,activeStream.current,requestSequence.current) &&
            e.stream_id === activeStream.current &&
            e.diagnostics
          )
            recordHealth(e.diagnostics,e.event_seq);
          return;
        }
        if (e.event_seq === sequence.current + 1) sequence.current = e.event_seq;
        else if (e.event_seq > sequence.current + 1) {
          if (recover.current) {
            missingThrough.current = Math.max(missingThrough.current, e.event_seq);
            recover.current();
          } else sequence.current = e.event_seq;
        }
        setTranscript((s) => applyEvent(s, e));
        const currentCapture = isCurrentCaptureEvent(
          e,
          captureRequest.current,
          activeStream.current,
          requestSequence.current,
        );
        if (e.type === "processing.failed") {
          if (currentCapture && e.diagnostics) recordHealth(e.diagnostics,e.event_seq);
          if (e.task_kind || currentCapture || !captureRequest.current)
            setNotice(e.message || "处理失败，请检查设置或重试");
          if (activeRef.current && currentCapture && !e.task_kind) {
            captureFailed.current=true;
            if (e.diagnostics) recordHealth(e.diagnostics,e.event_seq);
            // A rejected start never created an upstream capture to drain.
            if (!e.event_seq) startSent.current = false;
            stop();
            if (!e.event_seq) setSettling(false);
          }
        }
        if (e.type === "capture.gap" && e.event_seq > clearSequence.current)
          setGaps((items) =>
            items.some((x) => x.event_id === e.event_id)
              ? items
              : [...items, e],
          );
        if (e.latency) setLatency(e.latency);
        if (typeof e.queue_size === "number") setQueue(e.queue_size);
        if (e.type === "session.state") {
          const state = e.state || e.status;
          if (
            state === "recording" &&
            e.ready &&
            currentCapture &&
            activeRef.current
          ) {
            activeStream.current = e.stream_id || null;
            audioLimits.current=browserAudioLimits(e.audio_runtime);
            if (!started.current) {
              total.current = e.captured_ms ?? total.current;
              setElapsed(total.current);
              started.current = Date.now();
              setTranslationTarget(e.target_language ?? undefined);
              setAsrLanguageMode(e.asr_language_mode);
              setEffectiveASR({provider:e.asr_provider,model:e.asr_model,hints:e.asr_effective_language_hints});
              setAsrAcousticProfile(e.asr_acoustic_profile);
              setAsrEnhancement(e.asr_enhancement);
              clearTimeout(readyTimer.current);
              setPreparing(false);
              audio.current?.begin();
            }
          }
          if (e.cleared && e.event_seq > clearSequence.current) {
            clearSequence.current = e.event_seq;
            setGaps([]);
            setLatency({});
            total.current = 0;
            setElapsed(0);
          }
          if (currentCapture || (!captureRequest.current && e.recovered)) {
            if (state === "processing") setSettling(true);
            if (
              ["stopped", "completed", "idle", "failed"].includes(state || "")
            )
              setSettling(false);
          }
          if (
            ["stopped", "completed", "idle", "failed"].includes(state || "") &&
            currentCapture
          ) {
            if (e.diagnostics) recordHealth(e.diagnostics,e.event_seq);
            generation.current++;
            flushGeneration.current = null;
            setFlushing(false);
            captureRequest.current = null;
            activeStream.current = null;
            clearTimeout(readyTimer.current);
            setPreparing(false);
            startSent.current = false;
            audio.current?.stop();
            audio.current = null;
            activeRef.current = false;
            setActive(false);
            setLevel(0);
            total.current += started.current ? (captureCutoff.current ?? Date.now()) - started.current : 0;
            started.current = 0;
            void wake.current?.release();
            wake.current = null;
          }
          if (
            ["stopped", "completed", "idle", "failed"].includes(state || "") &&
            typeof e.captured_ms === "number" &&
            currentCapture
          ) {
            total.current = e.captured_ms;
            setElapsed(e.captured_ms);
          }
          saved.current();
          if (e.recovered && missingThrough.current > sequence.current) recover.current?.();
        }
        if (e.type === "processing.failed" && e.task_kind) saved.current();
      },
      onLost: () => {
        setTranscript(s => applyEvent(s, {type:"session.state", session_id:session.id,
          stream_id:activeStream.current || s.activeStream, state:"failed", event_seq:0, event_id:`local-loss:${Date.now()}`}));
        setSettling(false);
        setQueue(0);
        if (activeRef.current) {
          if(captureRequest.current)lostIncident.current={capture_id:captureRequest.current,incident_id:`${captureRequest.current}:failure`};
          lastGap.current =
            "网络连接中断，此时段音频未恢复；重新连接后需手动开始";
          stop();
          setNotice(lastGap.current);
        }
        captureRequest.current = null;
        activeStream.current = null;
      },
    });
    const resume = () => {
      if (!document.hidden) transport.resume();
    };
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("online", resume);
    return () => {
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("online", resume);
      transport.dispose();
      generation.current++;
      captureRequest.current = null;
      activeStream.current = null;
      clearTimeout(readyTimer.current);
      startSent.current = false;
      audio.current?.stop();
      audio.current = null;
      activeRef.current = false;
      void wake.current?.release();
      wake.current = null;
    };
  }, [session.id, reconnect, stop]);
  useEffect(() => {
    const timer = setInterval(() => {
      if (activeRef.current) {
        const duration =
          total.current + (started.current ? (captureCutoff.current ?? Date.now()) - started.current : 0);
        setElapsed(duration);
        setQueue(Math.ceil((ws.current?.bufferedAmount || 0) / 640));
        const buffered=(ws.current?.bufferedAmount || 0)/32;
        browserMetrics.current.buffered_audio_ms_estimated=buffered;setBrowserBufferMs(buffered);
        if (duration >= 105 * 60 * 1000)
          stop("已达到单次录音 105 分钟的应用限制。此限制不是账户消费上限。");
      }
    }, 250);
    return () => clearInterval(timer);
  }, [stop]);
  useEffect(() => {
    const hidden = () => {
      if (document.hidden && activeRef.current && session.mode === "real")
        stop(
          "页面进入后台，已停止麦克风并记录采集缺口。请保持页面在前台；不保证锁屏或后台录音。",
        );
    };
    const before = (event: BeforeUnloadEvent) => {
      if (activeRef.current) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("beforeunload", before);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("beforeunload", before);
    };
  }, [session.mode, stop]);
  const start = async () => {
    if (ws.current?.readyState !== WebSocket.OPEN) {
      setNotice("尚未连接到服务器");
      return;
    }
    if (activeRef.current || settling) return;
    setNotice("");
    setHealth(undefined);setHealthObservedAt(null);
    setAsrLanguageMode(undefined);
    setEffectiveASR(undefined);
    setAudioQuality(undefined);setAppliedAudio(undefined);
    setAsrAcousticProfile(undefined);
    setAsrEnhancement(undefined);
    activeRef.current = true;
    setActive(true);
    setPreparing(session.mode === "real");
    captureCutoff.current = null;
    flushGeneration.current = null;
    setFlushing(false);
    const requestGeneration = ++generation.current;
    captureRequest.current = `${requestGeneration}:${Date.now()}`;
    activeStream.current = null;
    audioLimits.current=browserAudioLimits(runtime);
    captureFailed.current=false;
    browserMetrics.current={captured_pcm_bytes:0,rejected_pcm_bytes:0,buffered_audio_ms_estimated:0};setBrowserBufferMs(0);
    const socket = ws.current;
    requestSequence.current = sequence.current;
    try {
      if (session.mode === "real") {
        const capture = new AudioCapture();
        audio.current = capture;
        await capture.start(
          (frame) => {
            if (requestGeneration !== generation.current) return;
            if (!startSent.current || !started.current) return;
            browserMetrics.current.captured_pcm_bytes+=frame.byteLength;
            if (socket !== ws.current || socket.readyState !== WebSocket.OPEN) {
              browserMetrics.current.rejected_pcm_bytes+=frame.byteLength;
              stop("连接断开，已停止采集");
              return;
            }
            if (!audioBufferFits(socket.bufferedAmount, frame.byteLength,audioLimits.current.max)) {
              browserMetrics.current.rejected_pcm_bytes+=frame.byteLength;
              browserMetrics.current.buffered_audio_ms_estimated=socket.bufferedAmount/32;
              stop(`音频发送积压将超过 ${audioLimits.current.max/1000} 秒，当前帧尚未发送，已停止采集`);
              return;
            }
            try { socket.send(frame); }
            catch { stop("音频发送失败，当前帧未确认发送，已停止采集"); }
          },
          (rms, quality) => { setLevel(rms); setInputPeak(quality?.input_peak ?? 0); setAudioQuality(quality); },
          stop,
          true,
          {...audioOptions,onSettings:setAppliedAudio},
        );
      }
      if (requestGeneration !== generation.current || !activeRef.current)
        return;
      if (socket !== ws.current || socket.readyState !== WebSocket.OPEN) {
        stop("连接断开，请重新开始");
        return;
      }
      if (session.mode === "demo") started.current = Date.now();
      startSent.current = true;
      socket.send(
        JSON.stringify({ type: "start", request_id: captureRequest.current }),
      );
      if (session.mode === "real")
        readyTimer.current = setTimeout(() => {
          if (requestGeneration === generation.current && !started.current)
            stop("识别服务准备超时，已释放麦克风，请检查服务端后重试。");
        }, 40_000);
      if ("wakeLock" in navigator && activeRef.current) {
        try {
          const lock = await (
            navigator as Navigator & {
              wakeLock: {
                request: (
                  type: "screen",
                ) => Promise<{ release: () => Promise<void> }>;
              };
            }
          ).wakeLock.request("screen");
          if (requestGeneration !== generation.current) await lock.release();
          else wake.current = lock;
        } catch {
          /* availability is not guaranteed */
        }
      }
    } catch (error) {
      if (requestGeneration === generation.current) {
        stop();
        setNotice(error instanceof Error ? error.message : "无法开始采集");
      }
    }
  };
  const segments = useMemo(() => orderedSegments(transcript), [transcript.sources, transcript.translations, transcript.targetLanguages]);
  return {
    segments,
    targetLanguages: transcript.targetLanguages,
    connection,
    active,
    preparing,
    settling,
    flushing,
    level,
    inputPeak,
    audioQuality,
    appliedAudio,
    asrAcousticProfile,
    queue,
    elapsed,
    notice,
    health,
    healthObservedAt,
    lifecycle:captureLifecycle({active,preparing,flushing,settling,elapsed},health),
    browserBufferMs,
    browserBufferWarning:browserBufferMs>=audioLimits.current.warning,
    asrLanguageMode,
    effectiveASR,
    translationTarget,
    asrEnhancement,
    setNotice,
    gaps,
    latency,
    start,
    stop: finish,
    retry: () => setReconnect((x) => x + 1),
    clear: (clearedSeq = sequence.current) => {
      sequence.current = Math.max(sequence.current,clearedSeq);
      setTranscript(s => applyEvent(s,{type:"session.state",event_id:`local-clear:${clearedSeq}`,event_seq:clearedSeq,session_id:session.id,cleared:true}));
      clearSequence.current = Math.max(clearSequence.current, clearedSeq);
      setGaps([]);
      setLatency({});
      total.current = 0;
      setElapsed(0);
    },
  };
}
