"""Clock-driven PCM throughput tests: no sockets, sleeps or paid providers."""

import pytest

from app.services.audio_diagnostics import AudioRateMonitor


@pytest.mark.parametrize('sent_per_tick,expected_eta', [(3200, None), (1600, 6000)])
def test_complete_windows_and_persistent_growth(sent_per_tick, expected_eta):
    now = 0.0
    monitor = AudioRateMonitor(clock=lambda: now)
    for tick in range(100):
        now = (tick + .5) / 10
        monitor.record(received=3200, accepted=3200)
        monitor.record(sent=sent_per_tick, wait_ms=150 if tick % 10 == 0 else 10)
    now = 10.0
    outstanding = (3200 - sent_per_tick) * 100
    stats = monitor.snapshot(outstanding_bytes=outstanding, capacity_bytes=256000)
    assert stats['receive_bytes_per_second_1s'] == stats['receive_bytes_per_second_5s'] == 32000
    assert stats['send_bytes_per_second_5s'] == stats['send_bytes_per_second_10s'] == sent_per_tick * 10
    assert stats['outstanding_audio_ms'] == outstanding / 32
    assert stats['backlog_growth_ms_per_second'] == (3200 - sent_per_tick) * 10 / 32
    assert stats['estimated_time_to_overflow_ms'] == expected_eta
    assert stats['send_wait_p50_ms'] == 10
    assert stats['send_wait_p95_ms'] == 150


@pytest.mark.parametrize('send_ms', [10, 100, 150])
def test_serial_sender_with_paced_100ms_pcm(send_ms):
    # Model a single sender. Each completion releases exactly one 3200-byte
    # packet; the source keeps producing independently of send completion.
    now = 0.0
    monitor = AudioRateMonitor(clock=lambda: now)
    events = []
    free_at = 0
    for arrival in range(50, 10000, 100):
        events.append((arrival, 'receive'))
        free_at = max(free_at, arrival) + send_ms
        events.append((free_at, 'send'))

    outstanding = 0
    def advance(stamp, kind):
        nonlocal now, outstanding
        now = stamp / 1000
        if kind == 'receive':
            monitor.record(received=3200, accepted=3200)
            outstanding += 3200
        else:
            monitor.record(sent=3200, wait_ms=send_ms)
            outstanding -= 3200
        assert 0 <= outstanding <= 256000

    for stamp, kind in sorted(events):
        if stamp < 10000:
            advance(stamp, kind)
    now = 10.0
    stats = monitor.snapshot(outstanding_bytes=outstanding, capacity_bytes=256000)
    assert stats['receive_bytes_per_second_5s'] == 32000
    assert stats['send_wait_p95_ms'] == send_ms
    if send_ms == 150:
        # At most 34 packets complete in a five-second observation window.
        assert 33 * 3200 / 5 <= stats['send_bytes_per_second_5s'] <= 34 * 3200 / 5
        assert 300 <= stats['backlog_growth_ms_per_second'] <= 360
        assert outstanding == 34 * 3200
        assert 0 < stats['estimated_time_to_overflow_ms'] < 20000
    else:
        assert outstanding <= 3200
        assert stats['backlog_growth_ms_per_second'] == 0
        assert stats['estimated_time_to_overflow_ms'] is None

    for stamp, kind in sorted(events):
        if stamp >= 10000:
            advance(stamp, kind)
    assert outstanding == 0


def test_burst_and_rejected_payload_do_not_predict_sustained_growth():
    now = 0.0
    monitor = AudioRateMonitor(clock=lambda: now)
    snapshot = lambda: monitor.snapshot(outstanding_bytes=3200, capacity_bytes=256000)
    assert snapshot()['receive_bytes_per_second_1s'] is None
    now = 5.1
    monitor.record(received=9600, accepted=3200)
    now = 6.0
    stats = snapshot()
    assert stats['receive_bytes_per_second_1s'] == 9600
    assert stats['backlog_growth_ms_per_second'] == 20
    assert stats['estimated_time_to_overflow_ms'] is None
    now = 25.0
    assert snapshot()['receive_bytes_per_second_5s'] == 0
    assert snapshot()['send_wait_p95_ms'] is None