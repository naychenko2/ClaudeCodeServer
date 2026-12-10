#!/usr/bin/env bash
# Обновление Dify или OnlyOffice DS на площадке Selectel (шаг Р15, второй шаг окна —
# после продукта). Запускать от root на ВМ:
#
#   deploy/selectel/update-services.sh dify       <новый dify-compose.yml>
#   deploy/selectel/update-services.sh onlyoffice <новый onlyoffice-compose.yml>
#
# Новый compose — файл из master с поднятыми тегами (README «Dify» / «OnlyOffice» →
# «Обновление»). Порядок: проверка тегов → pull (до простоя) → stop → архив данных и .env →
# новый compose → up -d --force-recreate → health → проверки секретов. Провал после остановки — откат:
# прежний compose, данные из архива (миграции вниз Dify не откатывает), up -d, алерт.
#
# Секреты (.env) не трогаются никогда: SECRET_KEY Dify шифрует ключи провайдеров в БД,
# JWT_SECRET DS обязан совпадать с OnlyOffice:JwtSecret продукта. Проверка — хешами,
# значения не печатаются.
#
# Коды выхода: 0 — обновлено; 1 — провал, откат выполнен; 2 — отказ до остановки,
# ничего не тронуто; 3 — бэкап не удался, сервис поднят на прежней версии; 4 — откат не поднял сервис.
set -Euo pipefail

SVC="${1:-}"; NEW="${2:-}"
case "$SVC" in
  dify)       DIR=/opt/ccs-dify;       FILE=dify-compose.yml;       DATA=ccs-dify
              URL=http://127.0.0.1:8080/console/api/setup; WAIT_S="${WAIT_S:-600}" ;;
  onlyoffice) DIR=/opt/ccs-onlyoffice; FILE=onlyoffice-compose.yml; DATA=ccs-onlyoffice
              URL=http://127.0.0.1:8090/healthcheck;       WAIT_S="${WAIT_S:-300}" ;;
  *) sed -n '2,7p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2 ;;
esac
[ "$(id -u)" = 0 ] || { echo "запускать от root" >&2; exit 2; }
[ -r "$NEW" ] || { echo "нет нового compose: $NEW" >&2; exit 2; }
NEW="$(readlink -f "$NEW")"

APP_DIR="${APP_DIR:-/opt/ccs/app}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:5000/api/health}"
BACKUP_ROOT="${BACKUP_ROOT:-/srv/ccs-backup}"
HC_CONF="${HC_CONF:-/etc/ccs-healthcheck.conf}"
LOG_DIR="${LOG_DIR:-/var/log/ccs-update}"
STAMP="$(date +%Y%m%d-%H%M%S)"
ARCHIVE="$BACKUP_ROOT/$SVC-$STAMP.tar.gz"
install -d -m 750 "$LOG_DIR"
exec > >(tee -a "$LOG_DIR/$SVC-$STAMP.log") 2>&1

log() { echo "[$(date +%H:%M:%S)] $*"; }
alert() {
  local text
  text="[UPDATE] AI Home $(hostname): $SVC: $1"
  log "АЛЕРТ: $1"
  logger -t ccs-update -p daemon.crit -- "$text"
  (
    set +u
    ALERT_WEBHOOK_URL="" ALERT_CMD="" ALERT_LOG=""
    # shellcheck source=/dev/null
    [ -r "$HC_CONF" ] && . "$HC_CONF"
    ALERT_LOG="${ALERT_LOG:-/var/log/ccs-healthcheck/alerts.log}"
    mkdir -p "$(dirname "$ALERT_LOG")" && printf '%s %s\n' "$(date -Is)" "$text" >> "$ALERT_LOG"
    [ -z "$ALERT_WEBHOOK_URL" ] || jq -n --arg t "$text" '{text: $t}' | curl -s -o /dev/null -m 10 -X POST \
      -H 'Content-Type: application/json' --data-binary @- "$ALERT_WEBHOOK_URL" || true
    [ -z "$ALERT_CMD" ] || printf '%s\n' "$text" | bash -c "$ALERT_CMD" || true
  )
}
compose() { docker compose --project-directory "$DIR" --env-file "$DIR/.env" -f "$1" "${@:2}"; }
code() { curl -s -o /dev/null -m 10 -w '%{http_code}' "$1" 2>/dev/null || true; }
wait_up() {
  local deadline=$(( $(date +%s) + WAIT_S )) c
  while [ "$(date +%s)" -lt "$deadline" ]; do
    c=$(code "$URL"); [ "$c" = 200 ] && { log "health $URL = 200"; return 0; }
    sleep 5
  done
  log "health $URL = ${c:-нет ответа} за $WAIT_S с"; return 1
}
env_sha() { sha256sum "$DIR/.env" | cut -d' ' -f1; }
# JWT DS = секрет продукта; сравнение хешей, значения не печатаются.
jwt_ok() {
  [ "$(docker exec onlyoffice-ds printenv JWT_SECRET 2>/dev/null | sha256sum)" = \
    "$(jq -r '.OnlyOffice.JwtSecret // empty' "$APP_DIR/appsettings.Local.json" | sha256sum)" ]
}

log "=== $SVC: $DIR/$FILE → $NEW ==="
exec 8>/run/lock/ccs-update.lock
flock -n 8 || { log "ОТКАЗ: идёт обновление продукта или другого сервиса (/run/lock/ccs-update.lock)"; exit 2; }
{ [ -f "$DIR/$FILE" ] && [ -f "$DIR/.env" ]; } || { log "ОТКАЗ: нет $DIR/$FILE или $DIR/.env"; exit 2; }

# Сначала продукт: сервисы обновляются на живом, уже обновлённом продукте.
[ "$(code "$HEALTH_URL")" = 204 ] || { log "ОТКАЗ: продукт не отвечает 204 на $HEALTH_URL — сначала update.sh"; exit 2; }

# Теги — только фиксированные: без тега и `latest` нельзя (обновление должно быть повторяемым).
mapfile -t images < <(compose "$NEW" config --images 2>/dev/null)
[ ${#images[@]} -gt 0 ] || { log "ОТКАЗ: docker compose config не разобрал $NEW"; exit 2; }
for img in "${images[@]}"; do
  tag="${img##*:}"
  if [ "$tag" = "$img" ] || [ "$tag" = latest ] || ! [[ "$tag" =~ [0-9] ]]; then
    log "ОТКАЗ: образ $img без фиксированного тега"; exit 2
  fi
done
mapfile -t old_images < <(compose "$DIR/$FILE" config --images 2>/dev/null)
log "было:  ${old_images[*]}"
log "стало: ${images[*]}"
[ "$SVC" != onlyoffice ] || log "ВНИМАНИЕ: открытые сессии правки DS при пересоздании теряются — окно без редакторов"

log "pull новых образов (до простоя)"
compose "$NEW" pull -q || { log "ОТКАЗ: pull не прошёл — ничего не тронуто"; exit 2; }
env_before=$(env_sha)

log "stop и архив $ARCHIVE"
compose "$DIR/$FILE" stop
install -d -m 700 "$BACKUP_ROOT/secrets"
if ! tar -C /srv -czf "$ARCHIVE" "$DATA" || ! install -m 600 "$DIR/.env" "$BACKUP_ROOT/secrets/$SVC-env-$STAMP"; then
  rm -f "$ARCHIVE"
  compose "$DIR/$FILE" start
  alert "архив $DATA не создан — обновление отменено, поднят прежний"
  exit 3
fi
log "архив: $(du -h "$ARCHIVE" | cut -f1); .env → $BACKUP_ROOT/secrets/$SVC-env-$STAMP"

cp -p "$DIR/$FILE" "$DIR/$FILE.prev-$STAMP"
install -m 644 "$NEW" "$DIR/$FILE"
ok=1
# Всегда новый контейнер: DS, запущенный после stop тем же контейнером, отвечал 502 больше
# 5 минут (учения Р15), а пересозданный — 200 за секунды; при смене тега пересоздание и так идёт.
compose "$DIR/$FILE" up -d --force-recreate || ok=0
[ "$ok" = 0 ] || wait_up || ok=0
[ "$ok" = 0 ] || [ "$(env_sha)" = "$env_before" ] || { log ".env изменился"; ok=0; }
if [ "$ok" = 1 ] && [ "$SVC" = onlyoffice ]; then jwt_ok || { log "JWT_SECRET DS ≠ OnlyOffice:JwtSecret продукта"; ok=0; }; fi
if [ "$ok" = 1 ]; then
  log "=== ГОТОВО: $SVC на ${images[*]}; прежний compose — $DIR/$FILE.prev-$STAMP, архив — $ARCHIVE ==="
  exit 0
fi

log "!!! обновление $SVC не поднялось — откат на прежний compose и данные из архива"
compose "$DIR/$FILE" down
install -m 644 "$DIR/$FILE.prev-$STAMP" "$DIR/$FILE"
rm -rf "/srv/${DATA:?}" && tar -C /srv -xzf "$ARCHIVE"
if compose "$DIR/$FILE" up -d && wait_up; then
  alert "обновление на ${images[*]} не поднялось — откачено на ${old_images[*]}, данные из $ARCHIVE"
  exit 1
fi
alert "обновление и откат НЕ подняли сервис — нужен человек (архив $ARCHIVE, compose $DIR/$FILE.prev-$STAMP)"
exit 4
