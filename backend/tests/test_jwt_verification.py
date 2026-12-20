"""JWT verification contracts for the PyJWT backend integration."""

import time

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa

from app.core import auth


def test_local_hs256_verification_checks_signature_audience_and_expiry(monkeypatch):
    secret = "local-test-secret-with-sufficient-length"
    monkeypatch.setattr(auth.settings, "supabase_jwt_secret", secret)

    valid = jwt.encode(
        {"sub": "user-1", "aud": "authenticated", "exp": time.time() + 60},
        secret,
        algorithm="HS256",
    )
    wrong_audience = jwt.encode(
        {"sub": "user-1", "aud": "other", "exp": time.time() + 60},
        secret,
        algorithm="HS256",
    )
    expired = jwt.encode(
        {"sub": "user-1", "aud": "authenticated", "exp": time.time() - 60},
        secret,
        algorithm="HS256",
    )

    assert auth._decode_local(valid)["sub"] == "user-1"
    assert auth._decode_local(wrong_audience) is None
    assert auth._decode_local(expired) is None
    assert auth._decode_local(valid + "x") is None

    without_exp = jwt.encode(
        {"sub": "user-1", "aud": "authenticated"},
        secret,
        algorithm="HS256",
    )
    assert auth._decode_local(without_exp) is None
    assert auth.verify_sub_for_rate_limit(without_exp) is None


def test_rate_limit_subject_requires_valid_jwks_signature(monkeypatch):
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public_numbers = private_key.public_key().public_numbers()
    jwk_data = {
        "kty": "RSA",
        "kid": "test-key",
        "n": jwt.utils.base64url_encode(
            public_numbers.n.to_bytes((public_numbers.n.bit_length() + 7) // 8, "big")
        ).decode(),
        "e": jwt.utils.base64url_encode(
            public_numbers.e.to_bytes((public_numbers.e.bit_length() + 7) // 8, "big")
        ).decode(),
    }
    monkeypatch.setattr(auth, "_get_jwks", lambda: {"keys": [jwk_data]})
    token = jwt.encode(
        {
            "sub": "user-2",
            "aud": "authenticated",
            "exp": time.time() + 60,
        },
        private_key,
        algorithm="RS256",
        headers={"kid": "test-key"},
    )
    tampered = token.rsplit(".", 1)[0] + ".invalid-signature"

    assert auth.verify_sub_for_rate_limit(token) == "user-2"
    assert auth.verify_sub_for_rate_limit(tampered) is None


def test_rate_limit_subject_rejects_unmatched_jwks_key(monkeypatch):
    monkeypatch.setattr(auth, "_get_jwks", lambda: {"keys": []})
    token = jwt.encode(
        {"sub": "user-3", "aud": "authenticated", "exp": time.time() + 60},
        "not-a-remote-signing-key-synthetic-1234",
        algorithm="HS256",
    )

    assert auth.verify_sub_for_rate_limit(token) is None
