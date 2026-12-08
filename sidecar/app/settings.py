from __future__ import annotations

import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
VOICE_ROOT = ROOT / "voice"
PHONON_MODEL_DIR = Path(os.environ.get("PHONON_MODEL_DIR", VOICE_ROOT / "models" / "phonon-2"))
VAD_MODEL_PATH = Path(os.environ.get("VAD_MODEL_PATH", VOICE_ROOT / "models" / "silero_vad.onnx"))
OCR_MODEL_DIR = Path(os.environ.get("OCRIA_MODEL_DIR", r"C:\ai-stack\models\ocr\OCRia-nano-1"))
TTS_MODEL_DIR = Path(os.environ.get("LIBRA_TTS_DIR", r"C:\ai-stack\models\tts\libra-tts"))
MAX_RSS_MB = 1536.0
MAX_AUDIO_BYTES = 24 * 1024 * 1024
MODEL_IDLE_SECONDS = 300
VAD_THRESHOLD = 0.45
FRAME_SAMPLES = 512  # Silero VAD uses 32 ms frames at 16 kHz.
SAMPLE_RATE = 16000


def phonon_ready() -> bool:
    return all((PHONON_MODEL_DIR / name).is_file() for name in (
        "encoder-model.int8.onnx", "decoder_joint-model.int8.onnx", "vocab.txt", "config.json"
    ))


def vad_ready() -> bool:
    return VAD_MODEL_PATH.is_file()


def ocr_ready() -> bool:
    # OCRia's model runtime/decoder contract is intentionally not guessed. The
    # endpoint stays unavailable until a supported local package is installed.
    return False


def tts_ready() -> bool:
    # Libra-TTS artifacts/runtime are not interchangeable with other local TTS models.
    return False
