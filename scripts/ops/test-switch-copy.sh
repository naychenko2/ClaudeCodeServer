#!/usr/bin/env bash
# Проверка копирования switch-release.sh на временном каталоге (прод не трогаем).
# Критерий: боевые appsettings.Local.json*, .mcp.json, backups-secrets, logs/, data/ в app
# переживают копирование, даже если в staging лежат их устаревшие копии; новая сборка доезжает.
# Аргумент: путь к проверяемому switch-release.sh (по умолчанию — соседний).
set -u
S=${1:-$(dirname "$(readlink -f "$0")")/switch-release.sh}
# HA-хук машины тест не трогает НИКОГДА: на боевом worker он открыл бы выкатку живого прода
# (так и случилось 2026-11-29). HA проверяется отдельным кейсом с подставным хуком.
export CCS_HA_HOOK=/nonexistent/ccs-sync-deploy-hook
T=$(mktemp -d /tmp/switchtest-XXXXXX)
mkdir -p $T/app/{logs,data,wwwroot,mcp-dify} $T/staging/{wwwroot,modules/notes,modules/spend,logs,data} $T/releases $T/srv/api $T/shim
echo OLD > $T/app/ClaudeHomeServer.dll; echo old-build > $T/app/build-id.txt
echo "CONFIG-A (боевой)" > $T/app/appsettings.Local.json; echo BAK-A > $T/app/appsettings.Local.json.bak-x
echo MCP-A > $T/app/.mcp.json; echo SECRETS-A > $T/app/backups-secrets
echo LOG-A > $T/app/logs/a.log; echo DATA-A > $T/app/data/d.json
echo OLDWWW > $T/app/wwwroot/old.js; echo keep > $T/app/mcp-dify/keep.txt
echo NEW > $T/staging/ClaudeHomeServer.dll; echo new-build > $T/staging/build-id.txt; echo NEWFILE > $T/staging/ClaudeHomeServer.New.dll
echo "CONFIG-B (устаревший)" > $T/staging/appsettings.Local.json; echo BAK-B > $T/staging/appsettings.Local.json.bak-y
echo MCP-B > $T/staging/.mcp.json; echo SECRETS-B > $T/staging/backups-secrets
echo LOG-B > $T/staging/logs/b.log; echo DATA-B > $T/staging/data/e.json; echo NEWWWW > $T/staging/wwwroot/new.js
printf '#!/bin/sh\nexit 0\n' > $T/shim/systemctl; chmod +x $T/shim/systemctl; echo ok > $T/srv/api/health
# Шим docker: записывает вызовы (rm -f <имя>) в $T/docker-calls, не трогая боевой/дев-контейнер.
printf '#!/bin/sh\necho "$@" >> %s/docker-calls\nexit 0\n' "$T" > $T/shim/docker; chmod +x $T/shim/docker
# Шим dotnet: режимы --snapshot / --backup (бэкап данных) — пишет, какой вызван (backup-flag), и exit 0; иначе no-op.
printf '#!/bin/sh\nfor a in "$@"; do case "$a" in --backup|--snapshot) echo "$a" > %s/backup-flag; exit 0;; esac; done\nexit 0\n' "$T" > $T/shim/dotnet; chmod +x $T/shim/dotnet
PORT=$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')
python3 -m http.server $PORT --bind 127.0.0.1 --directory $T/srv >/dev/null 2>&1 & SPID=$!
sleep 1
CCS_SWITCH_DETACHED=1 PATH="$T/shim:$PATH" APP=$T/app STAGING=$T/staging RELEASES=$T/releases LOG=$T/deploy.log STAMP=20261014-999999 \
 CCS_SYSTEMCTL="$T/shim/systemctl" HEALTH_URL=http://127.0.0.1:$PORT/api/health HEALTH_TRIES=3 HEALTH_SLEEP=1 bash "$S" >/dev/null; echo "switch rc=$?"
kill $SPID
bad=0
chk(){ if [ -e "$1" ] && [ "$(cat "$1")" = "$2" ]; then echo "OK   $1 = $2"; else echo "FAIL $1 = $(cat "$1" 2>/dev/null) (ждали $2)"; bad=1; fi; }
none(){ if [ ! -e "$1" ]; then echo "OK   нет $1"; else echo "FAIL есть $1"; bad=1; fi; }
cd $T/app
chk appsettings.Local.json "CONFIG-A (боевой)"; chk appsettings.Local.json.bak-x BAK-A; none appsettings.Local.json.bak-y
chk .mcp.json MCP-A; chk backups-secrets SECRETS-A; chk logs/a.log LOG-A; chk data/d.json DATA-A; none logs/b.log; none data/e.json
chk ClaudeHomeServer.dll NEW; chk build-id.txt new-build; chk ClaudeHomeServer.New.dll NEWFILE; chk wwwroot/new.js NEWWWW; none wwwroot/old.js; chk mcp-dify/keep.txt keep
chk $T/releases/20261014-999999/appsettings.Local.json "CONFIG-A (боевой)"

# --- Кейс 2: rsync недоступен — отказ ДО остановки сервиса, app не тронут ---
mkdir -p $T/app2 $T/nopath $T/releases2; echo OLD > $T/app2/ClaudeHomeServer.dll
for b in bash sh date mkdir cp du cut curl seq sleep head tr cat dirname readlink sed grep flock python3 rm env mktemp; do
  p=$(command -v $b) && ln -sf "$p" $T/nopath/$b
done
printf '#!/bin/sh\ntouch %s/stopped\n' "$T" > $T/shim/systemctl-spy; chmod +x $T/shim/systemctl-spy
CCS_SWITCH_DETACHED=1 PATH=$T/nopath APP=$T/app2 STAGING=$T/staging RELEASES=$T/releases2 LOG=$T/deploy2.log STAMP=20261014-999998 \
 CCS_SYSTEMCTL="$T/shim/systemctl-spy" HEALTH_URL=http://127.0.0.1:1/h HEALTH_TRIES=1 HEALTH_SLEEP=1 $T/nopath/bash "$S" >/dev/null; rc=$?
if [ $rc = 1 ]; then echo "OK   rsync нет: rc=1"; else echo "FAIL rsync нет: rc=$rc (ждали 1)"; bad=1; fi
chk $T/app2/ClaudeHomeServer.dll OLD; none $T/stopped
if grep -q "rsync не установлен" $T/deploy2.log; then echo "OK   отказ записан в лог"; else echo "FAIL нет записи об отказе"; bad=1; fi

# --- Кейс 3: rsync упал после остановки — откат на прежний билд, ccs.service не стартует с недокопированным app ---
mkdir -p $T/app3 $T/shimfail $T/releases3; echo OLD3 > $T/app3/ClaudeHomeServer.dll
printf '#!/bin/sh\nexit 23\n' > $T/shimfail/rsync; chmod +x $T/shimfail/rsync
printf '#!/bin/sh\necho "$@" >> %s/calls3\n' "$T" > $T/shim/systemctl-rec; chmod +x $T/shim/systemctl-rec
# PATH: shimfail (rsync exit 23) + shim (dotnet --backup, docker) — иначе data-backup
# не находит шим dotnet и валит выкатку exit 3 до rsync.
CCS_SWITCH_DETACHED=1 PATH=$T/shimfail:$T/shim:$PATH APP=$T/app3 STAGING=$T/staging RELEASES=$T/releases3 LOG=$T/deploy3.log STAMP=20261014-999997 \
 CCS_SYSTEMCTL="$T/shim/systemctl-rec" HEALTH_URL=http://127.0.0.1:1/h HEALTH_TRIES=1 HEALTH_SLEEP=1 bash "$S" >/dev/null; rc=$?
if [ $rc = 1 ]; then echo "OK   rsync упал: rc=1"; else echo "FAIL rsync упал: rc=$rc (ждали 1)"; bad=1; fi
chk $T/app3/ClaudeHomeServer.dll OLD3
if grep -q "ОТКАЧЕНО" $T/deploy3.log; then echo "OK   откат записан в лог"; else echo "FAIL нет записи об откате"; bad=1; fi
# stop (выкатка), stop (откат), start (после отката): стартов до отката быть не должно
if [ "$(grep -c '^start' $T/calls3)" = 1 ]; then echo "OK   start только после отката"; else echo "FAIL start вызван $(grep -c '^start' $T/calls3) раз(а)"; bad=1; fi

# --- Кейс 4: новые шаги — бэкап данных, снос контейнера песочницы, запись снимка в releases ---
# app4 — с НАСТОЯЩИМ JSON appsettings.Local.json (Sandbox:ContainerName=cc-sandbox-test) и
# ClaudeHomeServer.dll (чтобы data-backup сработал, а не «первый деплой»). staging4 — минимальный
# полный (гейт staging). Журнал активен: проверяем, что снимок попал в releases.
mkdir -p $T/app4 $T/staging4/{wwwroot,modules/notes,modules/spend} $T/releases4
echo '{"Sandbox":{"ContainerName":"cc-sandbox-test"}}' > $T/app4/appsettings.Local.json
echo OLD4 > $T/app4/ClaudeHomeServer.dll; printf -- '-\0-\0s\0n\0a\0p\0s\0h\0o\0t\0' >> $T/app4/ClaudeHomeServer.dll; printf '20261014-888887\nsha=abcd1234\nref=main\ndirty=False\n' > $T/app4/build-id.txt
echo NEW4 > $T/staging4/ClaudeHomeServer.dll; printf '20261014-888888\nsha=ef567890\nref=main\ndirty=False\n' > $T/staging4/build-id.txt
cp "$(dirname "$(readlink -f "$S")")/deploy-journal.py" $T/releases4/deploy-journal.py
printf '{"current":{"id":"case4","phase":"queued"},"history":[],"releases":[]}\n' > $T/releases4/deploy-state.json
CCS_SWITCH_DETACHED=1 PATH="$T/shim:$PATH" APP=$T/app4 STAGING=$T/staging4 RELEASES=$T/releases4 LOG=$T/deploy4.log STAMP=20261014-888888 \
 CCS_SYSTEMCTL="$T/shim/systemctl" CCS_DEPLOY_JOURNAL=$T/releases4/deploy-journal.py CCS_DEPLOY_STATE_PATH=$T/releases4/deploy-state.json \
 HEALTH_URL=http://127.0.0.1:1/h HEALTH_TRIES=1 HEALTH_SLEEP=1 bash "$S" >/dev/null; echo "case4 rc=$?"
# Бэкап данных отработал; по умолчанию (BACKUP_MODE не задан) — инкрементальный снимок
if [ "$(cat $T/backup-flag 2>/dev/null)" = "--snapshot" ]; then echo "OK   data-backup: по умолчанию вызван dotnet --snapshot"; else echo "FAIL data-backup: ждали --snapshot, получили '$(cat $T/backup-flag 2>/dev/null)'"; bad=1; fi
# Контейнер песочницы снесён по имени из конфига, ДВАЖДЫ (stop-sandbox до снимка + sandbox-container после swap)
docker_calls=$(grep -c "rm -f cc-sandbox-test" $T/docker-calls 2>/dev/null || echo 0)
if [ "$docker_calls" = "2" ]; then echo "OK   песочница: docker rm -f cc-sandbox-test ×2 (stop-sandbox + sandbox-container)"; else echo "FAIL песочница: docker rm -f cc-sandbox-test вызван $docker_calls раз(а), ждали 2"; bad=1; fi
# Снимок записан в список releases: id=метка, sha=из build-id.txt снимка, path=каталог снимка
rel_check=$(python3 -I -c '
import json, sys
d = json.load(open(sys.argv[1]))
r = d.get("releases", [])
if not r:
    print("FAIL: releases пуст"); sys.exit(0)
x = r[0]
ok = (x.get("id") == "20261014-888888" and x.get("sha") == "abcd1234" and x.get("path") == sys.argv[2])
print("OK" if ok else "FAIL: %s" % x)
' "$T/releases4/deploy-state.json" "$T/releases4/20261014-888888" 2>/dev/null)
case "$rel_check" in
  OK) echo "OK   releases: снимок записан (id=20261014-888888, sha=abcd1234, path=каталог снимка)";;
  *) echo "FAIL releases: $rel_check"; bad=1;;
esac

# --- Кейс 4б: прод БЕЗ поддержки --snapshot (первая выкатка с фичей) — молча падаем на zip, а не гоним неизвестный флаг ---
rm -f $T/backup-flag
mkdir -p $T/app4b $T/staging4b/{wwwroot,modules/notes,modules/spend} $T/releases4b
echo OLD4B > $T/app4b/ClaudeHomeServer.dll; echo NEW4B > $T/staging4b/ClaudeHomeServer.dll
CCS_SWITCH_DETACHED=1 PATH="$T/shim:$PATH" APP=$T/app4b STAGING=$T/staging4b RELEASES=$T/releases4b LOG=$T/deploy4b.log STAMP=20261014-555555 \
 CCS_SYSTEMCTL="$T/shim/systemctl" HEALTH_URL=http://127.0.0.1:1/h HEALTH_TRIES=1 HEALTH_SLEEP=1 bash "$S" >/dev/null; echo "case4b rc=$?"
if [ "$(cat $T/backup-flag 2>/dev/null)" = "--backup" ] && grep -q "не знает --snapshot" $T/deploy4b.log; then echo "OK   старый прод без --snapshot: бэкап ушёл через --backup, причина в логе"; else echo "FAIL старый прод: флаг '$(cat $T/backup-flag 2>/dev/null)'"; bad=1; fi

# --- Кейс 5: BACKUP_MODE=zip — откат к прежнему полному архиву (--backup) ---
rm -f $T/backup-flag
mkdir -p $T/app5 $T/staging5/{wwwroot,modules/notes,modules/spend} $T/releases5
echo OLD5 > $T/app5/ClaudeHomeServer.dll; echo NEW5 > $T/staging5/ClaudeHomeServer.dll
CCS_SWITCH_DETACHED=1 BACKUP_MODE=zip PATH="$T/shim:$PATH" APP=$T/app5 STAGING=$T/staging5 RELEASES=$T/releases5 LOG=$T/deploy5.log STAMP=20261014-777777 \
 CCS_SYSTEMCTL="$T/shim/systemctl" HEALTH_URL=http://127.0.0.1:1/h HEALTH_TRIES=1 HEALTH_SLEEP=1 bash "$S" >/dev/null; echo "case5 rc=$?"
if [ "$(cat $T/backup-flag 2>/dev/null)" = "--backup" ]; then echo "OK   BACKUP_MODE=zip: вызван dotnet --backup"; else echo "FAIL BACKUP_MODE=zip: получили '$(cat $T/backup-flag 2>/dev/null)'"; bad=1; fi

# --- Кейс 7: HA-хук и образ песочницы — удачная выкатка и откат ---
# Подставной хук пишет глаголы; подставной docker отвечает ID по тегу и пишет tag-вызовы.
ha_case() { # $1 — имя, $2 — URL health
  local d=$T/ha-$1
  mkdir -p $d/app $d/staging/{wwwroot,modules/notes,modules/spend} $d/releases $d/bin
  echo OLD > $d/app/ClaudeHomeServer.dll; echo NEW > $d/staging/ClaudeHomeServer.dll
  printf '#!/bin/sh\necho "$1" >> %s/hook\n' "$d" > $d/hook.sh; chmod +x $d/hook.sh
  cat > $d/bin/docker <<EOS
#!/bin/sh
echo "\$@" >> $d/docker
case "\$1 \$2" in
  "image inspect") case "\$5" in *candidate) echo sha256:new;; *latest) echo sha256:old;; *) exit 1;; esac;;
esac
exit 0
EOS
  chmod +x $d/bin/docker
  printf '#!/bin/sh\nexit 0\n' > $d/bin/dotnet; chmod +x $d/bin/dotnet
  CCS_SWITCH_DETACHED=1 PATH="$d/bin:$T/shim:$PATH" APP=$d/app STAGING=$d/staging RELEASES=$d/releases LOG=$d/deploy.log STAMP=20261129-00000$3 \
   CCS_SYSTEMCTL="$T/shim/systemctl" CCS_HA_HOOK=$d/hook.sh CCS_HA_SUDO= SANDBOX_CANDIDATE=claude-sandbox:candidate \
   HEALTH_URL=$2 HEALTH_TRIES=2 HEALTH_SLEEP=1 bash "$S" >/dev/null; echo $? > $d/rc
}
same(){ if [ "$1" = "$2" ]; then echo "OK   $3"; else echo "FAIL $3: '$1' (ждали '$2')"; bad=1; fi; }
python3 -m http.server $PORT --bind 127.0.0.1 --directory $T/srv >/dev/null 2>&1 & SPID=$!
sleep 1
ha_case ok http://127.0.0.1:$PORT/api/health 1
kill $SPID
ha_case fail http://127.0.0.1:1/h 2
same "$(cat $T/ha-ok/rc)" 0 "HA удача: rc=0"
same "$(tr '\n' ' ' < $T/ha-ok/hook)" "begin confirm end " "HA удача: begin → confirm → end"
same "$(grep '^tag' $T/ha-ok/docker | tr '\n' ';')" "tag sha256:old claude-sandbox:rollback;tag claude-sandbox:candidate claude-sandbox:latest;" "HA удача: прежний образ закреплён, кандидат стал latest"
same "$(cat $T/ha-fail/rc)" 1 "HA откат: rc=1"
same "$(tr '\n' ' ' < $T/ha-fail/hook)" "begin rollback " "HA откат: begin → rollback, без confirm у мёртвого прода"
same "$(grep '^tag' $T/ha-fail/docker | tail -1)" "tag sha256:old claude-sandbox:latest" "HA откат: latest возвращён на прежний образ"
same "$(cat $T/ha-fail/app/ClaudeHomeServer.dll)" OLD "HA откат: прежняя сборка на месте"
if grep -q "НЕ ПОДНЯЛСЯ" $T/ha-fail/deploy.log; then echo "OK   HA откат: неподнявшийся откат назван в логе"; else echo "FAIL HA откат: нет пометки о неподнявшемся откате"; bad=1; fi

# --- Кейс 6: неизвестный BACKUP_MODE — отказ кодом 3 ДО остановки, бэкап не вызван, прод не тронут ---
rm -f $T/backup-flag
mkdir -p $T/app6 $T/staging6/{wwwroot,modules/notes,modules/spend} $T/releases6
echo OLD6 > $T/app6/ClaudeHomeServer.dll; echo NEW6 > $T/staging6/ClaudeHomeServer.dll
CCS_SWITCH_DETACHED=1 BACKUP_MODE=zpi PATH="$T/shim:$PATH" APP=$T/app6 STAGING=$T/staging6 RELEASES=$T/releases6 LOG=$T/deploy6.log STAMP=20261014-666666 \
 CCS_SYSTEMCTL="$T/shim/systemctl" HEALTH_URL=http://127.0.0.1:1/h HEALTH_TRIES=1 HEALTH_SLEEP=1 bash "$S" >/dev/null; rc6=$?
if [ "$rc6" = 3 ] && [ ! -e $T/backup-flag ] && [ "$(cat $T/app6/ClaudeHomeServer.dll)" = OLD6 ]; then echo "OK   BACKUP_MODE=zpi: отказ кодом 3, прод не тронут"; else echo "FAIL BACKUP_MODE=zpi: rc=$rc6"; bad=1; fi

[ $bad = 0 ] && echo "ИТОГ: ЗЕЛЁНО" || echo "ИТОГ: КРАСНО"
rm -rf "$T"
exit $bad
