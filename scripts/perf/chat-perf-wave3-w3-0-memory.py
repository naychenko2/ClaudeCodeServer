#!/usr/bin/env python3
"""W3-0a · RAM/GC сервера при монолитном кэше на СИНТЕТИЧЕСКОМ снимке.

Снимок генерируется скриптом chat-perf-wave3-w3-0-snapshot.py; боевые данные не
используются (к /srv/ccs/data скрипт не ходит).

Схема: поднимаем стенд на синтетическом снимке 215 чатов, снимаем базовые working set и GC heap,
затем прогреваем четыре тяжёлых файла истории (68 / 57 / 43 / 26 МиБ) и
снимаем те же величины снова. Счётчики — dotnet-counters (System.Runtime:
working-set, gc-heap-size, gen-0/1/2, alloc-rate), плюс RSS процесса из /proc.

При монолитном кэше с порогом 20 МиБ файлы крупнее порога в кэш НЕ помещаются
(ChatHistoryReadCache.PutAndSnapshot), поэтому подъём RAM после прогрева показывает
цену разбора и удержания тяжёлых файлов без кэша — базу для сравнения с 80 МиБ
и с сегментами (W3-4).

Вход (env): CPW3_BASE_URL, CPW3_OUT, CPW3_DLL, CPW3_WORKDIR, CPW3_N (сколько
повторов прогрева на чат).
"""
import json
import os
import subprocess
import sys
import time

BASE = os.environ.get("CPW3_BASE_URL", "http://127.0.0.1:5599").rstrip("/")
OUT = os.environ.get("CPW3_OUT", ".")
N = int(os.environ.get("CPW3_N", "3"))
DLL = os.environ.get("CPW3_DLL", "")
WORKDIR = os.environ.get("CPW3_WORKDIR", "")
DATA_DIR = os.environ.get("CPW3_DATA_DIR", "/srv/ccs/w3-synth")
PROJECT_ID = os.environ.get("CPW3_PROJECT_ID", "c2e3d4f5-0002-4b6c-9d0e-1f2a3b4c5d6e")
COUNTERS = os.path.expanduser("~/.dotnet/tools/dotnet-counters")

def heavy_csid(top=4):
    """Топ-4 тяжёлых чатов снимка по размеру history.json на диске."""
    import json
    out = []
    with open(os.path.join(DATA_DIR, "sessions.json"), encoding="utf-8") as f:
        sessions = json.load(f)
    for s in sessions:
        h = os.path.join(DATA_DIR, "sessions", s.get("ClaudeSessionId"), "history.json")
        if os.path.exists(h):
            out.append((s.get("ClaudeSessionId"), os.path.getsize(h)))
    out.sort(key=lambda x: -x[1])
    return [c for c, _ in out[:top]]


def rss_bytes(pid):
    try:
        with open(f"/proc/{pid}/status", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    return int(line.split()[1]) * 1024
    except OSError:
        return None
    return None


def login():
    body = json.dumps({"username": "andrey", "password": "12345"})
    p = subprocess.run(["curl", "-s", "-m", "60", "-X", "POST", BASE + "/api/auth/login",
                        "-H", "Content-Type: application/json", "-d", body],
                       capture_output=True, text=True)
    try:
        return json.loads(p.stdout)["token"]
    except Exception:
        return None


def wait_ready(timeout=180):
    t0 = time.time()
    while time.time() - t0 < timeout:
        p = subprocess.run(["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}",
                            BASE + "/api/auth/me"], capture_output=True, text=True)
        if (p.stdout or "").strip() not in ("", "000"):
            return True
        time.sleep(1)
    return False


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
def counters_csv(pid, seconds, path):
    """Снимает System.Runtime (working-set, gc-heap-size) в CSV."""
    subprocess.run([COUNTERS, "collect", "--process-id", str(pid), "--format", "csv",
                    "--counters", "System.Runtime", "--duration", f"00:00:{seconds:02d}",
                    "--output", path],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=seconds + 60)
    return path


def parse_counters(path):
    """Из CSV dotnet-counters (длинный формат: Timestamp,Provider,Counter Name,Counter
    Type,Mean/Increment) достаёт последние значения нужных счётчиков.

    Имена счётчиков .NET 10: dotnet.process.memory.working_set (Bytes),
    dotnet.gc.last_collection.heap.size (Bytes, с разбивкой по поколениям),
    dotnet.gc.last_collection.memory.committed_size (Bytes), dotnet.gc.collections."""
    out = {}
    heap_by_gen = {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            f.readline()
            for line in f:
                parts = [p.strip('"') for p in line.rstrip("\n").split(",")]
                if len(parts) < 5:
                    continue
                name = parts[2]
                low = name.lower()
                try:
                    val = float(parts[-1])
                except ValueError:
                    continue
                if "dotnet.process.memory.working_set" in low:
                    out["workingSetBytes"] = val
                elif "dotnet.gc.last_collection.heap.size" in low:
                    gen = low.rsplit("=", 1)[-1].rstrip("]") if "=" in low else "all"
                    heap_by_gen[gen] = val
                elif "dotnet.gc.last_collection.memory.committed_size" in low:
                    out["gcCommittedBytes"] = val
                elif "dotnet.gc.collections" in low:
                    out["gcCollections"] = val
                elif "dotnet.gc.heap.total_allocated" in low:
                    out["gcTotalAllocated"] = val
    except OSError as ex:
        return {"error": str(ex)}
    if heap_by_gen:
        out["gcHeapBytes"] = sum(heap_by_gen.values())
        out["gcHeapByGeneration"] = heap_by_gen
    return out


def main():
    os.makedirs(OUT, exist_ok=True)
    with open(os.path.join(DATA_DIR, "sessions.json"), encoding="utf-8") as f:
        sessions = json.load(f)
    ids = {s.get("ClaudeSessionId"): s.get("Id") for s in sessions}

    log_path = "/tmp/w3-mem.log"
    proc = start_server(log_path)
    report = {"pid": proc.pid, "nRepeats": N}
    try:
        if not wait_ready():
            print("СЕРВЕР НЕ ПОДНЯЛСЯ", file=sys.stderr)
            return 1
        token = login()
        if not token:
            print("ВХОД НЕ УДАЛСЯ", file=sys.stderr)
            return 1
        auth = ["-H", "Authorization: Bearer " + token]
        report["config"] = {"ReadCacheBudgetMiB": 256, "ReadCacheMaxFileMiB": 20}

        # ── базовые величины (до прогрева) ────────────────────────────────
        base_csv = counters_csv(proc.pid, 12, os.path.join(OUT, "gc-base.csv"))
        report["base"] = {"rssBytes": rss_bytes(proc.pid), "counters": parse_counters(base_csv)}

        # ── прогрев четырёх тяжёлых файлов ────────────────────────────────
        warm = []
        for csid in heavy_csid():
            sid = ids.get(csid) or csid
            for _ in range(N):
                t0 = time.time()
                p = subprocess.run(["curl", "-s", "-o", "/dev/null", "-w",
                                    "%{http_code} %{time_total} %{size_download}",
                                    *auth, f"{BASE}/api/projects/{PROJECT_ID}/sessions/{sid}/history"],
                                   capture_output=True, text=True)
                warm.append({"csid": csid, "ms": round((time.time() - t0) * 1000, 1),
                             "raw": p.stdout})
        report["warm"] = warm

        # ── величины после прогрева ──────────────────────────────────────
        after_csv = counters_csv(proc.pid, 12, os.path.join(OUT, "gc-after.csv"))
        report["afterHeavy"] = {"rssBytes": rss_bytes(proc.pid),
                                "counters": parse_counters(after_csv)}
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=30)
        except subprocess.TimeoutExpired:
            proc.kill()

    path = os.path.join(OUT, "w3-0a-memory.json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=1)
    print("Записано:", path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
