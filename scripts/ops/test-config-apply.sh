#!/usr/bin/env bash
# Проверка config-apply.sh на временном каталоге с подставным HA-хуком и systemctl.
# Боевой хук и прод не трогаются НИКОГДА (CCS_HA_HOOK указывает на подставной).
# Запуск: bash scripts/ops/test-config-apply.sh
set -u
S=$(dirname "$(readlink -f "$0")")/config-apply.sh
T=$(mktemp -d /tmp/cfgapply-XXXXXX)
trap 'kill $SPID 2>/dev/null; rm -rf "$T"' EXIT
fail=0
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fail=1; fi; }

mkdir -p $T/app $T/work $T/srv/api $T/shim
PORT=$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')
python3 -m http.server $PORT --bind 127.0.0.1 --directory $T/srv >/dev/null 2>&1 & SPID=$!

# Подставной хук: пишет вызовы; prepare падает, если есть файл-маркер «разошлось».
cat > $T/shim/hook <<EOF
#!/bin/sh
echo "\$1" >> $T/hook-calls
[ "\$1" = prepare ] && [ -e $T/diverged ] && { echo "active source differs" >&2; exit 1; }
exit 0
EOF
# Подставной systemctl: start «поднимает» сервер, если в конфиге нет слова BROKEN.
cat > $T/shim/systemctl <<EOF
#!/bin/sh
case "\$1" in
  stop) rm -f $T/srv/api/health ;;
  start) grep -q BROKEN $T/app/appsettings.Local.json || echo ok > $T/srv/api/health ;;
esac
exit 0
EOF
chmod +x $T/shim/*

run() {
  rm -f $T/hook-calls
  APP=$T/app WORK=$T/work LOCK=$T/work/deploy.lock LOG=$T/work/log CCS_SYSTEMCTL=$T/shim/systemctl \
  HEALTH_URL=http://127.0.0.1:$PORT/api/health HEALTH_TRIES=3 HEALTH_SLEEP=0.3 \
  CCS_HA_HOOK=$T/shim/hook CCS_HA_SUDO="" CCS_CONFIG_NO_DETACH=1 bash "$S" "$@" >$T/out 2>&1
  echo $?
}
calls() { cat $T/hook-calls 2>/dev/null | tr '\n' ' '; }
reset() { echo '{"A":1}' > $T/app/appsettings.Local.json; echo '{"m":1}' > $T/app/.mcp.json; rm -f $T/diverged; echo ok > $T/srv/api/health; }
sleep 0.5

# 1. Успех: файл подменён, хук begin/prepare→confirm/end.
reset; echo '{"A":2}' > $T/new.json
rc=$(run $T/new.json)
check "успех: код 0" '[ "$rc" = 0 ]'
check "успех: новый файл на месте" 'grep -q "\"A\":2" $T/app/appsettings.Local.json'
check "успех: хук prepare begin confirm end" '[ "$(calls)" = "prepare begin confirm end " ]'
check "успех: прежний сохранён рядом" 'ls $T/app/appsettings.Local.json.bak-*-config-apply >/dev/null 2>&1'
check "успех: права 600" '[ "$(stat -c %a $T/app/appsettings.Local.json)" = 600 ]'

# 2. Новый конфиг не поднимает сервер: прежний возвращён, rollback, код 1.
reset; echo '{"A":"BROKEN"}' > $T/bad.json
rc=$(run $T/bad.json)
check "откат: код 1" '[ "$rc" = 1 ]'
check "откат: прежний файл вернулся" 'grep -q "\"A\":1" $T/app/appsettings.Local.json'
check "откат: хук begin rollback confirm end" '[ "$(calls)" = "prepare begin rollback confirm end " ]'

# 3. Отказы до изменений: не JSON, без изменений, расхождение с релизом.
reset; echo 'not json' > $T/nj.json
rc=$(run $T/nj.json)
check "не JSON: код 2 и хук не зван" '[ "$rc" = 2 ] && [ ! -e $T/hook-calls ]'
cp $T/app/appsettings.Local.json $T/same.json
rc=$(run $T/same.json)
check "без изменений: код 2" '[ "$rc" = 2 ]'
touch $T/diverged; echo '{"A":3}' > $T/new3.json
rc=$(run $T/new3.json)
check "расхождение с релизом: код 2, begin не зван" '[ "$rc" = 2 ] && [ "$(calls)" = "prepare " ]'
check "расхождение: боевой файл не тронут" 'grep -q "\"A\":1" $T/app/appsettings.Local.json'

# 4. Только .mcp.json.
reset; echo '{"m":2}' > $T/mcp.json
rc=$(run --mcp $T/mcp.json)
check "mcp: код 0 и файл подменён" '[ "$rc" = 0 ] && grep -q "\"m\":2" $T/app/.mcp.json'

# 5. Занятый deploy.lock — код 4, ничего не тронуто.
reset; echo '{"A":5}' > $T/new5.json
exec 8>$T/work/deploy.lock; flock -x 8
rc=$(run $T/new5.json)
check "занятый lock: код 4, файл не тронут" '[ "$rc" = 4 ] && grep -q "\"A\":1" $T/app/appsettings.Local.json'
# prepare переписывает намерение старта HA: посреди чужой выкатки он срывает её confirm.
check "занятый lock: HA-хук не зван вовсе (даже prepare)" '[ -z "$(calls)" ]'
exec 8>&-

[ $fail = 0 ] && echo "ВСЕ ПРОВЕРКИ ЗЕЛЁНЫЕ" || { echo "--- последний вывод:"; cat $T/out; exit 1; }
