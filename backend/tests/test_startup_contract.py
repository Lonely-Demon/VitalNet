"""The boot check should exercise column names without downloading case data."""
from unittest.mock import MagicMock

import pytest

from app.core import database


def test_startup_validates_empty_projections(monkeypatch):
    client = MagicMock()
    monkeypatch.setattr(database, "supabase_anon", client)
    queries = {}
    client.rpc.return_value.execute.return_value.data = True
    client.table.side_effect = lambda name: queries.setdefault(name, MagicMock())
    database.validate_schema_compatibility()
    for name, required in {
        "case_records": {
            "follow_up_required", "follow_up_completed_at", "follow_up_due_at",
            "age_months", "muac_mm", "paediatric_advisory",
        },
        "case_outcomes": {"case_id", "actual_severity"},
        "facilities": {"capacity_status"},
        "profiles": {"role", "facility_id"},
        "referrals": {"case_id", "status", "sbar_version", "sbar_draft"},
    }.items():
        query = queries[name]
        assert required <= set(query.select.call_args.args[0].split(","))
        query.select.return_value.limit.assert_called_once_with(0)
        query.select.return_value.limit.return_value.execute.assert_called_once_with()


def test_missing_migration_stops_startup(monkeypatch):
    client = MagicMock()
    monkeypatch.setattr(database, "supabase_anon", client)
    def table(name):
        query = MagicMock()
        if name == "referrals":
            query.select.return_value.limit.return_value.execute.side_effect = ValueError("missing field")
        return query
    client.table.side_effect = table
    with pytest.raises(RuntimeError, match="referrals.*migrations"):
        database.validate_schema_compatibility()


@pytest.mark.parametrize("ready", [False, None, "false"])
def test_missing_workflow_contract_stops_startup(monkeypatch, ready):
    client = MagicMock()
    client.rpc.return_value.execute.return_value.data = ready
    monkeypatch.setattr(database, "supabase_anon", client)
    with pytest.raises(RuntimeError, match="Referral trigger"):
        database.validate_schema_compatibility()
    client.rpc.assert_called_once_with("workflow_contract_ready", {})
