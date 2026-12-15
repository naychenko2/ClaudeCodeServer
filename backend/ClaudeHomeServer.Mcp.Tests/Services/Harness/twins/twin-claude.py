#!/usr/bin/env python3
# Двойник провода Claude Code для тестов H6X: говорит stream-json ClaudeSession
# (system/init, user-эхо, stream_event text_delta, assistant tool_use, user tool_result,
# control_request/control_response, result), исполняет план сценария на реальном корне.
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import twinlib as tl  # noqa: E402

cwd = os.getcwd()
plan = tl.load_plan()
model = os.environ.get("ANTHROPIC_MODEL", "qwen3.8-27b-video")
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


def ask_permission(tid, action):
    rid = "perm-" + tid
    tl.emit({
        "type": "control_request",
        "request_id": rid,
        "request": {
            "subtype": "can_use_tool",
            "tool_name": action.get("tool", "Edit"),
            "tool_use_id": tid,
            "input": {"file_path": action.get("path", ""), "old_string": action.get("old", ""),
                      "new_string": action.get("new", "")},
        },
    })
    deadline = time.time() + 15
    while time.time() < deadline:
        line = tl.read_line_timeout(sys.stdin, 0.5)
        if line is None:
            continue
        try:
            doc = json.loads(line)
        except ValueError:
            continue
        if doc.get("type") == "control_response":
            resp = doc.get("response") or {}
            if resp.get("request_id") == rid:
                behavior = (resp.get("response") or {}).get("behavior", "deny")
                return "allow" if behavior == "allow" else "deny"
    return "deny"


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
    first = sys.stdin.readline()
    uuid = ""
    if first:
        try:
            uuid = json.loads(first).get("uuid", "")
        except ValueError:
            pass
    tl.emit({
        "type": "system", "subtype": "init", "session_id": plan.get("session_id", "twin-claude-session"),
        "model": model, "cwd": cwd, "tools": ["Read", "Edit", "Bash", "Task", "mcp"],
        "mcp_servers": [{"name": "notes", "status": "connected"},
                        {"name": "tasks", "status": "connected"},
                        {"name": "dify", "status": "connected"}],
        "claude_code_version": "2.1.345",
    })
    if uuid:
        tl.emit({
            "type": "user", "session_id": plan.get("session_id", "twin-claude-session"),
            "uuid": uuid, "isReplay": True,
            "message": {"role": "user", "content": [{"type": "text", "text": "ход"}]},
        })

    # Запрос к шлюзу /gw: реальный путь движок → шлюз → модель (в двойнике — SSE-заглушка).
    base_url = os.environ.get("ANTHROPIC_BASE_URL", "")
    headers = {}
    for line in os.environ.get("ANTHROPIC_CUSTOM_HEADERS", "").splitlines():
        if ":" in line:
            k, v = line.split(":", 1)
            headers[k.strip()] = v.strip()
    if not plan.get("skip_gateway"):
        tl.gateway_ping(base_url, headers, model)

    if plan.get("wait_for_steer"):
        # Уточнение в ходе: вопрос агентом, затем ждём строку уточнения от человека (steer).
        text_delta(plan.get("question", "Уточните, какой файл править: registry.ts или contract.ts?"))
        deadline = time.time() + 20
        got = False
        while time.time() < deadline and not got:
            line = tl.read_line_timeout(sys.stdin, 0.5)
            if line is None:
                continue
            try:
                doc = json.loads(line)
            except ValueError:
                continue
            if doc.get("type") == "user" and not doc.get("isReplay"):
                got = True
        if got:
            for action in plan.get("on_steer_actions", []):
                tl.apply_updates(cwd, [action], tool_use, tool_result, ask_permission)
            text_delta(plan.get("steer_answer", "Ответ человека: registry.ts"))

    tl.emit_reads(cwd, plan, tool_use, tool_result)
    tl.apply_updates(cwd, plan.get("actions", []), tool_use, tool_result, ask_permission)
    text_delta(answer)
    tl.emit({
        "type": "result", "subtype": "success", "is_error": False,
        "duration_ms": 100, "duration_api_ms": 80, "num_turns": num_turns,
        "result": answer, "usage": usage, "total_cost_usd": 0.0,
    })
    time.sleep(0.2)


if __name__ == "__main__":
    main()
