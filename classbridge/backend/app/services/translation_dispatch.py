"""Local wake-up is advisory and only after commit; durable outbox is authoritative."""
from sqlalchemy import event
from sqlalchemy.orm import Session


def handoff_pending(payload, current):
    """Durable lease only: workers never share asyncio objects with a capture."""
    from datetime import datetime
    lease=payload.get('preview_handoff')
    if not lease:return False
    try:return current < datetime.fromisoformat(lease['deadline'])
    except (KeyError,TypeError,ValueError):return False


worker_loop = None
worker_wakeup = None


@event.listens_for(Session, 'after_commit')
def committed(db):
    if not db.info.pop('translation_pending', False): return
    if worker_loop and not worker_loop.is_closed() and worker_wakeup:
        worker_loop.call_soon_threadsafe(worker_wakeup.set)


@event.listens_for(Session, 'after_rollback')
def rolled_back(db):
    db.info.pop('translation_pending', None)
