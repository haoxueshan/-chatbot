import asyncio
import threading

import pytest

from app.providers.transport import blocking_call


@pytest.mark.asyncio
@pytest.mark.parametrize('write_fails', [False, True])
async def test_repeated_cancel_joins_worker_before_owner_cleanup(write_fails):
    loop = asyncio.get_running_loop()
    entered = asyncio.Event()
    release = threading.Event()
    finished = threading.Event()
    cleanup_saw_finished = []

    def write():
        try:
            loop.call_soon_threadsafe(entered.set)
            if not release.wait(5):
                raise AssertionError('test did not release worker')
            if write_fails:
                raise OSError('injected write failure')
        finally:
            finished.set()

    async def owner():
        try:
            await blocking_call(write)
        finally:
            cleanup_saw_finished.append(finished.is_set())

    task = asyncio.create_task(owner())
    try:
        await asyncio.wait_for(entered.wait(), 2)
        task.cancel()
        await asyncio.sleep(0)  # Deliver first cancellation while worker is blocked.
        task.cancel()
        await asyncio.wait({task}, timeout=0.05)
        assert not task.done()
        assert cleanup_saw_finished == []
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)

    assert cleanup_saw_finished == [True]
    if write_fails:
        with pytest.raises(OSError, match='injected write failure'):
            task.result()
    else:
        assert task.cancelled()