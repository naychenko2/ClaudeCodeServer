#!/usr/bin/env bash
# CP2-00: повторяемый базовый прогон волны 2 (разрез §6).
#
# Собирает числа для отчёта docs/research/chat-perf-wave2-baseline-2026-11.md:
#   ui     — 4 сценария списка (DOM-сэмплер, Resource Timing, React-коммиты);
#   write  — пачка tool_result через perf-mock-engine + паспорта ходов (data/logs);
#   read   — открытие фикстурных историй 0,3/3,2/22,5 МиБ (server+сеть);
#   tasks  — REST-списки задач на фикстуре ~20,6 тыс. (p50/p90);
#   all    — всё сразу.
#
# Стенд: CPW2_BASE_URL (уже поднят) либо скрипт поднимает сам из CPW2_WORKTREE
# (по умолчанию — дерево скрипта) на CPW2_PORT (5698) с CPW2_DATA_DIR
# (по умолчанию $HOME/cpw2-perf-data — ОДИН каталог для до/после).
# Конкурентность: артефакты — в scripts/perf/artifacts/<runId>/; повторный runId —
# явная ошибка без перезаписи. Продуктовые сторы прода прогон не трогает: свой dataDir.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
RUN_ID="${CPW2_RUN_ID:-$(date +%Y%m%d-%H%M%S)}"
OUT="$ROOT/scripts/perf/artifacts/$RUN_ID"
if [ -e "$OUT" ]; then
  echo "CPW2: runId=$RUN_ID уже существует ($OUT) — прогон отменён без перезаписи" >&2
  exit 2
fi
mkdir -p "$OUT"
echo "CPW2: артефакты — $OUT" >&2

BASE_URL="${CPW2_BASE_URL:-}"
DATA_DIR="${CPW2_DATA_DIR:-$HOME/cpw2-perf-data}"
PROJECT_ID="${CPW2_PROJECT_ID:-}"
PORT="${CPW2_PORT:-5698}"
USER_NAME="${CPW2_USER:-admin}"
USER_PASS="${CPW2_PASS:-}"
WORKTREE="${CPW2_WORKTREE:-$ROOT}"
HISTORY_IDS="${CPW2_HISTORY_IDS:-}"

log() { echo "CPW2: $*" >&2; }

# ── Стенд ─────────────────────────────────────────────────────────────────────
SERVER_PID=""
ensure_stand() {
  if [ -n "$BASE_URL" ]; then log "стенд внешний: $BASE_URL"; return; fi
  log "собираю бэк и фронт worktree $WORKTREE"
  (cd "$WORKTREE/backend" && dotnet build ClaudeHomeServer.slnx -v q -clp:ErrorsOnly >/dev/null 2>&1)
  (cd "$WORKTREE/frontend" && npm run build >/dev/null 2>&1)
  log "стартую сервер (dataDir=$DATA_DIR)"
  cat > "$WORKTREE/backend/ClaudeHomeServer/appsettings.Local.json" <<EOF
{
  "DataPath": "$DATA_DIR",
  "Urls": "http://127.0.0.1:$PORT",
  "LlmProviders": {
    "qa-perf": {
      "Enabled": true,
      "ApiKey": "perf-key",
      "AnthropicBaseUrl": "http://127.0.0.1:18150",
      "Models": [{ "Id": "perf-mock", "DisplayName": "CP2-00 perf-mock", "ContextWindow": 200000 }]
    }
  }
}
EOF
  (cd "$WORKTREE/backend/ClaudeHomeServer" && ASPNETCORE_ENVIRONMENT=Development nohup dotnet run --no-build -c Debug > "$OUT/stand.log" 2>&1 &
   echo $! > "$OUT/stand.pid")
  SERVER_PID=$(cat "$OUT/stand.pid")
  BASE_URL="http://127.0.0.1:$PORT"
}

token_of() {
  curl -s -X POST "$BASE_URL/api/auth/login" -H 'Content-Type: application/json' \
    -d "{\"username\":\"$USER_NAME\",\"password\":\"$USER_PASS\"}" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("token",""))'
}

# ── Фаза ui: повторы 4 сценариев спека ───────────────────────────────────────
ui_phase() {
  local repeats="$1"
  log "фаза ui: $repeats повторов"
  (cd "$WORKTREE/frontend" && \
   CPW2_PROJECT_ID="$PROJECT_ID" PLAYWRIGHT_BASE_URL="$BASE_URL" E2E_USER="$USER_NAME" E2E_PASS="$USER_PASS" \
   npx playwright test e2e/qa/chat-perf-wave2.qa.spec.ts --repeat-each="$repeats" \
     --reporter=line > "$OUT/ui-run.log" 2>&1) || true
  grep 'CPW2-REPORT-ENTRY' "$OUT/ui-run.log" | sed 's/^.*CPW2-REPORT-ENTRY: //' > "$OUT/ui-entries.jsonl"
  python3 - "$OUT" <<'PYEOF'
import json, sys, statistics as st

out = sys.argv[1]
entries = []
for line in open(out + '/ui-entries.jsonl'):
    try: entries.append(json.loads(line))
    except Exception: pass

def agg(vals):
    vals = sorted(v for v in vals if isinstance(v, (int, float)))
    if not vals:
        return {"n": 0, "missing": len(entries)}
    def pct(p):
        i = max(0, min(len(vals) - 1, round(p / 100 * (len(vals) - 1))))
        return round(vals[i], 1)
    return {"n": len(vals), "missing": len(entries) - len(vals),
            "p50": pct(50), "p90": pct(90), "max": max(vals)}

groups = {}
for e in entries:
    groups.setdefault(e["scenario"], []).append(e)

report = {}
for scen, items in sorted(groups.items()):
    def col(path, cast=None):
        vals = []
        for e in items:
            v = e
            for key in path:
                v = v.get(key) if isinstance(v, dict) else None
                if v is None: break
            if v is not None: vals.append(v)
        return agg(vals)
    report[scen] = {
        "firstGoodMs": col(["firstGoodMs"]),
        "navMs": col(["navMs"]),
        "listServerMs": col(["list", "serverMs"]),
        "listTtfbMs": col(["list", "ttfbMs"]),
        "listBytes": col(["list", "bytes"]),
        "fidxServerMs": col(["featureIndex", "serverMs"]),
        "fidxBytes": col(["featureIndex", "bytes"]),
        "sessionsFresh": col(["measures", "cpw2:sessions-fresh"]),
        "fidxFresh": col(["measures", "cpw2:fidx-fresh"]),
        "cachedAppliedMs": col(["marks", "cpw2:sessions-cached-applied"]),
        "firstCommitMs": col(["firstCommit", "actualMs"]),
        "commitsCount": agg([e.get("commitsCount") for e in items]),
    }
json.dump(report, open(out + '/ui-summary.json', 'w'), ensure_ascii=False, indent=1)
print("UI-сценарии:", ", ".join(sorted(report)))
PYEOF
}

# ── Фаза write: пачка tool_result через perf-mock-engine ─────────────────────
write_phase() {
  local turns="$1"
  log "фаза write: $turns ходов через мок-движок"
  node "$WORKTREE/scripts/perf/perf-mock-engine.mjs" > "$OUT/mock.log" 2>&1 &
  local mockpid=$!
  sleep 1
  # Чат замера записи: без projectId (замер ходов, не списка); идемпотентно по названию
  local chat_list chat_id
  chat_list=$(curl -s -H "Authorization: Bearer $TOKEN" "$BASE_URL/api/chats")
  chat_id=$(echo "$chat_list" | python3 -c 'import json,sys; print(next((c["id"] for c in json.load(sys.stdin) if c.get("name")=="CP2-00 замер записи"), ""))')
  if [ -z "$chat_id" ]; then
    chat_id=$(curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
      -d '{"mode":"auto","name":"CP2-00 замер записи"}' "$BASE_URL/api/chats" \
      | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')
  fi
  # Модель qa-perf/perf-mock: иначе ход уходит в нативный провайдер чата (наблюдение прогона)
  curl -s -X PUT -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    -d '{"model":"perf-mock"}' "$BASE_URL/api/chats/$chat_id" > /dev/null
  log "чат замера: $chat_id"
  node "$WORKTREE/scripts/perf/send-turns.mjs" "$BASE_URL" "$TOKEN" "$chat_id" "$turns" > "$OUT/write.log" 2>&1 || true
  kill $mockpid 2>/dev/null || true
  sleep 1
  # Паспорта ходов: дневной jsonl data/logs/turn-runs-YYYYMMDD.jsonl — новые ходы в хвосте
  python3 - "$DATA_DIR/logs" "$OUT" <<'PYEOF'
import json, sys, statistics as st
from datetime import date

logs, out = sys.argv[1], sys.argv[2]
today = date.today().strftime('%Y%m%d')
passports = []
try:
    for line in open(f"{logs}/turn-runs-{today}.jsonl"):
        try: passports.append(json.loads(line))
        except Exception: pass
except FileNotFoundError:
    print("PASSPORTS: нет файла паспортов за сегодня — ходы не дошли до журнала")
    passports = []

# Берём только ходы провайдера perf-mock (наш замер, не чужие ходы стенда)
ours = [p for p in passports if (p.get("startProvider") or "") == "qa-perf"
        or (p.get("finalProvider") or "") == "qa-perf" or "perf" in (p.get("startModel") or "")]

def stats(field):
    vals = sorted(p.get(field) for p in ours if isinstance(p.get(field), (int, float)))
    if not vals:
        return {"n": 0, "missing": len(ours)}
    return {"n": len(vals), "missing": len(ours) - len(vals),
            "p50": round(vals[len(vals)//2], 1),
            "p90": round(vals[min(len(vals)-1, round(len(vals)*0.9))], 1),
            "max": round(max(vals), 1)}

write_report = {
    "turns": len(ours),
    "toolResultCount": stats("toolResultCount"),
    "historySaveCount": stats("historySaveCount"),
    "historySaveMsTotal": stats("historySaveMsTotal"),
    "toolResultHandlingMsTotal": stats("toolResultHandlingMsTotal"),
    "readLoopBusyMsTotal": stats("readLoopBusyMsTotal"),
    "drainCalls": stats("drainCalls"),
    "drainMsTotal": stats("drainMsTotal"),
    "queueLag": "missing: очередь записи в базовой точке отсутствует (приходит в H1)",
}
json.dump(write_report, open(out + '/write-summary.json', 'w'), ensure_ascii=False, indent=1)
print("WRITE: ходов =", len(ours))
PYEOF
}

# ── Фаза read: открытие фикстурных историй 0,3/3,2/22,5 МиБ ──────────────────
read_phase() {
  local n="$1"
  log "фаза read: $n повторов на историю"
  CPW2_PROJECT_ID="$PROJECT_ID" python3 - "$OUT" "$n" <<PYEOF
import json, subprocess, time, statistics, os, sys

out, n = sys.argv[1], int(sys.argv[2])
base = os.environ.get('CPW2_BASE_URL')
token = open(out + '/token.txt').read().strip()
# Список фикстурных историй (csid + фактический МиБ) — часть фикстур стенда
histories = {}
for pair in open(os.environ.get('CPW2_DATA_DIR', os.path.expanduser('~/cpw2-perf-data')) + '/history-sizes.txt'):
    try:
        csid, mib = pair.split()
        histories.setdefault(mib, []).append(csid)
    except Exception:
        pass

def one(url):
    t0 = time.perf_counter()
    p = subprocess.run(['curl', '-s', '-o', '/dev/null', '-w', '%{size_download}',
                        '-H', 'Authorization: Bearer ' + token, url], capture_output=True, text=True)
    ms = (time.perf_counter() - t0) * 1000
    return ms, int(p.stdout or 0)

report = {}
for mib, csids in sorted(histories.items()):
    times, sizes = [], []
    errors = 0
    for i in range(n):
        csid = csids[i % len(csids)]
        ms, size = one(f"{base}/api/projects/{os.environ['CPW2_PROJECT_ID']}/sessions/{csid}/history")
        if size == 0:
            errors += 1
            continue
        times.append(ms)
        sizes.append(size)
    if times:
        times.sort()
        report[mib] = {"n": len(times), "missing/error": errors,
                       "p50": round(times[len(times)//2], 1),
                       "p90": round(times[min(len(times)-1, round(len(times)*0.9))], 1),
                       "max": round(max(times), 1),
                       "bytes_p50": int(sorted(sizes)[len(sizes)//2])}
    else:
        report[mib] = {"n": 0, "missing/error": errors}

json.dump(report, open(out + '/read-summary.json', 'w'), ensure_ascii=False, indent=1)
print("READ:", json.dumps(report, ensure_ascii=False))
PYEOF
}

# ── Фаза tasks: REST-списки на фикстуре задач ────────────────────────────────
tasks_phase() {
  local n="$1"
  log "фаза tasks: $n повторов"
  python3 - "$OUT" "$n" <<PYEOF
import json, subprocess, time, os, sys

out, n = sys.argv[1], int(sys.argv[2])
base = os.environ.get('CPW2_BASE_URL')
token = open(out + '/token.txt').read().strip()

def one(path):
    t0 = time.perf_counter()
    p = subprocess.run(['curl', '-s', '-o', '/dev/null', '-w', '%{size_download}',
                        '-H', 'Authorization: Bearer ' + token, base + path], capture_output=True, text=True)
    ms = (time.perf_counter() - t0) * 1000
    return ms, int(p.stdout or 0)

report = {}
for name, path in [
    # REST: «все» = без doneDays (int-параметр; «all» — только MCP-словарь), done — статусом
    ("default-14d", "/api/tasks?doneDays=14"),
    ("all", "/api/tasks"),
    ("done", "/api/tasks?status=done"),
]:
    times, sizes, errors = [], [], 0
    for _ in range(n):
        ms, size = one(path)
        if size == 0:
            errors += 1
            continue
        times.append(ms)
        sizes.append(size)
    if times:
        times.sort()
        report[name] = {"n": len(times), "missing/error": errors,
                        "p50": round(times[len(times)//2], 1),
                        "p90": round(times[min(len(times)-1, round(len(times)*0.9))], 1),
                        "max": round(max(times), 1),
                        "bytes_p50": int(sorted(sizes)[len(sizes)//2])}
    else:
        report[name] = {"n": 0, "missing/error": errors}

json.dump(report, open(out + '/tasks-summary.json', 'w'), ensure_ascii=False, indent=1)
print("TASKS:", json.dumps(report, ensure_ascii=False))
PYEOF
}

# ── Диспетчер ─────────────────────────────────────────────────────────────────
MODE="${1:-all}"
UI_REPEATS="${CPW2_UI_REPEATS:-8}"
WRITE_TURNS="${CPW2_WRITE_TURNS:-12}"
HTTP_N="${CPW2_HTTP_N:-20}"

ensure_stand
TOKEN=$(token_of)
if [ -z "$TOKEN" ]; then log "ОШИБКА: логин не удался (CPW2_USER/CPW2_PASS)"; exit 3; fi
echo -n "$TOKEN" > "$OUT/token.txt"

if [ -n "$PROJECT_ID" ]; then
  echo -n "$PROJECT_ID" > "$OUT/project.txt"
fi

case "$MODE" in
  ui)    ui_phase "$UI_REPEATS" ;;
  write) write_phase "$WRITE_TURNS" ;;
  read)  read_phase "$HTTP_N" ;;
  tasks) tasks_phase "$HTTP_N" ;;
  all)   ui_phase "$UI_REPEATS"; write_phase "$WRITE_TURNS"; read_phase "$HTTP_N"; tasks_phase "$HTTP_N" ;;
  *)     echo "режим: ui|write|read|tasks|all" >&2; exit 4 ;;
esac

log "готово: артефакты в $OUT"


