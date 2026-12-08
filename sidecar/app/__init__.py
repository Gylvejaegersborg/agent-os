"""CPU-only sidecar. Set thread limits before importing NumPy or ONNX Runtime."""

import os

for _name in ("OMP_NUM_THREADS", "MKL_NUM_THREADS", "ORT_NUM_THREADS"):
    os.environ[_name] = "2"
os.environ["OPENBLAS_NUM_THREADS"] = "2"
os.environ["CUDA_VISIBLE_DEVICES"] = "-1"
