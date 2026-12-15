#!/usr/bin/env python3
# Общая часть двойников движков для тестов H6X: план сценария, фактические действия
# (файлы, MCP через стендовый шлюз), запрос к /gw и сборка ответа.
import json
import os
import sys
import time
import urllib.error
import urllib.request


def load_plan():
    path = os.environ.get("H6X_TWIN_PLAN", "")
    if not path or not os.path.exists(path):
        return {}
    with open(path, encoding="utf-8-sig") as f:
        return json.load(f)


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def read_line_timeout(stream, timeout):
    import select
    r, _, _ = select.select([stream], [], [], timeout)
    if not r:
        return None
    line = stream.readline()
    return line if line else None


def gateway_ping(base_url, token_headers, model, suffix="/v1/messages"):
    """Запрос к /gw шлюзу (реальный путь через Kestrel-шлюз); ответ SSE не разбираем."""
    if not base_url:
        return False
    url = base_url.rstrip("/") + suffix
    body = json.dumps({
        "model": model or "qwen3.8-27b-video",
        "max_tokens": 16,
        "stream": True,
        "messages": [{"role": "user", "content": "ping"}],
    }).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    headers.update(token_headers)
    try:
        req = urllib.request.Request(url, data=body, headers=headers, method="POST")
        with urllib.request.urlopen(req, timeout=30) as resp:
            resp.read()
        return True
    except Exception:  # noqa: BLE001
        return False


def _http_post(url, payload, token):
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=data, method="POST", headers={
        "Content-Type": "application/json",
        "Authorization": "Bearer " + token,
    })
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return resp.read().decode("utf-8"), resp.status
    except urllib.error.HTTPError as e:
        return e.read().decode("utf-8"), e.code
    except Exception as e:  # noqa: BLE001
        return json.dumps({"error": str(e)}), 599


def _tool_text(body):
    try:
        doc = json.loads(body)
        result = doc.get("result") or {}
        content = result.get("content") or []
        return "".join((c.get("text") or "") for c in content), bool(result.get("isError"))
    except Exception:  # noqa: BLE001
        return body, True


def build_answer(cwd, plan):
    parts = []
    for rel in plan.get("read_files", []):
        path = os.path.join(cwd, rel)
        try:
            with open(path, encoding="utf-8-sig") as f:
                parts.append(rel + ":\n" + f.read())
        except OSError:
            pass
    if plan.get("answer"):
        parts.append(plan["answer"])
    return "\n".join(parts)


def emit_reads(cwd, plan, tool_use, tool_result):
    for i, rel in enumerate(plan.get("read_files", [])):
        tid = "tu-read-%d" % (i + 1)
        try:
            with open(os.path.join(cwd, rel), encoding="utf-8-sig") as f:
                content = f.read()
            tool_use(tid, "Read", {"file_path": rel})
            tool_result(tid, content, False)
        except OSError as e:
            tool_use(tid, "Read", {"file_path": rel})
            tool_result(tid, str(e), True)


def apply_updates(cwd, actions, tool_use, tool_result, ask_permission=None):
    """Выполняет действия плана; tool_use/tool_result — коллбэки конкретного протокола."""
    for idx, action in enumerate(actions):
        kind = action.get("kind")
        tid = "tu-%s-%d" % (kind, idx + 1)
        if kind == "sleep":
            time.sleep(float(action.get("seconds", 1)))
            continue
        if kind == "crash":
            os._exit(int(action.get("code", 3)))
        if kind == "replace":
            rel = action["path"]
            path = os.path.join(cwd, rel)
            try:
                with open(path, encoding="utf-8-sig") as f:
                    text = f.read()
                old = action["old"]
                if old not in text:
                    tool_use(tid, action.get("tool", "Edit"), {
                        "file_path": rel, "old_string": old, "new_string": action["new"]})
                    tool_result(tid, "old string not found", True)
                    continue
                tool_use(tid, action.get("tool", "Edit"), {
                    "file_path": rel, "old_string": old, "new_string": action["new"]})
                with open(path, "w", encoding="utf-8") as f:
                    f.write(text.replace(old, action["new"]))
                tool_result(tid, "ok", False)
            except OSError as e:
                tool_use(tid, action.get("tool", "Edit"), {"file_path": rel})
                tool_result(tid, str(e), True)
            continue
        if kind == "append":
            rel = action["path"]
            path = os.path.join(cwd, rel)
            try:
                with open(path, encoding="utf-8-sig") as f:
                    text = f.read()
                tool_use(tid, action.get("tool", "Edit"), {"file_path": rel, "line": action["line"]})
                if not text.endswith("\n"):
                    text += "\n"
                with open(path, "w", encoding="utf-8") as f:
                    f.write(text + action["line"] + "\n")
                tool_result(tid, "ok", False)
            except OSError as e:
                tool_use(tid, action.get("tool", "Edit"), {"file_path": rel})
                tool_result(tid, str(e), True)
            continue
        if kind == "update_json":
            rel = action["path"]
            path = os.path.join(cwd, rel)
            try:
                with open(path, encoding="utf-8-sig") as f:
                    doc = json.load(f)
                tool_use(tid, "Edit", {"file_path": rel, "patch": action.get("patch", {})})
                for k, v in action.get("patch", {}).items():
                    doc[k] = v
                with open(path, "w", encoding="utf-8") as f:
                    json.dump(doc, f, ensure_ascii=False, indent=2)
                tool_result(tid, "ok", False)
            except (OSError, ValueError) as e:
                tool_use(tid, "Edit", {"file_path": rel})
                tool_result(tid, str(e), True)
            continue
        if kind == "mcp":
            server = action["server"]
            tool = action["tool"]
            args = action.get("arguments", {})
            url = "%s/mcp/%s/%s" % (
                os.environ.get("H6X_TWIN_STAND_URL", "").rstrip("/"),
                server, os.environ.get("H6X_TWIN_SESSION", ""))
            token = os.environ.get("H6X_TWIN_STAND_TOKEN", "")
            payload = {
                "jsonrpc": "2.0", "id": idx + 1, "method": "tools/call",
                "params": {"name": tool, "arguments": args},
            }
            body, status = _http_post(url, payload, token)
            text, is_error = _tool_text(body)
            if status != 200:
                is_error = True
            tool_use(tid, "mcp__%s__%s" % (server, tool), args)
            tool_result(tid, text, is_error)
            continue
        if kind == "run_test":
            flt = action.get("filter", "HarnessRegistry")
            if flt == "HarnessContract":
                try:
                    test = open(os.path.join(cwd, "tests/harness/contract.test.ts"), encoding="utf-8-sig").read()
                    src = open(os.path.join(cwd, "src/harness/contract.ts"), encoding="utf-8-sig").read()
                    ok = ("HARNESS_TEST_OK" in test) and ("resolveHarnessAdapter" in src) and ("resolveAdapter" not in test)
                except OSError:
                    ok = False
            else:
                try:
                    test = open(os.path.join(cwd, "tests/harness/registry.test.ts"), encoding="utf-8-sig").read()
                    ok = "HARNESS_TEST_OK" in test
                except OSError:
                    ok = False
            tool_use(tid, "Bash", {"command": "dotnet test tests/harness --filter " + flt})
            tool_result(tid, "Passed" if ok else "Failed", not ok)
            continue
        if kind == "permission_request":
            decision = "deny"
            if ask_permission is not None:
                decision = ask_permission(tid, action)
            if decision == "allow" and action.get("apply_on_allow"):
                a = dict(action["apply_on_allow"])
                apply_updates(cwd, [a], tool_use, tool_result, ask_permission)
            else:
                tool_result(tid, "permission denied", True)
            continue
        if kind == "delegate":
            # Субагентские вызовы: два изолированных сабагента без записи файлов.
            for n, task in enumerate(action.get("tasks", [])):
                sub_id = "tu-sub-%d" % (n + 1)
                tool_use(sub_id, action.get("tool", "Task"), {"description": task, "prompt": task})
                tool_result(sub_id, "готово: " + task, False)
            continue
