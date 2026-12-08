from __future__ import annotations

from . import settings


def unavailable_detail() -> dict[str, str]:
    return {
        "status": "unconfigured",
        "subsystem": "ocr",
        "model": "OCRia-nano-1",
        "message": f"OCRia-nano-1 local weights/runtime were not found under {settings.OCR_MODEL_DIR}; no remote OCR is used.",
    }


def recognize(_image: bytes) -> dict:
    """OCRia runtime adapter placeholder guarded by a strict local-weights check."""
    raise RuntimeError(unavailable_detail()["message"])
