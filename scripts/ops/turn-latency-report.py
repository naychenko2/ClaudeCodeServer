# coding: utf-8
"""Замер задержек хода: агрегаты по паспортам ходов и CLI-транскриптам.

Read-only анализатор: читает входы, пишет один отчёт по явному пути. Ничего не
меняет, в сеть не ходит, общих сторов и таймеров не держит.

Метрики (шесть обязательных плюс парное время старта):
  * promptAssemblyMs        — паспорт хода;
  * spawnToInitMs           — паспорт, только Spawned=true и non-null;
  * firstContentMs          — паспорт;
  * RecallMemoryMs          — паспорт (поле CP-M1), null не превращается в 0;
  * toolResultToNextApiMs   — CLI-транскрипт: tool_result -> следующий API-запрос;
  * apiRequestToFirstAssistantBlockMs — CLI-транскрипт: запрос -> первый блок ответа;
  * pairedStartupMs         — сумма трёх фаз старта ОДНОГО хода, только когда все три
                              известны (не складывать медианы разных ходов).

Правила, заложенные намеренно:
  * null (поле нет/не замерено) и 0 (настоящий замер) различаются; у каждой метрики
    свой счётчик missing;
  * ошибки и неразобранные строки не выбрасываются молча — идут в coverage;
  * в отчёт попадают только агрегаты: ни sessionId, ни путей, ни имён владельцев;
  * повторный прогон на тех же входах даёт побайтово тот же результат.

Межшаговые фазы считаются по тем же CLI-транскриптам и тому же алгоритму, что в
аудите от 27.11.2026: только основной агент (isSidechain != true), одна попытка на
запрос — та, у которой есть ответ (дедуп по requestDigest), а пауза шага берётся лишь между tool_result и
СЛЕДУЮЩИМ api-request этого же шага — без реплики человека и без assistant между ними.
"""

import argparse
import hashlib
import json
import os
import re
import sys
from collections import defaultdict, Counter
from datetime import datetime, timedelta, timezone

SCHEMA = "turn-latency-report/1"

PASSPORT_METRICS = [
    "promptAssemblyMs",
    "spawnToInitMs",
    "firstContentMs",
    "RecallMemoryMs",
    "pairedStartupMs",
]
TRANSCRIPT_METRICS = [
    "toolResultToNextApiMs",
    "apiRequestToFirstAssistantBlockMs",
]
ALL_METRICS = PASSPORT_METRICS + TRANSCRIPT_METRICS

SMALL_SAMPLE = 10


# ---------------------------------------------------------------- утилиты

def parse_args(argv=None):
    p = argparse.ArgumentParser(
        description="Агрегаты задержек хода по паспортам и CLI-транскриптам (read-only).")
    p.add_argument("--passports", action="append", default=[],
                   help="Каталог с turn-runs-*.jsonl (можно несколько раз)")
    p.add_argument("--transcripts", action="append", default=[],
                   help="Корень CLI-профилей с projects/**/*.jsonl (можно несколько раз)")
    p.add_argument("--data-root", default=None,
                   help="Каталог data (sessions.json/projects.json/personas.json) для атрибуции групп")
    p.add_argument("--since", required=True, help="Начало окна, YYYY-MM-DD (UTC, включительно)")
    p.add_argument("--until", required=True, help="Конец окна, YYYY-MM-DD (UTC, включительно)")
    p.add_argument("--commit", default=None, help="Коммит кода CCS для шапки отчёта (атрибутика сборки, не измеренный признак)")
    p.add_argument("--meta", default=None, help="JSON с полями commit/note для шапки; --commit важнее")
    p.add_argument("--format", choices=["json", "md"], default="json")
    p.add_argument("--out", default=None, help="Файл отчёта; без него — stdout")
    return p.parse_args(argv)


def parse_iso_ms(value):
    """ISO-время в миллисекундах epoch (UTC). Naive-время считаем UTC."""
    if not isinstance(value, str) or not value.strip():
        return None
    s = value.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp() * 1000.0


def day_bounds(since, until):
    """Границы окна: [since 00:00 UTC, until+1 день 00:00 UTC)."""
    start = datetime.strptime(since, "%Y-%m-%d").replace(tzinfo=timezone.utc)
    end = datetime.strptime(until, "%Y-%m-%d").replace(tzinfo=timezone.utc) + timedelta(days=1)
    return start.timestamp() * 1000.0, end.timestamp() * 1000.0


def percentile(values, p):
    """Линейная интерполяция, как numpy.percentile. Пусто → None."""
    if not values:
        return None
    s = sorted(values)
    k = (len(s) - 1) * p
    lo = int(k)
    hi = min(lo + 1, len(s) - 1)
    return s[lo] + (s[hi] - s[lo]) * (k - lo)


def round_ms(value):
    if value is None:
        return None
    return round(value, 1)


def metric_block(values, population, extra_missing=None):
    """n / p50 / p90 / missing по одному набору значений.

    missing = population - n; значения null в набор не попадают и считаются missing,
    нули остаются нулями.
    """
    values = [v for v in values if v is not None]
    res = {
        "population": population,
        "n": len(values),
        "missing": max(population - len(values), 0),
        "p50": round_ms(percentile(values, 0.5)),
        "p90": round_ms(percentile(values, 0.9)),
        "small_sample": len(values) < SMALL_SAMPLE,
    }
    if extra_missing:
        res["missing_reasons"] = dict(sorted(extra_missing.items()))
    return res


def sha12(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:12]


def _load_json(path):
    try:
        with open(path, encoding="utf-8-sig") as f:
            return json.load(f)
    except Exception:
        return None


def _as_list(data):
    if isinstance(data, list):
        return data
    if isinstance(data, dict):
        for key in ("items", "Items", "users", "Users"):
            if isinstance(data.get(key), list):
                return data[key]
        return list(data.values())
    return []


# ---------------------------------------------------------------- справочники

class Directory:
    """Атрибуция хода по sessions/projects/personas. Пусто → unknown, без догадок."""

    def __init__(self, data_root):
        self.session_by_id = {}
        self.sessions_by_csid = defaultdict(list)
        self.project_device = {}
        self.persona_light = {}
        if not data_root:
            return
        for s in _as_list(_load_json(os.path.join(data_root, "sessions.json"))):
            if not isinstance(s, dict):
                continue
            sid = s.get("Id") or s.get("id")
            if sid:
                self.session_by_id[sid] = s
            csid = s.get("ClaudeSessionId") or s.get("claudeSessionId")
            if csid:
                self.sessions_by_csid[csid].append(s)
        for pr in _as_list(_load_json(os.path.join(data_root, "projects.json"))):
            if not isinstance(pr, dict):
                continue
            pid = pr.get("Id") or pr.get("id")
            if pid:
                self.project_device[pid] = pr.get("DeviceId") or pr.get("deviceId")
        for pe in _as_list(_load_json(os.path.join(data_root, "personas.json"))):
            if not isinstance(pe, dict):
                continue
            peid = pe.get("Id") or pe.get("id")
            if peid:
                light = pe.get("LightContext")
                if light is None:
                    light = pe.get("lightContext")
                self.persona_light[peid] = light

    def route_of(self, session):
        if not session:
            return "unknown"
        pid = session.get("ProjectId") or session.get("projectId")
        if not pid:
            return "unknown"
        device = self.project_device.get(pid, "__absent__")
        if device == "__absent__":
            return "unknown"
        return "local-device" if device else "server"

    @staticmethod
    def actor_of(session):
        if not session:
            return "unknown"
        origin = session.get("Origin") or session.get("origin")
        task_exec = session.get("TaskExecution")
        if task_exec is None:
            task_exec = session.get("taskExecution")
        if origin == "Task" or task_exec:
            return "executor"
        if origin == "Automation":
            return "background"
        if origin == "Manual":
            return "manual"
        return "unknown"

    def light_profile_of(self, session):
        if not session:
            return "unknown"
        peid = session.get("PersonaId") or session.get("personaId")
        if not peid:
            return "unknown"
        light = self.persona_light.get(peid, "__absent__")
        if light == "__absent__":
            return "unknown"
        # light/full — признак LightContext персоны: светлый профиль против полного.
        return "light" if light else "full"

    def attributes_for_session(self, session):
        return {
            "route": self.route_of(session),
            "actor": self.actor_of(session),
            "light_profile": self.light_profile_of(session),
        }

    def attributes_for_csid(self, csid):
        """Атрибуты по CLI-сессии: однозначное значение или unknown."""
        sessions = self.sessions_by_csid.get(csid) or []
        out = {}
        for key in ("route", "actor", "light_profile"):
            values = {self.attributes_for_session(s)[key] for s in sessions}
            out[key] = values.pop() if len(values) == 1 else "unknown"
        return out


# ---------------------------------------------------------------- паспорта ходов

def read_passports(dirs, start_ms, end_ms, directory):
    """Записи паспортов в окне + счётчики покрытия."""
    records = []
    cov = {
        "files": 0,
        "lines": 0,
        "unparsed": 0,
        "out_of_window": 0,
        "no_started_at": 0,
    }
    seen = set()
    for root in dirs:
        if not os.path.isdir(root):
            continue
        for name in sorted(os.listdir(root)):
            if not (name.startswith("turn-runs-") and name.endswith(".jsonl")):
                continue
            path = os.path.join(root, name)
            cov["files"] += 1
            with open(path, encoding="utf-8", errors="replace") as f:
                for line in f:
                    line = line.strip()
                    if not line:
                        continue
                    cov["lines"] += 1
                    try:
                        d = json.loads(line)
                    except Exception:
                        cov["unparsed"] += 1
                        continue
                    if not isinstance(d, dict):
                        cov["unparsed"] += 1
                        continue
                    started = parse_iso_ms(d.get("startedAt"))
                    if started is None:
                        cov["no_started_at"] += 1
                        continue
                    if not (start_ms <= started < end_ms):
                        cov["out_of_window"] += 1
                        continue
                    sid = d.get("sessionId")
                    if sid:
                        # Ход уникален парой (сессия, начало): один паспорт может попасть
                        # в два файла при ротации, но у сессии много ходов — по sessionId
                        # дедупить нельзя, иначе от сессии останется первый ход.
                        key = (sid, started)
                        if key in seen:
                            continue
                        seen.add(key)
                    records.append(_passport_row(d, started, directory))
    return records, cov


def _int_or_none(value):
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return int(value)
    return None


def _passport_row(d, started_ms, directory):
    session = directory.session_by_id.get(d.get("sessionId"))
    attrs = directory.attributes_for_session(session)
    spawned = d.get("spawned")
    spawned = bool(spawned) if spawned is not None else None
    substitutions = _int_or_none(d.get("substitutions")) or 0
    egress_retries = _int_or_none(d.get("egressRetries")) or 0
    attempts = _int_or_none(d.get("attempts")) or 0
    prompt = _int_or_none(d.get("promptAssemblyMs"))
    spawn = _int_or_none(d.get("spawnToInitMs"))
    content = _int_or_none(d.get("firstContentMs"))
    recall = _int_or_none(d.get("recallMemoryMs"))
    paired = None
    if prompt is not None and spawn is not None and content is not None:
        paired = prompt + spawn + content
    return {
        # Внутренняя связка с транскриптом; в отчёт не выводится и чистится после связки.
        "_session_id": d.get("sessionId"),
        "started_ms": started_ms,
        "date": datetime.fromtimestamp(started_ms / 1000.0, tz=timezone.utc).strftime("%Y-%m-%d"),
        "provider": d.get("startProvider") or "unknown",
        "model": d.get("startModel") or "unknown",
        "outcome": d.get("outcome") or "unknown",
        "attempts": attempts,
        "fallback": "yes" if (substitutions > 0 or egress_retries > 0 or attempts > 1) else "no",
        "spawned": spawned,
        "mcp_server_count": _int_or_none(d.get("mcpServerCount")),
        "route": attrs["route"],
        "actor": attrs["actor"],
        "light_profile": attrs["light_profile"],
        "cli_version": "unknown",
        "values": {
            "promptAssemblyMs": prompt,
            "spawnToInitMs": spawn,
            "firstContentMs": content,
            "RecallMemoryMs": recall,
            "pairedStartupMs": paired,
        },
    }


def mcp_bucket(count):
    if count is None:
        return "unknown"
    if count <= 5:
        return "0-5"
    if count <= 10:
        return "6-10"
    if count <= 15:
        return "11-15"
    return "16+"


# ---------------------------------------------------------------- транскрипты

def _iter_transcript_files(roots):
    for root in roots:
        if not os.path.isdir(root):
            continue
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames.sort()
            for name in sorted(filenames):
                if name.endswith(".jsonl"):
                    yield os.path.join(dirpath, name)


def read_transcripts(roots, start_ms, end_ms, directory, file_mtime_from_ms):
    """Межшаговые фазы по CLI-транскриптам в окне.

    Файл читается, если его mtime не старше начала окна: транскрипты дописываются,
    а перечитывать 48 тысяч архивных файлов ради нуля смысла нет.
    """
    sessions = []
    cov = {
        "files_seen": 0,
        "files_read": 0,
        "files_skipped_by_mtime": 0,
        "files_unreadable": 0,
        "unparsed_lines": 0,
        "sidechain_records_skipped": 0,
        "requests_total": 0,
        "requests_out_of_window": 0,
        "requests_duplicate_attempt": 0,
        "requests_without_answer": 0,
        "step_no_previous_tool_result": 0,
        "step_blocked_by_human": 0,
        "step_blocked_by_assistant": 0,
        "step_blocked_by_request": 0,
    }
    for path in _iter_transcript_files(roots):
        cov["files_seen"] += 1
        try:
            if os.path.getmtime(path) * 1000.0 < file_mtime_from_ms:
                cov["files_skipped_by_mtime"] += 1
                continue
        except OSError:
            cov["files_unreadable"] += 1
            continue
        try:
            parsed = _parse_transcript_file(path, start_ms, end_ms, cov)
        except OSError:
            cov["files_unreadable"] += 1
            continue
        if parsed is None:
            continue
        cov["files_read"] += 1
        cov["requests_total"] += parsed["requests_in_window"]
        sessions.append(parsed)
    for row in sessions:
        attrs = directory.attributes_for_csid(row["csid"])
        row.update({k: v for k, v in attrs.items()})
    return sessions, cov


def _parse_transcript_file(path, start_ms, end_ms, cov):
    """Одна CLI-сессия: запросы, ответы, паузы шага. None — в файле нет запросов."""
    requests = []      # (ts_ms, id, digest, model, cli_version)
    assistants = defaultdict(list)  # requestRef -> [ts_ms]
    events = []        # (ts_ms, kind, payload): req | assistant | tool_result | human
    shapes = []        # (ts_ms, shapeHash, model, cli_version, servers, n_tools)
    csid = os.path.splitext(os.path.basename(path))[0]

    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            # Быстрый отсев: интересны только четыре типа записей (api-request и его shape).
            if ('"api-request' not in line and '"assistant"' not in line
                    and '"tool_result"' not in line and '"type":"user"' not in line):
                continue
            try:
                d = json.loads(line)
            except Exception:
                cov["unparsed_lines"] += 1
                continue
            if not isinstance(d, dict):
                cov["unparsed_lines"] += 1
                continue
            kind = d.get("type")
            if kind == "api-request":
                ts = parse_iso_ms(d.get("timestamp"))
                if ts is None:
                    continue
                params = d.get("params") or {}
                requests.append((ts, d.get("id"), d.get("requestDigest"),
                                 params.get("model") or "unknown", d.get("version") or "unknown"))
                events.append((ts, "req", {"id": d.get("id"), "digest": d.get("requestDigest")}))
                continue
            if kind == "api-request-shape":
                ts = parse_iso_ms(d.get("timestamp"))
                if ts is None:
                    continue
                shape = d.get("shape") or {}
                servers = sorted(_mcp_servers_from_tools(shape.get("tools") or []))
                shapes.append((ts, d.get("shapeHash"), d.get("version") or "unknown", servers))
                continue
            if d.get("isSidechain"):
                cov["sidechain_records_skipped"] += 1
                continue
            ts = parse_iso_ms(d.get("timestamp"))
            if ts is None:
                continue
            if kind == "assistant":
                ref = d.get("requestRef")
                if ref:
                    assistants[ref].append(ts)
                events.append((ts, "assistant", None))
            elif kind == "user":
                message = d.get("message") or {}
                content = message.get("content")
                is_tool_result = isinstance(content, list) and any(
                    isinstance(x, dict) and x.get("type") == "tool_result" for x in content)
                events.append((ts, "tool_result" if is_tool_result else "human", None))

    if not requests:
        return None

    events.sort(key=lambda e: e[0])
    latencies = []
    step_pauses = []
    local = {
        "requests_in_window": 0,
        "duplicate": 0,
        "without_answer": 0,
        "no_previous": 0,
        "blocked_by_human": 0,
        "blocked_by_assistant": 0,
        "blocked_by_request": 0,
    }
    # Дедуп попыток одного запроса (одинаковый requestDigest): ретрай того же запроса
    # не должен терять измерение (ревью M2): из нескольких попыток оставляем ту, у
    # которой есть ответ; если у обеих есть или ни у одной — первую. Отброшенные идут
    # в coverage как duplicate_attempt.
    best_attempt = {}
    for idx, (ts, kind, payload) in enumerate(events):
        if kind != "req" or not (start_ms <= ts < end_ms):
            continue
        key = payload.get("digest") or payload.get("id")
        if key in best_attempt:
            first_idx = best_attempt[key]
            if (events[first_idx][2].get("id") not in assistants
                    and payload.get("id") in assistants):
                best_attempt[key] = idx  # первая без ответа, эта с ответом
            continue
        best_attempt[key] = idx

    for idx, (ts, kind, payload) in enumerate(events):
        if kind != "req":
            continue
        if not (start_ms <= ts < end_ms):
            cov["requests_out_of_window"] += 1
            continue
        local["requests_in_window"] += 1
        key = payload.get("digest") or payload.get("id")
        if best_attempt.get(key) != idx:
            local["duplicate"] += 1
            continue

        ref = payload.get("id")
        if ref in assistants:
            latencies.append(min(assistants[ref]) - ts)
        else:
            local["without_answer"] += 1

        # Пауза шага: ближайший предыдущий tool_result, если между ним и запросом
        # нет ни реплики человека, ни assistant, ни другого api-request (иначе это
        # уже другой шаг или ход: запрос без ответа мог начать новый шаг).
        j = idx - 1
        found = None
        blocked = None
        while j >= 0:
            prev_kind = events[j][1]
            if prev_kind == "tool_result":
                found = events[j][0]
                break
            if prev_kind in ("human", "assistant", "req"):
                blocked = prev_kind
                break
            j -= 1
        if blocked == "human":
            local["blocked_by_human"] += 1
        elif blocked == "assistant":
            local["blocked_by_assistant"] += 1
        elif blocked == "req":
            local["blocked_by_request"] += 1
        elif found is None:
            local["no_previous"] += 1
        else:
            step_pauses.append(ts - found)

    counters_to_cov = {
        "duplicate": "requests_duplicate_attempt",
        "without_answer": "requests_without_answer",
        "no_previous": "step_no_previous_tool_result",
        "blocked_by_human": "step_blocked_by_human",
        "blocked_by_assistant": "step_blocked_by_assistant",
        "blocked_by_request": "step_blocked_by_request",
    }
    for name, cov_key in counters_to_cov.items():
        cov[cov_key] += local[name]

    if local["requests_in_window"] == 0:
        return None

    cli_versions = Counter(r[4] for r in requests if start_ms <= r[0] < end_ms)
    models = Counter(r[3] for r in requests if start_ms <= r[0] < end_ms)
    shape = shapes[-1][1] if shapes else None
    servers = shapes[-1][3] if shapes else []
    return {
        "csid": csid,
        "cli_version": cli_versions.most_common(1)[0][0] if cli_versions else "unknown",
        "model": models.most_common(1)[0][0] if models else "unknown",
        "provider": "unknown",
        "mcp_fingerprint": shape if shape else "unknown",
        "mcp_server_count": len(servers) if shape else None,
        "mcp_profile": ",".join(servers) if servers else ("no-mcp" if shape else "unknown"),
        "requests_in_window": local["requests_in_window"],
        "counters": local,
        "route": "unknown",
        "actor": "unknown",
        "light_profile": "unknown",
        "values": {
            "toolResultToNextApiMs": step_pauses,
            "apiRequestToFirstAssistantBlockMs": latencies,
        },
    }


def _mcp_servers_from_tools(tools):
    """Имена mcp__<server>__<tool> → множество серверов профиля."""
    out = set()
    for tool in tools:
        if not isinstance(tool, dict):
            continue
        name = tool.get("name") or ""
        if not name.startswith("mcp__"):
            continue
        rest = name[len("mcp__"):]
        parts = rest.split("__", 1)
        if parts and parts[0]:
            out.add(parts[0])
    return out


# ---------------------------------------------------------------- агрегация

def summarize_passports(records):
    population = len(records)
    spawned_true = [r for r in records if r["spawned"] is True]
    spawned_false = sum(1 for r in records if r["spawned"] is False)
    spawned_unknown = sum(1 for r in records if r["spawned"] is None)

    def values(name, source):
        return [r["values"][name] for r in source]

    return {
        "promptAssemblyMs": metric_block(values("promptAssemblyMs", records), population),
        "spawnToInitMs": dict(
            metric_block(values("spawnToInitMs", spawned_true), len(spawned_true)),
            not_applicable_not_spawned=spawned_false,
            spawned_unknown=spawned_unknown,
        ),
        "firstContentMs": metric_block(values("firstContentMs", records), population),
        "RecallMemoryMs": metric_block(values("RecallMemoryMs", records), population),
        "pairedStartupMs": metric_block(values("pairedStartupMs", records), population),
    }


def summarize_transcripts(sessions, cov):
    lat = []
    step = []
    for s in sessions:
        lat.extend(s["values"]["apiRequestToFirstAssistantBlockMs"])
        step.extend(s["values"]["toolResultToNextApiMs"])
    population = cov["requests_total"]
    step_population = population - cov["step_no_previous_tool_result"]
    return {
        "toolResultToNextApiMs": dict(
            metric_block(step, step_population),
            missing_reasons={
                "no_previous_tool_result": cov["step_no_previous_tool_result"],
                "blocked_by_human": cov["step_blocked_by_human"],
                "blocked_by_assistant": cov["step_blocked_by_assistant"],
                "blocked_by_another_request": cov["step_blocked_by_request"],
                "duplicate_attempt": cov["requests_duplicate_attempt"],
                "out_of_window": cov["requests_out_of_window"],
            },
        ),
        "apiRequestToFirstAssistantBlockMs": dict(
            metric_block(lat, population),
            missing_reasons={
                "without_answer": cov["requests_without_answer"],
                "duplicate_attempt": cov["requests_duplicate_attempt"],
                "out_of_window": cov["requests_out_of_window"],
            },
        ),
    }


def passport_dimensions(record):
    provider_model = f"{record['provider']}/{record['model']}"
    cli_version = record["cli_version"]
    return {
        "date": record["date"],
        "provider_model": provider_model,
        "cli_version": cli_version,
        "mcp_count_bucket": mcp_bucket(record["mcp_server_count"]),
        "route": record["route"],
        "light_profile": record["light_profile"],
        "actor": record["actor"],
        "spawned": "true" if record["spawned"] else ("false" if record["spawned"] is False else "unknown"),
        "attempts": "1" if record["attempts"] == 1 else (">1" if record["attempts"] > 1 else "unknown"),
        "fallback": record["fallback"],
        "outcome": record["outcome"],
    }


def transcript_dimensions(session):
    return {
        "cli_version": session["cli_version"],
        "provider_model": f"{session['provider']}/{session['model']}",
        "mcp_fingerprint": session["mcp_fingerprint"],
        "mcp_count_bucket": mcp_bucket(session["mcp_server_count"]),
        "mcp_profile": session["mcp_profile"],
        "route": session["route"],
        "light_profile": session["light_profile"],
        "actor": session["actor"],
    }


PASSPORT_DIMENSION_ORDER = [
    "date", "provider_model", "cli_version", "mcp_count_bucket", "route",
    "light_profile", "actor", "spawned", "attempts", "fallback", "outcome",
]

TRANSCRIPT_DIMENSION_ORDER = [
    "cli_version", "provider_model", "mcp_fingerprint", "mcp_count_bucket",
    "mcp_profile", "route", "light_profile", "actor",
]

# Подписи размерностей для md-заголовков: light_profile — это признак LightContext
# персоны, а не измеренный признак «медиа»-нагрузки (ревью M4).
DIMENSION_TITLES = {
    "light_profile": "light_profile (признак LightContext персоны — не «медиа»-нагрузка)",
}


def group_passports(records):
    dims = PASSPORT_DIMENSION_ORDER
    buckets = {d: defaultdict(list) for d in dims}
    for r in records:
        key = passport_dimensions(r)
        for d in dims:
            buckets[d][key[d]].append(r)
    result = {}
    for d in dims:
        rows = []
        for value in sorted(buckets[d].keys()):
            items = buckets[d][value]
            rows.append({
                "value": value,
                "records": len(items),
                "metrics": summarize_passports(items),
                "small_sample": len(items) < SMALL_SAMPLE,
            })
        result[d] = rows
    return result


def group_transcripts(sessions, cov):
    dims = TRANSCRIPT_DIMENSION_ORDER
    buckets = {d: defaultdict(list) for d in dims}
    for s in sessions:
        key = transcript_dimensions(s)
        for d in dims:
            buckets[d][key[d]].append(s)
    result = {}
    for d in dims:
        rows = []
        for value in sorted(buckets[d].keys()):
            items = buckets[d][value]
            # Пропуски считаются по записям самой группы, а не глобально.
            sub_cov = {
                "requests_total": sum(s["requests_in_window"] for s in items),
                "requests_out_of_window": 0,
                "requests_duplicate_attempt": sum(s["counters"]["duplicate"] for s in items),
                "requests_without_answer": sum(s["counters"]["without_answer"] for s in items),
                "step_no_previous_tool_result": sum(s["counters"]["no_previous"] for s in items),
                "step_blocked_by_human": sum(s["counters"]["blocked_by_human"] for s in items),
                "step_blocked_by_assistant": sum(s["counters"]["blocked_by_assistant"] for s in items),
                "step_blocked_by_request": sum(s["counters"]["blocked_by_request"] for s in items),
            }
            rows.append({
                "value": value,
                "sessions": len(items),
                "requests": sub_cov["requests_total"],
                "metrics": summarize_transcripts(items, sub_cov),
                "small_sample": sub_cov["requests_total"] < SMALL_SAMPLE,
            })
        result[d] = rows
    return result


def outcome_block(records):
    counts = Counter(r["outcome"] for r in records)
    total = sum(counts.values())
    rows = []
    for name in sorted(counts):
        rows.append({
            "outcome": name,
            "records": counts[name],
            "share": round(counts[name] / total, 4) if total else None,
        })
    return rows


# ---------------------------------------------------------------- рендер

def build_report(args):
    start_ms, end_ms = day_bounds(args.since, args.until)
    commit = args.commit
    note = None
    if args.meta:
        meta = _load_json(args.meta) or {}
        if not commit:
            commit = meta.get("commit")
        note = meta.get("note")
    directory = Directory(args.data_root)

    passports, passport_cov = read_passports(args.passports, start_ms, end_ms, directory)
    transcripts, transcript_cov = read_transcripts(
        args.transcripts, start_ms, end_ms, directory, start_ms)

    # Версия CLI для паспорта — по его сессии. Связка есть не всегда: чистится sessions.json.
    by_csid_versions = {s["csid"]: s["cli_version"] for s in transcripts}
    linked = 0
    for record in passports:
        session = directory.session_by_id.get(record.get("_session_id"))
        if session:
            csid = session.get("ClaudeSessionId")
            version = by_csid_versions.get(csid)
            if version:
                record["cli_version"] = version
                linked += 1
    # Внутренняя связка больше не нужна — из записей её убираем, чтобы не просочилась в отчёт.
    for record in passports:
        record.pop("_session_id", None)

    report = {
        "schema": SCHEMA,
        "window": {"since": args.since, "until": args.until, "timezone": "UTC"},
        "build": {"commit": commit or "unknown"},
        "coverage": {
            "passports": dict(
                passport_cov,
                in_window=len(passports),
                linked_to_transcript=linked,
            ),
            "transcripts": dict(
                transcript_cov,
                sessions_in_window=len(transcripts),
            ),
        },
        "metrics_passports": summarize_passports(passports),
        "metrics_transcripts": summarize_transcripts(transcripts, transcript_cov),
        "groups_passports": group_passports(passports),
        "groups_transcripts": group_transcripts(transcripts, transcript_cov),
        "outcomes": outcome_block(passports),
        "notes": [],
    }
    if note:
        report["notes"].append(note)
    if not passports:
        report["notes"].append("паспорта ходов в окне не найдены — метрики паспортов не измерены")
    if not transcripts:
        report["notes"].append("CLI-транскрипты в окне не найдены — межшаговые фазы не измерены")
    if passports and all(m["n"] == 0 for m in summarize_passports(passports).values()):
        report["notes"].append("во всех паспортах фазы пусты")
    return report


def render_json(report):
    return json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True) + "\n"


def _fmt(value):
    if value is None:
        return "—"
    if isinstance(value, float):
        return f"{value:.1f}"
    return str(value)


def _metric_table(metrics, names):
    lines = [
        "| Метрика | population | n | missing | p50, мс | p90, мс |",
        "|---|---:|---:|---:|---:|---:|",
    ]
    for name in names:
        m = metrics[name]
        lines.append(
            f"| `{name}` | {m['population']} | {m['n']} | {m['missing']} | "
            f"{_fmt(m['p50'])} | {_fmt(m['p90'])} |")
    return lines


def render_md(report):
    """Markdown-отчёт. Детерминирован: ни времени генерации, ни путей."""
    out = []
    w = report["window"]
    out.append(f"# Замер задержек хода — {w['since']}..{w['until']} (UTC)")
    out.append("")
    out.append(f"Коммит: `{report['build']['commit']}` (из мета прогона, не измеренный признак). "
               f"Схема отчёта: `{report['schema']}`.")
    out.append("")
    out.append("Только агрегаты: ни идентификаторов чатов, ни путей, ни имён владельцев.")
    out.append("")
    out.append("## Покрытие входа")
    out.append("")
    pc = report["coverage"]["passports"]
    tc = report["coverage"]["transcripts"]
    out.append("| Вход | Значение |")
    out.append("|---|---:|")
    out.append(f"| файлов паспортов | {pc['files']} |")
    out.append(f"| строк паспортов | {pc['lines']} |")
    out.append(f"| неразобранных строк | {pc['unparsed']} |")
    out.append(f"| вне окна | {pc['out_of_window']} |")
    out.append(f"| паспортов в окне | {pc['in_window']} |")
    out.append(f"| паспортов со связкой к транскрипту | {pc['linked_to_transcript']} |")
    out.append(f"| файлов транскриптов просмотрено | {tc['files_seen']} |")
    out.append(f"| файлов прочитано | {tc['files_read']} |")
    out.append(f"| пропущено по mtime | {tc['files_skipped_by_mtime']} |")
    out.append(f"| CLI-сессий в окне | {tc['sessions_in_window']} |")
    out.append(f"| API-запросов в окне | {tc['requests_total']} |")
    out.append(f"| дублей попытки (дедуп по requestDigest) | {tc['requests_duplicate_attempt']} |")
    out.append(f"| запросов без ответа | {tc['requests_without_answer']} |")
    out.append(f"| пауз шага без предыдущего tool_result | {tc['step_no_previous_tool_result']} |")
    out.append(f"| пауз шага через реплику человека | {tc['step_blocked_by_human']} |")
    out.append(f"| пауз шага через assistant | {tc['step_blocked_by_assistant']} |")
    out.append(f"| пауз шага через другой API-запрос | {tc['step_blocked_by_request']} |")
    out.append(f"| записей сабагентов (isSidechain) отброшено | {tc['sidechain_records_skipped']} |")
    out.append(f"| неразобранных строк транскриптов | {tc['unparsed_lines']} |")
    out.append("")
    out.append("## Паспорта ходов")
    out.append("")
    out.extend(_metric_table(report["metrics_passports"], PASSPORT_METRICS))
    spawn = report["metrics_passports"]["spawnToInitMs"]
    out.append("")
    out.append(f"`spawnToInitMs` — population только `Spawned=true`: не спавнилось "
               f"{spawn.get('not_applicable_not_spawned', 0)}, признак спавна неизвестен "
               f"{spawn.get('spawned_unknown', 0)}. null не считается нулём.")
    out.append("")
    out.append("## Межшаговые фазы (CLI-транскрипты)")
    out.append("")
    out.extend(_metric_table(report["metrics_transcripts"], TRANSCRIPT_METRICS))
    out.append("")
    out.append("## Исходы ходов")
    out.append("")
    out.append("| Outcome | Паспортов | Доля |")
    out.append("|---|---:|---:|")
    for row in report["outcomes"]:
        out.append(f"| `{row['outcome']}` | {row['records']} | {_fmt(row['share'])} |")
    out.append("")
    out.append("## Группы паспортов")
    out.append("")
    for dim in PASSPORT_DIMENSION_ORDER:
        rows = report["groups_passports"].get(dim) or []
        if not rows:
            continue
        out.append(f"### {DIMENSION_TITLES.get(dim, dim)}")
        out.append("")
        out.append("| Значение | Ходов | prompt p50 | prompt p90 | spawn p50 | spawn p90 "
                   "| content p50 | recall p50 | recall n | missing spawn | n<10 |")
        out.append("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|:--:|")
        for row in rows:
            m = row["metrics"]
            out.append(
                f"| `{row['value']}` | {row['records']} | "
                f"{_fmt(m['promptAssemblyMs']['p50'])} | {_fmt(m['promptAssemblyMs']['p90'])} | "
                f"{_fmt(m['spawnToInitMs']['p50'])} | {_fmt(m['spawnToInitMs']['p90'])} | "
                f"{_fmt(m['firstContentMs']['p50'])} | {_fmt(m['RecallMemoryMs']['p50'])} | "
                f"{m['RecallMemoryMs']['n']} | {m['spawnToInitMs']['missing']} | "
                f"{'да' if row['small_sample'] else ''} |")
        out.append("")
    out.append("## Группы транскриптов")
    out.append("")
    for dim in TRANSCRIPT_DIMENSION_ORDER:
        rows = report["groups_transcripts"].get(dim) or []
        if not rows:
            continue
        out.append(f"### {DIMENSION_TITLES.get(dim, dim)}")
        out.append("")
        out.append("| Значение | Запросов | step p50 | step p90 | api p50 | api p90 | n<10 |")
        out.append("|---|---:|---:|---:|---:|---:|:--:|")
        for row in rows:
            m = row["metrics"]
            out.append(
                f"| `{row['value']}` | {row['requests']} | "
                f"{_fmt(m['toolResultToNextApiMs']['p50'])} | "
                f"{_fmt(m['toolResultToNextApiMs']['p90'])} | "
                f"{_fmt(m['apiRequestToFirstAssistantBlockMs']['p50'])} | "
                f"{_fmt(m['apiRequestToFirstAssistantBlockMs']['p90'])} | "
                f"{'да' if row['small_sample'] else ''} |")
        out.append("")
    if report["notes"]:
        out.append("## Примечания")
        out.append("")
        for note in report["notes"]:
            out.append(f"- {note}")
        out.append("")
    return "\n".join(out).rstrip("\n") + "\n"


# ---------------------------------------------------------------- точка входа

def main(argv=None):
    args = parse_args(argv)
    if not args.passports and not args.transcripts:
        print("нужен хотя бы один вход: --passports и/или --transcripts", file=sys.stderr)
        return 2
    report = build_report(args)
    text = render_json(report) if args.format == "json" else render_md(report)
    if args.out:
        with open(args.out, "w", encoding="utf-8", newline="\n") as f:
            f.write(text)
    else:
        sys.stdout.write(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
