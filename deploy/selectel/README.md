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
| A-запись на IP ВМ | ставит Р2 | после выдачи IP |

Требование к домену: публичный сертификат (канал агента устройства — только HTTPS,
без пининга, системные CA), поэтому домен должен резолвиться публично.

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
| `{DOMAIN}` | домен инсталляции — `AllowedHosts` и `Cors:AllowedOrigins` |
| `{CLAUDE_OAUTH_TOKEN}` | токен от `claude setup-token` (вариант А) — в реальной записи пул ClaudeSubscriptions |

Оба варианта модели (`ClaudeSubscriptions` — подписки, `LlmProviders` — API-ключ провайдера)
лежат в шаблоне комментарием `#comment`; выбор — Р1, п.1.
`LlmGateway:Enabled=true` и `LlmGateway:Egress:Enabled=true` обязательны для локальных проектов (ADR-016).

### host.docker.internal на Linux

`Sandbox:McpApiUrl` и `AllowedHosts` в шаблоне используют `host.docker.internal`.
На Linux-Docker этот адрес **не резолвится по умолчанию** — контейнер песочницы
запускается с `--add-host=host.docker.internal:host-gateway` (в compose — `extra_hosts`).
Требование внесено в шаг Р4 (сборка образа песочницы). Без него контейнер песочницы не увидит
бэкенд, и ходы container-пользователей упадут на MCP-вызовах.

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
`Forgejo`, `Dify`, OnlyOffice — выключены или пустые; `WebDav:NtlmUserFile` пустой
(только Basic по HTTPS); `Desktop:AllowSameHostPairing=false` — отладочная дыра в бою не нужна.

### Проверка шаблона

Шаблон стережёт тест `SelectelLocalTemplateTests`
(`backend/ClaudeHomeServer.Tests/Deploy/`): парсинг, каждый ключ жив в
`appsettings.json`/`appsettings.Production.json` или у известных опций кода,
индексы `DynamicModules` совпадают с `Key` модулей, машинных значений нет.
