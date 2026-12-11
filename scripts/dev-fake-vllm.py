#!/usr/bin/env python3
# Дев-заглушка vLLM для проверки внешнего фасада /ext/llm и дорожки статистики
# без боевых ключей и без боевого движка (раздел «Дев-проверка без боевых ключей»
# в docs/features/local-model-external-access.md). Только стандартная библиотека.
#
# Отдаёт:
#   GET  /v1/models            — список моделей OpenAI-формата (id = --model);
#   POST /v1/messages          — SSE-поток Anthropic-формата;
#   POST /v1/chat/completions  — SSE-поток OpenAI-формата;
#   GET  /metrics              — текст Prometheus с vllm:num_requests_running
#                                и vllm:num_requests_waiting (формат, который
#                                разбирает PrometheusTextParser бэкенда).
#
# SSE-ответы держат соединение --hold-seconds секунд (по умолчанию 8): за это
# время параллельные запросы видны в блоке «Внешние запросы» панели «Ферма»
# и в поле externalActive точек статистики. Счётчик num_requests_running
# отражает число идущих запросов к заглушке прямо сейчас.
#
# Запуск:
#   python3 -I scripts/dev-fake-vllm.py --port 18099 --hold-seconds 8

import argparse
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# Общее состояние: сколько запросов сейчас держит заглушка (для /metrics).
_lock = threading.Lock()
_active = 0

MODEL = "dev-model"
HOLD_SECONDS = 8.0


def _sse(handler, event, data):
    """Один SSE-событие-блок; flush обязателен — иначе буфер копит до конца."""
    if event is None:
        handler.wfile.write(f"data: {data}\n\n".encode("utf-8"))
    else:
        handler.wfile.write(f"event: {event}\ndata: {data}\n\n".encode("utf-8"))
    handler.wfile.flush()


def _anthropic_stream(handler):
    """SSE в формате Anthropic: message_start → текстовые дельты → message_stop.

    Поток растягивается на HOLD_SECONDS: дельты идут с паузами, соединение
    держится не меньше этого времени (проверка: curl -w '%{time_total}').
    """
    now_ms = int(time.time() * 1000)
    _sse(handler, "message_start", json.dumps({
        "type": "message_start",
        "message": {
            "id": "msg_dev", "type": "message", "role": "assistant",
            "content": [], "model": MODEL,
            "usage": {"input_tokens": 8, "output_tokens": 0},
        },
    }))
    _sse(handler, "content_block_start", json.dumps({
        "type": "content_block_start", "index": 0,
        "content_block": {"type": "text", "text": ""},
    }))
    words = ["заглушка", "dev-fake-vllm", "живёт", "на", "порту", "дева"]
    deadline = time.monotonic() + HOLD_SECONDS
    # Дельты растягиваем на всё время удержания: каждая — примерно равный кусок.
    per = HOLD_SECONDS / max(len(words), 1)
    for word in words:
        target = time.monotonic() + per
        while time.monotonic() < target:
            time.sleep(0.1)
        _sse(handler, "content_block_delta", json.dumps({
            "type": "content_block_delta", "index": 0,
            "delta": {"type": "text_delta", "text": word + " "},
        }))
    while time.monotonic() < deadline:
        time.sleep(0.1)
    _sse(handler, "content_block_stop", json.dumps({
        "type": "content_block_stop", "index": 0}))
    _sse(handler, "message_delta", json.dumps({
        "type": "message_delta",
        "delta": {"stop_reason": "end_turn", "stop_sequence": None},
        "usage": {"output_tokens": len(words)},
    }))
    _sse(handler, "message_stop", json.dumps({"type": "message_stop"}))


def _openai_stream(handler):
    """SSE в формате OpenAI: чанки delta.content → finish_reason → [DONE].

    Тот же приём удержания, что у Anthropic-потока.
    """
    created = int(time.time())
    words = ["заглушка", "dev-fake-vllm", "живёт", "на", "порту", "дева"]
    deadline = time.monotonic() + HOLD_SECONDS
    per = HOLD_SECONDS / max(len(words), 1)
    for word in words:
        target = time.monotonic() + per
        while time.monotonic() < target:
            time.sleep(0.1)
        _sse(handler, None, json.dumps({
            "id": "chatcmpl-dev", "object": "chat.completion.chunk",
            "created": created, "model": MODEL,
            "choices": [{"index": 0,
                         "delta": {"content": word + " "},
                         "finish_reason": None}],
        }))
    while time.monotonic() < deadline:
        time.sleep(0.1)
    _sse(handler, None, json.dumps({
        "id": "chatcmpl-dev", "object": "chat.completion.chunk",
        "created": created, "model": MODEL,
        "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
    }))
    _sse(handler, None, "[DONE]")


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # тишина в консоль по каждому дельта-запросу
        pass

    def _send_json(self, code, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        global _active
        path = self.path.split("?", 1)[0]
        if path == "/v1/models":
            self._send_json(200, {
                "object": "list",
                "data": [{"id": MODEL, "object": "model",
                          "created": int(time.time()), "owned_by": "dev"}],
            })
        elif path == "/metrics":
            with _lock:
                running = _active
            # Формат Prometheus: # HELP / # TYPE + строка образца (имя с двоеточием —
            # так их отдаёт настоящий vLLM, и так их ждёт PrometheusTextParser).
            text = (
                "# HELP vllm:num_requests_running Requests currently being processed by vLLM.\n"
                "# TYPE vllm:num_requests_running gauge\n"
                f"vllm:num_requests_running {running}\n"
                "# HELP vllm:num_requests_waiting Requests currently waiting for a slot.\n"
                "# TYPE vllm:num_requests_waiting gauge\n"
                "vllm:num_requests_waiting 0\n"
            )
            body = text.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; version=0.0.4")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self._send_json(404, {"error": {"message": f"нет пути {path}", "type": "not_found"}})

    def do_POST(self):
        global _active
        path = self.path.split("?", 1)[0]
        if path not in ("/v1/messages", "/v1/chat/completions"):
            self._send_json(404, {"error": {"message": f"нет пути {path}", "type": "not_found"}})
            return
        # Тело читаем и отбрасываем: фасаду достаточно живого SSE-потока.
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)
        with _lock:
            _active += 1
        try:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            # Тело без Content-Length: клиент читает поток до закрытия соединения
            # (штатное поведение SSE); Connection: close заставляет хендлер закрыть сокет.
            self.send_header("Connection", "close")
            self.end_headers()
            if path == "/v1/messages":
                _anthropic_stream(self)
            else:
                _openai_stream(self)
        except (BrokenPipeError, ConnectionResetError):
            pass  # клиент оборвал поток — для заглушки это штатный исход
        finally:
            with _lock:
                _active -= 1


def main():
    global MODEL, HOLD_SECONDS
    parser = argparse.ArgumentParser(description="Дев-заглушка vLLM (только stdlib)")
    parser.add_argument("--port", type=int, default=18099)
    parser.add_argument("--hold-seconds", type=float, default=8.0,
                        help="сколько секунд держать SSE-соединение (по умолчанию 8)")
    parser.add_argument("--model", default="dev-model",
                        help="id модели в /v1/models и в ответах (по умолчанию dev-model)")
    args = parser.parse_args()
    MODEL = args.model
    HOLD_SECONDS = args.hold_seconds
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"dev-fake-vllm: http://127.0.0.1:{args.port} "
          f"(hold {HOLD_SECONDS:g} c, модель {MODEL}) — Ctrl+C для остановки")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()