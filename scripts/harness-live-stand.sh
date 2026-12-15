#!/usr/bin/env bash
# Живой стенд замеров H6E (фича «Сменные харнессы», карточка 4a58367d).
#
# Поднимает стенд из HEAD текущего рабочего дерева и прогоняет живой дым: настоящий Claude Code
# 2.1.345 идёт поверхностями CCS — чат → шлюз /gw → локальная модель 127.0.0.1:18022. Боевая
# конфигурация (appsettings.Local.json) не читается и не пишется: её mtime сверяется до/после
# и в ловушке выхода (даже если dotnet test упал).
#
# Источник истины по параметрам стенда — docs/operations/harness-stand-live.json (тестовая
# конфигурация вне data/ и вне боевого Local.json). Скрипт проверяет её границы ДО запуска:
# Testing, upstream ровно http://127.0.0.1:18022, ход только через /gw (сегмент, а не префикс),
# приватный профиль Claude Code (CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1). Нарушение — отказ.
#
# Использование:
#   scripts/harness-live-stand.sh                 # сборка + прогон набора HarnessLiveStand
#   HARNESS_LIVE_STAND_NO_BUILD=1 scripts/harness-live-stand.sh   # без сборки (дерево уже собрано)
#   HARNESS_LIVE_STAND_SCOPE='FullyQualifiedName~Дым_ЖивойЦикл' scripts/...  # точечный фильтр
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CFG="$ROOT/docs/operations/harness-stand-live.json"
TESTS="$ROOT/backend/ClaudeHomeServer.Tests/ClaudeHomeServer.Tests.csproj"
# Разбор адресов из трассы — ОДНА реализация на обе стороны (D8-H6E): этот CLI компилирует
# тот же исходник, что проверяет живой дым (Services/Harness/TraceAudit.cs). Своей логики
# разбора в shell нет — прошлые правки латали grep/sed-цепочку, и каждый раз находился
# следующий класс строк (смешанный sendmmsg, payload writev, вид аннотации UNIX-STREAM).
AUDIT_PROJECT="$ROOT/scripts/harness-trace-audit/HarnessTraceAudit.csproj"
# Путь боевой конфигурации: переопределяется CCS_HARNESS_PROD_LOCAL (тот же путь получает и
# тест дыма). Файла нет — контроль О2 невозможен, это отказ (D5-H6E п.7), а не «отсутствует».
PROD_LOCAL="${CCS_HARNESS_PROD_LOCAL:-/home/an/Sources/ClaudeCodeServer/backend/ClaudeHomeServer/appsettings.Local.json}"
export CCS_HARNESS_PROD_LOCAL="$PROD_LOCAL"
SCOPE="${HARNESS_LIVE_STAND_SCOPE:-FullyQualifiedName~HarnessLiveStand}"
# Строка дыма НЕ пишется в отслеживаемый docs/research/harness-runs.jsonl (C-H6E п.13):
# только во временный файл этого запуска.
SMOKE_OUT="$(mktemp -t h6e-smoke-XXXXXX.jsonl)"
SERVER_TRACE="$(mktemp -t h6e-server-strace-XXXXXX.log)"
PROD_BEFORE="__unset__"
TRAP_DONE=0

fail() { echo "ОТКАЗ СТЕНДА: $*" >&2; exit 1; }

# Ловушка выхода: mtime боевой конфигурации сверяется и при падении dotnet test (C-H6E п.16).
cleanup() {
  local rc=$?
  if [ "$TRAP_DONE" = "0" ] && [ "$PROD_BEFORE" != "__unset__" ] && [ -f "$PROD_LOCAL" ]; then
    local after
    after="$(stat -c %y "$PROD_LOCAL" 2>/dev/null || stat -f %m "$PROD_LOCAL")"
    if [ "$after" != "$PROD_BEFORE" ]; then
      echo "ОТКАЗ СТЕНДА: mtime боевого appsettings.Local.json изменился: $PROD_BEFORE → $after" >&2
      [ "$rc" = "0" ] && rc=1
    fi
  fi
  exit "$rc"
}
trap cleanup EXIT

[ -f "$CFG" ] || fail "нет тестовой конфигурации стенда: $CFG"
# Без файла боевой конфигурации контроль «не тронута» невыполним — отказ, а не молчаливый успех.
[ -f "$PROD_LOCAL" ] || fail "контроль О2 невозможен: боевой appsettings.Local.json не найден ($PROD_LOCAL)"
command -v jq >/dev/null || fail "нужен jq для разбора конфигурации стенда"
command -v curl >/dev/null || fail "нужен curl для preflight модели"

# ── Границы стенда: проверяем конфигурацию ДО запуска (как StandBoundary.Check) ──────────────
env_name="$(jq -r '.harnessLiveStand.environment' "$CFG")"
upstream="$(jq -r '.harnessLiveStand.modelRoute.upstreamBaseUrl' "$CFG")"
via_gw="$(jq -r '.harnessLiveStand.modelRoute.viaGateway' "$CFG")"
gw_path="$(jq -r '.harnessLiveStand.modelRoute.gatewayPath' "$CFG")"
nonessential="$(jq -r '.harnessLiveStand.modelRoute.providerExtraEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC' "$CFG")"
lease="$(jq -r '.harnessLiveStand.leaseResource' "$CFG")"

[ "$env_name" = "Testing" ] || fail "среда «$env_name»: нужна Testing"
[ "$upstream" = "http://127.0.0.1:18022" ] || fail "адрес модели «$upstream»: нужен ровно http://127.0.0.1:18022"
[ "$via_gw" = "true" ] || fail "ход движка обязан идти через шлюз (viaGateway=true)"
# Путь шлюза — ровно /gw или его подпуть /gw/…: сегментная проверка, как StandBoundary.IsGatewayPath.
# «gw» без слэша, «/gatewayX», «/gw-other» — другие маршруты (C-H6E п.1, D5-H6E п.1).
case "$gw_path" in
  /gw|/gw/*) ;;
  *) fail "путь шлюза «$gw_path»: нужен /gw или /gw/…" ;;
esac
[ "$nonessential" = "1" ] || fail "провайдер стенда обязан задавать CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1"
[ "$lease" = "stand:model-route" ] || fail "ресурс аренды «$lease»: нужен stand:model-route"

# ── Локальная модель отвечает? Только loopback, без внешних адресов ─────────────────────────
# -f: 4xx/5xx — отказ preflight, а не «модель жива» (C-H6E п.15).
if ! curl -sSf -m 5 -o /dev/null "http://127.0.0.1:18022/health"; then
  fail "локальная модель 127.0.0.1:18022 недоступна (/health не 2xx/3xx)"
fi

# ── Боевая конфигурация не трогается: mtime до/после (сверка и в ловушке выхода) ────────────
PROD_BEFORE="$(stat -c %y "$PROD_LOCAL" 2>/dev/null || stat -f %m "$PROD_LOCAL")"

echo "Стенд: Testing, DataPath — пустой временный каталог, модель $upstream через /gw, профиль закрыт."
echo "Набор: $SCOPE (аренда $lease), строка дыма — $SMOKE_OUT"

extra=()
[ -n "${HARNESS_LIVE_STAND_NO_BUILD:-}" ] && extra+=(--no-build)
export ASPNETCORE_ENVIRONMENT=Testing

# ── Серверная сторона: strace процесса dotnet test (C-H6E п.10) ──────────────────────────
# Дым сам страсит CLI, а вложенный ptrace (strace внутри strace-трассируемого процесса)
# запрещён ядром (yama ptrace_scope=1) — поэтому серверный аудит идёт ОТДЕЛЬНЫМ прогоном:
# весь набор HarnessLiveStand без живого дыма (он Skipped без CCS_HARNESS_LIVE_STAND).
# Внешних попыток серверной стороны быть не должно: шлюзы, заглушки и модель — loopback.
if command -v strace >/dev/null; then
  # Сборка разборщика — заранее, чтобы код возврата ниже принадлежал РАЗБОРУ, а не сборке.
  dotnet build "$AUDIT_PROJECT" -v q -clp:ErrorsOnly \
    || fail "разборщик трассы не собрался: $AUDIT_PROJECT"
  strace -f -s 200 -yy -e trace=connect,sendto,sendmsg,sendmmsg,write,writev,sendfile \
    -o "$SERVER_TRACE" -- dotnet test "$TESTS" "${extra[@]+"${extra[@]}"}" \
    --filter "FullyQualifiedName~HarnessLiveStand&FullyQualifiedName!~Дым_ЖивойЦикл" \
    -v q -clp:ErrorsOnly
  # Аудит — общим разборщиком: все адреса строки (sendmmsg — весь массив mmsghdr одной
  # строкой), payload по структуре вызова, unix/netlink по семейству. Неразобранное — код 1,
  # неполная трасса (нет маркера завершения strace) — код 2 (гейт полноты D13-H6P-NET).
  audit_rc=0
  audit_out="$(dotnet run --project "$AUDIT_PROJECT" --no-build -- --trace "$SERVER_TRACE" 2>&1)" \
    || audit_rc=$?
  case "$audit_rc" in
    0) echo "Серверный аудит: внешних адресов нет ($SERVER_TRACE)." ;;
    1) printf '%s\n' "$audit_out" | head -5 >&2
       fail "серверная сторона стенда: внешние или неразобранные адреса (см. $SERVER_TRACE)" ;;
    *) fail "разбор трассы не состоялся (код $audit_rc): $(printf '%s\n' "$audit_out" | head -3)" ;;
  esac
else
  echo "ВНИМАНИЕ: strace нет — серверная сторона не аудируется (только клиент дыма)." >&2
fi

# ── Клиент дыма: настоящий Claude Code через /gw, strace — из теста ───────────────────────
export CCS_HARNESS_LIVE_STAND=1
export CCS_HARNESS_LIVE_ROUTE="http://127.0.0.1:18022"
export CCS_HARNESS_SMOKE_OUT="$SMOKE_OUT"
export CCS_HARNESS_SERVER_TRACE="$SERVER_TRACE"
dotnet test "$TESTS" "${extra[@]+"${extra[@]}"}" --filter "$SCOPE" -v q -clp:ErrorsOnly

# ── Контроль: боевая конфигурация цела, строка дыма есть и годна ────────────────────────────
prod_after="$(stat -c %y "$PROD_LOCAL" 2>/dev/null || stat -f %m "$PROD_LOCAL")"
[ "$PROD_BEFORE" = "$prod_after" ] || fail "mtime боевого appsettings.Local.json изменился: $PROD_BEFORE → $prod_after"
TRAP_DONE=1

# Нет строки дыма — отказ, а не предупреждение (C-H6E п.16): дым мог быть пропущен молча.
if [ ! -s "$SMOKE_OUT" ]; then
  fail "строка дыма не записана ($SMOKE_OUT пуст): дым не выполнился (CCS_HARNESS_LIVE_STAND не дошёл?)"
fi
smoke="$(tail -n 1 "$SMOKE_OUT")"
echo "$smoke" | jq -e '.kind == "smoke" and .verdict == "Success"' >/dev/null \
  || fail "строка дыма негодна: kind/verdict не smoke/Success"
echo "$smoke" | jq -e '.network.controlSeen == true and .network.externalAttempts == 0' >/dev/null \
  || fail "аудит дыма: контроль не увиден или есть внешние попытки"
echo "$smoke" | jq -c '{runId, kind, verdict, route, routeProof, network, requests: .metrics.requests}'

echo "Готово: боевая конфигурация не тронута ($prod_after); строка дыма — $SMOKE_OUT."
