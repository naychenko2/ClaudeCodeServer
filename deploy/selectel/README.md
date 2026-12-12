# Установка AI Home под Russia Running (Selectel)

Каталог `deploy/selectel/` — артефакты чистой установки AI Home для заказчика
Russia Running на ВМ Selectel (Linux). Порядок шагов — Р1–Р16 плана
«Развёртывание AI Home для Russia Running» (фича `b26af270`).

Боевой контур naychenko.me этой установкой не затрагивается: ни DNS-зона, ни
машина, ни ключи у него с площадкой Selectel не общие.

## Доступы

Машину готовит заказчик. Мы отдаём ему публичный ключ и требования, вход — только
по SSH-ключу, без паролей.

### SSH-ключ площадки

| Что | Значение |
|---|---|
| Метка (комментарий ключа) | `ccs-selectel-rr` |
| Тип | ed25519, без парольной фразы (нужен `BatchMode` для `deploy-linux.sh`) |
| Приватный ключ | `~/.ssh/id_ed25519_ccs-selectel-rr` на нашей машине `worker` (пользователь `an`), права 600, каталог `~/.ssh` — 700. В репозиторий и бэкапы `data/` не едет |
| Публичный ключ | [`deploy/selectel/ssh/ccs-selectel-rr.pub`](ssh/ccs-selectel-rr.pub) в репозитории (копия `~/.ssh/id_ed25519_ccs-selectel-rr.pub`), строка ниже |
| Отпечаток | `SHA256:higw82/G1tNrIaDeeIrJfPDIouSHhnV1HoUP0N9TKKk` (`ssh-keygen -lf …pub`) |
| Сгенерирован | 2026-12-08 (Р1) |

Публичный ключ для заказчика — добавить в `~/.ssh/authorized_keys` пользователя
из таблицы «Хост» ниже:

```
ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIUk+X/UAGYttsm4khoicy41kN9UlzbvoWJ+lHf03CEh ccs-selectel-rr
```

Ключ отдельный под эту площадку: отзыв или ротация не задевают другие контуры.
Ротация — новая пара с той же меткой и датой в имени файла, заказчик меняет строку
в `authorized_keys`, отпечаток здесь обновляется.

**Потеря приватного ключа** — восстанавливать нечего: сгенерировать новую пару и
отдать заказчику. Копию приватного ключа держит только `worker`; если нужен второй
оператор — у него своя пара, а не копия этой.

### Хост

| Что | Значение | Статус |
|---|---|---|
| Хост / IP | TBD | ждём от заказчика |
| SSH-порт | TBD | ждём от заказчика |
| Пользователь | TBD (с sudo для Р2–Р4) | ждём от заказчика |
| Jump-хост | TBD (нет / адрес) | ждём от заказчика |
| Ключ добавлен в `authorized_keys` | нет подтверждения | ждём от заказчика |
| Отпечаток host-ключа сервера | TBD (сверить с заказчиком при первом входе) | — |

### Как заходить

После ответа заказчика добавить в `~/.ssh/config` на `worker` блок (подставить значения
из таблицы):

```
Host rr-selectel
    HostName <хост>
    Port <порт>
    User <пользователь>
    IdentityFile ~/.ssh/id_ed25519_ccs-selectel-rr
    IdentitiesOnly yes
    # ProxyJump <jump-хост>   # если заказчик дал jump-хост
```

Проверка доступа (критерий Р1):

```bash
ssh -o BatchMode=yes -i ~/.ssh/id_ed25519_ccs-selectel-rr <пользователь>@<хост> -p <порт> uname -a; echo "exit=$?"
```

Результат проверки: **не выполнена** — хост ещё не получен.

### Домен и DNS

| Что | Значение | Статус |
|---|---|---|
| Домен / поддомен инсталляции | TBD | ждём от заказчика |
| Кто держит зону, где у нас право записи | TBD | ждём от заказчика |
| `dig +short NS <домен>` | не снят | после ответа |
| A-запись на IP ВМ | **не ставится** — домен отложен (Р2), см. «ВМ и сеть» → «Открытые пункты» | отложено |

Требование к домену: публичный сертификат (канал агента устройства — только HTTPS,
без пининга, системные CA), поэтому домен должен резолвиться публично.

### Админ-токен для проб прода

Админ-ручкам (лимиты ключа медиа-шлюза `rr-selectel`, настройки поставщика и т. п.)
нужен JWT роли admin. DevOps-пробам прода допустим **самоподписанный короткий
админ-JWT секретом инстанса** (`data/jwt-secret.txt`, HS256, `sub`/`tv` — из записи
`admin` в `data/users.json`, `iss`/`aud` = `ClaudeHomeServer`) — решение Андрея 10.12.2026.
Условия, все три обязательны:

1. **TTL ≤ 10 минут** (`exp = iat + 600`), токен не сохраняется в файлы.
2. **Не в вывод и не в логи**: только в переменной скрипта, без `set -x`; в отчёт идут
   коды ответа и нужные поля, ключи — маской (длина и последние 4 символа).
3. **Только нужные ручки** — те, что требует задача (`GET`/`PUT` своих объектов), и ничего сверх.

Образец — `/opt/ccs/media-gw-enable/enable.sh` на `worker` (вне git, шаг 4 «Админ-токен»);
по нему же Р57 поставил `rr-selectel` лимиты 300/мин и 2 одновременно
(`PUT /api/admin/media-gateway/installations/{id}/limits`).

## ВМ и сеть

Снято 2026-12-08 (Р2) по SSH `root@87.228.24.16`, ключ `ccs-selectel-rr`.

### Факты машины

| Что | Значение | Команда |
|---|---|---|
| ОС | Ubuntu 26.04.1 LTS, ядро 7.0.0-48-generic, x86_64 | `cat /etc/os-release`, `uname -a` |
| Имя хоста | `lab-test-server` | `hostname` |
| Виртуализация | KVM, full | `lscpu` |
| CPU | 8 vCPU, Intel Xeon Gold 6240 @ 2.60GHz | `nproc`, `lscpu` |
| RAM | 31 GiB, swap **нет** (0 B) | `free -h`, `swapon --show` |
| Диск | `sda` 500 ГБ: `sda1` 500 ГБ ext4 на `/` (493 ГБ, занято 1,1 ГБ), `sda14` 8 МБ (BIOS boot) | `lsblk`, `df -h /` |
| Корень | `/dev/sda1 ext4` | `findmnt -no SOURCE,FSTYPE /` |
| cgroup | v2 (`cgroup2fs`) | `stat -fc %T /sys/fs/cgroup` |
| systemd | 259 (259.9-0ubuntu0.1), `is-system-running` = `running` | `systemctl --version` |
| Время | UTC, синхронизировано | `timedatectl` |
| sshd | порт 22, `PermitRootLogin prohibit-password`, `PasswordAuthentication no` | `sshd -T` |
| Host-ключ ED25519 | `SHA256:hK+e2h9jM5vfiicm1QKK7dmo8pJjqcmuC+HDXvL8WjA` | `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` |

Отсутствие swap учесть в Р3 при расчёте `MemoryMax` для `ccs-agents.slice`: потолок
cgroup — единственная защита от OOM, подкачки под ним нет.

### Диск: один том

**Решение владельца:** отдельные тома не создаём, разделы не трогаем. Все каталоги
(`/opt/ccs`, `DataPath`, `/srv/ccs-backup`, Docker `/var/lib/docker`) живут на `/`
(`sda1`) и создаются в Р3.

Следствия:
- `data/`, образы Docker, журналы и локальные бэкапы делят одно место: забитый диск
  роняет всё сразу. Пороги по месту на `/`: **80 % — предупреждение** (чистка
  `docker image prune`, ротация архивов), **90 % — авария** (останов новых ходов и
  разбор вручную). Мониторинг порогов — Р13/Р14.
- Локальные архивы `Backup:Path`/`SecretsPath` на том же диске защищают только от
  логических ошибок, не от потери ВМ: offsite-копия (бакет Selectel, Р13) обязательна.

### Сеть

| Что | Значение |
|---|---|
| Внутренний адрес | `192.168.0.3/24` на `eth0`, шлюз `192.168.0.1` |
| Внешний адрес | `87.228.24.16` (NAT на стороне заказчика) |
| Проброс | 1:1 на все порты: в журнал UFW ВМ приходят SYN снаружи и на 22/80/443, и на 81/5000/5999; адрес источника сохраняется (виден реальный IP клиента, не шлюз) |
| IPv6 | глобального адреса нет |
| Слушает до установки | только `sshd :22` и `systemd-resolved` на `127.0.0.53/54` |

Исходящие с ВМ (`curl -s -o /dev/null -w '%{http_code}'`, ответ за < 1 с, не timeout):

| Адрес | Код | Вывод |
|---|---|---|
| `https://github.com` | 200 | доступен |
| `https://api.deepseek.com` | 401 | доступен (нужен ключ) |
| `https://open.bigmodel.cn` (GLM) | 200 | доступен |
| `https://api.anthropic.com` | **403** `{"type":"forbidden","message":"Request not allowed"}` | **блок по региону** — без egress-прокси подписки/API Anthropic с этой ВМ не работают |
| `https://downloads.claude.ai` | **403** `AccessDenied` | **блок по региону** — установка claude CLI на хост и устройства тоже через прокси или зеркало |

Ответ на п.1 «Решений заказчика» (модель) обязан это учитывать: вариант Anthropic
без прокси (`Sandbox:Proxy` и прокси хоста, Р3/Р5) не взлетит.

### Фаервол (ufw)

Установлен `ufw 0.36.2` (на чистой ВМ его не было, `iptables` — всё ACCEPT).
Порядок включения — без риска отрезать SSH: сначала таймер автоотката, потом правила,
потом `enable`, проверка входом новой сессией, и только после неё снятие таймера.

```bash
apt-get install -y ufw
systemd-run --on-active=600 --unit=ufw-safety-rollback /usr/sbin/ufw disable   # страховка 10 мин
ufw default deny incoming
ufw default allow outgoing
ufw default deny routed
ufw allow 22/tcp  comment ssh
ufw allow 80/tcp  comment http
ufw allow 443/tcp comment https
ufw --force enable
# новой сессией: ssh ... 'echo ok' — и только потом:
systemctl stop ufw-safety-rollback.timer
```

| Порт | Вход | Зачем | Проверено снаружи (2026-12-08, с `185.10.130.23`) |
|---|---|---|---|
| 22/tcp | разрешён всем | SSH (только ключи, root без пароля) | новая сессия входит |
| 80/tcp | разрешён | HTTP → редирект на HTTPS / ACME | пробный `python3 -m http.server 80`: `HTTP/1.0 200 OK` |
| 443/tcp | разрешён | HTTPS (обратный прокси перед бэкендом) | `tcpdump` на ВМ: SYN доходит, ВМ отвечает SYN-ACK |
| 5000/tcp | **закрыт** (default deny); открыт только с `docker0` (Р4, см. «Песочница») и с `br-ccs-office` (Р18, см. «OnlyOffice») | бэкенд Kestrel, только локально за прокси | журнал ВМ: `UFW BLOCK SRC=185.10.130.23 … DPT=5000`; после Р4 `tcpdump` на `eth0`: SYN снаружи без ответа |
| прочие | закрыты | — | `UFW BLOCK … DPT=81`, `DPT=5999` |

`ufw` включён в автозапуск (`systemctl is-enabled ufw` = `enabled`), политики
продублированы на IPv6.

> **Грабли для Р4:** порты, опубликованные Docker (`-p`/`ports:`), идут мимо ufw —
> Docker пишет свои цепочки в `iptables` раньше правил ufw. Контейнеры (песочница,
> OnlyOffice DS) публикуют порты только на `127.0.0.1:` или не публикуют вовсе.

### Открытые пункты

| # | Пункт | Владелец | Состояние |
|---|---|---|---|
| 1 | Домен/TLS: домен отложен, A-запись не ставим. Временный вариант — `87.228.24.16.sslip.io` (резолвится публично в IP ВМ, годится для Let's Encrypt по HTTP-01 через 80) | заказчик (выбор домена), мы (Р3 — сертификат) | ждём п.2 «Решений заказчика» |
| 2 | Проброс 80/443 на NAT заказчика | заказчик | по факту 2026-12-08 работает (NAT 1:1, все порты); подтвердить, что это постоянная настройка, а не временная |
| 3 | Ограничить 22/tcp списком адресов (наш выход `185.10.130.23` + админы заказчика) | заказчик (список адресов), мы (правило ufw) | не сделано: без согласованного списка есть риск потерять вход; пока 22 открыт всем, вход только по ключу |
| 4 | Egress до Anthropic (`api.anthropic.com`, `downloads.claude.ai` — 403 из региона) | мы (Р20), потом заказчик (свой прокси) | временно — наши TUIC-серверы под отдельной учёткой, см. «Egress»; клиент готов, ждёт регистрации учётки на серверах |

## ОС и юниты

Сделано 2026-12-08 (Р3) по SSH `root@87.228.24.16`.

### Пакеты

| Пакет | Версия | Откуда |
|---|---|---|
| `dotnet-sdk-10.0`, `aspnetcore-runtime-10.0` | SDK 10.0.115, рантайм 10.0.15 (`/usr/bin/dotnet`) | Ubuntu (`resolute-updates`) |
| `git` | 2.53.0 | Ubuntu |
| `nodejs`, `npm` | 22.22.1 (LTS), npm 9.2.0 | Ubuntu |
| `jq` | 1.8.1 | Ubuntu |
| `rclone` | 1.60.1 (для Р13) | Ubuntu |
| `caddy` | 2.11.9 | официальный репозиторий Caddy (cloudsmith): в Ubuntu 2.6.2 |

```bash
export DEBIAN_FRONTEND=noninteractive
apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl gpg
curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key \
  | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt \
  -o /etc/apt/sources.list.d/caddy-stable.list
apt-get update
apt-get install -y dotnet-sdk-10.0 aspnetcore-runtime-10.0 git nodejs npm jq rclone caddy
```

Docker ставится в Р4 (образ песочницы).

### Пользователь и каталоги

`ccs` (uid 1000): без sudo, пароль заблокирован (`passwd -S` → `L`), вход только по ключу
`ccs-selectel-rr`. Все команды идемпотентны.

```bash
id ccs >/dev/null 2>&1 || useradd --create-home --shell /bin/bash --user-group ccs
passwd -l ccs
install -d -o ccs -g ccs -m 700 /home/ccs/.ssh
grep ccs-selectel-rr /root/.ssh/authorized_keys > /home/ccs/.ssh/authorized_keys
chown ccs:ccs /home/ccs/.ssh/authorized_keys && chmod 600 /home/ccs/.ssh/authorized_keys
loginctl enable-linger ccs
install -d -o ccs -g ccs -m 755 /opt/ccs /opt/ccs/{app,staging,releases,agent-releases} /srv/ccs
install -d -o ccs -g ccs -m 750 /srv/ccs/{data,projects}
```

### Юниты

Копии под площадку лежат здесь, боевые `deploy/systemd/*` не меняются:

| Файл | Отличие от боевого |
|---|---|
| [`ccs.service`](ccs.service) | пользователь `ccs` в `PATH`, нет файла NT-хэшей WebDAV, заготовка `HTTPS_PROXY`/`NO_PROXY` закомментирована до решения по модели (п.1) |
| [`ccs-agents.slice.d/50-memory-limits.conf`](ccs-agents.slice.d/50-memory-limits.conf) | `MemoryMax=11G` под эту ВМ, расчёт — ниже |

Drop-in потолка куч GC (`55-gc-heaps.conf`) на площадке не ставится: он под машину на
192 потока, здесь 8 vCPU. Остальные drop-in'ы (`50-oom-preference.conf` у сервиса и
slice) — штатные.

Установка — штатными скриптами из копии репозитория на ВМ; машинные файлы подменяются
env-переменными `install-user-units.sh` (дефолты — боевые файлы, на нашем бою поведение
прежнее):

```bash
# root: порог oomd на user@.service и лимиты inotify
./deploy/systemd/install-system-tuning.sh
# ccs (ssh ccs@…): юниты, drop-in'ы, таймер уборки /tmp; сервис не запускается
CCS_SERVICE_UNIT=$PWD/deploy/selectel/ccs.service \
CCS_SLICE_LIMITS=$PWD/deploy/selectel/ccs-agents.slice.d/50-memory-limits.conf \
CCS_GC_HEAPS= \
  ./deploy/systemd/install-user-units.sh
```

`ccs.service` только включён (`enabled`), стартует впервые после выкладки сборки (Р5–Р6).

### Расчёт `MemoryMax`

По правилу [deploy/systemd/README.md](../systemd/README.md) «Как считать `MemoryMax`»:
соседи считаются по **факту** (`docker stats`, `systemd-cgtop`, пики), а не по своим
`mem_limit`. Пересчитано 2026-12-08 (Р33) с эмбеддером `ccs-embeddings`; до него — 13G
(доработка Р17, с Dify и FreeLLMAPI), первый расчёт Р3 (16G) соседей не знал вовсе.

| Потребитель | Объём | Основа |
|---|---|---|
| RAM ВМ (`free -b`: 33 649 414 144 B), swap нет | 31 GiB | |
| `ccs.service` (бэкенд) | −3 GiB | бюджет; факт `MemoryPeak` 0,57 GiB |
| песочница `cc-sandbox` (Docker, вне slice) | −4 GiB | бюджет; ещё не запускалась |
| OnlyOffice DS (Docker, вне slice) | −3 GiB | бюджет = лимит; факт 0,36 GiB, пик конвертаций не замерен |
| Dify, 9 контейнеров (Docker, вне slice) | −2,5 GiB | факт 2,2 GiB после первой базы `high_quality` (`weaviate` 40 МиБ) + запас на индексацию в `worker` |
| FreeLLMAPI (Docker, вне slice) | −0,5 GiB | факт 0,15 GiB |
| эмбеддер `ccs-embeddings` (Docker, вне slice) | −1,5 GiB | пик RSS 0,91 GiB под полным батчем, лимит контейнера 2 GiB (Dify → «Эмбеддинги») |
| система, journald, Caddy, файловый кэш (~10 %) | −3 GiB | |
| **остаток на `ccs-agents.slice`** | ~13,5 GiB | |
| `MemoryMax` (запас вниз 2 GiB) | **11G** (`11811160064`) | |

Факт снят 2026-12-08 на ВМ (Р33): `docker stats --no-stream` после первой индексации
(Dify 2269 МиБ суммой, `freellmapi` 149 МиБ, `onlyoffice-ds` 374 МиБ, `ccs-embeddings`
144 МиБ cgroup), `VmHWM` эмбеддера 930 МиБ, `systemctl --user -M ccs@ show ccs.service
-p MemoryPeak` (580 МиБ). Если все соседи разом упрутся в свои `mem_limit` (Dify 7,69 ГиБ,
DS 3, FreeLLMAPI 1, эмбеддер 2), а slice — в 11G, памяти не хватит: этот риск принят сознательно —
лимиты соседей держатся как предохранитель от утечки, а не как ожидаемое потребление.

**Правило пересчёта.** Формула та же: `MemoryMax` = RAM − сумма строк таблицы − запас
2 GiB, вниз до целого G. Пересчитать и обновить таблицу и `50-memory-limits.conf`, когда:
- сменился размер ВМ или состав соседей (песочница, медиа, новый compose-проект);
- факт Dify (`docker stats --no-stream $(docker ps -q -f name=ccs-dify)`, сумма `MEM USAGE`)
  вырос выше 2,5 GiB — базы растут, `worker` под индексацией;
- базы в `high_quality` растят `weaviate` (лимит 1,56 ГиБ) — он входит в факт Dify выше;
- сменили модель или параметры эмбеддера (`-c/-ub`, квант): переснять его `VmHWM` под
  полным батчем (Dify → «Эмбеддинги» → «Память»);
- у бюджетной строки (бэкенд, песочница, DS) замерен пик выше бюджета.

Проверка после правки — раздел
«Проверка» ниже. Применение на ВМ: под `ccs` повторить `install-user-units.sh` (блок выше,
`daemon-reload` он даёт сам) либо положить один файл в
`/home/ccs/.config/systemd/user/ccs-agents.slice.d/` (`ccs:ccs 644`) и `systemctl --user -M
ccs@ daemon-reload`. **11G применены на ВМ 2026-12-08 (Р33)**, вместо стоявших там 16G.

`MemoryHigh` не ставится (`infinity`). Подкачки нет, поэтому потолок — единственная
защита от глобального OOM. Per-scope лимит `Execution:Isolation` (Р5) — не выше `MemoryMax`
slice (11G); на 2026-12-08 `Execution:Isolation` в конфиге ВМ не задан.

### Обратный прокси

[`Caddyfile`](Caddyfile) → `/etc/caddy/Caddyfile`, домен — переменная `CCS_DOMAIN`
(дефолт в файле — временный `87.228.24.16.sslip.io`):

```bash
install -m 0644 deploy/selectel/Caddyfile /etc/caddy/Caddyfile
install -d /etc/systemd/system/caddy.service.d
printf '[Service]\nEnvironment=CCS_DOMAIN=87.228.24.16.sslip.io\n' \
  > /etc/systemd/system/caddy.service.d/10-ccs-domain.conf
systemctl daemon-reload && systemctl enable --now caddy && systemctl restart caddy
```

Смена домена — правка drop-in и `systemctl restart caddy`; сертификат Caddy получит сам.
Пути `/hubs/*`, `/api/devices/exec`, `/gw/t/*` и `/ext/llm/*` идут без буферизации
(`flush_interval -1`) и без сжатия, таймауты до бэкенда — 24 ч, WebSocket при перезагрузке
конфига живут до 1 ч. Kestrel — только `http://127.0.0.1:5000` (Р5).

Последней строкой Caddyfile импортирует `/etc/caddy/sites.d/*.caddy` — дополнительные сайты
площадки, которые несут секреты (хеши `basic_auth`) и поэтому живут только на ВМ. Пустой
каталог — не ошибка. Сейчас там один сайт — веб-морда FreeLLMAPI (Р24, «FreeLLMAPI» →
«Доступ к дашборду FreeLLMAPI»).

Сертификат Let's Encrypt (`CN = 87.228.24.16.sslip.io`, издатель `YE1`) выпущен
2026-12-08, до первого старта бэкенда ответ — 502. Сразу после выпуска пошли сканеры
по CT-логу (`/.git/HEAD`, `/secrets.json`): адрес публичный с первой минуты.

### Внешний доступ к локальной модели (`/ext/llm`)

Фасад «локальная модель как внешний LLM-провайдер» (Ф4) — `/ext/llm/v1/messages`,
`/ext/llm/v1/chat/completions`, `/ext/llm/v1/models` под ключом площадки (`x-api-key` или
`Authorization: Bearer ccsk_…`). В Caddyfile путь `/ext/llm/*` стоит в матчере `@streams`
рядом с `/hubs/*` и `/gw/t/*`: `flush_interval -1`, `stream_close_delay 1h`,
`read_timeout`/`write_timeout` 24 ч, без `encode`.

- **Наружу — только бэкенд.** Caddy проксирует `/ext/llm/*` в Kestrel `127.0.0.1:5000`, а не
  в vLLM. Фасад знает лишь три явных маршрута; служебные ручки движка (`/metrics`,
  `/tokenize`, `/v1/load_lora_adapter`, `/sleep`, `/is_sleeping`) за ним отвечают 404 и до
  движка не доходят. Порты vLLM на ВМ наружу не публикуются, отдельного `handle` на движок в
  Caddyfile нет и не заводится.
- **Почему без `encode`.** Дельты SSE — десятки байт, сжатие ничего не экономит. Поток без
  буфера под `encode` держится только поведением версии Caddy: на 2.11.9 контрольный прогон
  того же стрима через общий `handle` с `encode zstd gzip` пришёл с `Content-Encoding: gzip`, но
  дельты шли по одной в секунду (сжатие сбрасывается на каждом flush). Регресс в этом месте
  молча превратил бы стрим в ответ одним куском в конце генерации, поэтому путь держится вне
  `encode` явно, и клиент получает несжатый `text/event-stream`.
- **Долгие ответы.** Генерация идёт минутами, поэтому дефолтные таймауты прокси не годятся.
  Таймауты 24 ч — те же, что у хода.

Чек-лист после правки Caddyfile (на ВМ, `$K` — ключ площадки из вкладки «Доступ» панели
«Ферма», `$M` — модель из `ExternalLlm:Engines[].Model`):

```bash
caddy validate --config /etc/caddy/Caddyfile                       # Valid configuration
B=https://87.228.24.16.sslip.io/ext/llm
# 1. Статусы — те же, что напрямую на :5000 (200 с ключом, 401 без, 404 на чужую модель)
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $K" $B/v1/models
# 2. Служебные ручки vLLM снаружи — 404
for p in metrics tokenize v1/load_lora_adapter sleep; do
  curl -s -o /dev/null -w "$p %{http_code}\n" -H "Authorization: Bearer $K" $B/$p; done
# 3. Стрим без буфера и без сжатия: строки с метками времени идут по мере генерации,
#    в заголовках нет Content-Encoding
curl -sN -D - -H 'Accept-Encoding: gzip' -H "Authorization: Bearer $K" \
  -H 'Content-Type: application/json' $B/v1/chat/completions \
  -d "{\"model\":\"$M\",\"stream\":true,\"messages\":[{\"role\":\"user\",\"content\":\"Расскажи длинную историю\"}]}" \
  | while IFS= read -r l; do [ -n "$l" ] && echo "$(date +%T.%N | cut -c1-12) ${l:0:60}"; done
```

**Патченный образ vLLM — проверять после каждого обновления образа.** Anthropic-эндпоинт
`/v1/messages` (в том числе с `tools`) работает только на патченной сборке: в контейнере
поверх ванильного `vllm/entrypoints/anthropic/` bind-mount'ятся `patch/protocol.py` и
`patch/serving.py` из каталога `patch/` на движке (ro). Обновление образа без патчей
**молча ломает `tools` по `/v1/messages`** — тесты фасада этого не поймают (фикстуры сняты
с патченной сборки). После обновления образа vLLM: убедиться, что оба файла намонты в
контейнер и совпадают с `patch/` на движке, и прогнать пункт 1 чек-листа выше с запросом,
несущим `tools`, по `/v1/messages`.

**Замеры стенда (2026-12-09).** Стенд на worker: Caddy 2.11.9 (`caddy:2-alpine`, `--network
host`) с этим Caddyfile; в копии изменены только адрес сайта (`CCS_DOMAIN=http://127.0.0.1:18732`,
без TLS) и порт бэкенда (`5000` → `5647`). Бэкенд — сборка ветки
`feat/local-model-external-provider` (фасад Ф4), `ExternalLlm:Enabled=true`. Вместо vLLM —
эмулятор движка: стрим OpenAI и Anthropic с заданным темпом (дельта раз в N секунд) и
`/metrics`, отвечающий 200. Эмулятор взят ради точного темпа: замер проверяет прокси (Caddy
и фасад), а не скорость модели. Прогон на настоящем vLLM — пункт чек-листа выше при выкатке.

| Проверка | Результат |
|---|---|
| `caddy validate` | `Valid configuration`; `caddy fmt` — без расхождений |
| Статусы через Caddy и напрямую на бэкенд | совпали у всех 16 запросов: `messages` и `chat/completions` — 200 с ключом, 401 без ключа, 404 на чужую модель; `GET /v1/models` — 200 |
| Служебные пути | `/ext/llm/metrics`, `/ext/llm/v1/metrics`, `/ext/llm/tokenize`, `/ext/llm/v1/load_lora_adapter`, `/ext/llm/sleep`, `/ext/llm/is_sleeping` (GET и POST) — 404 и через Caddy, и напрямую; в журнал эмулятора не пришло ни одного обращения к ним |
| SSE без буфера, 30 с генерации (дельта в секунду) | `chat/completions`: первая строка через 0,02 с, последняя через 30,04 с, разница 30,02 с; `messages`: 0,02 с и 30,04 с, разница 30,03 с |
| Сжатие на стриме (`Accept-Encoding: gzip, deflate, br, zstd`) | `Content-Type: text/event-stream`, `Transfer-Encoding: chunked`, `Content-Encoding` нет |
| Контроль: тот же путь через общий `handle` с `encode` | `Content-Encoding: gzip`; дельты шли по мере генерации (первая через 0,03 с, последняя через 10,03 с при 10 с генерации) |
| Долгая генерация через Caddy, 320 с (160 дельт раз в 2 с), оба протокола параллельно | `chat/completions`: код 200, 162 строки `data:`, финальный `usage` и `[DONE]`, всего 320,10 с, curl exit 0; `messages`: код 200, `message_stop`, всего 320,10 с, curl exit 0. Ошибок в журнале Caddy и бэкенда нет |

Попутно: ответ фасада несёт заголовок `Server` движка (у эмулятора — `BaseHTTP/0.6
Python/3.12.3`, у vLLM — `uvicorn`), и Caddy его не снимает. Закрыто на периметре:
`header -Server` и `header -X-Powered-By` в handle `@streams` (правка фасада отложена за
Д-Ф5). Замер 2026-12-09 на `caddy:2-alpine` (2.11.9), копия Caddyfile с адресом
`http://127.0.0.1:18732` и бэкендом-эмулятором, который сам отдаёт `Server` и `X-Powered-By`:

| Проверка | Результат |
|---|---|
| `caddy validate` (боевой файл и копия) | `Valid configuration`; `caddy fmt` — без расхождений |
| `POST /ext/llm/v1/chat/completions`, SSE, `curl -D -` | `Server` и `X-Powered-By` нет (`Server: Caddy` тоже нет), только `Via: 1.1 Caddy`; 5 дельт раз в секунду пришли по мере генерации (0,02 → 4,01 с), `Content-Encoding` нет |
| `Upgrade: websocket` на `/hubs/session` | `101 Switching Protocols`, кадры по мере отправки (раз в секунду) |
| Контроль: общий `handle` (`/api/x`) | `Server` и `X-Powered-By` остались — правка задевает только `@streams` |
| Мутация: тот же стенд на Caddyfile без двух строк | на `/ext/llm` снова `Server: BaseHTTP/0.6 Python/3.12.3` и `X-Powered-By` |

Эмулятор здесь стоит вместо пары «фасад + движок»: фасад копирует `Server` движка как есть,
поэтому для Caddy это тот же ответ.

### Проверка

```bash
systemctl --user -M ccs@ show ccs-agents.slice -p MemoryMax -p MemoryHigh   # 11811160064 / infinity
loginctl show-user ccs -p Linger                                            # Linger=yes
systemctl --user -M ccs@ is-enabled ccs                                     # enabled
caddy validate --config /etc/caddy/Caddyfile                                # Valid configuration
curl -sS -o /dev/null -w '%{http_code}\n' https://87.228.24.16.sslip.io/    # 502 до старта, TLS без -k
```

## Песочница

Сделано 2026-12-08 (Р4) по SSH `root@87.228.24.16`.

### Docker Engine

Официальный репозиторий Docker (`download.docker.com`, suite `resolute` для Ubuntu 26.04
есть). Пакет Ubuntu `docker.io` не используем.

```bash
export DEBIAN_FRONTEND=noninteractive
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
. /etc/os-release
cat > /etc/apt/sources.list.d/docker.sources <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: $VERSION_CODENAME
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
EOF
apt-get update
apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
usermod -aG docker ccs
systemctl enable --now docker containerd
```

| Что | Значение |
|---|---|
| Docker Engine | 29.10.1 (клиент и сервер), buildx 0.39.1, Compose 5.8.1 |
| cgroup | v2, драйвер `systemd`, хранилище `overlayfs`, корень `/var/lib/docker` (на `/`) |
| `ccs` | uid 1000, группы `ccs`, `docker` (983) |
| Реестры с ВМ | Docker Hub, `mcr.microsoft.com`, `registry.npmjs.org` — доступны без прокси |

Группа `docker` равна root на хосте — это цена того, что бэкенд от `ccs` сам создаёт
контейнер `cc-sandbox`; другим пользователям ВМ группу не выдавать.

### Образ

Собирается из ревизии, которую выкатываем, от имени `ccs`. Копии репозитория на ВМ нет —
дерево выкладывается `git archive` той же ревизии (без незакоммиченного):

```bash
# на worker, из корня репозитория
SHA=$(git rev-parse --short=9 HEAD)
git archive --format=tar.gz HEAD | ssh root@87.228.24.16 \
  "d=/opt/ccs/staging/src-$SHA; rm -rf \$d; install -d -o ccs -g ccs \$d; tar -xzf - -C \$d; chown -R ccs:ccs \$d"
# на ВМ
cd /opt/ccs/staging/src-$SHA
sudo -u ccs docker build --target sandbox --build-arg APP_UID=$(id -u ccs) \
  -t claude-sandbox:latest -t claude-sandbox:$SHA -f backend/ClaudeHomeServer/Dockerfile .
```

| Что | Значение |
|---|---|
| Ревизия | `dd82cb5cd` (ветка `feat/rr-selectel`), сборка ~1,5 мин |
| Теги | `claude-sandbox:latest` (его ждёт `Sandbox:Image` по умолчанию) и `claude-sandbox:dd82cb5cd` — откат на прошлый образ сменой тега |
| Размер | 2,75 ГБ |
| `APP_UID` | **1000** = `id -u ccs` = владелец `/srv/ccs/projects` и `/srv/ccs/data`. Без `--build-arg` дефолт Dockerfile тоже 1000, но аргумент передаём всегда: при другом uid `ccs` песочница не пишет в `/projects` (инцидент 02.10, [sandbox.md](../../docs/architecture/sandbox.md)) |
| База | `node:22-bookworm` (Debian 12.15) |

`Sandbox:ProjectsRoot` в шаблоне — `/srv/ccs/sandbox-projects`: каталог создаётся владельцем
`ccs` (uid 1000) до первого хода container-пользователя (Р5).

### Проверка образа

У образа `ENTRYPOINT ["sleep", "infinity"]` — контейнер `cc-sandbox` живёт idle-хостом
для `docker exec`. Поэтому `docker run --rm claude-sandbox:latest id -u` не работает
(`id -u` уходит аргументом в `sleep`: `sleep: invalid option -- 'u'`); команда
проверки — через `--entrypoint`:

```bash
docker run --rm --entrypoint id claude-sandbox:latest -u                                # 1000
docker run --rm --entrypoint claude claude-sandbox:latest --version                     # 2.1.337 (Claude Code)
docker run --rm --entrypoint sh claude-sandbox:latest -c 'git --version && node --version'  # git 2.39.5, v22.23.5
sudo -u ccs docker ps                                                                   # exit 0
```

### Версия CLI

| Где | Версия |
|---|---|
| Образ (`npm i -g @anthropic-ai/claude-code`, без пина) | **2.1.337** = `latest` в npm на 2026-12-08 |
| Хост `~ccs/.local/share/claude/versions` | **2.1.337** с 2026-12-08 (Р6): бинарник взят из образа (`docker cp` нативного `claude.exe` npm-пакета), симлинк `~ccs/.local/bin/claude` → `versions/2.1.337`. `downloads.claude.ai` по-прежнему 403 — «Первый старт» |

Пин в Dockerfile не ставился: расходиться не с чем. Как это работает дальше: при
`Sandbox:UseHostCli=true` (дефолт) и наличии каталога версий на хосте `SandboxManager`
монтирует его в контейнер (`/opt/claude-host/versions:ro`), и ходы идут на версии хоста;
npm-копия образа — запасной путь. Когда CLI появится на хосте (Р5, через прокси или
зеркало) — сверить версию с образом; разъехались — пересобрать образ, пин build-arg'ом
только тогда.

### `host.docker.internal` и фаервол

Контейнер песочницы создаёт сам бэкенд (`SandboxManager.BuildRunArgsForHost`), а не
compose: `--add-host host.docker.internal:host-gateway` в аргументах `docker run` уже
есть, руками ничего добавлять не нужно. Без него имя внутри контейнера не резолвится
(проверено: `getent hosts` пусто), с ним — `172.17.0.1` (адрес `docker0`).

Резолва мало: `ufw` (default deny incoming) режет вход с `docker0` на хост, и контейнер
не достаёт `host.docker.internal:5000` (`curl` timeout, в журнале `UFW BLOCK … DPT=5000`).
Открыт только 5000 и только с интерфейса `docker0`:

```bash
ufw allow in on docker0 to any port 5000 proto tcp comment "sandbox -> backend"
```

Проверка: пробный слушатель на `0.0.0.0:5000`, изнутри контейнера с `--add-host` —
`200`; снаружи (`185.10.130.23` → `87.228.24.16:5000`) SYN доходит до `eth0`, ответа нет.
Kestrel в шаблоне слушает `http://0.0.0.0:5000` — это и нужно: на `127.0.0.1` контейнер
бэкенд не увидит.

### Тулчейны в образе

Ответа Р1, п.7 (стек и git заказчика) нет — «Решения заказчика» TBD. Фактический состав
образа:

| Тулчейн | В образе |
|---|---|
| node / npm | v22.23.5 / 10.9.9 |
| git | 2.39.5 |
| python3 | 3.11.2, **без `pip`** |
| dotnet | **нет** |
| браузеры Playwright / chromium | **нет** |
| прочее | `claude` 2.1.337, `skills` 1.10.1, `mc`, `pty-bridge` |

**Разрыв:** если у заказчика .NET, Python с зависимостями или e2e на Playwright —
container-пользователи их собрать и прогнать не смогут. Dockerfile в Р4 не дописывался;
решение — после ответа на п.7.

### Открытые пункты песочницы

| # | Пункт | Состояние |
|---|---|---|
| 1 | Порты dev-серверов песочницы: **фикс Р21 в коде** — публикация только на loopback (`-p 127.0.0.1:42000-42019:…`), смена публикации включена в `ConfigHash` → живой контейнер пересоздастся при первом ходе container-пользователя после выкатки. До выкатки контейнера ещё нет, дыра не активна | дефект `605c559a`; пункт закрывается проверкой снаружи после выкатки; до неё — не включать container-пользователей либо (временная мера) закрыть вход на диапазон в цепочке `DOCKER-USER` |
| 2 | Тулчейны стека заказчика (dotnet, pip, Playwright) | ждём Р1, п.7 |
| 3 | CLI на хосте и сверка версии с образом | сделано в Р6: хост = образ = 2.1.337; автообновление хоста без egress не дотянется до `downloads.claude.ai` |

## Egress

Сделано 2026-12-08 (Р20) по SSH `root@87.228.24.16`. **Решение владельца (2026-12-08):**
временно выходим наружу через наши TUIC-серверы, как `worker`, но под ОТДЕЛЬНОЙ
учёткой; позже меняем на прокси заказчика.

### Схема

```mermaid
flowchart LR
  APP["ccs, claude CLI, Docker, apt"] --> TUN["tun0 (sing-box, auto_route)"]
  TUN -->|"частные сети, geosite-ru / geoip-ru"| DIR["direct → eth0"]
  TUN -->|"всё остальное"| SEL["selector proxy → urltest auto"]
  SEL --> DE["TUIC DE-fra 79.174.2.67:8444"]
  SEL --> FIN["TUIC FIN-hel 5.61.89.40:8444"]
  IN["входящие SSH / 80 / 443"] -.->|"ответы: ip rule pref 100 → main"| ETH["eth0"]
```

- Весь исходящий трафик хоста и контейнеров идёт через TUN `tun0` (sing-box, `stack: system`).
  Мимо TUN — частные сети и подсети Docker (`route_exclude_address`), RU-домены и RU-адреса
  (`geosite-ru`, `geoip-ru` → `direct`). Остальное — в `proxy`: `urltest` выбирает живой
  из двух TUIC-серверов, при падении одного переключается на второй.
- DNS перехватывается (`hijack-dns`): RU-домены — резолвер Selectel `188.93.16.19` напрямую,
  остальное — DoH `1.1.1.1` через прокси. QUIC (`udp/443`) режется, клиенты падают на TCP.
- **Ответы на входящие соединения уходят мимо TUN.** NAT заказчика 1:1 сохраняет публичный
  адрес клиента, поэтому ответ sshd/Caddy без исключения попал бы в таблицу TUN и умер в
  прокси. Drop-in `90-inbound-replies.conf` ставит `ip rule pref 100 ipproto tcp sport
  22|80|443 lookup main` ДО подъёма `tun0`. Проверка (`ip route get 185.10.130.23 from
  192.168.0.3 ipproto tcp sport N`): `22`/`443` → `dev eth0`, порт без правила (`2222`) →
  `dev tun0 table 2022`. **Новый входящий порт** (если появится) — добавить в этот цикл.
- **ufw: `allow in on tun0`.** При `stack: system` перехваченные соединения входят в ядро
  с `tun0` на `172.19.0.1`, и `default deny incoming` их режет (`[UFW BLOCK] IN=tun0
  SRC=172.19.0.2 DST=172.19.0.1`) — без правила не работает даже `direct`.

Отличия от `worker`: там основной sing-box отдаёт трафик в локальный `video-local-egress`
(`127.0.0.1:21980`), а TUIC-учётки живут в `/etc/video-egress/gateway.json`. Здесь
`video-local-egress` и `gateway.json` **не переносились** (`systemctl status
video-local-egress` → `could not be found`): TUIC-outbound'ы держит сам основной sing-box.
Drop-in `80-video-tun-dns.conf` с `worker` тоже не переносился — DNS перехватывает TUN.

### Где что лежит

| Что | На ВМ | В репозитории |
|---|---|---|
| Бинарник sing-box 1.14.1 (копия с `worker`, sha256 `f766eb1d…0236e`) | `/usr/local/bin/sing-box` | — |
| Конфиг (с учёткой) | `/etc/sing-box/config.json`, `root:sing-box 640` | шаблон [`sing-box/config.template.json`](sing-box/config.template.json), плейсхолдеры `{TUIC_UUID}`, `{TUIC_PASSWORD}` |
| Юнит | `/etc/systemd/system/sing-box.service` | [`sing-box/sing-box.service`](sing-box/sing-box.service) |
| Исключение входящих | `/etc/systemd/system/sing-box.service.d/90-inbound-replies.conf` | [`sing-box/90-inbound-replies.conf`](sing-box/90-inbound-replies.conf) |
| Откат | `/usr/local/sbin/egress-rollback.sh` | [`sing-box/egress-rollback.sh`](sing-box/egress-rollback.sh) |
| Rule-set'ы | `/var/lib/sing-box/geosite-ru.srs`, `geoip-ru.srs` (копия с `worker`) | — |
| Учётка TUIC площадки | `/root/rr-tuic-user.json`, `root 600`: `name` `rr-selectel`, `uuid`, `password` | — (секрет) |

**Учётка отдельная от `worker`** (критерий c5): сгенерирована на ВМ (`/proc/sys/kernel/random/uuid`
и `openssl rand`), с `worker` не копировалась; сверка uuid и паролей с
`/etc/video-egress/gateway.json` на `worker` — 0 совпадений. Отзыв учётки площадки на
TUIC-серверах не задевает `worker`, и наоборот.

**Регистрация учётки на TUIC-серверах.** Клиентская половина готова; на обоих серверах
(`79.174.2.67`, `5.61.89.40`, порт `8444`) пользователь `rr-selectel` должен быть добавлен
в список `users` TUIC-inbound'а значениями из `/root/rr-tuic-user.json`. Пока его нет,
сервер рвёт поток после рукопожатия (`TLS connect error: unexpected eof`). Сетевой путь
проверен без учётки: `tcpdump` на `eth0` ловит ответы обоих серверов на `udp/8444`
(DE — 7 исходящих / 11 входящих пакетов, FIN — 7/7), UDP наружу не режется.

### Включение

Новый конфиг включается только под страховкой таймером, как ufw в Р2:

```bash
# на worker: шаблон и юниты на ВМ (scp в /root), затем на ВМ:
install -m 755 sing-box /usr/local/bin/sing-box
id sing-box || useradd --system --no-create-home --shell /usr/sbin/nologin sing-box
install -d -o sing-box -g sing-box /var/lib/sing-box   # + geosite-ru.srs, geoip-ru.srs
install -m 644 sing-box.service /etc/systemd/system/
install -D -m 644 90-inbound-replies.conf /etc/systemd/system/sing-box.service.d/90-inbound-replies.conf
install -m 755 egress-rollback.sh /usr/local/sbin/
install -d -o root -g sing-box -m 750 /etc/sing-box
# config.json — из шаблона с uuid/password из /root/rr-tuic-user.json, root:sing-box 640
ufw allow in on tun0 comment "sing-box tun (stack system)"
systemctl daemon-reload
sudo -u sing-box sing-box -D /var/lib/sing-box -C /etc/sing-box check

systemd-run --on-active=300 --unit=egress-safety-rollback /usr/local/sbin/egress-rollback.sh   # страховка 5 мин
systemctl start sing-box
# НОВОЙ сессией: ssh ... 'echo ok'; снаружи curl http://87.228.24.16/ — и только потом:
systemctl stop egress-safety-rollback.timer
systemctl enable sing-box
```

### Проверка

| Что | Ожидание | Факт 2026-12-08 |
|---|---|---|
| `systemctl is-active sing-box` | `active` | `active` под таймером; сейчас **выключен** — ждёт регистрации учётки |
| `systemctl status video-local-egress` | не найден | `Unit video-local-egress.service could not be found` |
| SSH под TUN | новая сессия входит | `ssh-ok`; снаружи `http://87.228.24.16/` → `308` (Caddy), `https://87.228.24.16.sslip.io/` → `502` (бэкенд не запущен) |
| RU напрямую под TUN | отвечает | `https://ya.ru` → `302`, `https://api.selectel.ru` → `301` |
| `https://api.anthropic.com` | не 403/timeout | **ждёт учётку** (без неё — timeout через прокси) |
| `https://downloads.claude.ai` | доступен | **ждёт учётку**; домен не RU — пойдёт через прокси, отдельный маршрут не нужен |
| `https://claude.ai` | 200/403 зафиксировать | **ждёт учётку** |
| `https://github.com`, `https://open.bigmodel.cn` | не хуже прямого (200/200) | **ждёт учётку** |
| Откат по таймеру | сервис выключен, сеть прямая | таймер сработал в 11:06: `inactive`, `disabled`, `tun0` нет, `ip rule` — только системные; `github` → `200`, `api.anthropic.com` → `403` (как до Р20) |

### Откат

```bash
/usr/local/sbin/egress-rollback.sh
```

Гасит sing-box, снимает его с автозапуска, убирает `ip rule pref 100` и остатки правил
`auto_route` (`pref 9000–9099`) и `tun0`. Выход возвращается к прямому через `eth0`
(Anthropic снова 403). Правило ufw `allow in on tun0` без интерфейса ничего не открывает;
снять при полном удалении — `ufw delete allow in on tun0`.

### Замена на прокси заказчика

Меняется только блок `outbounds` и, по необходимости, правила `route` в
`/etc/sing-box/config.json` (и шаблоне); TUN, исключения входящих и откат остаются.

1. Добавить outbound заказчика по его протоколу, например HTTP CONNECT:
   `{"type": "http", "tag": "customer", "server": "<хост>", "server_port": <порт>,
   "username": "…", "password": "…"}` (для SOCKS — `"type": "socks"`, `"version": "5"`).
2. В `proxy` (`selector`) поставить `"outbounds": ["customer"]`, `"default": "customer"`;
   удалить `auto`, `DE-fra`, `FIN-hel`.
3. Если прокси заказчика пускает только избранные домены — сузить `route`: перед `final`
   добавить правило `{"domain_suffix": ["anthropic.com", "claude.ai", "claude.com", "github.com",
   "githubusercontent.com"], "outbound": "proxy"}` и поменять `"final": "direct"`.
4. Если прокси заказчика стоит в частной сети — его адрес уже идёт мимо TUN
   (`ip_is_private` → `direct`); если публичный — sing-box ходит к нему сам с `eth0`
   (`auto_detect_interface`), петли нет.
5. `sing-box check`, включение под таймером (раздел «Включение»), проверка по таблице выше.
6. После перехода — отозвать учётку `rr-selectel` на наших TUIC-серверах и удалить
   `/root/rr-tuic-user.json`.

Альтернатива без TUN (если заказчик против прозрачного прокси хоста): `systemctl disable
--now sing-box` и прокси явно — `HTTPS_PROXY` в окружении `ccs.service` и `Sandbox:Proxy`
в `appsettings.Local.json`.

## Dify: установка и обновление

Сделано 2026-12-08 (Р17) по SSH `root@87.228.24.16`. Dify — базы знаний продукта
(`Dify:*`, подсистема `knowledge`), живёт на той же ВМ отдельным compose-проектом
`ccs-dify`.

### Состав

[`dify-compose.yml`](dify-compose.yml) — урезанный официальный `docker/docker-compose.yaml`
Dify **1.20.0**: только то, что нужно базам знаний. Песочница кода, агент, `ssrf_proxy`,
`certbot` и websocket-сервис не поднимаются.

| Сервис | Образ | Зачем | Лимит |
|---|---|---|---|
| `api` | `langgenius/dify-api:1.20.0` | Knowledge API `/v1`, консоль `/console/api`, миграции БД при старте | 1280 МиБ |
| `worker` | `langgenius/dify-api:1.20.0` | Celery: индексация документов (без него документы навсегда в `waiting`) | 1536 МиБ |
| `worker_beat` | `langgenius/dify-api:1.20.0` | периодические задачи | 768 МиБ |
| `web` | `langgenius/dify-web:1.20.0` | консоль (выпуск ключа, модели эмбеддингов) | 512 МиБ |
| `plugin_daemon` | `langgenius/dify-plugin-daemon:0.6.15-local` | плагины моделей (эмбеддинги для `high_quality`) | 768 МиБ |
| `postgres` | `postgres:15.20-alpine` | БД `dify` и `dify_plugin` | 1024 МиБ |
| `redis` | `redis:6.2.24-alpine` | кэш, брокер Celery | 256 МиБ |
| `weaviate` | `cr.weaviate.io/semitechnologies/weaviate:1.39.13` | векторы (`high_quality`), анонимный доступ выключен | 1600 МиБ |
| `nginx` | `nginx:1.30.8-alpine` | единая точка входа на `127.0.0.1:8080` | 128 МиБ |
| | | **итого** | **7872 МиБ = 7,69 ГиБ** |

Версии `plugin_daemon` и `weaviate` — те, что в официальном compose релиза 1.20.0.
`postgres`/`redis` в официальном compose — плавающие теги веток `15-alpine`/`6-alpine`;
у нас те же ветки, закреплённые конкретными патчами (`15.20-alpine`, `6.2.24-alpine`).

### Где что лежит

| Что | На ВМ | В репозитории |
|---|---|---|
| Compose | `/opt/ccs-dify/dify-compose.yml`, root 644 | [`dify-compose.yml`](dify-compose.yml) |
| Секреты compose | `/opt/ccs-dify/.env`, **root:root 600** | образец [`dify.env.example`](dify.env.example) |
| Данные | `/srv/ccs-dify/{postgres,redis,weaviate,app-storage,plugin-daemon}` (bind-mount'ы) | — |
| Первый админ консоли | `/root/rr-dify-admin.json`, root 600 (`email`, `name`, `password`) | — (секрет) |
| Dataset-ключ Knowledge API | `/root/rr-dify-knowledge-key`, root 600 | — (секрет) |

Отдельного тома 60 ГБ нет — решение владельца «один диск» («ВМ и сеть» → «Диск»):
`/srv/ccs-dify` лежит на `/`, 60 ГБ — бюджет каталога, а не раздел. Следить за ним —
алерт по диску Р14 (`du -s /srv/ccs-dify` плюс общие пороги 80/90 % на `/`).

### Установка

Под root, из каталога с `dify-compose.yml` и `dify.env.example` (`scp` в `/root`). Все шаги
идемпотентны: существующий `.env` не перезаписывается.

```bash
install -d -m 755 /opt/ccs-dify /srv/ccs-dify
install -m 644 /root/dify-compose.yml /opt/ccs-dify/dify-compose.yml
install -d -m 700 /srv/ccs-dify/redis /srv/ccs-dify/weaviate
install -d -o 70 -g 70 -m 700 /srv/ccs-dify/postgres                      # uid postgres в alpine
install -d -o 1001 -g 1001 -m 750 /srv/ccs-dify/app-storage /srv/ccs-dify/plugin-daemon  # uid dify
if [ ! -f /opt/ccs-dify/.env ]; then (umask 077
  sed -e "s|{SECRET_KEY}|$(openssl rand -base64 42 | tr -d '\n')|" \
      -e "s|{DB_PASSWORD}|$(openssl rand -hex 24)|" \
      -e "s|{REDIS_PASSWORD}|$(openssl rand -hex 24)|" \
      -e "s|{WEAVIATE_API_KEY}|$(openssl rand -hex 24)|" \
      -e "s|{PLUGIN_DAEMON_KEY}|$(openssl rand -base64 42 | tr -d '\n')|" \
      -e "s|{PLUGIN_DIFY_INNER_API_KEY}|$(openssl rand -base64 42 | tr -d '\n')|" \
      -e "s|{INIT_PASSWORD}|$(openssl rand -hex 12)|" \
      /root/dify.env.example > /opt/ccs-dify/.env); fi
chown root:root /opt/ccs-dify/.env && chmod 600 /opt/ccs-dify/.env
cd /opt/ccs-dify && docker compose -f dify-compose.yml pull && docker compose -f dify-compose.yml up -d
```

Грабли, на которые наступили при установке:
- **Каталог postgres — владельцем uid 70.** Entrypoint создаёт `pgdata` от root, потом
  понижается до `postgres` (70) и повторяет `mkdir -p` — через корень тома root 700 уже не
  пройти: `mkdir: can't create directory '/var/lib/postgresql/data/pgdata': Permission denied`,
  контейнер в цикле рестартов.
- **`INIT_PASSWORD` — не длиннее 30 символов**, иначе `POST /console/api/init` → 422.
- **`worker_beat` грузит всё приложение**: на 320 МиБ убит OOM при старте
  (`Memory cgroup out of memory: Killed process … (celery)`), на 512 МиБ в покое anon 492 МиБ.

### Первичная настройка и ключ

Сразу после первого старта (пока `/install` свободен), под root на ВМ. Пароль админа
уходит в консоль base64 — так его шлёт веб-морда Dify 1.20; открытым текстом вход отвечает
`Invalid encrypted data`.

```bash
umask 077; B=http://127.0.0.1:8080/console/api; J=/root/.dify-cookies; F=/root/rr-dify-admin.json
[ -f $F ] || jq -n --arg p "Rr1$(openssl rand -hex 14)" \
  '{email:"dify-admin@rr.local",name:"rr-admin",password:$p}' > $F
INIT=$(grep ^INIT_PASSWORD= /opt/ccs-dify/.env | cut -d= -f2-)
curl -s -c $J -b $J -H 'Content-Type: application/json' -d "{\"password\":\"$INIT\"}" $B/init
curl -s -c $J -b $J -H 'Content-Type: application/json' -d @$F $B/setup
jq '{email, password: (.password|@base64), remember_me: true}' $F \
  | curl -s -c $J -b $J -H 'Content-Type: application/json' -d @- $B/login
CSRF=$(awk '$6=="csrf_token"{print $7}' $J)
curl -s -b $J -H "X-CSRF-Token: $CSRF" -X POST $B/datasets/api-keys | jq -r .token > /root/rr-dify-knowledge-key
rm -f $J
```

Ключ (`dataset-…`) из `/root/rr-dify-knowledge-key` переносится в `Dify:ApiKey`
`/opt/ccs/app/appsettings.Local.json` при выкладке (Р5-д/Р6), в трекер и чат не пишется.
Консоль в браузере — только через туннель: `ssh -L 8080:127.0.0.1:8080 root@87.228.24.16`,
затем `http://localhost:8080`.

### Доступ админа заказчика

**Приглашение из консоли не работает**: SMTP в compose не настроен (`MAIL_TYPE`, `SMTP_*`
не заданы), а задача отправки приглашения Dify 1.20 при `not mail.is_inited()` молча
выходит (`mail_invite_member_mail_task.py:20-22`) — участник числится приглашённым, письма
со ссылкой активации нет. Рабочих пути два, оба под root на ВМ:

1. **Свой аккаунт и воркспейс** — CLI Dify внутри контейнера `api` (`commands/account.py`),
   без почты:
   ```bash
   docker compose -f /opt/ccs-dify/dify-compose.yml exec api \
     flask create-tenant --email <почта-заказчика> --name <имя-воркспейса>
   ```
   Команда печатает сгенерированный пароль (`Account and tenant created … Password: …`)
   — передать заказчику по защищённому каналу, в трекер и чат не писать. Это **отдельный** воркспейс: базы продукта живут в
   воркспейсе `dify-admin@rr.local` (его dataset-ключ в `Dify:ApiKey`), и в новом их не
   видно.
2. **Передать служебного админа** `dify-admin@rr.local` — сменить ему пароль и отдать
   заказчику (тогда базы продукта видны в консоли):
   ```bash
   docker compose -f /opt/ccs-dify/dify-compose.yml exec api \
     flask reset-password --email dify-admin@rr.local \
       --new-password '<новый>' --password-confirm '<новый>'
   ```
   Пароль — буквы и цифры, от 8 символов (`valid_password`), открытым текстом: base64
   нужен только входу через консоль. Новый пароль сохранить в `/root/rr-dify-admin.json`
   (поле `password`).

Подключить SMTP (`MAIL_TYPE=smtp`, `SMTP_*` в общее окружение compose) — тогда заработает
и приглашение; до решения заказчика по почте не ставим.

### Неймспейс

**`Dify:Namespace` = `rr`** — значение для `{DIFY_NAMESPACE}` в `appsettings.Local.json`
(раздел «Конфиг»). Пустым не оставлять: на общем Dify пустой неймспейс смешал бы контуры.

### Порты

Наружу Dify не публикует ничего: единственный опубликованный порт — nginx на
`127.0.0.1:8080` (`/console/api`, `/api`, `/v1`, `/files` → `api`; остальное → `web`).
Postgres, Redis, Weaviate, `plugin_daemon` (в официальном compose его порт отладки 5003
висит на `0.0.0.0`) — только во внутренней сети compose. Правил ufw Dify не требует.

Учесть: loopback-порт достаётся любому процессу хоста, включая local-ходы агентов от `ccs`.
Консоль закрыта паролем админа, Knowledge API — dataset-ключом; `INIT_PASSWORD` закрывает
`/install` до первичной настройки.

### Проверка

| Критерий | Команда | Факт 2026-12-08 |
|---|---|---|
| c1 сервисы | `docker compose -f /opt/ccs-dify/dify-compose.yml ps` | 9 сервисов `Up`; `api`, `web`, `postgres`, `redis`, `weaviate`, `worker`, `nginx` — `(healthy)`; `plugin_daemon`, `worker_beat` — без healthcheck; рестартов 0, OOM нет; exit 0 |
| c2 порты | `ss -lntp \| grep ':8080'`; `ss -lntp \| grep -E ':(5432\|6379\|8081)'` | только `127.0.0.1:8080` (`docker-proxy`); второй — пусто |
| c3 изнутри | `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/console/api/setup` | `200` |
| c3 снаружи | с `185.10.130.23` на `87.228.24.16:{8080,5432,6379,3000,5003}` + `tcpdump -ni eth0` на ВМ | SYN доходят до `eth0`, ответа нет — timeout. Проверять только `tcpdump`'ом: с `worker` исходящие идут через его TUN, и `curl`/`/dev/tcp` там дают ложный «connect» |
| Knowledge API | `curl -H "Authorization: Bearer $(cat /root/rr-dify-knowledge-key)" 'http://127.0.0.1:8080/v1/datasets?limit=1'` | `200`, `{"data":[],…,"total":0}`; без ключа — `401` |
| Индексация | база `economy` → документ `create-by-text` → `indexing-status` → `retrieve` → удаление | `completed`, найдено 1, `DELETE` → `204`, баз 0 |
| Weaviate | из `api`: `curl http://weaviate:8080/v1/schema` без ключа / с `WEAVIATE_API_KEY` | `401` / `200` |
| c4 лимиты | `docker inspect -f '{{.HostConfig.Memory}}'` по контейнерам `ccs-dify` | сумма 8 254 390 272 B = **7872 МиБ ≤ 8 ГиБ** |
| c5 секреты | `stat -c %a /opt/ccs-dify/.env`; `grep -c '^SECRET_KEY=.' …` | `600`, `1`; неймспейс — выше |

### Память

`docker stats --no-stream` 2026-12-08, в покое после старта (баз нет):

| Сервис | Факт / лимит |
|---|---|
| `api` | 525 МиБ / 1,25 ГиБ |
| `worker` | 712 МиБ / 1,5 ГиБ |
| `worker_beat` | 521 МиБ / 768 МиБ |
| `web` | 115 МиБ / 512 МиБ |
| `postgres` | 81 МиБ / 1 ГиБ |
| `weaviate` | 38 МиБ / 1,56 ГиБ (`GOMEMLIMIT=1250MiB`) |
| `plugin_daemon` | 15 МиБ / 768 МиБ |
| `nginx` | 9 МиБ / 128 МиБ |
| `redis` | 4 МиБ / 256 МиБ |
| **итого** | **~2,0 ГиБ** из 7,69 ГиБ лимита |

Повторный замер в тот же день (перед пересчётом `MemoryMax`) — 1996 МиБ суммой, разница с
таблицей в пределах шума.

Weaviate растёт с числом векторов (`high_quality`, см. «Эмбеддинги»): при росте баз — снова
`docker stats`, при упоре в лимит поднимать его за счёт `worker` (тот в покое на половине).

`MemoryMax` `ccs-agents.slice` посчитан с Dify **по факту** — 2,5 ГиБ (1,95 + запас на
индексацию), а не по сумме лимитов 7,69 ГиБ: расчёт и правило пересчёта при росте баз —
«ОС и юниты» → «Расчёт `MemoryMax`».

### Эмбеддинги

Сделано 2026-12-08 (Р33, решение владельца): базы знаний — **`high_quality`**, эмбеддинги
считает своя модель **`bge-m3`** на CPU (GPU на площадке нет), как `nomic-embed-text` рядом
с чат-моделью на `worker`. `Dify:IndexingTechnique=high_quality` — явно в шаблоне
[`appsettings.Local.rr.example.json`](appsettings.Local.rr.example.json) и на ВМ.

| Что | Значение |
|---|---|
| Сервер | llama.cpp `llama-server --embeddings`, образ `ghcr.io/ggml-org/llama.cpp@sha256:fd349ea1…` (1.1.1-dev, build 13043) |
| Модель | `bge-m3` Q8_0 (`gpustack/bge-m3-GGUF`, 634 553 760 B, sha256 `950f4a8e5e19477a6d3c26d2f162233c20002c601f75e4b002e3239997821167`), 1024 измерения, мультиязычная |
| Веса | `/opt/ccs/models/embeddings/bge-m3-Q8_0.gguf`, root 644, в контейнер — только чтение |
| Юнит | [`ccs-embeddings.service`](ccs-embeddings.service) → `/etc/systemd/system/`, системный, `enabled`, `Restart=always`, вне `ccs-agents.slice` |
| Адрес | хост: `127.0.0.1:8099` (только loopback, для проверок); Dify: `http://ccs-embeddings:8080/v1` |
| Параметры | `-c/-b/-ub 4096` (вход целиком в физический батч), `-np 1`, `-t 6`, `--cpus 6` |
| Лимит памяти | `--memory 2g --memory-swap 2g` (у Docker: контейнер живёт в своём cgroup, `MemoryMax` юнита на него не действует) |
| Авторизация | нет: порт только на loopback хоста и во внутренней сети compose Dify |

**Почему контейнер, а не бинарь на хосте.** Эмбеддер зовёт `plugin_daemon` Dify, а он живёт в
Docker: `127.0.0.1` изнутри контейнера — сам контейнер, до loopback хоста он не дотягивается.
Поэтому `llama-server` запущен контейнером в сети `ccs-dify_default` (DNS-имя
`ccs-embeddings`), а на хост опубликован только `127.0.0.1:8099`. Docker-порты идут мимо
ufw, поэтому публикация — строго на loopback (сторож `SelectelLocalTemplateTests`).

**Грабли — `docker compose down` у Dify.** Сеть `ccs-dify_default` с подключённым эмбеддером
compose не удалит («has active endpoints»). Порядок: `systemctl stop ccs-embeddings` →
`down`/`up -d` → `systemctl start ccs-embeddings`. Регламентное обновление (`stop`/`up -d`,
«Обновление» ниже) сеть не пересоздаёт, его это не касается. Если сети нет (Dify ещё не
поднят), юнит падает и повторяет запуск раз в 10 с.

#### Установка

Под root; `ccs-embeddings.service` — `scp` в `/root`. Шаги идемпотентны.

```bash
install -d -m 755 /opt/ccs/models /opt/ccs/models/embeddings
cd /opt/ccs/models/embeddings
[ -f bge-m3-Q8_0.gguf ] || { curl -fsSL -o bge-m3-Q8_0.gguf.part \
  https://huggingface.co/gpustack/bge-m3-GGUF/resolve/main/bge-m3-Q8_0.gguf \
  && mv bge-m3-Q8_0.gguf.part bge-m3-Q8_0.gguf; }
echo '950f4a8e5e19477a6d3c26d2f162233c20002c601f75e4b002e3239997821167  bge-m3-Q8_0.gguf' | sha256sum -c
docker pull ghcr.io/ggml-org/llama.cpp@sha256:fd349ea1bebb5b2eb1e31987260d955261d6c9f2d72bf7768d7922e76f0dcb1a  # ~1,2 ГБ, ~5 мин
install -m 644 /root/ccs-embeddings.service /etc/systemd/system/ccs-embeddings.service
systemctl daemon-reload && systemctl enable --now ccs-embeddings
```

#### Подключение в Dify

Через консольное API под служебным админом (вход — как в «Первичная настройка и ключ»),
под root на ВМ. Плагин OpenAI-совместимого провайдера — из marketplace
(`marketplace.dify.ai` с ВМ доступен, зависимости плагин тянет из PyPI). Ключ — любая
непустая строка: эмбеддер без авторизации, а Dify требует поле.

```bash
umask 077; B=http://127.0.0.1:8080/console/api; J=/root/.dify-cookies; F=/root/rr-dify-admin.json
jq '{email, password: (.password|@base64), remember_me: true}' $F \
  | curl -s -c $J -b $J -H 'Content-Type: application/json' -d @- $B/login
CSRF=$(awk '$6=="csrf_token"{print $7}' $J)
c(){ curl -s -b $J -H "X-CSRF-Token: $CSRF" -H 'Content-Type: application/json' "$@"; }
# 1. плагин (идентификатор — latest_package_identifier из marketplace API)
c -X POST $B/workspaces/current/plugin/install/marketplace -d '{"plugin_unique_identifiers":
  ["langgenius/openai_api_compatible:0.0.87@f91aff12eb99ddf7a35c82403f25f086fd65391914c3f5d48ce6f702bc7274ef"]}'
#    статус: c $B/workspaces/current/plugin/tasks/<task_id> | jq .task.status   → success
# 2. модель (сначала .../models/credentials/validate тем же телом без name → success)
P=langgenius/openai_api_compatible/openai_api_compatible
c -X POST $B/workspaces/current/model-providers/$P/models/credentials -d '{"model":"bge-m3",
  "model_type":"text-embedding","name":"ccs-embeddings","credentials":{"api_key":"local-no-auth",
  "endpoint_url":"http://ccs-embeddings:8080/v1","endpoint_model_name":"bge-m3",
  "context_size":"4096","max_chunks":"16","encoding_format":"float"}}'
# 3. модель эмбеддингов по умолчанию воркспейса — без неё создание базы high_quality падает
c -X POST $B/workspaces/current/default-model -d "{\"model_settings\":[{\"model_type\":
  \"text-embedding\",\"provider\":\"$P\",\"model\":\"bge-m3\"}]}"
rm -f $J
```

Дальше — `Dify:IndexingTechnique=high_quality` в `/opt/ccs/app/appsettings.Local.json`
(`jq` во временный файл, `ccs:ccs 600`, `mv`) и перезапуск `ccs`. Базы, созданные раньше в
`economy`, Dify сам не переводит — переиндексировать (смена режима в настройках базы) или
пересоздать. На 2026-12-08 баз на площадке не было: у единственного проекта `Test`
(владелец `andrey`) индексация не включалась.

#### Обновление модели или сервера

- **Образ llama.cpp** — новый digest в `CCS_EMB_IMAGE` юнита (в репозитории и
  `/etc/systemd/system/`), `docker pull` по digest, `daemon-reload`, `restart ccs-embeddings`,
  проверка ниже. Откат — прежний digest.
- **Другой квант той же модели** (F16 — точнее, ~1,2 ГБ весов) — файл в
  `/opt/ccs/models/embeddings/`, `CCS_EMB_MODEL` в юните, рестарт. Векторы совместимы
  (та же модель и размерность), переиндексация не нужна.
- **Другая модель** (`nomic-embed-text` — 768 измерений) — векторы несовместимы: новая модель
  в Dify (шаг 2 с другим `model`, `--alias` в юните), смена модели по умолчанию (шаг 3) и
  смена модели эмбеддингов **в каждой базе** с переиндексацией. Старую модель не удалять,
  пока на ней есть базы.

#### Память

Пик RSS `llama-server` под полным батчем (16 входов, 7126 токенов) — **0,91 ГиБ** (`VmHWM`
952 548 kB: anon 313 МиБ + веса через mmap 611 МиБ); в покое 0,74 ГиБ. Лимит контейнера —
2 ГиБ, в расчёте `MemoryMax` — строка 1,5 ГиБ («ОС и юниты» → «Расчёт `MemoryMax`»).
Замер: `grep -E 'VmHWM|RssAnon|RssFile' /proc/$(docker inspect -f '{{.State.Pid}}' ccs-embeddings)/status`.
`memory.peak` cgroup контейнера ниже RSS: страницы весов, уже лежавшие в кэше после
скачивания, учтены за другим cgroup. Ориентир — `VmHWM`.

Скорость на 8 vCPU (6 потоков): батч из 33 входов на 2946 токенов — 11 с. Первая
индексация (3 документа по 1 КБ, от `POST /knowledge/index` до `completed` у всех) — **9 с**,
основное время уходит на очередь Celery. Большая база будет индексироваться долго: это
приемлемо, площадка небольшая.

#### Проверка

| Критерий | Команда | Факт 2026-12-08 |
|---|---|---|
| b1 эмбеддер | `curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -d '{"model":"bge-m3","input":"проверка"}' http://127.0.0.1:8099/v1/embeddings`; `ss -lntp \| grep 8099` | `200`, 1024 измерения; слушает только `127.0.0.1:8099` (`docker-proxy`); из `plugin_daemon` `http://ccs-embeddings:8080/health` → `200` |
| b2 Dify | `c "$B/workspaces/current/default-model?model_type=text-embedding"`; база через продукт (`POST /api/projects/{id}/knowledge/index`) → Knowledge API `GET /v1/datasets/{id}` | модель по умолчанию `bge-m3`; база `rr:admin:rr-emb-check` — `high_quality`, `bge-m3`, `embedding_available: true` |
| b2 по смыслу | `GET /api/projects/{id}/knowledge/search?q=…` по перефразу; для контраста Knowledge API `retrieve` с `keyword_search` | «можно ли вернуть средства, если я передумал стартовать» → `возврат.md` 0,646 (следующий 0,355); «где перекусить и попить во время забега» → `питание.md` 0,607; «куда поставить машину» → `парковка.md` 0,596. `keyword_search` по тем же запросам — пусто |
| b3 память | `VmHWM` выше; `systemctl --user -M ccs@ show ccs-agents.slice -p MemoryMax` | пик 0,91 ГиБ; `MemoryMax=11811160064` (11G) применён на ВМ |
| b4 перезагрузка | `reboot`; затем `systemctl is-active ccs-embeddings`, `docker compose … ps`, `systemctl --user -M ccs@ is-active ccs`, пробный `/v1/embeddings` и поиск через продукт | `systemctl reboot` в 15:58:31 UTC (окно без ходов); через 68 с: эмбеддер `200`, `/api/health` `204`, Dify `200`, 9 сервисов Dify, `freellmapi`, `onlyoffice-ds` и `ccs-embeddings` — `Up`, `NRestarts=0`, `MemoryMax` 11G на месте; поиск через продукт после перезагрузки — `возврат.md` 0,646 |

Временный проект проверки `rr-emb-check` (`admin`) после приёмки удалён вместе с базой.
Первая боевая база на `bge-m3` — память персоны (`rr:andrey:persona:…`, создана продуктом
2026-12-08): 21 документ, все `completed`. После перезагрузки веса учтены в cgroup
эмбеддера: `docker stats` — 807 МиБ, `weaviate` — 165 МиБ.

**История: почему не облачный эмбеддер (Р17, Р32).** FreeLLMAPI давал Mistral только для
чата (`mistral-embed` — «No enabled providers for embedding family»). Подписка OpenCode Go
эмбеддингов не включает: `/inference/openai/v1/embeddings` — `402` (платный OpenCode API, с
баланса), `/inference/go/openai/v1/embeddings` — `400` «isn't included in OpenCode Go»,
`/zen/go/v1/embeddings` — `404`. До Р33 площадка жила в `economy`: Dify в нём подменяет
`search_method` на `keyword_search`, смыслового поиска нет. **Rerank не ставим:** Dify без
него работает, переранжирование выключено.

### Обновление

Регламент — Р15; порядок для Dify:

1. Новый тег — из официального `docker/docker-compose.yaml` целевого релиза: `api`/`web`
   одной версией, `plugin_daemon` и `weaviate` — как там. Сверить список переменных
   окружения сервисов с официальными `envs/*.defaults` релиза.
2. Бэкап: `docker compose -f /opt/ccs-dify/dify-compose.yml stop` → `tar -C /srv -czf
   /srv/ccs-backup/dify-$(date +%F).tar.gz ccs-dify` плюс копия `/opt/ccs-dify/.env` в архив
   секретов → `start`. Без остановки снимок postgres/weaviate не консистентен.
3. Правка тегов в репозитории, выкладка `dify-compose.yml` в `/opt/ccs-dify/`,
   `pull` и `up -d`. Миграции БД `api` прогоняет сам при старте (`MIGRATION_ENABLED=true`);
   `worker` и `worker_beat` их не запускают.
4. Проверка — таблица выше. Откат: старые теги, `stop`, восстановление `/srv/ccs-dify` из
   архива (миграции вниз Dify не откатывает), `up -d`.

`SECRET_KEY` при обновлении не менять: им зашифрованы ключи провайдеров моделей в БД.

### Открытые пункты Dify

| # | Пункт | Состояние |
|---|---|---|
| 1 | Смысловой поиск | **закрыт (Р33)**: эмбеддер `bge-m3` на CPU, `high_quality`, приёмка по смыслу — «Эмбеддинги» |
| 2 | `MemoryMax` `ccs-agents.slice` пересчитан по факту с Dify и эмбеддером: 11G (`50-memory-limits.conf`) | применено на ВМ (Р33); дальше — по правилу пересчёта («Расчёт `MemoryMax`») |
| 3 | Админ консоли `dify-admin@rr.local` — наш служебный; приглашение заказчику не дойдёт (нет SMTP) | при передаче площадки — `flask create-tenant` или смена пароля служебного админа («Доступ админа заказчика») |
| 4 | Алерт по `/srv/ccs-dify` (бюджет 60 ГБ) | Р14 |
| 5 | Бэкап `/srv/ccs-dify` в offsite | Р13 |

## OnlyOffice: установка и обновление

Сделано 2026-12-08 (Р18) по SSH `root@87.228.24.16`. OnlyOffice Document Server (DS) —
редактор документов продукта (`OnlyOffice:*`), живёт на той же ВМ отдельным
compose-проектом `ccs-onlyoffice`, один контейнер `onlyoffice-ds`.

### Состав

[`onlyoffice-compose.yml`](onlyoffice-compose.yml): образ `onlyoffice/documentserver:10.0.0.1`
(версия DS `10.0.0.169`; на 2026-12-08 тег `latest` указывает на него же), лимит памяти
3 ГиБ (`mem_limit` = `memswap_limit`), healthcheck — из образа (`/healthcheck` = `true`).

| Переменная | Значение | Зачем |
|---|---|---|
| `JWT_ENABLED` | `true` | без JWT DS — открытый редактор для любого, кто дотянется до порта |
| `JWT_SECRET` | из `.env` (`${JWT_SECRET:?}`) | пустой секрет DS молча заменил бы случайным — продукт с ним бы не совпал |
| `ALLOW_PRIVATE_IP_ADDRESS` | `true` | DS скачивает документ и шлёт callback на `host.docker.internal` (172.17.0.1, приватный адрес); без разрешения фильтр запросов DS его режет. Метаданные облака (`ALLOW_META_IP_ADDRESS`) закрыты |
| `PLUGINS_ENABLED` | `false` | менеджер плагинов при старте ходит в интернет за обновлениями |
| `WOPI_ENABLED` | `false` | продукт работает через Docs API, WOPI не нужен |

### Где что лежит

| Что | На ВМ | В репозитории |
|---|---|---|
| Compose | `/opt/ccs-onlyoffice/onlyoffice-compose.yml`, root 644 | [`onlyoffice-compose.yml`](onlyoffice-compose.yml) |
| Секрет JWT | `/opt/ccs-onlyoffice/.env`, **root:root 600** | образец [`onlyoffice.env.example`](onlyoffice.env.example) |
| Данные | `/srv/ccs-onlyoffice/{data,lib,logs,fonts}` (bind-mount'ы) | — |

**Данные — bind-mount'ы на `/srv/ccs-onlyoffice`, а не named volumes** в `/var/lib/docker`:
так же, как у Dify, — один корень для бэкапа (Р13) и для алерта по диску (Р14); диск у ВМ
один («ВМ и сеть» → «Диск»), так что по месту варианты равны. Документы DS не хранит:
источник правды — файлы проекта в продукте, в `lib` лежит кэш конвертации, в `data` —
`runtime.json` и служебные ключи DS. Внутренние postgres/rabbitmq/redis DS живут в слое
контейнера: при пересоздании теряются только незакрытые сессии правки (см. «Обновление»).

**Тот же секрет — в продукте.** Значение `JWT_SECRET` из `/opt/ccs-onlyoffice/.env`
переносится в `OnlyOffice:JwtSecret` файла `/opt/ccs/app/appsettings.Local.json` при
выкладке (Р5-д/Р6, плейсхолдер `{ONLYOFFICE_JWT_SECRET}`), в трекер и чат не пишется.
Им продукт подписывает конфигурацию редактора (Р19). Разошлись — редактор не откроется.

### Установка

Под root, `onlyoffice-compose.yml` предварительно `scp` в `/root`. Шаги идемпотентны:
существующий `.env` не перезаписывается. `.env` генерируется целиком, а не из образца
[`onlyoffice.env.example`](onlyoffice.env.example): там `JWT_SECRET` пуст намеренно —
`${JWT_SECRET:?}` в compose отвергает пустое значение, но принял бы любой текст из git
(плейсхолдер `{ONLYOFFICE_JWT_SECRET}` в том числе) как секрет. Проверка перед `up`
пропускает только 64 hex и сам секрет не печатает.

```bash
install -d -m 755 /opt/ccs-onlyoffice /srv/ccs-onlyoffice
install -m 644 /root/onlyoffice-compose.yml /opt/ccs-onlyoffice/onlyoffice-compose.yml
install -d -m 755 /srv/ccs-onlyoffice/data /srv/ccs-onlyoffice/lib /srv/ccs-onlyoffice/logs /srv/ccs-onlyoffice/fonts
if [ ! -f /opt/ccs-onlyoffice/.env ]; then (umask 077
  printf 'JWT_SECRET=%s\nDS_DATA_DIR=%s\n' "$(openssl rand -hex 32)" /srv/ccs-onlyoffice \
    > /opt/ccs-onlyoffice/.env); fi
chown root:root /opt/ccs-onlyoffice/.env && chmod 600 /opt/ccs-onlyoffice/.env
grep -Eqx 'JWT_SECRET=[0-9a-f]{64}' /opt/ccs-onlyoffice/.env \
  || { echo 'JWT_SECRET в /opt/ccs-onlyoffice/.env — не 64 hex, compose не поднимаю' >&2; exit 1; }
ufw allow in on br-ccs-office to any port 5000 proto tcp comment "onlyoffice ds -> backend"
cd /opt/ccs-onlyoffice && docker compose -f onlyoffice-compose.yml pull && docker compose -f onlyoffice-compose.yml up -d
```

Первый старт до `healthy` — ~15 с, в покое 426 МиБ из 3 ГиБ.

### Сеть и порты

- **Наружу — ничего.** Единственный опубликованный порт — `127.0.0.1:8090` → `80`
  контейнера; продукт ходит туда по `OnlyOffice:ServerUrl` и проксирует `/web-apps/*` и
  версионные пути. Опубликованные Docker'ом порты идут мимо ufw, поэтому `0.0.0.0` в
  compose недопустим. Учесть: loopback-порт достаётся любому процессу хоста, включая
  local-ходы агентов от `ccs`; без подписи JWT DS отвечает отказом (см. «Проверка»).
- **Путь к бэкенду (callback).** `extra_hosts: host.docker.internal:host-gateway` даёт
  контейнеру имя → `172.17.0.1` (адрес `docker0`); `OnlyOffice:BackendUrl` =
  `http://host.docker.internal:5000`. Kestrel слушает `0.0.0.0:5000` (Р5).
- **Свой мост с фиксированным именем `br-ccs-office`.** Compose заводит сеть проекта на
  своём мосте, а не на `docker0`, и правило Р4 «5000 только с `docker0`» DS не пускает —
  пакеты к `172.17.0.1` входят в хост с интерфейса моста. Имя моста зафиксировано
  (`com.docker.network.bridge.name`), чтобы правило ufw не зависело от случайного
  `br-<id>`. Отдельная сеть ещё и отделяет DS от песочницы на `docker0`: код агентов до
  DS напрямую по мосту не дотянется. Проверено: без правила `curl` из DS к
  `host.docker.internal:5000` — `000` (timeout), с правилом — `204`.

### Проверка

Бэкенда на ВМ на 2026-12-08 ещё нет (Р6), поэтому c4 — с пробным слушателем
`python3` на `0.0.0.0:5000`, отвечающим `204` на `/api/health` (как в Р4). Повторить
c4 с живым бэкендом после Р6; сквозное «открыть документ» — после Р19.

| Критерий | Команда | Факт 2026-12-08 |
|---|---|---|
| c1 | `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8090/healthcheck`; `docker inspect -f '{{.State.Status}}' onlyoffice-ds` | `200` (тело `true`); `running`, `(healthy)`, рестартов 0, OOM нет |
| c2 изнутри | `ss -lntp \| grep ':8090'` | только `127.0.0.1:8090` (`docker-proxy`) |
| c2 снаружи | с `185.10.130.23` на `87.228.24.16:8090` + `tcpdump -ni eth0 'tcp port 8090'` на ВМ | только повторы SYN, ответа нет. Как и у Dify — проверять `tcpdump`'ом: с `worker` исходящие идут через его TUN |
| c3 | `docker exec onlyoffice-ds printenv JWT_ENABLED`; `stat -c %a /opt/ccs-onlyoffice/.env` | `true`; `600` (`root:root`), секрет — 64 hex, попал в `local.json` DS |
| JWT в деле | `POST /coauthoring/CommandService.ashx` `{"c":"version"}` без токена / с HS256-токеном на секрете из `.env` | `{"error":6}` (неверный токен) / `{"error":0,"version":"10.0.0.169"}` |
| c4 | `docker exec onlyoffice-ds curl -s -o /dev/null -w '%{http_code}' http://host.docker.internal:5000/api/health` | `204` (пробный слушатель); `getent hosts host.docker.internal` = `172.17.0.1` |
| c5 | `docker inspect -f '{{.HostConfig.Memory}}' onlyoffice-ds` | `3221225472` = 3 ГиБ (своп тот же — без подкачки) |

### Обновление

Регламент — Р15; порядок для DS:

1. Новый тег — конкретная сборка (`X.Y.Z.N`), не `latest` и не `X.Y`. Сверить в журнале
   изменений DS, не поменялись ли переменные entrypoint (`/app/ds/run-document-server.sh`:
   `JWT_*`, `ALLOW_PRIVATE_IP_ADDRESS`, `PLUGINS_ENABLED`).
2. Закрыть сессии правки: пока документ открыт, несохранённые изменения живут во
   внутренней БД контейнера и при пересоздании пропадут. Окно — когда редакторов нет;
   после ухода последнего DS сам отдаёт файл продукту callback'ом.
3. Бэкап: `docker compose -f /opt/ccs-onlyoffice/onlyoffice-compose.yml stop` →
   `tar -C /srv -czf /srv/ccs-backup/onlyoffice-$(date +%F).tar.gz ccs-onlyoffice` плюс
   копия `/opt/ccs-onlyoffice/.env` в архив секретов.
4. Правка тега в репозитории, выкладка `onlyoffice-compose.yml` в `/opt/ccs-onlyoffice/`,
   `pull` и `up -d`. Проверка — таблица выше плюс открытие документа в продукте. Откат —
   старый тег, восстановление `/srv/ccs-onlyoffice` из архива, `up -d`.

**`JWT_SECRET` при обновлении не менять** — `.env` не трогается. Смена секрета — только
вместе с `OnlyOffice:JwtSecret` продукта и перезапуском обоих.

### Открытые пункты OnlyOffice

| # | Пункт | Состояние |
|---|---|---|
| 1 | c4 с живым бэкендом вместо пробного слушателя | сделано в Р6: `docker exec onlyoffice-ds curl http://host.docker.internal:5000/api/health` → `204` |
| 2 | Сквозная проверка «открыть документ → правка → сохранение callback'ом» | после Р19 |
| 3 | Алерт по `/srv/ccs-onlyoffice` и бэкап в offsite | Р14 / Р13 |

## FreeLLMAPI

Сделано 2026-12-08 (Р22) по SSH `root@87.228.24.16`. **Решение владельца (2026-12-08):**
FreeLLMAPI на этой же ВМ — основной провайдер для тестов. Это роутер бесплатных
LLM-провайдеров за одним эндпоинтом: OpenAI-совместимый `/v1/chat/completions` и
Anthropic-совместимый `/v1/messages`, ключи провайдеров зашифрованы в своей SQLite.
Отдельный compose-проект `ccs-freellmapi`, один контейнер `freellmapi`.

### Состав

[`freellmapi-compose.yml`](freellmapi-compose.yml): образ
`ghcr.io/tashfeenahmed/freellmapi:v0.16.27@sha256:d8abf575de736efde81482a42143e142a4b40662ebd47a75d740b32bc110d788`
(коммит `2a7205ae`, собран 2026-11-12).

| Что | Значение | Зачем |
|---|---|---|
| Тег | `v0.16.27` + digest, **не `latest`** | `latest` собирается с `main` и уезжает вперёд релизов: 2026-12-08 его digest `3087a05c…` ≠ `v0.16.27` |
| Реестр | GHCR, пакет **публичный** | анонимный pull с ВМ проходит, GHCR-токен не нужен |
| Порт | `127.0.0.1:3001` → `3001` | бэкенду на хосте; опубликованные Docker'ом порты идут мимо ufw, поэтому `0.0.0.0` недопустим |
| `ENCRYPTION_KEY` | из `.env` (`${ENCRYPTION_KEY:?}`), 64 hex | им зашифрованы ключи провайдеров в SQLite; в production без него сервер не стартует |
| `ALLOWED_HOSTS` | `localhost,freellm.87.228.24.16.sslip.io` | поддомен веб-морды (Р24) — Caddy передаёт `Host` клиента как есть; список включает проверку заголовка `Host` (защита от DNS-rebinding): проходят loopback-имена и перечисленные; пустой список проверку выключает |
| Том | `freellmapi-data` → `/app/server/data` | `freeapi.db` (+ `-wal`, `-shm`) |
| Лимит памяти | 1 ГиБ (`mem_limit` = `memswap_limit`) | в покое ~95 МиБ |
| healthcheck | из образа: `GET /api/ping` каждые 30 с | |

Обновление каталога моделей сервис тянет сам (`catalog-sync` с `api.freellmapi.co` раз в
12 ч) — это данные, не код; образ меняется только правкой тега.

### Где что лежит

| Что | На ВМ | В репозитории |
|---|---|---|
| Compose | `/opt/ccs-freellmapi/freellmapi-compose.yml`, root 644 | [`freellmapi-compose.yml`](freellmapi-compose.yml) |
| Секреты | `/opt/ccs-freellmapi/.env`, **root:root 600** | образец [`freellmapi.env.example`](freellmapi.env.example) |
| Данные | именованный том `freellmapi-data` (`/var/lib/docker/volumes/freellmapi-data/_data`) | — |
| Учётка дашборда | `/root/rr-freellmapi-admin.json`, root 600 (`email`, `password`) | — (секрет) |
| Сайт веб-морды (Р24) | `/etc/caddy/sites.d/freellm-web.caddy`, root:caddy 640 (с хешем пароля) | [`freellm-web.caddy`](freellm-web.caddy) (плейсхолдер `{FREELLM_WEB_HASH}`) |
| Пароль `basic_auth` | `/root/rr-freellm-web.txt`, root 600 | — (секрет) |

**Том именованный, а не bind на `/srv`, как у Dify и DS** — так в постановке Р22 (то же
имя, что на Host A, — проще перенос дампа). Имя зафиксировано (`name: freellmapi-data`),
префикса проекта нет. Бэкап (Р13) берёт его отдельно — команда ниже.

**Два разных секрета в `.env`:**
- `ENCRYPTION_KEY` — читает сервер. **Ключ и том — пара**: с чужим ключом сервер не
  расшифрует ни одного ключа провайдера (`isKeyStoreDecryptable` = false, провайдеры
  отваливаются один за другим).
- `FREELLM_BEARER_KEY` — сервер его **не читает**. Единый Bearer-ключ клиентов сервер
  генерирует сам при первом старте и хранит в SQLite (`settings.unified_api_key`, вид
  `freellmapi-<48 hex>`), в лог не печатает. В `.env` — копия для переноса в
  `LlmProviders.freellmapi.ApiKey` продукта. Перевыпустили ключ в дашборде — обновить и
  `.env`, и `appsettings.Local.json`.

### Установка (чистая)

Под root, из каталога с `freellmapi-compose.yml` и `freellmapi.env.example` (`scp` в
`/root`). Шаги идемпотентны: существующий `.env` не перезаписывается.

```bash
install -d -m 755 /opt/ccs-freellmapi
install -m 644 /root/freellmapi-compose.yml /opt/ccs-freellmapi/freellmapi-compose.yml
if [ ! -f /opt/ccs-freellmapi/.env ]; then (umask 077
  sed -e "s|{FREELLMAPI_ENCRYPTION_KEY}|$(openssl rand -hex 32)|" \
      /root/freellmapi.env.example > /opt/ccs-freellmapi/.env); fi
chown root:root /opt/ccs-freellmapi/.env && chmod 600 /opt/ccs-freellmapi/.env
cd /opt/ccs-freellmapi && docker compose -f freellmapi-compose.yml up -d
```

До `healthy` — ~15 с. **Сразу после старта — первичная настройка** (пока дашборд никем не
занят). Запрос с хоста приходит в контейнер с адреса docker-моста, а не с loopback,
поэтому нужен одноразовый код из лога (`First-run setup code: …`); после настройки код
гаснет. Без этого шага первую учётку заберёт любой процесс хоста, дотянувшийся до порта.

```bash
umask 077; B=http://127.0.0.1:3001; F=/root/rr-freellmapi-admin.json
[ -f $F ] || jq -n --arg p "$(openssl rand -hex 16)" '{email:"freellmapi-admin@rr.local",password:$p}' > $F
CODE=$(docker logs freellmapi 2>&1 | sed -n 's/.*First-run setup code: //p' | tail -1)
TOKEN=$(jq --arg c "$CODE" '. + {setupCode:$c}' $F \
  | curl -s -H 'Content-Type: application/json' -d @- $B/api/auth/setup | jq -r .token)
KEY=$(curl -s -H "Authorization: Bearer $TOKEN" $B/api/settings/api-key | jq -r .apiKey)
sed -i "s|^FREELLM_BEARER_KEY=.*|FREELLM_BEARER_KEY=$KEY|" /opt/ccs-freellmapi/.env
```

Ключ из `FREELLM_BEARER_KEY` переносится в `LlmProviders.freellmapi.ApiKey`
`/opt/ccs/app/appsettings.Local.json` при выкладке (Р5-д/Р6), в трекер и чат не пишется.
Дашборд в браузере — через поддомен с паролем (Р24, «Доступ к дашборду FreeLLMAPI» ниже)
или через туннель: `ssh -L 3001:127.0.0.1:3001 root@87.228.24.16`, затем
`http://localhost:3001`; вход в сам дашборд — из `/root/rr-freellmapi-admin.json`.

### Перенос данных с Host A

**Состояние на 2026-12-08: данных нет.** Дамп `freellmapi-data.tar.gz` и `.env`
(`ENCRYPTION_KEY`, `FREELLM_BEARER_KEY`) с Host A `192.168.7.65` ждём от владельца; с
`worker` Host A недоступен (`No route to host`). Поднят чистый экземпляр: ключей
провайдеров 0, учётка дашборда — наша служебная.

Когда дамп будет (оба файла — `scp` в `/root`, права 600):

```bash
tar -tzf /root/freellmapi-data.tar.gz | head   # где лежит freeapi.db: в корне архива или в data/
cd /opt/ccs-freellmapi && docker compose -f freellmapi-compose.yml stop
docker run --rm --entrypoint sh -v freellmapi-data:/data -v /root:/in:ro \
  ghcr.io/tashfeenahmed/freellmapi@sha256:d8abf575de736efde81482a42143e142a4b40662ebd47a75d740b32bc110d788 \
  -c 'rm -rf /data/* && tar -xzf /in/freellmapi-data.tar.gz -C /data && chown -R node:node /data && ls -la /data'
# .env: ENCRYPTION_KEY и FREELLM_BEARER_KEY — значениями с Host A (ключ — пара к тому)
docker compose -f freellmapi-compose.yml up -d
```

После переноса учётка дашборда — та, что была на Host A (`users` едет в дампе), наш
`/root/rr-freellmapi-admin.json` к ней не подходит — удалить. Если в архиве есть
верхний каталог (`data/…`), `freeapi.db` должен оказаться прямо в `/data` — поправить
`-C`/`--strip-components=1`. Проверка — таблица ниже, плюс `GET /api/keys` с числом
ключей > 0 и `GET /api/health` дашборда: ключи расшифровываются (иначе — не тот
`ENCRYPTION_KEY`).

Ручная настройка без дампа: в дашборде (Keys) добавить ключи бесплатных тарифов
провайдеров — достаточно двух-трёх из «доступных с ВМ» ниже, каждый выдаётся на сайте
провайдера по регистрации.

### Проверка

| Критерий | Команда | Факт 2026-12-08 |
|---|---|---|
| c1 контейнер | `docker inspect -f '{{.State.Health.Status}} {{.RestartCount}} {{.State.OOMKilled}}' freellmapi` | `healthy 0 false`, ~95 МиБ из 1 ГиБ |
| c1 порт изнутри | `ss -lntp \| grep ':3001'` | только `127.0.0.1:3001` (`docker-proxy`) |
| c1 порт снаружи | с `185.10.130.23` на `87.228.24.16:3001` + `tcpdump -ni eth0 'tcp port 3001'` на ВМ | только повторы SYN, ответа нет. Проверять `tcpdump`'ом: с `worker` исходящие идут через его TUN, `/dev/tcp` там врёт «connect» |
| c2 ping | `curl -s http://127.0.0.1:3001/api/ping` | `200` `{"status":"ok",…}` |
| c2 keys | `curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:3001/api/keys` (сессия дашборда, см. ниже) | `200`, `[]` — ключей провайдеров 0; без токена — `401` |
| Единый ключ | `curl -s -H "Authorization: Bearer $FREELLM_BEARER_KEY" http://127.0.0.1:3001/v1/models` | `200`, 323 модели каталога; без ключа — `401` |
| Ход без ключей | `POST /v1/chat/completions` и `/v1/messages` с единым ключом | `503 no_provider` / `overloaded_error`: «437 models skipped: no key configured for their platform» — маршруты живы, провайдеров нет |
| c3 секреты | `stat -c '%a %U:%G' /opt/ccs-freellmapi/.env`; `grep -c '^ENCRYPTION_KEY=[0-9a-f]\{64\}$'` | `600 root:root`, `1` |

**`/api/keys` открывается сессией дашборда, а не единым ключом**: единым ключом — `401`
(он только для `/v1`, `/mcp`). Сессия — вход учёткой дашборда:

```bash
TOKEN=$(curl -s -H 'Content-Type: application/json' -d @/root/rr-freellmapi-admin.json \
  http://127.0.0.1:3001/api/auth/login | jq -r .token)
```

### Провайдеры и ключи (Р23)

Сделано 2026-12-08 (Р23). Живые провайдеры **есть**, без Anthropic и без egress:

| id | Платформа | Ключ | Модели | Статус | Ограничение |
|---|---|---|---|---|---|
| 1 | `ovh` (OVH AI Endpoints) | без ключа (анонимно) | 11 включено: `gpt-oss-20b/120b`, Llama 3.3 70B, Qwen3.x, Mistral Small 3.2… | `healthy` | ~2 запроса в минуту на модель с IP, на деле строже: под нагрузкой — `429` |
| 2 | `aihorde` (AI Horde) | без ключа (анонимно) | 31, волонтёрские воркеры | `healthy` | очередь, часто `no worker` / `rate_limited`; запасной |
| 5 | `custom` → `https://api.z.ai/api/coding/paas/v4` | **ВРЕМЕННЫЙ** ключ GLM владельца | `glm-5.3-flash` | `healthy` | тариф z.ai Coding Plan владельца — см. ниже |

Модели-классификаторы OVH `Qwen3Guard-Gen-0.6B` (db id 177) и `Qwen3Guard-Gen-8B` (176)
**выключены**: маршрут `auto:smart` уводил на них чат, и вместо ответа приходило «Safety:
Safe». Синк каталога выключенное оператором обратно не включает (`catalog-sync.js`: «enabled=true
never re-enables a model the user turned off»).

**Временный ключ GLM.** Ключ — `LlmProviders.glm.ApiKey` боевого инстанса владельца на
`worker` (`/opt/ccs/app/appsettings.Local.json`), разрешение владельца от 2026-12-08. На ВМ он
лежит только в SQLite тома `freellmapi-data`, зашифрованный `ENCRYPTION_KEY`; в git, трекер и
чат не попадал, на ВМ передавался через stdin `ssh`. В дашборде он подписан
«ВРЕМЕННЫЙ: GLM владельца…». Почему `custom`, а не встроенная платформа `zhipu`: `zhipu` ходит
на `open.bigmodel.cn` и уходит на `api.z.ai` только если bigmodel ключ **отверг** (401/403). Этот
ключ bigmodel принимает, но отвечает `429 1309` «GLM Coding Plan истёк», а на `api.z.ai` тот
же ключ живой. Поэтому endpoint задан явно; coding-путь выбран потому, что продукт ходит в z.ai
по тому же тарифу (`/api/anthropic`), без поштучной оплаты токенов.

Убрать временный ключ (под root на ВМ):

```bash
B=http://127.0.0.1:3001
TOKEN=$(curl -s -H 'Content-Type: application/json' -d @/root/rr-freellmapi-admin.json $B/api/auth/login | jq -r .token)
curl -s -H "Authorization: Bearer $TOKEN" $B/api/keys | jq -c '.[] | {id,platform,label,status}'   # найти строку «ВРЕМЕННЫЙ»
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" $B/api/keys/5                                 # id из списка
```

Модель `glm-5.3-flash` custom-endpoint'а уходит вместе с ключом. Бэкап тома (см. «Обновление и
бэкап») ключ тоже содержит: после удаления старые архивы тома — с ключом.

**Как добавить провайдера** — дашборд (Keys) или тот же API с сессией дашборда (`$TOKEN`
выше; единым ключом `/api/*` отвечает `401`). Секрет — только через stdin или файл с правами
600, не аргументом командной строки: аргументы видны в `ps` и истории shell.

| Что | Запрос | Тело |
|---|---|---|
| Бесключевая платформа (`ovh`, `aihorde`, `kilo`) | `POST /api/keys` | `{"platform":"ovh","label":"…"}` — сервер хранит заглушку `no-key` |
| Платформа каталога с ключом | `POST /api/keys` | `{"platform":"mistral","key":"…","label":"…"}`; список платформ — `GET /api/keys/providers` |
| Свой OpenAI-совместимый endpoint | `POST /api/keys/custom` | `{"baseUrl":"https://…/v1","apiKey":"…","label":"…","models":[{"model":"id","supportsTools":true}]}` |
| Проверка здоровья | `POST /api/health/check/{id}` | — ответ `{"status":"healthy"}` |
| Выключить модель | `PATCH /api/models/{id}` | `{"enabled":false}`; id — из `GET /api/models` |
| Удалить ключ | `DELETE /api/keys/{id}` | — |

Пример с секретом из файла: `jq -n --rawfile k /root/key.txt '{platform:"mistral",key:($k|rtrimstr("\n"))}' | curl -s -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data-binary @- $B/api/keys`.

**Без ключа и без egress** (проверено с ВМ 2026-12-08): живы `ovh` и `aihorde`. Не подходят:
`kilo` — `403 Forbidden` по региону; `llm7` — сам `api.llm7.io` анонимно отвечает (модель
`default` → `gemma4:31b`), но в бесплатном каталоге v0.16.27 у платформы 0 моделей, строку
ключа пришлось удалить. Подключить его можно только как `custom` (`https://api.llm7.io/v1`,
ключ — любая строка). `pollinations` в этой версии требует publishable-ключ: бесплатная квота
— 1 pollen в час на IP.

Сквозная проверка 2026-12-08 (единый ключ из `.env`, с хоста):

| Запрос | Модель запроса | `X-Routed-Via` | Ответ |
|---|---|---|---|
| `POST /v1/chat/completions` | `auto` | `ovh/gpt-oss-20b` | `200`, «Париж» (122 токена) |
| `POST /v1/chat/completions`, `stream:true` | `auto` | OVH Llama 3.3 70B | SSE-чанки с `OK` |
| `POST /v1/messages` | `auto` / `auto:fast` | `ovh/Mistral-Small-3.2…` / `ovh/gpt-oss-120b` | `200`, `OK`, `end_turn` |
| `POST /v1/messages`, `stream:true` | `auto` | — | полный набор событий: `message_start` … `message_stop` |
| `POST /v1/chat/completions` | `glm-5.3-flash` | `custom/glm-5.3-flash` | `200`, «Париж» (78 токенов) |
| `POST /v1/messages` | `glm-5.3-flash` / `auto:smart` | `custom/glm-5.3-flash` | `200`, `OK` |
| без ключа | `auto` | — | `401` |

### Провайдеры и egress

Сеть провайдеров из контейнера на 2026-12-08 (до Р23 ключей не было). Доступность
эндпоинтов провайдеров **из контейнера** (`fetch` изнутри `freellmapi`, `sing-box`
выключен — выход прямой через `eth0`):

| Доступен напрямую (2xx или 401 «нужен ключ») | Закрыт по региону |
|---|---|
| Mistral (`401`), Zhipu `open.bigmodel.cn` (`401`), z.ai (`401`), SiliconFlow (`401`), ModelScope (`200`), Hugging Face Router (`200`), Ollama Cloud (`200`), LLM7 (`200`), Pollinations (`200`), GitHub Models (`200`), Cloudflare API (`404` на корне — отвечает) | Groq (`403 Forbidden`), Google Gemini (`403 Permission denied`), OpenRouter (`403 Access denied by security policy`), Cerebras (`403`), Cohere (`403`), NVIDIA NIM (`451`) |

Основу бесплатного пула (Groq, Gemini, OpenRouter, Cerebras) с ВМ напрямую не достать.
Варианта два:
- **egress Р20** (`sing-box`, TUN): весь исходящий трафик хоста и контейнеров уходит в
  прокси, RU — напрямую. Включится после регистрации учётки `rr-selectel` на TUIC-серверах
  (раздел «Egress»); после — повторить таблицу.
- **прокси внутри FreeLLMAPI** (дашборд → настройки прокси; в логе старта
  `[proxy] Not configured — outbound requests go direct`) — если TUN на хосте не нужен.

### Подключение в продукт

> **С 2026-12-08 (Р27б) FreeLLMAPI от продукта отключён**: записи `LlmProviders.freellmapi`
> в `appsettings.Local.json` нет, провайдер площадки — OpenCode Go («Переход на OpenCode Go»
> ниже). Контейнер `freellmapi` живёт дальше и продуктом не используется; раздел ниже — на
> случай возврата.

`LlmProviders.freellmapi` в `/opt/ccs/app/appsettings.Local.json` (шаблон — раздел
«Конфиг»): `AnthropicBaseUrl` = `http://127.0.0.1:3001` (CLI сам добавляет
`/v1/messages`), `ApiBaseUrl` = `http://127.0.0.1:3001/v1` (OpenAI-совместимые фоновые
вызовы), `ApiKey` = `FREELLM_BEARER_KEY`. Бэкенд на хосте ходит по loopback; песочница
(`docker0`) до `127.0.0.1` хоста не дотягивается и в FreeLLMAPI напрямую не ходит.

**Модели (Р23, доработка ревью Р22).** Записи `freellmapi` в `appsettings.json` нет, поэтому
шаблон несёт свой курируемый список: `Models` = `auto`, `auto:fast`, `auto:smart` (алиасы
маршрутизатора FreeLLMAPI, он сам выбирает живого провайдера). Слоты `TierStrong`/`TierMedium`/`TierWeak`
= `auto:smart`/`auto`/`auto:fast`, `MediumModel`=`auto`, `SmallModel`=`auto:fast`,
`QueryModelsApi`=`false`, `SupportsImages`=`false`. Без `Models` провайдер включён, но чат
его не выберет: ход резолвит провайдера по id модели (`LlmProviderRegistry.ResolveByModel` →
`FindModel`). Сторож `SelectelLocalTemplateTests` поднимает настоящий реестр поверх
`appsettings.json` и шаблона и проверяет: каждый id ведёт в `freellmapi` и не занят другим
провайдером, слоты ссылаются на `Models`.

**`QueryModelsApi: true` и `ModelPrefixes` не ставим — намеренно**, хотя ревью Р22 предлагало.
`/v1/models` FreeLLMAPI отдаёт 326 **голых** id без префиксов платформ (`glm-5.3-flash`,
`gpt-oss-20b`, `zhipuai-glm-4.5-air`), так что префиксы `openai/`, `zhipu/` ничего не поймают.
Опрос вывалил бы эти id в каталог под `freellmapi`, и выбор такой модели сломал бы ход двумя
способами. Первый — id уезжает в базового провайдера: либо совпал с его моделью
(`glm-5.3-flash` есть у `glm`), либо начинается с его ключа (`gpt-oss-20b` → `gpt`,
`kimi-…` → `kimi`, `minimax-…` → `minimax`, `deepseek-…` → `deepseek`: префикс по умолчанию
равен `Key`, среди префиксов выигрывает самый длинный). Ход уйдёт напрямую к этому провайдеру
с его ключом (`glm` — в z.ai) или в отказ «провайдер не настроен». Второй — остальные id (без
владельца и без префикса) уходят в родной Claude, а он с этой ВМ отвечает 403. Конкретную
модель FreeLLMAPI можно добавить в `Models` руками, если её id не занят базовыми провайдерами
(сторож это проверит).

**Ограничение: container-пользователи до FreeLLMAPI не доходят.** CLI песочницы получает
`ANTHROPIC_BASE_URL` провайдера как есть (`LlmProviderRegistry.BuildCliEnv` →
`DockerProcessRunner.BuildTurnEnv`, loopback переписывается только у MCP-серверов —
`ClaudeSession.RewriteLoopbackUrl`), и `127.0.0.1:3001` внутри контейнера — это сам контейнер.
Шлюз `/gw/t/{turnId}/llm`, через который бэкенд на хосте сходил бы в loopback сам, включается
только флагами провайдера (`NormalizeToolInputArrays`, `Scrub*`/`RestoreHistoryThinking`, локальная
модель со статистикой), не по признаку песочницы. Пользователи по умолчанию —
`ExecutionEnvironment=local` (CLI на хосте), у них чат через `freellmapi` работает.
Container-пользователей на `freellmapi` не переводить, пока это не исправлено в продукте
(дефект в трекере). Публиковать порт `3001` на `docker0` вместо шлюза не стоит: единый ключ
FreeLLMAPI окажется в env хода внутри песочницы, а шлюз подменяет его заглушкой.

Учесть: loopback-порт достаётся любому процессу хоста, включая local-ходы агентов от
`ccs`. `/v1` закрыт единым ключом, дашборд — учёткой; первичная настройка закрыта сразу
после старта (см. «Установка»).

### Слоты моделей и фоновые действия (Р27)

> **С Р27б слоты — модели провайдера OpenCode Go**, а не `auto*` FreeLLMAPI
> («Переход на OpenCode Go» ниже). С Р31 слоты разведены по ролям: strong — `kimi-k3.1-pro`
> («Сильная (Kimi K3.1 Pro)»), medium — `deepseek-v4.1-flash` («Универсальная (DeepSeek Flash)»),
> weak — `minimax-m3.1-flash` («Лёгкая (MiniMax Flash)»); подписи — с Р34, до него в скобках
> стоял провайдер `opencode-go` и кнопка пикера показывала его вместо модели. Механика ниже та же: глобальные слоты
> плюс `tier:medium` у мест.

Сделано 2026-12-08 (Р27). **Без этого шага стенд ходит в Anthropic, а он здесь не залогинен**:
пустой глобальный слот = «дефолт CLI» (родной Claude) → «Not logged in · Please run /login».
Слоты `TierStrong/Medium/Weak` в `LlmProviders.freellmapi` шаблона — это слоты
*провайдера*, а не инстанса: продукт их сам в слоты инстанса не переносит.

Второй источник того же отказа — фоновые места с дефолтом «Локальная»: локали на ВМ нет
(`ollama.enabled=false`), и такое место падает не в слот, а в модель действия (`haiku`, то есть
в Claude). Поэтому каждому текстовому месту маршрут ставится явно.

| Что | Значение | Где хранится |
|---|---|---|
| Глобальные слоты strong / medium / weak | `auto:smart` / `auto` / `auto:fast` | `/srv/ccs/data/app-settings.json` |
| Личные слоты пользователей | пусто, наследуют глобальные (у новых пользователей тоже пусто) | `users.json` |
| Все текстовые фоновые места (64, включая «Состав команды персон» `persona-ai-team`) | `tier:medium` → `auto` | `/srv/ccs/data/local-actions.json` |
| Агентные места («Новый чат», «Чат с персоной», «Исполнитель задач», знакомство/онбординг) | не переопределены: идут на свой уровень по каталогу, то есть в глобальный слот | — |
| Места с картинками (`character-photo-angle`, `character-photo-emotion`) | не тронуты: у FreeLLMAPI `SupportsImages=false`, сервер маршрут без зрения отклоняет (400) | — |

Оба файла лежат в `data/`, поэтому переживают выкатку и попадают в бэкап. Нужно повторить
после чистой установки или потери `data/`.

**Через интерфейс** (админ): аватар → «Модели и расход» (диплинк `#/models`). Вкладка
«Модели» — три слота «Модели по умолчанию»: выбрать «FreeLLM Smart / Auto / Fast».
Вкладка «Применение» — места: исполнитель «Средняя» для каждого текстового места, а в строке
**«Сейчас пойдёт»** видно итоговую модель места.

**Через API** (под root на ВМ; пароль из `/root/rr-ccs-admin.txt` на экран не попадает):

```bash
B=http://127.0.0.1:5000
T=$(jq -n --arg p "$(tr -d '\n' < /root/rr-ccs-admin.txt)" '{username:"admin",password:$p}' \
  | curl -s -H 'Content-Type: application/json' -d @- $B/api/auth/login | jq -r .token)
H="Authorization: Bearer $T"
# 1. Глобальные слоты (патч: незаданные поля не трогаются)
curl -s -X PUT -H "$H" -H 'Content-Type: application/json' \
  -d '{"modelTierStrong":"auto:smart","modelTierMedium":"auto","modelTierWeak":"auto:fast"}' $B/api/settings
# 2. Все текстовые неагентные места -> tier:medium (ожидается 200 на каждое)
for k in $(curl -s -H "$H" $B/api/usage | jq -r '.ollama.actions[] | select(.agentic==false and .input=="text") | .key'); do
  curl -s -o /dev/null -w "$k %{http_code}\n" -X PUT -H "$H" -H 'Content-Type: application/json' \
    -d '{"route":"tier:medium"}' $B/api/admin/local-actions/$k
done
# 3. «Сейчас пойдёт» — серверный резолв места
for p in chat-new persona-ai-team chat-title; do curl -s -H "$H" "$B/api/models/preview?place=$p" | jq -c '{model,source}'; done
```

Откат: удалить строки из `local-actions.json` (или «Вернуть значение из конфигурации» у места) и
очистить слоты (`""` в `PUT /api/settings`). При неработающем Claude откат вернёт тот же отказ.

**Проверка 2026-12-08:**

| Критерий | Как | Факт |
|---|---|---|
| c1 слоты | `GET /api/settings`; `jq` по `users.json` | `auto:smart`/`auto`/`auto:fast`; у `admin`, `andrey`, `rr-qa-container` личные слоты `null` |
| «Сейчас пойдёт» | `GET /api/models/preview?place=…` | `chat-new` → `auto:smart` (`instance-slot`); `persona-ai-team`, `chat-title` → `auto` (`place-assignment`) |
| c2 чат | новый чат `admin` (`POST /api/chats`) + `POST /api/sessions/{id}/messages` | ответ «Париж» за 4 с; в журнале FreeLLMAPI (`GET /api/analytics/requests`, сессия дашборда) — запрос `claude-code` → `custom/glm-5.3-flash`, `success` |
| `X-Routed-Via` | `POST /v1/messages` единым ключом | `auto`, `auto:fast` → `200`, `custom/glm-5.3-flash`; `auto:smart` — см. ниже |
| c3 генератор состава | `POST /api/personas/ai/team` во временном проекте | `200`, 4 черновика (аналитик, дизайнер, фронтендер, ревьюер); вызовы — `custom/glm-5.3-flash`, все `success`. Первый вызов вернул пустой `members` при успешном ответе модели: бесплатная модель не всегда даёт разбираемый JSON, повтор кнопкой помогает |
| «Not logged in» | `journalctl --since <старт проверки> \| grep -ci 'not logged in'` | `0` |

**Грабля `auto:smart`:** в FreeLLMAPI добавлен ключ `nvidia` (id 7), маршрутизатор через раз
выбирает «GLM 5.3 Flash (NV)», NVIDIA отвечает `451`, и клиент получает `502` без перехода к
живому провайдеру. Ход чата выживает за счёт повтора CLI, но с лишним кругом. Дефект `58f8320b`.
Лечится в FreeLLMAPI (выключить модель nvidia или ключ), слоты продукта не трогать.

### Переход на OpenCode Go (Р27б)

Сделано 2026-12-08 по решению владельца: FreeLLMAPI снят с продукта, провайдер площадки —
**OpenCode Go** (подписка владельца на `opencode.ai`). ВМ ходит в `opencode.ai` напрямую, без
egress. Блок провайдера — в шаблоне ([`appsettings.Local.rr.example.json`](appsettings.Local.rr.example.json),
`LlmProviders.opencode`), сторож — `SelectelLocalTemplateTests.OpenCode_GoШлюзИПлейсхолдерКлюча`.

| Что | Значение |
|---|---|
| Шлюз | `https://opencode.ai/inference/go`: Anthropic — `/anthropic` (CLI добавляет `/v1/messages`), OpenAI — `/openai/v1`. Старый адрес `/zen/go/v1` требует `x-opencode-session` и для CLI не годится |
| Ключ | персональный ключ Console, **Restricted → Models: Request** (или All). Ключ **Read only** видит каталог и `/v1/usage`, но на вызов отвечает `403 «This API key can't call models»` |
| Сессия | `x-opencode-session` не нужен: Go распознаёт родной заголовок сессии Claude Code |
| Модели | `deepseek-v4.1-flash` (по умолчанию: все три слота, `MediumModel`, `SmallModel`), `kimi-k3.1-pro`, `qwen4-max`, `glm-5.4`, `minimax-m4`, `minimax-m3.1-flash`, `gemini-4-argon`; окно ~1 млн, картинки на входе у всех |
| Пересечения | id начинаются с ключей базовых провайдеров (`kimi`, `deepseek`, `minimax`, `glm`), но точного совпадения с их `Models` нет — ход ведёт точное совпадение в `opencode`, сторож это держит |
| DeepSeek | работает **только при регионе Global** в Console → Settings → Privacy → Regions. Без него — `400 «hosted outside Europe and the United States»`, и падает всё, что стоит на слоте по умолчанию, включая фоновые места |
| Хранение запросов | у Gemini 4 Argon — до 55 дней (условия Google), у остальных шести — 0 |
| Лимиты | общая квота подписки: 5 часов — 20 % месяца, неделя — 50 %; остаток — `GET https://opencode.ai/inference/go/v1/usage` с тем же ключом |

**Шаги на ВМ** (под root; ключ — из файла, на экран не выводится):

```bash
umask 077; C=/opt/ccs/app/appsettings.Local.json
cp -p $C /root/appsettings.Local.pre-opencode.json           # откат — вернуть этот файл и рестарт
# ключ: printf '%s' "<ключ>" | ssh root@87.228.24.16 'umask 077; cat > /root/rr-opencode-key.txt'
jq --rawfile k /root/rr-opencode-key.txt --slurpfile t /root/appsettings.Local.rr.example.json '
  del(.LlmProviders.freellmapi)
  | .LlmProviders.opencode = ($t[0].LlmProviders.opencode | .ApiKey = ($k|rtrimstr("\n")))' \
  /root/appsettings.Local.pre-opencode.json > /root/new.json
install -o ccs -g ccs -m 600 /root/new.json $C && rm /root/new.json
systemctl --user -M ccs@ restart ccs                          # дождаться /api/health = 204
```

Затем глобальные слоты — тем же `PUT /api/settings`, что в «Слоты моделей и фоновые действия»,
со значениями `deepseek-v4.1-flash`. Фоновые места трогать не нужно: они на `tier:medium` и
идут за слотом. **Слоты меняются после рестарта**: пока `freellmapi` снят, а слоты ещё `auto*`,
ход уходит в родной Claude («Not logged in»).

Проверка ключа и моделей до переключения (ожидается `200 "OK"` у каждой). Прямой вызов без
`x-opencode-session` с 2026-12-08 получает `400 MissingSessionID`; CLI шлёт родной заголовок
сессии и этого не касается (ход продукта проверен в Р31):

```bash
K=$(cat /root/rr-opencode-key.txt)
for m in deepseek-v4.1-flash kimi-k3.1-pro qwen4-max glm-5.4 minimax-m4 minimax-m3.1-flash gemini-4-argon; do
  printf '%s' "{\"model\":\"$m\",\"max_tokens\":300,\"messages\":[{\"role\":\"user\",\"content\":\"Reply with: OK\"}]}" \
  | curl -s -o /tmp/o -w "$m %{http_code} " -H "Authorization: Bearer $K" -H 'anthropic-version: 2023-06-01' \
      -H 'x-opencode-session: rr-check' \
      -H 'Content-Type: application/json' --data-binary @- https://opencode.ai/inference/go/anthropic/v1/messages
  jq -c '[.content[]?|select(.type=="text")|.text][0] // .error' /tmp/o
done; rm -f /tmp/o
```

**Проверка 2026-12-08:**

| Что | Факт |
|---|---|
| Модели напрямую | `kimi-k3.1-pro`, `qwen4-max`, `glm-5.4`, `minimax-m4`, `minimax-m3.1-flash`, `gemini-4-argon` — `200 "OK"` за 1–5 с; `deepseek-v4.1-flash` — `400`, регион Global не включён |
| Каталог продукта | `GET /api/models` — 7 моделей провайдера `opencode`, `freellmapi` нет |
| «Сейчас пойдёт» | `chat-new` → `deepseek-v4.1-flash` (`instance-slot`); `persona-ai-team`, `chat-title` → `deepseek-v4.1-flash` (`place-assignment`) |
| Чат на `glm-5.4` | «Париж» за 5 с |
| Чат по умолчанию | `API Error: 400 … Select Global …` — ждёт региона Global |

**Старые чаты** заморожены на `auto`/`auto:smart` и без `freellmapi` уходят в родной Claude:
продолжать в новом чате или «Продолжить на …» (`POST /api/chats/{id}/migrate-provider`,
только владелец чата).

### Доступ к дашборду FreeLLMAPI

Сделано 2026-12-08 (Р24). Веб-морда открыта владельцу снаружи через Caddy; сам сервис
по-прежнему слушает только `127.0.0.1:3001`.

| Что | Значение |
|---|---|
| URL | `https://freellm.87.228.24.16.sslip.io` |
| Первый замок — `basic_auth` Caddy | логин `andrey`, пароль — `/root/rr-freellm-web.txt` на ВМ (root 600) |
| Второй замок — вход в дашборд | учётка из `/root/rr-freellmapi-admin.json` |
| TLS | Let's Encrypt (HTTP-01), выпущен 2026-12-08, издатель `YE1`, продление — Caddy сам |
| Сайт | [`freellm-web.caddy`](freellm-web.caddy) → `/etc/caddy/sites.d/freellm-web.caddy` (root:caddy 640) |

**Почему часть `/api/*` с Bearer идёт мимо `basic_auth`.** После входа дашборд шлёт на
`/api/*` свой `Authorization: Bearer <сессия>`, и он вытесняет Basic, который браузер
подставил бы сам. Без исключения `basic_auth` отбил бы каждый такой запрос, и дашборд не
работал бы. Исключение — **allow-list**, а не «весь `/api` кроме…»: мимо `basic_auth` с
Bearer идут только префиксы, которые FreeLLMAPI v0.16.27 монтирует за `requireAuth`
(`server/src/app.ts`: `keys`, `client-profiles`, `conversations`, `logs`, `models`,
`profiles`, `fallback`, `embeddings`, `media`, `search`, `decisions`, `analytics`, `health`,
`free-tier`, `settings`, `premium`, `backups`, `cache`, `compression`, `update`), и
сессионные `/api/auth/status`, `me`, `logout`, `change-email`, `change-password`. Без живой
сессии они отвечают `401` самого FreeLLMAPI. Единственный из них, что отвечает и без сессии, —
`/api/auth/status` (`needsSetup`, `authenticated`, `email` только своей сессии): его зовёт
дашборд с Bearer, содержимое безобидно.

Всё остальное — за `basic_auth`, в том числе любой новый `/api`-путь будущих версий:
точки без сессии (`/api/auth/login`, `setup`, `desktop-session`, `forgot-password`,
`reset-password`), `/api/ping`, Ollama-совместимый прокси (`/api/tags`, `version`, `show`,
`chat`, `generate`, `embed` и `POST /api/embeddings` ровно — легаси-эмбеддинги единым ключом)
и весь `/v1`. Значит, перебирать пароль дашборда снаружи без пароля Caddy нельзя, а единым
ключом наружу не сходить. `/api/auth/desktop-session` с Bearer получит `401` Caddy — это не
поломка: в Docker-установке (`FREEAPI_DESKTOP` не задан, `Host` не loopback) дашборд его не
зовёт, а сервер ответил бы `403`. Плейграунд дашборда, который ходит в `/v1` с единым
ключом, через поддомен не работает — для него есть туннель.

**Обновил FreeLLMAPI — сверь allow-list** в `freellm-web.caddy` с `app.use('/api/…',
requireAuth, …)` нового `server/src/app.ts`: новый раздел дашборда без строки в списке
получит `401` Caddy (отказ в закрытую сторону), а путь, переставший требовать сессию, из
списка надо убрать. Регистр путей в правиле строгий: `/API/KEYS` уходит в `basic_auth`.
Сторож шаблона — `SelectelLocalTemplateTests.FreeLlmWeb_*`.

Установка (под root, `freellm-web.caddy` — `scp` в `/root`). Пароль передаётся
`caddy hash-password` через stdin, а не аргументом — иначе он виден в `ps`:

```bash
P=/root/rr-freellm-web.txt
[ -f $P ] || (umask 077; openssl rand -base64 24 > $P)
H=$(tr -d '\n' < $P | caddy hash-password)
install -d -o root -g caddy -m 750 /etc/caddy/sites.d
(umask 027; sed "s|{FREELLM_WEB_HASH}|$H|" /root/freellm-web.caddy > /etc/caddy/sites.d/freellm-web.caddy)
chown root:caddy /etc/caddy/sites.d/freellm-web.caddy
CCS_DOMAIN=87.228.24.16.sslip.io caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy
```

Поддомен обязан стоять в `ALLOWED_HOSTS` в [`freellmapi-compose.yml`](freellmapi-compose.yml).
Без него FreeLLMAPI ответит `403` на любой запрос с этим `Host`. После правки списка —
`docker compose -f freellmapi-compose.yml up -d` (контейнер пересоздаётся, том остаётся).
Смена домена — поменять имя в обоих файлах, сертификат Caddy выпустит сам.

**Сменить пароль:** перегенерировать файл и пересобрать сайт той же командой:
`rm /root/rr-freellm-web.txt`, затем установка целиком (новый `openssl rand`, новый хеш,
`reload`). Браузер переспросит пароль при следующем запросе.

**Закрыть доступ:** удалить сайт и перезагрузить Caddy. Основной сайт `{$CCS_DOMAIN}` это не
задевает, пустой `sites.d` допустим.

```bash
rm /etc/caddy/sites.d/freellm-web.caddy && systemctl reload caddy
```

Для полной уборки ещё вернуть `ALLOWED_HOSTS: localhost` в compose (`up -d`) и удалить
`/root/rr-freellm-web.txt`. Сертификат Caddy догниёт в своём хранилище сам.

Проверка 2026-12-08 с внешней точки (`worker`, не с ВМ):

| Критерий | Команда | Факт |
|---|---|---|
| c1 TLS | `openssl s_client -connect freellm.87.228.24.16.sslip.io:443 …` \| `openssl x509 -noout -issuer -subject -enddate`; `curl` без `-k` | `CN = freellm.87.228.24.16.sslip.io`, `Let's Encrypt YE1`, до 2027-03-08; `ssl_verify_result=0` |
| c2 без пароля | `curl -o /dev/null -w '%{http_code}' https://freellm.87.228.24.16.sslip.io/` | `401`; неверный пароль — `401`; `/api/ping` без пароля — `401` |
| c2 с паролем | `curl -K <файл с user = "andrey:…">` (не `-u`, чтобы пароль не попал в `ps`) | `200 text/html`, `<title>FreeLLMAPI · Unified LLM Router</title>`; `/api/ping` — `200` |
| Дашборд целиком | вход `POST /api/auth/login` с Basic → `GET /api/keys` с Bearer-сессией без Basic | токен сессии получен, `/api/keys` — `200`; мусорный Bearer — `401`; `/api/auth/login` и `/v1/models` с Bearer без Basic — `401` |
| c3 порт 3001 | на ВМ `ss -lntp \| grep 3001` и `tcpdump -ni eth0 'tcp port 3001'` во время `nc -vz 87.228.24.16 3001` с `worker` | слушает только `127.0.0.1:3001`; на `eth0` — только повторы SYN с `185.10.130.23`, ответа нет (timeout). «succeeded» у `nc` на `worker` — его локальный TUN, не ВМ |
| ALLOWED_HOSTS | `docker inspect freellmapi` → `Config.Env`; `curl http://127.0.0.1:3001/api/ping` | `localhost,freellm.87.228.24.16.sslip.io`, `healthy`, `200` |

### Обновление и бэкап

1. Новый тег — релиз `vX.Y.Z` с digest'ом (`GET https://ghcr.io/v2/tashfeenahmed/freellmapi/manifests/vX.Y.Z`,
   заголовок `docker-content-digest`), не `latest`. Сверить в `CHANGELOG` релиза
   переменные окружения (`ENCRYPTION_KEY`, `ALLOWED_HOSTS`, `FREEAPI_DB_PATH`).
2. Бэкап тома (SQLite с WAL — только при остановленном контейнере):
   ```bash
   cd /opt/ccs-freellmapi && docker compose -f freellmapi-compose.yml stop
   tar -C /var/lib/docker/volumes/freellmapi-data/_data -czf /srv/ccs-backup/freellmapi-$(date +%F).tar.gz .
   docker compose -f freellmapi-compose.yml start
   ```
   плюс копия `/opt/ccs-freellmapi/.env` в архив секретов — **вместе**: архив тома без
   `ENCRYPTION_KEY` бесполезен.
3. Правка тега в репозитории, выкладка `freellmapi-compose.yml` в `/opt/ccs-freellmapi/`,
   `pull` и `up -d`; миграции БД сервис гонит сам при старте. Проверка — таблица выше.
   Откат — старый тег и восстановление тома из архива (миграции вниз не откатываются).

`ENCRYPTION_KEY` при обновлении не менять.

### Замена на другой провайдер

FreeLLMAPI — провайдер для тестов, не единственный путь. Переход на другой (например,
`glm` или ключ заказчика):

1. В `/opt/ccs/app/appsettings.Local.json` вписать ключ в `LlmProviders.<другой>.ApiKey`
   (`glm` уже есть в шаблоне; у провайдеров из `appsettings.json` адреса берутся оттуда).
2. `LlmProviders.freellmapi.ApiKey` — пустая строка: пустой ключ = провайдер выключен.
3. Перезапуск `ccs.service`; назначения слотов и мест — в диалоге «Поставщики моделей».
4. Контейнер можно оставить (не мешает) или погасить — «Откат» ниже.

### Откат

```bash
cd /opt/ccs-freellmapi && docker compose -f freellmapi-compose.yml down   # том freellmapi-data остаётся
```

Плюс `LlmProviders.freellmapi.ApiKey` в продукте — пустая строка (иначе ходы на этот
провайдер упадут отказом соединения). Полное удаление с данными — `down -v`, затем
`rm -rf /opt/ccs-freellmapi /root/rr-freellmapi-admin.json`; ключи провайдеров при этом
теряются безвозвратно, если нет бэкапа тома с его `ENCRYPTION_KEY`. Правил ufw FreeLLMAPI
не заводит — снимать нечего; веб-морду закрыть отдельно (`rm /etc/caddy/sites.d/freellm-web.caddy`,
`systemctl reload caddy`) — иначе поддомен будет отвечать `502`.

### Открытые пункты FreeLLMAPI

| # | Пункт | Состояние |
|---|---|---|
| 1 | Дамп `freellmapi-data.tar.gz` и `.env` с Host A `192.168.7.65` | ждём от владельца. С Р23 есть живые провайдеры (OVH и AI Horde без ключа, GLM по временному ключу). Перенос дампа **заменит** том целиком: ключи Р23 пропадут, временный GLM — тоже |
| 5 | Временный ключ GLM владельца (`custom`, id 5) | убрать, когда появятся постоянные ключи (дамп Host A, ключи заказчика или egress Р20) — «Провайдеры и ключи» |
| 6 | Container-пользователи не доходят до `127.0.0.1:3001` | дефект продукта: ход песочницы с loopback-провайдером должен идти через шлюз `/gw`; до исправления — только `local`-пользователи |
| 2 | Groq / Gemini / OpenRouter / Cerebras / Cohere / NVIDIA закрыты по региону | после включения egress Р20 — повторить таблицу «Провайдеры и egress» |
| 3 | `MemoryMax` `ccs-agents.slice` с учётом FreeLLMAPI | учтён по факту (0,5 ГиБ на 0,15 ГиБ замера), «Расчёт `MemoryMax`»; на ВМ применено 11G (Р33) |
| 4 | Бэкап тома `freellmapi-data` вместе с `.env` в offsite | Р13 |
| 7 | `auto:smart` через раз уходит в `nvidia` → `451` → `502` | дефект `58f8320b`; с Р27б FreeLLMAPI продуктом не используется |
| 8 | DeepSeek на OpenCode Go | включить регион Global в Console → Settings → Privacy, затем повторить проверку «Чат по умолчанию» |

## Медиа: подключение к шлюзу

Картинки на наших локальных моделях (аватары персон, редактор картинок) площадка получает
**не от своего ComfyUI, а через медиа-шлюз нашего боевого инстанса** —
[ADR-044](../../docs/adr/ADR-044-media-gateway.md), устройство —
[local-media.md](../../docs/features/local-media.md), раздел «Удалённый шлюз». Наш инстанс —
шлюз (ручки `api/media-gw/v1/*`, ключи инсталляций), площадка — клиент (режим поставщика
`gateway`). Звук, видео, LoRA и детектор лиц через шлюз не ходят (v1).

**ComfyUI `:8188` наружу не открывать — нигде.** Ни на нашей машине (доступ к нему только
с хоста бэкенда: ufw и Caddy не трогаются), ни на ВМ площадки (ComfyUI там не ставится,
`LocalMedia:Enabled` в шаблоне — `false`). Наружу смотрит только `https`-адрес нашего боевого
инстанса и только по ключу инсталляции.

| Что | Где | Секрет |
|---|---|---|
| Рубильник шлюза `MediaGateway:Enabled` | `appsettings.Local.json` **нашего боя** | нет |
| Ключи инсталляций (на диске — только SHA-256) | наш бой, `data/media-gateway.json` | нет (хеш) |
| Режим `off`/`comfy`/`gateway` и адрес шлюза | ВМ площадки, `/srv/ccs/data/local-media-provider.json` | нет |
| Ключ инсталляции | ВМ площадки, `/srv/ccs/data/local-media-provider-secret.json` (`ccs:ccs 600`) | **да** |

Ключ **не едет** в репозиторий, `appsettings*.json`, шаблон и основной бэкап `data/`
(имя файла — в `InstanceSecretFiles`). Сторож `SelectelLocalTemplateTests` краснеет, если в
`deploy/selectel/` встретится заголовок вида `MediaKey <секрет>`.

### Модели и лицензии

Белый список моделей шлюза — `MediaGatewayController.ModelIds`: он единственный источник для
`GET /api/media-gw/v1/capabilities`, таблицы ETA и валидации `POST /v1/jobs` (`null` — Qwen
«качественно» по умолчанию). **Решение Андрея от 11.12.2026: модели с лицензионными
ограничениями из шлюза не убираем — риск коммерческого использования площадкой принят
осознанно** ([ADR-044](../../docs/adr/ADR-044-media-gateway.md), §8).

| Модель | Лицензия | Условия | Статус |
|---|---|---|---|
| `qwen-image-2.1`, `qwen-image-2.1-turbo` | Qwen Research License | research/evaluation; коммерция — отдельная лицензия | риск принят |
| `fibo2`, `fibo2-turbo` | CC BY-NC 4.0 | только некоммерческое использование | риск принят |
| `flux3-klein` | FLUX Kommunity License (BFL) | выручка до $5 млн; хостинг at scale — лицензия BFL | риск принят |
| `minimax-h3-image` | кастомная лицензия MiniMax | hosted service третьим лицам — письменное разрешение | риск принят |
| `krea2-turbo` | Krea Community License | коммерция до $1 млн выручки | риск принят |
| `moss-image` | Apache 2.0 | без ограничений | чистая |

Пересмотреть список, если выручка перейдёт пороги лицензий или правообладатели дадут
письменные разрешения.

### На нашей стороне (шлюз)

1. Включить рубильник: в `appsettings.Local.json` боевого инстанса
   `"MediaGateway": { "Enabled": true }` (по умолчанию выключен; при выключенном ручки
   отвечают `404`, как будто их нет) и перезапустить. Потолок активных задач инсталляции —
   per-key `MaxConcurrentRequests` (по умолчанию `4`, меняется через `PUT …/limits` без
   рестарта); общий потолок очереди ComfyUI и лимиты запросов в минуту — на стороне шлюза
   (ADR-044 §6).
2. Выпустить ключ — админом нашего инстанса: диалог «Модели и расход» → раздел «Шлюз медиа»
   (имя инсталляции `rr-selectel`) либо REST:

   ```bash
   curl -sS -X POST https://<наш-бой>/api/admin/media-gateway/installations \
     -H "Authorization: Bearer $JWT" -H 'Content-Type: application/json' \
     -d '{"name":"rr-selectel"}'
   # → {"installation":{"id":"…","name":"rr-selectel",…},"key":"<ключ>"}
   ```

   Ключ показывается **один раз** — повторить его нечем, у нас лежит только хеш. Потерян —
   выпускается новый, старый отзывается. Не вставлять ключ в чат, задачу и историю команд.
3. При необходимости поднять или опустить лимиты инсталляции:
   `PUT /api/admin/media-gateway/installations/{id}/limits` с телом
   `{"maxRequestsPerMinute":300,"maxConcurrentRequests":4}` (значения по умолчанию из `InstallationLimits`).

   **У ключа rr-selectel прежний потолок `2` больше не действует.** Ключ выдан до §Д2,
   вместе с которым глобальная настройка `MediaGateway:MaxQueuedPerInstall` удалена: в живом
   `appsettings.Local.json` у неё осталось `2`, но биндер его игнорирует и молча работает
   per-key дефолт `4` — ровно общий `LocalMedia:MaxComfyQueue`, то есть один арендатор сможет
   занять всю очередь ComfyUI (вытеснение, от которого защищает ADR-044 §6). Вернуть прежний
   потолок (остальные поля не меняются):

   ```bash
   curl -sS -X PUT https://<наш-бой>/api/admin/media-gateway/installations/<id>/limits \
     -H "Authorization: Bearer $JWT" -H 'Content-Type: application/json' \
     -d '{"maxConcurrentRequests":2}'
   ```

### На площадке (клиент)

Под `ccs` на ВМ (SSH по разделу «Доступы»), каталог данных — `/srv/ccs/data`:

4. Положить ключ без следа в истории оболочки и с правами 600:

   ```bash
   umask 077
   read -rs MEDIA_KEY && printf '{"key":"%s"}\n' "$MEDIA_KEY" \
     > /srv/ccs/data/local-media-provider-secret.json; unset MEDIA_KEY
   ls -l /srv/ccs/data/local-media-provider-secret.json    # -rw------- ccs ccs
   ```

5. Включить режим `gateway` (адрес — только `https`; `http` допустим лишь для loopback, он же
   в тестах):

   ```bash
   printf '{"mode":"gateway","gatewayUrl":"https://<наш-бой>/api/media-gw"}\n' \
     > /srv/ccs/data/local-media-provider.json
   ```

   **`gatewayUrl` — база ручек шлюза (закрыты ключом инсталляции), а не адрес хоста:** клиент сам дописывает к
   ней `/v1/health`, `/v1/jobs` и т. д., ручки шлюза живут под `api/media-gw/v1`. Голый
   `https://<наш-бой>` даёт `404` на каждом вызове. Хвостовой `/` допустим — клиент его
   нормализует.

   Файл читается **живьём на каждый вызов**, рестарт не нужен. Нет файла, мусор в нём или
   незнакомый режим — площадка остаётся в `comfy` (безопасное значение), а не падает.
   Режим — состояние инсталляции в `data/`, а не конфиг: в `appsettings.Local.json` его нет и
   в шаблоне нет.

   **Основной путь — админка площадки**, шаги 4–5 по SSH выше — запасной (админка недоступна,
   нет админской учётки). Аватар → «Модели и расход» → вкладка «Применение» → секция «Поставщик
   картинок»: режим, адрес шлюза и ключ инсталляции; сохранение идёт через
   `PUT /api/admin/local-media/settings` (`{"mode":"gateway","gatewayUrl":"https://<наш-бой>/api/media-gw","key":"<ключ>"}`;
   пустой `key` — ключ не менять, `"clearKey":true` — сбросить). Сервер проверяет всё ДО
   записи: незнакомый режим, `http` вне loopback, `gateway` без адреса или без ключа — `400` с
   текстом по-русски, на диск ничего не ложится. Ключ пишется в тот же секретный файл
   `local-media-provider-secret.json` с правами 600, в `local-media-provider.json` его нет.
   Что видно в UI: режим, адрес и **маска** ключа (только хвост) — это же отдают
   `GET /api/admin/local-media/settings` и ответ `PUT`; сам ключ наружу не выезжает никогда.
   Рядом — кнопка «Проверить связь» (`POST /api/admin/local-media/check`). Поля формы для
   правки приезжают с К12; до неё секция только показывает настройки, а запись — тем же
   `PUT` админским токеном или файлами по SSH.
6. Для картинок на площадке должны работать подсистема `images` (аватары персон) и модуль
   `imageeditor` (редактор): в шаблоне они выключены. В `/opt/ccs/app/appsettings.Local.json`
   поставить `Subsystems:images:Enabled=true` и `DynamicModules:3:Enabled=true`, перезапустить
   `ccs`. В выборе поставщика картинок админ назначает «Локальные модели» — они пойдут через
   шлюз.

### Проверка

Все три вызова — с ВМ площадки, ожидаемый результат — в правом столбце. Адрес в `curl` —
ровно `gatewayUrl` из шага 5 плюс `/v1/health`, то есть тот же путь, что строит клиент.

| Команда | Ожидаем |
|---|---|
| `curl -sS -H "Authorization: MediaKey $(jq -r .key /srv/ccs/data/local-media-provider-secret.json)" https://<наш-бой>/api/media-gw/v1/health` | `200`, `{"status":…,"version":"2"}` |
| то же без заголовка | `401` |
| `POST /api/admin/local-media/check` (админом площадки) | `ok:true` и список моделей и операций; иначе `ok:false` с причиной по-русски |

В окне перехода v1→v2 клиент принимает обе версии — «1» и «2» (ADR-044 §9), поэтому ответ
`"version":"1"` в переходе тоже рабочий. Рунбук ждёт «2»: он описывает состояние после
выкатки шлюза v2, а порядок раскатки — клиент → шлюз v2 → сужение проверки.

Тексты отказов в интерфейсе: `401`/`403` — «ключ отозван или неверен»; сеть, таймаут, `5xx` —
«медиа-сервер недоступен»; `429` — «очередь шлюза занята». Лежит наш стенд — у площадки нет
локальных картинок, облачный поставщик (если настроен) работает.

### Отзыв, замена ключа и откат

- **Отзыв** — `POST /api/admin/media-gateway/installations/{id}/revoke` на нашей стороне:
  действует сразу (хеш проверяется на каждом запросе, кеш — не дольше 30 с), дальше `401`.
- **Чистка заглушек** — удалять отозванные инсталляции ручкой
  `DELETE /api/admin/media-gateway/installations/{id}` (`204`; живую не тронет — `400`,
  сначала отзыв), а не правкой файла: правка `data/media-gateway.json` на бою требует
  рестарта `ccs.service`.
- **Замена ключа**: выпустить новый → записать в секретный файл на площадке (шаг 4) → проверить
  → отозвать старый.
- **Откат на площадке**: `{"mode":"off"}` или `{"mode":"comfy"}` в `local-media-provider.json` —
  без рестарта; `off` — картинки на локальных моделях недоступны, `comfy` без ComfyUI на ВМ
  то же самое («не настроено»).

### Приватность

На площадке админ не видит промпты, превью и файлы чужих генераций — `LocalModelStats:
AdminForeignContent=false` уже в шаблоне, возвращать в `true` нельзя (ADR-044 §7). Наша
сторона контента площадки не хранит: журнал шлюза пишет инсталляцию, операцию, модель, время
и исход — без промпта и результата.

### Сверх шаблона на стенде

Решение 2026-12-10 (Р58): в живом `appsettings.Local.json` стенда есть пути, которых нет в
шаблоне master. Это **машинные настройки инсталляции**, в шаблон их не вносим, и при сверке
конфига («Обновление стенда: только master (Р31)») они не повод останавливаться:

- `LlmProviders.aihome-local` (весь блок) — доступ площадки к нашей локальной Qwen через
  `/ext/llm` (Р49, Р54). В блоке лежит ключ площадки `ccsk_…`, поэтому в шаблон блок не попадёт
  ни при каких условиях, а ключ не печатается и в задачи не копируется.
- `Subsystems.images.Enabled=true` и `DynamicModules.3.Enabled=true` — картинки через шлюз,
  шаг 6 раздела «На площадке (клиент)»: в шаблоне оба выключены намеренно, на стенде включены
  решением шага.

Остальные расхождения при сверке — по-прежнему стоп и доклад. Пересборка конфига из шаблона
(`install` в сверке) эти пути **потеряла бы**, поэтому при таком отчёте `install` не делаем, а
живой файл оставляем как есть.

## Редакторы звука и видео

Первый шаг фичи «Полный объём медиа» (МП, разрез `3cef9ab8`, строка «П»): на площадке
работают редакторы звука и видео на **облачных поставщиках**, без нашего боя и без шлюза.

| Что | Где | Значение |
|---|---|---|
| Модуль «Звук» | `DynamicModules:5` (`audioeditor`) | `Enabled=true` в шаблоне и на стенде |
| Модуль «Видео» | `DynamicModules:6` (`videoeditor`) | `Enabled=true` в шаблоне и на стенде |
| Поставщик fal | `Fal:ApiKey` в `/opt/ccs/app/appsettings.Local.json` (600) | плейсхолдер `{FAL_API_KEY}` в шаблоне; ключ общий у звука, видео и редактора картинок |
| Поставщик Higgsfield | состояние — `/srv/ccs/data/higgsfield.json` (без секретов); токен OAuth — `/srv/ccs/data/mcp-secrets.json` (локальный архив секретов, в облачный бэкап не едет) | ключа в конфиге нет: админ подключает аккаунт в интерфейсе (встроенная интеграция Higgsfield) |
| Монтаж без ИИ | ffmpeg и ffprobe на ВМ, швы `IAudioDsp`/`IVideoDsp` подсистемы `images` | обрезка, фейды, громкость, склейка звука, сборка фильма |
| Режим «Локальные модели» | — | у звука и видео `Available=false` до шагов М4/М6 (шлюз v1 возит только картинки) |

`Subsystems:tts` и `Subsystems:yandex` остаются выключенными: озвучка Яндексом на площадке не
работает, это не дефект. Ключ fal не печатать и не копировать в задачи; пока ключа нет — в
`Fal:ApiKey` пустая строка (незаменённый плейсхолдер fal считает включённым, и каждый запуск
падает `401`). Без ключа fal и без подключённого Higgsfield облачная генерация недоступна, а
монтаж без ИИ работает.

**Монтаж требует подсистемы `images`.** Швы ffmpeg регистрирует вертикаль `images`
(`LocalMediaRegistration`): она выключена — склейка и правки звука отвечают `dsp_unavailable`,
сборка фильма тоже. На стенде `images` включена шагом 6 раздела «Медиа: подключение к шлюзу»;
на чистой установке из шаблона её нужно включить так же.

### ffmpeg

Ставится пакетом ОС под root (на стенде — 2026-12-11, ffmpeg 8.0.1, Ubuntu 26.04):

```bash
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ffmpeg
ffmpeg -version | head -1; ffprobe -version | head -1    # оба из /usr/bin
```

Сервис ищет `ffmpeg`/`ffprobe` по `PATH`; другой путь — `AudioDsp:FfmpegPath` и
`AudioDsp:FfprobePath` в `appsettings.Local.json` (на площадке не нужны).

### Включение на стенде

```bash
f=/opt/ccs/app/appsettings.Local.json
cp -p $f $f.bak-mp-$(date +%Y%m%d-%H%M%S)
tmp=$(mktemp /opt/ccs/app/.local.XXXX)
jq '.DynamicModules["5"].Enabled=true | .DynamicModules["6"].Enabled=true' $f > $tmp
chown ccs:ccs $tmp; chmod 600 $tmp; mv $tmp $f
# идущих ходов 0 — иначе рестарт их оборвёт (тот же подсчёт, что в update.sh)
ps -eo comm=,args= | awk '$1 != "docker" && /--output-format[ ]stream-json/ { n++ } END { print n + 0 }'
systemctl --user -M ccs@ restart ccs                      # дождаться /api/health = 204
journalctl _UID=$(id -u ccs) --since -3min | grep -E 'audioeditor|videoeditor'   # «Модуль … загружен»
```

Откат — вернуть бэкап файла и перезапустить `ccs`.

### Проверка

| Что | Ожидаем |
|---|---|
| журнал старта | `Модуль «audioeditor» «Звук» v1.0.0 загружен`, то же для `videoeditor` |
| ffmpeg под `ccs`: обрезка, склейка с переходом, сборка двух клипов в один (`concat`) | файлы собраны, длительности по `ffprobe` сходятся |
| редактор звука в чате: правка «Обрезать» или склейка двух звуков | новая версия без трат |
| облачная генерация fal / Higgsfield | **ждёт ключей** площадки (кто платит за облако — открытый вопрос №4 разреза) |

## Первый старт

Сделано 2026-12-08 (Р6) по SSH `root@` / `ccs@87.228.24.16`.

### Ревизия и доставка

| Что | Значение |
|---|---|
| Ревизия | первый старт — `feat/rr-selectel` `4dfd4b17f` (фиксов площадки тогда в `master` не было). **С Р31 стенд собирается только из `master`** — «Обновление стенда: только master» ниже |
| Доставка | приватный репозиторий на ВМ не клонируется — `git bundle create … feat/rr-selectel` на `worker` → `scp` → `git clone` в `/opt/ccs/staging/repo` (история нужна: версия агента — `rev-list --count`); следующая ревизия — инкрементальным bundle `<старый>..feat/rr-selectel` и `git pull --ff-only` |
| Пакеты сборки | `apt-get install zip libc6-dev`: без `zip` не пакуется агент win-x64, без `libc6-dev` не линкуется статический `pty-bridge` |
| Сборка | под `ccs`: `PUBLISH_DIR=/opt/ccs/app AGENT_RELEASES=/opt/ccs/agent-releases BUILD_FRONTEND=1 BUILD_DIFY=1 scripts/ops/publish-linux.sh` — ~10 мин с фронтом; `[ Module Federation DTS ] Error … #TYPE-001` в логе фронта не фатальны. Релиз агента `1.13064.0` |

> **Грабля для Р15:** `publish-linux.sh` переключает каталог `rsync --delete` и **возвращает
> `appsettings.Production.json`** на каждой выкатке. До старта после каждой сборки:
> `rm -f /opt/ccs/app/appsettings.Production.json` (иначе Kestrel уйдёт на 443 с
> Windows-сертификатами и старт упадёт).

### Конфиг

`appsettings.Local.json` собран из шаблона `jq`'ом прямо на ВМ — секреты читаются из файлов
и не печатаются: `{DIFY_API_KEY}` ← `/root/rr-dify-knowledge-key`, `{ONLYOFFICE_JWT_SECRET}` ←
`JWT_SECRET` из `/opt/ccs-onlyoffice/.env`, `{FREELLM_BEARER_KEY}` ← `/opt/ccs-freellmapi/.env`,
`{DOMAIN}` = `87.228.24.16.sslip.io`, `{DIFY_NAMESPACE}` = `rr`. Копия — `/root/appsettings.Local.p6.json`
(root 600). Заведены `/srv/ccs/sandbox-projects` (ccs 750) и `/srv/ccs-backup/{data,secrets}` (ccs 700).

**`DataPath` — путь к файлу `projects.json`**, каталог данных — его родитель. Шаблон Р5 задавал
каталог `/srv/ccs/data`, и первый старт положил `users.json`, `jwt-secret.txt` и прочее в
`/srv/ccs`. Исправлено (шаблон и сторож `SelectelLocalTemplateTests`), данные перенесены в
`/srv/ccs/data` при остановленном сервисе.

### Перехват пароля админа

1. `data/users.json` нет → `systemctl --user -M ccs@ start ccs`; дождаться `/api/health` = 204.
2. Пароль — из журнала (`journalctl _UID=1000 --since <старт> -o cat | grep -oP 'Пароль: \K[A-Za-z0-9]+'`)
   в переменную скрипта, на экран не выводится.
3. Вход старым паролем → `PUT /api/auth/password` с новым (`openssl rand`, 24 символа, JSON —
   через stdin, не аргументами `curl`).
4. Проверка: новый — `200`, старый — `401`.
5. Вычистка: `journalctl --rotate`, удалить архивы журнала, где встречается стартовый пароль
   (`grep -rlaF` по `/var/log/journal` — нашёлся только `user-1000@….journal`), затем
   `grep` по `/var/log/journal`, `/srv/ccs`, `/opt/ccs`, `/home/ccs` — 0 совпадений.

| Учётка | Среда | Где пароль |
|---|---|---|
| `admin` (admin) | `local` | `/root/rr-ccs-admin.txt` (root 600) — владелец забирает сам по SSH-ключу площадки; в чат и трекер не пишется |
| `rr-qa-container` (user) | `container` | `/root/rr-qa-container.txt` (root 600) |

**Смена пароля `admin`** (2026-12-08, Р43 — служебный JWT попал в вывод инструмента): под root
на ВМ новый пароль (`openssl rand`, 24 символа) пишется сначала в `/root/rr-ccs-admin.txt.new`
(umask 077), затем вход старым → `PUT /api/auth/password` (JSON через stdin), и только при `200`
файл встаёт на место `/root/rr-ccs-admin.txt` (root 600). Пароли и токены на экран не выводятся.
Смена отзывает все токены `admin` — открытые вкладки разлогинятся. Проверка: новый — `200`,
старый — `401`, старый токен — `401`, `GET /api/users` новым токеном — `200`.

Остальные пользователи — только `container` (у `local` Bash агента видит весь `data/`, включая
`jwt-secret.txt`). Среду задавать при создании: смена при существующих чатах запрещена.

### Найдено на первом старте

- **`/api/health` → 500** при `Subsystems:deploy:Enabled=false`: `HealthController` требовал
  `BuildIdProvider`, который регистрирует только подсистема `deploy`. Фикс в ядре — `4dfd4b17f`
  (`TryAddSingleton<BuildIdProvider>` после `AddSubsystems`), дефект есть и в `master`.
- **`DataPath`** — см. «Конфиг».

### Проверка

С ВМ — через Caddy (`curl --resolve 87.228.24.16.sslip.io:443:127.0.0.1`), c1 ещё и снаружи с `worker`.

| Критерий | Факт 2026-12-08 |
|---|---|
| c1 `/api/health` | `HTTP/2 204`, `x-build: 20261208-140717` (и снаружи с `worker`) |
| c2 вход `admin` | новый пароль — `200`, стартовый — `401` |
| c3 права | `600 ccs:ccs` — `appsettings.Local.json` и `/srv/ccs/data/jwt-secret.txt` |
| c4 10 минут | `journalctl --user -u ccs` (от `ccs`) с 14:10:31: 43 строки, `Unhandled exception`/`Application startup exception` — 0, `warn`/`fail`/`crit` — 0, `NRestarts=0` |
| c5 выключенные подсистемы | `/api/video` `404`, `/api/deploy` `404`, `/api/plugins` `503`, `/api/projects` `200` |
| c6 Dify / DS | `200` / `200`; DS → бэкенд `host.docker.internal:5000` — `204` |
| c7 конфиг | `jq -e …` — exit 0 |

### Открытые пункты первого старта

| # | Пункт | Состояние |
|---|---|---|
| 1 | Базы знаний: создание и смысловой поиск | после решения по эмбеддингам (D-Р17); базу в Р6 не создавали |
| 2 | Открытие документа OnlyOffice в браузере | после дефектов a7139ef7 / 8b424993 (Р19, адрес) |
| 3 | Порты песочницы снаружи (Р21) | контейнер `cc-sandbox` ещё не создан (ходов `rr-qa-container` не было); проверить снаружи после первого хода |
| 4 | Модель: egress (`sing-box`) выключен, подписок нет | ходы — только через `freellmapi` и только у `local` (см. «FreeLLMAPI» → «Подключение в продукт») |
| 5 | `appsettings.Production.json` возвращается каждой выкаткой | закрыт (Р15): `update.sh` удаляет его из сборки до переключения, смоук проверяет отсутствие в app |

### Обновление стенда: только master (Р31)

**Решение владельца 2026-12-08: стенд собирается ТОЛЬКО из `master`** (или из тега, отведённого
от `master`). Выкатка ветки фичи или произвольной ревизии запрещена: ветка живёт до мержа,
стенд получает `master`. С Р15 правило держит [`update.sh`](update.sh): ревизия, не входящая в
`master` доставленного bundle, отклоняется до сборки; штатный путь обновления — «Обновления и
обслуживание», ручные шаги ниже — запасной. Проверка после сборки: в `/opt/ccs/app/build-id.txt`
`ref=master` и `dirty=False`.

**Основной провайдер стенда — OpenCode Go** (`LlmProviders.opencode`, в пикере подписан
`opencode-go`). FreeLLMAPI с продукта снят (Р27б): в `appsettings.Local.json` его блока нет,
контейнер `freellmapi` на ВМ ещё работает, но продукт в него не ходит. Подписки Claude на стенде
нет: строка журнала «В окружении бэкенда нет CLAUDE_CODE_OAUTH_TOKEN» на старте ожидаема.

Шаги (worker → ВМ, `<старый>` — `sha` из `build-id.txt` стенда):

```bash
# 1. worker: инкрементальный bundle master и снимок отката на ВМ.
#    <старый> = tip master — выкатывать нечего: bundle был бы пустым («Refusing to create empty bundle»)
OLD=$(git rev-parse --verify <старый>^{commit}) && if [ "$OLD" = "$(git rev-parse master)" ]
  then echo "стенд уже на master $OLD — выкатки нет, дальше не идти"
  else git bundle create /tmp/rr-master.bundle ^$OLD master && scp /tmp/rr-master.bundle root@87.228.24.16:/tmp/; fi
ssh root@87.228.24.16 'cp -a /opt/ccs/app /opt/ccs/app.prev-<старый>
  cp -p /opt/ccs/app/appsettings.Local.json /root/appsettings.Local.pre-<ревизия>.json'
# 2. ВМ, под ccs: master в staging-чекаут (полная история — версия агента = rev-list --count).
#    Не master:master — в выгруженную ветку git fetch не пишет («refusing to fetch into branch
#    'refs/heads/master' checked out»): сначала в отдельный ref, затем перевод master на него.
#    reset --hard затирает незакоммиченные правки молча, поэтому чистота дерева проверяется ДО
#    него: любая строка status (правка, новый файл) — остановка, дерево не трогается; правку
#    сначала разобрать руками (закоммитить в master через worker или удалить), затем повторить шаг
cd /opt/ccs/staging/repo && D=$(git status --porcelain) && if [ -n "$D" ]
  then printf 'staging не чистый — остановка, дерево не тронуто:\n%s\n' "$D"; false
  else git bundle verify /tmp/rr-master.bundle \
    && git fetch /tmp/rr-master.bundle master:refs/remotes/bundle/master \
    && git checkout master && git reset --hard refs/remotes/bundle/master \
    && echo "staging = $(git rev-parse HEAD)"; fi
# 3. ВМ, под ccs: сборка (staging → switch), ~10 мин с фронтом
PUBLISH_DIR=/opt/ccs/app AGENT_RELEASES=/opt/ccs/agent-releases BUILD_FRONTEND=1 BUILD_DIFY=1 \
  scripts/ops/publish-linux.sh
# 4. ВМ, root: до рестарта убрать Production-конфиг, затем рестарт и health
rm -f /opt/ccs/app/appsettings.Production.json
systemctl --user -M ccs@ restart ccs     # ждать /api/health = 204
```

Затем — сверка «агент = сервер» («Агент устройства» → «Правило…», п. 4) и сверка конфига с
шаблоном (ниже). Откат: остановить сервис, `rsync -a --delete /opt/ccs/app.prev-<старый>/ /opt/ccs/app/`,
вернуть `appsettings.Local.json` из копии, рестарт.

**Сверка конфига с шаблоном.** Живой `appsettings.Local.json` = шаблон этого каталога, в котором
плейсхолдеры `{…}` заменены машинными значениями. Пересобрать его из шаблона (секреты берутся
из живого файла и не попадают ни в вывод, ни в аргументы процессов) и сверить в **обе стороны**:
ключ, который есть только в живом файле (`Name` моделей до Р34, значение, включённое на стенде
до мержа), пересборка из шаблона молча потеряла бы. Поэтому `install` — только при пустом отчёте; непустой отчёт —
остановка: расхождение сначала вносится в шаблон (коммитом в `master`) или признаётся
ошибкой живого файла, и сверка повторяется. Исключение — машинные пути из «Медиа» →
«Сверх шаблона на стенде»: отчёт только из них — норма, `install` не делается.

```bash
L=/opt/ccs/app/appsettings.Local.json; T=/root/appsettings.Local.rr.example.json   # шаблон — scp с worker
jq --slurpfile live $L 'reduce (paths(scalars)) as $p (.;
    if (getpath($p)|type)=="string" and (getpath($p)|test("^[^{]*\\{[A-Z_]+\\}"))
       and ($p|map(tostring)|any(startswith("#"))|not)
    then setpath($p; $live[0]|getpath($p)) else . end)' $T > /root/new.json
# Функциональная часть: без комментариев «#…» и «_comment»
f(){ jq -S 'walk(if type=="object" then with_entries(select(.key|startswith("#") or .=="_comment"|not)) else . end)' "$1"; }
# Отчёт — только пути листьев, без значений (секреты не печатаются); false и null — тоже листья
R=$(jq -rn --slurpfile a <(f /root/new.json) --slurpfile b <(f $L) '
  def leaves: [paths(type|IN("object","array")|not)]; $a[0] as $n | $b[0] as $l |
  ($n|leaves) as $N | ($l|leaves) as $Lv | def s: map(tostring)|join(".");
  ($Lv - $N | .[] | "только в живом (потеряется): " + s),
  ($N - $Lv | .[] | "только в шаблоне: " + s),
  ($N - ($N - $Lv) | .[] | . as $p | select(($n|getpath($p)) != ($l|getpath($p))) | "разное значение: " + s)')
if [ -z "$R" ]; then install -o ccs -g ccs -m 600 /root/new.json $L && rm /root/new.json && echo "совпадает, установлен"
else printf '%s\n' "$R"; echo "СТОП: расхождение, живой конфиг не тронут"; fi   # совпал — рестарт не нужен
```

Машинные значения (отличаются от шаблона по построению): `{DOMAIN}` (`AllowedHosts`,
`Cors.AllowedOrigins`, `OnlyOffice.AllowedCallbackHosts`), `{DIFY_NAMESPACE}`, секреты
`Dify.ApiKey`, `LlmProviders.opencode.ApiKey`, `OnlyOffice.JwtSecret`.

**Проверка 2026-12-08 (Р31, `master` `2f446579b`):**

| Что | Факт |
|---|---|
| Ревизия | `build-id.txt`: `sha=2f446579 ref=master dirty=False`; снаружи `/api/health` → `HTTP/2 204`, `x-build: 20261208-160839` |
| Агент | `want=1.13183.0 pointer=1.13183.0 served=1.13183.0` (`rev-list --count master` = 13183) |
| Код | `SandboxGatewayRewriter` (Р28) — `ClaudeHomeServer.Core.dll`, `LlmProviderAvailability` (Р29) — `ClaudeHomeServer.Llm.dll`; `/api/models`: `available=true` только у `opencode`, у `claude` — `false`. Р30 (скрытие недоступных в пикере) и Р33 в этот `master` ещё не входили |
| Конфиг | собран из шаблона ветки `feat/rr-selectel` (Р31: подписи ролей и слоты провайдера); функциональная разница с прежним живым — только эти 5 значений, плейсхолдеров в значениях — 0. Против шаблона `master` `2f446579b`: `Dify.IndexingTechnique=high_quality` (Р33 включён на стенде до мержа) и подписи/слоты Р31 — уйдут в `master` следующим мержем |
| Слоты и места | глобальные слоты `kimi-k3.1-pro` / `deepseek-v4.1-flash` / `minimax-m3.1-flash`; 64 фоновых места — `tier:medium`. `preview`: `chat-new` → `kimi-k3.1-pro` (`instance-slot`), `persona-ai-team`, `chat-title`, `chat-voice` → `deepseek-v4.1-flash` (`place-assignment`) |
| Ход `admin` (local) | новый чат, модель `kimi-k3.1-pro`, провайдер `opencode`; вызов `mcp__tasks__tasks_list` прошёл, ответ за 15 с |
| Ход `rr-qa-container` (container) | то же: `opencode`, `mcp__tasks__tasks_list` прошёл, ответ за 10 с; `cc-sandbox` создан этим ходом |
| Пикер | скриншот открытого пикера `admin`: справа серое слово роли («Универсальная», «Сильная», у `qwen4-max` — «Ультра» по id), ценового слова нет; в бандле композера `дешёвый` не встречается (только в админском `HubHeader-*.js`) |
| `Name` моделей | пикер `master` вырезает роль из подписи `Роль (Провайдер)`, а хвост `(opencode-go)` не совпадает с ключом `opencode`: без `Name` строка называлась «(opencode-go)». В живом конфиге трём моделям задан `Name` (`DeepSeek V4.1 Flash`, `Kimi K3.1 Pro`, `MiniMax M3.1 Flash`). **В шаблон ветки `Name` не внесён**: в её `LlmModelConfig` поля нет, и сторож шаблона покраснел бы. Внести в шаблон после мержа ветки в `master` — до этого единственное немашинное расхождение живого конфига |
| Журнал | `Unhandled exception`/`startup exception`/`crit` — 0 |

**Проверка 2026-12-08 (Р34, `master` `b740eeedd`: мерж второй волны `d0082295e` — Р30, Р31, Р33, Р35, Р36 — плюс `Name` и подписи моделей):**

| Что | Факт |
|---|---|
| Выкатка | по шагам выше: снимок `/opt/ccs/app.prev-2f446579`, копия конфига `/root/appsettings.Local.pre-b740eeed.json` (600); staging чистый → `staging = b740eeedd`; сборка `rc=0`, `готово: 20261208-173257 sha=b740eeed` |
| Ревизия | `build-id.txt`: `sha=b740eeed ref=master dirty=False`; снаружи `/api/health` → `HTTP/2 204`, `x-build: 20261208-173257` (было `20261208-160839`) |
| Агент | `want=1.13195.0 pointer=1.13195.0 served=1.13195.0`, `warning:` в логе сборки — 0 |
| Конфиг | шаблон взят из `master` (`git show`, не из рабочего дерева — там бывают чужие незакоммиченные правки), `sha256` на worker и ВМ совпал. Отчёт сверки — ровно три пути `LlmProviders.opencode.Models.{0,1,5}.DisplayName` (подписи Р34; пути `Name` совпали — значения живого файла внесены в шаблон); живой файл признан устаревшим, `install`, повторная сверка — `совпадает`; рестарт, health 204 |
| Пикер | `/api/models`: `available=true` только у `opencode`. Скриншот `admin` (Playwright, 1280 px): в списке нет Claude; строки «DeepSeek V4.1 Flash · Универсальная», «Kimi K3.1 Pro · Сильная», «MiniMax M3.1 Flash · Лёгкая», у `qwen4-max` — «Ультра» по id, ценового слова нет; после выбора DeepSeek на кнопке значок роли и текст «DeepSeek Flash» (на 1280 px обрезан до «DeepSeek Fl…», полностью — в тултипе «Модель: Универсальная (DeepSeek Flash)») |
| Знания | временный проект `admin` из трёх документов, индексация через продукт ~6 с; `GET /api/projects/{id}/knowledge/search` по перефразу: «можно ли получить деньги назад, если я передумал бежать» → `возврат.md` (следующий `питание.md` 0,435), «где перекусить и попить во время забега» → `питание.md` 0,635, «куда поставить машину» → `парковка.md` 0,579. Проект, база Dify и папка удалены |
| Эмбеддер и Dify | `ccs-embeddings` `active`, `NRestarts=0`, `/v1/embeddings` 200; Dify console 200, контейнеры `ccs-dify-*` `Up (healthy)` |
| Специальности | после двух перезапусков слой совпадает с набором дословно — команда и факт в [specialties.rr.md](specialties.rr.md), «Сверка слоя после выкатки» |

### Роли всех моделей и дефолт нового чата (Р41)

Сделано 2026-12-08 по замечанию владельца: у четырёх моделей `opencode` справа в пикере не было
роли, `qwen4-max` по слову `max` в id получал «Ультра», а новый чат стартовал на сильной Kimi.

**Подписи.** Всем семи моделям шаблона заданы `DisplayName` «Роль (короткое имя)» и `Name`;
роль — по цене Go за 1M токенов вход/выход (models.dev, провайдер `opencode-go`): Flash-класс
`$0.15/$0.60` — «Универсальная» (`deepseek-v4.1-flash`) и «Лёгкая» (`minimax-m3.1-flash`) по
слотам; `minimax-m4` `$0.80/$3.10`, `glm-5.4` `$1.40/$4.40`, `qwen4-max` `$1.50/$4.50`,
`kimi-k3.1-pro` `$2/$10`, `gemini-4-argon` `$4/$20` — «Сильная». `qwen4-max` не топ подписки
(дешевле Kimi и Gemini) — не «Ультра». Сторож `OpenCode_GoШлюзИПлейсхолдерКлюча` держит формат
подписи и `Name` у каждой модели, а не только у слотовых. Перенос в живой конфиг — только
`Models` и комментарий провайдера, остальное (ключ) не трогается:

```bash
umask 077; C=/opt/ccs/app/appsettings.Local.json; T=/root/appsettings.Local.rr.example.json   # шаблон — scp с worker
cp -p $C /root/appsettings.Local.pre-r41.json                                                   # откат — вернуть и рестарт
jq --slurpfile t $T '.LlmProviders.opencode.Models = $t[0].LlmProviders.opencode.Models
  | .LlmProviders.opencode["#comment"] = $t[0].LlmProviders.opencode["#comment"]' $C > /root/new.json
install -o ccs -g ccs -m 600 /root/new.json $C && rm /root/new.json
systemctl --user -M ccs@ restart ccs                                                            # дождаться /api/health = 204
```

**Дефолт нового чата.** Слоты не меняются (`kimi-k3.1-pro` / `deepseek-v4.1-flash` /
`minimax-m3.1-flash`): место «Новый чат» переведено со `tier:strong` на `tier:medium`, то есть
на слот «Универсальная». Запись живёт в `data/local-actions.json` — после потери `data/`
повторить. Откат — тот же PUT с `tier:strong` (копия файла — `/root/local-actions.pre-r41.json`).

```bash
curl -s -X PUT -H "$H" -H 'Content-Type: application/json' -d '{"route":"tier:medium"}' $B/api/admin/local-actions/chat-new
```

В Р41 место «Чат с персоной» осталось на `tier:strong`, и в пикере чата с ассистентом строка
«По умолчанию» называла Kimi: фронт подписывает её по месту `chat-persona`, хотя сам чат
создавался на DeepSeek Flash. Закрыто в Р42 — абзац ниже.

**Чаты с персонами (Р42, 2026-12-08).** По решению владельца место «Чат с персоной»
(`chat-persona`) тоже переведено со `tier:strong` на `tier:medium` — DeepSeek Flash. Действует на
персоны без своей модели (`model`/`tierStrong`/`tierMedium`/`tierWeak` пустые); закреплённая
персона идёт своей. Слоты не тронуты. Снимок до правки — с датой в имени, чтобы повтор не затирал
прежний: `/root/local-actions.pre-r42-<UTC>.json` (сейчас `…pre-r42-20261208T191915Z.json`).
Правка и откат — одна PUT-команда (окружение `B`, `H` — как выше):

```bash
S=/root/local-actions.pre-r42-$(date -u +%Y%m%dT%H%M%SZ).json; cp -p /srv/ccs/data/local-actions.json $S
curl -s -X PUT -H "$H" -H 'Content-Type: application/json' -d '{"route":"tier:medium"}' $B/api/admin/local-actions/chat-persona
# откат:
curl -s -X PUT -H "$H" -H 'Content-Type: application/json' -d '{"route":"tier:strong"}' $B/api/admin/local-actions/chat-persona
```

Править `local-actions.json` руками на живом сервисе нельзя: стор держит места в памяти и при
первой же записи из API или интерфейса перепишет файл своим снимком.

**Проверка 2026-12-08** (стенд `b740eeed`):

| Что | Факт |
|---|---|
| Каталог | `GET /api/models`: у всех 7 моделей `opencode` подпись с ролью и `name`; `qwen4-max` — «Сильная (Qwen4 Max)» |
| «Сейчас пойдёт» | `chat-new` → `deepseek-v4.1-flash` (`place-assignment`; было `kimi-k3.1-pro`); `chat-persona`, `tasks-executor` → `kimi-k3.1-pro`; слоты не изменились |
| Пикер | Playwright, `admin`, 1280 px, новый чат: справа роль у всех семи строк («Универсальная», «Сильная» ×5, «Лёгкая»), «Ультра» нет; кнопка — «DeepSeek Flash», тултип «Модель: Универсальная (DeepSeek Flash)»; модель созданного чата в `/api/chats` — `deepseek-v4.1-flash` |
| Стенд | после рестарта `/api/health` 204, `ccs` `active` |

**Проверка Р42 2026-12-08:**

| Что | Факт |
|---|---|
| Место | `PUT …/local-actions/chat-persona` 200; в файле `chat-persona: tier:medium`; `wiki-judge`, `team-implement-plan`, `project-background` — `tier:strong`, как были |
| «Сейчас пойдёт» | `chat-new`, `chat-persona` → `deepseek-v4.1-flash` (`place-assignment`); слоты `kimi-k3.1-pro` / `deepseek-v4.1-flash` / `minimax-m3.1-flash` |
| Пикер | Playwright через туннель, `admin`, 1280 px: в чате с ассистентом и в чате с явной персоной «Ассистент» (модель не закреплена) кнопка «DeepSeek Flash», строка «По умолчанию (Универсальная (DeepSeek Flash))» |
| Ответ | 17+25 → «42», 19+19 → «38»; модель чата после хода `deepseek-v4.1-flash`, провайдер `opencode` |
| Попутно | в те же секунды из интерфейса админом применён пресет «Tiers» и `tasks-executor` → `tier:medium`, `chat-title` → `tier:weak`; это не правка Р42 — по журналу `ccs` |

## Агент устройства

Раздача агента локальных проектов (ADR-016) — анонимные ручки `/agent/*` на этом же сервере.
Как она устроена, смотри в [device-agent-distribution.md](../../docs/architecture/device-agent-distribution.md),
разделы «Раздача» и «Операции». Сделано 2026-12-08 (Р7) по SSH `root@87.228.24.16` и снаружи с `worker`.

### Где что лежит

| Что | Значение |
|---|---|
| Каталог релизов | `/opt/ccs/agent-releases/{версия}/`: `manifest.json`, `agent-{v}-win-x64.zip` и `agent-{v}-linux-x64.tar.gz` (ccs). Лежит вне `/opt/ccs/app`, поэтому `rsync --delete` выкатки его не трогает. Хранятся последние `AGENT_KEEP` версий, по умолчанию 4 |
| Указатель текущей версии | `/opt/ccs/app/agent-release.json`: `DeviceAgent:ReleasePointerPath` пуст, указатель лежит рядом со сборкой. Пишет его `publish-linux.sh` |
| `DeviceAgent:ReleasesPath` | `/opt/ccs/agent-releases` (в `appsettings.Local.json`). Пустое значение — `/agent/*` отвечают 503 |
| `DeviceAgent:CliVersion` | **пусто намеренно**: устройства получают версию CLI хоста из `claude --version`. Сейчас это **2.1.337**, та же версия, что в образе песочницы и в `~ccs/.local/share/claude/versions`. Песочница монтирует версии хоста, поэтому все три версии совпадают автоматически (см. «Песочница» → «Версия CLI»). Пин нужен только в аварии: если CLI хоста не отвечает (тогда устройства получат «харнес не готов») или устройства надо удержать на старой версии. Если пин задан, при каждом обновлении CLI хоста его нужно двигать руками, иначе устройства отстанут от хоста. Сервис видит CLI по `PATH` юнита: `/home/ccs/.local/bin/claude` |
| Состояние на 2026-12-08 | указатель **1.13064.0** = `1.$(git rev-list --count 4dfd4b17f).0`, это ревизия сервера из `build-id.txt`. В каталоге 1.13063.0 и 1.13064.0. Журнал: `Раздача агента: текущая версия 1.13064.0, RID win-x64, linux-x64, версий в каталоге 2` |

Дефект `c3a3d927` (хвост `+sha8` в имени каталога) здесь не проявляется: в каталоге и в
манифесте каноническая версия, а `+sha8` есть только в `InformationalVersion`.

### Правило «версия агента = версия сервера»

Версия агента — `1.<git rev-list --count HEAD>.0` того же чекаута, из которого собран сервер.
Агент узнаёт `AgentLatestVersion` в ack на своё hello. После рестарта сервера агент
переподключается, видит новую версию и обновляется сам по `/agent/{v}/{rid}/{file}`. Правило
держится, если сервер и агент собираются **одним прогоном** скрипта. Поэтому при каждом
обновлении:

1. Чекаут `/opt/ccs/staging/repo` содержит **полную историю**: доставка bundle'ом с
   `git pull --ff-only` («Первый старт» → «Ревизия и доставка»). Shallow-клон даёт другой
   `rev-list --count`, и номер версии уедет. Дерево чистое (`dirty=False` в `build-id.txt`).
   Иначе версия получит хвост `-dirty.<TS>`.
2. Собирать штатной командой из «Первый старт» → «Ревизия и доставка» **без** `SKIP_AGENT` и
   `AGENT_ONLY`.
   - `SKIP_AGENT=1` выходит до `switch_server`, и сервер тоже не переключится.
   - `AGENT_ONLY=1` (только агент, пишет указатель в `PUBLISH_DIR`) — лишь для починки
     раздачи при неизменной ревизии сервера: `PUBLISH_DIR=/opt/ccs/app AGENT_RELEASES=/opt/ccs/agent-releases AGENT_ONLY=1 scripts/ops/publish-linux.sh`.
3. Проверить лог сборки. Строка `warning:` о сборке агента означает, что агент не собрался.
   Тогда скрипт копирует **прошлый** указатель, и сервер новый, а агент старый. Это нарушение
   правила: чинить сборку и выкатывать заново.
4. Сверка после старта (с ВМ):

```bash
cd /opt/ccs/staging/repo
sha=$(sed -n 's/^sha=//p' /opt/ccs/app/build-id.txt)
want="1.$(git -c safe.directory=$PWD rev-list --count "$sha").0"
got=$(jq -r .version /opt/ccs/app/agent-release.json)
served=$(curl -s --resolve 87.228.24.16.sslip.io:443:127.0.0.1 https://87.228.24.16.sslip.io/agent/manifest.json | jq -r .version)
echo "want=$want pointer=$got served=$served"; [ "$want" = "$got" ] && [ "$got" = "$served" ]
```

Откат агента вместе с сервером и без пересборки описан в device-agent-distribution.md, раздел
«Операции». Автоматизация сверки — Р15.

### Проверка

Снаружи с `worker`, `D=https://87.228.24.16.sslip.io`, без токена:

| Критерий | Факт 2026-12-08 |
|---|---|
| c1 `/agent/install.sh`, `/agent/install.ps1`, `/agent/manifest.json` | GET `200`, HEAD `200`. Для сравнения `/api/projects` без токена — `401`: Caddy пропускает `/agent/*` анонимно, а не весь сайт |
| c2 версия | `manifest.json` `.version` = `1.13064.0` = свежайший каталог в `/opt/ccs/agent-releases` = `agent-release.json` |
| c3 архивы | оба RID в манифесте. `/agent/1.13064.0/win-x64/…zip` — `200`, sha256 `d58e72e9…02ce`. `/agent/1.13064.0/linux-x64/…tar.gz` — `200`, sha256 `5d5705d1…c334`. Оба совпадают с манифестом |
| отказы | чужая версия и чужой RID — `404`. `manifest.json` отдаётся с `cache-control: no-store` |

### Открытые пункты агента

| # | Пункт | Состояние |
|---|---|---|
| 1 | Сопряжение реального устройства и ход на нём | Р11: нужны ОС и прокси машин разработчиков и доступ к `downloads.claude.ai` («Решения заказчика» № 8). С ВМ `downloads.claude.ai` отвечает 403 |
| 2 | Сверка «агент = сервер» в скрипте обновления | закрыт (Р15): `update.sh` — указатель в сборке до переключения, `want = pointer = served` в смоуке |

## Мониторинг

Сделано 2026-12-10 (Р14). Встроенная телеметрия на площадке выключена (SigNoz/Aspire не
ставим), мониторинг внешний и минимальный: проверка живости на самой ВМ плюс правила
мониторинга Selectel по ресурсам ВМ.

### Что смотрим и пороги

| Проверка | Как | Порог алерта |
|---|---|---|
| Бэкенд изнутри | `GET http://127.0.0.1:5000/api/health` | не `204` |
| Бэкенд снаружи (Caddy + TLS) | `GET https://<домен>/api/health` | не `204` |
| Сертификат | `openssl s_client` к `<домен>:443`, `x509 -checkend` | истекает раньше чем через 14 дн. |
| Локальный бэкап | самый свежий `*.zip` в `/srv/ccs-backup/data` (`Backup:Path`) | старше 26 ч |
| Offsite | mtime штампа `OFFSITE_STAMP` | старше 26 ч; пока штамп не задан — только предупреждение в журнале (Р13) |
| OOM | `journalctl -k --since -24h`, строки `oom-kill:` (в отчёте — сколько из них в `ccs-agents.slice`) | хотя бы одна за сутки |
| Dify | `GET http://127.0.0.1:8080/console/api/setup` | не `200` |
| OnlyOffice DS | `GET http://127.0.0.1:8090/healthcheck` | не `200` |
| Диск | `df` по `/`, `/srv/ccs`, `/srv/ccs-dify`, `/srv/ccs-backup` (все на одном томе `sda1`) | занято > 85 % |
| Бюджет Dify | `du -s /srv/ccs-dify` против бюджета 60 ГиБ («Dify» → «Где что лежит») | > 85 % бюджета (51 ГиБ) |
| RAM | `(MemTotal − MemAvailable) / MemTotal` из `/proc/meminfo` | > 90 % дольше 10 минут |
| CPU | только Selectel (ниже) — скрипт CPU не смотрит | — |

Пороги — переменные в начале скрипта, переопределяются в конфиге.

### Где что лежит

| Что | На ВМ | В репозитории |
|---|---|---|
| Скрипт | `/usr/local/bin/ccs-healthcheck.sh`, root 755 | [`ccs-healthcheck.sh`](ccs-healthcheck.sh) |
| Юниты (системные, от root) | `/etc/systemd/system/ccs-healthcheck.{service,timer}` | [`ccs-healthcheck.service`](ccs-healthcheck.service), [`ccs-healthcheck.timer`](ccs-healthcheck.timer) |
| Конфиг | `/etc/ccs-healthcheck.conf`, **root 600** (в нём будет адрес вебхука) | образец — ниже |
| Состояние (упавшие проверки, время RAM > порога) | `/var/lib/ccs-healthcheck/` | — |
| Файл алертов | `/var/log/ccs-healthcheck/alerts.log` | — |

Юнит системный, от root: журнал ядра (OOM) и `du` по каталогам контейнеров Dify без root не
читаются. Пишет он только в свои `StateDirectory`/`LogsDirectory` (`ProtectSystem=strict`).
Таймер — каждые 5 минут (`OnUnitActiveSec=5min`), первый прогон через 3 минуты после загрузки.

### Установка

Под root, файлы — `scp` в `/root`:

```bash
install -m 755 -o root -g root /root/ccs-healthcheck.sh /usr/local/bin/ccs-healthcheck.sh
install -m 644 -o root -g root /root/ccs-healthcheck.{service,timer} /etc/systemd/system/
[ -e /etc/ccs-healthcheck.conf ] || install -m 600 -o root -g root /dev/stdin /etc/ccs-healthcheck.conf <<'EOF'
CCS_DOMAIN=87.228.24.16.sslip.io
#ALERT_WEBHOOK_URL=
#ALERT_CMD=
#OFFSITE_STAMP=/srv/ccs-backup/.offsite-ok
EOF
systemd-analyze verify /etc/systemd/system/ccs-healthcheck.{service,timer}
systemctl daemon-reload && systemctl enable --now ccs-healthcheck.timer
systemctl start ccs-healthcheck.service; journalctl -u ccs-healthcheck -n 5 -o cat
```

При смене домена — поправить `CCS_DOMAIN` здесь вместе с drop-in'ом Caddy.

### Кому идёт алерт

**Получатель пока не назначен** (Р1, «Решения заказчика»). Канал заменяемый, задаётся
конфигом без правки скрипта:

- всегда — журнал (`journalctl -t ccs-healthcheck`, алерт с приоритетом `crit`,
  восстановление — `notice`) и файл `/var/log/ccs-healthcheck/alerts.log`;
- `ALERT_WEBHOOK_URL` — `POST` JSON `{"text": "…"}` (Mattermost, Slack, Rocket.Chat и
  совместимые принимают как есть);
- `ALERT_CMD` — команда оболочки, текст приходит ей на stdin (почта: `mail -s "AI Home RR"
  <адрес>` после настройки MTA на ВМ).

Уведомление шлётся при смене картины: новый набор упавших проверок — `[ALERT]`, всё снова
зелёное — `[RECOVERED]`; тот же набор повторяется раз в 6 ч (`REMIND_MIN`). Unit при
упавших проверках завершается `exit 1` — виден в `systemctl --failed`.

**Нужно от заказчика:**
1. Получатель алертов: адрес почты (и SMTP-релей для ВМ, либо разрешение поставить MTA)
   или URL входящего вебхука их мессенджера.
2. Доступ в консоль Selectel (или API-токен с правом на мониторинг) для правил ниже.

### Мониторинг Selectel

Правила по ресурсам ВМ — в консоли Selectel (облачный сервер → «Мониторинг» / «Алерты»):

| Метрика | Правило |
|---|---|
| CPU | график; алерт не нужен (8 vCPU, ходы агентов дают законные пики) |
| RAM | > 90 % дольше 10 минут |
| Диск `/` (на нём же `/srv/ccs`, `/srv/ccs-dify`, `/srv/ccs-backup`) | > 85 % |

**Не выполнено — нужен доступ в консоль заказчика** (пункт 2 выше). До заведения правил
диск, бюджет `/srv/ccs-dify` и RAM дублирует `ccs-healthcheck.sh` с теми же порогами, так
что алерт по ним уже есть. Каталоги живут на одном томе, поэтому для Selectel хватает
правила на `/`; рост именно `/srv/ccs-dify` видит только скрипт (`du` против бюджета).

### Первые действия

| Алерт | Что делать |
|---|---|
| `local_health` | `systemctl --user -M ccs@ status ccs`; `journalctl _UID=1000 -n 200`; рестарт — `systemctl --user -M ccs@ restart ccs` |
| `external_health` при зелёном `local_health` | `systemctl status caddy`, `journalctl -u caddy -n 100`; `ufw status`; проброс 80/443 у заказчика («ВМ и сеть» → «Открытые пункты» № 2) |
| `tls` | Caddy продлевает сам за 30 дней: `journalctl -u caddy \| grep -i -e acme -e certificate`; проверить, что :80 доступен снаружи (HTTP-01) |
| `backup` | `ls -lt /srv/ccs-backup/data`; журнал бэкенда по `Backup`; ручной бэкап из настроек админа |
| `offsite` | задание выгрузки Р13 и его журнал; доступ к бакету |
| `oom` | `journalctl -k --since -24h \| grep -i oom` — чей cgroup (`oom_memcg=`); если `ccs-agents.slice` — пересчёт `MemoryMax` («ОС и юниты» → «Расчёт `MemoryMax`») |
| `dify` | `docker ps -f name=ccs-dify`; `docker compose -f /opt/ccs-dify/dify-compose.yml logs --tail 100` |
| `onlyoffice` | `docker inspect -f '{{.State.Health.Status}}' onlyoffice-ds`; `docker logs --tail 100 onlyoffice-ds` |
| `disk` / `dify_budget` | `du -xh --max-depth=1 /srv /var/lib/docker \| sort -h`; `docker image prune`, ротация архивов в `/srv/ccs-backup`; > 90 % на `/` — авария («Диск: один том») |
| `ram` | `systemd-cgtop -m`, `docker stats --no-stream`; если растёт slice — ходы агентов, если контейнер — его лимит |

### Учения

2026-12-10, цель — журнал + файл (получателя ещё нет). Таймер штатный, без ручных запусков.

| Критерий | Действие | Факт |
|---|---|---|
| c1 останов | `systemctl --user -M ccs@ stop ccs` в 15:01:24 UTC | `[ALERT]` в 15:06:27 (5 мин 03 с): `local_health` → `000`, `external_health` → `502` |
| c1 возврат | `start` в 15:06:40, `/api/health` = `204` в 15:06:45 | `[RECOVERED]` в 15:11:40 (5 мин 00 с), `ExecMainStatus=0` |
| c2 | `BACKUP_MAX_AGE_MIN=1` в конфиг, `systemctl start ccs-healthcheck` | `Result=exit-code`, `ExecMainStatus=1`, `[ALERT] … backup: последний архив 18 мин назад, порог 1 мин` |
| c2 возврат | конфиг из копии | `Result=success`, `exit 0`, `[RECOVERED] … (были: backup)` |
| канал `ALERT_CMD` | ручной прогон с `ALERT_CMD="cat > …"` и временным `STATE_DIR` | текст алерта пришёл на stdin команды |

Худшее время до алерта — около 5,5 минут (сбой сразу после прогона: шаг таймера плюс
`AccuracySec=30s`), в пределах критерия 10 минут; RAM — до 15,5 минут (10 минут выдержки плюс
шаг таймера).

### Открытые пункты мониторинга

| # | Пункт | Владелец | Состояние |
|---|---|---|---|
| 1 | Получатель алертов (почта или вебхук) | заказчик (Р1) | не назначен; уведомления — журнал + файл |
| 2 | Правила Selectel: диск > 85 %, RAM > 90 % / 10 мин | заказчик (доступ), мы (правила) | **не выполнено, нужен доступ в консоль** |
| 3 | Штамп offsite `OFFSITE_STAMP` | Р13 | выгрузки нет; задание Р13 должно обновлять mtime штампа после успешной выгрузки |

## Обновления и обслуживание

Сделано 2026-12-10 (Р15). Стенд обновляется регулярно, поэтому обновление — одна команда
[`update.sh`](update.sh) в окне обслуживания, а не ручные шаги «Первый старт» → «Обновление
стенда». Обёртка зовёт штатные `scripts/ops/publish-linux.sh` и `scripts/ops/switch-release.sh`
с параметрами площадки и их поведение не меняет. Сервисы (Dify, OnlyOffice) — вторым шагом
того же окна скриптом [`update-services.sh`](update-services.sh).

### Порядок шагов

```mermaid
flowchart TD
  W["worker: bundle ^стенд master"] --> P["1. Предполётная проверка: место, ходы, ревизия в master, пин CLI"]
  P -->|"отказ: exit 2, ничего не тронуто"| X0["стоп"]
  P --> A["2. Объявление пользователям за N минут"]
  A --> B["3. Бэкап data (--backup) + offsite, если есть"]
  B -->|"нет архива: exit 3 + алерт"| X1["стоп, прод не тронут"]
  B --> S["4. Сборка ревизии в /opt/ccs/build + релиз агента"]
  S --> I["5. Образ claude-sandbox:ревизия"]
  I --> G["6. Указатель агента = 1.rev-count.0"]
  S -->|"сбой: exit 3 + алерт"| X1
  I -->|"сбой: exit 3 + алерт"| X1
  G -->|"разъехались: exit 3 + алерт"| X1
  G --> T["7. Ходы снова? объявленное время вышло?"]
  T --> SW["switch-release.sh: бэкап-снимок, стоп, снимок app, копия, latest = кандидат, снос cc-sandbox, старт, health"]
  SW -->|"health провален"| RB["автооткат app и образа: exit 1 + алерт"]
  SW --> XB["X-Build сменился и = build-id"]
  XB --> SM["8. Смоук: health, build-id, агент, образ, Dify, DS, JWT, журнал"]
  SM -->|"красный: exit 5 + алерт"| X2["прод на новой ревизии, разбор руками"]
  SM --> SV["Окно, второй шаг: update-services.sh dify / onlyoffice"]
```

### Окно обслуживания

| Что | Значение |
|---|---|
| День и время | **по согласованию с заказчиком** («Решения заказчика» № 6, Р1). Предложение: вторник, 20:00–21:00 МСК — вне дневной работы, до конца рабочей недели остаётся время на разбор |
| Длительность | продукт — 15–20 мин (сборка ~10 мин с фронтом, простой сервиса 1–2 мин); сервисы — ещё до 15 мин; окно — 1 ч с запасом на откат |
| Кто объявляет | ведущий выкатки (мы) — `--announce 30`; текст уходит в канал заказчика из `/etc/ccs-update.conf`. Канала пока нет — объявить вручную в чате заказчика за 30 мин, скрипт выведет текст |
| Кто проводит | DevOps (Марк) по SSH-ключу площадки; итог — в карточку задачи обновления |
| Внеплановое | security-фикс продукта — то же самое вне окна, с объявлением за 15 мин и `--wait-turns 15` |

Рестарт рвёт идущие ходы — поэтому объявление и проверка ходов перед переключением. Рассылки
всем пользователям в продукте нет (уведомление пишется только себе), объявление — внешним
каналом. Образец `/etc/ccs-update.conf` (root 600):

```bash
install -m 600 -o root -g root /dev/stdin /etc/ccs-update.conf <<'EOF'
# Канал объявлений пользователям заказчика (Р15). Пусто — скрипт пишет текст в лог, объявить вручную.
#ANNOUNCE_WEBHOOK_URL=
#ANNOUNCE_CMD=
EOF
```

### Обновление продукта

С `worker` (`<стенд>` — `sha` из `/opt/ccs/app/build-id.txt`):

```bash
# 1. worker: bundle master от ревизии стенда и сам скрипт (новая версия скрипта приезжает и с ревизией)
K="-i ~/.ssh/id_ed25519_ccs-selectel-rr -o IdentitiesOnly=yes"
OLD=$(ssh $K root@87.228.24.16 "sed -n 's/^sha=//p' /opt/ccs/app/build-id.txt")
git bundle create /tmp/rr-master.bundle ^$OLD master        # «Refusing to create empty bundle» — стенд уже на master
scp $K /tmp/rr-master.bundle root@87.228.24.16:/tmp/
scp $K deploy/selectel/update.sh deploy/selectel/update-services.sh root@87.228.24.16:/root/ccs-update/
# 2. ВМ, root: обновление (ревизия — master или коммит/тег из master)
ssh $K root@87.228.24.16 'chmod 700 /root/ccs-update/*.sh &&
  /root/ccs-update/update.sh --announce 30 --wait-turns 15 --bundle /tmp/rr-master.bundle master'
```

Скрипт идёт **отдельным юнитом** `ccs-update-<метка>`: обрыв SSH его не прерывает, терминал
только показывает лог. Вернуться к логу: `tail -f /var/log/ccs-update/update-<метка>.log`, код —
`/var/log/ccs-update/update-<метка>.rc`. Лог сборки — `publish-<метка>.log` там же, лог
переключения — `/opt/ccs/deploy-<метка>.log`.

| Опция | Что |
|---|---|
| `--bundle FILE` | bundle с `refs/heads/master`; без него — `git fetch` из `GIT_SOURCE` (по умолчанию `origin` чекаута; появится, когда будет git заказчика) |
| `--announce MIN` | объявить и не переключать раньше чем через `MIN` минут от старта |
| `--wait-turns MIN` | ждать окончания ходов до `MIN` минут (и перед сборкой, и перед переключением); `0` — сразу отказ |
| `--force` | не ждать ходов — рестарт их оборвёт. Только осознанно |
| `--allow-older` | разрешить ревизию старше стенда (возврат на прежний `master`); без флага — отказ `exit 2` |
| `--no-detach` | в текущем терминале (отладка) |

Коды выхода: `0` — обновлено или уже на этой ревизии; `1` — health-гейт провален, откат;
`2` — отказ предполётной проверки, ничего не тронуто; `3` — сбой до переключения, прод не тронут;
`4` — переключение нештатно (коды 2–4 `switch-release.sh`, `X-Build` не сменился); `5` — прод
переключён, смоук красный. На `1`, `3`, `4`, `5` — алерт.

Что делает каждый шаг и чем отличается от ручного регламента Р31:

1. **Предполётная проверка.** Свободно ≥ `MIN_FREE_GB` (15 ГБ); чекаут `/opt/ccs/staging/repo`
   чистый; ревизия **входит в `master`** доставленного bundle (`git merge-base --is-ancestor`) —
   ветка фичи отклоняется с текстом «стенд собирается только из master (решение 08.12)»;
   ревизия старше стенда — отказ без `--allow-older`;
   `DeviceAgent:CliVersion` пуст или равен CLI хоста; стенд уже на ревизии — `exit 0`.
   **Идущие ходы** — живые процессы CLI с `--output-format stream-json` (ходы container-пользователей
   тоже видны в таблице процессов хоста). Процесс живёт ровно ход плюс доживание фоновых агентов —
   ровно то, что оборвёт рестарт. Штатной HTTP-ручки нет: `api/turns/runs` отдаёт только
   завершённые ходы, `api/chats` — только чаты вызывающего, `activeTurns` есть лишь в ответе
   `POST api/deploy`, а подсистема `deploy` на площадке выключена (`404`).
2. **Объявление** — см. «Окно».
3. **Бэкап.** `dotnet ClaudeHomeServer.dll --backup` текущей сборки от `ccs` — архив в
   `Backup:Path` (`/srv/ccs-backup/data`, секреты — в `SecretsPath`); нет свежего архива — стоп.
   **Offsite условный:** есть `offsite-backup.sh` рядом со скриптом — вызывается и обязан пройти;
   нет — предупреждение в лог. **Offsite включится, когда закроется Р13.** Плюс
   `switch-release.sh` перед остановкой снимает свой снимок data (`--snapshot`).
4. **Сборка** в `/opt/ccs/build`, **не** в `/opt/ccs/staging`: на площадке там лежит
   git-чекаут, а `publish-linux.sh` делает в `PUBLISH_DIR` `rsync --delete` и снёс бы его.
   `checkout -B master <ревизия>` — в `build-id.txt` `ref=master`; сверяются `sha`, `ref`,
   `dirty=False`; строка `warning:` в логе сборки (агент не собрался) — стоп.
   `appsettings.Production.json` удаляется из сборки до переключения (грабля «Первый старт»:
   иначе Kestrel уходит на 443) — открытый пункт № 5 «Первого старта» закрыт.
5. **Образ песочницы** `claude-sandbox:<ревизия>` (`--target sandbox --build-arg APP_UID=$(id -u ccs)`)
   — кандидат. `switch-release.sh` переводит на него `latest` после остановки сервиса, прежний
   держит тегом `claude-sandbox:rollback` и возвращает при откате; контейнер `cc-sandbox` сносит,
   `SandboxManager` поднимает новый первым container-ходом. После успеха — ротация: держим
   `latest`, `rollback` и 3 последних тега ревизий.
6. **Агент.** Релиз собирается тем же прогоном `publish-linux.sh` в
   `/opt/ccs/agent-releases/1.<rev-list --count>.0`; указатель `agent-release.json` в сборке
   обязан совпасть с этой версией — правило «версия агента = версия сервера» проверяется до
   переключения, а раздача `/agent/manifest.json` — в смоуке (открытый пункт № 2 агента закрыт).
7. **Переключение** — `switch-release.sh` с `HEALTH_URL=http://127.0.0.1:5000/api/health`
   (**дефолт скрипта `http://127.0.0.1/api/health` здесь неверен**: Kestrel площадки — `:5000`),
   health-гейт 18 × 5 с, автооткат при провале. Затем сверка `X-Build`: новый, отличный от прежнего
   и равный первой строке `build-id.txt`.
8. **Смоук** (полный чек-лист — Р16): `/api/health` = 204 на `:5000` и через Caddy; `build-id`
   = ревизия/`master`/`False`; нет `appsettings.Production.json`; агент `want = pointer = served`;
   `claude-sandbox:latest` = кандидат; `cc-sandbox` снесён или уже на новом образе; Dify
   `/console/api/setup` = 200; DS `/healthcheck` = 200; `JWT_SECRET` DS = `OnlyOffice:JwtSecret`
   продукта (хешами); падений в журнале `ccs` с начала обновления — 0.

Ручной откат после удачного обновления (например, по итогам Р16): `/opt/ccs/releases/<метка>` —
снимок прежней сборки (держатся 5), `claude-sandbox:rollback` — прежний образ:

```bash
sudo -u ccs XDG_RUNTIME_DIR=/run/user/1000 systemctl --user stop ccs
rsync -a --delete --exclude appsettings.Local.json /opt/ccs/releases/<метка>/ /opt/ccs/app/
docker tag claude-sandbox:rollback claude-sandbox:latest && docker rm -f cc-sandbox
sudo -u ccs XDG_RUNTIME_DIR=/run/user/1000 systemctl --user start ccs   # /api/health = 204
```

### Обновление Dify и OnlyOffice

Тем же окном, **после продукта** (скрипт отказывает, пока продукт не отвечает `204`, и
берёт тот же лок `/run/lock/ccs-update.lock`). Новые теги — правкой
[`dify-compose.yml`](dify-compose.yml) / [`onlyoffice-compose.yml`](onlyoffice-compose.yml)
коммитом в `master` (правила выбора тегов — «Dify» и «OnlyOffice» → «Обновление»):

```bash
scp $K deploy/selectel/dify-compose.yml deploy/selectel/onlyoffice-compose.yml root@87.228.24.16:/root/ccs-update/
ssh $K root@87.228.24.16 '/root/ccs-update/update-services.sh dify /root/ccs-update/dify-compose.yml'
ssh $K root@87.228.24.16 '/root/ccs-update/update-services.sh onlyoffice /root/ccs-update/onlyoffice-compose.yml'
```

Скрипт: теги только фиксированные (без тега и `latest` — отказ) → `pull` до простоя → `stop` →
архив `/srv/ccs-backup/<сервис>-<метка>.tar.gz` и копия `.env` в `/srv/ccs-backup/secrets` →
новый compose (прежний — `<файл>.prev-<метка>`) → `up -d` → health (Dify — до 10 мин: миграции
при старте `api`) → `.env` не изменился (sha256), у DS `JWT_SECRET` = `OnlyOffice:JwtSecret`
продукта. Провал — откат: прежний compose, данные из архива, `up -d`, алерт. `SECRET_KEY` Dify и
`JWT_SECRET` DS не трогаются никогда. Поиск по знаниям и открытие документа — руками после
(Р16, «Первый старт» → проверка Р34).

### ОС

`unattended-upgrades` — **только security, без автоперезагрузки**: файл
[`52ccs-unattended-upgrades`](52ccs-unattended-upgrades) очищает штатный `Allowed-Origins` и
оставляет `-security` (и ESM security). Обычные `-updates`, Docker и Caddy обновляются руками в
окне: рестарт `docker.service` посреди дня уронил бы Dify, DS и `cc-sandbox`. `needrestart` на
ВМ не установлен — службы сам никто не перезапускает.

```bash
install -m 644 -o root -g root /root/52ccs-unattended-upgrades /etc/apt/apt.conf.d/
unattended-upgrade --dry-run -d 2>&1 | grep 'Allowed origins'   # только *-security
systemctl is-enabled unattended-upgrades                         # enabled
```

В окне: `apt list --upgradable`; `apt-get upgrade` (Docker — с последующей проверкой Dify, DS и
первого container-хода); есть `/var/run/reboot-required` — перезагрузка в окне и смоук Р16 после неё.

### CLI хоста и пин агента

`ClaudeCliUpdateWatcher` раз в сутки сверяет CLI хоста с npm `latest` и **только уведомляет**
админов: автоустановка — `ClaudeCliUpdate:AutoUpdate`, по умолчанию `false`, на площадке не
задана (состояние на 2026-12-10: хост `2.1.337`, `latest` `2.1.341`, уведомление отправлено).
С пустым `DeviceAgent:CliVersion` это совместимо: устройства требуют версию хоста
(`DeviceHarnessPolicy`: пин, иначе `claude --version` хоста). **Не включать `AutoUpdate` на
площадке:** `claude install` ходит в `downloads.claude.ai` (с ВМ — 403), установка упадёт и
пометит версию битой; а при заданном пине автообновление хоста оставило бы устройства на старой
версии. Выключение, если кто-то включил: `ClaudeCliUpdate:AutoUpdate=false` в
`appsettings.Local.json` и рестарт. Пин задаётся только в аварии и тогда двигается руками
вместе с CLI хоста — `update.sh` откажет, если пин разошёлся с хостом.

Образ песочницы ставит CLI из npm без пина, поэтому после пересборки в образе может быть версия
новее хоста. Ходы при этом идут на версии хоста: `Sandbox:UseHostCli` монтирует каталог версий
хоста в контейнер, npm-копия образа — запасной путь («Песочница» → «Версия CLI»).

### Учения

2026-12-10, стенд `cbc84d73` (A) → `master` `78719cc1c` (B), bundle `^cbc84d734 master`, скрипты —
из `/root/ccs-update/`. Ход для c4 — REST `POST /api/sessions/{id}/messages` (`wait: none`) от
`admin`; для c3 — от `rr-qa-container`; тестовые чаты удалены.

| Критерий | Действие | Факт |
|---|---|---|
| c4 ход идёт | ход `admin` (эссе без инструментов) запущен в 15:25:29, сразу `update.sh --no-detach … master` | `ОТКАЗ: идут ходы` на шаге 1 до сборки, **exit 2**; `X-Build` `20261210-135020` не изменился; ход дошёл: `Процесс CLI завершился … exit=0` в 15:26:58, статус `finished` |
| c2 откат | `UPDATE_DRILL_HEALTH_URL=http://127.0.0.1:5999/api/health update.sh --bundle … master` (отдельным юнитом) | бэкап, сборка 7 мин, образ, агент — ок; гейт 18 × 5 с провален, автооткат, **exit 1**; `X-Build` = `20261210-135020` (прежний); `claude-sandbox:latest` = `sha256:196690875c2b…` (прежний); `[UPDATE] … health-гейт на 78719cc1c провален, выполнен автооткат` в `alerts.log` и `journalctl -t ccs-update`; `ccs` `active`, `NRestarts=0` |
| c1 обновление | `update.sh --bundle … master` | **exit 0** за 7 мин; архив `ccs-5c9aceb5-20261210-154103.zip` в `/srv/ccs-backup/data` в 15:41:03, рестарт — 15:48:10; `X-Build` `20261210-135020` → `20261210-154726`; `/agent/manifest.json` снаружи `.version` = `1.13691.0` = `1.$(rev-list --count 78719cc1c).0`; смоук 11/11 |
| c3 песочница | ход `rr-qa-container` после обновления | `cc-sandbox` поднят ходом: `docker inspect -f '{{.Image}}' cc-sandbox` = `claude-sandbox:latest` = `sha256:72331ecb…`; `docker exec cc-sandbox git ls-remote https://github.com/octocat/Hello-World HEAD` — exit 0 |
| c5 | `shellcheck` обоих скриптов; `52ccs-unattended-upgrades` на ВМ | 0 находок (всех уровней); `unattended-upgrade --dry-run`: `Allowed origins are: o=Ubuntu,a=resolute-security, …apps-security, …infra-security`; `is-enabled` = `enabled`; `Automatic-Reboot "false"` — в `52ccs-…` |
| c6 сервисы | `update-services.sh onlyoffice` и `dify` с compose из `master` | **Новых тегов у апстрима нет** (Dify `1.20.0` и DS `10.0.0.1` — последние на 2026-12-10), поэтому учения — регламент на тех же тегах; у Dify при этом сменился сам compose (из `master`: обязательный `INIT_PASSWORD`). DS: архив до старта, `/healthcheck` 200 через 5 с, exit 0. Dify: `pull`, архив 39 МБ (15:56:33) до старта, `/console/api/setup` 200 через 74 с, все 9 контейнеров подняты, exit 0; смысловой поиск Knowledge API (`semantic_search`) — 2 записи. Открытие документа в браузере — Р16. Смена версии — первым же новым релизом |
| c7 | после обновления DS | `sha256(JWT_SECRET в onlyoffice-ds)` = `sha256(OnlyOffice:JwtSecret)` |

Найдено на учениях:

- **DS после `stop` → `up -d` тем же контейнером** отвечал `502` больше 5 минут; скрипт ушёл в
  откат (`down` + `up -d` новым контейнером — `200` за 5 с, алерт пришёл — путь отката проверен
  вживую). Исправлено: новый compose поднимается `up -d --force-recreate`, повтор — exit 0.
- **Учения c2 неверным `HEALTH_URL`** роняют и гейт отката: `switch-release.sh` пишет «прод НЕ
  ПОДНЯЛСЯ», хотя прод отвечает. Сверка — по `X-Build` в строке `switch-release.sh: код 1; X-Build …`
  и по алерту, где указан фактический `X-Build`.
- **Счёт ходов по `ps | awk`** находил сам `awk` (шаблон в его аргументах) — шаблон
  `--output-format[ ]stream-json`; в покое счётчик — 0.
- Вход `POST /api/auth/login` под rate-limit: опрос статуса хода частыми входами получает отказ.
- **Ревизия старше стенда проходила с одним предупреждением**: учение «ветка фичи» на `4dfd4b17f`
  (она уже влита в `master`) запустило сборку старого кода; прогон погашен на шаге сборки, прод не
  тронут, чекаут возвращён на `78719cc1c`. Исправлено: такая ревизия — только с `--allow-older`.

Отказ по ветке фичи (коммит вне `master`, сделан на ВМ `git commit-tree` без правки дерева):
`ОТКАЗ: 78b12105f… не входит в master 78719cc1c — стенд собирается только из master (решение
08.12)`, `exit 2`, `X-Build` и чекаут не изменились.

## Решения заказчика

Вопросы из разреза `2f815b01` §6. Для модели, домена, сайзинга, обновлений и git
TBD недопустим: пока они открыты, Р1 не закрыт.

| # | Вопрос | Ответ заказчика | Что от ответа зависит |
|---|---|---|---|
| 1 | Модель: подписки Claude через `setup-token`, API-ключ провайдера, отечественный провайдер или своя GPU; нужен ли egress-прокси до Anthropic из РФ | TBD | `ClaudeSubscriptions` / `LlmProviders`, `LlmGateway:AllowSubscriptions`, `Sandbox:Proxy`, прокси хоста (Р3, Р5) |
| 2 | Домен (или поддомен) и делегирование записи | TBD | `{DOMAIN}` в шаблоне, сертификат, A-запись (Р2, Р3) |
| 3 | 152-ФЗ и срок хранения бэкапов | TBD | выбор провайдера модели, Dify/память на ПДн, ротация архивов (Р13) |
| 4 | Число пользователей и параллельных ходов | TBD | размер ВМ, `MemoryMax` `ccs-agents.slice`, CPU песочницы (Р2, Р3) |
| 5 | Нужны ли общие проекты (`SharedProjects`, dark launch) | TBD | `SharedProjects:Enabled` и флаг `shared-projects` |
| 6 | Кто инициирует обновления: наш `deploy-linux.sh` по SSH или CI заказчика | TBD | регламент обновлений, доступ CI к ВМ (Р15) |
| 7 | Git: GitHub или GitLab, облако или self-hosted, HTTPS или SSH-remote, сервисный аккаунт или PAT на пользователя | TBD | путь А (Р8) или Б (Р9–Р10), egress 443/22, связность с self-hosted |
| 8 | ОС и прокси машин разработчиков, доступ к `downloads.claude.ai` | TBD | агент устройства (macOS не поддерживается), Р7, Р11 |
| 9 | Опции: медиа (шлюз к нашим локальным моделям — [«Медиа: подключение к шлюзу»](#медиа-подключение-к-шлюзу)), Dify, OnlyOffice, плагины, сферы, телеметрия | TBD (по умолчанию в шаблоне всё выключено) | `Subsystems:*`, `DynamicModules`, `Dify:*`, `Telemetry:*` |
| 10 | Бакет для offsite и кто держит архив секретов | TBD | `Backup:Path`/`SecretsPath`, выгрузка в объектное хранилище (Р13) |

## Конфиг

Единственное место машинного и секретов — `/opt/ccs/app/appsettings.Local.json`
(в репозиторий не едет: `.gitignore`).

**`appsettings.Production.json` на ВМ не выкладывается.** Это конфиг Windows-боя:
его секция `Kestrel` (`https://0.0.0.0:443` и сертификаты `C:\certs\...`) на Linux
роняет старт хоста. Если по какой-то причине он всё же оказался рядом — из него
вырезается секция `Kestrel` целиком (иначе та же ошибка «The endpoint Https is
missing the required 'Url' parameter» из ревью Р5). На ВМ едут только
`appsettings.json` → `appsettings.Local.json`: последний перекрывает всё, включая
эндпоинт `http://0.0.0.0:5000` из секции `Kestrel`.

### Как получить

```bash
install -o ccs -g ccs -m 600 deploy/selectel/appsettings.Local.rr.example.json \
  /opt/ccs/app/appsettings.Local.json
nano /opt/ccs/app/appsettings.Local.json   # замена плейсхолдеров и секретов
```

Права 600 — не перестраховка: в файле живут секреты (ключи LLM-провайдеров,
токены подписок Claude), читать его должен только ОС-пользователь ccs, от которого работает сервер.

### Опциональные значения

Плейсхолдер-значения у опциональных полей (`Sandbox:Proxy`, `DeviceAgent:CliVersion`,
`LlmProviders.glm.ApiKey`) в шаблоне не используются — там пустые строки: плейсхолдер
уехал бы в рантайм как значение. Заполнять их только при необходимости:
- `Sandbox:Proxy` — egress-прокси песочницы; пусто — прямой выход.
- `DeviceAgent:CliVersion` — пин версии claude CLI для устройств; пусто — за версией хоста.
- `LlmProviders.glm.ApiKey` — API-ключ (вариант Б модели); пусто = провайдер выключен.

### Плейсхолдеры

| Плейсхолдер | Что вписать |
|---|---|
| `{DOMAIN}` | домен инсталляции — `AllowedHosts`, `Cors:AllowedOrigins` и `OnlyOffice:AllowedCallbackHosts` |
| `{CLAUDE_OAUTH_TOKEN}` | токен от `claude setup-token` (вариант А) — в реальной записи пул ClaudeSubscriptions |
| `{DIFY_API_KEY}` | dataset-ключ Knowledge API — генерится в консоли Dify (Knowledge → API) **после первого старта** Dify (Р17, п.2); формат `dataset-...`, не путать с flask-секретом `SECRET_KEY` из `.env` compose Dify — с ним Knowledge API вернёт 401 |
| `{DIFY_NAMESPACE}` | **`rr`** — неймспейс контура RR на Dify (Р17, раздел «Dify» → «Неймспейс»); пустой на общем Dify смешал бы контуры. Ключ для `{DIFY_API_KEY}` лежит на ВМ в `/root/rr-dify-knowledge-key` |
| `{ONLYOFFICE_JWT_SECRET}` | секрет OnlyOffice DS — совпадает с `JWT_SECRET` контейнера DS (Р18/Р19); при JWT_ENABLED=true пустой или незаменённый плейсхолдер = редактор не откроется |
| `{FAL_API_KEY}` | ключ fal.ai площадки — `Fal:ApiKey`, общий у редакторов звука, видео и картинок (раздел «Редакторы звука и видео»). Ключа нет — пустая строка, не плейсхолдер |
| `{OPENCODE_API_KEY}` | персональный ключ OpenCode Console (`oc_sk_…`) с правом **Models: Request** — провайдер площадки `LlmProviders.opencode` (Р27б, раздел «FreeLLMAPI» → «Переход на OpenCode Go»). На ВМ — `/root/rr-opencode-key.txt` (root 600) |

Оба варианта модели (`ClaudeSubscriptions` — подписки, `LlmProviders` — API-ключ провайдера)
лежат в шаблоне комментарием `#comment`; выбор — Р1, п.1.
`LlmGateway:Enabled=true` и `LlmGateway:Egress:Enabled=true` обязательны для локальных проектов (ADR-016).

### host.docker.internal на Linux

`Sandbox:McpApiUrl`, `AllowedHosts` и `OnlyOffice:BackendUrl` в шаблоне используют
`host.docker.internal`. На Linux-Docker этот адрес **не резолвится по умолчанию** —
контейнер песочницы запускается с `--add-host=host.docker.internal:host-gateway`
(в compose — `extra_hosts`), требование внесено в шаг Р4; контейнер OnlyOffice DS —
с `extra_hosts: host.docker.internal:host-gateway` (Р18). Без него контейнер песочницы не увидит
бэкенд, и ходы container-пользователей упадут на MCP-вызовах; без него DS не дотянется
до бэкенда по `OnlyOffice:BackendUrl`, и callback сохранения не дойдёт.

### Где лежат секреты

- Ключи LLM-провайдеров, токены подписок Claude, ключ Dify — **только** в
  `appsettings.Local.json`; отслеживаемые `appsettings*.json` секретов не содержат.
- Секреты инстанса (`jwt-secret.txt`, `vapid-keys.json`, `module-keys.json`,
  `mcp-secrets.json`, `plugin-secrets.json`) сервер генерирует сам в `data/`
  (каталог `DataPath` — `/srv/ccs/data`) при первом старте.
  Их резервная копия — отдельный архив `ccs-secrets-*.zip` в `Backup:SecretsPath`
  (`/srv/ccs-backup/secrets`).
- Архивы `data/` — в `Backup:Path` (`/srv/ccs-backup/data`). Оба каталога бэкапа —
  на отдельном томе от `DataPath`, лучше — бакет объектного хранилища Selectel (Р13):
  на той же ВМ они погибнут вместе с ней.
- `.credentials.json` профилей claude (`data/claude-profiles/`) в бэкапы не попадают никогда.
- Пароль первого админа печатается в лог **один раз** при первом старте (Р6) — перехватить его
  из `docker logs`/`journalctl`, потом сменить в профиле.

### Что выключено в шаблоне

`Subsystems: deploy, video, yandex, tts, images, backgrounds, plugins — Enabled=false`;
`DynamicModules:3` (imageeditor) — `Enabled=false`;
`LocalMedia`, `PowerControl`, `RemoteCommands`, Telemetry (бэкенды и алерты),
`Forgejo` — выключены; `WebDav:NtlmUserFile` пустой (только Basic по HTTPS);
`Desktop:AllowSameHostPairing=false` — отладочная дыра в бою не нужна.

**Включены** (Р5-д, плейсхолдеры заменить при установке): Dify (базы знаний —
`Dify:ApiUrl/ApiKey/Namespace`, `Subsystems:knowledge:Enabled=true` — явно;
`Dify:IndexingTechnique=high_quality` — смысловой поиск через эмбеддер `ccs-embeddings`,
раздел «Dify» → «Эмбеддинги») и OnlyOffice
(редактор документов — `ServerUrl` loopback `:8090`, `BackendUrl` — docker-мост
`host.docker.internal`, как проверяет критерий приёмки Р18; `JwtSecret` — тот же секрет,
что `JWT_SECRET` контейнера DS); редакторы звука и видео — `DynamicModules` 5/6
(`audioeditor`, `videoeditor`) с ключом `Fal:ApiKey`, раздел «Редакторы звука и видео».

### Проверка шаблона

Шаблон стережёт тест `SelectelLocalTemplateTests`
(`backend/ClaudeHomeServer.Tests/Deploy/`): парсинг, каждый ключ жив в
`appsettings.json`/`appsettings.Production.json` или у известных опций кода,
индексы `DynamicModules` совпадают с `Key` модулей, машинных значений нет,
`Dify:IndexingTechnique=high_quality`, юнит эмбеддера публикует порт только на `127.0.0.1`,
образ по digest, лимит памяти явный. Compose-файлы площадки (`*-compose.yml`) стережёт
`SelectelComposeGuardTests` там же: порты только на `127.0.0.1`, образы с тегом версии
(не `latest`), каждая переменная — обязательная `${VAR:?}`, кроме путей `*_DATA_DIR`.
