# Установка AI Home под Russia Running (Selectel)

Каталог `deploy/selectel/` — артефакты чистой установки AI Home для заказчика
Russia Running на ВМ Selectel (Linux). Порядок шагов — Р1–Р16 плана
«Развёртывание AI Home для Russia Running» (фича `b26af270`).

## Конфиг

Единственное место машинного и секретов — `/opt/ccs/app/appsettings.Local.json`
(в репозиторий не едет: `.gitignore`). Порядок загрузки:
`appsettings.json` → `appsettings.Production.json` → `appsettings.Local.json` —
последний перекрывает всё, включая Windows-эндпоинты Production (certs, 80/443, домен).

### Как получить

```bash
install -o ccs -g ccs -m 600 deploy/selectel/appsettings.Local.rr.example.json \
  /opt/ccs/app/appsettings.Local.json
nano /opt/ccs/app/appsettings.Local.json   # замена плейсхолдеров и секретов
```

Права 600 — не перестраховка: в файле живут секреты (ключи LLM-провайдеров,
токены подписок Claude), читать его должен только ОС-пользователь ccs, от которого работает сервер.

### Плейсхолдеры

| Плейсхолдер | Что вписать |
|---|---|
| `{DOMAIN}` | домен инсталляции — `AllowedHosts` и `Cors:AllowedOrigins` |
| `{LLM_KEY}` | API-ключ выбранного LLM-провайдера (вариант Б модели) |
| `{CLAUDE_OAUTH_TOKEN}` | токен от `claude setup-token` (вариант А) — в реальной записи пул ClaudeSubscriptions |
| `{CLI_VERSION}` | пин версии claude CLI, под которую собран образ песочницы |
| `{EGRESS_PROXY}` | адрес egress-прокси песочницы; пусто — прямой выход |

Оба варианта модели (`ClaudeSubscriptions` — подписки, `LlmProviders` — API-ключ провайдера)
лежат в шаблоне комментарием `#comment`; выбор — Р1, п.1.
`LlmGateway:Enabled=true` и `LlmGateway:Egress:Enabled=true` обязательны для локальных проектов (ADR-016).

### Где лежат секреты

- Ключи LLM-провайдеров, токены подписок Claude, ключ Dify — **только** в
  `appsettings.Local.json`; отслеживаемые `appsettings*.json` секретов не содержат.
- Секреты инстанса (`jwt-secret.txt`, `vapid-keys.json`, `module-keys.json`,
  `mcp-secrets.json`) сервер генерирует сам в `data/` (= `DataPath`) при первом старте.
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
