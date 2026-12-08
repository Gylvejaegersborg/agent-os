from __future__ import annotations

import asyncio
import gc
import io
import sys
import threading
import time
import wave
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from . import settings
from .telemetry import rss_mb

if str(settings.VOICE_ROOT) not in sys.path:
    sys.path.insert(0, str(settings.VOICE_ROOT))


@dataclass
class Transcript:
    text: str
    engine: str
    elapsed_ms: int
    duration_s: float
    speech_detected: bool


class SpeechRuntime:
    """One lazy Phonon 2 ONNX session, explicitly restricted to CPUExecutionProvider."""

    def __init__(self) -> None:
        self._model = None
        self._model_lock = threading.Lock()
        self._inference_lock = threading.Lock()
        self._last_used = 0.0
        self._vad_type = None

    def new_vad(self):
        if not settings.vad_ready():
            return None
        if self._vad_type is None:
            from voice_service.vad import SileroVad

            self._vad_type = SileroVad
        return self._vad_type(settings.VAD_MODEL_PATH, threads=1, sample_rate=settings.SAMPLE_RATE)

    def _load_model(self):
        with self._model_lock:
            if self._model is not None:
                return self._model
            if not settings.phonon_ready():
                raise RuntimeError(f"Phonon 2 weights are missing under {settings.PHONON_MODEL_DIR}")
            before = rss_mb()
            if before > 800:
                raise MemoryError(f"Refusing STT load at {before:.1f} MB RSS to protect the 1536 MB sidecar budget")

            import onnxruntime as ort
            import onnx_asr

            session_options = ort.SessionOptions()
            session_options.intra_op_num_threads = 2
            session_options.inter_op_num_threads = 1
            session_options.enable_cpu_mem_arena = False
            session_options.add_session_config_entry("session.intra_op.allow_spinning", "0")
            model = onnx_asr.load_model(
                "nemo-conformer-tdt",
                settings.PHONON_MODEL_DIR,
                quantization="int8",
                sess_options=session_options,
                providers=["CPUExecutionProvider"],
            )
            self._model = model
            if rss_mb() > settings.MAX_RSS_MB:
                self._model = None
                del model
                gc.collect()
                raise MemoryError("Phonon 2 load exceeded the 1536 MB RSS budget and was unloaded")
            self._last_used = time.monotonic()
            return self._model

    def transcribe(self, audio: np.ndarray) -> Transcript:
        model = self._load_model()
        started = time.perf_counter()
        with self._inference_lock:
            recognized = model.recognize(audio.astype(np.float32, copy=False), sample_rate=settings.SAMPLE_RATE)
        text = str(recognized or "").strip()
        self._last_used = time.monotonic()
        return Transcript(text, "Phonon 2 (ONNX CPU)", round((time.perf_counter() - started) * 1000), round(audio.size / settings.SAMPLE_RATE, 2), bool(audio.size))

    def unload_if_idle(self, now: float | None = None) -> bool:
        with self._model_lock:
            idle_for = (time.monotonic() if now is None else now) - self._last_used
            if self._model is None or not self._last_used or idle_for < settings.MODEL_IDLE_SECONDS:
                return False
            self._model = None
        gc.collect()
        return True

    def unload(self) -> None:
        with self._model_lock:
            self._model = None
        gc.collect()

    @property
    def stt_loaded(self) -> bool:
        return self._model is not None


speech = SpeechRuntime()
inference_gate = asyncio.Semaphore(1)


def decode_wav(data: bytes) -> tuple[np.ndarray, int]:
    try:
        with wave.open(io.BytesIO(data), "rb") as source:
            channels, width, rate, frames, compression = (
                source.getnchannels(), source.getsampwidth(), source.getframerate(), source.getnframes(), source.getcomptype()
            )
            if compression != "NONE":
                raise ValueError("compressed WAV audio is not supported")
            raw = source.readframes(frames)
    except (wave.Error, EOFError) as exc:
        raise ValueError(f"invalid WAV audio: {exc}") from exc
    if channels < 1 or rate < 1 or frames < 1:
        raise ValueError("audio has no samples or an invalid WAV header")
    if width == 1:
        samples = (np.frombuffer(raw, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
    elif width == 2:
        samples = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    elif width == 3:
        octets = np.frombuffer(raw, dtype=np.uint8).reshape(-1, 3).astype(np.int32)
        ints = octets[:, 0] | (octets[:, 1] << 8) | (octets[:, 2] << 16)
        ints = (ints ^ 0x800000) - 0x800000
        samples = ints.astype(np.float32) / 8388608.0
    elif width == 4:
        samples = np.frombuffer(raw, dtype="<i4").astype(np.float32) / 2147483648.0
    else:
        raise ValueError(f"unsupported WAV sample width: {width} bytes")
    if samples.size % channels:
        raise ValueError("WAV sample count is not aligned to its channel count")
    if channels > 1:
        samples = samples.reshape(-1, channels).mean(axis=1)
    return resample(samples, rate, settings.SAMPLE_RATE), rate


def resample(samples: np.ndarray, source_rate: int, target_rate: int) -> np.ndarray:
    if source_rate == target_rate or samples.size == 0:
        return np.ascontiguousarray(samples, dtype=np.float32)
    target_size = max(1, round(samples.size * target_rate / source_rate))
    source_x = np.arange(samples.size, dtype=np.float32)
    target_x = np.arange(target_size, dtype=np.float32) * (source_rate / target_rate)
    return np.ascontiguousarray(np.interp(target_x, source_x, samples).astype(np.float32))


def speech_frames(audio: np.ndarray, vad) -> np.ndarray:
    """Use CPU VAD to discard silence while keeping a small lead-in and hangover."""
    if vad is None:
        return audio
    frame_size = settings.FRAME_SAMPLES
    pre_roll: list[np.ndarray] = []
    active: list[np.ndarray] = []
    silence_frames = 0
    started = False
    for offset in range(0, audio.size, frame_size):
        frame = audio[offset:offset + frame_size]
        if frame.size < frame_size:
            frame = np.pad(frame, (0, frame_size - frame.size))
        frame = np.asarray(frame, dtype=np.float32)
        probability = vad(frame)
        if probability >= settings.VAD_THRESHOLD:
            if not started:
                active.extend(pre_roll)
                started = True
            active.append(frame[: min(frame_size, audio.size - offset)])
            silence_frames = 0
        elif started:
            silence_frames += 1
            if silence_frames <= 20:
                active.append(frame[: min(frame_size, audio.size - offset)])
            else:
                break
        else:
            pre_roll.append(frame)
            if len(pre_roll) > 5:
                pre_roll.pop(0)
    if not started:
        return np.empty(0, dtype=np.float32)
    return np.concatenate(active) if active else np.empty(0, dtype=np.float32)


async def transcribe_bytes(data: bytes, sample_rate: int = settings.SAMPLE_RATE) -> Transcript:
    if len(data) > settings.MAX_AUDIO_BYTES:
        raise ValueError(f"audio upload exceeds {settings.MAX_AUDIO_BYTES // (1024 * 1024)} MB")
    if data[:4] == b"RIFF" and data[8:12] == b"WAVE":
        audio, _ = decode_wav(data)
    else:
        if len(data) % 2:
            raise ValueError("raw audio must be signed 16-bit little-endian PCM")
        if not 8000 <= sample_rate <= 48000:
            raise ValueError("sample_rate must be between 8000 and 48000 Hz")
        audio = np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768.0
        audio = resample(audio, sample_rate, settings.SAMPLE_RATE)
    vad = await asyncio.to_thread(speech.new_vad)
    gated = await asyncio.to_thread(speech_frames, audio, vad)
    if gated.size < int(settings.SAMPLE_RATE * 0.12):
        return Transcript("", "Silero VAD (CPU)", 0, round(audio.size / settings.SAMPLE_RATE, 2), False)
    async with inference_gate:
        return await asyncio.to_thread(speech.transcribe, gated)
