"""Opt-in recovery coordination ports, not a live Provider integration.

No PCM buffer/replay, DB access, microphone control or paid requests here.
Production config keeps its existing disabled gate until capture/archive ownership
and sample checkpoints can be supplied by a real integration.
"""
import asyncio
import time
import math
from collections import deque
from dataclasses import dataclass
from typing import Awaitable, Callable
from app.providers.errors import ProviderError

RECOVERABLE = frozenset(('network_error','timeout','upstream_error','service_unavailable',
    'rate_limited','upstream_send_timeout','asr_event_timeout'))


def recoverable(error):
    return isinstance(error,ProviderError) and error.retryable and error.code in RECOVERABLE


@dataclass(frozen=True)
class StreamIdentity:
    stream_id: str
    provider_task_id: str
    offset_sample: int


@dataclass(frozen=True)
class StreamLease:
    identity: StreamIdentity
    close: Callable[[], Awaitable[None]]


@dataclass(frozen=True)
class RecoveryRequest:
    old: StreamIdentity
    next_sample: int
    attempt: int
    generation: int


@dataclass(frozen=True)
class RecoveryResult:
    lease: StreamLease
    generation: int
    unrecognized_start_sample: int | None
    unrecognized_end_sample: int


class RecognitionRecoveryCoordinator:
    def __init__(self, *, enabled=False, paid_retry_authorized=False, max_attempts=3,
                 max_duration_seconds=30, backoff_initial_seconds=1, backoff_max_seconds=4,
                 clock=time.monotonic, sleep=asyncio.sleep):
        if type(max_attempts) is not int or not 0<=max_attempts<=3 or not 0<max_duration_seconds<=60:
            raise ValueError('Invalid bounded recovery budget')
        if not 0<backoff_initial_seconds<=backoff_max_seconds<=10:
            raise ValueError('Invalid recovery backoff')
        self.enabled=enabled;self.authorized=paid_retry_authorized
        self.max_attempts=max_attempts;self.duration=max_duration_seconds
        self.initial=backoff_initial_seconds;self.maximum=backoff_max_seconds
        self.clock=clock;self.sleep=sleep
        self.state='STREAMING';self.reason=None;self.attempts=0
        self.generation=0;self.current=None;self.stopped=False;self.runner=None
        self.pending_cleanup=None
        self.transitions=deque(maxlen=16)

    def transition(self,state,reason=None):
        self.state=state;self.reason=reason
        self.transitions.append((state,self.clock(),reason))

    def accepts(self,stream_id,generation):
        return not self.stopped and self.state=='RESUMED' and self.current is not None and (
            self.current.stream_id==stream_id and generation==self.generation)

    async def stop(self):
        first=not self.stopped
        self.stopped=True
        if first:self.generation+=1
        self.transition('STOPPED','user_stop')
        runner=self.runner
        if runner and runner is not asyncio.current_task():
            if first:runner.cancel()
            await asyncio.shield(asyncio.gather(runner,return_exceptions=True))

    async def recover(self,error,old,*,next_sample,confirmed_recognized_sample=None,close_old,connect,capture_sample=None):
        """close_old must commit official evidence before returning True.

        connect returns a newly owned lease; only a successful result transfers
        ownership to the caller. Any late/rejected lease is closed here. A local
        socket send is never a recognized-sample checkpoint. Unknown stays None.
        Continuing capture must supply capture_sample from its PCM sample ledger;
        otherwise the default describes stopped capture. A handshake may advance
        capture: its lease must bind to the ready-time checkpoint, not loss time.
        """
        if self.runner is not None or self.pending_cleanup is not None:raise RuntimeError('Recovery or cleanup already owned')
        if type(next_sample) is not int or next_sample<old.offset_sample or (
            confirmed_recognized_sample is not None and (type(confirmed_recognized_sample) is not int or
                not old.offset_sample<=confirmed_recognized_sample<=next_sample)):
            raise ValueError('Invalid capture sample boundary')
        if self.stopped:return None
        self.transition('UPSTREAM_LOST')
        if not self.enabled or not self.authorized or not recoverable(error):
            self.transition('RECOVERY_FAILED','disabled' if not self.enabled else 'authorization_required' if not self.authorized else 'non_retryable')
            return None
        self.runner=asyncio.current_task();self.generation+=1;generation=self.generation
        deadline=self.clock()+self.duration;lease=None
        last_sample=next_sample
        def checkpoint():
            nonlocal last_sample
            sample=capture_sample() if capture_sample is not None else next_sample
            if type(sample) is not int or sample<last_sample:raise ValueError('Non-monotonic PCM checkpoint')
            last_sample=sample
            return sample
        async def discard():
            nonlocal lease
            owned,lease=lease,None
            self.pending_cleanup=owned
            await owned.close()
            self.pending_cleanup=None
        try:
            # No new paid task until the old stream's durable boundary is closed.
            committed=await asyncio.wait_for(close_old(old),max(.001,deadline-self.clock()))
            if committed is not True:
                self.transition('RECOVERY_FAILED','source_commit_failed');return None
            while self.attempts<self.max_attempts and not self.stopped:
                remaining=deadline-self.clock()
                delay=min(self.maximum,self.initial*2**self.attempts)
                retry_after=error.diagnostics.get('retry_after_ms')
                if retry_after is not None:
                    if type(retry_after) not in (int,float) or not math.isfinite(retry_after) or retry_after<0:
                        self.transition('RECOVERY_FAILED','invalid_retry_delay');return None
                    delay=max(delay,retry_after/1000)
                if remaining<=delay:break
                self.transition('RECOVERY_PENDING')
                await asyncio.wait_for(self.sleep(delay),remaining)
                if self.stopped or generation!=self.generation:return None
                remaining=deadline-self.clock()
                if remaining<=0:break
                self.attempts+=1;self.transition('CONNECTING_NEW_STREAM')
                try:
                    lease=await asyncio.wait_for(connect(RecoveryRequest(old,checkpoint(),self.attempts,generation)),remaining)
                except ProviderError as exc:
                    if not recoverable(exc):
                        self.transition('RECOVERY_FAILED','non_retryable');return None
                    error=exc
                    continue
                if self.stopped or generation!=self.generation or self.clock()>=deadline:
                    await discard()
                    if not self.stopped:self.transition('RECOVERY_FAILED','duration_limit')
                    return None
                new=lease.identity
                ready_sample=checkpoint()
                if not new.stream_id or not new.provider_task_id or new.stream_id==old.stream_id or (
                    new.provider_task_id==old.provider_task_id or new.offset_sample!=ready_sample):
                    await discard()
                    self.transition('RECOVERY_FAILED','invalid_new_identity');return None
                self.current=new;self.transition('RESUMED')
                result=RecoveryResult(lease,generation,confirmed_recognized_sample,ready_sample)
                lease=None # Transfer ownership; capture caller must close the resumed stream.
                return result
            if not self.stopped:self.transition('RECOVERY_FAILED','attempt_limit' if self.attempts>=self.max_attempts else 'duration_limit')
        except asyncio.CancelledError:
            if not self.stopped:self.transition('RECOVERY_FAILED','cancelled')
            raise
        except TimeoutError:
            if not self.stopped:self.transition('RECOVERY_FAILED','duration_limit')
        except Exception:
            if not self.stopped:self.transition('RECOVERY_FAILED','cleanup_failed' if self.pending_cleanup else 'port_failed')
        finally:
            if lease is not None:await discard()
            self.runner=None
        return None
