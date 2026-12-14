"""Synthetic-only checks for consent request operations; no I/O or PHI."""

from dataclasses import dataclass, field


@dataclass
class Request:
    request_id: str
    kind: str
    state: str = "received"
    acknowledged: bool = False
    reviewed: bool = False
    events: list[str] = field(default_factory=list)
    correction_versions: list[tuple[str, str, str]] = field(default_factory=list)


class Ledger:
    def __init__(self):
        self.requests: dict[str, Request] = {}
        self.future_processing: set[str] = {"SYNTH-CASE-01"}

    def receive(self, request_id: str, kind: str, offline: bool = False) -> Request:
        if request_id not in self.requests:
            self.requests[request_id] = Request(request_id, kind)
        request = self.requests[request_id]
        request.events.append("duplicate" if len(request.events) else "received")
        if offline:
            request.state = "queued_offline"
        return request

    def replay(self, request_id: str, stale_consent_snapshot: bool) -> Request:
        request = self.requests[request_id]
        # Reconciliation consults the current request, never the stale snapshot.
        request.events.append("stale_consent_ignored" if stale_consent_snapshot else "reconciled")
        if request.kind == "withdraw":
            self.future_processing.discard("SYNTH-CASE-01")
            request.state = "review_pending"
        return request

    def propose_correction(self, request_id: str, before: str, after: str, reviewer: str):
        request = self.requests[request_id]
        request.correction_versions.append((before, after, reviewer))
        request.state = "review_pending"

    def complete(self, request_id: str, acknowledged: bool, reviewed: bool):
        request = self.requests[request_id]
        request.acknowledged, request.reviewed = acknowledged, reviewed
        request.state = "completed" if acknowledged and reviewed else "action_pending"
        return request


def main():
    ledger = Ledger()
    req = ledger.receive("SYNTH-REQ-001", "withdraw", offline=True)
    assert req.state == "queued_offline"
    ledger.replay(req.request_id, stale_consent_snapshot=True)
    ledger.receive(req.request_id, "withdraw")
    assert len(ledger.requests) == 1
    assert ledger.future_processing == set()
    assert "stale_consent_ignored" in req.events
    assert ledger.complete(req.request_id, acknowledged=False, reviewed=True).state == "action_pending"
    assert ledger.complete(req.request_id, acknowledged=True, reviewed=True).state == "completed"

    correction = ledger.receive("SYNTH-REQ-002", "correction")
    ledger.propose_correction(correction.request_id, "fictional-old", "fictional-new", "reviewer-A")
    assert correction.correction_versions == [("fictional-old", "fictional-new", "reviewer-A")]
    assert correction.state == "review_pending"
    print("Synthetic workflow exercise passed (no external I/O).")


if __name__ == "__main__":
    main()
