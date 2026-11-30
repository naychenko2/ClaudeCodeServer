#!/usr/bin/env bash
# CP2-00: повторяемый базовый прогон волны 2 (разрез §6).
#
# Собирает числа для отчёта docs/research/chat-perf-wave2-baseline-2026-11.md:
#   ui     — 4 сценария списка (DOM-сэмплер, Resource Timing, React-коммиты);
#   write  — пачка tool_result через perf-mock-engine + паспорта ходов (data/logs);
#            с H1 — и журнал очереди записи (data/logs/history-write-lag-*.jsonl, queue lag);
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
# Атомарный захват каталога: [ -e ] + mkdir -p — два шага, между ними другой прогон мог
# занять тот же runId и его артефакты были бы перезаписаны. mkdir без -p падает, если
# каталог уже есть: проверка и создание — одна операция. Родительский каталог — отдельно.
mkdir -p "$ROOT/scripts/perf/artifacts"
if ! mkdir "$OUT" 2>/dev/null; then
  echo "CPW2: runId=$RUN_ID уже существует ($OUT) — прогон отменён без перезаписи" >&2
  exit 2
fi
echo "CPW2: артефакты — $OUT" >&2

BASE_URL="${CPW2_BASE_URL:-}"
DATA_DIR="${CPW2_DATA_DIR:-$HOME/cpw2-perf-data}"
PROJECT_ID="${CPW2_PROJECT_ID:-}"
PORT="${CPW2_PORT:-5698}"
USER_NAME="${CPW2_USER:-admin}"
USER_PASS="${CPW2_PASS:-}"
WORKTREE="${CPW2_WORKTREE:-$ROOT}"
HISTORY_IDS="${CPW2_HISTORY_IDS:-}"

# Конфиг стенда и его бэкап (M1): прогон перезаписывает appsettings.Local.json worktree,
# поэтому исходник сохраняется и восстанавливается на выходе (restore_local_config по trap)
LOCAL_CFG="$WORKTREE/backend/ClaudeHomeServer/appsettings.Local.json"
CFG_BAK=""

log() { echo "CPW2: $*" >&2; }

# ── Стенд ─────────────────────────────────────────────────────────────────────
SERVER_PID=""
ensure_stand() {
  if [ -n "$BASE_URL" ]; then log "стенд внешний: $BASE_URL"; return; fi
  # M1 (вердикт a2026082): DataPath — путь к projects.json ВНУТРИ каталога данных (потребители
  # DataPath — AppSettingsService/TurnRunLog/InstanceLock — берут dirname как каталог данных).
  # Чужой каталог в существующем конфиге → отказ ДО сборки: не перезаписываем пользовательский
  # конфиг и не даём прогону писать персональные данные мимо CPW2_DATA_DIR (дефект 29.11 — следы в $HOME).
  if [ -f "$LOCAL_CFG" ]; then
    local cur_data_path
    cur_data_path=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("DataPath",""))' "$LOCAL_CFG" 2>/dev/null || true)
    if [ -n "$cur_data_path" ] && [ "$(dirname "$cur_data_path" )" != "$DATA_DIR" ]; then
      log "ОШИБКА: appsettings.Local.json указывает каталог данных «$(dirname "$cur_data_path")» вместо $DATA_DIR."
      log "Прогон отменён: задай CPW2_DATA_DIR=$(dirname "$cur_data_path") либо верни конфиг стенда."
      exit 2
    fi
    # Исходник сохраняется и восстанавливается на выходе: прогон не оставляет свои значения
    # в пользовательском appsettings.Local.json (критерий c1)
    CFG_BAK="$OUT/appsettings.Local.json.bak"
    cp "$LOCAL_CFG" "$CFG_BAK"
    trap restore_local_config EXIT INT TERM
  fi
  log "собираю бэк worktree $WORKTREE"
  (cd "$WORKTREE/backend" && dotnet build ClaudeHomeServer.slnx -v q -clp:ErrorsOnly >/dev/null 2>&1)
  # Фронт нужен только ui-фазам (DOM-сэмплер играет в браузере): write/read/tasks фронт
  # не касаются, а его сборка — самая долгая часть самоподъёма и не оставляет времени
  # на саму фазу в потолке прогона
  if [ "$MODE" = "ui" ] || [ "$MODE" = "all" ]; then
    log "и фронт — режим $MODE его требует"
    (cd "$WORKTREE/frontend" && npm run build >/dev/null 2>&1)
  fi
  log "стартую сервер (dataDir=$DATA_DIR)"
  cat > "$LOCAL_CFG" <<EOF
{
  "DataPath": "$DATA_DIR/projects.json",
  "DefaultProjectsPath": "$DATA_DIR/projects",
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
  # Готовность стенда: сразу после nohup Kestrel ещё не слушает порт — первый же
  # token_of raced'ится со стартом (наблюдено 30.11: скрипт умер на логине, сервер
  # поднялся через 4 с). Любой HTTP-ответ (не 000) значит слушатель живой: /api/health
  # отвечает 204 без токена, ждать 200 — вечный цикл.
  for _r in $(seq 1 90); do
    # || true обязателен: при пустом порте curl выходит 7, под set -e это убивает скрипт
    # на первой же проверке (наблюдено 30.11 под bash -x: code=000 → EXIT-ловушка)
    code=$(curl -s -m 2 -o /dev/null -w '%{http_code}' "$BASE_URL/api/health" 2>/dev/null) || true
    [ "$code" != "000" ] && [ -n "$code" ] && break
    sleep 1
  done
  # Свой стенд гасится по выходе: осиротевший держит порт, и следующий прогон мерил бы
  # прежним бинарником (внешний стенд через CPW2_BASE_URL — не наш, его не трогаем)
  trap 'stop_own_stand; restore_local_config' EXIT INT TERM
}

# dotnet run поднимает приложение ребёнком: kill родителя не освобождает порт,
# поэтому гасится и тот, кто сейчас держит порт стенда
stop_own_stand() {
  [ -z "$SERVER_PID" ] && return 0
  kill "$SERVER_PID" 2>/dev/null
  local holder
  holder=$(ss -ltnp 2>/dev/null | grep ":$PORT " | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2)
  [ -n "$holder" ] && kill "$holder" 2>/dev/null
  return 0
}

# Восстановление исходного appsettings.Local.json по выходе прогона (M1): исходник
# из бэкапа, а если его не было — наш временный конфиг удаляется (состояние «файла нет»)
restore_local_config() {
  if [ -n "$CFG_BAK" ] && [ -f "$CFG_BAK" ]; then
    cp "$CFG_BAK" "$LOCAL_CFG"
    rm -f "$CFG_BAK"
  elif [ -f "$LOCAL_CFG" ]; then
    # Бэкапа нет (конфига до прогона не существовало) — снимаем наш временный
    if grep -q '"DefaultProjectsPath"' "$LOCAL_CFG" 2>/dev/null; then
      rm -f "$LOCAL_CFG"
    fi
  fi
}

token_of() {
  # -m 15: холодный стенд грузит большой dataDir несколько минут и может держать
  # соединение без ответа; без потолка curl висел бы вечно
  curl -s -m 15 -X POST "$BASE_URL/api/auth/login" -H 'Content-Type: application/json' \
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
  # Окно выборки паспортов — от старта фазы по UTC (M2): дневное имя журнала turn-runs-YYYYMMDD
  # — UTC (TurnRunLog), локальная date.today() на границе суток промахивалась мимо файла
  # и давала write-summary.json со всеми n=0/missing=0 при успешных ходах
  local write_start
  write_start=$(date -u '+%Y-%m-%dT%H:%M:%S')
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
  # Паспорта ходов: дневные jsonl data/logs/turn-runs-YYYYMMDD.jsonl (имя дня — UTC).
  # M2 (вердикт a2026082): выборка — ВСЕ журналы с фильтром по времени записи (UTC) от
  # старта фазы; локальная дата на границе суток промахивалась мимо файла (все n=0 при
  # успешных ходах). Пустая выборка — error и missing = ожидаемое число ходов, не нули.
  python3 - "$DATA_DIR/logs" "$OUT" "$turns" "$write_start" <<'PYEOF'
import glob, json, sys
from datetime import datetime, timezone

logs, out, expected_turns, write_start = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4]
window_start = datetime.strptime(write_start, '%Y-%m-%dT%H:%M:%S').replace(tzinfo=timezone.utc)

passports = []
for path in sorted(glob.glob(f"{logs}/turn-runs-*.jsonl")):
    try:
        for line in open(path):
            try: passports.append(json.loads(line))
            except Exception: pass
    except OSError:
        pass

def parse_utc(s):
    if not s: return None
    try: return datetime.fromisoformat(s.replace("Z", "+00:00"))
    except Exception: return None

# Берём только ходы ЭТОГО прогона (recordedAt в окне) и провайдера замера qa-perf
ours = [p for p in passports
        if (parse_utc(p.get("recordedAt")) or datetime.min.replace(tzinfo=timezone.utc)) >= window_start
        and ((p.get("startProvider") or "") == "qa-perf"
             or (p.get("finalProvider") or "") == "qa-perf"
             or "perf" in (p.get("startModel") or ""))]

FIELDS = ["toolResultCount", "historySaveCount", "historySaveMsTotal",
          "toolResultHandlingMsTotal", "readLoopBusyMsTotal", "drainCalls", "drainMsTotal",
          # H1: запросы к очереди и попытки её физических записей (коалесцирование —
          # в паре запрос/запись)
          "historyQueueRequestCount", "historyQueueWriteCount"]

def pct_stats(vals, missing):
    """n/p50/p90/max по числовой выборке; пустая — честный missing, не тихие нули (M2)."""
    vals = sorted(v for v in vals if isinstance(v, (int, float)))
    if not vals:
        return {"n": 0, "missing": missing}
    return {"n": len(vals), "missing": missing,
            "p50": round(vals[len(vals)//2], 1),
            "p90": round(vals[min(len(vals)-1, round(len(vals)*0.9))], 1),
            "max": round(max(vals), 1)}

def stats(field):
    vals = [p.get(field) for p in ours if isinstance(p.get(field), (int, float))]
    return pct_stats(vals, len(ours) - len(vals))

write_report = {
    "turns": len(ours),
    "expectedTurns": expected_turns,
    "toolResultCount": stats("toolResultCount"),
    "historySaveCount": stats("historySaveCount"),
}
# Пустая выборка — честная ошибка в сводке, а не тихие нули
if not ours:
    write_report["error"] = ("паспортов замера в turn-runs-*.jsonl не найдено "
                             f"(окно от {write_start} UTC) — ходы не дошли до журнала")
    for f in FIELDS:
        write_report[f] = {"n": 0, "missing": expected_turns, "error": "нет паспортов прогона"}
    write_report["queueLag"] = {"n": 0, "missing": expected_turns, "error": "нет паспортов прогона"}
    json.dump(write_report, open(out + '/write-summary.json', 'w'), ensure_ascii=False, indent=1)
    print("WRITE: ОШИБКА:", write_report["error"])
    sys.exit(0)

# Сводка — по тому же списку FIELDS, что и выборка: пара запрос/запись очереди
# (historyQueueRequestCount/WriteCount) видна в write-summary, а не только их разность
# в queueLag (минор ревью R-H1 №1).
for f in FIELDS:
    write_report[f] = stats(f)
# H1: queue lag — из журнала consumer'а очереди (data/logs/history-write-lag-*.jsonl,
# строка на batch: at/key/writeMs/coalesced/lagsMs). Берутся batch'и этого окна (at — UTC ms):
# lag каждого запроса, удовлетворённого записью прогона. Нет журнала — честный missing.
window_start_ms = int(window_start.timestamp() * 1000)
lag_batches = []
for path in sorted(glob.glob(f"{logs}/history-write-lag-*.jsonl")):
    try:
        for line in open(path):
            try:
                b = json.loads(line)
                if (b.get("at") or 0) >= window_start_ms:
                    lag_batches.append(b)
            except Exception:
                pass
    except OSError:
        pass
lag_values = [v for b in lag_batches for v in (b.get("lagsMs") or [])]
# Ожидаемое число запросов к очереди — из паспортов прогона (поля H1 historyQueueRequestCount).
# Разница с покрытым журналом — честный missing, а не жёсткий 0: неполный журнал
# выглядит как неполная выборка, а не как «посчитаны все ходы» (минор ревью R-H1 №2).
# Ожидаемого числа может не быть вовсе: ни один паспорт не несёт поля (бинарник до H1) —
# тогда и ожидаемое, и missing остаются null (неизвестно), а не 0: «покрыты все запросы»
# при неизвестном ожидаемом было бы ложным нулём — тот же приём, что у анализатора
# (turn-latency-report.py:18-19: null и 0 различаются). Пункт 7 Х-4.
with_field = [p for p in ours if isinstance(p.get("historyQueueRequestCount"), (int, float))]
expected_requests = sum(p["historyQueueRequestCount"] for p in with_field) if with_field else None
covered_requests = len(lag_values)
queue_lag = pct_stats(lag_values,
                     0 if expected_requests is None else max(expected_requests - covered_requests, 0))
queue_lag["expectedRequests"] = expected_requests
queue_lag["coveredRequests"] = covered_requests
if expected_requests is None:
    queue_lag["missing"] = None
    queue_lag["expectedNote"] = ("паспорта прогона не несут historyQueueRequestCount "
                                 "(бинарник до H1?) — ожидаемое число неизвестно, missing не вычисляется")
elif covered_requests > expected_requests:
    # Журнал принёс больше записей, чем запросов в паспортах (чужие записи в окне):
    # избыток виден отдельным полем, а не съеденным max() молча.
    queue_lag["extraCovered"] = covered_requests - expected_requests
if not lag_batches:
    queue_lag["error"] = "нет записей в history-write-lag-*.jsonl за окно прогона (очередь H1 не работала?)"
write_report["queueLag"] = queue_lag
write_report["queueBatches"] = len(lag_batches)
json.dump(write_report, open(out + '/write-summary.json', 'w'), ensure_ascii=False, indent=1)
print("WRITE: ходов =", len(ours), "из ожидавшихся", expected_turns)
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
# read/tasks-фазы берут адрес из CPW2_BASE_URL: при самоподъёме его не было — python
# собирал URL от None и вся фаза давала missing (наблюдено 30.11). После ensure_stand
# BASE_URL — всегда адрес живого стенда (внешний или свой), экспортим под тем же именем.
export CPW2_BASE_URL="$BASE_URL"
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


