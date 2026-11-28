import asyncio
import threading

import pytest

from app.ws import live


@pytest.mark.asyncio
async def test_preparing_captures_count_toward_process_limit(monkeypatch):
    loop = asyncio.get_running_loop()
    entered = [asyncio.Event(), asyncio.Event()]
    release = threading.Event()
    calls = []
    failures = []
    captures = [live.LiveCapture(None, str(i), str(i)) for i in range(3)]
    monkeypatch.setattr(live, 'connections', {c.session_id: c for c in captures})

    def prepare(index, request_id):
        calls.append(index)
        if index < 2:
            loop.call_soon_threadsafe(entered[index].set)
            if not release.wait(5):
                raise AssertionError('test did not release preparation')
        return {'code': 'mock_prepare_finished', 'message': 'no provider created'}

    async def record(event_type, **fields):
        failures.append((fields['request_id'], fields['code']))

    for i, capture in enumerate(captures):
        monkeypatch.setattr(capture, '_prepare_start', lambda request_id, i=i: prepare(i, request_id))
        monkeypatch.setattr(capture, 'transient', record)

    pending = [asyncio.create_task(captures[0].start('first'))]
    try:
        await asyncio.wait_for(entered[0].wait(), 2)
        await asyncio.wait_for(captures[0].start('duplicate'), 2)
        assert ('duplicate', 'already_recording') in failures
        assert calls == [0]

        pending.append(asyncio.create_task(captures[1].start('second')))
        await asyncio.wait_for(entered[1].wait(), 2)
        await asyncio.wait_for(captures[2].start('third'), 2)
        assert ('third', 'concurrency_limit') in failures
        assert 2 not in calls
    finally:
        release.set()
        await asyncio.gather(*pending)

    # Both rejected preparations released their reservations.
    await captures[2].start('later')
    assert ('later', 'mock_prepare_finished') in failures