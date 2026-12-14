# ХАРН — аудит исходящих соединений: OpenCode V2 (H4A + H4B)

Продолжение аудита H4A (задача 548d36b7, критерий c4 — «блокер, не ноль») по процедуре §3–4
заметки «ХАРН — аудит исходящих соединений и работа Qwen Code без входа в Claude». Шаг H4B
(задача 98e7b5b5) добавил контрольную плоскость (права, формы, switchModel, steer/queue,
сжатие, восстановление разрыва) — каждый её операция порождает соединение, поэтому аудит
продлён на их назначения.

**Статус живых замеров: НЕ ВЫПОЛНЕНЫ.** Артефакт OpenCode 2.5.1 доступен на стенде с H6A
(паспорт `docs/operations/harness-stand.md` §2.1; V1 1.19.6 — не доказательство), живые
прогоны не выполнялись; выделенный ресурс модели закрыт решением Андрея 14.12.2026 (локальная
модель разрешена, отдельный ресурс не требуется — паспорт §3, решение-2). Живые трассы
DNS/TCP/UDP (основной процесс, потомки, попытки и фактические соединения отдельно) — зона
H6M/H6R; по правилу §3–4 «неизвестное или заблокированный прогон не засчитывать» —
**0 незаявленных внешних соединений НЕ подтверждено**. Ниже — только статический разбор
назначений из кода и конфигурации; каждый пункт с доказательством `файл:строка` или тестом.
Замеры — живым прогоном (H6M/H6R).

## 1. Назначения соединения (статика, тег v2.5.1)

Единственная точка запуска — `opencode serve` через среду `IProcessLauncher` (инвариант H2E:
запасного старта на хосте у пилота нет; `OpenCodeProcess.StartAsync` — отказ «ILauncherFactory»
без ланчера). Окружение собирается С НУЛЯ по allow-list (`OpenCodeProcess.BuildEnv`),
унаследованное снимается целиком (`OpenCodeProcess.BuildClearEnv`: 23 ключа
`LlmProviderRegistry.ProviderEnvKeys` + `NODE_OPTIONS`, прокси хоста, `OPENCODE_CONFIG*`,
`CLAUDE_CODE_OAUTH_TOKEN`, `OPENCODE_SERVER_PASSWORD`, `OPENCODE_CLAUDE_PATH`).

| # | Назначение | Адрес | Кто инициатор | Источник |
|---|------------|-------|---------------|----------|
| 1 | API-сервер пилота | `http://127.0.0.1:{зарезервированный порт}` | CCS → сервер | `OpenCodeProcess` ctor (Port, ApiBaseUrl), args `serve --hostname 127.0.0.1` |
| 2 | Событийный поток `/api/event`, durable-журнал `/api/experimental/session/{sid}/log` | тот же loopback | CCS → сервер | `OpenCodeEvents.ReaderLoopAsync`, `OpenCodeRecovery.ReplayDurableLogAsync` |
| 3 | Контрольная плоскость H4B (права/формы/модель/inbox/compact/сверка) | тот же loopback | CCS → сервер | `OpenCodeControl` (маршруты `OpenCodeContract`) |
| 4 | Шлюз LLM `/gw` (нативный anthropic-совместимый провайдер `ccs-gw`) | `LlmGatewayApiUrl + /gw/t/{turnId}/llm` — адрес CCS | сервер → CCS | `OpenCodeProcess.BuildConfigJson` (providers.settings.baseURL, headers X-Turn-Token) |
| 5 | MCP-серверы scope'а | адреса из `OpenCodeProcessOptions.McpServers` (по области чат×владелец) | сервер → MCP | `BuildConfigJson` (mcp.servers, `codemode:false` ЯВНО) |

Прочие внешние назначения — ЗАКРЫТЫ конфигурацией запуска (статически, `BuildEnv`):
`OPENCODE_DISABLE_MODELS_FETCH=1` (каталог моделей), `OPENCODE_DISABLE_FILEWATCHER=1`,
`OPENCODE_DISABLE_FFF=1`, `OPENCODE_DISABLE_CLAUDE_CODE=1` + `..._SKILLS=1` + `..._PROMPT=1`
(вход и скиллы Claude Code), `OPENCODE_DISABLE_PROJECT_CONFIG=1` (обнаружение проектных
конфигов), `NO_PROXY=*` (прокси-обходов нет). Провайдер один — `ccs-gw` через шлюз: учётные
данные подставляет CCS, ключи провайдера пилоту не выдаются (ClearEnv-снимает унаследованное),
подписка OpenCode Go не используется (`AllowSubscriptions=false` в маршруте шлюза — тесты
H4A). Облачная авторизация для служебных операций не требуется: авторизация API — Basic-пароль
scope'а (локальный секрет, `NewScopeSecret`), вход в Claude/Qwen Cloud конфигурации нет.

H4B-специфичное (новые соединения НЕ появились): все операции контрольной плоскости адресуют
тот же loopback-сервер родной сессии (`OpenCodeContract.PermissionReplyPath/SessionModelPath/
SessionCompactPath/SessionLogPath/...` — все на `SessionsPath`/`/api/experimental`);
`codemode:false` в MCP-секции — тулзы ПРЯМЫЕ, Code Mode VM (скрытый контур исполнения,
дефолт тега `true`) пилоту выключён на входе; interrupt без `resume=true` — остановка не
возобновляет steer-хвост (без «продолжений» соединения); 404 при восстановлении сессию НЕ
пересоздаёт (ноль новых постановок к «потерянной» сессии).

## 2. Таблица по §4 (версия / настройки / сценарий / процесс / назначение / попытка-успех /
категории данных / доказательство)

Версия во всех строках: **OpenCode V2 2.5.1** (точное совпадение проверяется до отправки —
`OpenCodeProcess.WaitForReadyAsync`, расхождение — отказ). Настройки: Конфиг по умолчанию
пилота = scope-конфиг `BuildConfigJson` (провайдер ccs-gw через /gw, MCP-секция по scope);
«документированный приватный режим» тега отдельным пресетом не подключался — все отключения
(fetch/watcher/FFF/Claude-код/проектные конфиги, NO_PROXY) зашиты в env запуска и действуют
всегда. Режимы **local и container идентичны по сети**: запускающая среда — `IProcessLauncher`
(ProcessSpec: cwd, env с нуля, Track), драйвер лишь исполняет спецификацию; назначения
строк 1–5 таблицы от драйвера не зависят (адрес loopback-сервера и /gw задаёт адаптер,
маппинг путей — за запускной средой, H2E).

| Сценарий (§3) | Процесс | Назначение | Попытка/успех (live) | Категории данных (только имена полей/классы) | Доказательство |
|---|---|---|---|---|---|
| Холодный запуск | `opencode serve` (дочерний, Track=true) | loopback:порт (готовность /api/info, auth-проба) | не замерено — БЛОКЕР | версия, pid, адреса (метаданные сервера) | `OpenCodeProcess.cs` WaitForReadyAsync/ProbeAuthAsync; тесты H4A ЧужаяВерсия/НезамкнутыйАдрес |
| Простой | сервер, SSE-поток | loopback /api/event (удержание) | не замерено | нет данных хода | `OpenCodeEvents.ReaderLoopAsync` |
| Запрос (ход) | сервер → шлюз /gw | /gw/t/{turnId}/llm | на двойнике: попытка=запись, успех=терминал; live — не замерено | id хода, модель, текст хода (не обезличивалось бы на стенде — только имена полей) | `BuildConfigJson`; тесты H4A/H4B (прогон OpenCodeControl*) |
| MCP | сервер → MCP scope'а | mcp.servers (адрес вызывающего) | на двойнике: конфиг-проверка; live — не замерено | токен владельца в заголовках (класс: служебный идентификатор) | `BuildConfigJson` (codemode:false); тест КонфигScopeАдресШлюзаТокенИMcpПоScopeУ |
| Skills | — | отключено env | н/п | — | `BuildEnv` (DISABLE_CLAUDE_CODE_SKILLS/PROJECT_CONFIG=1) |
| Субагент | — | не подключён (SupportsAgents=false) | н/п | — | `OpenCodeSession.Capabilities`; тест НеподдерживаемоеОтключеноСДоказательством |
| Сжатие | сервер (wake) → /gw | loopback /compact + /gw | на двойнике: запись Compacts + durable compaction.*; live — не замерено | модель сжатия, счётчики токенов (классы метаданных) | `OpenCodeControl.CompactAsync`; тесты СжатиеКонтрольныеФакты…/СжатиеИзПростоя… |
| Ошибка | сервер | отчётов об ошибках/телеметрии не заявлено и не подтверждено | не замерено — не засчитывается | — | статика: в env/конфиге ключей telemetry нет; live-блок |
| Завершение/возобновление | сервер | loopback /interrupt, /log?after= | на двойнике: Interrupts-запись + восстановление без дублей; live — не замерено | seq журнала, события хода | `OpenCodeContract.SessionInterruptPath/SessionLogPath`; тесты ОстановкаВТрёхФазах…/РазрывЖурналВосполняетБезДублей |
| H4B: права (once/reject) | CCS → сервер | loopback /permission/{id}/reply | на двойнике: PermissionReplies-запись | id запроса, decision | `OpenCodeControl.ReplyPermissionAsync`; тест СогласиеОдинРаз… |
| H4B: формы (ответ/отмена) | CCS → сервер | loopback /form/{id}/reply, DELETE /form/{id} | на двойнике: FormAnswers/FormCancels | id формы, ответы (поле question) | `OpenCodeControl.ReplyFormAsync/CancelFormAsync`; тест ВопросИОтменаРаздельныеОперации |
| H4B: switchModel | CCS → сервер | loopback /model | на двойнике: ModelSwitches | id модели, providerID | `OpenCodeControl.SwitchModelAsync/ParseModelRef`; тест SwitchModelСвояМодельИЧужойПровайдерОтказ |
| H4B: steer/queue (уточнение) | CCS → сервер | loopback /prompt (resume:false, delivery) | на двойнике: Prompts-запись + inbox-эхо | текст уточнения | `OpenCodeControl.SteerAsync`; тест SteerЧерезInboxЭхоИОчередьСледующегоХода |
| H4B: RecoveryRace (неизвестный исход) | CCS → сервер | loopback /prompt + /message/{id} (сверка) | на двойнике: один POST, ноль повторов | id сообщения | `OpenCodeControl.SubmitPromptAsync/MessageExistsAsync`; тесты RecoveryRace…/ПостановкаНеСостоялась…/СверкаНедоступная… |

Попытки и успехи разделены: на двойнике каждая попытка запроса записана (очереди
FakeOpenCodeControlServer: Prompts/Interrupts/ModelSwitches/Compacts/PermissionReplies/
FormAnswers/FormCancels/MessageGets) и сверяется отдельно от исхода; для живого прогона
раздельных трасс DNS и TCP/UDP (основной процесс и потомки) пока нет — см. статус.

## 3. Вердикт

- **Статически**: внешних назначений, помимо loopback-сервера, /gw-шлюза CCS и MCP-адресов
  scope'а у пилота нет; каталог/обновления/скиллы/Claude-вход/проектные конфиги отключены
  env'ом запуска; облачная авторизация служебных операций не требуется (Basic scope'а +
  токен хода /gw). Незаявленных НАЗНАЧЕНИЙ в коде H4A+H4B не найдено.
- **Живое «0 незаявленных внешних соединений» — НЕ подтверждено**: прогон заблокирован
  (нет артефакта 2.5.1, сеть запрещена). По §3–4 такой прогон не засчитывается; нули в
  отчёт по замерам не выдумываются. Замеры — после допуска H2A (H5T/H6M).