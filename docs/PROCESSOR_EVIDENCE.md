# External processor evidence: Groq, Gemini and Sarvam

Reviewed 2026-12-13 from VitalNet source and public vendor documentation. This is a technical evidence note, not a legal opinion or vendor approval. Public policies do not reveal the account, plan, region, negotiated addenda or settings used by any particular deployment.

## What VitalNet sends

The legacy backend is the production path (see `AGENTS.md`). In `backend/app/services/llm.py`, `generate_briefing` sends an allow-listed, minimized context to Groq first (Llama 3.3 70B then Llama 3.1 8B), and, only during opted-in synthetic development, Gemini 2.5 Flash then Flash-Lite on fallback. It includes age, sex, coded symptoms, vitals, triage tier/confidence/risk signal and structured prior-visit vitals/tier. It excludes names, exact location, dates and narrative fields. `EXTERNAL_PATIENT_TEXT_ENABLED` gates this route. `backend/app/services/voice.py` sends the uploaded audio bytes to Groq Whisper (`whisper-large-v3-turbo`) and, after failure/unconfigured Groq, Sarvam (`saaras:v3`); language code is included. The voice route returns transcript and does not persist the audio in its own handler. These are still sensitive health data even when minimized.

## Published terms and implications

### Google Gemini Developer API

Google's [Gemini API Additional Terms](https://ai.google.dev/gemini-api/terms) distinguish unpaid services (including AI Studio and unpaid API quota) from paid services. The unpaid-services data-use section says Google may use submitted content and generated responses to provide, improve and develop products/services and machine-learning technologies, and human reviewers may read/process content; it warns not to submit sensitive, confidential or personal information. The paid-services section says prompts and responses are not used to improve Google products, while limited logging/retention may still apply for service/security purposes. Billing/account classification therefore matters; a zero-cost request on a project with a billing account is not necessarily treated as unpaid (verify current billing/account state and applicable terms).

The published [Gemini API abuse monitoring policy](https://ai.google.dev/gemini-api/docs/usage-policies) says prompts, contextual information and outputs may be retained for 55 days for abuse monitoring, security and legal/regulatory disclosure. This is distinct from model-training use. Google also states in the [Gemini API terms](https://ai.google.dev/gemini-api/terms) that the service may not be used in clinical practice, to provide medical advice, or in a manner overseen by/requiring medical-device regulatory clearance or approval. VitalNet's clinical briefing and protocol Q&A appear to implicate this restriction. The code now requires both `ENVIRONMENT=development` and `GEMINI_SYNTHETIC_DEV_ENABLED=true` for Gemini requests, with the flag false by default and Gemini hard-disabled in staging/production. The gate covers briefing and protocol Q&A; it does not authorize real patient use. Do not infer that paid service terms waive this use restriction; obtain written Google clarification/authorization before any clinical use.

### Groq

Groq's official [Your Data documentation](https://console.groq.com/docs/your-data) describes the controls and data handling for API requests; Groq's [Privacy Policy](https://groq.com/privacy-policy/) describes personal information handling generally. These public pages are not evidence of VitalNet's specific account tier, retention configuration, region, DPA, BAA, or any negotiated zero-retention arrangement. The public API documentation does not establish that health data is eligible for every Groq plan or that an account has HIPAA/health-data contractual coverage. The API can be configured for paid usage, but whether VitalNet is on a free, developer or paid arrangement and the terms applied to it are unknown.

### Sarvam

Sarvam's official [Terms of Service](https://www.sarvam.ai/terms-of-service) and [API documentation](https://docs.sarvam.ai/) are the relevant public sources. VitalNet's code uses the speech-to-text endpoint, but published general terms/API references alone do not establish the retention duration for uploaded audio/transcripts, training use, deletion behavior, processing region, a health-data addendum, or whether the specific account is on free credits or paid service. No claim of no-training, no-retention, India-only processing, HIPAA coverage or health-data suitability can be made from the code. Obtain current account-level contractual answers from Sarvam before sending real patient speech.

## Free versus paid summary

| Provider | Published distinction relevant here | Decision consequence |
|---|---|---|
| Gemini Developer API | Unpaid AI Studio/unpaid quota has broader content use and potential human review; paid-service terms restrict product-improvement use, while abuse-monitoring retention remains separately documented. | Runtime guard only permits explicitly synthetic development use. Staging/production are hard-disabled. Paid status does not resolve the published clinical-practice restriction. |
| Groq | Public API docs/policy describe API data handling, but the deployment's plan and contractual controls are not visible in this repository. | Verify plan-specific retention/training and signed health-data terms with Groq. |
| Sarvam | Public terms/API pages do not establish account-specific handling of health audio. Code comments about a fixed free signup credit describe billing, not privacy protections. | Verify free-credit and paid account terms separately; price tier alone proves no health-data safeguard. |

## Unknown deployment facts

Repository inspection cannot determine whether provider keys are configured in production, which account/project owns them, Gemini billing status, vendor region or subprocessors, retention/deletion settings, applicable DPA/BAA or other health-data addendum, training opt-outs, data-subject request handling, or current legal/consent approval. No credentials or live services were accessed. These facts require confirmation from the deployment operator and each vendor; retain written evidence for the exact account and endpoint.

## Sources

- Google Gemini API terms and data use: https://ai.google.dev/gemini-api/terms
- Google Gemini API abuse monitoring / retention: https://ai.google.dev/gemini-api/docs/usage-policies
- Groq API data documentation: https://console.groq.com/docs/your-data
- Groq privacy policy: https://groq.com/privacy-policy/
- Sarvam terms: https://www.sarvam.ai/terms-of-service
- Sarvam API documentation: https://docs.sarvam.ai/
- VitalNet implementation: `backend/app/services/llm.py`, `backend/app/services/voice.py`, `backend/app/api/routes/voice_routes.py`, `backend/app/core/config.py`.
