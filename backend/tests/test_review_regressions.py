"""Review regression tests for PR192 backend auth/referral validation.

Two contracts enforced by the backend:

1. A referral reason consisting only of whitespace must be rejected by
   FastAPI, matching the Edge route (which trims and rejects).
2. A locally verified HS256 token must contain an ``exp`` claim. PyJWT only
   validates ``exp`` when it is present, so a token without it is rejected
   because ``require=["exp"]`` is passed.
"""

import jwt
import pytest
from pydantic import ValidationError

from app.api.routes.referral_routes import CreateReferralRequest
from app.core import auth


def test_whitespace_only_referral_reason_is_rejected():
    with pytest.raises(ValidationError):
        CreateReferralRequest(
            receiving_facility_id="00000000-0000-0000-0000-0000000000a1",
            reason="   ",
            urgency="URGENT",
        )


def test_local_hs256_verification_rejects_a_token_without_exp(monkeypatch):
    secret = "local-test-secret-with-sufficient-length"
    monkeypatch.setattr(auth.settings, "supabase_jwt_secret", secret)
    token = jwt.encode(
        {"sub": "user-1", "aud": "authenticated"},
        secret,
        algorithm="HS256",
    )
    assert auth._decode_local(token) is None
