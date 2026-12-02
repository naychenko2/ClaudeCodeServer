#!/usr/bin/env python3
"""W3-0a · Замер серверной части на СИНТЕТИЧЕСКОМ снимке (215 чатов проекта).

Снимок генерируется скриптом chat-perf-wave3-w3-0-snapshot.py. Боевые данные
(/srv/ccs/data) не читаются, не копируются и не пересобираются — этот скрипт к ним
не ходит вовсе.

Три группы замеров (постановка W3-0a):
  1. GET /api/projects/{pid}/sessions и GET /api/tasks/features/index?projectId={pid}
     — serverMs p50/p95, n=30, холодный (сервер перезапущен, первый запрос) и
     повторный (запросы подряд на том же сервере).
  2. Полный history-ответ против страницы after=-1&limit=100 на четырёх тяжёлых чатах:
     bytes, serverMs, ttfb (request→первый байт), request→полный ответ.
  3. RAM/GC сервера при монолитном кэше (History:ReadCacheMaxFileMiB=20) после
     прогрева четырёх тяжёлых файлов: working set (RSS) и GC heap.

serverMs берётся из серверного лога Kestrel («Request finished … - 200 … 12.3ms»),
то есть это чисто серверное время обработки; клиентские ttfb/total меряются curl'ом.

Вход (env/argv): CPW3_BASE_URL, CPW3_TOKEN, CPW3_PROJECT_ID, CPW3_DATA_DIR,
CPW3_OUT, CPW3_N, CPW3_DLL, CPW3_WORKDIR.
"""
import json
import os
import re
import subprocess
import sys
import time
import urllib.request

BASE = os.environ.get("CPW3_BASE_URL", "http://127.0.0.1:5599").rstrip("/")
TOKEN = os.environ.get("CPW3_TOKEN", "").strip()
PROJECT_ID = os.environ.get("CPW3_PROJECT_ID", "c2e3d4f5-0002-4b6c-9d0e-1f2a3b4c5d6e")
DATA_DIR = os.environ.get("CPW3_DATA_DIR", "/srv/ccs/w3-synth")
OUT = os.environ.get("CPW3_OUT", ".")
N = int(os.environ.get("CPW3_N", "30"))
# Холодный прогон можно вести частями (рестарт сервера на каждую итерацию дорог):
# CPW3_COLD_FROM/COLD_COUNT задают окно итераций, CPW3_PHASES — какие фазы выполнять.
COLD_FROM = int(os.environ.get("CPW3_COLD_FROM", "0"))
COLD_COUNT = int(os.environ.get("CPW3_COLD_COUNT", str(N)))
PHASES = [p.strip() for p in os.environ.get("CPW3_PHASES", "repeat,history,memory,cold").split(",")
          if p.strip()]
DLL = os.environ.get("CPW3_DLL", "")
WORKDIR = os.environ.get("CPW3_WORKDIR", "")
LOG = os.environ.get("CPW3_LOG", "/tmp/w3-stand.log")

def heavy_chats(top=4):
    """Топ-4 тяжёлых чатов снимка: по размеру history.json (считаем на диске)."""
    import json
    path = os.path.join(DATA_DIR, "sessions.json")
    with open(path, encoding="utf-8") as f:
        sessions = json.load(f)
    out = []
    for s in sessions:
        csid = s.get("ClaudeSessionId")
        h = os.path.join(DATA_DIR, "sessions", csid, "history.json")
        if not os.path.exists(h):
            continue
        out.append((csid, round(os.path.getsize(h) / 1048576, 1), s.get("Name") or csid))
    out.sort(key=lambda x: -x[1])
    return out[:top]

AUTH = ["-H", "Authorization: Bearer " + TOKEN]
RE_FINISHED = re.compile(r"Request finished .*? - (\d{3}) \S+ .*?([0-9.]+)ms")
LOGIN = os.environ.get("CPW3_USER", "andrey") + ":" + os.environ.get("CPW3_PASS", "12345")


def login():
    """Вход на стенд. Мастер-пароль Auth:DevPassword (Development) — 12345.
    Токен перевыпускаем после каждого рестарта сервера: при пересборке каталога стенда
    меняется jwt-secret.txt, и прежний токен перестаёт быть валидным."""
    import json
    body = json.dumps({"username": LOGIN.split(":")[0], "password": LOGIN.split(":")[1]})
    p = subprocess.run(["curl", "-s", "-m", "60", "-X", "POST", BASE + "/api/auth/login",
                        "-H", "Content-Type: application/json", "-d", body],
                       capture_output=True, text=True)
    try:
        tok = json.loads(p.stdout)["token"]
    except Exception:
        return None
    AUTH[:] = ["-H", "Authorization: Bearer " + tok]
    return tok


def curl(url, out_file=None):
    """Возвращает (ttfb_ms, total_ms, bytes, status)."""
    cmd = ["curl", "-s", "-m", "300", "-o", out_file or "/dev/null",
           "-w", "%{http_code} %{time_starttransfer} %{time_total} %{size_download}",
           *AUTH, url]
    p = subprocess.run(cmd, capture_output=True, text=True)
    parts = (p.stdout or "").split()
    if len(parts) != 4:
        return None
    return {"status": int(parts[0]), "ttfbMs": float(parts[1]) * 1000,
            "totalMs": float(parts[2]) * 1000, "bytes": int(parts[3])}


def log_size():
    try:
        return os.path.getsize(LOG)
    except OSError:
        return 0


def server_ms_since(offset, url_fragment):
    """Читает серверный лог от offset и возвращает длительность запроса
    по последней подходящей строке (мс). None — строки нет."""
    try:
        with open(LOG, "r", encoding="utf-8", errors="replace") as f:
            f.seek(offset)
            chunk = f.read()
    except OSError:
        return None
    found = None
    for line in chunk.splitlines():
        if url_fragment in line and "Request finished" in line:
            m = RE_FINISHED.search(line)
            if m:
                found = float(m.group(2))
    return found


def stats(values, missing=0):
    if not values:
        return {"n": 0, "missing": missing}
    v = sorted(values)
    def pct(p):
        idx = min(len(v) - 1, max(0, int(round(p * (len(v) - 1)))))
        return round(v[idx], 1)
    return {"n": len(v), "missing": missing, "p50": pct(0.50), "p95": pct(0.95),
            "min": round(v[0], 1), "max": round(v[-1], 1)}


def wait_ready(timeout=180):
    """Сервер готов, если на любой HTTP-ответ (даже 401) отвечает — значит Kestrel слушает."""
    t0 = time.time()
    while time.time() - t0 < timeout:
        r = curl(BASE + "/api/auth/me")
        if r and r["status"] > 0:
            return True
        time.sleep(1)
    return False


def port_free():
    """Порт стенда должен быть свободен: иначе запросы уйдут в чужой процесс."""
    p = subprocess.run(["ss", "-ltn"], capture_output=True, text=True)
    return not any(str(BASE.rsplit(":", 1)[1]) in line for line in p.stdout.splitlines())


SNAPSHOT_CMD = os.environ.get("CPW3_SNAPSHOT_CMD", "")


def ensure_snapshot():
    """Проверяет целостность синтетического снимка; недостающее — ПЕРЕСОБИРАЕТСЯ
    генератором синтетики. К боевым данным не обращаемся никогда."""
    import json
    need = [os.path.join(DATA_DIR, n) for n in
            ("projects.json", "sessions.json", "tasks.json", "users.json")]
    missing = [p for p in need if not os.path.exists(p)]
    if not missing:
        for csid, _, _ in heavy_chats():
            if not os.path.exists(os.path.join(DATA_DIR, "sessions", csid, "history.json")):
                missing.append(csid)
                break
    if not missing:
        return False
    if not SNAPSHOT_CMD:
        print("Снимок неполон, а команда пересборки не задана (CPW3_SNAPSHOT_CMD):", missing[:4],
              file=sys.stderr)
        raise SystemExit(2)
    print("Пересобираю синтетический снимок: не хватает", missing[:4], flush=True)
    import subprocess
    subprocess.run(SNAPSHOT_CMD, shell=True, check=True)
    return True


def start_server(log_path):
    env = dict(os.environ)
    env["ASPNETCORE_ENVIRONMENT"] = "Development"
    # Каталог данных стенда — СИНТЕТИЧЕСКИЙ снимок (никаких боевых данных)
    env["DataPath"] = os.path.join(DATA_DIR, "projects.json")
    # appsettings.Development.json задаёт "Urls": 5000 — переопределяем и его (конфиг),
    # и ASPNETCORE_URLS: конфиг приложения побеждает переменную окружения.
    _urls = os.environ.get("CPW3_URLS", "http://127.0.0.1:" + BASE.rsplit(":", 1)[1])
    env["Urls"] = _urls
    env["ASPNETCORE_URLS"] = _urls
    # Конфиг кэша истории для замера: CPW3_HIST_ENV="History__ReadCacheMaxFileMiB=80;…"
    for pair in os.environ.get("CPW3_HIST_ENV", "").split(";"):
        if "=" in pair:
            k, v = pair.split("=", 1)
            env[k.strip()] = v.strip()
    # appsettings гасит лог Kestrel ("Microsoft.AspNetCore": "Warning") — без этого
    # в логе нет строки "Request finished", из которой берётся serverMs.
    env.setdefault("Logging__LogLevel__Microsoft.AspNetCore", "Information")
    fh = open(log_path, "w")
    proc = subprocess.Popen(["dotnet", DLL], cwd=WORKDIR, env=env,
                            stdout=fh, stderr=subprocess.STDOUT)
    return proc
def stop_server(proc):
    if proc is None:
        return
    proc.terminate()
    try:
        proc.wait(timeout=30)
    except subprocess.TimeoutExpired:
        proc.kill()


def measure_endpoint(name, url):
    """n прогонов подряд на живом сервере: serverMs/ttfb/total/bytes."""
    rows = []
    for _ in range(N):
        off = log_size()
        r = curl(url)
        time.sleep(0.05)
        sm = server_ms_since(off, url.split("?")[0])
        rows.append({"serverMs": sm, "ttfbMs": round(r["ttfbMs"], 1),
                     "totalMs": round(r["totalMs"], 1), "bytes": r["bytes"],
                     "status": r["status"]})
    return rows


def cold_runs(urls):
    """n холодных замеров: сервер перезапущен, замер — ПЕРВЫЙ запрос к каждой ручке.
    Один перезапуск на итерацию обеих ручек: обе они в этом процессе холодные."""
    rows = {u: [] for u in urls}
    for _ in range(COLD_FROM, COLD_FROM + COLD_COUNT):
        ensure_snapshot()
        proc = start_server(LOG)
        try:
            if not wait_ready():
                for u in urls:
                    rows[u].append({"error": "not_ready"})
                continue
            if not login():
                for u in urls:
                    rows[u].append({"error": "no_token"})
                continue
            for url in urls:
                off = log_size()
                r = curl(url)
                time.sleep(0.05)
                sm = server_ms_since(off, url.split("?")[0])
                rows[url].append({"serverMs": sm, "ttfbMs": round(r["ttfbMs"], 1),
                                  "totalMs": round(r["totalMs"], 1), "bytes": r["bytes"],
                                  "status": r["status"]})
        finally:
            stop_server(proc)
            time.sleep(0.5)
    return rows


def summarize(rows):
    ok = [r for r in rows if r.get("status") == 200]
    return {
        "n": len(rows),
        "ok": len(ok),
        "serverMs": stats([r["serverMs"] for r in ok if r.get("serverMs") is not None],
                          missing=len(ok) - len([r for r in ok if r.get("serverMs") is not None])),
        "ttfbMs": stats([r["ttfbMs"] for r in ok]),
        "totalMs": stats([r["totalMs"] for r in ok]),
        "bytes": sorted(set(r["bytes"] for r in ok)),
    }


def session_ids():
    """csid → Id сессии: ручка истории адресуется по Id (SessionStore.GetById), не по csid."""
    import json
    path = os.path.join(DATA_DIR, "sessions.json")
    with open(path, encoding="utf-8") as f:
        sessions = json.load(f)
    return {s.get("ClaudeSessionId"): s.get("Id") for s in sessions}


def history_pairs():
    """Четыре тяжёлых чата: полный ответ против страницы after=-1&limit=100."""
    ids = session_ids()
    out = []
    for csid, mib, name in heavy_chats():
        sid = ids.get(csid) or csid
        base = f"{BASE}/api/projects/{PROJECT_ID}/sessions/{sid}/history"
        entry = {"csid": csid, "sessionId": sid, "name": name, "mib": mib,
                 "bytesOnDisk": os.path.getsize(os.path.join(DATA_DIR, "sessions", csid, "history.json"))}
        for mode, url in (("full", base), ("page", base + "?after=-1&limit=100")):
            rows = []
            for _ in range(3):
                off = log_size()
                r = curl(url)
                time.sleep(0.05)
                sm = server_ms_since(off, base)
                rows.append({"serverMs": sm, "ttfbMs": round(r["ttfbMs"], 1),
                             "totalMs": round(r["totalMs"], 1), "bytes": r["bytes"],
                             "status": r["status"]})
            entry[mode] = {"rows": rows, "summary": summarize(rows)}
        out.append(entry)
    return out


def rss_bytes(pid):
    try:
        with open(f"/proc/{pid}/status", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    return int(line.split()[1]) * 1024
    except OSError:
        return None
    return None


DOTNET_COUNTERS = os.path.expanduser("~/.dotnet/tools/dotnet-counters")


def gc_samples(pid, seconds=90):
    """Снимает GC heap и working set процесса (dotnet-counters, System.Runtime)."""
    csv_path = os.path.join(OUT, "w3-0a-gc.csv")
    proc = subprocess.Popen([DOTNET_COUNTERS, "collect", "--process-id", str(pid),
                              "--format", "csv", "--counters", "System.Runtime",
                              "--duration", f"00:00:{seconds}", "--output", csv_path],
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return proc, csv_path


def parse_gc(csv_path):
    """Из CSV dotnet-counters достаёт gc-heap-size и working-set (последние значения)."""
    out = {}
    try:
        with open(csv_path, "r", encoding="utf-8") as f:
            for line in f:
                low = line.lower()
                for key, name in (("gc-heap-size", "gcHeapBytes"),
                                  ("working-set", "workingSetBytes"),
                                  ("allocated-bytes-per-second", None)):
                    if key in low and name:
                        parts = [p.strip('"') for p in line.split(",")]
                        for p in parts:
                            try:
                                out[name] = int(float(p))
                            except ValueError:
                                pass
                        break
    except OSError:
        return {}
    return out


def main():
    os.makedirs(OUT, exist_ok=True)
    ensure_snapshot()
    report = {"base": BASE, "projectId": PROJECT_ID, "dataDir": DATA_DIR,
              "n": N, "coldFrom": COLD_FROM, "coldCount": COLD_COUNT,
              "phases": PHASES,
              "startedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}

    sessions_url = f"{BASE}/api/projects/{PROJECT_ID}/sessions"
    fidx_url = f"{BASE}/api/tasks/features/index?projectId={PROJECT_ID}"

    # ── прогрев и проверка ручек ───────────────────────────────────────────
    proc = start_server(LOG)
    try:
        if not wait_ready():
            print("СЕРВЕР НЕ ПОДНЯЛСЯ", file=sys.stderr)
            return 1
        if not login():
            print("ВХОД НЕ УДАЛСЯ", file=sys.stderr)
            return 1
        report["warmup"] = {"sessions": curl(sessions_url), "fidx": curl(fidx_url)}

        # ── 1. повторный прогон (n запросов подряд, сервер тёплый) ──────────
        if "repeat" in PHASES:
            report["repeat"] = {
                "sessions": summarize(measure_endpoint("sessions", sessions_url)),
                "featuresIndex": summarize(measure_endpoint("fidx", fidx_url)),
            }

        # ── 2. история: полный ответ против страницы ──────────────────────
        if "history" in PHASES:
            report["history"] = history_pairs()

        # ── 3. RAM/GC при прогреве четырёх тяжёлых файлов ──────────────────
        if "memory" in PHASES:
            pid = proc.pid
            before = {"rssBytes": rss_bytes(pid)}
            gc_proc, gc_csv = gc_samples(pid, seconds=90)
            time.sleep(3)
            ids = session_ids()
            for csid, _, _ in heavy_chats():
                sid = ids.get(csid) or csid
                curl(f"{BASE}/api/projects/{PROJECT_ID}/sessions/{sid}/history")
            after = {"rssBytes": rss_bytes(pid)}
            try:
                gc_proc.wait(timeout=120)
            except subprocess.TimeoutExpired:
                gc_proc.kill()
            report["memory"] = {"pid": pid, "beforeHeavy": before, "afterHeavy": after,
                                "deltaRssBytes": (after["rssBytes"] or 0) - (before["rssBytes"] or 0),
                                "gcCsv": gc_csv}
    finally:
        stop_server(proc)

    # ── 4. холодный прогон (сервер перезапускается перед каждым замером) ──
    if "cold" in PHASES:
        cold = cold_runs([sessions_url, fidx_url])
        report["cold"] = {
            "sessions": summarize(cold[sessions_url]),
            "featuresIndex": summarize(cold[fidx_url]),
        }
        report["coldRows"] = cold

    path = os.path.join(OUT, "w3-0a-server.json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=1)
    print("Записано:", path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
