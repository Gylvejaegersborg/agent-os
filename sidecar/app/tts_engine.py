from __future__ import annotations

from . import settings


def unavailable_detail() -> dict[str, str]:
    return {
        "status": "unconfigured",
        "subsystem": "tts",
        "model": "Libra-TTS",
        "message": f"Libra-TTS local ONNX/CPU weights were not found under {settings.TTS_MODEL_DIR}; no remote TTS is used.",
    }


def synthesize(_text: str, _voice: str | None = None) -> bytes:
    """Libra-TTS local runtime adapter; unavailable until its requested weights exist."""
    raise RuntimeError(unavailable_detail()["message"])
