"""Keep certificate-store I/O off the realtime event loop; TLS stays verified."""
import asyncio
from collections import deque
from math import ceil
from time import monotonic
import os
import ssl
import threading

import certifi

_contexts = {}
_lock = threading.Lock()

# PCM16LE, mono, 16 kHz: 32 bytes/ms, 640 bytes per 20 ms frame.
PCM_BYTES_PER_MS = 32
PCM_FRAME_BYTES = 640
PCM_QUEUE_BYTES = 2000 * PCM_BYTES_PER_MS


class CaptureTransportMetrics(dict):
    """Numeric metrics remain serializable; the observer is capture-local."""

    def __init__(self, on_pcm_sent, on_input_finished=None):
        super().__init__()
        self.on_pcm_sent = on_pcm_sent
        self.on_input_finished = on_input_finished
        self.empty_final_sentence_ids: dict[str, None] = {}


def record_empty_final(metrics, sentence_id):
    metrics['empty_final_events'] = metrics.get('empty_final_events', 0) + 1
    if isinstance(metrics, CaptureTransportMetrics):
        # Internal correlation only. Keep recent provider identities out of diagnostics.
        identities = metrics.empty_final_sentence_ids
        identities.pop(sentence_id, None)
        identities[sentence_id] = None
        if len(identities) > 512:
            identities.pop(next(iter(identities)))


def record_input_finished(metrics):
    """PCM iteration AND batching drained; provider final results may still follow."""
    metrics['audio_input_finished'] = True
    if isinstance(metrics, CaptureTransportMetrics) and metrics.on_input_finished:
        metrics.on_input_finished()


def record_pcm_sent(metrics, size, wait_ms):
    """Local socket write completed. This is not a provider acknowledgement."""
    metrics['upstream_sent_pcm_bytes'] = metrics.get('upstream_sent_pcm_bytes', 0) + size
    metrics['sent_audio_ms'] = metrics['upstream_sent_pcm_bytes'] / PCM_BYTES_PER_MS
    if isinstance(metrics, CaptureTransportMetrics):
        metrics.on_pcm_sent(sent=size, wait_ms=wait_ms)


class ASRResultQueue(asyncio.Queue):
    """One provider task's bounded FIFO of adapter-normalized snapshots.

    wait_p95_ms measures current snapshot residence since enqueue/tail replacement,
    not time since the sentence's first hypothesis or provider inference latency.
    blocked_ms is cumulative producer admission wait, separate from residence.
    """
    def __init__(self,metrics,*,clock=monotonic):
        super().__init__(maxsize=64);self.metrics=metrics
        self._clock = clock
        self._enqueued_at = deque(maxlen=self.maxsize)
        self._wait_samples_ms = deque(maxlen=128)
        metrics.update(asr_result_queue_size=0,asr_result_queue_peak=0,asr_partial_coalesced=0,
                       asr_result_queue_blocked_ms=0.0,asr_result_queue_wait_p95_ms=None)

    def _put(self, value):
        super()._put(value)
        self._enqueued_at.append(self._clock())
    async def put(self,value):
        final=value.get('final')
        if type(final) is bool:
            key='asr_final_received' if final else 'asr_partial_received'
            self.metrics[key]=self.metrics.get(key,0)+1
        if self.full() and self._partial_identity(value) is not None:
            # No await here: only the unconsumed tail can be replaced. A
            # different sentence, final or control message is an order barrier.
            if self._partial_identity(self._queue[-1]) == self._partial_identity(value):
                self._queue[-1]=value
                self._enqueued_at[-1]=self._clock()
                self.metrics['asr_partial_coalesced']+=1
                return
        blocked_at = self._clock() if self.full() else None
        try:
            await super().put(value)
        finally:
            if blocked_at is not None:
                self.metrics['asr_result_queue_blocked_ms'] += (self._clock() - blocked_at) * 1000
        self.metrics['asr_result_queue_size']=self.qsize()
        self.metrics['asr_result_queue_peak']=max(self.metrics['asr_result_queue_peak'],self.qsize())
    @staticmethod
    def _partial_identity(value):
        if (value.get('final') is False and isinstance(value.get('sentence_id'),str)
                and value['sentence_id'] and isinstance(value.get('text'),str)
                and value['text'].strip() and 'type' not in value):
            return value.get('stream_id'),value['sentence_id']
        return None

    def _get(self):
        value=super()._get()
        self._wait_samples_ms.append((self._clock() - self._enqueued_at.popleft()) * 1000)
        ordered = sorted(self._wait_samples_ms)
        self.metrics['asr_result_queue_wait_p95_ms'] = ordered[ceil(.95 * len(ordered)) - 1]
        self.metrics['asr_result_queue_size']=self.qsize()
        final = value.get('final')
        if type(final) is bool:
            key = 'asr_final_consumed' if final else 'asr_partial_consumed'
            self.metrics[key] = self.metrics.get(key, 0) + 1
        return value


def safe_provider_code(value):
    # Codes only, never arbitrary upstream strings or error messages.
    allowed={'InvalidApiKey','AccessDenied','InvalidParameter','InvalidTask','InvalidWorkspace',
             'ModelNotFound','Throttling','Throttling.RateQuota','InvalidParameter.Model',
             'QuotaExceeded','InternalError','ServiceUnavailable','InternalServerError'}
    return value if isinstance(value,str) and value in allowed else 'unknown_provider_code'


async def blocking_call(function, *args):
    """Join an in-flight blocking operation before cleanup closes its resources.

    Callers create/close DB sessions INSIDE function, never across threads.
    Only ordered transactions, batches or fixed maintenance loops use this.
    """
    task = asyncio.create_task(asyncio.to_thread(function, *args))
    cancellation = None
    while not task.done():
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError as exc:
            # A second stop/disconnect must not cancel the join either.
            cancellation = exc

    # Retrieve the worker outcome first: cancellation must not mask a failed
    # commit or write. Only now may the caller release the underlying resource.
    result = task.result()
    if cancellation is not None:
        raise cancellation
    return result


def _load_context(key):
    with _lock:
        if key not in _contexts:
            cafile, capath = key
            # Match HTTPX's trust_env precedence, including private CA overrides.
            _contexts[key] = ssl.create_default_context(
                cafile=cafile or (None if capath else certifi.where()),
                capath=capath if not cafile else None,
            )
        return _contexts[key]


async def tls_context():
    key = (os.environ.get('SSL_CERT_FILE'), os.environ.get('SSL_CERT_DIR'))
    cached = _contexts.get(key)
    if cached is not None:
        return cached
    return await asyncio.to_thread(_load_context, key)
