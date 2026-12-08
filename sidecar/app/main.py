from __future__ import annotations

import asyncio
import base64
import contextlib
import json
import time
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import Response

from . import settings
from .audio_pipeline import inference_gate, speech, speech_frames
from .ocr_engine import unavailable_detail as ocr_unavailable
from .telemetry import rss_mb
from .tts_engine import unavailable_detail as tts_unavailable


def model_status() -> dict[str, dict[str, Any]]:
    return {
        "vad": {
            "status": "ready" if settings.vad_ready() else "unconfigured",
            "engine": "Silero VAD CPU fallback (TEN VAD is not installed)",
            "loaded": False,
        },
        "stt": {
            "status": "ready" if settings.phonon_ready() else "unconfigured",
            "engine": "Phonon 2 ONNX CPU",
            "loaded": speech.stt_loaded,
            "lazy": True,
        },
        "tts": {"status": "ready" if settings.tts_ready() else "unconfigured", "engine": "Libra-TTS ONNX CPU", "loaded": False},
        "ocr": {"status": "ready" if settings.ocr_ready() else "unconfigured", "engine": "OCRia-nano-1 CPU", "loaded": False},
    }


async def _idle_unloader() -> None:
    while True:
        await asyncio.sleep(30)
        async with inference_gate:
            if await asyncio.to_thread(speech.unload_if_idle):
                print("[sidecar] unloaded idle Phonon 2 model")


@asynccontextmanager
async def lifespan(_app: FastAPI):
    task = asyncio.create_task(_idle_unloader(), name="sidecar-model-idle-unloader")
    yield
    task.cancel()
    with contextlib.suppress(asyncio.CancelledError):
        await task
    await asyncio.to_thread(speech.unload)


app = FastAPI(title="agent-os CPU sidecar", lifespan=lifespan)


@app.get("/health")
def health() -> dict[str, Any]:
    return {
        "status": "ok",
        "rss_mb": rss_mb(),
        "loaded_models": model_status(),
        "cpu": {"device": "CPUExecutionProvider", "threads": 2, "vram_mb": 0},
        "optional_components": {
            "speech_isolation": {"status": "unconfigured", "message": "No local voice-isolator runtime or weights were found."},
            "ten_vad": {"status": "unconfigured", "fallback": "silero_vad.onnx"},
        },
    }


async def _read_audio(request: Request) -> tuple[bytes, int]:
    if request.headers.get("content-length"):
        try:
            if int(request.headers["content-length"]) > settings.MAX_AUDIO_BYTES:
                raise HTTPException(413, "audio upload exceeds 24 MB")
        except ValueError:
            raise HTTPException(400, "invalid Content-Length")
    content_type = request.headers.get("content-type", "").lower()
    sample_rate = int(request.headers.get("x-sample-rate", settings.SAMPLE_RATE))
    if content_type.startswith("multipart/form-data"):
        form = await request.form()
        upload = form.get("file") or form.get("audio")
        if upload is None or not hasattr(upload, "read"):
            raise HTTPException(400, "multipart request requires a file or audio field")
        data = await upload.read(settings.MAX_AUDIO_BYTES + 1)
    elif content_type.startswith("application/json"):
        try:
            body = await request.json()
            encoded = body.get("audioBase64")
            if not isinstance(encoded, str):
                raise ValueError("JSON request requires audioBase64")
            data = base64.b64decode(encoded, validate=True)
            sample_rate = int(body.get("sampleRate", sample_rate))
        except (ValueError, TypeError, json.JSONDecodeError) as exc:
            raise HTTPException(400, f"invalid audio JSON: {exc}") from exc
    else:
        data = await request.body()
    if not data:
        raise HTTPException(400, "audio body is empty")
    if len(data) > settings.MAX_AUDIO_BYTES:
        raise HTTPException(413, "audio upload exceeds 24 MB")
    return data, sample_rate


@app.post("/stt")
async def stt(request: Request) -> dict[str, Any]:
    if not settings.phonon_ready():
        raise HTTPException(503, {"status": "unconfigured", "subsystem": "stt", "model": "Phonon 2", "message": f"Local weights missing under {settings.PHONON_MODEL_DIR}"})
    try:
        data, sample_rate = await _read_audio(request)
        result = await transcribe_audio(data, sample_rate)
        return {"text": result.text, "model": result.engine, "elapsed_ms": result.elapsed_ms, "duration_s": result.duration_s, "speech_detected": result.speech_detected}
    except HTTPException:
        raise
    except (ValueError, MemoryError, RuntimeError) as exc:
        status = 503 if isinstance(exc, (MemoryError, RuntimeError)) else 400
        raise HTTPException(status, {"status": "error", "subsystem": "stt", "message": str(exc)}) from exc


async def transcribe_audio(data: bytes, sample_rate: int):
    from .audio_pipeline import transcribe_bytes

    return await transcribe_bytes(data, sample_rate)


@app.post("/tts")
async def tts(request: Request):
    if not settings.tts_ready():
        raise HTTPException(503, tts_unavailable())
    raise HTTPException(503, {"status": "unconfigured", "subsystem": "tts", "message": "Libra-TTS weights exist, but no compatible local runtime adapter is installed."})


@app.post("/ocr")
async def ocr(request: Request):
    if not settings.ocr_ready():
        raise HTTPException(503, ocr_unavailable())
    raise HTTPException(503, {"status": "unconfigured", "subsystem": "ocr", "message": "OCRia-nano-1 weights exist, but no compatible local runtime adapter is installed."})


@app.websocket("/ws/audio")
async def ws_audio(websocket: WebSocket) -> None:
    if not settings.phonon_ready():
        await websocket.accept()
        await websocket.send_json({"type": "error", "status": "unconfigured", "subsystem": "stt", "message": f"Phonon 2 weights missing under {settings.PHONON_MODEL_DIR}"})
        await websocket.close(code=1013)
        return
    if not settings.vad_ready():
        await websocket.accept()
        await websocket.send_json({"type": "error", "status": "unconfigured", "subsystem": "vad", "message": f"VAD weights missing under {settings.VAD_MODEL_PATH}"})
        await websocket.close(code=1013)
        return

    await websocket.accept()
    await websocket.send_json({"type": "ready", "sample_rate": settings.SAMPLE_RATE, "format": "pcm_s16le", "vad": "silero-cpu"})
    vad = await asyncio.to_thread(speech.new_vad)
    byte_buffer = bytearray()
    pre_roll: list[Any] = []
    utterance: list[Any] = []
    in_speech = False
    silence_count = 0
    frame_bytes = settings.FRAME_SAMPLES * 2
    utterance_started = 0.0
    try:
        while True:
            message = await websocket.receive()
            if message.get("type") == "websocket.disconnect":
                return
            if message.get("text") is not None:
                try:
                    command = json.loads(message["text"])
                except json.JSONDecodeError:
                    await websocket.send_json({"type": "error", "message": "Control messages must be JSON"})
                    continue
                if command.get("type") == "end" and in_speech:
                    await _finish_utterance(websocket, utterance, utterance_started)
                    utterance, in_speech, silence_count = [], False, 0
                elif command.get("type") == "ping":
                    await websocket.send_json({"type": "pong"})
                else:
                    await websocket.send_json({"type": "error", "message": "Send 16 kHz mono signed 16-bit PCM binary frames"})
                continue
            chunk = message.get("bytes")
            if not chunk:
                continue
            byte_buffer.extend(chunk)
            while len(byte_buffer) >= frame_bytes:
                raw = bytes(byte_buffer[:frame_bytes])
                del byte_buffer[:frame_bytes]
                frame = np_from_pcm16(raw)
                probability = float(await asyncio.to_thread(vad, frame))
                if probability >= settings.VAD_THRESHOLD:
                    if not in_speech:
                        in_speech = True
                        utterance_started = time.monotonic()
                        utterance = list(pre_roll)
                        await websocket.send_json({"type": "speech_start", "probability": round(probability, 3)})
                    utterance.append(frame)
                    silence_count = 0
                elif in_speech:
                    utterance.append(frame)
                    silence_count += 1
                    if silence_count >= 20:
                        await _finish_utterance(websocket, utterance, utterance_started)
                        pre_roll.clear()
                        utterance, in_speech, silence_count = [], False, 0
                else:
                    pre_roll.append(frame)
                    if len(pre_roll) > 5:
                        pre_roll.pop(0)
    except WebSocketDisconnect:
        return


async def _finish_utterance(websocket: WebSocket, frames: list[Any], started: float) -> None:
    import numpy as np

    audio = np.concatenate(frames) if frames else np.empty(0, dtype=np.float32)
    duration = round(time.monotonic() - started, 2)
    await websocket.send_json({"type": "speech_end", "duration_s": duration})
    if audio.size < int(settings.SAMPLE_RATE * 0.12):
        return
    async with inference_gate:
        try:
            result = await asyncio.to_thread(speech.transcribe, audio)
        except (RuntimeError, MemoryError) as exc:
            await websocket.send_json({"type": "error", "subsystem": "stt", "message": str(exc)})
            return
    await websocket.send_json({"type": "transcript", "text": result.text, "model": result.engine, "elapsed_ms": result.elapsed_ms, "duration_s": result.duration_s})


def np_from_pcm16(data: bytes):
    import numpy as np

    return np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768.0
