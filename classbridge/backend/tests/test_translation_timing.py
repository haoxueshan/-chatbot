from datetime import datetime, timedelta, timezone
from app.services.translation_timing import TranslationTiming, wall_queue_ms


def test_timing_separates_monotonic_model_from_wall_queue():
    clock=[10.0];t=TranslationTiming(lambda:clock[0])
    clock[0]=10.25;t.token();clock[0]=10.5
    assert t.finish()=={'translation_model_first_ms':250,'translation_model_final_ms':500}
    now=datetime.now(timezone.utc)
    assert wall_queue_ms(now,now+timedelta(milliseconds=120))==(120,False)
    assert wall_queue_ms(now,now-timedelta(seconds=1))==(0,True)
