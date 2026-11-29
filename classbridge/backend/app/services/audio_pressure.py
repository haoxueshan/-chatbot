"""Application pressure policy. No PCM ownership, provider calls or persistence.

All durations are milliseconds; observation/recovery clocks are monotonic seconds.
Reasons are suspicions, never confirmed diagnoses. Unknown samples stay unknown.
"""
from dataclasses import dataclass
import threading
import weakref

STATES = ('NORMAL', 'BUFFERING', 'DEGRADED', 'CRITICAL', 'OVERFLOW')


def pressure_reasons(sample):
    reasons = []
    def above(key, threshold):
        value = sample.get(key)
        return isinstance(value, (int, float)) and value >= threshold
    accepted, sent = sample.get('accept_bytes_per_second_5s'), sample.get('send_bytes_per_second_5s')
    if accepted is not None and sent is not None and accepted > sent and (
            above('send_wait_p95_ms', 150) or above('current_send_wait_ms', 150)):
        reasons.append('upstream_send_slow')
    if above('asr_result_queue_size', 48):
        reasons.append('result_consumer_backlog')
        if above('source_lookup_p95_ms', 100) or above('source_commit_ms', 100):reasons.append('database_contention')
    if above('event_loop_lag_p95_ms', 100):reasons.append('event_loop_delay')
    if above('archive_queue_ms', sample.get('server_queue_warning_ms', 1500)):
        reasons.append('archive_backlog')
    if sample.get('processing_state') in ('DEGRADED', 'OVERFLOW'):reasons.append('processing_backlog')
    return reasons or ['unknown']


@dataclass
class AudioPressurePolicy:
    state: str = 'NORMAL'
    recovery_since: float | None = None
    growth_since: float | None = None
    recovery_seconds: float = 3.0

    def observe(self, sample, runtime, now, *, rejected=False):
        backlog = sample['outstanding_audio_ms']
        growth = sample.get('backlog_growth_ms_per_second')
        growing = growth is not None and growth > 0
        if growing:
            if self.growth_since is None:self.growth_since = now
        else:self.growth_since = None
        sustained = self.growth_since is not None and now-self.growth_since >= 1
        eta = sample.get('estimated_time_to_overflow_ms')
        target = ('OVERFLOW' if rejected else
                  'CRITICAL' if backlog >= runtime['server_queue_max_ms']*.8 or (eta is not None and eta <= 5000) else
                  'DEGRADED' if backlog >= runtime['server_queue_high_water_ms'] or sustained else
                  'BUFFERING' if backlog >= runtime['server_queue_warning_ms'] else 'NORMAL')
        before = self.state
        if STATES.index(target) >= STATES.index(self.state):
            self.state = target
            self.recovery_since = None
        elif growing:
            self.recovery_since = None
        elif self.recovery_since is None:
            self.recovery_since = now
        elif now-self.recovery_since >= self.recovery_seconds:
            # Recover one level per stable interval, avoiding an admission burst.
            self.state = STATES[STATES.index(self.state)-1]
            self.recovery_since = now
        return before != self.state

    @property
    def defer_optional(self):
        return self.state in ('BUFFERING', 'DEGRADED', 'CRITICAL', 'OVERFLOW')

    @property
    def preview_interval_seconds(self):
        return {'NORMAL': 0, 'BUFFERING': 1, 'DEGRADED': 2,
                'CRITICAL': None, 'OVERFLOW': None}[self.state]


# Coordination signal for the existing in-process worker, including its owned
# thread. No queue references cross the boundary. External workers cannot see
# this local signal and continue using their existing durable backlog policy.
_lock = threading.Lock()
_deferred = {}


def set_optional_deferred(session_id, stream_id, deferred, *, owner=None):
    with _lock:
        _prune_finished()
        if deferred:_deferred[session_id] = (stream_id,weakref.ref(owner) if owner is not None else None)
        elif _deferred.get(session_id, (None,None))[0] == stream_id:_deferred.pop(session_id, None)


def _prune_finished():
    # Called under _lock. No PCM references or task cancellation cross the gate.
    for session_id,(_,reference) in list(_deferred.items()):
        if reference is None:continue
        owner=reference()
        if owner is None or owner.task is None or owner.task.done():_deferred.pop(session_id,None)


def deferred_sessions():
    with _lock:
        _prune_finished()
        return tuple(_deferred)
