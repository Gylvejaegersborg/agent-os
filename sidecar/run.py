"""Run the local CPU sidecar on its fixed loopback address."""

import uvicorn


if __name__ == "__main__":
    uvicorn.run("sidecar.app.main:app", host="127.0.0.1", port=8095, workers=1, log_level="info")
