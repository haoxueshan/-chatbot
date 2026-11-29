import asyncio
from unittest.mock import AsyncMock
import pytest
from app.providers.errors import ProviderError
from app.services.recognition_recovery import RecognitionRecoveryCoordinator,StreamIdentity,StreamLease

OLD=StreamIdentity('old-stream','old-task',0)
ERROR=ProviderError('network_error','mock',True)


def coordinator(**kwargs):
    clock=[100.]
    async def sleep(seconds):clock[0]+=seconds;await asyncio.sleep(0)
    return RecognitionRecoveryCoordinator(enabled=True,paid_retry_authorized=True,
        clock=lambda:clock[0],sleep=sleep,**kwargs),clock


@pytest.mark.asyncio
@pytest.mark.parametrize('code',['authentication_failed','quota_exhausted','model_permission','model_unavailable',
    'format_error','protocol_error','source_storage_failed','cost_limit','user_stop'])
async def test_nonrecoverable_codes_never_create_new_paid_task(code):
    c,_=coordinator();connect=AsyncMock();close=AsyncMock(return_value=True)
    assert await c.recover(ProviderError(code,'retry language must not matter',True),OLD,
        next_sample=16000,close_old=close,connect=connect) is None
    connect.assert_not_called();close.assert_not_called();assert c.reason=='non_retryable'


@pytest.mark.asyncio
async def test_enabled_and_paid_authorization_are_both_required():
    for c in (RecognitionRecoveryCoordinator(),RecognitionRecoveryCoordinator(enabled=True)):
        connect=AsyncMock()
        assert await c.recover(ERROR,OLD,next_sample=16000,close_old=AsyncMock(),connect=connect) is None
        connect.assert_not_called()


@pytest.mark.asyncio
async def test_retry_creates_new_identity_at_sample_offset_without_pcm_replay():
    c,clock=coordinator();closed=[];requests=[];new_closed=AsyncMock()
    async def close_old(old):closed.append(old.stream_id);return True
    async def connect(request):
        assert closed==['old-stream'];requests.append(request)
        if len(requests)==1:raise ProviderError('timeout','mock',True)
        return StreamLease(StreamIdentity('new-stream','new-task',request.next_sample),new_closed)
    result=await c.recover(ERROR,OLD,next_sample=32000,confirmed_recognized_sample=8000,close_old=close_old,connect=connect)
    assert c.state=='RESUMED' and c.attempts==2 and clock[0]==103
    assert result.unrecognized_start_sample==8000 and result.unrecognized_end_sample==32000
    assert result.lease.identity.offset_sample==32000
    assert c.accepts('new-stream',result.generation) and not c.accepts('old-stream',result.generation)
    assert not c.accepts('new-stream',result.generation-1)
    assert not hasattr(requests[0],'pcm') and not hasattr(c,'buffer')
    new_closed.assert_not_called();await result.lease.close();await c.stop()
    assert not c.accepts('new-stream',result.generation)


@pytest.mark.asyncio
@pytest.mark.parametrize(('attempts','duration','expected'),[(3,30,3),(3,2,1),(0,30,0)])
async def test_finite_attempts_and_deadline(attempts,duration,expected):
    c,_=coordinator(max_attempts=attempts,max_duration_seconds=duration)
    connect=AsyncMock(side_effect=ERROR)
    await c.recover(ERROR,OLD,next_sample=16000,close_old=AsyncMock(return_value=True),connect=connect)
    assert c.state=='RECOVERY_FAILED' and c.attempts==expected and c.runner is None
    assert connect.await_count==expected and len(c.transitions)<=16


@pytest.mark.asyncio
async def test_no_new_stream_without_durable_old_source_boundary():
    c,_=coordinator();connect=AsyncMock()
    await c.recover(ERROR,OLD,next_sample=0,close_old=AsyncMock(return_value=False),connect=connect)
    assert c.reason=='source_commit_failed';connect.assert_not_called()


@pytest.mark.asyncio
async def test_stop_during_backoff_cancels_wait_and_prevents_connect():
    entered=asyncio.Event();connect=AsyncMock()
    async def sleep(_):entered.set();await asyncio.Event().wait()
    c=RecognitionRecoveryCoordinator(enabled=True,paid_retry_authorized=True,sleep=sleep)
    runner=asyncio.create_task(c.recover(ERROR,OLD,next_sample=0,close_old=AsyncMock(return_value=True),connect=connect))
    await entered.wait();await c.stop();await c.stop()
    assert runner.done() and c.state=='STOPPED' and c.runner is None;connect.assert_not_called()


@pytest.mark.asyncio
async def test_late_handshake_after_stop_is_closed_once_and_cannot_resume():
    entered=asyncio.Event();release=asyncio.Event();closing=asyncio.Event();closed=[]
    async def close_new():closing.set();await release.wait();closed.append('new')
    async def connect(_):
        entered.set()
        try:await asyncio.Event().wait()
        except asyncio.CancelledError:return StreamLease(StreamIdentity('late','late-task',16000),close_new)
    c,_=coordinator()
    runner=asyncio.create_task(c.recover(ERROR,OLD,next_sample=16000,close_old=AsyncMock(return_value=True),connect=connect))
    await entered.wait();stop=asyncio.create_task(c.stop());await closing.wait()
    second=asyncio.create_task(c.stop());await asyncio.sleep(0)
    assert not stop.done() and c.pending_cleanup is not None
    release.set();await stop;await second;await asyncio.gather(runner,return_exceptions=True)
    assert closed==['new'] and c.state=='STOPPED' and c.current is None and c.pending_cleanup is None


@pytest.mark.asyncio
@pytest.mark.parametrize('identity',[StreamIdentity('old-stream','new-task',16000),
    StreamIdentity('new','old-task',16000),StreamIdentity('new','new-task',0)])
async def test_reject_reused_identity_or_wrong_sample_offset(identity):
    c,_=coordinator();close=AsyncMock()
    await c.recover(ERROR,OLD,next_sample=16000,close_old=AsyncMock(return_value=True),connect=AsyncMock(return_value=StreamLease(identity,close)))
    assert c.reason=='invalid_new_identity' and c.current is None;close.assert_awaited_once()


@pytest.mark.asyncio
async def test_failed_cleanup_retains_resource_owner_and_blocks_new_attempt():
    c,_=coordinator();lease=StreamLease(OLD,AsyncMock(side_effect=OSError('mock close failed')))
    await c.recover(ERROR,OLD,next_sample=16000,close_old=AsyncMock(return_value=True),connect=AsyncMock(return_value=lease))
    assert c.pending_cleanup is lease and c.reason=='cleanup_failed'
    with pytest.raises(RuntimeError):await c.recover(ERROR,OLD,next_sample=16000,close_old=AsyncMock(),connect=AsyncMock())


@pytest.mark.asyncio
async def test_unknown_recognition_boundary_remains_unknown():
    c,_=coordinator();lease=StreamLease(StreamIdentity('new','new-task',16000),AsyncMock())
    result=await c.recover(ERROR,OLD,next_sample=16000,close_old=AsyncMock(return_value=True),connect=AsyncMock(return_value=lease))
    assert result.unrecognized_start_sample is None
    await lease.close()


@pytest.mark.asyncio
@pytest.mark.parametrize('hint',[60000,float('inf')])
async def test_rate_limit_hint_cannot_bypass_retry_duration_budget(hint):
    c,_=coordinator();connect=AsyncMock()
    await c.recover(ProviderError('rate_limited','mock',True,{'retry_after_ms':hint}),OLD,
        next_sample=0,close_old=AsyncMock(return_value=True),connect=connect)
    connect.assert_not_called();assert c.state=='RECOVERY_FAILED'


@pytest.mark.asyncio
async def test_sample_offset_advances_during_backoff_and_handshake_without_wall_clock_inference():
    samples=[32000]
    async def sleep(_):samples[0]+=16000
    c=RecognitionRecoveryCoordinator(enabled=True,paid_retry_authorized=True,sleep=sleep)
    async def connect(request):
        assert request.next_sample==48000
        samples[0]+=8000 # PCM really captured while handshake was pending.
        return StreamLease(StreamIdentity('new','new-task',samples[0]),AsyncMock())
    result=await c.recover(ERROR,OLD,next_sample=32000,capture_sample=lambda:samples[0],
        close_old=AsyncMock(return_value=True),connect=connect)
    assert result.lease.identity.offset_sample==56000 and result.unrecognized_end_sample==56000
    assert result.unrecognized_start_sample is None
    await result.lease.close()
