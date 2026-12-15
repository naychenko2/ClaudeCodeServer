#!/usr/bin/env python3
# Двойник сервера OpenCode V2 для тестов H6X: HTTP-API + SSE-поток событий тега v2.5.1,
# исполняет план сценария на реальном корне и ходит через шлюз /gw к стендовой модели.
import base64
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import twinlib as tl  # noqa: E402

cwd = os.getcwd()
plan = tl.load_plan()
password = os.environ.get("OPENCODE_PASSWORD", "")
config_dir = os.environ.get("OPENCODE_CONFIG_DIR", "")
config = {}
try:
    with open(os.path.join(config_dir, "opencode.json"), encoding="utf-8-sig") as f:
        config = json.load(f)
except OSError:
    pass
provider = ((config.get("providers") or {}).get("ccs-gw") or {})
gateway_base = ((provider.get("settings") or {}).get("baseURL")) or ""
gateway_token = ((provider.get("headers") or {}).get("X-Turn-Token")) or ""
model = config.get("model", "ccs-gw/qwen3.8-27b-video").split("/", 1)[-1]
answer = tl.build_answer(cwd, plan)
usage = plan.get("usage", {"input_tokens": 120, "output_tokens": 40, "cache_read_input_tokens": 0})
num_turns = int(plan.get("num_turns", 1))

_lock = threading.Condition()
_logs = {}       # sid -> list[(seq, type, data)]
_seq = {}
_sessions = set()
_perm_events = {}
_perm_replies = {}


def _push(sid, etype, data):
    with _lock:
        seq = _seq.get(sid, 0) + 1
        _seq[sid] = seq
        payload = dict(data)
        payload.setdefault("sessionID", sid)
        _logs.setdefault(sid, []).append((
            seq, etype,
            {"id": "evt-%s-%d" % (sid, seq), "created": int(time.time() * 1000),
             "type": etype, "durable": {"aggregateID": sid, "seq": seq, "version": 1},
             "data": payload}))
        _lock.notify_all()


def _wait_permission(rid, timeout=15):
    ev = _perm_events.setdefault(rid, threading.Event())
    ev.wait(timeout)
    return _perm_replies.get(rid, "reject")


def emit_run(sid):
    time.sleep(0.05)
    headers = {}
    if gateway_token:
        headers["X-Turn-Token"] = gateway_token
    if not plan.get("skip_gateway"):
        tl.gateway_ping(gateway_base, headers, model, suffix="/messages")
    _push(sid, "session.execution.started", {})

    def tool_use(tid, name, inp):
        _push(sid, "session.tool.input.started", {"id": tid, "name": name, "input": inp})

    def tool_result(tid, content, is_error):
        if is_error:
            _push(sid, "session.tool.failed", {"id": tid, "error": {"message": content or "error"}})
        else:
            _push(sid, "session.tool.success",
                  {"id": tid, "content": [{"type": "text", "text": content or ""}]})

    def ask_permission(tid, action):
        rid = "perm-" + tid
        _perm_events[rid] = threading.Event()
        _push(sid, "permission.asked",
              {"id": rid, "action": action.get("tool", "edit"),
               "input": {"path": action.get("path", "")}})
        reply = _wait_permission(rid)
        _push(sid, "permission.replied", {"requestID": rid, "reply": reply})
        return "allow" if reply in ("once", "always") else "deny"

    if plan.get("wait_for_steer"):
        # ВНИМАНИЕ (C-H6X канд. 7): inbox-уточнение (wait_for_steer/on_steer_actions/GET message)
        # двойник не реализует — пара midturn-clarify × opencode-v2 на двойнике помечена
        # поверхностью как документированная неподдержка (Rejected), не провал движка.
        _push(sid, "session.text.delta",
              {"delta": plan.get("question", "Уточните файл: registry.ts или contract.ts?")})
        _push(sid, "session.text.delta", {"delta": plan.get("steer_answer", "Ответ: registry.ts")})

    tl.emit_reads(cwd, plan, tool_use, tool_result)
    tl.apply_updates(cwd, plan.get("actions", []), tool_use, tool_result, ask_permission)
    for chunk in _chunks(answer):
        _push(sid, "session.text.delta", {"delta": chunk})
    _push(sid, "session.step.ended", {
        "cost": 0.0,
        "tokens": {
            "input": usage.get("input_tokens", 0),
            "output": usage.get("output_tokens", 0),
            "cache": {"read": usage.get("cache_read_input_tokens", 0), "write": 0},
        },
    })
    _push(sid, "session.execution.succeeded", {})


def _chunks(text, size=400):
    if not text:
        return [""]
    return [text[i:i + size] for i in range(0, len(text), size)]


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def _authorized(self):
        auth = self.headers.get("Authorization", "")
        if not auth.startswith("Basic "):
            return False
        try:
            raw = base64.b64decode(auth[6:]).decode("utf-8")
        except Exception:  # noqa: BLE001
            return False
        return raw.split(":", 1)[-1] == password

    def _json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _body(self):
        length = int(self.headers.get("Content-Length", "0") or "0")
        if length <= 0:
            return {}
        try:
            return json.loads(self.rfile.read(length).decode("utf-8"))
        except ValueError:
            return {}

    def do_GET(self):
        if not self._authorized():
            self._json(401, {"error": "unauthorized"})
            return
        path = self.path.split("?", 1)[0]
        if path == "/api/info":
            self._json(200, {"version": "2.5.1", "pid": os.getpid(),
                             "urls": ["http://127.0.0.1:%d" % PORT],
                             "paths": {"tmp": os.environ.get("TMPDIR", "/tmp")}})
            return
        if path == "/api/session":
            self._json(200, [])
            return
        if path.startswith("/api/session/") and path.count("/") == 3:
            sid = path.rsplit("/", 1)[-1]
            if sid in _sessions:
                self._json(200, {"id": sid})
            else:
                self._json(404, {"error": "SessionNotFoundError"})
            return
        if path == "/api/event":
            delay_ms = plan.get("event_delay_ms", 0)
            if delay_ms:
                time.sleep(float(delay_ms) / 1000.0)
            self._sse(all_sessions=True)
            return
        if path.startswith("/api/experimental/session/") and path.endswith("/log"):
            sid = path.split("/")[-2]
            self._sse_log(sid)
            return
        self._json(404, {"error": "not found"})

    def do_POST(self):
        if not self._authorized():
            self._json(401, {"error": "unauthorized"})
            return
        path = self.path.split("?", 1)[0]
        body = self._body()
        if path == "/api/session":
            sid = body.get("id") or ("ses" + os.urandom(8).hex())
            _sessions.add(sid)
            with _lock:
                _logs.setdefault(sid, [])
            self._json(200, {"id": sid})
            return
        parts = path.strip("/").split("/")
        if len(parts) == 4 and parts[:2] == ["api", "session"] and parts[3] == "prompt":
            sid = parts[2]
            _sessions.add(sid)
            threading.Thread(target=emit_run, args=(sid,), daemon=True).start()
            self._json(200, {"accepted": True})
            return
        if len(parts) == 6 and parts[:2] == ["api", "session"] and parts[3] == "permission" \
                and parts[5] == "reply":
            rid = parts[4]
            _perm_replies[rid] = body.get("decision", "reject")
            ev = _perm_events.get(rid)
            if ev:
                ev.set()
            self._json(204 if False else 200, {"ok": True})
            return
        if len(parts) == 4 and parts[:2] == ["api", "session"] and parts[3] == "interrupt":
            sid = parts[2]
            _push(sid, "session.execution.interrupted", {})
            self._json(200, {"ok": True})
            return
        self._json(404, {"error": "not found"})

    def _sse_format(self, etype, envelope):
        # Реальный сервер v2.5.1 шлёт SSE-кадры БЕЗ строки «event:» — только data: {...}
        # с типом внутри JSON (C-H6X канд. 4): двойник повторяет этот провод.
        return "data: %s\n\n" % json.dumps(envelope, ensure_ascii=False)

    def _sse(self, all_sessions=False):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        self.wfile.write(self._sse_format("server.connected",
                                          {"type": "server.connected", "data": {}}).encode("utf-8"))
        self.wfile.flush()
        # Поток /api/event volatile (как у реального сервера): события, вышедшие ДО
        # установления подписки, не переигрываются — потерянный терминал не маскируется.
        with _lock:
            sent = {sid: entries[-1][0]
                    for sid, entries in _logs.items() if entries}
        try:
            while True:
                with _lock:
                    items = []
                    for sid, entries in _logs.items():
                        last = sent.get(sid, 0)
                        for entry in entries:
                            if entry[0] > last:
                                items.append((sid, entry))
                    _lock.wait(timeout=0.5)
                for sid, (seq, etype, env) in items:
                    self.wfile.write(self._sse_format(etype, env).encode("utf-8"))
                    self.wfile.flush()
                    sent[sid] = max(sent.get(sid, 0), seq)
        except Exception:  # noqa: BLE001
            return

    def _sse_log(self, sid):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.close_connection = True
        with _lock:
            entries = list(_logs.get(sid, []))
        try:
            for _, etype, env in entries:
                self.wfile.write(self._sse_format(etype, env).encode("utf-8"))
            self.wfile.write(self._sse_format("log.synced", {"type": "log.synced", "data": {}}).encode("utf-8"))
            self.wfile.flush()
        except Exception:  # noqa: BLE001
            pass


def parse_port(argv):
    if "--port" in argv:
        idx = argv.index("--port")
        if idx + 1 < len(argv):
            return int(argv[idx + 1])
    return 0


if __name__ == "__main__":
    PORT = parse_port(sys.argv)
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    PORT = server.server_address[1]
    server.serve_forever()
