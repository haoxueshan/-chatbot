"""Bounded numeric diagnostics and process-local PCM admission accounting."""
import asyncio
import math
import time
import weakref
import re
from collections import deque
from app.config import settings

captures=weakref.WeakSet()


def failure_snapshot(code, sample, *, provider=None, model_id=None, occurred_at=None):
    """Bounded public evidence; never copy arbitrary exception/provider payloads."""
    result = {'code': str(code)[:80], 'occurred_at': occurred_at}
    for key in ('outstanding_audio_ms', 'server_queue_max_ms', 'frame_bytes',
                'receive_bytes_per_second_5s', 'send_bytes_per_second_5s',
                'backlog_growth_ms_per_second', 'asr_result_queue_size',
                'event_loop_lag_p95_ms', 'archive_queue_ms'):
        value = sample.get(key)
        result[key] = value if type(value) in (int, float) and math.isfinite(value) else None
    for key, value in (('provider', provider), ('model_id', model_id), ('limit_reason', sample.get('limit_reason'))):
        result[key] = value if isinstance(value, str) and re.fullmatch(r'[\w.:-]{1,120}', value) else None
    result['limit_reasons'] = [v for v in (sample.get('limit_reasons') or [])[:8]
                               if isinstance(v, str) and re.fullmatch(r'[a-z_]{1,80}', v)]
    return result


def recognition_progress(metrics, stamp, *, started, last_audio, input_dbfs, backlog_ms, warning_seconds=20):
    """Heuristic observation only. Energy is NOT speech detection or a failure."""
    def age(value):
        return round(max(0,stamp-value)*1000,2) if value is not None else None
    transcript=metrics.get('last_transcript_monotonic')
    ages={name:age(metrics.get(key)) for name,key in (
        ('last_audio_sent_age_ms','last_send_monotonic'),
        ('last_provider_event_age_ms','last_event_monotonic'),
        ('last_provider_heartbeat_age_ms','last_heartbeat_monotonic'),
        ('last_asr_partial_age_ms','last_partial_monotonic'),
        ('last_asr_final_age_ms','last_final_monotonic'))}
    ages['last_asr_transcript_age_ms']=age(transcript)
    ages['recognition_stall_suspected']=bool(started and last_audio is not None and stamp-last_audio<2
        and ages['last_audio_sent_age_ms'] is not None and ages['last_audio_sent_age_ms']<2000
        and ages['last_provider_heartbeat_age_ms'] is not None and ages['last_provider_heartbeat_age_ms']<15000
        and stamp-(transcript if transcript is not None else started)>=warning_seconds
        and input_dbfs>-40 and backlog_ms<1000 and metrics.get('asr_result_queue_size',0)<16)
    return ages


def process_buffer_bytes():
    return sum(c.buffer_bytes() for c in list(captures))


def buffering_state(milliseconds, warning, high, maximum):
    return 'OVERFLOW' if milliseconds>=maximum else 'DEGRADED' if milliseconds>=high else 'BUFFERING' if milliseconds>=warning else 'NORMAL'


class AudioRateMonitor:
    """Count PCM payload bytes in 100 ms buckets, never retain frames.

    Rates use complete buckets only (up to 100 ms observation lag). A window
    predating this capture has no rate. Empty buckets inside a window represent
    zero traffic, including long pauses. No per-frame timers or background task.
    """

    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self.started = clock()
        self.buckets = deque(maxlen=101)
        self.waits = deque(maxlen=512)

    def record(self, *, received=0, accepted=0, sent=0, wait_ms=None):
        stamp = self.clock()
        tick = math.floor(stamp * 10)
        if not self.buckets or self.buckets[-1][0] != tick:
            self.buckets.append([tick, 0, 0, 0])
        bucket = self.buckets[-1]
        bucket[1] += received
        bucket[2] += accepted
        bucket[3] += sent
        if wait_ms is not None:
            self.waits.append((stamp, wait_ms))

    def snapshot(self, *, outstanding_bytes, capacity_bytes):
        stamp = self.clock()
        end = math.floor(stamp * 10)
        first_full_tick = math.ceil(self.started * 10)

        def rate(seconds, index):
            start = end - seconds * 10
            if start < first_full_tick:
                return None
            return sum(b[index] for b in self.buckets if start <= b[0] < end) / seconds

        receive5 = rate(5, 1)
        accept5 = rate(5, 2)
        send5 = rate(5, 3)
        growth = None if accept5 is None else (accept5 - send5) / 32
        eta = None
        if growth is not None and growth > 0 and outstanding_bytes < capacity_bytes:
            # Require net growth in each of five successive one-second periods;
            # a single burst or delayed batch cannot establish a persistent trend.
            deltas = [0] * 5
            for tick, _, accepted, sent in self.buckets:
                age = end - 1 - tick
                if 0 <= age < 50:
                    deltas[age // 10] += accepted - sent
            if min(deltas) > 0:
                eta = round((capacity_bytes - outstanding_bytes) / (growth * 32) * 1000)
        waits = sorted(value for at, value in self.waits if at > stamp - 10)

        def percentile(q):
            return round(waits[math.ceil(q * len(waits)) - 1], 2) if waits else None

        return {
            'receive_bytes_per_second_1s': rate(1, 1),
            'receive_bytes_per_second_5s': receive5,
            'accept_bytes_per_second_5s': accept5,
            'send_bytes_per_second_5s': send5,
            'send_bytes_per_second_10s': rate(10, 3),
            'backlog_growth_ms_per_second': growth,
            'outstanding_audio_ms': outstanding_bytes / 32,
            'send_wait_p50_ms': percentile(.5),
            'send_wait_p95_ms': percentile(.95),
            'estimated_time_to_overflow_ms': eta,
        }


class LoopHealth:
    def __init__(self):self.samples=deque(maxlen=120);self.peak=0
    def record(self,lag):
        self.samples.append(max(0,lag));self.peak=max(self.peak,lag)
    def snapshot(self):
        values=sorted(self.samples)
        return {'event_loop_lag_ms':round(self.samples[-1],2) if values else None,
                'event_loop_lag_peak_ms':round(self.peak,2) if values else None,
                'event_loop_lag_p95_ms':round(values[min(len(values)-1,int(len(values)*.95))],2) if values else None}
    async def run(self):
        interval=settings.event_loop_lag_sample_ms/1000
        while True:
            start=time.monotonic();await asyncio.sleep(interval)
            self.record((time.monotonic()-start-interval)*1000)


loop_health=LoopHealth()
