#!/usr/bin/env python3
"""
OMega Zero-Port Local Inference Worker (stdio JSON-lines)
---------------------------------------------------------
Runs local Hugging Face .safetensors models directly over stdin/stdout pipes
with ZERO HTTP ports and automatic hardware adaptation on any machine:
  - High-VRAM CUDA GPU -> native fp16/bf16 on GPU
  - Entry/Mid CUDA GPU -> 4-bit quantization (if bitsandbytes installed) or auto GPU+RAM offload
  - Apple Silicon (MPS) -> Metal GPU acceleration
  - CPU-only PC -> multi-threaded CPU execution
"""

import datetime
import gc
import json
import os
import sys
import threading
from typing import Any, Dict, List, Optional

STATE: Dict[str, Any] = {
    "model": None,
    "tokenizer": None,
    "model_dir": "",
    "model_id": "",
    "device_desc": "cpu",
}
CANCEL_LOCK = threading.Lock()
CANCEL_EVENTS: Dict[str, threading.Event] = {}
EMIT_LOCK = threading.Lock()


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
    try:
        import psutil

        physical_cores = psutil.cpu_count(logical=False) or max(1, logical_cores // 2)
    except Exception:
        physical_cores = max(1, logical_cores // 2)

    info: Dict[str, Any] = {
        "backend": "cpu",
        "cuda": False,
        "mps": False,
        "vram_gb": 0.0,
        "gpu_count": 0,
        "cpu_threads": physical_cores,
        "logical_cores": logical_cores,
    }
    if torch.cuda.is_available():
        gpu_count = torch.cuda.device_count()
        total_vram = sum(
            torch.cuda.get_device_properties(i).total_memory for i in range(gpu_count)
        )
        info["backend"] = "cuda"
        info["cuda"] = True
        info["gpu_count"] = gpu_count
        info["vram_gb"] = round(total_vram / (1024 ** 3), 2)
    elif getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
        info["backend"] = "mps"
        info["mps"] = True
    return info


def load_model(model_dir: str, model_id: str, req_id: str) -> None:
    import torch
    from transformers import AutoModelForCausalLM, AutoTokenizer

    abs_dir = os.path.abspath(model_dir)
    if STATE["model"] is not None and STATE["model_dir"] == abs_dir:
        return

    if STATE["model"] is not None:
        STATE["model"] = None
        STATE["tokenizer"] = None
        STATE["processor"] = None
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

    hw = detect_runtime_hardware()
    weight_gb = get_weight_size_gb(abs_dir)
    offload_dir = os.path.join(os.getcwd(), "offload_cache")
    os.makedirs(offload_dir, exist_ok=True)

    load_kwargs: Dict[str, Any] = {
        "low_cpu_mem_usage": True,
        "trust_remote_code": True,
    }

    device_desc = f"CPU ({hw['cpu_threads']} physical cores)"
    use_mps = False

    if hw["cuda"]:
        vram_gb = hw["vram_gb"]
        if weight_gb > 0 and vram_gb >= weight_gb * 1.25:
            load_kwargs["dtype"] = "auto"
            load_kwargs["device_map"] = "auto"
            device_desc = f"CUDA GPU ({vram_gb} GB VRAM, full precision)"
        else:
            bnb_available = False
            try:
                import bitsandbytes  # noqa: F401
                bnb_available = True
            except Exception:
                bnb_available = False

            if bnb_available and vram_gb >= 3.5:
                from transformers import BitsAndBytesConfig

                load_kwargs["quantization_config"] = BitsAndBytesConfig(
                    load_in_4bit=True,
                    bnb_4bit_quant_type="nf4",
                    bnb_4bit_compute_dtype=torch.float16,
                    bnb_4bit_use_double_quant=True,
                )
                load_kwargs["device_map"] = "auto"
                load_kwargs["offload_folder"] = offload_dir
                device_desc = f"CUDA GPU ({vram_gb} GB VRAM, 4-bit NF4)"
            elif vram_gb >= 3.5:
                load_kwargs["dtype"] = torch.float16
                load_kwargs["device_map"] = "auto"
                load_kwargs["offload_folder"] = offload_dir
                device_desc = f"CUDA GPU + RAM offload ({vram_gb} GB VRAM)"
            else:
                load_kwargs["dtype"] = torch.float32
                device_desc = f"CPU ({hw['cpu_threads']} physical cores; GPU VRAM {vram_gb} GB too small)"
    elif hw["mps"]:
        load_kwargs["dtype"] = torch.float16
        use_mps = True
        device_desc = "Apple Silicon MPS"
    else:
        torch.set_num_threads(max(1, hw["cpu_threads"]))
        load_kwargs["dtype"] = "auto"
        device_desc = f"CPU ({hw['cpu_threads']} physical cores)"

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

    model = None
    if is_multimodal:
        for cls_name in ("AutoModelForMultimodalLM", "AutoModelForImageTextToText"):
            try:
                import transformers

                cls = getattr(transformers, cls_name, None)
                if cls is not None:
                    model = cls.from_pretrained(abs_dir, **load_kwargs)
                    break
            except Exception:
                model = None

    if model is None:
        try:
            model = AutoModelForCausalLM.from_pretrained(abs_dir, **load_kwargs)
        except ValueError:
            from transformers import AutoModelForImageTextToText

            model = AutoModelForImageTextToText.from_pretrained(abs_dir, **load_kwargs)

    if use_mps:
        model = model.to("mps")

    model.eval()
    STATE["model"] = model
    STATE["tokenizer"] = tokenizer
    STATE["processor"] = processor
    STATE["model_dir"] = abs_dir
    STATE["model_id"] = model_id
    STATE["device_desc"] = device_desc
    STATE["is_cpu"] = not (hw["cuda"] or hw["mps"])
    STATE["model_type"] = model_type
    STATE["gen_defaults"] = gen_defaults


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


def normalize_messages(raw_messages: List[Dict[str, Any]], compact_for_cpu: bool = False) -> List[Dict[str, str]]:
    sys_msg = None
    turns: List[Dict[str, str]] = []
    for m in raw_messages:
        role = str(m.get("role", "user"))
        text = extract_text(m.get("content", "")).strip()
        if not text:
            continue
        if role == "system":
            if sys_msg is None:
                if compact_for_cpu and len(text) > 320:
                    text = text[:320].rstrip() + "..."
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
    now_str = datetime.datetime.now().strftime("%A, %B %d, %Y (%m/%d/%Y), %I:%M %p")
    runtime_prefix = (
        f"Current local date and time: {now_str}. "
        "Answer the user's question directly and concisely, then stop. "
        "Do not invent follow-up User/Model turns."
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

    class _CancelCriteria(StoppingCriteria):
        def __call__(self, input_ids: Any, scores: Any, **kwargs: Any) -> bool:
            return bool(cancel_event is not None and cancel_event.is_set())

    req_id = str(req.get("id", ""))
    model_dir = str(req.get("model_dir", ""))
    model_id = str(req.get("model_id", "local"))
    raw_temp = req.get("temperature")
    temperature = float(raw_temp) if raw_temp is not None else 0.2
    max_tokens = min(int(req.get("max_tokens") or 512), 2048)
    stream = bool(req.get("stream", False))

    load_model(model_dir, model_id, req_id)
    compact_for_cpu = bool(STATE.get("is_cpu", False))
    messages = normalize_messages(req.get("messages") or [], compact_for_cpu=compact_for_cpu)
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
    gen_defaults = STATE.get("gen_defaults") or {}
    is_gemma4 = STATE.get("model_type") == "gemma4" or "gemma-4" in model_id.lower()
    do_sample = temperature > 0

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

    gen_kwargs: Dict[str, Any] = {
        **inputs,
        "max_new_tokens": max_tokens,
        "do_sample": do_sample,
        "use_cache": True,
        "stop_strings": stop_strings,
        "tokenizer": tokenizer,
        "stopping_criteria": StoppingCriteriaList([_CancelCriteria()]),
    }
    if gen_defaults.get("eos_token_id") is not None:
        gen_kwargs["eos_token_id"] = gen_defaults["eos_token_id"]
    if do_sample:
        gen_kwargs["temperature"] = temperature
        if gen_defaults.get("top_k") is not None:
            gen_kwargs["top_k"] = int(gen_defaults["top_k"])
        if gen_defaults.get("top_p") is not None:
            gen_kwargs["top_p"] = float(gen_defaults["top_p"])
    if is_gemma4:
        gen_kwargs["repetition_penalty"] = 1.15

    def _trim_stop_strings(text: str) -> str:
        out = text
        for s in stop_strings:
            idx = out.find(s)
            if idx != -1:
                out = out[:idx]
        return out.strip()

    if stream:
        streamer = TextIteratorStreamer(tokenizer, skip_prompt=True, skip_special_tokens=True)
        gen_kwargs["streamer"] = streamer
        err_holder: List[str] = []

        def _run() -> None:
            try:
                with torch.inference_mode():
                    model.generate(**gen_kwargs)
            except Exception as exc:
                err_holder.append(str(exc))
                streamer.end()

        t = threading.Thread(target=_run, daemon=True)
        t.start()
        chunks: List[str] = []
        for piece in streamer:
            if cancel_event is not None and cancel_event.is_set():
                break
            if piece:
                chunks.append(piece)
                emit({"id": req_id, "type": "delta", "text": piece})
        t.join()
        if cancel_event is not None and cancel_event.is_set():
            return
        if err_holder:
            emit({"id": req_id, "type": "error", "error": err_holder[0]})
            return
        reply = _trim_stop_strings("".join(chunks))
        completion_tokens = max(1, len(reply) // 4)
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
            },
        })
        return

    with torch.inference_mode():
        output_ids = model.generate(**gen_kwargs)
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
        },
    })


def main() -> None:
    try:
        hw = detect_runtime_hardware()
        emit({"id": "init", "type": "ready", "hardware": hw})
    except Exception as exc:
        emit({"id": "init", "type": "error", "error": f"Missing Python ML dependencies ({exc}). Install torch & transformers."})
        return

    chat_lock = threading.Lock()

    def _run_chat_job(req_obj: Dict[str, Any], rid: str, ev: threading.Event) -> None:
        try:
            with chat_lock:
                if ev.is_set():
                    return
                handle_chat(req_obj, cancel_event=ev)
        except Exception as exc:
            emit({"id": rid, "type": "error", "error": str(exc)})
        finally:
            with CANCEL_LOCK:
                CANCEL_EVENTS.pop(rid, None)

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
                with CANCEL_LOCK:
                    for ev in CANCEL_EVENTS.values():
                        ev.set()
                emit({"id": req_id, "type": "bye"})
                break
            elif cmd == "warmup":
                model_dir = str(req.get("model_dir", ""))
                model_id = str(req.get("model_id", "local"))
                with chat_lock:
                    load_model(model_dir, model_id, req_id)
                emit({"id": req_id, "type": "done", "content": "warmed", "model": model_id, "device": STATE["device_desc"]})
            elif cmd == "chat":
                ev = threading.Event()
                with CANCEL_LOCK:
                    CANCEL_EVENTS[req_id] = ev
                threading.Thread(target=_run_chat_job, args=(req, req_id, ev), daemon=True).start()
            else:
                emit({"id": req_id, "type": "error", "error": f"Unknown command: {cmd}"})
        except Exception as exc:
            emit({"id": req_id, "type": "error", "error": str(exc)})


if __name__ == "__main__":
    main()
