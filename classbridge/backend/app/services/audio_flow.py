"""Per-capture PCM accounting. This module owns no audio, I/O or tasks."""

from dataclasses import dataclass
from typing import Mapping


@dataclass(slots=True)
class AudioByteLedger:
    """Admission owns these cumulative counters; each frame has one outcome.

    Received is derived rather than incremented separately. A malformed binary
    frame rejected by admission counts as rejected payload, not valid duration.
    All sizes are payload bytes, excluding transport headers and object overhead.
    """

    accepted: int = 0
    rejected: int = 0
    peak_outstanding: int = 0

    def accept(self, size: int, sent: int) -> None:
        self.accepted += size
        self.peak_outstanding = max(self.peak_outstanding, self.outstanding(sent))

    def reject(self, size: int) -> None:
        self.rejected += size

    def outstanding(self, sent: int) -> int:
        # Never subtract a batch until its local send has actually completed.
        return max(0, self.accepted - sent)

    def snapshot(
        self, transport: Mapping, *, sent: int, queued: int,
        archive_pending: int, archived: int, browser_captured: int | None = None,
    ) -> dict:
        """Combine owner-provided measurements without copying their state.

        queued, batch_pending, inflight and archive_pending are current gauges.
        Unsent is established at teardown; until then its value is unknown.
        Sent and uncertain are cumulative transport outcomes, NOT provider ACKs.
        Archived counts published bytes and may overlap either transport outcome.
        Browser capture is unknown unless reported by the same capture.
        """
        return {
            'browser_captured_pcm_bytes': browser_captured,
            'server_received_pcm_bytes': self.accepted + self.rejected,
            'server_accepted_pcm_bytes': self.accepted,
            'server_rejected_pcm_bytes': self.rejected,
            'queued_pcm_bytes': queued,
            'batch_pending_pcm_bytes': transport.get('batch_pending_pcm_bytes', 0),
            'upstream_inflight_pcm_bytes': transport.get('upstream_inflight_pcm_bytes', 0),
            'upstream_sent_pcm_bytes': sent,
            'upstream_delivery_uncertain_bytes': transport.get('uncertain_delivery_pcm_bytes', 0),
            'confirmed_unsent_pcm_bytes': transport.get('unsent_pcm_bytes'),
            'archive_pending_pcm_bytes': archive_pending,
            'archived_pcm_bytes': archived,
        }