#!/usr/bin/env bash
# Штатная правка машинного конфига прода (appsettings.Local.json, .mcp.json) на HA-worker.
#
# Зачем: HA-хук ccs-sync-deploy-hook перед КАЖДЫМ стартом ccs.service сверяет /opt/ccs/app
# вместе с appsettings.Local.json и .mcp.json с релизом, опубликованным на синхронном
# томе DRBD (по нему вторая машина поднимает ту же версию при переезде). Прямая правка
# файла ломает сверку: ближайший рестарт не проходит ExecStartPre, и прод лежит
# (04.12.2026, 08.12.2026 — полчаса простоя). Этот скрипт делает правку внутри
# объявленной выкатки: begin → stop → подмена → start → health → confirm → end,
# при провале возвращает прежний файл и откатывается сам.
#
# Использование:
#   config-apply.sh <новый appsettings.Local.json> [--mcp <новый .mcp.json>]
#   config-apply.sh --mcp <новый .mcp.json>
#
# Проверки ДО любых изменений (провал — код 2, прод не тронут): файлы существуют и
# разбираются как JSON, хоть что-то отличается от боевого, живая сборка совпадает с
# опубликованным релизом (prepare). Затем скрипт копирует кандидатов в /opt/ccs и
# перезапускается отдельным user-юнитом: агент, который его зовёт, живёт в
# ccs-agents.slice и умирает на остановке сервера — откатывать было бы некому.
# Вызывающий ждёт юнит и печатает его лог.
#
# Переопределения для прогона на временном каталоге (тест — test-config-apply.sh):
#   APP, WORK, LOCK, LOG, CCS_SYSTEMCTL, HEALTH_URL/HOST/TRIES/SLEEP,
#   CCS_HA_HOOK / CCS_HA_SUDO (как в switch-release.sh), CCS_CONFIG_NO_DETACH=1.
#
# Коды выхода:
#   0 — новый конфиг на проде, health прошёл, выкатка закрыта
#   1 — новый конфиг не поднялся, прежний возвращён, прод жив
#   2 — отказ проверки, ничего не изменено
#   3 — откат тоже не поднялся: прод лежит, нужен человек (см. лог)
#   4 — deploy.lock занят (идёт другая выкатка)
set -uo pipefail

APP="${APP:-/opt/ccs/app}"
WORK="${WORK:-/opt/ccs}"
LOCK="${LOCK:-/opt/ccs/releases/deploy.lock}"
SYSTEMCTL="${CCS_SYSTEMCTL:-systemctl --user}"
SERVICE="${CCS_SERVICE:-ccs.service}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1/api/health}"
HEALTH_HOST="${HEALTH_HOST:-localhost}"
HEALTH_TRIES="${HEALTH_TRIES:-18}"
HEALTH_SLEEP="${HEALTH_SLEEP:-5}"
HA_HOOK="${CCS_HA_HOOK:-/usr/local/sbin/ccs-sync-deploy-hook}"

die() { echo "config-apply: $*" >&2; exit 2; }

# HA-хук. Нет файла — машина без HA, успех без действий.
ha() {
  [ -e "$HA_HOOK" ] || return 0
  ${CCS_HA_SUDO-/usr/bin/sudo -n --} "$HA_HOOK" "$1"
}

# ===== Фаза 1: вызывающий процесс — проверки и самоотвязка =====
if [ -z "${CCS_CONFIG_PHASE2:-}" ]; then
  NEW_LOCAL=""; NEW_MCP=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --mcp) [ $# -ge 2 ] || die "--mcp без файла"; NEW_MCP="$2"; shift 2 ;;
      -h|--help) sed -n '2,32p' "$0"; exit 0 ;;
      -*) die "неизвестный ключ $1" ;;
      *) [ -z "$NEW_LOCAL" ] || die "лишний аргумент $1"; NEW_LOCAL="$1"; shift ;;
    esac
  done
  [ -n "$NEW_LOCAL$NEW_MCP" ] || die "нужен новый appsettings.Local.json и/или --mcp <файл> (см. --help)"

  changed=0
  for pair in "appsettings.Local.json:$NEW_LOCAL" ".mcp.json:$NEW_MCP"; do
    name=${pair%%:*}; src=${pair#*:}
    [ -n "$src" ] || continue
    [ -f "$src" ] || die "$src: файла нет"
    python3 -I -c 'import json,sys; json.load(open(sys.argv[1], encoding="utf-8-sig"))' "$src" 2>/dev/null \
      || die "$src: не JSON — на прод не поедет"
    [ "$(readlink -f "$src")" != "$(readlink -f "$APP/$name")" ] \
      || die "$src — это сам боевой файл; правь копию и передай её"
    cmp -s "$src" "$APP/$name" || changed=1
  done
  [ "$changed" = 1 ] || die "новые файлы совпадают с боевыми — применять нечего"

  # prepare — только под deploy.lock: он перезаписывает намерение старта HA
  # (/run/ccs-sync-release-start.json), и посреди чужой выкатки её confirm падает
  # «old process still serving» и уводит прод в откат (09.12.2026: повторы config-apply
  # каждые 30 с сорвали выкатку и её же откат). Замок держим только на проверку:
  # фаза 2 — отдельный юнит, fd ему не передать, она берёт замок заново.
  exec 8>"$LOCK"
  if ! flock -x -n 8; then
    echo "config-apply: идёт другая выкатка (deploy.lock), повтори позже" >&2
    exit 4
  fi
  # Живая сборка обязана совпадать с релизом: иначе begin всё равно откажет, а правка
  # поверх уже разошедшегося файла смешает чужое изменение со своим.
  if ! out=$(ha prepare 2>&1); then
    echo "$out" | tail -3 >&2
    die "живой $APP уже расходится с опубликованным релизом (кто-то правил напрямую?). \
Верни боевой файл из /opt/ccs/releases/<последний>/ и повтори"
  fi
  exec 8>&-

  STAMP=$(date +%Y%m%d-%H%M%S)
  CAND="$WORK/config-apply-$STAMP"
  mkdir -p "$CAND" && chmod 700 "$CAND" || die "не создать $CAND"
  [ -z "$NEW_LOCAL" ] || cp "$NEW_LOCAL" "$CAND/appsettings.Local.json" || die "копия кандидата"
  [ -z "$NEW_MCP" ] || cp "$NEW_MCP" "$CAND/.mcp.json" || die "копия кандидата"
  chmod 600 "$CAND"/* "$CAND"/.mcp.json 2>/dev/null
  LOGF="${LOG:-$WORK/config-apply-$STAMP.log}"
  echo "config-apply: кандидаты в $CAND, лог — $LOGF"

  export CCS_CONFIG_PHASE2=1 CCS_CONFIG_CAND="$CAND" CCS_CONFIG_STAMP="$STAMP" CCS_CONFIG_LOG="$LOGF"
  if [ -n "${CCS_CONFIG_NO_DETACH:-}" ]; then
    "$0"; rc=$?
  else
    unit="ccs-config-apply-$$"
    echo "config-apply: выполняю отдельным юнитом $unit (journalctl --user -u $unit)"
    env_args=()
    for v in APP WORK LOCK CCS_SYSTEMCTL CCS_SERVICE HEALTH_URL HEALTH_HOST HEALTH_TRIES HEALTH_SLEEP \
             CCS_HA_HOOK CCS_CONFIG_PHASE2 CCS_CONFIG_CAND CCS_CONFIG_STAMP CCS_CONFIG_LOG; do
      [ -n "${!v+x}" ] && env_args+=("--setenv=$v=${!v}")
    done
    [ -n "${CCS_HA_SUDO+x}" ] && env_args+=("--setenv=CCS_HA_SUDO=$CCS_HA_SUDO")
    # --wait: юнит живёт в своей cgroup и доработает, даже если вызывающий умрёт.
    systemd-run --user --quiet --collect --wait --unit="$unit" "${env_args[@]}" "$(readlink -f "$0")"
    rc=$?
  fi
  cat "$LOGF" 2>/dev/null
  case $rc in
    0) echo "config-apply: ГОТОВО — новый конфиг на проде" ;;
    1) echo "config-apply: новый конфиг не поднялся, прежний возвращён, прод жив" ;;
    3) echo "config-apply: !!! ПРОД ЛЕЖИТ — откат не поднялся, нужен человек" ;;
    4) echo "config-apply: идёт другая выкатка (deploy.lock), повтори позже" ;;
  esac
  exit $rc
fi

# ===== Фаза 2: отдельный юнит — сама выкатка =====
CAND="$CCS_CONFIG_CAND"; STAMP="$CCS_CONFIG_STAMP"; LOGF="$CCS_CONFIG_LOG"
log() { echo "[$(date +%H:%M:%S)] $*" >> "$LOGF"; }

exec 9>"$LOCK"
flock -x -n 9 || { log "deploy.lock занят — выход"; exit 4; }

wait_health() {
  local i code
  for i in $(seq 1 "$HEALTH_TRIES"); do
    sleep "$HEALTH_SLEEP"
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 4 -H "Host: $HEALTH_HOST" "$HEALTH_URL" 2>/dev/null) || true
    code=${code:-000}
    log "health $1 $i/$HEALTH_TRIES: $code"
    case "$code" in 200|204|401) return 0 ;; esac
  done
  return 1
}
hook() { log "HA: $1"; ha "$1" >>"$LOGF" 2>&1; }

FILES=()
for name in appsettings.Local.json .mcp.json; do [ -f "$CAND/$name" ] && FILES+=("$name"); done

log "=== config-apply $STAMP: ${FILES[*]} ==="
# Прежние файлы — в кандидатский каталог (для отката) и рядом с боевым (для человека).
for name in "${FILES[@]}"; do
  cp -p "$APP/$name" "$CAND/$name.prev" || { log "не сохранить прежний $name — прод не трогаю"; exit 2; }
  cp -p "$APP/$name" "$APP/$name.bak-$STAMP-config-apply" 2>/dev/null
done

hook begin || { log "ОТКАЗ: begin не прошёл — прод не тронут"; exit 2; }
$SYSTEMCTL stop "$SERVICE"; log "stop: $?"
for name in "${FILES[@]}"; do
  cat "$CAND/$name" > "$APP/$name" && chmod 600 "$APP/$name"; log "подменён $name: $?"
done
$SYSTEMCTL start "$SERVICE"; log "start: $?"

if wait_health new && hook confirm && hook end; then
  log "=== УСПЕХ ==="
  exit 0
fi

log "!!! новый конфиг не поднялся — откат"
$SYSTEMCTL stop "$SERVICE"; log "stop: $?"
for name in "${FILES[@]}"; do
  cat "$CAND/$name.prev" > "$APP/$name" && chmod 600 "$APP/$name"; log "возвращён $name: $?"
done
hook rollback || log "!!! rollback не прошёл"
$SYSTEMCTL reset-failed "$SERVICE" 2>/dev/null
$SYSTEMCTL start "$SERVICE"; log "start: $?"
if wait_health rollback && hook confirm && hook end; then
  log "=== ОТКАЧЕНО: прод на прежнем конфиге ==="
  exit 1
fi
log "!!! ОТКАТ НЕ ПОДНЯЛСЯ — прод лежит. Прежние файлы: $CAND/*.prev"
exit 3
