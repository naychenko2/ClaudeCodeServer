#!/usr/bin/env python3
# Двойник провода Qwen Code: NDJSON-протокол QwenStreamReader (init, stream_event
# text_delta, assistant tool_use, user tool_result, result) + план сценария.
# isReplay-эха нет: установленный CLI v0.29.10 без --replay-user-messages эхо не шлёт,
# корреляция result идёт по событиям хода (C-H6X канд. 5).
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import twinlib as tl  # noqa: E402

cwd = os.getcwd()
plan = tl.load_plan()
settings = {}
qwen_home = os.environ.get("QWEN_HOME", cwd)
settings_path = os.path.join(qwen_home, "settings.json")
if not os.path.exists(settings_path):
    settings_path = os.path.join(qwen_home, ".qwen", "settings.json")
try:
    with open(settings_path, encoding="utf-8-sig") as f:
        settings = json.load(f)
except OSError:
    pass
providers = ((settings.get("modelProviders") or {}).get("anthropic") or [])
provider = providers[0] if providers else {}
gateway_base = provider.get("baseUrl", "")
gateway_token = (((provider.get("generationConfig") or {}).get("customHeaders") or {}).get("X-Turn-Token", ""))
model = ((settings.get("model") or {}).get("name")) or os.environ.get("ANTHROPIC_MODEL", "qwen3.8-27b-video")
answer = tl.build_answer(cwd, plan)
usage = plan.get("usage", {"input_tokens": 120, "output_tokens": 40,
                           "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0})
num_turns = int(plan.get("num_turns", 1))


def tool_use(tid, name, inp):
    tl.emit({
        "type": "assistant",
        "message": {
            "role": "assistant", "model": model,
            "content": [{"type": "tool_use", "id": tid, "name": name, "input": inp}],
        },
    })


def tool_result(tid, content, is_error):
    tl.emit({
        "type": "user",
        "message": {
            "role": "user",
            "content": [{"type": "tool_result", "tool_use_id": tid, "content": content,
                         "is_error": bool(is_error)}],
        },
    })


def text_delta(text):
    if not text:
        return
    tl.emit({
        "type": "stream_event",
        "event": {
            "type": "content_block_delta", "index": 0,
            "delta": {"type": "text_delta", "text": text},
        },
    })


def main():
    sys.stdin.readline()  # первая строка хода (потребляется, как делает CLI)
    session_id = plan.get("session_id", "twin-qwen-session")
    tl.emit({
        "type": "system", "subtype": "init", "session_id": session_id, "model": model,
        "cwd": cwd, "permissionMode": "default",
        "tools": ["read_file", "grep_search", "glob", "edit", "run_shell_command", "agent"],
        "mcp_servers": [{"name": "notes", "status": "connected"},
                        {"name": "tasks", "status": "connected"},
                        {"name": "knowledge", "status": "connected"}],
        "protocol_version": "1",
    })
    headers = {}
    if gateway_token:
        headers["X-Turn-Token"] = gateway_token
    if not plan.get("skip_gateway"):
        tl.gateway_ping(gateway_base, headers, model)
    tl.emit_reads(cwd, plan, tool_use, tool_result)
    tl.apply_updates(cwd, plan.get("actions", []), tool_use, tool_result)
    text_delta(answer)
    tl.emit({
        "type": "result", "subtype": "success", "is_error": False,
        "duration_ms": 100, "duration_api_ms": 80, "num_turns": num_turns,
        "result": answer, "usage": usage, "total_cost_usd": 0.0,
        "permission_denials": [],
    })
    time.sleep(0.2)


if __name__ == "__main__":
    main()
