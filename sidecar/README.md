# Local CPU sidecar

Run from `D:\agent-os` with the existing Python 3.11 environment:

```powershell
$env:OMP_NUM_THREADS = '2'
$env:MKL_NUM_THREADS = '2'
$env:ORT_NUM_THREADS = '2'
& .\voice\.venv\Scripts\python.exe -m sidecar.run
```

The service binds only to `127.0.0.1:8095`. It uses ONNX Runtime with
`CPUExecutionProvider`, one worker, a single concurrent STT inference, and a
lazy Phonon 2 model that unloads after five idle minutes. No CUDA or cloud
runtime is used. `GET /health` reports RSS and each subsystem's readiness.

The checked-in model tree contains Phonon 2 and Silero VAD. TEN VAD, OCRia-
nano-1, and Libra-TTS artifacts/runtime are not present on this machine, so
VAD uses the local Silero CPU model and `/ocr` and `/tts` return explicit 503
responses until their requested local assets are installed. The service still
starts, and `/stt` plus `/ws/audio` use local Phonon 2 after first use.

Audio uploads to `/stt` may be a WAV file, signed 16-bit little-endian PCM
(`X-Sample-Rate`, default 16 kHz), multipart `file`, or JSON with
`audioBase64` and optional `sampleRate`. `/ws/audio` accepts binary 16 kHz
mono signed 16-bit PCM and emits JSON events (`speech_start`, `speech_end`,
`transcript`).
