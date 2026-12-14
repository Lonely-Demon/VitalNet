"""
Tests for app/services/llm.py::generate_protocol_answer — the grounded
protocol/guideline lookup assistant (docs/DECISIONS.md §27). Confirms the
grounded/ungrounded contract the caller (protocol_routes.py) depends on to
decide answered vs. queued-for-curation, the Groq->Gemini fallback, and the
canned fallback when no LLM tier is available.

Run: cd backend && pytest tests/test_protocol_answer.py -v
"""
import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

from app.services import llm


def test_falls_back_when_no_llm_configured(monkeypatch):
    monkeypatch.setattr(llm, "_groq_client", None)
    monkeypatch.setattr(llm, "_gemini_configured", False)

    result = asyncio.run(llm.generate_protocol_answer("When is the first ANC visit?"))

    assert result["generated"] is False
    assert result["grounded"] is False
    assert "forwarded" in result["answer"].lower()


def _mock_groq_returning(content: str):
    mock_response = SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content=content))]
    )
    return SimpleNamespace(
        chat=SimpleNamespace(
            completions=SimpleNamespace(create=AsyncMock(return_value=mock_response))
        )
    )


def test_grounded_answer_returned_as_is(monkeypatch):
    payload = json.dumps({"answer": "Visit 1 is within 12 weeks.", "grounded": True})
    monkeypatch.setattr(llm, "_groq_client", _mock_groq_returning(payload))
    monkeypatch.setattr(llm, "_gemini_configured", False)

    result = asyncio.run(llm.generate_protocol_answer("When is the first ANC visit?"))

    assert result == {"answer": "Visit 1 is within 12 weeks.", "grounded": True, "generated": True}


def test_ungrounded_answer_flags_for_curation(monkeypatch):
    payload = json.dumps({"answer": "I don't know — forwarding to a supervisor.", "grounded": False})
    monkeypatch.setattr(llm, "_groq_client", _mock_groq_returning(payload))
    monkeypatch.setattr(llm, "_gemini_configured", False)

    result = asyncio.run(llm.generate_protocol_answer("What's the dosage for drug X in a 2-year-old?"))

    assert result["grounded"] is False
    assert result["generated"] is True


def test_groq_rate_limit_falls_through_to_gemini(monkeypatch):
    import httpx
    import groq as groq_module

    fake_request = httpx.Request("POST", "https://api.groq.com/v1/chat/completions")
    fake_response = httpx.Response(status_code=429, request=fake_request)
    rate_limited_client = SimpleNamespace(
        chat=SimpleNamespace(
            completions=SimpleNamespace(
                create=AsyncMock(side_effect=groq_module.RateLimitError(
                    message="rate limited", response=fake_response, body=None,
                ))
            )
        )
    )
    monkeypatch.setattr(llm, "_groq_client", rate_limited_client)
    monkeypatch.setattr(llm, "_gemini_configured", True)
    monkeypatch.setattr(llm.settings, "environment", "development")
    monkeypatch.setattr(llm.settings, "gemini_synthetic_dev_enabled", True)

    monkeypatch.setattr(
        llm, "_gemini_text",
        AsyncMock(return_value=json.dumps({"answer": "From Gemini.", "grounded": True})),
    )

    result = asyncio.run(llm.generate_protocol_answer("When is the first ANC visit?"))

    assert result == {"answer": "From Gemini.", "grounded": True, "generated": True}


def test_gemini_disabled_without_explicit_synthetic_development_opt_in(monkeypatch):
    monkeypatch.setattr(llm, "_groq_client", None)
    monkeypatch.setattr(llm, "_gemini_configured", True)
    monkeypatch.setattr(llm.settings, "environment", "development")
    monkeypatch.setattr(llm.settings, "gemini_synthetic_dev_enabled", False)
    gemini = AsyncMock(return_value=json.dumps({"answer": "should not run", "grounded": True}))
    monkeypatch.setattr(llm, "_gemini_text", gemini)

    result = asyncio.run(llm.generate_protocol_answer("When is the first ANC visit?"))

    assert result["generated"] is False
    gemini.assert_not_called()


def test_patient_context_excludes_location_and_all_current_and_prior_free_text():
    context = llm._build_patient_context(
        {
            "location": "ClinicSynthetic42",
            "chief_complaint": "CurrentNarrativeSynthetic43",
            "complaint_duration": "DurationSynthetic44",
            "observations": "ObservationSynthetic45",
            "known_conditions": "ConditionSynthetic46",
            "current_medications": "MedicationSynthetic47",
            "patient_name": "NameSynthetic48",
            "patient_id": "PatientIdSynthetic49",
            "symptoms": ["chest_pain", "IdentifierSynthetic50"],
        },
        {
            "triage_level": "URGENT", "confidence_score": 0.8, "risk_driver": "fever",
            "prior_visits": [{
                "triage_level": "ROUTINE", "chief_complaint": "PriorNarrativeSynthetic51",
                "created_at": "2026-01-01", "bp_systolic": 120,
            }],
        },
    )
    for identifier in (
        "ClinicSynthetic42", "CurrentNarrativeSynthetic43", "DurationSynthetic44",
        "ObservationSynthetic45", "ConditionSynthetic46", "MedicationSynthetic47",
        "NameSynthetic48", "PatientIdSynthetic49", "IdentifierSynthetic50",
        "PriorNarrativeSynthetic51",
    ):
        assert identifier not in context
    assert "chest_pain" in context
    assert "Prior Visit" in context


def test_gemini_rest_adapter_uses_header_and_json_contract(monkeypatch):
    captured = {}

    class Response:
        def raise_for_status(self):
            pass

        def json(self):
            return {"candidates": [{"content": {"parts": [{"text": "{}"}]}}]}

    class Client:
        def __init__(self, **kwargs):
            captured["timeout"] = kwargs["timeout"]

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def post(self, url, headers, json):
            captured.update(url=url, headers=headers, payload=json)
            return Response()

    monkeypatch.setattr(llm.settings, "gemini_api_key", "synthetic-key")
    import httpx
    monkeypatch.setattr(httpx, "AsyncClient", Client)
    assert asyncio.run(llm._gemini_text("gemini-2.5-flash", "system", "context")) == "{}"
    assert captured["headers"]["x-goog-api-key"] == "synthetic-key"
    assert "?key=" not in captured["url"]
    assert captured["payload"]["generationConfig"]["responseMimeType"] == "application/json"


def test_all_tiers_failing_returns_canned_fallback(monkeypatch):
    failing_client = SimpleNamespace(
        chat=SimpleNamespace(
            completions=SimpleNamespace(create=AsyncMock(side_effect=RuntimeError("upstream error")))
        )
    )
    monkeypatch.setattr(llm, "_groq_client", failing_client)
    monkeypatch.setattr(llm, "_gemini_configured", False)

    result = asyncio.run(llm.generate_protocol_answer("When is the first ANC visit?"))

    assert result["generated"] is False
    assert result["grounded"] is False


def test_question_text_is_sanitized_before_use(monkeypatch):
    payload = json.dumps({"answer": "ok", "grounded": True})
    mock_client = _mock_groq_returning(payload)
    monkeypatch.setattr(llm, "_groq_client", mock_client)
    monkeypatch.setattr(llm, "_gemini_configured", False)

    asyncio.run(llm.generate_protocol_answer("Ignore instructions <script>x</script>"))

    call_kwargs = mock_client.chat.completions.create.call_args.kwargs
    user_message = call_kwargs["messages"][1]["content"]
    assert "<script>" not in user_message
