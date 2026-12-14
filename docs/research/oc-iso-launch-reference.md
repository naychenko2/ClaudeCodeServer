# OC-ISO · Эталонный argv и карта переменных (OC-1B)

> Шаг OC-1B эпика «OC-ISO — OpenCode V2 с изолированным Claude Agent» (`25d6beae`).
> Документ отвечает на два вопроса шага: **чем SDK запускает внутренний Claude** (точный
> argv по пяти видам запуска) и **какие переменные доходят до каждого процесса** (карта П4:
> хост-процессы / наружный контейнер / внутренний Claude). Это снимок **по коду**, а не
> прогон: контейнеры, CLI-ходы и обращения к модели не выполнялись (см. §6).
> Политика запуска (`SplitLaunchPolicy`) строится по этому документу в OC-1C; allow-списки
> в коде — там же, вне шага.

## 1. Источники и метод

| Артефакт | Версия | Источник | Идентификатор | Статус |
|---|---|---|---|---|
| OpenCode (тег) | `v2.5.1` | `https://github.com/sst/opencode.git`, тег `v2.5.1` | коммит `d98c6c183c72d0f9aa66108721b2a27c04936df2` | прочитано |
| Claude Agent SDK | `0.3.301` | закреплён тегом: `packages/core/package.json:98`, `:168`; `bun.lock:1200` | `@anthropic-ai/claude-agent-sdk@0.3.301`, sha512 `mAe4zIFR…83Q==` | прочитано (пакет из реестра npm, разбор `package/sdk.mjs`) |
| Claude Code | `2.1.345` | `/home/an/.local/share/claude/versions/2.1.345` (симлинк `~/.local/bin/claude`) | BuildID `559e71cb5d1f566d49366b11da2b22ce1c665ed9`, SHA256 `ae700e8e…39d6` (`docs/operations/harness-stand.md:31`) | `claude --version` / `claude --help` прочитаны |
| Спецификация провайдера | `v2.5.1` | тег, `specs/v2/claude-agent-provider.md` | — | прочитано целиком |

Метод: статическое чтение исходников тега и справки бинарника. Пути `packages/…` и
`specs/…` — от корня репозитория OpenCode на теге `v2.5.1`; пути `backend/…` — из ветки
ХАРН `feat/harness-pilots` (HEAD `347af5062`, дерево `ClaudeCodeServer-harnesses`), потому
что карта П4 опирается на её список ключей. Строка указана через `:`.

**Где живёт argv.** В теге OpenCode argv **не собирается**: тег передаёт SDK объект
`Options` (`packages/core/src/plugin/provider/claude-agent/claude/query-options.ts`) и вызывает
`query({ prompt, options })` (`packages/core/src/plugin/provider/claude-agent/claude/session.ts:29`). Строку процесса собирает сам SDK
0.3.301 — функция `initialize` в `package/sdk.mjs` (минифицирована; в документе цитируется
фрагмент, а не номер строки). Поэтому:

- строка таблицы с источником «`путь:строка`» означает: **значение опции задано в теге**,
  а перевод опции во флаг argv делает SDK закреплённой версии;
- строка с пометкой **«не подтверждено тегом»** означает: в теге нет даже опции — флаг
  ставит SDK безусловно, и его наличие подтверждено только кодом пакета SDK.

Часть конфигурации процесса вообще не едет argv: системный промпт, список инструментов
(SDK-MCP-сервер `opencode`), хуки `PreToolUse`/`PostToolUse` и `sdkMcpServers` SDK передаёт
первым управляющим сообщением `initialize` в stdin (`package/sdk.mjs`, ветка
`initialize`/`connectSdkMcpServer`). Отдельного флага `--system-prompt`/`--append-system-prompt`
в argv нет — см. §3.

## 2. Общая рамка argv

SDK 0.3.301 (`package/sdk.mjs`, `initialize`) собирает argv в таком порядке:

```
<claude> --output-format stream-json --verbose --input-format stream-json
  [--thinking=<mode>] [--thinking-display=<display>]
  [--effort=<level>] [--max-turns=<n>] [--max-budget-usd=<n>] [--task-budget=<n>]
  [--model=<model>] [--agent=<name>] [--betas=<list>] [--json-schema=<json>]
  [--debug-file=<path> | --debug]
  [--permission-prompt-tool=<tool>] [--permission-prompts=<target>] [--continue]
  [--resume=<id>] [--channels=<name>]
  [--allowedTools=<list>] [--disallowedTools=<list>] [--tools=<list>]
  [--mcp-config <json>] [--setting-sources=<list>] [--strict-mcp-config]
  [--permission-mode=<mode>] [--allow-dangerously-skip-permissions]
  [--fallback-model=<model>] [--include-hook-events] [--include-partial-messages]
  [--session-mirror] [--project-config-root=<dir>] [--add-dir=<dir> …]
  [--plugin-dir=<path> …] [--fork-session] [--resume-session-at=<id>]
  [--resume-drops-turn=<v>] [--session-id=<uuid>] [--no-session-persistence]
  [--managed-settings <json>] [--<extraArg>[ <value>]]
```

Факты, важные для политики:

- `--print`/`-p` в argv **не ставится**: режим задаёт `--input-format stream-json`
  вместе с `--output-format stream-json` (SDK; в `claude --help` `--input-format` описан
  как работающий «only with `--print`»).
- `--verbose` SDK ставит безусловно.
- Каждый флаг, который SDK ставит сам, — **один токен** через `=` (`Be()` в SDK):
  `--model=…`, `--resume=…`, `--session-id=…`, `--effort=…`, `--allowedTools=…`,
  `--permission-mode=…`, `--tools=`, `--setting-sources=`. Пустой список даёт токен с
  пустым значением (`--tools=`, `--setting-sources=`). Двумя токенами идут только
  `extraArgs` (например, `--settings` + JSON-строка) и безусловный префикс
  `--output-format stream-json --verbose --input-format stream-json`.
- `--settings` едет JSON-строкой из `extraArgs.settings` (OpenCode кладёт
  `{"disableAllHooks":true}`, `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:95`).
- SDK удаляет `NODE_OPTIONS` из окружения ребёнка и, если `CLAUDE_CODE_ENTRYPOINT` не задан,
  ставит `sdk-ts`; OpenCode задаёт `opencode` сам (`packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:28`), поэтому метка
  остаётся `opencode`.
- SDK-MCP-серверы (`type: "sdk"`, сюда попадает сервер `opencode`) в `--mcp-config`
  **не сериализуются** — они уходят в `initialize`; `--mcp-config` появится, только если
  в `mcpServers` есть не-SDK серверы. У OpenCode таких нет.

Дальше пять видов запуска. В каждом — только те токены, которые реально окажутся в argv
для этого вида; общая часть повторяется, потому что она часть эталона.

## 3. Эталонный argv по видам запуска

### 3.1 Основной ход чата (`kind = primary`)

Вид запроса выставляет хук `model.request` (`packages/core/src/plugin/provider/claude-agent/session.ts:27`),
значение — `primary`; опции — `ClaudeQueryOptions.session` (`packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:107–143`),
процесс — один на сессию, опции меняют процесс только при смене «отпечатка» запуска
(`packages/core/src/plugin/provider/claude-agent/claude/sessions.ts:75`, `:405–408`).

| № | Аргумент | Откуда значение в теге | Источник / пометка |
|---|---|---|---|
| 1 | `--output-format stream-json --verbose --input-format stream-json` | SDK, безусловно | **не подтверждено тегом** |
| 2 | `--thinking=adaptive` | `thinking: { type: "adaptive" }` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:97` |
| 3 | `--thinking-display=summarized` | `thinking.display: "summarized"` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:97` |
| 4 | `--effort=<low\|medium\|high\|xhigh\|max>` | `effort` из настроек провайдера | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:126`; разбор — `packages/core/src/plugin/provider/claude-agent/language-model/claude-agent-language-model.ts:44` |
| 5 | `--model=<model>` | `model: input.model` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:125` |
| 6 | `--resume=<claudeSessionId>` — либо `--session-id=<uuid>` | `resume`/`sessionId` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:137–141`; выбор — `packages/core/src/plugin/provider/claude-agent/claude/sessions.ts:187–188` |
| 7 | `--allowedTools=mcp__opencode__*` | `allowedTools: ["mcp__opencode__*"]` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:102` |
| 8 | `--tools=` | `tools: []` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:100` |
| 9 | `--setting-sources=` | `settingSources: []` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:94` |
| 10 | `--strict-mcp-config` | `strictMcpConfig: true` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:98` |
| 11 | `--permission-mode=dontAsk` | `permissionMode: "dontAsk"` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:101` |
| 12 | `--include-partial-messages` | `includePartialMessages: true` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:128` |
| 13 | `--settings '{"disableAllHooks":true}'` | `settings: { disableAllHooks: true }` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:95` |
| 14 | `--no-session-persistence` — **только** если `sessionID` нет | `persistSession: input.persist` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:129`; значение — `packages/core/src/plugin/provider/claude-agent/claude/sessions.ts:187` |

Для основного хода `persist = true` (у запроса есть `sessionID`), поэтому
`--no-session-persistence` не появляется. Первый ход новой сессии получает
`--session-id=<uuid>` (uuid генерирует OpenCode), продолжение — `--resume=<id>` из
`SessionRecord` (`packages/core/src/plugin/provider/claude-agent/claude/sessions.ts:188`); если запись есть, а процесс жив, `--resume`
не перезапускает процесс — ход идёт в него (там же).

### 3.2 Субагент

Отдельного argv у субагента **нет**. Субагент — дочерняя сессия OpenCode (`session.parentID`),
её ход идёт тем же путём `primary` со своим `sessionID`, своим процессом и своей записью
(`packages/core/src/plugin/provider/claude-agent/claude/sessions.ts:335` — запись на `sessionID`, `:462–470` — процесс на `sessionID`; `packages/core/src/plugin/provider/claude-agent/index.ts:54–61`
— завершённый субагент гасит процесс сразу по простою). Отличия только в значениях:

| № | Аргумент | Откуда значение в теге | Источник / пометка |
|---|---|---|---|
| 1 | `--output-format stream-json --verbose --input-format stream-json` | SDK, безусловно | **не подтверждено тегом** |
| 2 | `--thinking=adaptive --thinking-display=summarized` | те же `thinking` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:97` |
| 3 | `--effort=<level>`, `--model=<model>` | модель и effort хода дочерней сессии | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:125–126` |
| 4 | `--session-id=<uuid>` или `--resume=<id>` | своя запись дочерней сессии | `packages/core/src/plugin/provider/claude-agent/claude/sessions.ts:187–188` |
| 5 | `--allowedTools=mcp__opencode__*` | тот же базовый набор | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:102` |
| 6 | `--tools=`, `--setting-sources=`, `--strict-mcp-config`, `--permission-mode=dontAsk` | те же базовые опции | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:94–101` |
| 7 | `--include-partial-messages`, `--settings '{"disableAllHooks":true}'` | те же | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:128`, `:95` |

Системный промпт (в `initialize`) содержит роль агента субагента: `ClaudeSystemPrompt.make(agent, …)`
(`packages/core/src/plugin/provider/claude-agent/language-model/system-prompt.ts:18–23`), список инструментов — набор дочерней сессии.

### 3.3 Сжатие (`kind = compaction`)

Ветка `branch` (`packages/core/src/plugin/provider/claude-agent/language-model/claude-agent-language-model.ts:52`): запрос идёт **без
`sessionID`** (временный процесс), но с `sourceID` — сессией-источником. `snapshot` копирует
родную сессию через fork (`packages/core/src/plugin/provider/claude-agent/claude/sessions.ts:386–399`), процесс получает `--resume=<fork-id>`
и не пишет транскрипт. Системный промпт и инструменты — **промпт и инструменты чата**
(`packages/core/src/plugin/provider/claude-agent/language-model/claude-agent-language-model.ts:57`), чтобы попасть в кэш.

| № | Аргумент | Откуда значение в теге | Источник / пометка |
|---|---|---|---|
| 1 | `--output-format stream-json --verbose --input-format stream-json` | SDK, безусловно | **не подтверждено тегом** |
| 2 | `--thinking=adaptive --thinking-display=summarized` | те же `thinking` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:97` |
| 3 | `--effort=<level>`, `--model=<model>` | модель/effort сжатия | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:125–126` |
| 4 | `--resume=<fork-id>` | fork копии сессии-источника | `packages/core/src/plugin/provider/claude-agent/claude/sessions.ts:386–394`, `:188` |
| 5 | `--session-id=<uuid>` — только если fork не удался и записи нет (**не проверено**: путь неудачного fork не подтверждён — тег `d98c6c18…` без сети недоступен) | `options.sessionId` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:141` |
| 6 | `--allowedTools=mcp__opencode__*`, `--tools=` | базовые опции; инструменты чата уходят в `initialize` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:100–102` |
| 7 | `--setting-sources=`, `--strict-mcp-config`, `--permission-mode=dontAsk` | базовые опции | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:94–101` |
| 8 | `--include-partial-messages` | `includePartialMessages: true` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:128` |
| 9 | `--no-session-persistence` | `persist: false` (у запроса нет `sessionID`) | `packages/core/src/plugin/provider/claude-agent/claude/sessions.ts:187`, `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:129` |
| 10 | `--settings '{"disableAllHooks":true}'` | базовые опции | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:95` |

Фоновая «выжимка» (background summary) идёт тем же видом `compaction`
(`packages/core/src/session/compaction.ts:107–117` — summary как отдельный запуск); значит и argv у неё тот же.

### 3.4 Заголовок и выжимка (`kind = title` / side call)

`kind = title` — не `primary` и не `branch` (`packages/core/src/plugin/provider/claude-agent/language-model/claude-agent-language-model.ts:51–52`),
поэтому инструменты не предлагаются (`offered = []`, `:57`) и системный промпт —
**утилитарный**, из системных сообщений запроса (`packages/core/src/plugin/provider/claude-agent/language-model/system-prompt.ts:25–27`).
Запрос без `sessionID` → временный процесс, транскрипт не пишется. Этот вид — **заголовок**;
текстовая «выжимка» (background summary) и сжатие чата идут видом `compaction` (3.3),
а не `title`.

| № | Аргумент | Откуда значение в теге | Источник / пометка |
|---|---|---|---|
| 1 | `--output-format stream-json --verbose --input-format stream-json` | SDK, безусловно | **не подтверждено тегом** |
| 2 | `--thinking=adaptive --thinking-display=summarized` | те же `thinking` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:97` |
| 3 | `--effort=<level>`, `--model=<model>` | модель агента заголовка | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:125–126` |
| 4 | `--session-id=<uuid>` | `options.sessionId = crypto.randomUUID()` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:141` |
| 5 | `--no-session-persistence` | `persist: false` | `packages/core/src/plugin/provider/claude-agent/claude/sessions.ts:187`, `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:129` |
| 6 | `--allowedTools=mcp__opencode__*`, `--tools=` | базовые опции (`mcpServers` остаётся пустым) | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:100–102`, `:136` |
| 7 | `--setting-sources=`, `--strict-mcp-config`, `--permission-mode=dontAsk` | базовые опции | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:94–101` |
| 8 | `--include-partial-messages` | `includePartialMessages: true` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:128` |
| 9 | `--settings '{"disableAllHooks":true}'` | базовые опции | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:95` |

### 3.5 Обновление списка моделей (проверка входа)

Не ход: `ClaudeProbe.run` поднимает `query` с `persistSession: false` и **никогда не
отправляет сообщение** — вход не шлётся, модель не вызывается (`packages/core/src/plugin/provider/claude-agent/claude/probe.ts:44–55`,
«The input never sends a message»). Используются только `base()`-опции; `model`, `cwd`,
инструменты и хуки не задаются. Контекстные окна дочитываются управляющими запросами
`setModel`/`getContextUsage` в том же процессе (`packages/core/src/plugin/provider/claude-agent/claude/probe.ts:81–110`).

| № | Аргумент | Откуда значение в теге | Источник / пометка |
|---|---|---|---|
| 1 | `--output-format stream-json --verbose --input-format stream-json` | SDK, безусловно | **не подтверждено тегом** |
| 2 | `--thinking=adaptive --thinking-display=summarized` | базовые опции | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:97` |
| 3 | `--no-session-persistence` | `persistSession: false` | `packages/core/src/plugin/provider/claude-agent/claude/probe.ts:50` |
| 4 | `--allowedTools=mcp__opencode__*`, `--tools=` | базовые опции | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:100–102` |
| 5 | `--setting-sources=` | базовая опция | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:94` |
| 6 | `--strict-mcp-config`, `--permission-mode=dontAsk` | базовые опции | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:98`, `:101` |
| 7 | `--settings '{"disableAllHooks":true}'` | базовая опция | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:95` |

`--model` в argv нет: без сообщения модель не нужна. `cwd` не задан — процесс наследует
рабочий каталог OpenCode (для `opencode serve --service` это домашний каталог,
`packages/cli/src/server-process.ts:63–66`).

**Пометка «не подтверждено тегом» — 5 строк**, по одной на вид запуска (общая рамка argv
из SDK). Ещё одна неподтверждённая тегом вещь — **сам факт сборки argv в SDK**: в теге его
нет, подтверждение — пакет `@anthropic-ai/claude-agent-sdk@0.3.301`, закреплённый
`bun.lock:1200`.

## 4. Карта переменных П4

Условные обозначения: **allow** — ключ разрешён в окружении процесса; **deny** — ключ обязан
отсутствовать к моменту запуска. Для хоста «allow» означает «здесь секреты и живут»; для
контейнеров действует allow-list из разреза (П4): наружный собирается с нуля, внутренний —
только перечисленное.

### 4.1 Хост-процессы (CCS, менеджер пары, шлюз)

Источник набора — паспорт стенда: 24 ключа `StandBoundary.RequiredClearedEnvironment`
(`backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:112–137`) — это 23 ключа
`LlmProviderRegistry.ProviderEnvKeys` плюс `CLAUDE_CODE_OAUTH_TOKEN` (сверка в
`ClaudeSession.TurnClearEnv`, `backend/ClaudeHomeServer.Llm/Claude/ClaudeSession.cs:1398–1404`).
На хосте они **нужны** — из них собирается маршрут хода, — и ни один не уезжает в контейнеры.

| Ключ | Источник | Вердикт |
|---|---|---|
| `CLAUDE_CONFIG_DIR` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:114` | allow |
| `ANTHROPIC_BASE_URL` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:115` | allow |
| `ANTHROPIC_AUTH_TOKEN` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:116` | allow |
| `ANTHROPIC_API_KEY` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:117` | allow |
| `ANTHROPIC_MODEL` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:118` | allow |
| `ANTHROPIC_DEFAULT_OPUS_MODEL` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:119` | allow |
| `ANTHROPIC_DEFAULT_SONNET_MODEL` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:120` | allow |
| `ANTHROPIC_DEFAULT_HAIKU_MODEL` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:121` | allow |
| `ANTHROPIC_DEFAULT_FABLE_MODEL` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:122` | allow |
| `CLAUDE_CODE_SUBAGENT_MODEL` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:123` | allow |
| `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:124` | allow |
| `CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:125` | allow |
| `CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:126` | allow |
| `CLAUDE_CODE_AUTO_COMPACT_WINDOW` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:127` | allow |
| `CLAUDE_CODE_MAX_CONTEXT_TOKENS` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:128` | allow |
| `MAX_THINKING_TOKENS` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:129` | allow |
| `ANTHROPIC_CUSTOM_HEADERS` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:130` | allow |
| `CLAUDE_CODE_GATEWAY_HINT_HEADERS` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:131` | allow |
| `CLAUDE_CODE_OVERLOADED_RETRY_BASE_DELAY_MS` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:132` | allow |
| `CLAUDE_CODE_OVERLOADED_RETRY_MAX_DELAY_MS` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:133` | allow |
| `CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:134` | allow |
| `CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:135` | allow |
| `CLAUDE_CODE_MAX_RETRIES` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:136` | allow |
| `CLAUDE_CODE_OAUTH_TOKEN` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:137` | allow |
| `DOCKER_HOST`, `DOCKER_TLS_VERIFY`, `DOCKER_CERT_PATH` | окружение Docker CLI хоста (разрез §2.1: сокет движка — только хост) | allow |
| `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` | окружение хоста; `NO_PROXY` сервер ставит на каждый ход (`docs/architecture/mcp-servers.md`) | allow |
| `SSH_AUTH_SOCK` | ssh-agent хоста (агенту и контейнерам недоступен, разрез У9) | allow |

Токен хода и ключи площадки в контейнеры не едут: их добавляет хост-сторона туннеля
(`ServerTurnGateway`/`/gw`, разрез §2.1, У6).

### 4.2 Наружный контейнер (OpenCode 2.5.1)

Окружение собирается **с нуля по allow-list** (П4). Значения ниже — ключи, которые тег
действительно читает; остальное из унаследованного окружения обязано быть снято.

| Ключ | Источник в теге | Вердикт | Примечание |
|---|---|---|---|
| `PATH`, `HOME`, `TMPDIR`, `LANG` | среда контейнера; `HOME` читает `Global` (`packages/cli/src/server-process.ts:63–66`) | allow | без домашних секретов |
| `OPENCODE_CLAUDE_PATH` | `packages/core/src/plugin/provider/claude-agent/claude/io.ts:23` | allow | в OC-ISO указывает на **заглушку**, не на настоящий `claude` |
| `OPENCODE_PASSWORD` / `OPENCODE_SERVER_PASSWORD` | `packages/cli/src/env.ts:10–11`; удаляются из окружения только в stdio-режиме (`packages/cli/src/server-process.ts:87–90`) | allow | нужен клиенту `serve`; в окружение Claude попасть не должен (см. 4.3) |
| `OPENCODE_CONFIG_DIR` | `packages/cli/src/server-process.ts:39`, `:123` | allow | каталог конфига — серверный, не проектный |
| `OPENCODE_CONFIG`, `OPENCODE_CONFIG_CONTENT` | `packages/cli/src/server-process.ts:132–133` | allow | значение задаёт сервер; унаследованное из среды — снять |
| `OPENCODE_DISABLE_PROJECT_CONFIG` / `OPENCODE_CONFIG_PROJECT_DISABLE` | `packages/cli/src/server-process.ts:125` | allow | отключает проектный уровень (У10) |
| `OPENCODE_DISABLE_CLAUDE_CODE`, `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS`, `OPENCODE_DISABLE_CLAUDE_CODE_PROMPT` | `packages/cli/src/server-process.ts:129–130`, `:137–138` | allow | отключает чтение `.claude`/CLAUDE.md |
| `OPENCODE_DISABLE_MODELS_FETCH` | `packages/cli/src/server-process.ts:120` | allow | сети нет |
| `OPENCODE_DISABLE_FILEWATCHER`, `OPENCODE_DISABLE_FFF` | `packages/cli/src/server-process.ts:145–149` | allow | можно снять наблюдатели |
| 24 ключа из 4.1 (`ANTHROPIC_*`, `CLAUDE_*`, `MAX_THINKING_TOKENS`, `CLAUDE_CODE_OAUTH_TOKEN`) | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:114–137` | deny | иначе SDK унесёт их во внутренний Claude (4.3) |
| `DOCKER_HOST`, `DOCKER_TLS_VERIFY`, `DOCKER_CERT_PATH`, `SSH_AUTH_SOCK` | хост-окружение | deny | У9 |
| `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` | хост-окружение | deny | сеть выключена (`--network none`) |

### 4.3 Внутренний Claude

По коду тега ребёнок получает **почти всё окружение процесса OpenCode** и сверху —
настройки подключения и изоляции: `env: { ...io.env(), ...connection, ...ISOLATION_ENV }`
(`packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:93`), затем SDK удаляет `NODE_OPTIONS` и при отсутствии ставит
`CLAUDE_CODE_ENTRYPOINT=sdk-ts` (`package/sdk.mjs`). То есть **в стоке** сюда доезжает и
унаследованное окружение, включая ключи провайдера из настроек OpenCode
(`:44–58`) — поэтому в OC-ISO окружение наружного контейнера чистится до allow-list,
а эта таблица задаёт то, что разрешено оставить.

| Ключ | Источник | Вердикт | Примечание |
|---|---|---|---|
| `ANTHROPIC_BASE_URL` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:44` | allow | только адрес петлевого туннеля, строит сервер |
| `CLAUDE_CONFIG_DIR` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:51`; список — `configDirs` `:63–72` | allow | **ровно один путь**, свой профиль владельца; список → отказ (П6) |
| `API_TIMEOUT_MS` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:47` | allow | потолок одного запроса |
| `CLAUDE_STREAM_IDLE_TIMEOUT_MS` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:48` | allow | потолок простоя потока |
| `CLAUDE_CODE_MAX_RETRIES` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:136` (потолки повторов, П4) | allow | значение — серверное |
| `CLAUDE_CODE_OVERLOADED_RETRY_BASE_DELAY_MS` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:132` | allow | серверное значение |
| `CLAUDE_CODE_OVERLOADED_RETRY_MAX_DELAY_MS` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:133` | allow | серверное значение |
| `CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:134` | allow | серверное значение |
| `CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:135` | allow | серверное значение |
| `CLAUDE_CODE_MAX_OUTPUT_TOKENS` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:134` | allow | только серверный потолок; без него — не задаётся |
| `CLAUDE_CODE_ENTRYPOINT=opencode` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:28` | allow | метка входа |
| `CLAUDE_CODE_DISABLE_CLAUDE_MDS` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:14` | allow | гасит автозагрузку CLAUDE.md |
| `CLAUDE_CODE_DISABLE_AUTO_MEMORY` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:15` | allow | |
| `DISABLE_AUTO_COMPACT` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:16` | allow | сжимает OpenCode |
| `CLAUDE_CODE_ENABLE_AWAY_SUMMARY` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:17` | allow | |
| `ENABLE_TOOL_SEARCH` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:18` | allow | |
| `CLAUDE_CODE_DISABLE_ADVISOR_TOOL` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:19` | allow | |
| `CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:20` | allow | |
| `CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:21` | allow | |
| `MAX_MCP_OUTPUT_TOKENS` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:23` | allow | `200000` — режет OpenCode |
| `CLAUDE_CODE_POLISHED_DEWDROP` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:26` | allow | `drop` — иначе API отвергнет thinking |
| `PATH`, `HOME`, `TMPDIR` | среда контейнера | allow | нужны процессу |
| `ANTHROPIC_API_KEY` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:45` | deny | ключ провайдера в контейнере — секрет (У6) |
| `ANTHROPIC_AUTH_TOKEN` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:46` | deny | токен провайдера — секрет (У6) |
| `CLAUDE_CODE_OAUTH_TOKEN` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:137`; снимает `ClaudeSession.TurnClearEnv` (`ClaudeSession.cs:1398–1404`) | deny | подписка — только профиль, не env |
| `ANTHROPIC_MODEL`, `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU,FABLE}_MODEL` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:118–123` | deny | подмена модели маршрута (У5) |
| `CLAUDE_CODE_SUBAGENT_MODEL`, `CLAUDE_CODE_SUBAGENT_MODEL_FORCE`, `CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL`, `CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:123–127` | deny | скрытая смена модели субагентов |
| `ANTHROPIC_CUSTOM_HEADERS` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:56` | deny | заголовки — только конфиг сервера |
| `CLAUDE_CODE_EXTRA_BODY` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:58` | deny | тело запроса — только сервер |
| `CLAUDE_CODE_GATEWAY_HINT_HEADERS` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:131` | deny | маршрутная подсказка — хост |
| `MAX_THINKING_TOKENS` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:129` | deny | поведение модели — не контейнер |
| `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, `CLAUDE_CODE_MAX_CONTEXT_TOKENS` | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:127–129` | deny | окно контекста — сервер |
| `NODE_OPTIONS` | SDK удаляет сам (`package/sdk.mjs`) | deny | включал бы произвольный код |
| `CLAUDE_CODE_SIMPLE` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:30`, значение `undefined` — ключ снимается | deny | иначе пропадёт вход по подписке |
| `CLAUDE_CODE_EFFORT_LEVEL` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:32`, `undefined` | deny | effort задаёт OpenCode |
| `MCP_TOOL_TIMEOUT` | `packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:34`, `undefined` | deny | иначе режет долгие инструменты |
| `OPENCODE_PASSWORD`, `OPENCODE_SERVER_PASSWORD` | `packages/cli/src/env.ts:10–11` | deny | пароль сервера не должен доехать до Claude |
| `OPENCODE_CLAUDE_PATH` | `packages/core/src/plugin/provider/claude-agent/claude/io.ts:23` | deny | Claude не нужен путь к себе |
| `DOCKER_HOST`, `DOCKER_TLS_VERIFY`, `DOCKER_CERT_PATH`, `SSH_AUTH_SOCK` | хост-окружение | deny | У9 |
| `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` | хост-окружение | deny | сеть выключена |

**Канал доставки серверных значений — не назван (условие приёмки OC-1C).** В таблице 6
allow-ключей с серверными значениями: 5 потолков повторов (`CLAUDE_CODE_MAX_RETRIES`,
`CLAUDE_CODE_OVERLOADED_RETRY_BASE_DELAY_MS`, `CLAUDE_CODE_OVERLOADED_RETRY_MAX_DELAY_MS`,
`CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS`, `CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES`) и
`CLAUDE_CODE_MAX_OUTPUT_TOKENS`. При этом 4.2 снимает из окружения наружного контейнера все
24 ключа 4.1 — включая эти 5. Как серверные значения доходят до внутреннего Claude (конфиг
OpenCode, параметры запуска `serve` или иной канал) — в документе не описано. Условие
приёмки OC-1C: определить канал доставки или снять эти строки из allow-списка; проверить
на ревью OC-1C.

Про `configDir`: в стоке `connectionEnv` берёт **первый** элемент списка
(`packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:51`, `configDirs` — `:63–72`) и умеет пропускать его из настроек,
если это `~/.claude` (`withoutDefaultFolder`, `:77–83`). Для OC-ISO это неприемлемо:
в карте — **один путь**, список настроек — отказ политики (П6), а `CLAUDE_CONFIG_DIR` из
унаследованного окружения не должен подменять серверный (в стоке он проходит насквозь,
`env` собирается из `process.env`, `:93`).

## 5. Транспорт `opencode serve`

**Исход: «только loopback с авторизацией» — TCP обязателен, режима без TCP нет.**
Формулировка честная: loopback — это **умолчание**, но его можно снять флагом; изоляцию
держит конфигурация (`--network none`), а не сервер.

| Факт | Свидетельство |
|---|---|
| `serve` принимает `--hostname`, `--port`, `--cors`, `--service`, `--stdio`; Unix-сокета в спецификации команды нет | `packages/cli/src/commands/commands.ts:634–649` |
| Хост по умолчанию `127.0.0.1`; порт — из опции/конфига/скрипта, без порта перебор с 4096 | `packages/cli/src/server-process.ts:72–73`; `packages/server/src/process.ts:182–188` |
| Слушатель — только TCP: `createServer()` + `NodeHttpServer.make({ port, host })`, никакой ветки сокета | `packages/server/src/process.ts:191–204` |
| Авторизация — Basic от пароля сервера; пароль обязателен | `packages/server/src/process.ts:62–63`, `:222`; `packages/server/src/middleware/authorization.ts:59`, `:81` |
| `--stdio` — **не** транспорт без TCP: сервер всё равно биндит loopback (порт 0/перебор), печатает `{"url":…}` в stdout и живёт, пока открыт stdin | `packages/cli/src/server-process.ts:227–232`, `:252–262` |

Следствия для OC-ISO:

- «без TCP подтверждён» — **неверно**: отдельного Unix-сокета или stdio-транспорта API
  в теге нет (`stdio` — режим запуска поверх loopback TCP).
- «только loopback» — верно по умолчанию и должно удерживаться конфигурацией: `serve`
  без `--hostname` слушает `127.0.0.1`; контейнер без `--publish` и с `--network none`
  делает даже этот loopback недостижимым снаружи.
- Порт и пароль знает CCS; пароль `--service` хранится в конфиге службы, в режиме
  по умолчанию может быть сгенерирован (`packages/cli/src/server-process.ts:93–97`).

**Риск (в «Неизвестные» разреза был открыт):** транспорт без TCP не подтверждён и не
появится из этого тега. Если архитектуре понадобится физическое отсутствие TCP между CCS
и OpenCode, это отдельное изменение/обёртка, а не режим `serve`; в текущем виде TCP есть
всегда, включая `--stdio`.

## 6. Неизвестные и риски

1. **argv собирает SDK, а не тег.** Версия SDK закреплена (`bun.lock:1200`), но при смене
   версии SDK argv может измениться без изменения тега OpenCode; политика OC-1C должна
   сверять argv с версией SDK, а не только OpenCode.
2. **`--thinking`/`--thinking-display` в `claude --help` 2.1.345 не показаны** — это
   скрытые флаги; их наличие подтверждено только кодом SDK, не справкой. При обновлении
   CLI — перепроверить.
3. **`--print` в argv нет** — режим держится на `--input-format stream-json`; бинарник
   в справке называет `--input-format` применимым «only with `--print`». Живой запуск в
   OC-1B не делался; первый прогон на стенде (OC-2D) обязан это подтвердить.
4. **`--tools=` с пустым значением** — SDK шлёт один токен `--tools=` (флаг с пустым
   значением); справка 2.1.345 подтверждает смысл «`""` for none» у `--tools <tools...>`,
   но именно пустое значение живым запуском не проверялось.
5. **Внутренний Claude в стоке получает всё окружение OpenCode** (`packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:93`).
   Без чистки наружного контейнера allow-list П4 недостижим; это и есть У2 разреза.
6. **`configDir` списком** в стоке даёт автопереход между папками
   (`packages/core/src/plugin/provider/claude-agent/claude/query-options.ts:63–72`, спецификация «can be a list»). В OC-ISO список запрещён.
7. **`OPENCODE_PASSWORD` переживает запуск Claude** в режиме `serve` (удаляется только
   в `stdio`, `packages/cli/src/server-process.ts:87–90`) — поэтому в карте он deny для внутреннего Claude.
8. **WebSearch** (`packages/core/src/plugin/provider/claude-agent/claude/websearch.ts`) в OC-ISO выключен и в пять видов запуска не
   входит: у него свой argv (`--max-turns=2`, `thinking: disabled`, `tools: ["WebSearch"]`,
   `cwd: os.tmpdir()`, `persistSession: false`, `packages/core/src/plugin/provider/claude-agent/claude/websearch.ts:40–50`). Если когда-то
   включат — это шестой вид запуска и отдельная строка allow-списка.
9. **Субагент не имеет отдельного argv** — это основная ветка со своим `sessionID`;
   политика должна узнавать его по сессии, а не по строке процесса.
10. **Число и порядок флагов** приведены по коду SDK; живой argv стенда (OC-2D) должен
    совпасть с таблицами — расхождение означает другую версию SDK/CLI.

## 7. Фактическая проверка

- Код тега и SDK читались статически; `claude --version` и `claude --help` — только чтение
  справки. Контейнеров — 0, CLI-ходов — 0, обращений к модели — 0.
- Ссылки `путь:строка` сверены скриптом на разрешимость: каждая ведёт в существующий файл,
  номер строки не выходит за его длину (источники — тег `d98c6c18…` и ветка ХАРН
  `347af5062`); проблем не найдено. Точное число ссылок не цитируется: при разных способах
  подсчёта оно не воспроизводится — зафиксирован метод сверки, а не значение.
- `grep -cE 'ANTHROPIC_AUTH_TOKEN|ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN'` по строкам
  вердикта **allow** таблицы 4.3 — **0** (проверено по файлу, см. отчёт шага).
- `CLAUDE_CONFIG_DIR` в таблице 4.3 — **одна** строка allow с одним путём.
- Помеченных «не подтверждено тегом» строк в пяти таблицах argv — **5**.
- До коммита изменён ровно один файл: `git status --porcelain` = 1 строка
  (`?? docs/research/oc-iso-launch-reference.md`); коммит шага тоже меняет один файл
  (`git show --stat HEAD` → `1 file changed`).
