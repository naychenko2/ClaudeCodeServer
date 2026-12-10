#!/usr/bin/env bash
# Проверка живости AI Home на площадке Selectel (шаг Р14). Запускается таймером
# ccs-healthcheck.timer каждые 5 минут от root (нужны журнал ядра и du по каталогам Docker).
#
# Exit: 0 — все проверки зелёные, 1 — хотя бы одна упала.
# Уведомление шлётся только при смене картины: появился новый набор упавших проверок —
# ALERT, всё вернулось — RECOVERED; тот же набор повторяется не чаще REMIND_MIN минут.
#
# Конфиг — /etc/ccs-healthcheck.conf (EnvironmentFile юнита, образец — README «Мониторинг»).
# Любую переменную ниже можно переопределить там или в окружении ручного запуска.
set -uo pipefail

# --- Цели проверок ---------------------------------------------------------------
LOCAL_HEALTH_URL=${LOCAL_HEALTH_URL:-http://127.0.0.1:5000/api/health}
CCS_DOMAIN=${CCS_DOMAIN:-}                         # внешний домен; пусто — проверка падает
DIFY_URL=${DIFY_URL:-http://127.0.0.1:8080/console/api/setup}
DS_URL=${DS_URL:-http://127.0.0.1:8090/healthcheck}
BACKUP_DIR=${BACKUP_DIR:-/srv/ccs-backup/data}     # Backup:Path продукта, архивы *.zip
# Штамп offsite: задание выгрузки (Р13) обновляет mtime файла после успешной выгрузки.
# Пусто — offsite не настроен: проверка пишет предупреждение в журнал, но не алертит.
OFFSITE_STAMP=${OFFSITE_STAMP:-}
DISK_PATHS=${DISK_PATHS:-"/ /srv/ccs /srv/ccs-dify /srv/ccs-backup"}
DIFY_DIR=${DIFY_DIR:-/srv/ccs-dify}

# --- Пороги ------------------------------------------------------------------------
TLS_MIN_DAYS=${TLS_MIN_DAYS:-14}
BACKUP_MAX_AGE_MIN=${BACKUP_MAX_AGE_MIN:-1560}     # 26 ч
OFFSITE_MAX_AGE_MIN=${OFFSITE_MAX_AGE_MIN:-1560}   # 26 ч
OOM_WINDOW=${OOM_WINDOW:-"-24h"}
DISK_MAX_PCT=${DISK_MAX_PCT:-85}
DIFY_BUDGET_GB=${DIFY_BUDGET_GB:-60}               # бюджет каталога, а не раздел (README «Dify»)
RAM_MAX_PCT=${RAM_MAX_PCT:-90}
RAM_SUSTAIN_SEC=${RAM_SUSTAIN_SEC:-600}            # RAM выше порога дольше 10 минут
REMIND_MIN=${REMIND_MIN:-360}
HTTP_TIMEOUT=${HTTP_TIMEOUT:-10}

# --- Канал уведомления (заменяемый) --------------------------------------------------
# Всегда: журнал (logger -t ccs-healthcheck, приоритет crit/notice) и файл ALERT_LOG.
# Дополнительно, если заданы: POST JSON {"text": ...} на ALERT_WEBHOOK_URL и/или
# ALERT_CMD — команда оболочки, текст уведомления приходит ей на stdin
# (например: ALERT_CMD='mail -s "AI Home RR" <адрес>' при настроенной почте).
STATE_DIR=${STATE_DIR:-/var/lib/ccs-healthcheck}
ALERT_LOG=${ALERT_LOG:-/var/log/ccs-healthcheck/alerts.log}
ALERT_WEBHOOK_URL=${ALERT_WEBHOOK_URL:-}
ALERT_CMD=${ALERT_CMD:-}

failures=()   # "ключ: подробность"
notes=()      # предупреждения без алерта

fail() { failures+=("$1: $2"); }
note() { notes+=("$1: $2"); }
now=$(date +%s)

http_code() { curl -s -o /dev/null -m "$HTTP_TIMEOUT" -w '%{http_code}' "$1" 2>/dev/null; }

check_http() { # ключ url ожидаемый_код
  local code
  code=$(http_code "$2")
  [[ "$code" == "$3" ]] || fail "$1" "$2 → ${code:-нет ответа}, ждали $3"
}

# Возраст самого свежего файла по маске, в минутах; пусто — файлов нет.
newest_age_min() {
  local newest
  newest=$(find "$1" -maxdepth 1 -type f -name "$2" -printf '%T@\n' 2>/dev/null | sort -n | tail -1)
  [[ -n "$newest" ]] || return 0
  echo $(( (now - ${newest%.*}) / 60 ))
}

# 1. Живость бэкенда, изнутри и снаружи
check_http local_health "$LOCAL_HEALTH_URL" 204
if [[ -n "$CCS_DOMAIN" ]]; then
  check_http external_health "https://$CCS_DOMAIN/api/health" 204
else
  fail external_health "CCS_DOMAIN не задан в конфиге"
fi

# 2. Срок TLS-сертификата
if [[ -n "$CCS_DOMAIN" ]]; then
  cert=$(timeout 20 openssl s_client -connect "$CCS_DOMAIN:443" -servername "$CCS_DOMAIN" \
         </dev/null 2>/dev/null | openssl x509 2>/dev/null)
  if [[ -z "$cert" ]]; then
    fail tls "не удалось получить сертификат $CCS_DOMAIN:443"
  elif ! openssl x509 -noout -checkend $(( TLS_MIN_DAYS * 86400 )) <<<"$cert" >/dev/null; then
    fail tls "сертификат истекает раньше чем через $TLS_MIN_DAYS дн. ($(openssl x509 -noout -enddate <<<"$cert"))"
  fi
fi

# 3. Свежесть локального бэкапа и offsite
age=$(newest_age_min "$BACKUP_DIR" '*.zip')
if [[ -z "$age" ]]; then
  fail backup "в $BACKUP_DIR нет архивов *.zip"
elif (( age > BACKUP_MAX_AGE_MIN )); then
  fail backup "последний архив $age мин назад, порог $BACKUP_MAX_AGE_MIN мин"
fi
if [[ -z "$OFFSITE_STAMP" ]]; then
  note offsite "OFFSITE_STAMP не задан — offsite не проверяется (Р13)"
elif [[ ! -e "$OFFSITE_STAMP" ]]; then
  fail offsite "нет штампа $OFFSITE_STAMP"
else
  age=$(( (now - $(stat -c %Y "$OFFSITE_STAMP")) / 60 ))
  (( age <= OFFSITE_MAX_AGE_MIN )) || fail offsite "последняя выгрузка $age мин назад, порог $OFFSITE_MAX_AGE_MIN мин"
fi

# 4. OOM-события ядра. Строка «oom-kill:» несёт oom_memcg/task_memcg — по ним видно slice.
oom=$(journalctl -k --since "$OOM_WINDOW" --no-pager -o cat 2>/dev/null | grep -i 'oom-kill:')
if [[ -n "$oom" ]]; then
  total=$(grep -c . <<<"$oom")
  agents=$(grep -c 'ccs-agents.slice' <<<"$oom")
  fail oom "за $OOM_WINDOW: $total OOM-kill, из них в ccs-agents.slice — $agents"
fi

# 5. Dify и OnlyOffice DS
check_http dify "$DIFY_URL" 200
check_http onlyoffice "$DS_URL" 200

# 6. Диск: все точки лежат на одном томе (README «Диск: один том»), но проверяются поимённо
for p in $DISK_PATHS; do
  [[ -e "$p" ]] || { fail "disk:$p" "каталога нет"; continue; }
  pct=$(df --output=pcent "$p" | tail -1 | tr -dc '0-9')
  (( pct <= DISK_MAX_PCT )) || fail "disk:$p" "занято $pct %, порог $DISK_MAX_PCT %"
done
if [[ -d "$DIFY_DIR" ]]; then
  used_kb=$(du -sk "$DIFY_DIR" 2>/dev/null | cut -f1)
  limit_kb=$(( DIFY_BUDGET_GB * 1024 * 1024 * DISK_MAX_PCT / 100 ))
  (( ${used_kb:-0} <= limit_kb )) || \
    fail dify_budget "$DIFY_DIR занимает $(( used_kb / 1024 / 1024 )) ГиБ, порог $DISK_MAX_PCT % от $DIFY_BUDGET_GB ГиБ"
fi

# 7. RAM выше порога дольше RAM_SUSTAIN_SEC
mkdir -p "$STATE_DIR"
read -r total_kb avail_kb < <(awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} END{print t, a}' /proc/meminfo)
ram_pct=$(( (total_kb - avail_kb) * 100 / total_kb ))
if (( ram_pct > RAM_MAX_PCT )); then
  [[ -f "$STATE_DIR/ram-high-since" ]] || echo "$now" > "$STATE_DIR/ram-high-since"
  since=$(cat "$STATE_DIR/ram-high-since")
  (( now - since < RAM_SUSTAIN_SEC )) || fail ram "занято $ram_pct % уже $(( (now - since) / 60 )) мин, порог $RAM_MAX_PCT %"
else
  rm -f "$STATE_DIR/ram-high-since"
fi

# --- Итог и уведомление --------------------------------------------------------------
for n in "${notes[@]}"; do logger -t ccs-healthcheck -p daemon.warning "предупреждение: $n"; done

notify() { # приоритет текст
  logger -t ccs-healthcheck -p "daemon.$1" -- "$2"
  mkdir -p "$(dirname "$ALERT_LOG")"
  printf '%s %s\n' "$(date -Is)" "$2" >> "$ALERT_LOG"
  if [[ -n "$ALERT_WEBHOOK_URL" ]]; then
    jq -n --arg t "$2" '{text: $t}' | curl -s -o /dev/null -m "$HTTP_TIMEOUT" -X POST \
      -H 'Content-Type: application/json' --data-binary @- "$ALERT_WEBHOOK_URL" \
      || logger -t ccs-healthcheck -p daemon.err "вебхук уведомления не ответил"
  fi
  if [[ -n "$ALERT_CMD" ]]; then
    printf '%s\n' "$2" | bash -c "$ALERT_CMD" \
      || logger -t ccs-healthcheck -p daemon.err "ALERT_CMD завершилась с ошибкой"
  fi
}

host=$(hostname)
keys=$(for f in "${failures[@]}"; do echo "${f%%:*}"; done | sort -u | paste -sd' ')
prev_keys=$(cat "$STATE_DIR/failed" 2>/dev/null || true)
last_sent=$(cat "$STATE_DIR/last-sent" 2>/dev/null || echo 0)

if (( ${#failures[@]} > 0 )); then
  text="[ALERT] AI Home $host: упало ${#failures[@]} — $(printf '%s; ' "${failures[@]}")"
  echo "$text"
  if [[ "$keys" != "$prev_keys" ]] || (( now - last_sent >= REMIND_MIN * 60 )); then
    notify crit "$text"
    echo "$now" > "$STATE_DIR/last-sent"
  fi
  echo "$keys" > "$STATE_DIR/failed"
  exit 1
fi

if [[ -n "$prev_keys" ]]; then
  notify notice "[RECOVERED] AI Home $host: все проверки снова зелёные (были: $prev_keys)"
  echo "$now" > "$STATE_DIR/last-sent"
fi
: > "$STATE_DIR/failed"
echo "OK: все проверки зелёные"
exit 0
