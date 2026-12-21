"""Bounded read contract for the voice upload route."""
import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from app.api.routes import voice_routes


def test_voice_upload_reads_at_most_limit_plus_one(monkeypatch):
    file = SimpleNamespace(
        content_type="audio/webm;codecs=opus",
        filename="synthetic.webm",
        read=AsyncMock(return_value=b"x" * (voice_routes.MAX_AUDIO_BYTES + 1)),
    )
    monkeypatch.setattr(voice_routes, "transcribe", AsyncMock())

    with pytest.raises(HTTPException) as error:
        asyncio.run(voice_routes.transcribe_audio.__wrapped__(
            request=SimpleNamespace(), file=file, language=None,
            authorization=None, user={},
        ))

    assert error.value.status_code == 413
    file.read.assert_awaited_once_with(voice_routes.MAX_AUDIO_BYTES + 1)
    voice_routes.transcribe.assert_not_awaited()


def test_voice_upload_rejects_oversize_content_length_before_read(monkeypatch):
    file = SimpleNamespace(
        content_type="audio/webm",
        filename="synthetic.webm",
        read=AsyncMock(),
    )
    monkeypatch.setattr(voice_routes, "transcribe", AsyncMock())
    req = SimpleNamespace(headers={"content-length": str(voice_routes.MAX_AUDIO_BYTES + 65537)})

    with pytest.raises(HTTPException) as error:
        asyncio.run(voice_routes.transcribe_audio.__wrapped__(
            request=req, file=file, language=None,
            authorization=None, user={},
        ))

    assert error.value.status_code == 413
    file.read.assert_not_awaited()
    voice_routes.transcribe.assert_not_awaited()


@pytest.mark.parametrize("bad_len", ["not-a-number", "-1", ""])
def test_voice_upload_rejects_malformed_content_length_with_400(monkeypatch, bad_len):
    file = SimpleNamespace(
        content_type="audio/webm",
        filename="synthetic.webm",
        read=AsyncMock(),
    )
    monkeypatch.setattr(voice_routes, "transcribe", AsyncMock())
    req = SimpleNamespace(headers={"content-length": bad_len})

    with pytest.raises(HTTPException) as error:
        asyncio.run(voice_routes.transcribe_audio.__wrapped__(
            request=req, file=file, language=None,
            authorization=None, user={},
        ))

    assert error.value.status_code == 400
    file.read.assert_not_awaited()
    voice_routes.transcribe.assert_not_awaited()
