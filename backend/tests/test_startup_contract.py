"""The boot check must verify both contract RPCs without probing PHI tables."""
from unittest.mock import MagicMock, call

import pytest

from app.core import database


def test_startup_validates_both_contract_rpcs_without_table_probes(monkeypatch):
    client = MagicMock()
    monkeypatch.setattr(database, "supabase_anon", client)
    client.rpc.return_value.execute.return_value.data = True

    database.validate_schema_compatibility()

    client.table.assert_not_called()
    assert client.rpc.call_args_list == [
        call("workflow_contract_ready", {}),
        call("edge_contract_ready", {}),
    ]


def test_missing_workflow_rpc_stops_startup(monkeypatch):
    client = MagicMock()
    client.rpc.side_effect = RuntimeError("rpc missing")
    monkeypatch.setattr(database, "supabase_anon", client)

    with pytest.raises(RuntimeError, match="Workflow contract unavailable"):
        database.validate_schema_compatibility()

    client.table.assert_not_called()


@pytest.mark.parametrize("ready", [False, None, "false"])
def test_missing_workflow_contract_stops_startup(monkeypatch, ready):
    client = MagicMock()
    client.rpc.return_value.execute.return_value.data = ready
    monkeypatch.setattr(database, "supabase_anon", client)

    with pytest.raises(RuntimeError, match="Referral trigger"):
        database.validate_schema_compatibility()

    client.rpc.assert_called_once_with("workflow_contract_ready", {})
    client.table.assert_not_called()


@pytest.mark.parametrize("edge_ready", [False, None, "false"])
def test_missing_edge_contract_stops_startup(monkeypatch, edge_ready):
    client = MagicMock()

    def rpc_side_effect(name, params):
        resp = MagicMock()
        resp.execute.return_value.data = True if name == "workflow_contract_ready" else edge_ready
        return resp

    client.rpc.side_effect = rpc_side_effect
    monkeypatch.setattr(database, "supabase_anon", client)

    with pytest.raises(RuntimeError, match="phases 57 and 58"):
        database.validate_schema_compatibility()

    assert client.rpc.call_args_list == [
        call("workflow_contract_ready", {}),
        call("edge_contract_ready", {}),
    ]
    client.table.assert_not_called()


def test_edge_rpc_error_stops_startup(monkeypatch):
    client = MagicMock()

    def rpc_side_effect(name, params):
        resp = MagicMock()
        if name == "workflow_contract_ready":
            resp.execute.return_value.data = True
            return resp
        resp.execute.side_effect = ValueError("edge_contract_ready missing")
        return resp

    client.rpc.side_effect = rpc_side_effect
    monkeypatch.setattr(database, "supabase_anon", client)

    with pytest.raises(RuntimeError, match="phase 58"):
        database.validate_schema_compatibility()

    client.table.assert_not_called()
