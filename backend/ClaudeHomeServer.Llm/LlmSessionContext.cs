using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Plugins;

namespace ClaudeHomeServer.Services.Llm;

// Контекст MCP-сервера задач для сессии: адрес API, фабрика сервисного токена владельца
// и проект (null — чат вне проекта, контекст личных задач).
// ExtraProjectIds/ExtraProjectIdsReadOnly — кросс-проектные ProjectTasks-привязки текущей
// персоны (§ Кросс-проектные привязки): доступ к задачам ДРУГИХ проектов владельца поверх
// ProjectId; ReadOnly — подмножество только для чтения (create/update/delete запрещены).
// TokenFactory, а не строка (ADR-012, волна 2 — как widgets/memory с волны 1.1): контекст
// живёт столько же, сколько адаптер, а захваченный строкой JWT у чата старше ServiceTokenLifetime
// начал бы отдавать 401 и задачи пропадали бы у модели молча. stdio-ветка берёт токен
// фабрикой на каждую сборку конфига хода, http — фабрикой в заголовок.
// UseHttp — СХЕМА адреса допускает http (fail-closed по https и кривой форме строки):
// свойство ApiUrl, стабильно в жизни адаптера. Рубильник Mcp:HttpTransport сюда НЕ входит —
// он живой, спрашивается на каждый ход (LlmSessionContext.HttpMcpEnabledProvider), чтобы
// откат доезжал и до уже поднятых чатов (техдолг ADR-012 §1). false — ход объявляет
// прежний stdio-сервер на node (путь отката). Не Claude-специфичен: DeepSeek-адаптер
// может реализовать те же tasks_* инструменты нативно.
public record TasksMcpContext(string ApiUrl, Func<string> TokenFactory, string? ProjectId,
    IReadOnlyList<string>? ExtraProjectIds = null, IReadOnlyList<string>? ExtraProjectIdsReadOnly = null,
    bool UseHttp = false,
    // Пояс пользователя (IANA, User.TimeZone; задача 30f6a219): подсказка в секцию промпта
    // хода (ClaudeSession tasksHint) — модель хода может идти по другому поясу (CCS_CHAT_TZ),
    // а срок задачи сервер считает в User.TimeZone. Свойство владельца: свежее на каждый ход.
    string? UserTimeZone = null);

// Контекст MCP-сервера заметок: адрес API, фабрика сервисного токена владельца и проект
// (задаёт источник по умолчанию для создания заметок; null — личный vault).
// AnnotationsEnabled — модуль комментариев к документам и редких операций заметок
// (ключ notes-annotations, дефолт выключен): решается ПО ПЕРСОНЕ, не по ходу.
// TokenFactory/UseHttp — тот же идиом доставки токена и отката, что у tasks (ADR-012).
public record NotesMcpContext(string ApiUrl, Func<string> TokenFactory, string? ProjectId,
    bool AnnotationsEnabled = true, bool UseHttp = false);

// Контекст MCP-сервера памяти персоны: адрес API, фабрика сервисного токена владельца, id
// персоны, чья долгая память доступна инструментами mcp__memory__* в этой сессии, и проект
// ТЕКУЩЕГО ЧАТА (③-3.4: даёт доступ к team_memory_* — общей памяти команды; null — чат вне
// проекта, командной памяти нет). ProjectId — от чата, не от scope персоны: глобальная персона и
// консультант другого проекта тоже получают team_memory_list/search (read-only) внутри
// проектного чата — пишет ли персона в команду, решает бэкенд (TeamMemoryService.
// WriteDeniedFor: Persona.Scope==Project && Persona.ProjectId==id проекта памяти),
// состав MCP-инструментов от этого не зависит (диета памяти команды, ч.3).
// DossierToolsEnabled — секция dossier_lookup/dossier_get (этап 2, ADR-004 §5): включена
// всегда (не зависит от свойств хода — инвариант стабильности состава tools/list); сама секция
// требует ещё и проектный чат.
// SphereToolsEnabled — секция sphere_memory_*: гейт по флагу ВЛАДЕЛЬЦА spheres (не по членству
// проекта и не по свойствам хода), входит в отпечаток состава сервера памяти.
// TokenFactory, а не строка: контекст живёт столько же, сколько адаптер, а у чата старше
// срока жизни сервисного JWT эндпоинт начал бы отвечать 401, и инструменты памяти пропали
// бы молча (ADR-012, урок фазы 1). UseHttp — схема адреса (рубильник живой, см.
// TasksMcpContext): false — ход объявляет прежний stdio-сервер на node (путь отката).
public record MemoryMcpContext(string ApiUrl, Func<string> TokenFactory, string PersonaId,
    string? ProjectId = null, bool DossierToolsEnabled = false, bool UseHttp = false,
    bool SphereToolsEnabled = false);

// Контекст MCP-сервера рабочего пространства: доступ сессии ко всем проектам владельца
// (список, файлы, базы знаний, единый поиск). Sections — включённые секции инструментов
// (projects/files/knowledge/search[,chats,destructive]); AllowedProjectIds — сужение зоны
// до перечисленных проектов (null — все проекты владельца). SelfSessionId — id самой сессии
// (запрет self-send/self-delete), AgentDepth — глубина делегирования (анти-рекурсия:
// на агентных ходах секции chats/destructive срезаются). Не Claude-специфичен.
// TokenFactory/UseHttp — тот же идиом доставки токена и отката, что у tasks/notes (ADR-012,
// волна 3): захваченный строкой JWT у чата старше ServiceTokenLifetime отдавал бы 401.
public record WorkspaceMcpContext(string ApiUrl, Func<string> TokenFactory, string? ProjectId,
    IReadOnlyList<string> Sections, IReadOnlyList<string>? AllowedProjectIds = null,
    string? SelfSessionId = null, int AgentDepth = 0, bool UseHttp = false);

// Контекст MCP-сервера персон: адрес API, сервисный токен владельца и проект сессии
// (дефолтный projectId для создания проектных персон; null — глобальный контекст).
// MentionsHint != null — включены @упоминания (флаг persona-mentions): сервер получает
// инструмент persona_ask, SelfPersonaId — персона самого чата (исключается из списка
// собеседников), а MentionsHint — готовый блок-подсказка для системного промпта.
// BindingsEnabled — у владельца включён флаг persona-bindings: сервер персон получает
// инструменты привязок (personas_bindings_*), а подсказка в промпте упоминает их.
// ExtraProjectIds/ExtraPersonaIds — кросс-проектные ProjectPersonas-привязки текущей персоны:
// расширяют personas_list(scope=context) и резолв handle в persona_ask за пределы ProjectId —
// ExtraProjectIds даёт всю команду проекта, ExtraPersonaIds — точечных персон.
// ManageEnabled — модуль manage (personas_create/update/delete/bindings_set/generate_avatar/
// ai_team), AutomationEnabled — модуль automation (personas_automation_*): секции сервера
// за отдельными tool-ключами personas-manage/personas-automation с дефолтом по роли персоны.
// Ядро сервера (personas_list/get, привязки, persona_ask) от них не зависит.
// MentionsToolsEnabled — «в составе ли persona_ask»: ЕДИНАЯ формула SessionManager.
// MentionsToolsEnabled (не «MentionsHint != null» — подсказка гаснет и при единственной
// персоне владельца, а инструмент остаётся); поле входит в отпечаток сигнатуры запуска
// (shape), и расхождение с tools/list — холостой перезапуск процесса CLI (волна 2.1).
// TokenFactory/UseHttp — тот же идиом доставки токена и отката, что у tasks/notes (ADR-012).
// Не Claude-специфичен, как и остальные контексты.
public record PersonasMcpContext(string ApiUrl, Func<string> TokenFactory, string? ProjectId,
    string? SelfPersonaId = null, string? MentionsHint = null, bool BindingsEnabled = false,
    IReadOnlyList<string>? ExtraProjectIds = null, IReadOnlyList<string>? ExtraPersonaIds = null,
    bool ManageEnabled = true, bool AutomationEnabled = true, bool UseHttp = false,
    bool MentionsToolsEnabled = true);

// Элемент манифеста recall — что персона подтянула в ход (память/заметка/база/команда) для
// атрибуции «опирается на…» / «использовано сейчас» (F3). Kind ∈ memory|note|knowledge|team|
// dossier (team — память команды проекта, ③-3.4; dossier — паспорт изменения, ADR-004 §5);
// Ref — id/ссылка.
// RecallItem и RecallBlock переехали в Core (`Core/Services/Llm/RecallManifest.cs`,
// этап 5, шаг 2) — для разрыва цикла Llm ⇄ Turn через шину событий хода.

// Контекст MCP-сервера уведомлений: адрес API и сервисный токен владельца.
// Всегда подключается, когда есть владелец сессии — Claude и агенты могут
// создавать уведомления через инструмент notifications_create.
// SelfPersonaId — персона текущей сессии: notifications-server проставит её как
// personaId в создаваемое уведомление (лицо персоны на уведомлении).
// TokenFactory/UseHttp — тот же идиом доставки токена и отката, что у tasks/notes (ADR-012,
// волна 3).
public record NotificationsMcpContext(string ApiUrl, Func<string> TokenFactory,
    string? SelfPersonaId = null, bool UseHttp = false);

// Контекст MCP-сервера баз знаний Dify (ADR-012, фаза 2 волна 4). Отличие от всех прочих:
// у dify НЕТ своего прокси-слоя — тулсет в Kestrel ходит во внешний Dify API напрямую тем же
// KnowledgeService, что REST/заметки/память. ApiUrl — адрес НАШЕГО бэкенда (эндпоинт
// /mcp/dify/{sessionId}, как у волн 2–3), DifyUrl/DifyKey — внешний API Dify из секции
// конфига Dify; они нужны ТОЛЬКО stdio-ветке отката (env DIFY_API_URL/DIFY_API_KEY узла
// mcp-dify/dist/index.js). На http-ветке ключ наружу не уезжает вовсе — ни в env процесса,
// ни в конфиг хода (улучшение волны 4, зафиксировано в ADR-012).
// Проект/дефолтный датасет в контексте НЕ живут: тулсет резолвит их живьём из
// сессии-вызывателя на каждый tools/list и вызов (датасет может появиться у проекта
// в середине жизни чата). TokenFactory/UseHttp — тот же идиом, что у tasks/notes.
public sealed record DifyMcpContext(string ApiUrl, string DifyUrl, string DifyKey,
    Func<string> TokenFactory, bool UseHttp = false);

// Контекст MCP-сервера виджетов (widget_show): адрес API и фабрика сервисного токена
// владельца. Сервер переехал с node-процесса в Kestrel (ADR-012) — ход подключает его
// по http (POST {ApiUrl}/mcp/widgets), поэтому маркера «сессия с владельцем» уже мало.
// HTML по-прежнему рендерит фронт, инструмент лишь валидирует input.
//
// TokenFactory, а не строка — как у памяти (ADR-012, урок фазы 1): контекст живёт столько
// же, сколько адаптер, а захваченный строкой JWT у чата старше срока жизни токена начал бы
// отдавать 401 и widget_show пропал бы молча. stdio-ветка отката токен не использует вовсе.
//
// UseHttp — СХЕМА адреса допускает http (свойство ApiUrl, стабильно в жизни адаптера);
// fail-closed: https по локальному адресу CLI не осилит, а инструмент пропадёт у модели
// молча. Рубильник Mcp:HttpTransport НЕ входит — живой, на каждый ход (HttpMcpEnabledProvider).
public sealed record WidgetsMcpContext(string ApiUrl, Func<string> TokenFactory, bool UseHttp);

// Контекст MCP-сервера сторожей чатов (ADR-013): адрес API и фабрика сервисного токена
// владельца; сессия-вызыватель едет хвостом URL (/mcp/watch/{sessionId}) — по ней тулсет
// резолвит владельца, проект и будимый чат. TokenFactory/UseHttp — тот же идиом доставки
// токена и гейта схемы, что у widgets. stdio-ветки отката НЕТ (node-сервера не
// существовало): при UseHttp=false или выключенном рубильнике Mcp:HttpTransport тулсет
// ходу не объявляется вовсе.
public sealed record WatchMcpContext(string ApiUrl, Func<string> TokenFactory, bool UseHttp);

// Контекст MCP-сервера репетитора детского режима (ADR-041, К3): материалы предмета. Сессия-
// вызыватель едет хвостом URL (/mcp/tutor/{sessionId}). Объявляется только ребёнку (свойство
// владельца), stdio-отката нет: при UseHttp=false или выключенном Mcp:HttpTransport сервер ходу
// не объявляется вовсе. Идиом токена и гейта схемы — как у watch.
public sealed record TutorMcpContext(string ApiUrl, Func<string> TokenFactory, bool UseHttp);

// Контекст MCP-сервера веб-поиска (websearch: web_search + web_read): адрес API и фабрика
// сервисного токена владельца; сессия-вызыватель едет хвостом URL (/mcp/websearch/{sessionId})
// — по ней тулсет проверяет право на чат и берёт разрезы траты. null — чат без владельца ИЛИ
// пустой Perplexity:ApiKey (единственный рубильник: не настроен — сервер ходу не объявляется,
// и его схемы не занимают окно модели). TokenFactory/UseHttp — тот же идиом, что у watch;
// stdio-ветки отката НЕТ (node-сервера не существовало). Ключ Perplexity сюда НЕ кладётся:
// он живёт только на бэкенде, в конфиг хода и env процесса CLI не уезжает.
public sealed record WebSearchMcpContext(string ApiUrl, Func<string> TokenFactory, bool UseHttp);

// Контекст MCP-сервера архитектуры (arch_*: C4-модель проекта, раздел «Архитектура»):
// адрес API и фабрика сервисного токена владельца; сессия-вызыватель едет хвостом URL
// (/mcp/architecture/{sessionId}), по ней тулсет резолвит проект. null — чат вне проекта,
// выключенная подсистема, флаг владельца architecture выключен или Off-привязка персоны.
// stdio-ветки отката НЕТ (сервер рождён в Kestrel) — идиом тот же, что у watch/websearch.
public sealed record ArchitectureMcpContext(string ApiUrl, Func<string> TokenFactory, bool UseHttp);
// Контекст MCP-сервера Higgsfield (инстансное OAuth-подключение, прокси к mcp.higgsfield.ai).
// null — инстанс не подключён (EnsureFresh() = null) или персона ReadOnly.
// TokenFactory/UseHttp — тот же идиом, что у websearch: сервисный JWT владельца Kestrel.
public sealed record HiggsfieldMcpContext(string ApiUrl, Func<string> TokenFactory, bool UseHttp);

// Контекст MCP-сервера редактора картинок (ADR-019 §4): тулсет живёт в модуле, сессия едет
// хвостом URL (/mcp/image-editor/{sessionId}), в любом чате владельца — проектном и личном.
// null — флаг image-editor у владельца выключен или модуль не загружен (тулсета нет в реестре — иначе «fetch failed» у
// всего хода). Всё это — свойства сессии, владельца и процесса, не хода. stdio-ветки нет.
// AutoAllowTools — инструменты сервера, которые DecidePermission пропускает без карточки.
public sealed record ImageEditorMcpContext(string ApiUrl, Func<string> TokenFactory, bool UseHttp,
    IReadOnlyList<string>? AutoAllowTools = null);
// Контекст MCP-сервера модуля «Звук» (ADR-021 §5) — как у редактора картинок: тулсет живёт в модуле,
// сессия едет хвостом URL (/mcp/audio-editor/{sessionId}), в любом чате владельца. null — флаг
// audio-editor у владельца выключен или модуль не загружен. Свойства сессии, владельца и процесса, не хода.
public sealed record AudioEditorMcpContext(string ApiUrl, Func<string> TokenFactory, bool UseHttp,
    IReadOnlyList<string>? AutoAllowTools = null);
// Контекст MCP-сервера модуля «Видео» (ADR-022 §5) — как у «Звука»: сессия хвостом URL
// (/mcp/video-editor/{sessionId}), в любом чате владельца. null — флаг video-editor у владельца выключен или
// модуль не загружен. Свойства сессии, владельца и процесса, не хода.
public sealed record VideoEditorMcpContext(string ApiUrl, Func<string> TokenFactory, bool UseHttp,
    IReadOnlyList<string>? AutoAllowTools = null);
// Контекст MCP-сервера plugins (ADR-031, шаг 4.1): тулсет живёт в вертикали Plugins, сессия едет
// хвостом URL (/mcp/plugins/{sessionId}), в любом чате владельца. null — подсистема plugins не
// загружена (тулсета нет в реестре). Ограничения (флаг plugins-build-yourself, локальный проект) —
// на вызове, не в составе. Свойства сессии, владельца и процесса, не хода.
public sealed record PluginsMcpContext(string ApiUrl, Func<string> TokenFactory, bool UseHttp);
// Контекст MCP-сервера «Контекст чата» (ADR-023 §3.2): тулсет живёт в Main, сессия едет хвостом URL
// (/mcp/turn-context/{sessionId}), в любом чате владельца. null — тулсета нет в реестре. Свойства сессии и владельца, не хода: от содержимого контекста состав не зависит.
public sealed record TurnContextMcpContext(string ApiUrl, Func<string> TokenFactory, bool UseHttp,
    IReadOnlyList<string>? AutoAllowTools = null);
// Контекст MCP-сервера локальной генерации (local-media: ComfyUI на своей GPU). null — чат без
// владельца или вне проекта, тумблер LocalMedia:Enabled выключен, подсистема images выключена,
// проект локальный или персона ReadOnly (сервер пишет файлы в проект). Всё это — свойства
// инстанса, сессии и персоны, а не хода: инвариант стабильности состава не задет.
// TokenFactory/UseHttp — тот же идиом, что у higgsfield; stdio-ветки отката нет.
public sealed record LocalMediaMcpContext(string ApiUrl, Func<string> TokenFactory, bool UseHttp);

// Контекст MCP-сервера прогона тестов (tests: run_tests с прогрессом). null — чат без владельца
// или вне проекта, подсистема test-runs выключена, проект локальный (ADR-016: TRX лежал бы на
// устройстве) или персона ReadOnly (прогон пишет bin/obj и .cc-attachments). Всё это — свойства
// сессии, персоны и процесса, не хода. Идиом TokenFactory/UseHttp — как у local-media.
public sealed record TestsMcpContext(string ApiUrl, Func<string> TokenFactory, bool UseHttp);

// Контекст MCP-сервера графа кода (codegraph_find/neighbors/hubs): адрес API, сервисный
// токен владельца и проект, чей граф доступен инструментами. ProjectId обязателен —
// граф ключуется проектом, в чате вне проекта сервер не подключается.
// SessionId уезжает в X-Caller-Session-Id (наблюдаемость GET /api/mcp/calls).
// RootPath — рабочее дерево сессии: у чата с отдельным worktree свой граф (ADR-003);
// null/пусто — граф корня проекта.
// TokenFactory/UseHttp — тот же идиом доставки токена и отката, что у tasks/notes (ADR-012,
// волна 3). На http-ветке RootPath в маршрут не кладётся: тулсет резолвит дерево живьём
// из сессии-вызывателя (хвост), поэтому состав и адрес от worktree не зависят.
public sealed record CodeGraphMcpContext(string ApiUrl, Func<string> TokenFactory, string ProjectId,
    string? SessionId = null, string? RootPath = null, bool UseHttp = false);

// Один MCP-сервер внешнего модуля (контракт docs/modules/integration-contract.md §6):
// Key — ключ сервера в mcp-конфиге хода, Command/Args — запуск из манифеста (args уже
// резолвнуты от каталога модуля), ModuleId — id модуля, ApiUrl — адрес модуля ЧЕРЕЗ gateway
// ядра ({ядро}/api/modules/{id}), TokenFactory — свежий модульный токен chan=mcp (TTL 60 мин)
// на каждый ход. Не Claude-специфичен.
public sealed record ModuleMcpServer(string Key, string Command, IReadOnlyList<string> Args,
    string ModuleId, string ApiUrl, Func<string> TokenFactory);

// Контекст MCP-серверов внешних модулей: аддитивный список поверх встроенных серверов
// (null/пусто — модулей нет или все скрыты фич-флагами module-{id}).
public sealed record ModulesMcpContext(IReadOnlyList<ModuleMcpServer> Servers);

// Один MCP-сервер из личного реестра владельца (Services/Mcp/McpRegistry): Key — ключ
// сервера в конфиге хода, Transport — stdio|http|sse. Значения Env/Headers приходят уже
// РАЗВЁРНУТЫМИ (плейсхолдеры secret:<id> резолвнуты в McpSecretStore) — секрет живёт только
// во временном конфиге хода. AuthVersion входит в отпечаток запуска: заголовки запекаются
// в файл на старте процесса, и обновлённый токен живому процессу иначе не доедет.
public sealed record ExternalMcpServer(string Key, string Transport,
    string? Command, IReadOnlyList<string> Args, IReadOnlyDictionary<string, string> Env,
    string? Url, IReadOnlyDictionary<string, string> Headers,
    bool AlwaysLoad, int AuthVersion);

// Контекст серверов личного реестра: аддитивно к наследству из .mcp.json (одноимённая
// запись реестра его перекрывает), но встроенные серверы продукта ставятся позже и выигрывают.
public sealed record ExternalMcpContext(IReadOnlyList<ExternalMcpServer> Servers);

// Выделенный memory-сервер персоны-консультанта (файлового сабагента): ключ сервера
// в MCP-конфиге хода ("pmem_<handle>") + контекст memory-server ЭТОЙ персоны (personaId/
// projectId чата едут хвостом URL, ADR-012 фаза 2). Файл агента ссылается на сервер по
// имени (mcpServers: [pmem_<handle>]), а токен живёт только во временном конфиге хода —
// фабрика выдаёт свежий на каждый ход, секреты не попадают в персистентные файлы.
// UseHttp — схема адреса (рубильник Mcp:HttpTransport применяется живьём на каждый ход
// в ClaudeSession, как у остальных контекстов): false — stdio-процесс node.
public sealed record ConsultantMemoryServer(string ServerKey, string ApiUrl, Func<string> TokenFactory,
    string PersonaId, string? ProjectId = null, bool UseHttp = false);

// Определение персоны-сабагента для per-run файла --agents (CLI ≥ 2.1.281): тот же
// контент, что в .md-файле (description/промпт/tools/model/mcpServers/maxTurns/effort),
// но в JSON-форме определения агента. omitClaudeMd — аналог BareMode для сабагента:
// сессия без полной CLAUDE.md проекта (локальные модели) не должна тянуть её и в
// контекст консультанта.
public sealed record PersonaAgentDef(
    string Name,
    string Description,
    string Prompt,
    IReadOnlyList<string> Tools,
    string? Model,
    IReadOnlyList<string>? McpServers,
    int MaxTurns,
    string? Effort,
    bool OmitClaudeMd = false);

// Файловые сабагенты-персоны: папки для --add-dir хода
// (внутри — .claude/agents/{handle}.md) + pmem-серверы смонтированных персон
// + список имён (handle) для подсказки в системный промпт + определения для
// per-run JSON-файла --agents (CLI ≥ 2.1.281).
public sealed record PersonaAgentsContext(IReadOnlyList<string> AddDirs,
    IReadOnlyList<ConsultantMemoryServer> MemoryServers,
    IReadOnlyList<string> AgentHandles,
    IReadOnlyList<PersonaAgentDef> Agents);

// Per-session контекст, общий для всех адаптеров — то, что SessionManager передаёт
// при создании сессии независимо от провайдера. Claude-специфичные зависимости
// (MCP-конфиг, скиллы, disallowed tools) живут в фабрике адаптеров.
//
// MainRootPath — корень ГЛАВНОЙ ветки проекта (project.RootPath), нужен отдельно от
// RootPath (рабочая директория сессии после EffectiveRoot): у чата с отдельным
// worktree они расходятся, и провайдер slice графа использует MainRootPath как
// fallback (ADR-003), пока граф worktree-ветки ещё не построен. null — чат вне
// проекта; равен RootPath — обычный чат без worktree, fallback сводится к no-op
// (CodeGraphPromptProvider.GetSliceAsync это уже учитывает).
public sealed record LlmSessionContext(
    string RootPath,
    Func<ServerMessage, Task> OnMessage,
    string? RawSystemPrompt,
    // Встроенная часть системного промпта (ProjectManager.BuiltInSystemPrompt) — контент
    // продукта, который живёт в Main: вертикаль Llm его не знает и получает готовым текстом,
    // чтобы собрать части промпта через спину (Core: SystemPromptComposer). Параметр
    // ОБЯЗАТЕЛЬНЫЙ намеренно: дефолт молча ронял бы 5 КБ правил из промпта хода у любого
    // забывшего его места, и компилятор этого бы не заметил.
    string BuiltInSystemPrompt,
    Func<IReadOnlyList<PermissionRule>>? PermissionRules,
    TasksMcpContext? TasksMcp,
    NotesMcpContext? NotesMcp = null,
    // MCP-сервер долгой памяти персоны (null — сессия без памяти персоны).
    MemoryMcpContext? MemoryMcp = null,
    // Дополнительные запрещённые инструменты сессии (поверх конфига Claude:DisallowedTools) —
    // например, WebSearch/WebFetch у персоны с выключенной возможностью «web».
    IReadOnlyList<string>? ExtraDisallowedTools = null,
    // MCP-сервер персон: CRUD из любого чата + @упоминания/persona_ask
    // (null — фича выключена или нет владельца).
    PersonasMcpContext? PersonasMcp = null,
    // MCP-сервер уведомлений: создание уведомлений из Claude/агентов
    // (null — владелец не определён, сессия без MCP).
    NotificationsMcpContext? NotificationsMcp = null,
    // MCP-сервер рабочего пространства: проекты/файлы/знания/поиск владельца
    // (null — флаг workspace-tools выключен или нет владельца).
    WorkspaceMcpContext? WorkspaceMcp = null,
    // Файловые сабагенты-персоны: вычисляется на КАЖДЫЙ ход
    // (актуальные персоны/модель сессии), внутри — троттлёный reconcile файлов.
    // null — фича выключена или нет владельца; вызов может вернуть null.
    Func<PersonaAgentsContext?>? PersonaAgentsProvider = null,
    // Драйвер среды исполнения владельца (local / docker-песочница);
    // null — локальный запуск, историческое поведение
    Execution.IProcessLauncher? Launcher = null,
    // MCP-серверы внешних модулей из реестра (контракт §6, ТЗ R7); null — модулей нет
    // или скрыты фич-флагами. Аддитивно к встроенным серверам, коллизии ключей — пропуск.
    ModulesMcpContext? ModulesMcp = null,
    // MCP-сервер виджетов чата (widget_show): null — нет владельца сессии.
    WidgetsMcpContext? WidgetsMcp = null,
    // MCP-сервер графа кода (codegraph_find/neighbors/hubs): навигация агента по структуре
    // проекта. null — чат вне проекта или нет владельца.
    CodeGraphMcpContext? CodeGraphMcp = null,
    // MCP-сервер баз знаний Dify (dify: search_knowledge и CRUD датасетов/документов).
    // null — нет владельца или Dify не настроен (секция Dify: ApiUrl/ApiKey).
    DifyMcpContext? DifyMcp = null,
    // Браузер (плагин playwright, 24 browser_*-инструмента): false — плагин гасится на
    // запуске CLI (ClaudeRuntimeSettings). Решение принимается по персоне, не по ходу —
    // Tool-ключ «browser» с дефолтом по роли (тестировщику включён). true — как раньше:
    // чат без персоны и все прочие пути ничего не теряют.
    bool BrowserEnabled = true,
    // Системный промпт хода едет файлом --append-system-prompt-file, а не аргументом
    // (Llm:SystemPromptViaFile, дефолт true; false — прежний путь аргументом).
    bool SystemPromptViaFile = true,
    // Корень профиля claude CLI (CLAUDE_CONFIG_DIR) этого хода: оттуда берутся глобальный
    // CLAUDE.md и каталог скиллов для блока «слой CLI». Резолвится в SessionManager
    // (ConfigRootFor знает раскладку профилей и песочницы), сюда приходит готовым;
    // null — слой CLI собирается без файлов профиля.
    string? CliConfigRoot = null,
    // MCP-серверы личного реестра владельца: вычисляется на КАЖДЫЙ ход (правка реестра
    // применяется без пересоздания адаптера, как у PersonaAgentsProvider). Решение
    // принимается только по owner/project/persona — от свойств хода состав не зависит.
    // null — фича выключена, нет владельца или реестр пуст.
    Func<ExternalMcpContext?>? ExternalMcpProvider = null,
    // Персист сессий (SessionManager.SaveSessions): фолбэк-адаптер вызывает его после restore
    // модели в finally, чтобы переписать sessions.json восстановленными значениями — иначе
    // финальный result успевает сохранить подменённую модель (Major 1 ревью). null (тесты) —
    // персист не вызывается.
    Action? PersistSessions = null,
    // Requeue хода в серверную Pending-очередь взамен байпаса в _inner (инцидент 2026-08-10 П3):
    // фолбэк-адаптер вызывает при попытке доставки под активной оркестрацией — SessionManager
    // ставит ход в очередь (kind=Agent, дедуп по text+persona), и он разбирается штатным drain
    // после завершения оркестрации (см. OrchestrationDone). Аргументы: sessionId, text, вложения,
    // глубина делегирования, suppressTasksExecute. null (тесты без SessionManager) — адаптер
    // откатывается к прежнему байпасу в _inner, чтобы не терять ходы.
    Func<string, string, IReadOnlyList<string>?, int, bool, Task>? EnqueueBypass = null,
    // Сигнал «оркестрация хода завершена» (finally фолбэк-адаптера, _turn сброшен): SessionManager
    // запускает разбор Pending-очереди — ходы, накопленные через EnqueueBypass во время
    // оркестрации, доставляются штатно (теперь уже в свободный адаптер). null (тесты) — no-op.
    Action<string>? OrchestrationDone = null,
    // Сводный признак «у сессии есть продуктовые MCP-серверы, чей АДРЕС допускает http»:
    // от него (вместе с живым рубильником ниже) ClaudeSession ставит NO_PROXY хода
    // (ADR-012) — обход прокси нужен ЛЮБОМУ http-серверу, а не одному виджету. Решение
    // принимает SessionManager на базе единого гейта схемы адреса; pmem-консультанты
    // приезжают списком на каждый ход и уточняют признак на месте (UseHttp в
    // ConsultantMemoryServer).
    bool HttpMcpActive = false,
    // Рубильник Mcp:HttpTransport (откат всех продуктовых серверов на stdio) — ЖИВОЙ:
    // вызывается на КАЖДЫЙ ход, как PromptSectionsProvider/ExternalMcpProvider. Захваченный
    // bool вмораживал транспорт в контекст адаптера, и откат не доезжал до уже поднятых
    // чатов до рестарта бэкенда (техдолг ADR-012 §1). Смена значения меняет конфиг хода
    // и сигнатуру запуска — процесс CLI перезапустится штатно. null — рубильник включён
    // (тесты без SessionManager).
    Func<bool>? HttpMcpEnabledProvider = null,
    // Живая персона чата: матрицы персоны/специальности участвуют в постройке цепочки
    // фолбэка (ClaudeSession.EffectiveTurnChain → ModelAssignmentResolver.ResolveChain
    // с персоной) — старт и хвост хода резолвятся по одним правилам. Перечитывается каждый
    // ход — правка матриц применяется без пересоздания адаптера. null — сессия без персоны.
    Func<Persona?>? PersonaProvider = null,
    // Состав контекста чата (материалы, закреплённые кнопкой «в контекст чата»): вызывается
    // на КАЖДЫЙ ход — материал, добавленный в идущем разговоре, попадает в подсказку
    // следующего хода без пересоздания адаптера (обычные поля контекста мид-сессию не живут).
    // Влияет ТОЛЬКО на промпт: состав MCP-инструментов от содержимого контекста не зависит
    // (context_list в wsp-сервере есть всегда).
    // null — фича выключена или сессия без владельца.
    Func<IReadOnlyList<SessionContextEntry>>? ChatContextProvider = null,
    // Шина событий хода (этап 0 плана «Шина событий хода», ADR-013): единая точка, через
    // которую оба адаптера отдают факты хода и пропускают его через Filter-цепочку.
    // Подписчиков на этапе 0 нет — место готово, поведение не меняется. Владелец берётся
    // из TurnContext события, а не из «текущего пользователя» (per-owner изоляция).
    // null — шина не подана (тесты); адаптер работает как раньше.
    Turn.ITurnEventBus? Events = null,
    // MCP-сервер сторожей чатов (watch_*): null — чат без владельца. Наличие контекста —
    // свойство владельца (инвариант стабильности состава ADR-012).
    WatchMcpContext? WatchMcp = null,
    // MCP-сервер репетитора (search_materials): только у ребёнка
    // (свойство владельца — инвариант стабильности состава ADR-012); у взрослого всегда null.
    TutorMcpContext? TutorMcp = null,
    // MCP-сервер веб-поиска (web_search/web_read): null — чат без владельца или пустой
    // Perplexity:ApiKey. Наличие контекста — свойство владельца и настройки инстанса
    // (инвариант стабильности состава ADR-012).
    WebSearchMcpContext? WebSearchMcp = null,
    // MCP-сервер архитектуры (arch_*): null — чат вне проекта, подсистема/флаг выключены
    // или Off-привязка персоны. Все оси — свойства владельца/сессии (инвариант ADR-012).
    ArchitectureMcpContext? ArchitectureMcp = null,
    // MCP-сервер Higgsfield (инстансное OAuth-подключение): null — не подключён или RO-персона.
    // Наличие контекста — свойство инстанса (EnsureFresh) и персоны (ReadOnly) — инвариант
    // стабильности состава не нарушается: оба стабильны в рамках сессии.
    HiggsfieldMcpContext? HiggsfieldMcp = null,
    // MCP-сервер редактора картинок: только в чате картинки (ADR-018 §2)
    ImageEditorMcpContext? ImageEditorMcp = null,
    // MCP-сервер локальной генерации (ComfyUI): null — выключен или недоступен чату
    // (см. LocalMediaMcpContext). Свойство инстанса, сессии и персоны, не хода.
    LocalMediaMcpContext? LocalMediaMcp = null,
    // MCP-сервер прогона тестов (run_tests): null — выключен или недоступен чату
    // (см. TestsMcpContext). Свойство сессии, персоны и процесса, не хода.
    TestsMcpContext? TestsMcp = null,
    // Корень сервера (AppContext.BaseDirectory, не IHostEnvironment.ContentRootPath —
    // при `dotnet run` это bin/Debug/net10.0, у IHostEnvironment — папка проекта) — для
    // BareMode: SystemPromptFile поставляется с продуктом и живёт в репозитории/публикации
    // бэкенда, а не в каждом проекте пользователя. null — тесты/старый контракт:
    // в этом случае SystemPromptFile ожидается абсолютным путём.
    string? ContentRootPath = null,
    // Корень ГЛАВНОЙ ветки проекта (project.RootPath) — отдельный от RootPath (рабочая
    // директория сессии после EffectiveRoot). У чата с отдельным worktree они расходятся:
    // CodeGraphContributor использует MainRootPath как fallback для slice графа кода
    // (ADR-003), пока граф worktree-ветки ещё не построен. null — чат вне проекта; равен
    // RootPath — обычный чат без worktree, fallback сводится к no-op.
    string? MainRootPath = null,
    // Признак «на локальном движке идёт ход»: ход на провайдере с IsLocal помечает его на
    // своё время, фоновые one-shot действия по нему уходят мимо локали
    // (LocalActionRouter.LocalBlockedByTurn). null — процесс-глобальный
    // LocalEngineBusyTracker.Instance, тот же объект, что в DI; своим экземпляром
    // пользуются только тесты, чтобы не делить признак между параллельными прогонами.
    LocalEngineBusyTracker? LocalEngineBusy = null,
    // Группа «нужен контент проекта на сервере» (ADR-016 §4: Dify, CodeGraph, досье) у
    // проекта чата работает. false — локальный проект: ход не цепляет датасет по рабочей
    // папке и не зовёт серверные контрибьюторы контента, даже если строка пути совпала
    // с серверной папкой. Считает SessionManager по ProjectCapabilities.
    bool ServerContent = true,
    // Транскрипт CLI чата лежит на диске сервера (ADR-016). false — локальный проект:
    // транскрипт живёт только на устройстве, поэтому ход не ищет его у себя (хвост
    // task-notification, живой поток субагентов, ватчер workflow, вес истории в снимке) и
    // фолбэк не переносит его между профилями — провайдера выбирает шлюз, профиль один.
    // Считает SessionManager по ProjectCapabilities.
    bool TranscriptOnServer = true,
    // Руки локального проекта (ADR-016 §7) — свойство ЧАТА, а не хода: матрица
    // ProjectCapabilities.HandsRefusal пропускает (локальный проект, устройство
    // с hands, тумблер проекта). Провайдер хода роли не играет (решение владельца 2026-09-27):
    // ClaudeSession ставит маркер рук и режим прав без bypassPermissions в одном месте и по
    // одному условию, а снимки окон отдаёт только провайдеру со зрением (vision=false — мост
    // без screenshot_control).
    // Смена признака у начатого чата — осознанный перезапуск CLI, как смена провайдера.
    bool HandsEnabled = false,
    // Адрес бэкенда, по которому СЕРВЕРНЫЙ процесс CLI видит шлюз LLM (тот же, что у
    // MCP-серверов: у песочницы — мост хоста). Нужен ходу провайдера с
    // NormalizeToolInputArrays: его ответ чинит нормализатор шлюза (ADR-016 §2, серверный ход).
    // null — серверный режим шлюза не применяется: у локального проекта шлюз ходу ставит
    // раннер устройства, а тесты без SessionManager идут напрямую, как раньше.
    string? LlmGatewayApiUrl = null,
    // MCP-сервер модуля «Звук» (ADR-021 §5): null — флаг audio-editor выключен или модуль не загружен
    AudioEditorMcpContext? AudioEditorMcp = null,
    // MCP-сервер модуля «Видео» (ADR-022 §5): null — флаг video-editor выключен или модуль не загружен
    VideoEditorMcpContext? VideoEditorMcp = null,
    // MCP-сервер plugins (ADR-031, шаг 4.1): null — подсистема plugins не загружена
    PluginsMcpContext? PluginsMcp = null,
    // MCP-сервер «Контекст чата» (ADR-023 §3.2)
    TurnContextMcpContext? TurnContextMcp = null,
    // Владелец хода (SessionManager.ResolveOwnerId); у проектной сессии Session.OwnerId пуст по контракту.
    string? OwnerId = null,
    // Каталоги плагинов владельца для --plugin-dir (ADR-031 §2.4/§2.5): набор считается
    // ТОЛЬКО от свойств сессии (владелец, персона, проект), не от хода — установка/удаление/
    // смена версии вступают в силу со следующего старта процесса CLI (инвариант 4). null —
    // подсистема выключена (IPluginDirSource не в DI) или у владельца нет включённых пакетов.
    IPluginDirSource? PluginDirSource = null,
    // Проект чата (null — чат вне проекта): уходит в IPluginDirSource для проверки локальности
    // (у локального проекта в MVP плагинов нет, ADR-016/ADR-031 §5.8).
    Project? Project = null,
    // Источник вердикта рамки хода (S2a-4): тот же шов ITurnFrameSource (S2a-1), которым
    // рамку применяют платформенные тулсеты (S2a-3). ClaudeSession зовёт его на каждый ход
    // и кладет вердикт в PromptSessionContext.Frame; вердикт — свойство проекта, а не хода:
    // рамка входит в сигнатуру запуска (доработка по ревью R-S2a-4 Major 2) — пока она
    // не менялась, живой процесс постоялен, смена рамки поднимает новый процесс с
    // подборкой новой рамки. null (тесты без SessionManager) — рамка не применяется.
    ClaudeHomeServer.Services.Access.ITurnFrameSource? FrameSource = null,
    // Корень data/ из конфигурации сервера (тот же резолв, что у sessions.json в SessionManager).
    // Нужен встроенному deny {data}/wiki/** для CLI-агента (ADR-035 §2): предикату WikiPaths в
    // DecidePermissionAsync и статическому deny в настройках запуска CLI (ClaudeRuntimeSettings).
    // Свойство инстанса, не сессии и не хода: состав deny-правил от хода не зависит — иначе
    // путь --settings мерцал бы в сигнатуре прогона и живой CLI перезапускался бы между ходами.
    // null — тесты/старый контракт: deny нет (у container-владельцев data/ в песочницу не
    // монтируется, отказ там выполнен построением).
    string? DataDir = null,
    // Политика ребёнка владельца хода (И2, ADR-041): вычисляется на КАЖДЫЙ ход, без кэша.
    // null — не ребёнок или политика не подана (тесты). Не-null — ход идёт только по API-ключу
    // записи пула из профиля, без подписки и без фолбэка (ChildRoute).
    Func<Services.ChildMode.ChildPolicySnapshot?>? ChildPolicyProvider = null,
    // Шов восстановления уточнения (W2-INTAKE): сервер сам ставит недоставленный текст в очередь
    // следующего хода — сессия замыкается в TurnProcessHost, признак «история уже записана»
    // сервер тоже держит сам (адаптер его не передаёт). Аргументы — (text, steerId).
    // true — поставлено либо уже было (дедуп по steerId); false — отказ постановки (QueueFull).
    // null — шов не подан (тесты/старый контракт): адаптер восстановление не предлагает.
    Func<string, string, Task<bool>>? RestoreSteer = null,
    // Ф3 (гейт координатора фичи): «координатор не пишет код» — Edit/Write/NotebookEdit
    // запрещены запуску, shell-запись гардится (CoordinatorWriteGuard), режим прав
    // поднимается до Auto (PermissionModeGuard). Считается ОДИН раз при сборке контекста
    // запуска (TurnLaunchContextFactory.Compose): TeamImplement.CoordinatorNoCode ИЛИ
    // ключевой чат фичи с персоной (признак шва IFeatureChatLinks). Хранимый Session.Mode
    // не переписывается: смена признака возвращает чат в режим, выбранный человеком.
    // false — гейт не действует.
    bool CoordinatorNoCode = false,
    // Ф4-доработка (R-Ф4, П6): «ключевой чат фичи с персоной» — тот же расчёт, что у
    // CoordinatorNoCode, но БЕЗ ветки штаба (штаб не координатор фичи). Нужен для stdio-
    // отката notes: гейт координатора живёт только в HTTP-тулсете, замороженный node-
    // сервер ходит в REST без признака чата — на откате координатору notes не объявляется.
    // Свойство ЗАПУСКА (не хода): смена между ходами меняет состав серверов → сигнатура
    // запуска → CLI пересоздаётся штатным механизмом (как --disallowedTools Ф3).
    bool FeatureCoordinator = false,
    // ADR-043 §3 (инвариант I4): роль оркестратора — ключевой чат фичи ИЛИ штаб с персоной.
    // Вычисляется РОВНО ОДИН раз в TurnLaunchContextFactory (там же, где FeatureCoordinator)
    // и переносится в PromptSessionContext.OrchestratorRole: гейт директивы оркестратора
    // (OrchestratorDirectiveContributor) читает этот флаг и не пересчитывает его. Свойство
    // ЗАПУСКА (не хода): смена между ходами меняет системный блок → сигнатура запуска →
    // CLI пересоздаётся штатным механизмом, prefix cache не страдает.
    bool OrchestratorRole = false,
    // Проект чата привязан к устройству — ЛОКАЛЬНЫЙ (ADR-016). Считает TurnLaunchContextFactory
    // по ProjectCapabilities.IsDeviceBound (единственная проверка локальности); в контекст
    // приходит булом, а не Project: вертикаль Llm не набирает зависимость от модели проекта
    // (тот же приём, что у ServerContent/TranscriptOnServer). Нужен фолбэк-адаптеру для
    // проектного допуска провайдеров (фича «Запрещённые провайдеры в локальных проектах», B2):
    // флаг LlmProviders:<key>:HiddenInLocalProjects действует ТОЛЬКО при true.
    // false — серверный проект или чат вне проекта: запрет не применяется.
    bool IsLocalProject = false,
    // Выбранный движок (харнесс) запуска — ключ из контракта Llm.HarnessContract
    // (claude-code | qwen-code | opencode-v2, фича «Сменные харнессы CCS», шаг H2C).
    // null или "claude-code" — прежний путь (ClaudeSession со своим фолбэком); пилоты
    // допускятся только через зарегистрированную фабрику HarnessRegistry и выключенный
    // по умолчанию флаг (harnessGate фабрики), иначе FactoryRoute даёт явный отказ
    // (неизвестный или недоступный ключ — ошибка и ноль запусков, без подмены Claude).
    // Ключ приходит готовым: H2D закрепит его за чатом в сторе, H2E считает допуск
    // запуска — фабрика выбор не переносит, а движок не участвует в резолве модели
    // (пара/effort/аккаунт — одно и то же назначение при любом ключе).
    string? HarnessKey = null,
    // Привязка родного ID движка (D-H5B-2, ремонт блокера C-H5B-2): шов в
    // SessionStore.TryBindHarness — ТА ЖЕ семантика H2D (per-chat лок стора, допуск
    // флагом alternate-harnesses, белый список ID, attempt/версия: поздний кадр старой
    // попытки и конфликт версий запись НЕ меняют). Аргументы: (nativeSessionId, attempt,
    // expectedVersion) — снимок attempt/версии вызывающий берёт из привязки чата на момент
    // вызова. true — записано (или идемпотентный повтор того же ответа); false — конфликт/
    // старый ответ; исключение — отказ допуска (отзыв флага/формат ID). Пилотный адаптер
    // вызывает шов после создания родной сессии, чтобы переживший рестарт сервера чат
    // ВОССТАНАВЛИВАЛ сессию движка, а не молча получал новую (потеря контекста).
    // nativeSessionId=null — СБРОС привязки (блокер C-D-H5B-1): вызывается после явного
    // 404 движка — привязка к движку сохраняется, родной ID теряется, и следующий запуск
    // адаптера создаёт НОВУЮ сессию (тупик «каждый ход падает 404» восстановим).
    // null (тесты без стора) — адаптер ID в привязку не пишет: после рестарта
    // восстановление невозможно (привязка остаётся пустой).
    Func<string?, int, int, bool>? BindNativeSession = null,
    // Явный режим инструментов серии H6P (задача H6W, эпик c4946503): часть снимка запуска
    // адаптера, доходит до движка через фабрику (LlmSessionAdapterFactory.FactoryRoute
    // проверяет пару «движок ↔ режим», HarnessToolModes) и адаптер (QwenSession/OpenCode
    // Session валидируют свой допуск конструктором). Значения — константы
    // HarnessToolModes: null (умолчание — текущее поведение адаптеров, ноль отличий),
    // "native" (эталон), "tools.toolSearch"/"tools.eager" (qwen-code),
    // "codemode:false"/"code-mode" (opencode-v2). Режим НЕ расширяет права и НЕ меняет
    // маршрут: список MCP и ограничение субагентов серий собираются в HarnessSeriesMcp/
    // адаптере из тех же контекстов, что и продуктовый путь (явные списки вместо умолчаний
    // движка — изоляция, а не расширение доступа). Снимок неизменяем: два конкурентных
    // хода разных серий каждого адаптера ведут per-run конфиги, смена контекста живому
    // ходу серию не подменяет (HarnessSeriesRace).
    string? HarnessToolMode = null,
    // Ask-политика прав серии H6P (подзадача 7903df30): имена действий, на которые стенд
    // обязан спросить разрешение (например "edit" у permission-deny, "notes_create" у
    // limited-persona). null/пусто — прежнее поведение адаптера (у OpenCode политика
    // агента Build: allow-all, карточек разрешений нет). Читает только OpenCodeSession:
    // кладёт `permissions` в тело POST /api/session (PermissionRule{action,resource,effect},
    // последнее совпавшее правило побеждает). Права НЕ расширяет — наоборот, из allow
    // делает ask, чтобы стенд измерял отказ, а не молчаливое исполнение. Для Claude/Qwen
    // параметр не используется: у них спрашивает собственная цепочка разрешений.
    IReadOnlyList<string>? HarnessPermissionAsk = null);
