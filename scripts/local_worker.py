#!/usr/bin/env python3
"""
OMega Zero-Port Local Inference Worker (stdio JSON-lines)
---------------------------------------------------------
Runs local Hugging Face (.safetensors) and GGUF (.gguf) models directly over
stdin/stdout pipes with ZERO HTTP ports and automatic hardware acceleration
across every platform:
  - NVIDIA/AMD CUDA/ROCm GPU -> FlashAttention-2 / SDPA, TF32 Tensor Cores,
    native bf16 (Ampere+) / fp16, 4-bit NF4 (bitsandbytes), optional CUDA
    Graphs (OM_LOCAL_COMPILE=1), persistent KV-cache with OOM auto-recovery
  - Apple Silicon (M1-M4) -> native mlx-lm Metal fast-path (when installed),
    llama.cpp Metal GGUF, or PyTorch MPS (bf16/fp16 + SDPA + KV-cache)
  - CPU-only PC -> llama.cpp AVX2 GGUF fast-path (when installed), or PyTorch
    dynamic INT8 linear quantization (oneDNN/FBGEMM/QNNPACK), physical-core
    threading, SDPA, greedy fast-decode, and persistent prefix KV-cache
"""

import datetime
import gc
import json
import os
import sys
import threading
import time
from collections import OrderedDict
from typing import Any, Dict, List, Optional, Tuple

STATE: Dict[str, Any] = {
    "model": None,
    "draft_model": None,
    "draft_model_dir": "",
    "tokenizer": None,
    "processor": None,
    "gguf_llm": None,
    "mlx_model": None,
    "mlx_tokenizer": None,
    "model_dir": "",
    "model_id": "",
    "device_desc": "cpu",
    "kv_pool": OrderedDict(),
    "kv_quant_backend": "",
}
CANCEL_LOCK = threading.Lock()
CANCEL_EVENTS: Dict[str, threading.Event] = {}
EMIT_LOCK = threading.Lock()
BATCH_QUEUE_LOCK = threading.Lock()
BATCH_QUEUE: List[Tuple[Dict[str, Any], str, threading.Event]] = []


_DLL_DIR_HANDLES: List[Any] = []


def _register_windows_cuda_dll_dirs() -> None:
    """Register pip-installed nvidia/*/bin DLL directories on Windows so ggml-cuda.dll finds cudart/cublas."""
    if os.name != "nt" or _DLL_DIR_HANDLES:
        return
    try:
        import site
        roots = []
        try:
            roots.extend(site.getsitepackages())
        except Exception:
            pass
        venv_sp = os.path.join(sys.prefix, "Lib", "site-packages")
        if venv_sp not in roots:
            roots.append(venv_sp)
        for sp in roots:
            nv_root = os.path.join(sp, "nvidia")
            if not os.path.isdir(nv_root):
                continue
            for sub in os.listdir(nv_root):
                bin_dir = os.path.join(nv_root, sub, "bin")
                if os.path.isdir(bin_dir):
                    try:
                        _DLL_DIR_HANDLES.append(os.add_dll_directory(bin_dir))
                    except Exception:
                        pass
                    if bin_dir not in os.environ.get("PATH", ""):
                        os.environ["PATH"] = bin_dir + os.pathsep + os.environ.get("PATH", "")
    except Exception:
        pass


def emit(payload: Dict[str, Any]) -> None:
    with EMIT_LOCK:
        sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
        sys.stdout.flush()


def get_weight_size_gb(model_dir: str) -> float:
    total = 0
    try:
        for name in os.listdir(model_dir):
            if name.endswith(".safetensors") or name.endswith(".bin"):
                total += os.path.getsize(os.path.join(model_dir, name))
    except OSError:
        pass
    return round(total / (1024 ** 3), 2)


def detect_runtime_hardware() -> Dict[str, Any]:
    import torch

    logical_cores = os.cpu_count() or 4
    physical_cores = logical_cores
    ram_avail_gb = 0.0
    try:
        import psutil

        physical_cores = psutil.cpu_count(logical=False) or max(1, logical_cores // 2)
        ram_avail_gb = round(psutil.virtual_memory().available / (1024 ** 3), 2)
    except Exception:
        physical_cores = max(1, logical_cores // 2)
        if os.name == "nt":
            try:
                import ctypes

                class _MEMSTAT(ctypes.Structure):
                    _fields_ = [
                        ("dwLength", ctypes.c_ulong),
                        ("dwMemoryLoad", ctypes.c_ulong),
                        ("ullTotalPhys", ctypes.c_ulonglong),
                        ("ullAvailPhys", ctypes.c_ulonglong),
                        ("ullTotalPageFile", ctypes.c_ulonglong),
                        ("ullAvailPageFile", ctypes.c_ulonglong),
                        ("ullTotalVirtual", ctypes.c_ulonglong),
                        ("ullAvailVirtual", ctypes.c_ulonglong),
                        ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
                    ]

                ms = _MEMSTAT()
                ms.dwLength = ctypes.sizeof(_MEMSTAT)
                if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(ms)):
                    ram_avail_gb = round(ms.ullAvailPhys / (1024 ** 3), 2)
            except Exception:
                pass

    info: Dict[str, Any] = {
        "backend": "cpu",
        "cuda": False,
        "mps": False,
        "vram_gb": 0.0,
        "ram_available_gb": ram_avail_gb,
        "gpu_count": 0,
        "gpu_name": "",
        "compute_capability": "",
        "bf16_supported": False,
        "flash_attn": False,
        "mlx_available": False,
        "llama_cpp_available": False,
        "kv_quant_backend": "",
        "cpu_threads": physical_cores,
        "logical_cores": logical_cores,
    }
    _register_windows_cuda_dll_dirs()
    try:
        import llama_cpp  # noqa: F401
        info["llama_cpp_available"] = True
        try:
            info["llama_cpp_gpu_offload"] = bool(llama_cpp.llama_supports_gpu_offload())
        except Exception:
            info["llama_cpp_gpu_offload"] = False
    except Exception:
        pass
    for mod_name, backend_name in (("optimum.quanto", "quanto"), ("hqq", "HQQ")):
        try:
            __import__(mod_name)
            info["kv_quant_backend"] = backend_name
            break
        except Exception:
            pass

    if torch.cuda.is_available():
        gpu_count = torch.cuda.device_count()
        props0 = torch.cuda.get_device_properties(0)
        total_vram = sum(
            torch.cuda.get_device_properties(i).total_memory for i in range(gpu_count)
        )
        cc_major, cc_minor = getattr(props0, "major", 0), getattr(props0, "minor", 0)
        bf16_ok = False
        if cc_major >= 8:
            try:
                bf16_ok = bool(torch.cuda.is_bf16_supported())
            except Exception:
                bf16_ok = True
        fa2_ok = False
        if cc_major >= 8:
            try:
                import flash_attn  # noqa: F401
                fa2_ok = True
            except Exception:
                fa2_ok = False

        info["backend"] = "cuda"
        info["cuda"] = True
        info["gpu_count"] = gpu_count
        info["gpu_name"] = str(getattr(props0, "name", "CUDA GPU"))
        info["compute_capability"] = f"{cc_major}.{cc_minor}"
        info["vram_gb"] = round(total_vram / (1024 ** 3), 2)
        info["bf16_supported"] = bf16_ok
        info["flash_attn"] = fa2_ok
    elif getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
        info["backend"] = "mps"
        info["mps"] = True
        info["gpu_name"] = "Apple Silicon MPS"
        try:
            import mlx_lm  # noqa: F401
            info["mlx_available"] = True
        except Exception:
            pass
        try:
            # Verify MPS bfloat16 support cleanly (macOS 14+ / M2+)
            torch.zeros(1, dtype=torch.bfloat16, device="mps")
            info["bf16_supported"] = True
        except Exception:
            info["bf16_supported"] = False
    elif info.get("llama_cpp_gpu_offload"):
        # Populate NVIDIA GPU name/VRAM via nvidia-smi even when PyTorch is CPU-only
        try:
            import subprocess
            out = subprocess.check_output(
                ["nvidia-smi", "--query-gpu=name,memory.total,compute_cap", "--format=csv,noheader,nounits"],
                text=True,
                timeout=3,
                stderr=subprocess.DEVNULL,
            ).strip()
            if out:
                parts = [p.strip() for p in out.splitlines()[0].split(",")]
                if parts:
                    info["gpu_name"] = parts[0]
                    info["gpu_count"] = len(out.splitlines())
                if len(parts) >= 2 and parts[1].replace(".", "", 1).isdigit():
                    info["vram_gb"] = round(float(parts[1]) / 1024.0, 2)
                if len(parts) >= 3:
                    info["compute_capability"] = parts[2]
                    try:
                        info["bf16_supported"] = int(parts[2].split(".")[0]) >= 8
                    except Exception:
                        pass
        except Exception:
            pass
    return info


def find_gguf_file(model_dir: str, hw: Optional[Dict[str, Any]] = None) -> Optional[str]:
    """Return the hardware-optimal .gguf file for model_dir (or direct .gguf file path), skipping mmproj."""
    if os.path.isfile(model_dir):
        low = os.path.basename(model_dir).lower()
        return model_dir if (low.endswith(".gguf") and "mmproj" not in low) else None
    try:
        candidates = [
            f for f in sorted(os.listdir(model_dir))
            if f.lower().endswith(".gguf") and "mmproj" not in f.lower()
        ]
        if not candidates:
            return None
        if len(candidates) == 1:
            return os.path.join(model_dir, candidates[0])

        hw = hw or {}
        vram_gb = float(hw.get("vram_gb") or 0.0)
        ram_gb = float(hw.get("ram_available_gb") or 0.0)
        has_gpu = bool(hw.get("cuda") or hw.get("mps") or hw.get("llama_cpp_gpu_offload"))
        bf16_ok = bool(hw.get("bf16_supported", False))
        # High-VRAM GPU (>=8 GB) can prefer higher-precision quants (Q8_0 / BF16) that fit in ~72% VRAM;
        # Entry/mid GPUs (<8 GB, e.g. 4 GB GTX 1050 Ti) and CPU-only machines prefer Q4_K_M for speed + fit.
        high_vram_gpu = has_gpu and vram_gb >= 8.0
        mem_budget_gb = (vram_gb * 0.72) if (has_gpu and vram_gb > 0) else (ram_gb * 0.65 if ram_gb > 0 else 6.0)

        def _quant_rank(name: str, high_vram: bool) -> int:
            up = name.upper()
            if high_vram:
                if ("BF16" in up or "F16" in up) and bf16_ok:
                    return 0
                if "Q8_0" in up:
                    return 1
                if "Q6_K" in up:
                    return 2
                if "Q5_K_M" in up:
                    return 3
                if "Q4_K_M" in up:
                    return 4
                if "Q4_K_S" in up:
                    return 5
                return 6
            # Entry/mid GPU or CPU-only: Q4_K_M is the best speed/quality/VRAM sweet spot
            if "Q4_K_M" in up:
                return 0
            if "Q4_K_S" in up or "IQ4_" in up:
                return 1
            if "Q5_K_M" in up or "Q5_K_S" in up:
                return 2
            if "Q6_K" in up:
                return 3
            if "Q8_0" in up:
                return 4
            if "Q3_K" in up or "IQ3_" in up:
                return 5
            if "Q2_K" in up or "IQ2_" in up:
                return 6
            if "BF16" in up or "F16" in up:
                return 8
            return 7

        scored = []
        for fname in candidates:
            full = os.path.join(model_dir, fname)
            size_gb = os.path.getsize(full) / (1024 ** 3)
            fits = size_gb <= mem_budget_gb
            scored.append((0 if fits else 1, _quant_rank(fname, high_vram_gpu), size_gb, full))
        scored.sort(key=lambda item: (item[0], item[1], item[2]))
        return scored[0][3]
    except OSError:
        pass
    return None


def _max_kv_slots() -> int:
    try:
        return max(1, int(os.environ.get("OM_LOCAL_KV_SLOTS", "4")))
    except ValueError:
        return 4


def _clear_kv_cache(session_id: Optional[str] = None) -> None:
    pool: OrderedDict = STATE["kv_pool"]
    if session_id is None:
        pool.clear()
    else:
        pool.pop(session_id, None)


def _get_kv_slot(session_id: str) -> Optional[Dict[str, Any]]:
    pool: OrderedDict = STATE["kv_pool"]
    slot = pool.get(session_id)
    if slot is not None:
        pool.move_to_end(session_id)
    return slot


def _put_kv_slot(session_id: str, prefix_ids: List[int], kv_cache: Any) -> None:
    pool: OrderedDict = STATE["kv_pool"]
    pool[session_id] = {"prefix_ids": prefix_ids, "kv_cache": kv_cache}
    pool.move_to_end(session_id)
    max_slots = _max_kv_slots()
    while len(pool) > max_slots:
        pool.popitem(last=False)


def _resolve_kv_quant_config(prompt_tokens: int, target_device: Any) -> Optional[Dict[str, Any]]:
    """Return Hugging Face quantized KV-cache config (INT8/4-bit) when enabled and backend is installed."""
    mode = os.environ.get("OM_LOCAL_KV_QUANT", "auto").strip().lower()
    if mode in ("0", "false", "off", "none"):
        return None
    backend = STATE.get("kv_quant_backend") or ""
    if not backend:
        return None
    if mode == "auto" and prompt_tokens < 4096:
        return None
    nbits = 4 if mode in ("4", "4bit", "int4", "nf4") else 8
    return {"backend": backend, "nbits": nbits, "device": str(target_device)}


def _load_draft_model_if_configured(draft_dir: str, hw: Dict[str, Any]) -> Optional[Any]:
    """Lazily load a smaller same-family draft model for speculative decoding (assisted generation)."""
    if not draft_dir or not os.path.isdir(draft_dir):
        return None
    abs_draft = os.path.abspath(draft_dir)
    if STATE.get("draft_model") is not None and STATE.get("draft_model_dir") == abs_draft:
        return STATE["draft_model"]
    try:
        import torch
        from transformers import AutoModelForCausalLM

        draft_kwargs: Dict[str, Any] = {
            "low_cpu_mem_usage": True,
            "trust_remote_code": True,
            "attn_implementation": "sdpa",
        }
        if hw["cuda"]:
            draft_kwargs["dtype"] = torch.bfloat16 if hw.get("bf16_supported") else torch.float16
            draft_kwargs["device_map"] = "auto"
        elif hw["mps"]:
            draft_kwargs["dtype"] = torch.bfloat16 if hw.get("bf16_supported") else torch.float16
        else:
            draft_kwargs["dtype"] = torch.float32
        try:
            draft = AutoModelForCausalLM.from_pretrained(abs_draft, **draft_kwargs)
        except Exception as exc:
            if "scaled_dot_product_attention" in str(exc).lower() or "attn_implementation" in str(exc).lower():
                draft_kwargs["attn_implementation"] = "eager"
                draft = AutoModelForCausalLM.from_pretrained(abs_draft, **draft_kwargs)
            else:
                raise
        if hw["mps"]:
            draft = draft.to("mps")
        draft.eval()
        if not (hw["cuda"] or hw["mps"]) and os.environ.get("OM_LOCAL_CPU_QUANT", "1") != "0":
            try:
                quant_mod = getattr(getattr(torch, "ao", None), "quantization", None) or getattr(torch, "quantization", None)
                if quant_mod is not None and hasattr(quant_mod, "quantize_dynamic"):
                    draft = quant_mod.quantize_dynamic(draft, {torch.nn.Linear}, dtype=torch.qint8)
            except Exception:
                pass
        STATE["draft_model"] = draft
        STATE["draft_model_dir"] = abs_draft
        return draft
    except Exception:
        STATE["draft_model"] = None
        STATE["draft_model_dir"] = ""
        return None


def _find_common_prefix_len(a: List[int], b: List[int]) -> int:
    limit = min(len(a), len(b))
    i = 0
    while i < limit and a[i] == b[i]:
        i += 1
    return i


def _get_kv_seq_len(kv_cache: Any) -> int:
    if kv_cache is None or not hasattr(kv_cache, "get_seq_length"):
        return 0
    try:
        return int(kv_cache.get_seq_length())
    except Exception:
        return 0


def _crop_kv_cache_to_length(kv_cache: Any, target_len: int) -> bool:
    """Crop a Hugging Face Cache to `target_len` tokens across both transformers 4.x (`max_length`)
    and transformers 5.x (`tokens_to_remove`) APIs. Returns True iff the cache ends at `target_len`."""
    if kv_cache is None or target_len < 1:
        return False
    cur_len = _get_kv_seq_len(kv_cache)
    if cur_len < target_len:
        return False
    if cur_len == target_len:
        return True
    if not hasattr(kv_cache, "crop"):
        return False
    if getattr(kv_cache, "is_croppable", True) is False:
        return False
    try:
        import inspect

        params = list(inspect.signature(kv_cache.crop).parameters.keys())
        first_param = params[0] if params else ""
        if first_param == "tokens_to_remove":
            # transformers 5.x expects a negative integer to remove tokens from the tail
            kv_cache.crop(-(cur_len - target_len))
        else:
            kv_cache.crop(target_len)
        return _get_kv_seq_len(kv_cache) == target_len
    except Exception:
        return False


def load_model(model_dir: str, model_id: str, req_id: str) -> None:
    import torch
    from transformers import AutoModelForCausalLM, AutoTokenizer

    abs_dir = os.path.abspath(model_dir)
    if (
        STATE["model"] is not None
        or STATE.get("gguf_llm") is not None
        or STATE.get("mlx_model") is not None
    ) and STATE["model_dir"] == abs_dir:
        return

    if (
        STATE["model"] is not None
        or STATE.get("gguf_llm") is not None
        or STATE.get("mlx_model") is not None
    ):
        STATE["model"] = None
        STATE["tokenizer"] = None
        STATE["processor"] = None
        STATE["gguf_llm"] = None
        STATE["mlx_model"] = None
        STATE["mlx_tokenizer"] = None
        _clear_kv_cache()
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
        elif getattr(torch, "mps", None) and hasattr(torch.mps, "empty_cache"):
            try:
                torch.mps.empty_cache()
            except Exception:
                pass

    hw = detect_runtime_hardware()

    # Fast-path 1: native C++ CUDA/Metal/AVX2 GGUF via llama-cpp-python when a .gguf file is present
    gguf_path = find_gguf_file(abs_dir, hw)
    if gguf_path is not None:
        try:
            _register_windows_cuda_dll_dirs()
            from llama_cpp import Llama  # type: ignore

            gguf_has_gpu = bool(hw["cuda"] or hw["mps"] or hw.get("llama_cpp_gpu_offload"))
            n_gpu_layers = -1 if gguf_has_gpu else 0
            n_threads = max(1, hw["cpu_threads"])
            accel_label = (
                f"CUDA {hw['gpu_name'] or 'GPU'}" if (hw["cuda"] or hw.get("llama_cpp_gpu_offload"))
                else ("Apple Metal" if hw["mps"] else f"CPU {n_threads} threads")
            )
            device_desc = f"llama.cpp GGUF ({os.path.basename(gguf_path)}, {accel_label})"
            emit({"id": req_id, "type": "status", "message": f"Loading '{model_id}' on {device_desc}..."})
            n_ctx = int(os.environ.get("OM_LOCAL_CTX", "4096"))
            kv_q_mode = os.environ.get("OM_LOCAL_KV_QUANT", "auto").strip().lower()
            use_q8_kv = kv_q_mode in ("8bit", "4bit", "8", "4", "q8_0") or (kv_q_mode == "auto" and n_ctx >= 8192)
            llama_kwargs: Dict[str, Any] = {
                "model_path": gguf_path,
                "n_ctx": n_ctx,
                "n_threads": n_threads,
                "n_batch": 512,
                "n_gpu_layers": n_gpu_layers,
                "flash_attn": True,
                "verbose": False,
            }
            if use_q8_kv:
                # GGML_TYPE_Q8_0 = 8 (~50% lower KV-cache RAM/VRAM for 8K-32K+ context)
                llama_kwargs["type_k"] = 8
                llama_kwargs["type_v"] = 8
            try:
                llm = Llama(**llama_kwargs)
            except TypeError:
                llama_kwargs.pop("flash_attn", None)
                llama_kwargs.pop("type_k", None)
                llama_kwargs.pop("type_v", None)
                llm = Llama(**llama_kwargs)
            STATE["gguf_llm"] = llm
            STATE["model_dir"] = abs_dir
            STATE["model_id"] = model_id
            STATE["device_desc"] = device_desc
            STATE["is_cpu"] = not (hw["cuda"] or hw["mps"])
            return
        except Exception as gguf_exc:
            # If the folder only contains .gguf weights (no .safetensors/.bin), surface the real llama.cpp error
            has_hf_weights = os.path.isdir(abs_dir) and any(
                f.endswith(".safetensors") or f.endswith(".bin")
                for f in os.listdir(abs_dir)
            )
            if not has_hf_weights:
                raise RuntimeError(
                    f"Failed to load GGUF model '{os.path.basename(gguf_path)}' via llama-cpp-python: {gguf_exc}"
                ) from gguf_exc
            # Otherwise fall through to MLX / PyTorch safetensors
            pass

    # Fast-path 2: native Apple Silicon Metal acceleration via mlx-lm (3-8x faster than PyTorch MPS)
    if hw["mps"] and hw.get("mlx_available") and os.environ.get("OM_LOCAL_MLX", "1") != "0":
        try:
            import mlx_lm  # type: ignore

            device_desc = "Apple Silicon MLX (Metal)"
            emit({"id": req_id, "type": "status", "message": f"Loading '{model_id}' on {device_desc}..."})
            mlx_model, mlx_tokenizer = mlx_lm.load(abs_dir)
            STATE["mlx_model"] = mlx_model
            STATE["mlx_tokenizer"] = mlx_tokenizer
            STATE["model_dir"] = abs_dir
            STATE["model_id"] = model_id
            STATE["device_desc"] = device_desc
            STATE["is_cpu"] = False
            return
        except Exception:
            # Fall back to PyTorch MPS if model architecture is unsupported by mlx-lm
            pass

    weight_gb = get_weight_size_gb(abs_dir)
    offload_dir = os.path.join(os.getcwd(), "offload_cache")
    os.makedirs(offload_dir, exist_ok=True)

    # Detect pre-quantized safetensors checkpoints (NVFP4, MXFP4, FP8, AWQ, GPTQ, compressed-tensors, modelopt)
    prequant_tag: Optional[str] = None
    cfg_json_path = os.path.join(abs_dir, "config.json")
    if os.path.isfile(cfg_json_path):
        try:
            with open(cfg_json_path, "r", encoding="utf-8") as cf:
                raw_cfg = json.load(cf)
            qcfg = raw_cfg.get("quantization_config")
            qstr = json.dumps(qcfg).lower() if isinstance(qcfg, dict) else ""
            folder_low = os.path.basename(abs_dir).lower()
            if "nvfp4" in qstr or ("modelopt" in qstr and "fp4" in qstr) or "nvfp4" in folder_low:
                prequant_tag = "NVFP4"
            elif "mxfp4" in qstr or "mxfp4" in folder_low:
                prequant_tag = "MXFP4"
            elif "fp8" in qstr or "float8" in qstr:
                prequant_tag = "FP8"
            elif '"awq"' in qstr:
                prequant_tag = "AWQ"
            elif '"gptq"' in qstr:
                prequant_tag = "GPTQ"
            elif isinstance(qcfg, dict) and qcfg:
                prequant_tag = str(qcfg.get("quant_method") or "prequant").upper()
        except Exception:
            prequant_tag = None

    attn_impl = "flash_attention_2" if (hw["cuda"] and hw.get("flash_attn")) else "sdpa"
    load_kwargs: Dict[str, Any] = {
        "low_cpu_mem_usage": True,
        "trust_remote_code": True,
        "attn_implementation": attn_impl,
    }

    device_desc = f"CPU ({hw['cpu_threads']} physical cores)"
    use_mps = False

    if hw["cuda"]:
        # Enable Tensor Core TF32 + reduced VRAM fragmentation on all CUDA GPUs
        if os.name != "nt":
            os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")
        try:
            torch.backends.cuda.matmul.allow_tf32 = True
            torch.backends.cudnn.allow_tf32 = True
            torch.set_float32_matmul_precision("high")
        except Exception:
            pass

        vram_gb = hw["vram_gb"]
        gpu_dtype = torch.bfloat16 if hw.get("bf16_supported") else torch.float16
        dtype_name = "bf16" if gpu_dtype == torch.bfloat16 else "fp16"
        attn_tag = "FA2" if attn_impl == "flash_attention_2" else "SDPA"

        if prequant_tag:
            # Never double-quantize pre-quantized safetensors (NVFP4/MXFP4/FP8/AWQ/GPTQ) with BitsAndBytes
            load_kwargs["dtype"] = "auto"
            load_kwargs["device_map"] = "auto"
            device_desc = f"CUDA {hw['gpu_name']} ({vram_gb} GB VRAM, {prequant_tag}, {attn_tag})"
        elif weight_gb > 0 and vram_gb >= weight_gb * 1.25:
            load_kwargs["dtype"] = gpu_dtype
            load_kwargs["device_map"] = "auto"
            device_desc = f"CUDA {hw['gpu_name']} ({vram_gb} GB VRAM, {dtype_name}, {attn_tag})"
        else:
            bnb_available = False
            try:
                import bitsandbytes  # noqa: F401
                bnb_available = True
            except Exception:
                bnb_available = False

            if bnb_available and vram_gb >= 3.5:
                from transformers import BitsAndBytesConfig

                # Reserve VRAM headroom for display/CUDA context/KV-cache; keep CPU budget high enough to avoid disk/meta offload
                gpu_budget_mib = max(1024, int((vram_gb - max(0.75, vram_gb * 0.15)) * 1024))
                ram_budget_gib = max(12, int(max(hw.get("ram_available_gb") or 8.0, weight_gb * 1.35) + 1))
                max_mem = {i: f"{gpu_budget_mib}MiB" for i in range(max(1, int(hw.get("gpu_count") or 1)))}
                max_mem["cpu"] = f"{ram_budget_gib}GiB"

                load_kwargs["quantization_config"] = BitsAndBytesConfig(
                    load_in_4bit=True,
                    bnb_4bit_quant_type="nf4",
                    bnb_4bit_compute_dtype=gpu_dtype,
                    bnb_4bit_use_double_quant=True,
                    llm_int8_enable_fp32_cpu_offload=True,
                )
                load_kwargs["device_map"] = "auto"
                load_kwargs["max_memory"] = max_mem
                load_kwargs["offload_folder"] = offload_dir
                device_desc = f"CUDA {hw['gpu_name']} ({vram_gb} GB VRAM, 4-bit NF4/{dtype_name}, {attn_tag})"
            elif vram_gb >= 3.5:
                gpu_budget_mib = max(1024, int((vram_gb - max(0.75, vram_gb * 0.15)) * 1024))
                ram_budget_gib = max(12, int(max(hw.get("ram_available_gb") or 8.0, weight_gb * 1.35) + 1))
                max_mem = {i: f"{gpu_budget_mib}MiB" for i in range(max(1, int(hw.get("gpu_count") or 1)))}
                max_mem["cpu"] = f"{ram_budget_gib}GiB"
                load_kwargs["dtype"] = gpu_dtype
                load_kwargs["device_map"] = "auto"
                load_kwargs["max_memory"] = max_mem
                load_kwargs["offload_folder"] = offload_dir
                device_desc = f"CUDA {hw['gpu_name']} + RAM offload ({vram_gb} GB VRAM, {dtype_name}, {attn_tag})"
            else:
                load_kwargs["dtype"] = torch.float32
                device_desc = f"CPU ({hw['cpu_threads']} physical cores; GPU VRAM {vram_gb} GB too small)"
    elif hw["mps"]:
        mps_dtype = torch.bfloat16 if hw.get("bf16_supported") else torch.float16
        load_kwargs["dtype"] = mps_dtype
        use_mps = True
        device_desc = f"Apple Silicon MPS ({'bf16' if mps_dtype == torch.bfloat16 else 'fp16'}, SDPA)"
    else:
        cpu_threads = max(1, hw["cpu_threads"])
        os.environ.setdefault("OMP_NUM_THREADS", str(cpu_threads))
        os.environ.setdefault("MKL_NUM_THREADS", str(cpu_threads))
        torch.set_num_threads(cpu_threads)
        try:
            torch.set_num_interop_threads(1)
        except RuntimeError:
            pass
        try:
            torch.set_flush_denormal(True)
        except Exception:
            pass
        if getattr(torch.backends, "mkldnn", None) and torch.backends.mkldnn.is_available():
            torch.backends.mkldnn.enabled = True
        quant_env = os.environ.get("OM_LOCAL_CPU_QUANT", "auto").strip().lower()
        ram_avail = float(hw.get("ram_available_gb") or 0.0)
        # Dynamic INT8 needs float32 weights in RAM (~2.4x bf16 disk size); only enable when RAM fits without swapping
        can_cpu_quant = (
            quant_env == "force"
            or (
                quant_env not in ("0", "false", "off", "none")
                and (ram_avail <= 0.0 or weight_gb <= 0.0 or ram_avail >= max(4.0, weight_gb * 2.4))
            )
        )
        load_kwargs["dtype"] = torch.float32 if can_cpu_quant else "auto"
        device_desc = f"CPU ({cpu_threads} physical cores, SDPA)"

    emit({"id": req_id, "type": "status", "message": f"Loading '{model_id}' on {device_desc}..."})

    is_multimodal = os.path.isfile(os.path.join(abs_dir, "processor_config.json"))
    processor = None
    tokenizer = None
    if is_multimodal:
        try:
            from transformers import AutoProcessor

            processor = AutoProcessor.from_pretrained(abs_dir, trust_remote_code=True)
            tokenizer = getattr(processor, "tokenizer", None)
        except Exception:
            processor = None

    if tokenizer is None:
        tokenizer = AutoTokenizer.from_pretrained(abs_dir, trust_remote_code=True)

    if not getattr(tokenizer, "chat_template", None):
        jinja_path = os.path.join(abs_dir, "chat_template.jinja")
        if os.path.isfile(jinja_path):
            try:
                with open(jinja_path, "r", encoding="utf-8") as jf:
                    tpl = jf.read()
                tokenizer.chat_template = tpl
                if processor is not None and not getattr(processor, "chat_template", None):
                    processor.chat_template = tpl
            except OSError:
                pass

    model_type = ""
    cfg_path = os.path.join(abs_dir, "config.json")
    if os.path.isfile(cfg_path):
        try:
            with open(cfg_path, "r", encoding="utf-8") as cf:
                model_type = str(json.load(cf).get("model_type", "")).lower()
        except Exception:
            pass

    gen_defaults: Dict[str, Any] = {}
    gen_cfg_path = os.path.join(abs_dir, "generation_config.json")
    if os.path.isfile(gen_cfg_path):
        try:
            with open(gen_cfg_path, "r", encoding="utf-8") as gf:
                gcfg = json.load(gf)
            for k in ("eos_token_id", "top_k", "top_p", "temperature"):
                if k in gcfg and gcfg[k] is not None:
                    gen_defaults[k] = gcfg[k]
        except Exception:
            pass

    def _from_pretrained_safe(cls: Any, path: str, kwargs: Dict[str, Any]) -> Any:
        nonlocal device_desc
        try:
            return cls.from_pretrained(path, **kwargs)
        except Exception as exc:
            msg = str(exc).lower()
            if kwargs.get("attn_implementation") and (
                "attn_implementation" in msg
                or "scaled_dot_product_attention" in msg
                or "flash_attention" in msg
                or "does not support an attention implementation" in msg
            ):
                fallback_kwargs = dict(kwargs)
                fallback_kwargs["attn_implementation"] = "eager"
                loaded = cls.from_pretrained(path, **fallback_kwargs)
                # Re-enable fused SDPA on the text decoder even when vision/audio submodules require eager
                text_sub = getattr(loaded, "language_model", None) or getattr(getattr(loaded, "model", None), "language_model", None)
                if text_sub is not None and hasattr(text_sub, "set_attn_implementation"):
                    try:
                        text_sub.set_attn_implementation("sdpa")
                        device_desc = device_desc.replace(", FA2", ", SDPA")
                        return loaded
                    except Exception:
                        pass
                device_desc = device_desc.replace(", SDPA", ", eager").replace(", FA2", ", eager")
                return loaded
            if prequant_tag == "NVFP4":
                raise RuntimeError(
                    f"Failed to load NVFP4 checkpoint '{model_id}': {exc}. "
                    "Native NVFP4 execution requires an NVIDIA Blackwell (SM100+) GPU with "
                    "`compressed-tensors` / `nvidia-modelopt` installed, or serve it via vLLM (`--provider vllm`)."
                ) from exc
            raise

    model = None
    if is_multimodal:
        for cls_name in ("AutoModelForMultimodalLM", "AutoModelForImageTextToText"):
            try:
                import transformers

                cls = getattr(transformers, cls_name, None)
                if cls is not None:
                    model = _from_pretrained_safe(cls, abs_dir, load_kwargs)
                    break
            except Exception:
                model = None

    if model is None:
        try:
            model = _from_pretrained_safe(AutoModelForCausalLM, abs_dir, load_kwargs)
        except ValueError:
            from transformers import AutoModelForImageTextToText

            model = _from_pretrained_safe(AutoModelForImageTextToText, abs_dir, load_kwargs)

    if use_mps:
        model = model.to("mps")

    model.eval()
    is_cpu = not (hw["cuda"] or hw["mps"])

    # GPU/CPU optional torch.compile (CUDA Graphs / Inductor fusion when explicitly opted in via OM_LOCAL_COMPILE=1)
    if os.environ.get("OM_LOCAL_COMPILE", "0") == "1" and hasattr(torch, "compile"):
        try:
            compile_mode = "reduce-overhead" if hw["cuda"] else "default"
            model = torch.compile(model, mode=compile_mode)
            device_desc = f"{device_desc} + torch.compile"
        except Exception:
            pass

    # CPU-only acceleration: dynamic INT8 linear quantization via oneDNN/FBGEMM (only when RAM fits without swap)
    if is_cpu and load_kwargs.get("dtype") == torch.float32 and os.environ.get("OM_LOCAL_CPU_QUANT", "auto").strip().lower() not in ("0", "false", "off", "none"):
        try:
            engines = getattr(torch.backends.quantized, "supported_engines", []) or []
            for eng in ("onednn", "fbgemm", "qnnpack"):
                if eng in engines:
                    torch.backends.quantized.engine = eng
                    break
            quant_mod = getattr(getattr(torch, "ao", None), "quantization", None) or getattr(torch, "quantization", None)
            if quant_mod is not None and hasattr(quant_mod, "quantize_dynamic"):
                model = quant_mod.quantize_dynamic(model, {torch.nn.Linear}, dtype=torch.qint8)
                device_desc = f"{device_desc} + INT8 ({torch.backends.quantized.engine})"
                gc.collect()
        except Exception:
            # Keep unquantized model if architecture has unsupported linear subclasses
            pass

    STATE["model"] = model
    STATE["tokenizer"] = tokenizer
    STATE["processor"] = processor
    STATE["model_dir"] = abs_dir
    STATE["model_id"] = model_id
    STATE["device_desc"] = device_desc
    STATE["is_cpu"] = is_cpu
    STATE["model_type"] = model_type
    STATE["gen_defaults"] = gen_defaults
    STATE["hw"] = hw
    STATE["kv_quant_backend"] = hw.get("kv_quant_backend", "")
    _clear_kv_cache()


def extract_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, dict) and item.get("type") == "text":
                parts.append(str(item.get("text", "")))
            elif isinstance(item, str):
                parts.append(item)
        return "\n".join(p for p in parts if p)
    return str(content or "")


def _compact_dynamic_context(text: str, max_ctx_chars: int = 500) -> str:
    """On CPU-only machines, cap the [Dynamic Context] block so prefill stays fast while keeping key context."""
    if not text.startswith("[Dynamic Context]\n"):
        return text
    idx = text.rfind("\n\n")
    if idx == -1 or idx + 2 >= len(text):
        return text
    ctx_block = text[:idx]
    user_part = text[idx + 2 :].strip()
    if len(ctx_block) <= max_ctx_chars:
        return text
    return f"{ctx_block[:max_ctx_chars].rstrip()}...\n\n{user_part}"


def normalize_messages(
    raw_messages: List[Dict[str, Any]],
    compact_for_cpu: bool = False,
    model_id: str = "",
) -> List[Dict[str, str]]:
    sys_msg = None
    turns: List[Dict[str, str]] = []
    for m in raw_messages:
        role = str(m.get("role", "user"))
        text = extract_text(m.get("content", "")).strip()
        if not text:
            continue
        if role == "system":
            if sys_msg is None:
                if compact_for_cpu and len(text) > 480:
                    text = text[:480].rstrip() + "..."
                sys_msg = {"role": "system", "content": text}
            continue
        if role not in ("user", "assistant"):
            role = "user"
        if compact_for_cpu and role == "user":
            text = _compact_dynamic_context(text, max_ctx_chars=500)
        if not turns:
            if role != "user":
                continue
            turns.append({"role": "user", "content": text})
        elif turns[-1]["role"] == role:
            turns[-1]["content"] += "\n\n" + text
        else:
            turns.append({"role": role, "content": text})

    if not turns:
        turns = [{"role": "user", "content": "Hello"}]
    # Use date-only (stable across turns) so the prefix KV-cache hits on turn 2+
    now_str = datetime.datetime.now().strftime("%A, %B %d, %Y")
    model_prefix = f"Active model: {model_id}. " if model_id else ""
    runtime_prefix = (
        f"{model_prefix}Current local date: {now_str}. "
        "Answer directly and concisely, then stop."
    )
    if not sys_msg:
        sys_msg = {"role": "system", "content": f"You are OMega, a helpful local AI assistant. {runtime_prefix}"}
    else:
        sys_msg = {"role": "system", "content": f"{runtime_prefix}\n{sys_msg['content']}"}
    max_turns = 6 if compact_for_cpu else 10
    recent = turns[-max_turns:]
    while recent and recent[0]["role"] != "user":
        recent.pop(0)
    if not recent:
        recent = [{"role": "user", "content": "Hello"}]
    return [sys_msg] + recent


def handle_chat(req: Dict[str, Any], cancel_event: Optional[threading.Event] = None) -> None:
    import torch
    from transformers import StoppingCriteria, StoppingCriteriaList, TextIteratorStreamer

    local_stop = threading.Event()

    class _CancelCriteria(StoppingCriteria):
        def __call__(self, input_ids: Any, scores: Any, **kwargs: Any) -> bool:
            return bool(local_stop.is_set() or (cancel_event is not None and cancel_event.is_set()))

    req_id = str(req.get("id", ""))
    model_dir = str(req.get("model_dir", ""))
    model_id = str(req.get("model_id", "local"))
    raw_temp = req.get("temperature")
    temperature = float(raw_temp) if raw_temp is not None else 0.2
    max_tokens = min(int(req.get("max_tokens") or 512), 2048)
    stream = bool(req.get("stream", False))

    load_model(model_dir, model_id, req_id)
    compact_for_cpu = bool(STATE.get("is_cpu", False))
    messages = normalize_messages(req.get("messages") or [], compact_for_cpu=compact_for_cpu, model_id=model_id)

    # Fast-path: native llama.cpp GGUF execution (5-15x faster on CPU than PyTorch)
    gguf_llm = STATE.get("gguf_llm")
    if gguf_llm is not None:
        stop_list = ["\nUser:", "\nAssistant:", "<turn|>", "<|turn>"]
        if stream:
            chunks: List[str] = []
            for part in gguf_llm.create_chat_completion(
                messages=messages,
                max_tokens=max_tokens,
                temperature=temperature,
                stop=stop_list,
                stream=True,
            ):
                if cancel_event is not None and cancel_event.is_set():
                    return
                delta = ((part.get("choices") or [{}])[0].get("delta") or {}).get("content") or ""
                if delta:
                    chunks.append(delta)
                    emit({"id": req_id, "type": "delta", "text": delta})
            reply = "".join(chunks).strip()
            comp_toks = max(1, len(reply) // 4)
            emit({
                "id": req_id,
                "type": "done",
                "content": reply,
                "model": model_id,
                "device": STATE["device_desc"],
                "usage": {
                    "prompt_tokens": sum(len(m["content"]) for m in messages) // 4,
                    "completion_tokens": comp_toks,
                    "total_tokens": (sum(len(m["content"]) for m in messages) // 4) + comp_toks,
                },
            })
            return

        res = gguf_llm.create_chat_completion(
            messages=messages,
            max_tokens=max_tokens,
            temperature=temperature,
            stop=stop_list,
            stream=False,
        )
        reply = str(((res.get("choices") or [{}])[0].get("message") or {}).get("content") or "").strip()
        u = res.get("usage") or {}
        emit({
            "id": req_id,
            "type": "done",
            "content": reply,
            "model": model_id,
            "device": STATE["device_desc"],
            "usage": {
                "prompt_tokens": int(u.get("prompt_tokens") or 0),
                "completion_tokens": int(u.get("completion_tokens") or 0),
                "total_tokens": int(u.get("total_tokens") or 0),
            },
        })
        return

    # Fast-path 2: native Apple Silicon MLX execution (3-8x faster than PyTorch MPS)
    mlx_model = STATE.get("mlx_model")
    if mlx_model is not None:
        import mlx_lm  # type: ignore

        mlx_tok = STATE["mlx_tokenizer"]
        if hasattr(mlx_tok, "apply_chat_template") and getattr(mlx_tok, "chat_template", None):
            prompt_text = mlx_tok.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
        else:
            prompt_text = "\n".join(f"{m['role']}: {m['content']}" for m in messages) + "\nassistant:"

        mlx_stop = ["\nUser:", "\nAssistant:", "<turn|>", "<|turn>"]
        chunks_mlx: List[str] = []
        tail_mlx = ""
        if stream and hasattr(mlx_lm, "stream_generate"):
            for resp in mlx_lm.stream_generate(mlx_model, mlx_tok, prompt=prompt_text, max_tokens=max_tokens):
                if cancel_event is not None and cancel_event.is_set():
                    return
                piece = getattr(resp, "text", str(resp))
                if piece:
                    chunks_mlx.append(piece)
                    tail_mlx = (tail_mlx + piece)[-48:]
                    if any(s in tail_mlx for s in mlx_stop):
                        break
                    emit({"id": req_id, "type": "delta", "text": piece})
            reply_mlx = "".join(chunks_mlx)
        else:
            reply_mlx = str(mlx_lm.generate(mlx_model, mlx_tok, prompt=prompt_text, max_tokens=max_tokens))

        for s in mlx_stop:
            idx = reply_mlx.find(s)
            if idx != -1:
                reply_mlx = reply_mlx[:idx]
        reply_mlx = reply_mlx.strip()
        p_toks = max(1, len(prompt_text) // 4)
        c_toks = max(1, len(reply_mlx) // 4)
        emit({
            "id": req_id,
            "type": "done",
            "content": reply_mlx,
            "model": model_id,
            "device": STATE["device_desc"],
            "usage": {
                "prompt_tokens": p_toks,
                "completion_tokens": c_toks,
                "total_tokens": p_toks + c_toks,
            },
        })
        return

    tokenizer = STATE["tokenizer"]
    processor = STATE.get("processor")
    model = STATE["model"]
    target_device = getattr(model, "device", torch.device("cpu"))

    inputs = None
    if processor is not None and hasattr(processor, "apply_chat_template") and getattr(processor, "chat_template", None):
        try:
            inputs = processor.apply_chat_template(
                messages,
                tokenize=True,
                return_dict=True,
                return_tensors="pt",
                add_generation_prompt=True,
                enable_thinking=False,
            ).to(target_device)
        except TypeError:
            inputs = processor.apply_chat_template(
                messages,
                tokenize=True,
                return_dict=True,
                return_tensors="pt",
                add_generation_prompt=True,
            ).to(target_device)
        except Exception:
            inputs = None

    if inputs is None:
        used_chat_template = False
        if hasattr(tokenizer, "apply_chat_template") and getattr(tokenizer, "chat_template", None):
            used_chat_template = True
            try:
                prompt_text = tokenizer.apply_chat_template(
                    messages, tokenize=False, add_generation_prompt=True, enable_thinking=False
                )
            except TypeError:
                prompt_text = tokenizer.apply_chat_template(
                    messages, tokenize=False, add_generation_prompt=True
                )
        else:
            prompt_text = "\n".join(f"{m['role']}: {m['content']}" for m in messages) + "\nassistant:"

        inputs = tokenizer(
            prompt_text,
            return_tensors="pt",
            add_special_tokens=not used_chat_template,
        ).to(target_device)

    prompt_tokens = int(inputs["input_ids"].shape[-1])
    new_prefix_ids = inputs["input_ids"][0].tolist()
    gen_defaults = STATE.get("gen_defaults") or {}
    is_gemma4 = STATE.get("model_type") == "gemma4" or "gemma-4" in model_id.lower()
    # Use fast greedy argmax when temperature is near-zero (<= 0.05 on GPU/MPS, <= 0.25 on CPU)
    do_sample = temperature > (0.25 if compact_for_cpu else 0.05)

    stop_strings = [
        "\nUser:",
        "\nuser:",
        "\nModel:",
        "\nmodel:",
        "\nAssistant:",
        "\nassistant:",
        "\nHuman:",
        "\n\nUser:",
        "<turn|>",
        "<|turn>",
    ]

    # Merge special turn-boundary token IDs directly into eos_token_id (O(1) check vs per-token tokenizer.decode)
    eos_ids: List[int] = []
    raw_eos = gen_defaults.get("eos_token_id", getattr(tokenizer, "eos_token_id", None))
    if isinstance(raw_eos, int):
        eos_ids.append(raw_eos)
    elif isinstance(raw_eos, list):
        eos_ids.extend(int(x) for x in raw_eos if isinstance(x, int))
    for special_tok in ("<turn|>", "<|turn>", "<end_of_turn>"):
        try:
            tid = tokenizer.convert_tokens_to_ids(special_tok)
            if isinstance(tid, int) and tid >= 0 and tid != getattr(tokenizer, "unk_token_id", -1) and tid not in eos_ids:
                eos_ids.append(tid)
        except Exception:
            pass

    # Multi-session LRU prefix KV-cache reuse across turns (5-15x faster multi-turn TTFT)
    session_id = str(req.get("session_id") or "default")
    reused_kv = None
    cached_tokens = 0
    slot = _get_kv_slot(session_id)
    prev_ids = slot["prefix_ids"] if slot is not None else None
    prev_kv = slot["kv_cache"] if slot is not None else None
    if (
        prev_ids is not None
        and prev_kv is not None
        and os.environ.get("OM_LOCAL_KV_CACHE", "1") != "0"
    ):
        kv_len = _get_kv_seq_len(prev_kv)
        common_len = min(
            _find_common_prefix_len(prev_ids, new_prefix_ids),
            kv_len,
            len(new_prefix_ids) - 1,
        )
        if common_len >= 16:
            if _crop_kv_cache_to_length(prev_kv, common_len):
                reused_kv = prev_kv
                cached_tokens = common_len
            else:
                _clear_kv_cache(session_id)

    # Built-in quantized KV-cache (INT8/4-bit via quanto/HQQ) for long contexts (32K+)
    kv_quant_cfg = _resolve_kv_quant_config(prompt_tokens, target_device) if reused_kv is None else None

    # Speculative decoding (assisted generation via smaller same-family draft model)
    draft_dir = str(req.get("draft_model_dir") or os.environ.get("OM_LOCAL_DRAFT_MODEL", "")).strip()
    draft_model = _load_draft_model_if_configured(draft_dir, STATE.get("hw") or {}) if draft_dir else None
    used_speculative = draft_model is not None

    gen_kwargs: Dict[str, Any] = {
        **inputs,
        "max_new_tokens": max_tokens,
        "do_sample": do_sample,
        "use_cache": True,
        "return_dict_in_generate": True,
        "stopping_criteria": StoppingCriteriaList([_CancelCriteria()]),
    }
    if reused_kv is not None:
        gen_kwargs["past_key_values"] = reused_kv
    elif kv_quant_cfg is not None:
        gen_kwargs["cache_implementation"] = "quantized"
        gen_kwargs["cache_config"] = kv_quant_cfg
    # Note: when `reused_kv is None` and no quantized cache is requested, let `model.generate()`
    # initialize the model's native cache (e.g. `DynamicCache(config=model.config)` with sliding-window
    # layers on Gemma 3) and return it in `gen_out.past_key_values`.
    if draft_model is not None:
        gen_kwargs["assistant_model"] = draft_model
    if eos_ids:
        gen_kwargs["eos_token_id"] = eos_ids if len(eos_ids) > 1 else eos_ids[0]
    if do_sample:
        gen_kwargs["temperature"] = temperature
        if gen_defaults.get("top_k") is not None:
            gen_kwargs["top_k"] = int(gen_defaults["top_k"])
        if gen_defaults.get("top_p") is not None:
            gen_kwargs["top_p"] = float(gen_defaults["top_p"])
    if is_gemma4 and not compact_for_cpu:
        gen_kwargs["repetition_penalty"] = 1.15

    def _trim_stop_strings(text: str) -> str:
        out = text
        for s in stop_strings:
            idx = out.find(s)
            if idx != -1:
                out = out[:idx]
        return out.strip()

    def _save_kv_from_output(gen_out: Any) -> None:
        try:
            pkv = getattr(gen_out, "past_key_values", None)
            seqs = getattr(gen_out, "sequences", None)
            if pkv is not None and seqs is not None and hasattr(pkv, "get_seq_length"):
                kv_len = _get_kv_seq_len(pkv)
                seq_ids = seqs[0].tolist()
                if kv_len >= 16 and len(seq_ids) >= kv_len:
                    _put_kv_slot(session_id, seq_ids[:kv_len], pkv)
        except Exception:
            _clear_kv_cache(session_id)

    def _generate_with_fallback() -> Any:
        nonlocal used_speculative, cached_tokens
        try:
            return model.generate(**gen_kwargs)
        except Exception:
            retried = False
            for opt_key in ("assistant_model", "cache_implementation", "cache_config", "past_key_values"):
                if opt_key in gen_kwargs:
                    if opt_key == "past_key_values":
                        _clear_kv_cache(session_id)
                        cached_tokens = 0
                    if opt_key == "assistant_model":
                        used_speculative = False
                    gen_kwargs.pop(opt_key, None)
                    retried = True
            if retried:
                if torch.cuda.is_available():
                    torch.cuda.empty_cache()
                return model.generate(**gen_kwargs)
            raise

    if stream:
        from transformers import TextStreamer

        chunks: List[str] = []
        tail_buf = ""

        class _DirectEmitStreamer(TextStreamer):
            def on_finalized_text(self, text: str, stream_end: bool = False) -> None:
                nonlocal tail_buf
                if cancel_event is not None and cancel_event.is_set():
                    local_stop.set()
                    return
                if text:
                    chunks.append(text)
                    tail_buf = (tail_buf + text)[-48:]
                    if any(s in tail_buf for s in stop_strings):
                        local_stop.set()
                        return
                    emit({"id": req_id, "type": "delta", "text": text})

        gen_kwargs["streamer"] = _DirectEmitStreamer(tokenizer, skip_prompt=True, skip_special_tokens=True)
        try:
            with torch.inference_mode():
                gen_out = _generate_with_fallback()
        except Exception as exc:
            emit({"id": req_id, "type": "error", "error": str(exc)})
            return
        if cancel_event is not None and cancel_event.is_set():
            _clear_kv_cache(session_id)
            return
        _save_kv_from_output(gen_out)
        reply = _trim_stop_strings("".join(chunks))
        exact_comp = None
        if gen_out is not None and hasattr(gen_out, "sequences"):
            try:
                exact_comp = max(1, int(gen_out.sequences.shape[-1]) - prompt_tokens)
            except Exception:
                exact_comp = None
        completion_tokens = exact_comp if exact_comp is not None else max(1, len(reply) // 4)
        emit({
            "id": req_id,
            "type": "done",
            "content": reply,
            "model": model_id,
            "device": STATE["device_desc"],
            "usage": {
                "prompt_tokens": prompt_tokens,
                "completion_tokens": completion_tokens,
                "total_tokens": prompt_tokens + completion_tokens,
                "cached_tokens": cached_tokens,
                "speculative": used_speculative,
            },
        })
        return

    with torch.inference_mode():
        gen_out = _generate_with_fallback()
    _save_kv_from_output(gen_out)
    output_ids = gen_out.sequences if hasattr(gen_out, "sequences") else gen_out
    generated_ids = output_ids[0][prompt_tokens:]
    reply = _trim_stop_strings(tokenizer.decode(generated_ids, skip_special_tokens=True))
    completion_tokens = int(len(generated_ids))
    emit({
        "id": req_id,
        "type": "done",
        "content": reply,
        "model": model_id,
        "device": STATE["device_desc"],
        "usage": {
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "total_tokens": prompt_tokens + completion_tokens,
            "cached_tokens": cached_tokens,
            "speculative": used_speculative,
        },
    })


def handle_chat_batch(batch: List[Tuple[Dict[str, Any], str, threading.Event]]) -> None:
    """Execute a micro-batch of concurrent non-streaming requests in a single batched forward pass."""
    active = [(r, rid, ev) for (r, rid, ev) in batch if not ev.is_set()]
    if not active:
        return
    if len(active) == 1:
        r, rid, ev = active[0]
        handle_chat(r, cancel_event=ev)
        return

    import torch

    first_req, first_id, _ = active[0]
    model_dir = str(first_req.get("model_dir", ""))
    model_id = str(first_req.get("model_id", "local"))
    load_model(model_dir, model_id, first_id)

    # GGUF/MLX fast-paths handle single requests natively; fall back to sequential for those backends
    if STATE.get("gguf_llm") is not None or STATE.get("mlx_model") is not None or STATE.get("model") is None:
        for r, _rid, ev in active:
            if not ev.is_set():
                handle_chat(r, cancel_event=ev)
        return

    tokenizer = STATE["tokenizer"]
    model = STATE["model"]
    target_device = getattr(model, "device", torch.device("cpu"))
    compact_for_cpu = bool(STATE.get("is_cpu", False))
    prompts: List[str] = []
    max_tokens = 1
    max_temp = 0.0
    for r, _rid, _ev in active:
        msgs = normalize_messages(r.get("messages") or [], compact_for_cpu=compact_for_cpu)
        if hasattr(tokenizer, "apply_chat_template") and getattr(tokenizer, "chat_template", None):
            try:
                ptxt = tokenizer.apply_chat_template(
                    msgs, tokenize=False, add_generation_prompt=True, enable_thinking=False
                )
            except TypeError:
                ptxt = tokenizer.apply_chat_template(msgs, tokenize=False, add_generation_prompt=True)
        else:
            ptxt = "\n".join(f"{m['role']}: {m['content']}" for m in msgs) + "\nassistant:"
        prompts.append(ptxt)
        max_tokens = max(max_tokens, min(int(r.get("max_tokens") or 512), 2048))
        raw_t = r.get("temperature")
        max_temp = max(max_temp, float(raw_t) if raw_t is not None else 0.2)

    orig_padding_side = getattr(tokenizer, "padding_side", "right")
    orig_pad_token = getattr(tokenizer, "pad_token_id", None)
    try:
        tokenizer.padding_side = "left"
        if getattr(tokenizer, "pad_token_id", None) is None and getattr(tokenizer, "eos_token_id", None) is not None:
            tokenizer.pad_token = tokenizer.eos_token
        batch_inputs = tokenizer(prompts, return_tensors="pt", padding=True).to(target_device)
        padded_len = int(batch_inputs["input_ids"].shape[-1])
        do_sample = max_temp > (0.25 if compact_for_cpu else 0.05)
        gen_kwargs: Dict[str, Any] = {
            **batch_inputs,
            "max_new_tokens": max_tokens,
            "do_sample": do_sample,
            "use_cache": True,
        }
        if do_sample:
            gen_kwargs["temperature"] = max_temp
        with torch.inference_mode():
            outputs = model.generate(**gen_kwargs)
    except Exception:
        # Safe fallback to sequential execution if a multimodal/custom architecture rejects batched padding
        for r, _rid, ev in active:
            if not ev.is_set():
                handle_chat(r, cancel_event=ev)
        return
    finally:
        tokenizer.padding_side = orig_padding_side
        if orig_pad_token is None and hasattr(tokenizer, "pad_token_id"):
            try:
                tokenizer.pad_token_id = None
            except Exception:
                pass

    stop_strings = ["\nUser:", "\nAssistant:", "<turn|>", "<|turn>"]
    attn_mask = batch_inputs.get("attention_mask")
    for idx, (r, rid, ev) in enumerate(active):
        if ev.is_set():
            continue
        gen_ids = outputs[idx][padded_len:]
        text = tokenizer.decode(gen_ids, skip_special_tokens=True)
        for s in stop_strings:
            pos = text.find(s)
            if pos != -1:
                text = text[:pos]
        reply = text.strip()
        p_toks = int(attn_mask[idx].sum().item()) if attn_mask is not None else padded_len
        c_toks = int(len(gen_ids))
        emit({
            "id": rid,
            "type": "done",
            "content": reply,
            "model": str(r.get("model_id", model_id)),
            "device": f"{STATE['device_desc']} [batch={len(active)}]",
            "usage": {
                "prompt_tokens": p_toks,
                "completion_tokens": c_toks,
                "total_tokens": p_toks + c_toks,
                "batch_size": len(active),
            },
        })


def main() -> None:
    try:
        hw = detect_runtime_hardware()
        emit({"id": "init", "type": "ready", "hardware": hw})
    except Exception as exc:
        emit({"id": "init", "type": "error", "error": f"Missing Python ML dependencies ({exc}). Install torch & transformers."})
        return

    # Keep all PyTorch/CUDA work strictly on the main thread (avoids Windows Python 3.15 + CUDA TLS crashes)
    # while a lightweight daemon thread reads JSON-line commands and handles instant ping/abort/shutdown.
    batch_size = max(1, int(os.environ.get("OM_LOCAL_BATCH_SIZE", "4")))
    batch_window_s = max(0.0, float(os.environ.get("OM_LOCAL_BATCH_WINDOW_MS", "15")) / 1000.0)
    work_lock = threading.Lock()
    work_queue: List[Tuple[str, Dict[str, Any], str, Optional[threading.Event]]] = []
    work_wake = threading.Event()
    shutdown_flag = threading.Event()

    def _stdin_reader_loop() -> None:
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            req_id = ""
            try:
                req = json.loads(line)
                req_id = str(req.get("id", ""))
                cmd = req.get("cmd")
                if cmd == "ping":
                    emit({"id": req_id, "type": "pong", "model": STATE["model_id"], "device": STATE["device_desc"]})
                elif cmd == "abort":
                    target_id = str(req.get("target_id", ""))
                    with CANCEL_LOCK:
                        ev = CANCEL_EVENTS.get(target_id)
                        if ev is not None:
                            ev.set()
                elif cmd == "shutdown":
                    shutdown_flag.set()
                    with CANCEL_LOCK:
                        for ev in CANCEL_EVENTS.values():
                            ev.set()
                    work_wake.set()
                    emit({"id": req_id, "type": "bye"})
                    return
                elif cmd == "warmup":
                    with work_lock:
                        work_queue.append(("warmup", req, req_id, None))
                    work_wake.set()
                elif cmd == "chat":
                    ev = threading.Event()
                    with CANCEL_LOCK:
                        CANCEL_EVENTS[req_id] = ev
                    if not bool(req.get("stream", False)) and batch_size > 1:
                        with BATCH_QUEUE_LOCK:
                            BATCH_QUEUE.append((req, req_id, ev))
                    else:
                        with work_lock:
                            work_queue.append(("chat", req, req_id, ev))
                    work_wake.set()
                else:
                    emit({"id": req_id, "type": "error", "error": f"Unknown command: {cmd}"})
            except Exception as exc:
                emit({"id": req_id, "type": "error", "error": str(exc)})
        # EOF on stdin -> exit main loop cleanly
        shutdown_flag.set()
        work_wake.set()

    threading.Thread(target=_stdin_reader_loop, daemon=True).start()

    while not shutdown_flag.is_set():
        work_wake.wait(timeout=0.5)
        work_wake.clear()

        while not shutdown_flag.is_set():
            # 1. Drain prioritized warmup & streaming chat jobs on the main thread
            job = None
            with work_lock:
                if work_queue:
                    job = work_queue.pop(0)
            if job is not None:
                kind, req_obj, rid, ev = job
                if kind == "warmup":
                    try:
                        model_dir = str(req_obj.get("model_dir", ""))
                        model_id = str(req_obj.get("model_id", "local"))
                        load_model(model_dir, model_id, rid)
                        emit({"id": rid, "type": "done", "content": "warmed", "model": model_id, "device": STATE["device_desc"]})
                    except Exception as exc:
                        emit({"id": rid, "type": "error", "error": str(exc)})
                elif kind == "chat":
                    try:
                        if ev is None or not ev.is_set():
                            handle_chat(req_obj, cancel_event=ev)
                    except Exception as exc:
                        emit({"id": rid, "type": "error", "error": str(exc)})
                    finally:
                        with CANCEL_LOCK:
                            CANCEL_EVENTS.pop(rid, None)
                continue

            # 2. Drain micro-batched non-streaming chat jobs on the main thread
            with BATCH_QUEUE_LOCK:
                has_batch = bool(BATCH_QUEUE)
                need_wait = has_batch and len(BATCH_QUEUE) < batch_size and batch_window_s > 0
            if not has_batch:
                break
            if need_wait:
                time.sleep(batch_window_s)
            with BATCH_QUEUE_LOCK:
                if not BATCH_QUEUE:
                    break
                first_model = str(BATCH_QUEUE[0][0].get("model_dir", ""))
                group: List[Tuple[Dict[str, Any], str, threading.Event]] = []
                remaining: List[Tuple[Dict[str, Any], str, threading.Event]] = []
                for item in BATCH_QUEUE:
                    if len(group) < batch_size and str(item[0].get("model_dir", "")) == first_model:
                        group.append(item)
                    else:
                        remaining.append(item)
                BATCH_QUEUE[:] = remaining
            try:
                handle_chat_batch(group)
            except Exception as exc:
                for _r, rid, _ev in group:
                    emit({"id": rid, "type": "error", "error": str(exc)})
            finally:
                with CANCEL_LOCK:
                    for _r, rid, _ev in group:
                        CANCEL_EVENTS.pop(rid, None)


if __name__ == "__main__":
    main()
