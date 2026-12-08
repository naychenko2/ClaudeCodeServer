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
| 5000/tcp | **закрыт** (default deny) | бэкенд Kestrel, только локально за прокси | журнал ВМ: `UFW BLOCK SRC=185.10.130.23 … DPT=5000` |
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
| 4 | Egress до Anthropic (`api.anthropic.com`, `downloads.claude.ai` — 403 из региона) | заказчик (решение по модели/прокси) | ждём п.1 «Решений заказчика» |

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
| [`ccs-agents.slice.d/50-memory-limits.conf`](ccs-agents.slice.d/50-memory-limits.conf) | `MemoryMax=16G` под эту ВМ, расчёт — ниже |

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

| Потребитель | Объём |
|---|---|
| RAM ВМ (`free -b`: 33 649 414 144 B), swap нет | 31 GiB |
| `ccs.service` (бэкенд) | −3 GiB |
| песочница `cc-sandbox` (Docker, вне slice) | −4 GiB |
| OnlyOffice DS (Docker, вне slice) | −3 GiB |
| система, journald, Caddy, файловый кэш (~10 %) | −3 GiB |
| **остаток на `ccs-agents.slice`** | ~18 GiB |
| `MemoryMax` | **16G** (`17179869184`) |

`MemoryHigh` не ставится (`infinity`). Подкачки нет, поэтому потолок — единственная
защита от глобального OOM. Сменился размер ВМ или состав соседей (Dify, медиа) —
пересчитать. Per-scope лимит `Execution:Isolation` (Р5) — не выше 16G.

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
Пути `/hubs/*`, `/api/devices/exec`, `/gw/t/*` идут без буферизации (`flush_interval -1`)
и без сжатия, таймауты до бэкенда — 24 ч, WebSocket при перезагрузке конфига живут до 1 ч.
Kestrel — только `http://127.0.0.1:5000` (Р5).

Сертификат Let's Encrypt (`CN = 87.228.24.16.sslip.io`, издатель `YE1`) выпущен
2026-12-08, до первого старта бэкенда ответ — 502. Сразу после выпуска пошли сканеры
по CT-логу (`/.git/HEAD`, `/secrets.json`): адрес публичный с первой минуты.

### Проверка

```bash
systemctl --user -M ccs@ show ccs-agents.slice -p MemoryMax -p MemoryHigh   # 17179869184 / infinity
loginctl show-user ccs -p Linger                                            # Linger=yes
systemctl --user -M ccs@ is-enabled ccs                                     # enabled
caddy validate --config /etc/caddy/Caddyfile                                # Valid configuration
curl -sS -o /dev/null -w '%{http_code}\n' https://87.228.24.16.sslip.io/    # 502 до старта, TLS без -k
```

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
| 9 | Опции: медиа, Dify, OnlyOffice, плагины, сферы, телеметрия | TBD (по умолчанию в шаблоне всё выключено) | `Subsystems:*`, `DynamicModules`, `Dify:*`, `Telemetry:*` |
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
| `{DIFY_API_KEY}` | ключ API Dify инсталляции — задаётся секретом compose Dify (`DIFY_SECRET_KEY`, Р17) |
| `{DIFY_NAMESPACE}` | непустой неймспейс контура RR на Dify, например `rr` (Р17); пустой на общем Dify смешал бы контуры |
| `{ONLYOFFICE_JWT_SECRET}` | секрет OnlyOffice DS — совпадает с `JWT_SECRET` контейнера DS (Р18/Р19); при JWT_ENABLED=true пустой или незаменённый плейсхолдер = редактор не откроется |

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
  (= `DataPath`) при первом старте.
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
`DynamicModules` 3/5/6 (imageeditor, audioeditor, videoeditor) — `Enabled=false`;
`LocalMedia`, `PowerControl`, `RemoteCommands`, Telemetry (бэкенды и алерты),
`Forgejo` — выключены; `WebDav:NtlmUserFile` пустой (только Basic по HTTPS);
`Desktop:AllowSameHostPairing=false` — отладочная дыра в бою не нужна.

**Включены** (Р5-д, плейсхолдеры заменить при установке): Dify (базы знаний —
`Dify:ApiUrl/ApiKey/Namespace`, `Subsystems:knowledge:Enabled=true` — явно) и OnlyOffice
(редактор документов — `ServerUrl` loopback `:8090`, `BackendUrl` — docker-мост
`host.docker.internal`, как проверяет критерий приёмки Р18; `JwtSecret` — тот же секрет,
что `JWT_SECRET` контейнера DS).

### Проверка шаблона

Шаблон стережёт тест `SelectelLocalTemplateTests`
(`backend/ClaudeHomeServer.Tests/Deploy/`): парсинг, каждый ключ жив в
`appsettings.json`/`appsettings.Production.json` или у известных опций кода,
индексы `DynamicModules` совпадают с `Key` модулей, машинных значений нет.
