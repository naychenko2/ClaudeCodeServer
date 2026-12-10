#!/usr/bin/env bash
# Обновление AI Home на площадке Selectel (шаг Р15): одна команда на окно обслуживания.
#
#   deploy/selectel/update.sh [опции] <ревизия>
#
#   <ревизия>          коммит или тег, входящий в master; `master` — вершина доставленного master
#   --bundle FILE      git bundle с refs/heads/master (доставка с worker); без него —
#                      git fetch из GIT_SOURCE (по умолчанию origin чекаута)
#   --force            не ждать окончания идущих ходов: рестарт их оборвёт
#   --wait-turns MIN   ждать окончания ходов до MIN минут (по умолчанию 0 — сразу отказ)
#   --announce MIN     объявить пользователям и не рестартовать раньше чем через MIN минут
#   --allow-older      разрешить ревизию старше стенда (возврат на прежний master)
#   --no-detach        выполнить в текущем терминале (по умолчанию — отдельным юнитом)
#
# Запускать от root на ВМ. Шаги продукта идут от ccs (runuser), root нужен для конфига
# алертов (/etc/ccs-healthcheck.conf, root 600), журнала и отдельного юнита.
#
# Порядок (README «Обновления и обслуживание»):
#   1. предполётная проверка: место, ходы, ревизия только из master, пин CLI агента;
#   2. объявление пользователям;
#   3. бэкап data встроенным `--backup` в Backup:Path (без него — стоп), offsite — условно;
#   4. сборка: checkout ревизии, publish-linux.sh в BUILD_DIR, релиз агента;
#   5. образ песочницы под тегом ревизии (кандидат);
#   6. сверка указателя агента с версией ревизии;
#   7. switch-release.sh: health-гейт, автооткат, перевод claude-sandbox:latest, снос cc-sandbox;
#      сверка X-Build; провал — алерт по каналу Р14;
#   8. короткий смоук (полный чек-лист — Р16).
#
# Коды выхода:
#   0 — обновлено (или ревизия уже на стенде)
#   1 — health-гейт провален, switch-release.sh откатил прод
#   2 — отказ предполётной проверки, ничего не тронуто
#   3 — сбой до переключения (бэкап, сборка, образ, агент, ходы), прод не тронут
#   4 — переключение завершилось нештатно (коды 2–4 switch-release.sh или X-Build не сменился)
#   5 — прод переключён, но смоук после обновления красный
#
# Боевое поведение скриптов scripts/ops не меняется: этот файл только зовёт их с параметрами
# площадки. Отличия площадки, ради которых обёртка и нужна:
#   - сервер слушает :5000, а не :80 — дефолт HEALTH_URL switch-release.sh здесь неверен;
#   - /opt/ccs/staging — каталог с git-чекаутом, а publish-linux.sh делает в PUBLISH_DIR
#     `rsync --delete`: сборка идёт в отдельный BUILD_DIR, иначе снесёт репозиторий;
#   - appsettings.Production.json из сборки уводит Kestrel на 443 с Windows-сертификатами —
#     из BUILD_DIR удаляется до переключения.
# Условия смоука раскрываются eval в check() — одинарные кавычки и «недостижимые» функции намеренны.
# shellcheck disable=SC2016,SC2317
set -Euo pipefail

# Самокопия: checkout на шаге 4 подменил бы файл посреди работы bash (тот же приём, что
# в deploy-linux.sh). Дальше скрипт живёт из копии, путь оригинала — в CCS_UPDATE_ORIG.
if [ -z "${CCS_UPDATE_REEXEC:-}" ]; then
  orig="$(readlink -f "$0")"
  tmp="$(mktemp /tmp/ccs-update-XXXXXX.sh)"
  cp "$orig" "$tmp" && chmod 755 "$tmp"
  export CCS_UPDATE_REEXEC=1 CCS_UPDATE_ORIG="$orig"
  exec "$tmp" "$@"
fi

# --- Параметры площадки (env переопределяет) -------------------------------------------
CCS_USER="${CCS_USER:-ccs}"
REPO_DIR="${REPO_DIR:-/opt/ccs/staging/repo}"
APP_DIR="${APP_DIR:-/opt/ccs/app}"
BUILD_DIR="${BUILD_DIR:-/opt/ccs/build}"
RELEASES_DIR="${RELEASES_DIR:-/opt/ccs/releases}"
AGENT_RELEASES_DIR="${AGENT_RELEASES_DIR:-/opt/ccs/agent-releases}"
BACKUP_DIR="${BACKUP_DIR:-/srv/ccs-backup/data}"
BACKUP_TIMEOUT="${BACKUP_TIMEOUT:-4800}"
MIN_FREE_GB="${MIN_FREE_GB:-15}"            # сборка ~2 ГБ, образ ~3 ГБ, снимок app ~0,2 ГБ, бэкап data
GIT_SOURCE="${GIT_SOURCE:-origin}"
SANDBOX_REPO="${SANDBOX_REPO:-claude-sandbox}"
SANDBOX_KEEP="${SANDBOX_KEEP:-3}"           # сколько прошлых образов по тегу ревизии держать
OFFSITE_SCRIPT="${OFFSITE_SCRIPT:-$(dirname "$CCS_UPDATE_ORIG")/offsite-backup.sh}"
HC_CONF="${HC_CONF:-/etc/ccs-healthcheck.conf}"   # канал алертов Р14 (ALERT_WEBHOOK_URL, ALERT_CMD)
UPDATE_CONF="${UPDATE_CONF:-/etc/ccs-update.conf}" # канал объявлений (ANNOUNCE_WEBHOOK_URL, ANNOUNCE_CMD)
LOG_DIR="${LOG_DIR:-/var/log/ccs-update}"
DEFAULT_HEALTH_URL=http://127.0.0.1:5000/api/health
HEALTH_URL="${HEALTH_URL:-$DEFAULT_HEALTH_URL}"
# Только для учений отката: адрес health-гейта switch-release.sh. Остальные проверки
# (X-Build, смоук) идут по HEALTH_URL.
GATE_HEALTH_URL="${UPDATE_DRILL_HEALTH_URL:-$HEALTH_URL}"
# Что пробрасывать в отдельный юнит (systemd-run окружение вызывающего не наследует).
PASSTHRU=(CCS_USER REPO_DIR APP_DIR BUILD_DIR RELEASES_DIR AGENT_RELEASES_DIR BACKUP_DIR
  BACKUP_TIMEOUT MIN_FREE_GB GIT_SOURCE SANDBOX_REPO SANDBOX_KEEP OFFSITE_SCRIPT HC_CONF
  UPDATE_CONF LOG_DIR HEALTH_URL UPDATE_DRILL_HEALTH_URL)

usage() { sed -n '2,13p' "$CCS_UPDATE_ORIG" | sed 's/^# \{0,1\}//'; }

# --- Аргументы ----------------------------------------------------------------------------
REV="" BUNDLE="" FORCE=0 WAIT_TURNS=0 ANNOUNCE_MIN=0 DETACH=1 ALLOW_OLDER=0
while [ $# -gt 0 ]; do
  case "$1" in
    --bundle) BUNDLE="${2:?--bundle: нужен файл}"; shift 2 ;;
    --force) FORCE=1; shift ;;
    --allow-older) ALLOW_OLDER=1; shift ;;
    --wait-turns) WAIT_TURNS="${2:?--wait-turns: нужны минуты}"; shift 2 ;;
    --announce) ANNOUNCE_MIN="${2:?--announce: нужны минуты}"; shift 2 ;;
    --no-detach) DETACH=0; shift ;;
    -h|--help) usage; exit 0 ;;
    -*) echo "update: неизвестная опция $1" >&2; usage >&2; exit 2 ;;
    *) [ -z "$REV" ] || { echo "update: ревизия уже задана ($REV)" >&2; exit 2; }; REV="$1"; shift ;;
  esac
done
[ -n "$REV" ] || { usage >&2; exit 2; }
case "$WAIT_TURNS$ANNOUNCE_MIN" in *[!0-9]*) echo "update: минуты — целое число" >&2; exit 2 ;; esac
[ "$(id -u)" = 0 ] || { echo "update: запускать от root" >&2; exit 2; }
[ -z "$BUNDLE" ] || BUNDLE="$(readlink -f "$BUNDLE")"

STAMP="${CCS_UPDATE_STAMP:-$(date +%Y%m%d-%H%M%S)}"
LOG="$LOG_DIR/update-$STAMP.log"
RC_FILE="$LOG_DIR/update-$STAMP.rc"

# --- Отдельный юнит -----------------------------------------------------------------------
# Обрыв SSH посреди сборки или переключения не должен убивать обновление: работа идёт
# системным юнитом, терминал только показывает лог и ждёт файл с кодом выхода.
if [ "$DETACH" = 1 ] && [ -z "${CCS_UPDATE_DETACHED:-}" ]; then
  install -d -m 750 "$LOG_DIR"
  : > "$LOG"
  unit="ccs-update-$STAMP"
  env_args=(--setenv=CCS_UPDATE_DETACHED=1 --setenv=CCS_UPDATE_REEXEC=1
            --setenv="CCS_UPDATE_ORIG=$CCS_UPDATE_ORIG" --setenv="CCS_UPDATE_STAMP=$STAMP")
  for v in "${PASSTHRU[@]}"; do
    [ -z "${!v+x}" ] || env_args+=(--setenv="$v=${!v}")
  done
  opts=(--wait-turns "$WAIT_TURNS" --announce "$ANNOUNCE_MIN")
  [ -z "$BUNDLE" ] || opts+=(--bundle "$BUNDLE")
  [ "$FORCE" = 0 ] || opts+=(--force)
  [ "$ALLOW_OLDER" = 0 ] || opts+=(--allow-older)
  systemd-run --unit="$unit" --collect --quiet \
    -p StandardOutput=append:"$LOG" -p StandardError=append:"$LOG" \
    "${env_args[@]}" "$0" "${opts[@]}" "$REV" \
    || { echo "update: systemd-run не запустил юнит" >&2; exit 2; }
  echo "update: идёт юнитом $unit; лог $LOG (обрыв SSH обновление не прервёт)"
  tail -n +1 -F "$LOG" 2>/dev/null & tailer=$!
  while [ ! -s "$RC_FILE" ]; do
    case "$(systemctl show -p ActiveState --value "$unit" 2>/dev/null)" in
      active|activating|reloading) sleep 2 ;;
      *) break ;;
    esac
  done
  sleep 1; kill "$tailer" 2>/dev/null; wait "$tailer" 2>/dev/null
  rc=$(cat "$RC_FILE" 2>/dev/null || echo 4)
  echo "update: юнит $unit завершился, код $rc"
  exit "$rc"
fi

# --- Общие функции ------------------------------------------------------------------------
install -d -m 750 "$LOG_DIR"
[ "${CCS_UPDATE_DETACHED:-}" = 1 ] || exec > >(tee -a "$LOG") 2>&1
trap 'echo "$?" > "$RC_FILE"' EXIT

CCS_UID="$(id -u "$CCS_USER")"
CCS_HOME="$(getent passwd "$CCS_USER" | cut -d: -f6)"
T0=$(date +%s)

log()  { echo "[$(date +%H:%M:%S)] $*"; }
step() { echo; log "== $*"; }

# Команда от ccs с окружением его user-менеджера (systemctl --user в switch-release.sh).
asccs() {
  runuser -u "$CCS_USER" -- env HOME="$CCS_HOME" USER="$CCS_USER" LOGNAME="$CCS_USER" \
    PATH="$CCS_HOME/.local/bin:/usr/local/bin:/usr/bin:/bin" \
    XDG_RUNTIME_DIR="/run/user/$CCS_UID" DOTNET_CLI_TELEMETRY_OPTOUT=1 "$@"
}
git_() { asccs git -C "$REPO_DIR" "$@"; }

# Канал алертов Р14: журнал + файл всегда, вебхук и команда — если заданы в его конфиге.
alert() {
  local text
  text="[UPDATE] AI Home $(hostname): $1"
  log "АЛЕРТ: $1"
  logger -t ccs-update -p daemon.crit -- "$text"
  (
    set +u
    ALERT_WEBHOOK_URL="" ALERT_CMD="" ALERT_LOG=""
    # shellcheck source=/dev/null
    [ -r "$HC_CONF" ] && . "$HC_CONF"
    ALERT_LOG="${ALERT_LOG:-/var/log/ccs-healthcheck/alerts.log}"
    mkdir -p "$(dirname "$ALERT_LOG")" && printf '%s %s\n' "$(date -Is)" "$text" >> "$ALERT_LOG"
    if [ -n "$ALERT_WEBHOOK_URL" ]; then
      jq -n --arg t "$text" '{text: $t}' | curl -s -o /dev/null -m 10 -X POST \
        -H 'Content-Type: application/json' --data-binary @- "$ALERT_WEBHOOK_URL" \
        || logger -t ccs-update -p daemon.err "вебхук алерта не ответил"
    fi
    if [ -n "$ALERT_CMD" ]; then
      printf '%s\n' "$text" | bash -c "$ALERT_CMD" || logger -t ccs-update -p daemon.err "ALERT_CMD завершилась с ошибкой"
    fi
  )
}

# Объявление пользователям. В продукте рассылки всем пользователям нет (уведомление
# пишется только себе), поэтому канал — внешний, заказчика: /etc/ccs-update.conf.
announce() {
  local text="$1" sent=0
  (
    set +u
    ANNOUNCE_WEBHOOK_URL="" ANNOUNCE_CMD=""
    # shellcheck source=/dev/null
    [ -r "$UPDATE_CONF" ] && . "$UPDATE_CONF"
    if [ -n "$ANNOUNCE_WEBHOOK_URL" ]; then
      jq -n --arg t "$text" '{text: $t}' | curl -s -o /dev/null -m 10 -X POST \
        -H 'Content-Type: application/json' --data-binary @- "$ANNOUNCE_WEBHOOK_URL" && sent=1
    fi
    if [ -n "$ANNOUNCE_CMD" ]; then printf '%s\n' "$text" | bash -c "$ANNOUNCE_CMD" && sent=1; fi
    [ "$sent" = 1 ]
  ) && { log "объявление отправлено: $text"; return 0; }
  log "ВНИМАНИЕ: канал объявлений не настроен или не ответил ($UPDATE_CONF) — объяви вручную: $text"
}

# Идущие ходы = живые процессы CLI (`--output-format stream-json`). Процесс живёт ровно ход
# плюс доживание фоновых агентов (ClaudeSession закрывает stdin по result) — то есть ровно
# то, что рестарт оборвёт. Ходы container-пользователей видны в таблице процессов хоста;
# клиент `docker exec` исключён, чтобы не считать их дважды. Штатной ручки нет:
# api/turns/runs — только завершённые ходы, api/chats — только чаты вызывающего,
# activeTurns отдаёт лишь POST api/deploy, а подсистема deploy на площадке выключена.
# «[ ]» в шаблоне — чтобы awk не находил сам себя: его аргументы тоже в таблице процессов.
active_turns() {
  ps -eo comm=,args= | awk '$1 != "docker" && /--output-format[ ]stream-json/ { n++ } END { print n + 0 }'
}

# Ждать, пока ходы кончатся: 0 — ходов нет (или --force), 1 — не дождались.
wait_turns() {
  local n deadline=$(( $(date +%s) + WAIT_TURNS * 60 ))
  while :; do
    n=$(active_turns)
    [ "$n" = 0 ] && return 0
    if [ "$FORCE" = 1 ]; then log "идущих ходов: $n — --force, рестарт их оборвёт"; return 0; fi
    if [ "$(date +%s)" -ge "$deadline" ]; then
      log "ОТКАЗ: идут ходы ($n процесс(а) CLI) — рестарт их оборвёт."
      log "  Дождаться: --wait-turns <мин>; оборвать осознанно: --force; список: ps -eo pid,etime,args | grep stream-json"
      return 1
    fi
    log "идут ходы ($n) — жду, до конца ожидания $(( (deadline - $(date +%s)) / 60 )) мин"
    sleep 30
  done
}

x_build() { curl -s -m 5 -o /dev/null -D - "$HEALTH_URL" 2>/dev/null | tr -d '\r' | awk -F': ' 'tolower($1)=="x-build"{print $2}'; }
http_code() { curl -s -o /dev/null -m 10 -w '%{http_code}' "$@" 2>/dev/null || true; }
build_field() { sed -n "s/^$2=//p" "$1/build-id.txt" 2>/dev/null | head -1; }

log "=== обновление $STAMP: ревизия $REV${BUNDLE:+, bundle $BUNDLE} (лог $LOG) ==="

# --- 1. Предполётная проверка ------------------------------------------------------------
step "1. предполётная проверка"
exec 8>/run/lock/ccs-update.lock
flock -n 8 || { log "ОТКАЗ: другое обновление уже идёт (/run/lock/ccs-update.lock)"; exit 2; }

for d in "$REPO_DIR/.git" "$APP_DIR/ClaudeHomeServer.dll" "$REPO_DIR/scripts/ops/publish-linux.sh"; do
  [ -e "$d" ] || { log "ОТКАЗ: нет $d"; exit 2; }
done
free_gb=$(df -BG --output=avail "$(dirname "$BUILD_DIR")" | tail -1 | tr -dc 0-9)
[ "$free_gb" -ge "$MIN_FREE_GB" ] || { log "ОТКАЗ: свободно ${free_gb} ГБ, нужно не меньше $MIN_FREE_GB"; exit 2; }
log "место: свободно ${free_gb} ГБ (порог $MIN_FREE_GB)"

# Пин CLI агента: пусто — устройства идут за CLI хоста (так задумано на площадке);
# задан — обязан совпадать с хостом, иначе устройства получат не ту версию.
pin=$(jq -r '.DeviceAgent.CliVersion // ""' "$APP_DIR/appsettings.Local.json" 2>/dev/null || true)
host_cli=$(asccs claude --version 2>/dev/null | awk '{print $1}')
if [ -n "$pin" ] && [ "$pin" != "$host_cli" ]; then
  log "ОТКАЗ: DeviceAgent:CliVersion=$pin, а CLI хоста ${host_cli:-не отвечает} — сдвинь пин или очисти его"
  exit 2
fi
log "CLI хоста ${host_cli:-не отвечает}; пин агента: ${pin:-пусто (за хостом)}"
if [ "$(jq -r '.ClaudeCliUpdate.AutoUpdate // false' "$APP_DIR/appsettings.Local.json" 2>/dev/null)" = true ]; then
  log "ВНИМАНИЕ: ClaudeCliUpdate:AutoUpdate=true — на площадке downloads.claude.ai отвечает 403, автообновление CLI не дотянется"
fi

# Ревизия — только из master (решение 08.12): выкатка ветки фичи отклоняется.
dirty=$(git_ status --porcelain) || { log "ОТКАЗ: git status в $REPO_DIR не прошёл"; exit 2; }
[ -z "$dirty" ] || { log "ОТКАЗ: чекаут $REPO_DIR грязный — дерево не тронуто:"; echo "$dirty"; exit 2; }
if [ -n "$BUNDLE" ]; then
  [ -r "$BUNDLE" ] || { log "ОТКАЗ: bundle $BUNDLE не читается"; exit 2; }
  git_ bundle verify -q "$BUNDLE" || { log "ОТКАЗ: bundle не проходит verify (нет базы в чекауте?)"; exit 2; }
  src="$BUNDLE"
else
  src="$GIT_SOURCE"
fi
git_ fetch -q --no-tags "$src" +refs/heads/master:refs/remotes/update/master \
  || { log "ОТКАЗ: git fetch master из $src не прошёл"; exit 2; }
[ -z "$BUNDLE" ] || git_ fetch -q "$BUNDLE" '+refs/tags/*:refs/tags/*' 2>/dev/null || true
master_sha=$(git_ rev-parse refs/remotes/update/master)
if [ "$REV" = master ]; then sha="$master_sha"
else sha=$(git_ rev-parse -q --verify "$REV^{commit}") || { log "ОТКАЗ: ревизия $REV не найдена"; exit 2; }
fi
if ! git_ merge-base --is-ancestor "$sha" refs/remotes/update/master; then
  log "ОТКАЗ: $REV ($sha) не входит в master ${master_sha:0:9} — стенд собирается только из master (решение 08.12)"
  exit 2
fi
sha8=${sha:0:8}; sha9=${sha:0:9}
cur_sha=$(build_field "$APP_DIR" sha)
cur_build=$(x_build)
log "ревизия $sha9 (master ${master_sha:0:9}); на стенде sha=${cur_sha:-?} X-Build=${cur_build:-нет ответа}"
if [ "$cur_sha" = "$sha8" ]; then log "стенд уже на $sha8 — выкатывать нечего"; exit 0; fi
[ -n "$cur_build" ] || log "ВНИМАНИЕ: прод сейчас не отвечает на $HEALTH_URL — обновляю как есть"
# Ревизия не новее стенда — это откат на прежний master: только явным флагом (опечатка в
# ревизии иначе молча пересобрала бы стенд на старый код).
if [ -n "$cur_sha" ] && ! git_ merge-base --is-ancestor "$cur_sha" "$sha" 2>/dev/null; then
  if [ "$ALLOW_OLDER" = 1 ]; then
    log "ВНИМАНИЕ: $sha8 не новее текущего $cur_sha — возврат на более старую ревизию master (--allow-older)"
  else
    log "ОТКАЗ: $sha8 не новее текущего $cur_sha — возврат на старую ревизию только с --allow-older"
    exit 2
  fi
fi

wait_turns || exit 2
log "идущих ходов нет — предполётная проверка пройдена"

# --- 2. Объявление ------------------------------------------------------------------------
step "2. объявление"
ANNOUNCE_AT=$(date +%s)
if [ "$ANNOUNCE_MIN" -gt 0 ]; then
  announce "AI Home: обновление через $ANNOUNCE_MIN мин ($(date -d "@$((ANNOUNCE_AT + ANNOUNCE_MIN * 60))" +%H:%M) МСК по часам ВМ). Сервис перезапустится на 1–2 минуты, идущие ответы агентов оборвутся — допишите и не запускайте новых."
else
  log "без объявления (--announce 0)"
fi

# --- 3. Бэкап -----------------------------------------------------------------------------
step "3. бэкап data"
marker=$(mktemp); touch -d "@$(( $(date +%s) - 1 ))" "$marker"
out=$(asccs env -C "$APP_DIR" ASPNETCORE_ENVIRONMENT=Production timeout "$BACKUP_TIMEOUT" \
        dotnet ClaudeHomeServer.dll --backup 2>&1); brc=$?
echo "$out"
archive=$(printf '%s\n' "$out" | sed -n 's/^Готово: //p' | tail -1)
if [ "$brc" != 0 ] || [ ! -s "$archive" ] || [ "$archive" -ot "$marker" ] || [ "$(dirname "$archive")" != "$BACKUP_DIR" ]; then
  rm -f "$marker"
  alert "бэкап data не удался (код $brc, архив '${archive:-нет}') — обновление на $sha9 остановлено, прод не тронут"
  exit 3
fi
rm -f "$marker"
log "архив: $archive ($(du -h "$archive" | cut -f1))"
if [ -f "$OFFSITE_SCRIPT" ]; then
  log "offsite: $OFFSITE_SCRIPT"
  bash "$OFFSITE_SCRIPT" || { alert "offsite-выгрузка не удалась — обновление на $sha9 остановлено, прод не тронут"; exit 3; }
else
  log "ВНИМАНИЕ: offsite не настроен ($OFFSITE_SCRIPT нет) — включится, когда закроется Р13"
fi

# --- 4. Сборка ----------------------------------------------------------------------------
step "4. сборка $sha9 в $BUILD_DIR"
git_ checkout -q -B master "$sha" || { alert "git checkout $sha9 не прошёл — прод не тронут"; exit 3; }
BUILD_LOG="$LOG_DIR/publish-$STAMP.log"
log "publish-linux.sh (~10 мин с фронтом), лог $BUILD_LOG"
install -d -o "$CCS_USER" -g "$CCS_USER" -m 755 "$BUILD_DIR"
touch "$BUILD_LOG" && chown "$CCS_USER" "$BUILD_LOG"
if ! asccs env -C "$REPO_DIR" PUBLISH_DIR="$BUILD_DIR" AGENT_RELEASES="$AGENT_RELEASES_DIR" \
       BUILD_FRONTEND=1 BUILD_DIFY=1 scripts/ops/publish-linux.sh >> "$BUILD_LOG" 2>&1; then
  tail -20 "$BUILD_LOG"
  alert "сборка $sha9 упала (лог $BUILD_LOG) — прод не тронут"
  exit 3
fi
if grep -q '^warning:' "$BUILD_LOG"; then
  grep '^warning:' "$BUILD_LOG"
  alert "сборка $sha9: предупреждения о сборке агента — сервер и агент разъехались бы, прод не тронут"
  exit 3
fi
b_sha=$(build_field "$BUILD_DIR" sha); b_ref=$(build_field "$BUILD_DIR" ref); b_dirty=$(build_field "$BUILD_DIR" dirty)
if [ "$b_sha" != "$sha8" ] || [ "$b_ref" != master ] || [ "$b_dirty" != False ]; then
  alert "build-id сборки не тот: sha=$b_sha ref=$b_ref dirty=$b_dirty (ждали $sha8 master False) — прод не тронут"
  exit 3
fi
rm -f "$BUILD_DIR/appsettings.Production.json"
log "сборка готова: $(head -1 "$BUILD_DIR/build-id.txt") sha=$b_sha ref=$b_ref dirty=$b_dirty"

# --- 5. Образ песочницы -------------------------------------------------------------------
step "5. образ песочницы $SANDBOX_REPO:$sha9"
candidate="$SANDBOX_REPO:$sha9"
if ! asccs docker build -q --target sandbox --build-arg APP_UID="$CCS_UID" -t "$candidate" \
       -f "$REPO_DIR/backend/ClaudeHomeServer/Dockerfile" "$REPO_DIR" >> "$BUILD_LOG" 2>&1; then
  tail -20 "$BUILD_LOG"
  alert "docker build --target sandbox для $sha9 упал — прод не тронут"
  exit 3
fi
candidate_id=$(docker image inspect -f '{{.Id}}' "$candidate")
log "образ $candidate = $candidate_id (APP_UID=$CCS_UID)"

# --- 6. Релиз агента ----------------------------------------------------------------------
step "6. релиз агента устройства"
want="1.$(git_ rev-list --count HEAD).0"
ptr=$(jq -r .version "$BUILD_DIR/agent-release.json" 2>/dev/null || true)
if [ "$ptr" != "$want" ] || [ ! -f "$AGENT_RELEASES_DIR/$want/manifest.json" ]; then
  alert "указатель агента в сборке $ptr, ждали $want — сервер и агент разъехались бы, прод не тронут"
  exit 3
fi
log "агент $want: $AGENT_RELEASES_DIR/$want, указатель в сборке совпадает"

# --- 7. Переключение ----------------------------------------------------------------------
step "7. переключение"
# Ходы могли начаться за время сборки — рестарт оборвёт именно их.
wait_turns || { alert "переключение на $sha9 отменено: идут ходы, сборка лежит в $BUILD_DIR, прод не тронут"; exit 3; }
left=$(( ANNOUNCE_AT + ANNOUNCE_MIN * 60 - $(date +%s) ))
if [ "$left" -gt 0 ]; then log "до объявленного времени $left с — жду"; sleep "$left"; fi
before=$(x_build)
SWITCH_LOG="/opt/ccs/deploy-$STAMP.log"
log "switch-release.sh: HEALTH_URL=$GATE_HEALTH_URL, кандидат $candidate, лог $SWITCH_LOG"
asccs env CCS_SWITCH_DETACHED=1 APP="$APP_DIR" STAGING="$BUILD_DIR" RELEASES="$RELEASES_DIR" \
  HEALTH_URL="$GATE_HEALTH_URL" SANDBOX_CANDIDATE="$candidate" LOG="$SWITCH_LOG" STAMP="$STAMP" \
  "$REPO_DIR/scripts/ops/switch-release.sh"
src_rc=$?
sed 's/^/  switch| /' "$SWITCH_LOG" 2>/dev/null
after=$(x_build)
log "switch-release.sh: код $src_rc; X-Build ${before:-нет} → ${after:-нет}"
case "$src_rc" in
  0) ;;
  1) alert "health-гейт на $sha9 провален, выполнен автооткат: X-Build ${after:-нет ответа} (был ${before:-?}), лог $SWITCH_LOG"
     exit 1 ;;
  *) alert "switch-release.sh на $sha9 вернул $src_rc (2 — неполная сборка, 3 — бэкап/снимок/образ, 4 — лок), X-Build ${after:-нет ответа}; лог $SWITCH_LOG"
     exit 4 ;;
esac
want_build=$(head -1 "$APP_DIR/build-id.txt")
if [ -z "$after" ] || [ "$after" = "$before" ] || [ "$after" != "$want_build" ]; then
  alert "после переключения X-Build '${after:-нет}' (было '$before', ждали '$want_build') — проверь вручную"
  exit 4
fi

# Ротация образов песочницы: держим latest, rollback и SANDBOX_KEEP последних тегов ревизий.
mapfile -t old_tags < <(docker images "$SANDBOX_REPO" --format '{{.CreatedAt}}|{{.Tag}}' \
  | grep -E '\|[0-9a-f]{7,40}$' | sort -r | cut -d'|' -f2 | tail -n +$((SANDBOX_KEEP + 1)))
for t in "${old_tags[@]}"; do docker rmi "$SANDBOX_REPO:$t" >/dev/null 2>&1 && log "образ $SANDBOX_REPO:$t удалён (ротация)"; done

# --- 8. Смоук -----------------------------------------------------------------------------
step "8. смоук"
fails=()
# Условия проверок — строки в одинарных кавычках, раскрываются eval внутри check (намеренно).
check() { if eval "$2"; then log "ok   $1"; else log "FAIL $1"; fails+=("$1"); fi; }
# shellcheck source=/dev/null
domain=$(set +u; [ -r "$HC_CONF" ] && . "$HC_CONF"; echo "${CCS_DOMAIN:-}")
check "health :5000 = 204" '[ "$(http_code "$HEALTH_URL")" = 204 ]'
if [ -n "$domain" ]; then
  check "health https://$domain = 204" \
    '[ "$(http_code --resolve "$domain:443:127.0.0.1" "https://$domain/api/health")" = 204 ]'
fi
check "build-id: sha=$sha8 ref=master dirty=False" \
  '[ "$(build_field "$APP_DIR" sha)/$(build_field "$APP_DIR" ref)/$(build_field "$APP_DIR" dirty)" = "$sha8/master/False" ]'
check "appsettings.Production.json в app нет" '[ ! -e "$APP_DIR/appsettings.Production.json" ]'
served=$(curl -s -m 10 -H 'Host: localhost' "${HEALTH_URL%/api/health}/agent/manifest.json" | jq -r .version 2>/dev/null)
check "агент: want=$want pointer=$(jq -r .version "$APP_DIR/agent-release.json") served=$served" \
  '[ "$(jq -r .version "$APP_DIR/agent-release.json")" = "$want" ] && [ "$served" = "$want" ]'
check "$SANDBOX_REPO:latest = кандидат" '[ "$(docker image inspect -f "{{.Id}}" "$SANDBOX_REPO:latest")" = "$candidate_id" ]'
sb_name=$(jq -r '.Sandbox.ContainerName // "cc-sandbox"' "$APP_DIR/appsettings.Local.json")
check "контейнер $sb_name снесён или уже на новом образе (поднимется первым container-ходом)" \
  '! docker inspect "$sb_name" >/dev/null 2>&1 || [ "$(docker inspect -f "{{.Image}}" "$sb_name")" = "$candidate_id" ]'
check "Dify /console/api/setup = 200" '[ "$(http_code http://127.0.0.1:8080/console/api/setup)" = 200 ]'
check "OnlyOffice /healthcheck = 200" '[ "$(http_code http://127.0.0.1:8090/healthcheck)" = 200 ]'
# Секреты сравниваются хешами и не печатаются.
check "JWT_SECRET DS = OnlyOffice:JwtSecret продукта" \
  '[ "$(docker exec onlyoffice-ds printenv JWT_SECRET 2>/dev/null | sha256sum)" = "$(jq -r ".OnlyOffice.JwtSecret // empty" "$APP_DIR/appsettings.Local.json" | sha256sum)" ]'
crashes=$(journalctl _UID="$CCS_UID" --since "@$T0" -o cat 2>/dev/null | grep -c -e 'Unhandled exception' -e 'Application startup exception')
check "журнал ccs с начала обновления: падений 0 (факт ${crashes:-0})" '[ "${crashes:-0}" = 0 ]'

if [ ${#fails[@]} -gt 0 ]; then
  alert "прод переключён на $sha9 (X-Build $after), но смоук красный: ${fails[*]}"
  exit 5
fi
log "=== ГОТОВО за $(( ($(date +%s) - T0) / 60 )) мин: $sha9, X-Build $before → $after, агент $want, образ $candidate ==="
exit 0
