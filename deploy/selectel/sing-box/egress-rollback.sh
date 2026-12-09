#!/bin/sh
# Откат egress площадки: гасит sing-box и снимает его из автозапуска.
# Сеть возвращается к прямому выходу через eth0 (TUN-маршруты sing-box снимает сам
# при остановке). Правила pref 100 безвредны без TUN, но тоже снимаются.
# Запускается вручную или страховочным таймером:
#   systemd-run --on-active=600 --unit=egress-safety-rollback /usr/local/sbin/egress-rollback.sh
set -u
systemctl disable --now sing-box.service
for p in 22 80 443; do
  while /usr/sbin/ip rule del pref 100 ipproto tcp sport "$p" lookup main 2>/dev/null; do :; done
done
# Страховка, если процесс умер, не убрав за собой интерфейс и правила auto_route
# (sing-box ставит их с приоритета 9000, iproute2_rule_index по умолчанию).
/usr/sbin/ip link del tun0 2>/dev/null || true
for pref in $(/usr/sbin/ip rule show | awk -F: '$1 >= 9000 && $1 < 9100 { print $1 }'); do
  /usr/sbin/ip rule del pref "$pref" 2>/dev/null || true
done
logger -t egress-rollback "sing-box остановлен и снят с автозапуска"
