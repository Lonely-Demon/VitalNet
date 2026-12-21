"""
Tests for LLM circuit breaker and SBAR fallback briefing (BUG-26, BUG-27, BUG-64).
"""
import time
from unittest.mock import AsyncMock

import httpx
import pytest
from app.services import llm
from app.services.llm import (
    CircuitState,
    LlmCircuitBreaker,
    _fallback_briefing,
    generate_briefing,
    llm_circuit_breaker,
)


@pytest.mark.asyncio
async def test_generate_briefing_keeps_local_summary_when_egress_is_disabled(monkeypatch):
    monkeypatch.setattr(llm, "_groq_client", None)
    monkeypatch.setattr(llm, "_gemini_configured", False)
    llm_circuit_breaker.reset()

    result = await generate_briefing(
        {"symptoms": ["chest_pain"]},
        {"triage_level": "URGENT", "risk_driver": "chest pain"},
    )

    assert result["llm_status"] == "fallback"
    assert result["_model_used"] == "deterministic-clinical-core-v1"
    assert result["differential_diagnoses"]
    assert result["recommended_immediate_actions"]


@pytest.mark.parametrize("failure", [
    httpx.TimeoutException("provider timeout"),
    httpx.HTTPStatusError("quota exceeded", request=httpx.Request("POST", "https://gemini.invalid"), response=httpx.Response(429)),
    None,
], ids=["timeout", "quota", "invalid-json"])
@pytest.mark.asyncio
async def test_generate_briefing_preserves_deterministic_fallback_on_gemini_failures(monkeypatch, failure):
    monkeypatch.setattr(llm, "_groq_client", None)
    monkeypatch.setattr(llm, "_gemini_configured", True)
    monkeypatch.setattr(llm.settings, "external_patient_text_enabled", True)
    monkeypatch.setattr(llm.settings, "environment", "development")
    monkeypatch.setattr(llm.settings, "gemini_synthetic_dev_enabled", True)
    llm_circuit_breaker.reset()
    if failure is None:
        mock_call = AsyncMock(return_value="not valid JSON")
    else:
        mock_call = AsyncMock(side_effect=failure)
    monkeypatch.setattr(llm, "_gemini_text", mock_call)

    result = await generate_briefing(
        {"symptoms": ["chest_pain"]},
        {"triage_level": "EMERGENCY", "confidence_score": 0.9, "risk_driver": "chest pain"},
    )

    assert result["llm_status"] == "fallback"
    assert result["_model_used"] == "deterministic-clinical-core-v1"
    assert result["triage_level"] == "EMERGENCY"
    assert mock_call.await_count >= 1


@pytest.mark.asyncio
async def test_briefing_does_not_use_gemini_outside_opted_in_synthetic_development(monkeypatch):
    monkeypatch.setattr(llm, "_groq_client", None)
    monkeypatch.setattr(llm, "_gemini_configured", True)
    monkeypatch.setattr(llm.settings, "environment", "production")
    monkeypatch.setattr(llm.settings, "gemini_synthetic_dev_enabled", True)
    gemini = AsyncMock(return_value='{"differential_diagnoses":[]}')
    monkeypatch.setattr(llm, "_gemini_text", gemini)
    llm_circuit_breaker.reset()

    result = await generate_briefing(
        {"symptoms": ["chest_pain"]},
        {"triage_level": "URGENT", "confidence_score": 0.9, "risk_driver": "chest pain"},
    )

    assert result["llm_status"] == "fallback"
    gemini.assert_not_called()


def test_circuit_breaker_state_machine():
    cb = LlmCircuitBreaker(failure_threshold=3, recovery_timeout=0.2)
    assert cb.state == CircuitState.CLOSED
    assert not cb.is_open()

    # Client errors do not increment upstream failure count (BUG-26)
    cb.record_failure(is_upstream=False)
    assert cb.consecutive_failures == 0
    assert cb.state == CircuitState.CLOSED

    # 1st and 2nd upstream failures
    cb.record_failure(is_upstream=True)
    assert cb.consecutive_failures == 1
    assert cb.state == CircuitState.CLOSED

    cb.record_failure(is_upstream=True)
    assert cb.consecutive_failures == 2
    assert cb.state == CircuitState.CLOSED

    # 3rd upstream failure trips to OPEN
    cb.record_failure(is_upstream=True)
    assert cb.consecutive_failures == 3
    assert cb.state == CircuitState.OPEN
    assert cb.is_open() is True

    # Cooldown transition to HALF_OPEN
    time.sleep(0.25)
    assert cb.is_open() is False
    assert cb.state == CircuitState.HALF_OPEN

    # Success in HALF_OPEN resets to CLOSED
    cb.record_success()
    assert cb.state == CircuitState.CLOSED
    assert cb.consecutive_failures == 0


def test_fallback_briefing_separates_rule_mandated_vs_symptom_inferred():
    form_data = {
        "symptoms": ["chest_pain", "breathlessness"],
        "patient_age": 55,
        "patient_sex": "male",
    }
    triage_result = {
        "triage_level": "EMERGENCY",
        "risk_driver": "Chest pain with breathlessness",
        "low_confidence": False,
    }

    briefing = _fallback_briefing(triage_result, form_data)

    assert "rule_mandated_actions" in briefing
    assert "symptom_inferred_actions" in briefing
    assert len(briefing["rule_mandated_actions"]) > 0
    assert any("ABCDE" in act for act in briefing["rule_mandated_actions"])

    assert len(briefing["symptom_inferred_actions"]) > 0
    assert any("ECG" in act for act in briefing["symptom_inferred_actions"])

    # recommended_immediate_actions contains tagged items
    for act in briefing["recommended_immediate_actions"]:
        assert act.startswith("[Rule-Mandated]") or act.startswith("[Symptom-Inferred]")


@pytest.mark.asyncio
async def test_generate_briefing_fast_fails_when_circuit_open():
    llm_circuit_breaker.reset()
    # Trip circuit to OPEN
    llm_circuit_breaker.record_failure(is_upstream=True)
    llm_circuit_breaker.record_failure(is_upstream=True)
    llm_circuit_breaker.record_failure(is_upstream=True)
    assert llm_circuit_breaker.is_open() is True

    t0 = time.monotonic()
    res = await generate_briefing(
        {"symptoms": ["chest_pain"]},
        {"triage_level": "EMERGENCY", "risk_driver": "Chest pain"},
    )
    elapsed = time.monotonic() - t0

    assert elapsed < 0.1  # Fast fail without waiting for network timeout
    assert res["llm_status"] == "fallback"

    llm_circuit_breaker.reset()


@pytest.mark.asyncio
async def test_local_text_mode_bypasses_both_providers_with_keys(monkeypatch):
    monkeypatch.setattr(llm.settings, "external_patient_text_enabled", False)
    chain = AsyncMock()
    groq = AsyncMock()
    monkeypatch.setattr(llm, "_attempt_provider_chain", chain)
    monkeypatch.setattr(llm, "_groq_client", groq)
    monkeypatch.setattr(llm, "_gemini_configured", True)
    triage = {"triage_level": "URGENT", "risk_driver": "fever"}
    briefing = await llm.generate_briefing({"symptoms": ["fever"]}, triage)
    summary = await llm.generate_patient_summary(briefing, triage)
    assert briefing["llm_status"] == "fallback"
    assert summary["summary"] and summary["generated"] is False
    chain.assert_not_called()
    groq.chat.completions.create.assert_not_called()


def test_provider_context_excludes_prior_visit_calendar_dates():
    context = llm._build_patient_context(
        {"patient_age": 30, "patient_sex": "female", "symptoms": ["fever"]},
        {"triage_level": "URGENT", "confidence_score": 0.8, "risk_driver": "fever",
         "prior_visits": [{"created_at": "2026-01-02T04:00:00Z", "triage_level": "ROUTINE"}]},
    )
    assert "Prior Visit" in context
    assert "2026-01-02" not in context
