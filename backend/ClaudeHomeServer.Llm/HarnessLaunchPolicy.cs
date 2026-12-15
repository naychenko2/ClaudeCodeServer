using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Llm.Claude;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Prompts;

namespace ClaudeHomeServer.Services.Llm;

// =================================================================================================
// Харнесс-политика (фича «Сменные харнессы CCS», шаг H2E; эпик c4946503, задача 00b21c99).
//
// Три свода допусков, который обязан пройти любой харнесс (не только эталонный claude-code), —
// вынесены из Claude/ClaudeSession.cs в одно место, чтобы пилотные адаптеры (H3A/H4A) строили
// запуск и решали права по ТОМУ ЖЕ коду, а не по копии:
//
//  1. ДОПУСК ЗАПУСКА (RefuseLaunch) — повторный допуск движка на путях запуска/реюза
//     (TurnFence пути «запуск/реюз»: TurnProcessHost.StartNewSessionAsync/EnsureProcessAsync
//     → TurnLaunchContextFactory.Compose). Флаг alternate-harnesses, область доступа привязки,
//     изоляция запуска и политика проверяются ДО побочного эффекта: отказ означает, что адаптер
//     не создан, процесс не запущен и подпись запуска не записана (ноль запусков).
//  2. ДОПУСК ДЕЙСТВИЯ (DecideToolPermission) — цепочка решения по инструменту, вынесенная из
//     ClaudeSession.DecidePermissionAsync дословно (порядок ветвей сохранён: отказ, запреты
//     проекта/вики, гарды и детская граница СИЛЬНЕЕ автоматического согласия). Claude делегирует
//     сюда чистую часть цепочки и сохраняет за собой только карточку и тайм-аут ожидания.
//  3. ТЕКСТ ХОДА (маркер автора и разбор слэш-команд) — Previously у TurnIntake был прямой
//     зависимости от Claude-вертикали (ShouldMarkHumanText/WithHumanTextMarker/IsSlashCommand);
//     текст хода нужен ЛЮБОМУ движку, поэтому хелперы нейтральны и живут здесь.
//
// Класс static (сторож формы ядра: число зависимостей ролей Services.Sessions не выросло —
// политика ничего не держит, входы передаёт вызывающий).
// =================================================================================================

/// <summary>Область доступа чата в момент запуска (снимок для сверки с привязкой, H2D).</summary>
/// <param name="OwnerId">Владелец хода/чата (тот же резолв, что у привязки).</param>
/// <param name="ProjectId">Проект чата (null — чат вне проекта).</param>
/// <param name="RootPath">Корень ПРОЕКТА — якорь области привязки (та же формула, что пишет
/// MakeHarnessBinding: Canonical(project.RootPath); у чата вне проекта — null). Канонизируется
/// внутри политики (SafePath.Canonical). Рабочая папка хода (EffectiveRoot: worktree чата)
/// якорем НЕ является: worktree — рабочая копия внутри проекта, подвязка его не меняет
/// (D-H2E, вердикт C-H2E блокер 2).</param>
/// <param name="PersonaId">Персона чата (null — без персоны).</param>
public sealed record HarnessLaunchScope(string? OwnerId, string? ProjectId, string? RootPath, string? PersonaId);

// Итог решения по инструменту: Deny/Allow — финальное поведение хода; Ask — карточка
// пользователю (её жизнь — у адаптера: ожидатель, тайм-аут, карта в ленте; в политике их нет).
public enum HarnessPermissionVerdictKind { Deny, Allow, Ask }

// Снимок входа решения по инструменту — всё, чем ветви цепочки допуска питаниялись в
// ClaudeSession.DecidePermissionAsync (вынесено в H2E дословно, порядок ветвей — инвариант).
public sealed record HarnessToolPermissionRequest
{
    public required string ToolName { get; init; }
    // input запроса (tool_input/can_use_tool): читаются командой shell-веток и путями вики.
    public JsonElement Input { get; init; }
    // Правила проекта на текущий момент (замыкание вызывающего: правка не ждёт пересборки).
    public IReadOnlyList<PermissionRule>? Rules { get; init; }
    // Эффективный режим хода (хранённый режим, поднятый гардом координатора).
    public ClaudeMode EffectiveMode { get; init; }
    // Хранимый режим сессии (ветка персоны в AcceptEdits смотрит именно на него).
    public ClaudeMode StoredMode { get; init; }
    public bool CoordinatorNoCode { get; init; }
    // data-корень инстанса для вики-отказа; null (тесты/старый контракт) — отказа нет.
    public string? DataDir { get; init; }
    // Корень сессии: относительный путь из input резолвится против него (как у CLI).
    public string RootPath { get; init; } = "";
    public bool TaskExecution { get; init; }
    public string? AutomationRuleId { get; init; }
    public string? PersonaId { get; init; }
    // «Разрешать всегда» этой сессии (список живёт на сессии, а не в памяти адаптера).
    public IReadOnlyList<string>? AutoAllowTools { get; init; }
    // Серверы-редакторы, едущие в этот ход: их инструменты авторазрешаются без карточки.
    public ImageEditorMcpContext? ImageEditorMcp { get; init; }
    public AudioEditorMcpContext? AudioEditorMcp { get; init; }
    public VideoEditorMcpContext? VideoEditorMcp { get; init; }
    public TurnContextMcpContext? TurnContextMcp { get; init; }
}

public static class HarnessLaunchPolicy
{
    // ─── 1. Допуск запуска (TurnFence пути «запуск/реюз») ─────────────────────────────────────

    // Повторный допуск движка ЗАПУСКА (H2D закрепил ключ за чатом при создании — здесь допуск
    // пересчитывается на каждом старте/переподключении: отзыв флага, смена области и недоступность
    // изоляции блокируют запуск ДО побочного эффекта). Возвращает текст отказа либо null (допущен).
    //
    // Эталонный движок (привязки нет, ключ пуст или claude-code) проходит без гейта: путь Claude
    // не меняется и не ослабляется — все проверки ниже относятся только к пилотам.
    //
    // Порядок отказов (каждый — явный текст, без тихой подмены Claude):
    //  1. неизвестный ключ — fail-closed (путь Load/TryBindHarness такой ключ не пропускает,
    //     проверка здесь — вторая линия на случай привязки, собранной в обход стора);
    //  2. флаг alternate-harnesses выключен (гейт не подан или ответил false) — умолчание;
    //  3. детский маршрут — первая волна пилотов работает только на эталоне (тот же отказ,
    //     что у фабрики FactoryRoute);
    //  4. область доступа сменилась с момента привязки (владелец, проект, канонический корень,
    //     персона) — родное состояние и запуск принадлежат области прежней привязки;
    //  5. изоляция невозможна — пилот запускается ТОЛЬКО через изолированную среду
    //     (контейнерная песочница, IIsolatedProcessLauncher: ProcessSpec, IPathMapper, чистое
    //     окружение, токен хода /gw): ни ключей провайдера, ни запасного старта на хосте.
    //     Проверяется ТИП среды, а не non-nullness лаунчера (D-H2E, вердикт C-H2E блокер 1:
    //     ForOwner/ForProject не возвращают null, старое `launcher is not null` было всегда
    //     true): local-раннер (хост сервера) и remote-раннер (устройство) изоляцией НЕ
    //     являются — пилоту не-изолированного владельца отказ до запуска;
    //  6. политика отказала: режим сессии требует возможности, которой политика не даёт
    //     (Policy — нога H2E в пересечении допусков H2C: маршрут ∩ адаптер ∩ политика).
    public static string? RefuseLaunch(
        SessionHarnessBinding? binding,
        HarnessLaunchScope current,
        string? currentOwnerId,
        IFeatureFlagGate? flagGate,
        ClaudeMode mode,
        bool isolationAvailable,
        bool childRoute,
        LlmCapabilities? policy = null)
    {
        var key = binding?.HarnessKey?.Trim();
        if (string.IsNullOrEmpty(key)
            || string.Equals(key, HarnessContract.ClaudeCode, StringComparison.Ordinal))
            return null; // эталон — прежний путь без гейта

        if (!HarnessContract.IsKnown(key))
            return $"Неизвестный движок «{binding!.HarnessKey}»: допуск только у "
                + $"{HarnessContract.ClaudeCode}, {HarnessContract.QwenCode}, {HarnessContract.OpenCodeV2}, "
                + $"{HarnessContract.OpenCodeClaudeAgent}";

        if (flagGate?.IsEnabled(currentOwnerId ?? "", FeatureFlagKeys.AlternateHarnesses) != true)
            return $"Движок «{key}» недоступен: флаг alternate-harnesses выключен (умолчание)";

        if (childRoute)
            return $"Харнесс «{key}» недоступен на детском маршруте: детский чат идёт только "
                + "эталонным движком";

        // Область доступа: владелец, проект, персона — точное сравнение; корень — КАНОНИЧЕСКИЙ
        // (SafePath.Canonical, тот же примитив, что у привязки H2D): подмена корня симлинком или
        // перенос меняют каноническую форму — рассогласование области, отказ. Якорь корня —
        // КОРЕНЬ ПРОЕКТА (не эффективный корень хода): worktree чата — рабочая копия внутри
        // области, подвязка его якорем не делает (D-H2E, вердикт C-H2E блокер 2). null-корень
        // (чат вне проекта) сверять нечем — проверка корня пропускается, как в EnsureNativeScope.
        var owner = currentOwnerId ?? "";
        if (!string.Equals(binding!.OwnerId ?? "", owner, StringComparison.Ordinal))
            return "Область доступа сменилась с момента привязки движка (владелец) — запуск "
                + "пилотного чата заблокирован, обратитесь к владельцу чата";
        if (!string.Equals(binding.ProjectId ?? "", current.ProjectId ?? "", StringComparison.Ordinal))
            return "Область доступа сменилась с момента привязки движка (проект) — запуск "
                + "пилотного чата заблокирован";
        if (binding.RootPath is { } boundRoot)
        {
            // Каноническая форма текущего корня (SafePath.Canonical — тот же примитив, что у
            // привязки H2D): перенос или подмена симлинком меняют каноническую форму — отказ.
            // Не разобралось (null) или пустой корень при привязке — fail-closed: сравнить нечем.
            var currentRoot = string.IsNullOrWhiteSpace(current.RootPath)
                ? null : SafePath.Canonical(current.RootPath);
            if (currentRoot != boundRoot)
                return "Область доступа сменилась с момента привязки движка (рабочий корень: перенос "
                    + "или симлинк) — запуск пилотного чата заблокирован, родное состояние недостоверно";
        }
        if (!string.Equals(binding.PersonaId ?? "", current.PersonaId ?? "", StringComparison.Ordinal))
            return "Область доступа сменилась с момента привязки движка (персона) — запуск "
                + "пилотного чата заблокирован";

        if (!isolationAvailable)
            return $"Изоляция запуска невозможна: харнесс «{key}» запускается только в "
                + "контейнерной песочнице (изолированная среда ILauncherFactory: ProcessSpec, "
                + "чистое окружение, токен хода /gw, без ключей провайдера); локальный (хост) "
                + "или устройственный раннер изоляцией не считается — запасной старт на хосте "
                + "пилоту запрещён";

        if (mode == ClaudeMode.Plan && policy is { SupportsPlanMode: false })
            return $"Политика отказала: харнесс «{key}» не поддерживает режим плана, а сессия "
                + "в режиме Plan — запуск заблокирован до побочного эффекта";

        return null;
    }

    // ─── 2. Допуск действия (цепочка решения по инструменту) ───────────────────────────────────

    // (Контракт решения — HarnessPermissionVerdictKind и HarnessToolPermissionRequest —
    // на уровне неймспейса, рядом с HarnessLaunchScope: публичный тип, не вложенный.)

    // ПЛАН ТЕКУЩЕГО ХОДА (преемник TodoWrite, которого CLI 2.1.226 уже не отдаёт) — нужен
    // модели, чтобы вести многошаговую работу; по нему же фронт рисует карточку чек-листа
    // и вкладку «Задачи» артефактов (computeTodos). Блокируем ТОЛЬКО у сессий-исполнителей
    // задач: там на руках задача продуктового трекера, и «закрытие» её через TaskUpdate
    // вместо mcp__tasks__tasks_complete оставило бы её висеть в inProgress навсегда
    // (страховки на этот случай в продукте нет — заведена отдельная задача).
    //
    // Граница проходит по «на руках задача трекера», а НЕ по «автономности сессии»:
    // ходы правил автоматизации персон (Info.AutomationRuleId) и делегированные ходы
    // план-инструменты получают — путать их не с чем. По той же причине план-тулы НЕ
    // добавлены в PersonaAccessPolicy.ReadOnlyDisallowed: план хода — не запись наружу
    // и не правка файлов проекта.
    //
    // Массив единственный: в цепочке допуска (DecideToolPermission) и в конструкторе
    // ClaudeSession (запрет план-тулов исполнителю) — ссылка на него отсюда, копии нет.
    internal static readonly string[] BuiltInTaskPlanTools = ["TaskCreate", "TaskUpdate"];

    // Свои MCP-серверы (mcp/*-server, mcp-dify — код этого репозитория): работа с данными
    // самого пользователя внутри системы, не внешнее действие с побочным эффектом наружу.
    // Разрешаются автоматически — иначе персоны и автоматизации вязнут в перманных
    // permission-запросах, хотя доступ уже ограничен Persona.Tools/ExtraDisallowedTools и
    // project deny-правилами (проверяются раньше, см. DecideToolPermission).
    // mcp__pmem_ — выделенные memory-серверы персон-консультантов: их запросы падают в
    // фоновый контекст сабагента, где отвечать некому — авторазрешаем.
    internal static readonly string[] BuiltInMcpServerPrefixes =
        ["mcp__tasks__", "mcp__notes__", "mcp__memory__", "mcp__personas__", "mcp__wsp__",
         "mcp__notifications__", "mcp__widgets__", "mcp__dify__", "mcp__pmem_"];

    // Полные имена инструментов dev-контура в CLI: в «Авто» разрешаются без карточки.
    internal const string RunTestsToolName = "mcp__" + McpEndpoints.TestsName + "__run_tests";
    internal const string BuildToolName = "mcp__" + McpEndpoints.DevName + "__build";
    internal const string StartStandToolName = "mcp__" + McpEndpoints.DevName + "__start_stand";
    internal const string StopStandToolName = "mcp__" + McpEndpoints.DevName + "__stop_stand";

    // Цепочка решения по инструменту (вынесена из ClaudeSession.DecidePermissionAsync дословно,
    // порядок ветвей сохранён — он и есть инвариант H2E: отказ, запреты проекта/вики, гарды
    // координатора и автоматическое согласие выстроены СТРОГО в этом порядке):
    //
    //  гард координатора (shell-запись как файл) → deny;
    //  вики-отказ CLI-агенту (абсолютный/относительный путь под {data}/wiki) → deny;
    //  правила проекта: deny → deny (ПРИОРИТЕТ над любым авто-согласием ниже);
    //  «Авто» + shell (не необратимый) → allow; «Авто» + dev-инструменты → allow;
    //  исполнитель задачи / ход правила автоматизации персоны → allow;
    //  персона в AcceptEdits → allow;
    //  свои MCP-серверы → allow;
    //  редакторы (картинки/звук/видео/контекст хода) → allow;
    //  план-инструменты хода → allow;
    //  правило проекта allow или «Разрешать всегда» → allow;
    //  иначе — Ask (карточка пользователю; жить её оставляет адаптер).
    //
    // Детская граница (_childPolicy) сюда НЕ входит намеренно: отказ детского маршрута целиком
    // живёт в гейтах запуска (RefuseLaunch, пункт 3; ChildGate фабрики), а поимённое детское
    // решение по пути (ChildPermissionDecision) — Claude-специфика. Детский ход спрашивает не
    // политику, а свою границу — ветка вызывающего раньше.
    public static HarnessPermissionVerdictKind DecideToolPermission(HarnessToolPermissionRequest r)
    {
        // Гард «координатор не пишет код сам» (Э7-фикс, Ф3): жёстче project-правил и «всегда
        // разрешать» — иначе достаточно один раз кликнуть «Разрешить всегда» на Bash, и
        // настройка перестаёт что-либо значить.
        if (r.CoordinatorNoCode
            && CoordinatorWriteGuard.IsShellTool(r.ToolName)
            && r.Input.ValueKind == JsonValueKind.Object
            && r.Input.TryGetProperty("command", out var cmdEl)
            && cmdEl.ValueKind == JsonValueKind.String
            && CoordinatorWriteGuard.LooksLikeFileWrite(cmdEl.GetString()))
            return HarnessPermissionVerdictKind.Deny;

        // Жёсткий отказ CLI-агенту по абсолютному {data}/wiki/** (ADR-035 §2, S1c): сильнее
        // project-правил, «всегда разрешать» и авто-allow исполнителя задачи — единственный
        // писатель вики это Хранитель. Статически записан в настройках запуска CLI
        // (ClaudeRuntimeSettings.WikiDenyRules); эта ветка — серверный backstop.
        if (IsWikiWriteDenied(r)) return HarnessPermissionVerdictKind.Deny;

        // Правила проекта: deny приоритетнее; allow — авто-разрешить; null — спросить.
        var ruleDecision = PermissionRuleEvaluator.Evaluate(r.Rules, r.ToolName, r.Input);
        if (ruleDecision == "deny") return HarnessPermissionVerdictKind.Deny;

        // Режим «Авто» обещает «действует сам»: shell-команды разрешаем без карточки,
        // необратимые (стоп-список IrreversibleCommandGuard) — как раньше спрашивают.
        // Строго ПОСЛЕ deny-правил проекта: явный запрет сильнее авто-разрешения.
        if (ruleDecision == null
            && r.EffectiveMode == ClaudeMode.Auto
            && IrreversibleCommandGuard.IsShellTool(r.ToolName)
            && r.Input.ValueKind == JsonValueKind.Object
            && r.Input.TryGetProperty("command", out var autoCmdEl)
            && autoCmdEl.ValueKind == JsonValueKind.String
            && !IrreversibleCommandGuard.LooksIrreversible(autoCmdEl.GetString()))
            return HarnessPermissionVerdictKind.Allow;

        // Прогон тестов и сборка в «Авто» — как безопасный Bash: без карточки. Только эти
        // инструмента, другие MCP сюда не расширять. Персону без Bash/ReadOnly режут узел
        // (BuildTestsContext) и сам вызов (TestsToolset, DevToolset) — авто-разрешение не обходит.
        if (ruleDecision == null
            && r.EffectiveMode == ClaudeMode.Auto
            && (string.Equals(r.ToolName, RunTestsToolName, StringComparison.Ordinal)
                || string.Equals(r.ToolName, BuildToolName, StringComparison.Ordinal)
                || string.Equals(r.ToolName, StartStandToolName, StringComparison.Ordinal)
                || string.Equals(r.ToolName, StopStandToolName, StringComparison.Ordinal)))
            return HarnessPermissionVerdictKind.Allow;

        // Сессия-исполнитель задачи или ход правила автоматизации персоны работают автономно —
        // отвечать на карточку некому. Разрешаем ВСЕ: deny-правило проекта выше учтено, а права
        // персоны уже ограничены Persona.Tools и ExtraDisallowedTools.
        if (ruleDecision == null && (r.TaskExecution || r.AutomationRuleId is not null))
            return HarnessPermissionVerdictKind.Allow;

        // Чат с персоной в AcceptEdits — автономный собеседник (решение 22.10): без карточек
        // согласия. Deny-правила проекта (выше), ExtraDisallowedTools и ограничения персоны
        // (Persona.Tools, Access) остаются; карточка — только у чатов без персоны и у
        // Default/Plan, выбранных человеком; «Авто» не трогаем.
        if (ruleDecision == null && r.PersonaId is not null && r.StoredMode == ClaudeMode.AcceptEdits)
            return HarnessPermissionVerdictKind.Allow;

        // Свои MCP-серверы — без карточки (см. BuiltInMcpServerPrefixes).
        if (ruleDecision == null
            && Array.Exists(BuiltInMcpServerPrefixes, p => r.ToolName.StartsWith(p, StringComparison.Ordinal)))
            return HarnessPermissionVerdictKind.Allow;

        // Редактор картинок (ADR-019 §4), звук (ADR-021 §5), видео (ADR-022), контекст хода:
        // запуски видны в ленте, список авторазрешения — из контекста хода, не из сессии.
        if (ruleDecision == null && IsEditorAutoAllowed(r.ImageEditorMcp?.AutoAllowTools, r.ToolName))
            return HarnessPermissionVerdictKind.Allow;
        if (ruleDecision == null && IsEditorAutoAllowed(r.AudioEditorMcp?.AutoAllowTools, r.ToolName))
            return HarnessPermissionVerdictKind.Allow;
        if (ruleDecision == null && IsEditorAutoAllowed(r.VideoEditorMcp?.AutoAllowTools, r.ToolName))
            return HarnessPermissionVerdictKind.Allow;
        if (ruleDecision == null && IsEditorAutoAllowed(r.TurnContextMcp?.AutoAllowTools, r.ToolName))
            return HarnessPermissionVerdictKind.Allow;

        // План текущего хода (BuiltInTaskPlanTools) — тоже без карточки: побочных эффектов вне
        // сессии нет, а спрашивать пришлось бы на КАЖДЫЙ шаг плана.
        if (ruleDecision == null
            && Array.Exists(BuiltInTaskPlanTools, t => string.Equals(t, r.ToolName, StringComparison.Ordinal)))
            return HarnessPermissionVerdictKind.Allow;

        // «Всегда разрешать» этого чата: список читается с ЖИВОЙ сессии (тот же объект, что
        // держит SessionManager) — свежий на каждый запрос, переживает рестарт сервера.
        if (ruleDecision == "allow"
            || r.AutoAllowTools?.Contains(r.ToolName, StringComparer.OrdinalIgnoreCase) == true)
            return HarnessPermissionVerdictKind.Allow;

        return HarnessPermissionVerdictKind.Ask;
    }

    // Встроенный deny записи в вику (ADR-035 §2): Edit/Write/NotebookEdit по пути под
    // {data}/wiki/ этого инстанса. Отказ по абсолютному пути, не по маске «/Вики/» — предикат
    // WikiPaths канонический (символьные ссылки, «..», регистр), тот же, что в NotesService
    // и FileService. file_path относительным присылает сам CLI (он резолвит его к своему cwd —
    // корню сессии, не cwd серверного процесса), поэтому относительный путь предваряем корнем
    // сессии, иначе IsWikiPath резолвил бы его к текущему каталогу сервера.
    // DataDir null (тесты/старый контракт) — отказа нет: data-корень нечем проверить.
    //
    // D-H3B BLOCKER 4 (вердикт C-H3B): жёсткая ветвь узнаёт и SHELL-инструменты —
    // Bash/PowerShell (эталон) и run_shell_command (пилот qwen-code; связь с H5B: мост
    // прав пустит его запросы в эту цепочку). У shell путь файла живёт внутри command,
    // а статические deny-правила запуска CLI (WikiDenyRules эталона) закрывают лишь
    // файловые инструменты — shell-запись вики проходила бы мимо серверного backstop'а.
    private static bool IsWikiWriteDenied(HarnessToolPermissionRequest r)
    {
        if (r.DataDir is null) return false;
        if (CoordinatorWriteGuard.IsShellTool(r.ToolName) && ShellCommandWritesWiki(r)) return true;
        var pathKey = r.ToolName switch
        {
            "Edit" or "Write" => "file_path",
            "NotebookEdit" => "notebook_path",
            _ => null,
        };
        if (pathKey is null
            || r.Input.ValueKind != JsonValueKind.Object
            || !r.Input.TryGetProperty(pathKey, out var pathEl)
            || pathEl.ValueKind != JsonValueKind.String)
            return false;
        var path = pathEl.GetString();
        if (string.IsNullOrWhiteSpace(path)) return false;
        if (!Path.IsPathFullyQualified(path)) path = Path.Combine(r.RootPath, path);
        return WikiPaths.IsWikiPath(path, r.DataDir);
    }

    // Токен-кандидат: путь с диском Windows («D:\...») либо POSIX-путь/хвост с $ и ~
    // (переменные и домашний каталог на сервере НЕ разрешимы — см. fail-closed ниже).
    // Разделители POSIX и Windows; регистр и канонизацию даёт WikiPaths.
    private static readonly Regex ShellWikiPathToken = new(
        @"[A-Za-z]:[/\\][\w.\-~/\\]+|[\w.\-~/\\$]+[/\\][\w.\-~/\\$]+", RegexOptions.Compiled);

    // Shell-команда с синтаксисом записи И токеном пути под {data}/wiki — запись в вику.
    // Чтение через shell (cat/grep без редиректа и tee) не ловится: гейт — на запись.
    // Эвристика консервативна в духе CoordinatorWriteGuard: подтверждённые способы записи,
    // инлайн-интерпретаторы (python -c, node -e) — вне зоны, тот же документированный
    // предел, что у гарда координатора (координатор — не состязательный противник).
    private static bool ShellCommandWritesWiki(HarnessToolPermissionRequest r)
    {
        if (r.Input.ValueKind != JsonValueKind.Object
            || !r.Input.TryGetProperty("command", out var cmdEl)
            || cmdEl.ValueKind != JsonValueKind.String) return false;
        var command = cmdEl.GetString();
        if (string.IsNullOrWhiteSpace(command)) return false;
        if (!CoordinatorWriteGuard.LooksLikeFileWrite(command)) return false;
        foreach (Match m in ShellWikiPathToken.Matches(command))
        {
            var token = m.Value;
            // Fail-closed (D3-H3B BLOCKER 2, вердикт C-D-H3B): $VAR и ~ на сервере НЕ
            // разрешимы — такой токен может быть путём в вику; ложный отказ безопаснее
            // пропуска (та же философия, что у fail-closed WikiPaths и гарда координатора).
            if (token[0] is '$' or '~') return true;
            // Форма с диском Windows на не-родном ране («D:\...» на linux-ране): префикс
            // неразрешим на этом хосте — токен с сегментом «wiki» отказываем. На родном
            // ране токен полностью квалифицирован — решает IsWikiPath ниже (как раньше).
            if (HasWindowsDrivePrefix(token) && !Path.IsPathFullyQualified(token)
                && HasWikiSegment(token)) return true;
            var path = Path.IsPathFullyQualified(token) ? token : Path.Combine(r.RootPath, token);
            if (WikiPaths.IsWikiPath(path, r.DataDir!)) return true;
        }
        return false;
    }

    // «D:\...» / «D:/...» — токен с диска: одна латинская буква, двоеточие, разделитель.
    private static bool HasWindowsDrivePrefix(string token) =>
        token.Length >= 3
        && token[0] is >= 'A' and <= 'Z' or >= 'a' and <= 'z'
        && token[1] == ':'
        && token[2] is '/' or '\\';

    // В токене есть сегмент пути «wiki» (регистр не учитывается — «data/Wiki/…» не способ
    // обойти гейт, та же семантика, что у WikiPaths.IsWikiPath).
    private static bool HasWikiSegment(string token) =>
        token.Split(['/', '\\'], StringSplitOptions.RemoveEmptyEntries)
            .Any(s => string.Equals(s, WikiPaths.DirName, StringComparison.OrdinalIgnoreCase));

    // Инструмент редактора без карточки: только если сервер едет в этот ход и тулсет объявил
    // инструмент в своём авторазрешении (сверка — Ordinal, как в модулях-источниках списков).
    internal static bool IsEditorAutoAllowed(IReadOnlyList<string>? autoAllowTools, string toolName) =>
        autoAllowTools?.Contains(toolName, StringComparer.Ordinal) == true;

    // ─── 3. Текст хода: маркер автора и разбор слэш-команд ────────────────────────────────────

    // Раньше — public static в ClaudeSession (вызывал их TurnIntake прямо из Main) — H2E
    // нейтрализует текст хода: маркер и разбор команд нужны ЛЮБОМУ движку, прямой зависимости
    // ядра сессий от Claude-вертикали больше нет. Формат маркера — контракт фронтенда и прокси
    // (шаг 3 сжатия): хеш N кодовых точек (EnumerateRunes) и первых 8 hex SHA-256 сырого
    // текста; цитата маркера в заметке/recall хеш не проходит.
    public const string HumanTextMarkerFormat = "<!-- ccs:human-text chars={0} sha={1} -->";

    // Вставка маркера непосредственно перед сырой репликой: маркер + "\n" + сырой текст.
    // Вызывается при сборке текста хода (BuildCliTurnText), где сырой текст ещё отдельна
    // от обвязки и вложений (AttachmentInliner) — N и sha относятся ТОЛЬКО к сырой реплике.
    public static string WithHumanTextMarker(string rawText)
    {
        var chars = rawText.EnumerateRunes().Count();
        var sha = Convert.ToHexString(
            System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(rawText)))[..8]
            .ToLowerInvariant();
        return string.Format(CultureInfo.InvariantCulture, HumanTextMarkerFormat, chars, sha) + "\n" + rawText;
    }

    // Маркер реплики человека ставится только на прозу человека — там, где его защита имеет
    // смысл. Не ставим:
    //  • на слэш-команды/скиллы (команда — не поправка, её дословная защита не нужна, а
    //    разворот скилла важнее: маркер первой строкой ломал бы распознавание);
    //  • на не-человеческие ходы: auto (автоматика), systemDirective (цикл «до готово»,
    //    доклады), ходы с senderPersonaId (реплики персон в групповом чате).
    public static bool ShouldMarkHumanText(string rawText, bool auto, bool systemDirective, string? senderPersonaId)
    {
        if (auto || systemDirective || senderPersonaId is not null) return false;
        return !IsSlashCommand(rawText);
    }

    // Слэш-команда/скилл: сырой текст после TrimStart() начинается с '/'. Единый предикат для
    // маркера реплики и хвоста хода: всё, что приклеено перед командой, ломает её
    // распознавание в CLI (/compact превращается в обычную реплику).
    public static bool IsSlashCommand(string rawText) => rawText.TrimStart().StartsWith('/');
}

// ─── 4. Серии H6P: переключатели инструментов движков (задача H6W, эпик c4946503) ───────────
//
// Режим инструментов серии — ЯВНЫЙ параметр запуска адаптера (LlmSessionContext.
// HarnessToolMode, хвост снимка): фабрика проверяет пару «движок ↔ режим» (Validate ниже
// и допуск запуска в FactoryRoute), адаптер — свой допуск конструктором. По умолчанию
// (null) поведение адаптеров не меняется НИЧЕГО: секции серий в конфиги не пишутся.
// Инвариант H6W: «режим серии не расширяет права и не меняет маршрут» — режимы ниже
// ничего не разрешают и не запрещают по правиламам, они лишь МЕНЯЮТ форму доставки
// инструментов движка (отложенные схемы / ранние схемы / Code Mode / прямые вызовы);
// списки MCP серий (HarnessSeriesMcp) строятся из ТЕХ ЖЕ контекстов, что и продуктовый
// путь (ClaudeSession.cs: tasks/notes/dify http-ветки), то есть явные списки
// ограничивают поверхность серией, а не расширяют её.

/// <summary>Константы и проверка пары «движок ↔ режим инструментов» серий H6P (задача H6W).
/// Значения ToolMode совпадают с метками HarnessEngineSeries (Mcp.Tests, HarnessRunDriver).
/// Пару проверяет фабрика (LlmSessionAdapterFactory.FactoryRoute) ДО создания адаптера и
/// каждый адаптер повторно у себя в конструкторе (fail-closed: адаптер, собранный в обход
/// фабрики, чужой режим не примет).</summary>
public static class HarnessToolModes
{
    /// <summary>Эталон: claude-code, прежняя поверхность (ClaudeSession HarnessToolMode
    /// не читает; серия-1 фиксирует намерение запуском эталонного движка).</summary>
    public const string Native = "native";

    /// <summary>qwen-code, серия 2: отложенные схемы — все не-исключённые built-in тулзы
    /// уходят за мост tool_search+tool_call (tools.eager: [] — ЯВНО пустой список
    /// откладывает всё не-исключённое; settingsSchema.ts:3505-3512).</summary>
    public const string QwenToolSearch = "tools.toolSearch";

    /// <summary>qwen-code, серия 3: инструменты в первом запросе — built-in словарь
    /// харнесса остаётся eager (tools.eager: список QwenEagerBuiltInTools), остальное —
    /// за мостом.</summary>
    public const string QwenEager = "tools.eager";

    /// <summary>opencode-v2, серия 4: прямые вызовы MCP (codemode:false в конфиге scope'а).</summary>
    public const string OpenCodeDirect = "codemode:false";

    /// <summary>opencode-v2, серия 5: тулзы MCP через Code Mode (codemode:true).
    /// Трасса прав (карточка 3703f9fb): вложенный вызов идёт через тот же ЛИСТОВОЙ
    /// permission.assert (tool/mcp.ts:105), цепочка: codemode/tool.ts:748 → tool.ts:665-666
    /// → tool.ts:363-385 → executeTool tool.ts:314-334 → tool/runtime.ts:96 (единственное
    /// место вызова execute в ядре); codemode/tool.ts:745 permission.nested — НЕ проверка,
    /// а атрибуция вложенного вызова (пометка для показа на строке родителя,
    /// permission.ts:172-176, 236-246). Допуск серии-5 — решение карточки 3703f9fb
    /// (Архитектор); машиночитаемая пометка — HarnessToolModes.OpenCodeCodeModeAdmission.</summary>
    public const string OpenCodeCodeMode = "code-mode";

    /// <summary>Машиночитаемая пометка решения о допуске серии-5 (D15-H6W, minor вердикта
    /// C-H6W кандидат 12): решение — карточка 3703f9fb (Архитектор): серия 5 допущена к
    /// прогонам H6P, равная по замеру и отдельная по вердикту. H6R берёт допуск отсюда,
    /// а не из прозы; отзыв решения — правка ЭТОЙ строки (видна в диффе), а не переписанный
    /// комментарий. Формулировка про права — из решения: «вложенный вызов идёт через тот же
    /// листовой permission.assert» (не «каждый вызов спрашивает разрешение»).</summary>
    public const string OpenCodeCodeModeAdmission =
        "admission series-5 (opencode-v2 → code-mode): допущена к прогонам H6P — "
        + "решение карточки 3703f9fb (равная по замеру, отдельная по вердикту); "
        + "права: вложенный вызов идёт через тот же листовой permission.assert "
        + "(tool/mcp.ts:105; цепочка codemode/tool.ts:748 → tool.ts:665-666 → 363-385 "
        + "→ 314-334 → tool/runtime.ts:96), permission.nested (codemode/tool.ts:745) — "
        + "атрибуция вызова, не проверка; стенд: политика allow-all (агент Build) — "
        + "карточек разрешений в живых прогонах серий 4/5 нет, двойник проверяет адаптер CCS; "
        + "живая проверка поведения тега — H6P";

    /// <summary>Пять режимов (порядок — как HarnessEngineSeries.All).</summary>
    public static readonly IReadOnlyList<string> All =
        [Native, QwenToolSearch, QwenEager, OpenCodeDirect, OpenCodeCodeMode];

    /// <summary>Встроенные инструменты qwen-code (имена ToolNames тега v0.29.10), которые
    /// серия tools.eager оставляет в первом запросе. Мост tool_search/tool_call,
    /// plan-mode тулзы, task_stop и MCP-тулзы сюда НЕ входят: тег их от allowlist'а
    /// не зависит (settingsSchema.ts:3512), MCP-тулзы поднимает alwaysLoadTools серий.</summary>
    public static readonly string[] QwenEagerBuiltInTools =
        ["read_file", "grep_search", "glob", "edit", "run_shell_command", "agent"];

    /// <summary>Пустой/пробельный режим — то же, что отсутствие (умолчание адаптера).</summary>
    public static string? Normalize(string? mode) =>
        string.IsNullOrWhiteSpace(mode) ? null : mode.Trim();

    public static bool IsKnown(string mode) =>
        All.Contains(mode, StringComparer.Ordinal);

    /// <summary>Движок, которому принадлежит режим; неизвестный режим — null.</summary>
    public static string? EngineOf(string mode) => mode switch
    {
        Native => HarnessContract.ClaudeCode,
        QwenToolSearch or QwenEager => HarnessContract.QwenCode,
        OpenCodeDirect or OpenCodeCodeMode => HarnessContract.OpenCodeV2,
        _ => null,
    };

    /// <summary>Проверка пары «движок ↔ режим»: неизвестный режим или чужой движок —
    /// HarnessIncompatibleException ДО запуска (ноль процессов, без тихой подмены режима
    /// или движка). null-режим не проверяется: умолчание адаптера — легальный путь
    /// (прежнее поведение, H6W его не меняет).</summary>
    public static void Validate(string harnessKey, string? mode)
    {
        if (mode is null) return;
        if (!IsKnown(mode))
            throw new HarnessIncompatibleException(
                $"Неизвестный режим инструментов серии «{mode}»: известные — "
                + string.Join(", ", All) + ". Неподдерживаемый режим не подменяется молча.");
        if (!string.Equals(EngineOf(mode)!, harnessKey, StringComparison.Ordinal))
            throw new HarnessIncompatibleException(
                $"Режим инструментов «{mode}» принадлежит движку «{EngineOf(mode)}», "
                + $"а запуск идёт через «{harnessKey}»: смешение серий двух движков "
                + "отклонено до запуска (режим серии — часть снимка запуска, H6W).");
    }
}

// Запись явного MCP-сервера серии: ключ (wire-имя в конфиге движка), URL эндпоинта
// CCS и заголовки авторизации вызывающего. Transport — схема доставки: "http"
// (streamable http — Kestrel-эндпоинты) либо "sse".
public sealed record HarnessSeriesMcpServer(
    string Key, string Url, IReadOnlyDictionary<string, string> Headers, string Transport = "http");

/// <summary>Явные списки MCP серий H6W (задача H6W): «mcp:notes, mcp:tasks,
/// mcp:knowledge, crowd-набор снимка mcp-crowd». Источники — ТЕ ЖЕ контексты хода, что
/// у продуктовой http-ветки ClaudeSession (tasks :1904-1918, notes :1967-1981,
/// dify :2611-2622): адрес API, фабрика сервисного токена (ADR-012 волна 2 — токен
/// запрашивается на каждую сборку конфига, не запекается) и хвост сессии-вызывателя
/// (McpEndpoints.EndpointFor с X-Caller-Session-Id — тулсет резолвит проект/персону
/// живьём). Продуктовые серверы серий ЖЕСТКО гейтуются тем же http-гейтом, что и
/// продуктовая ветка эталона (UseHttp контекста И живой рубильник Mcp:HttpTransport —
/// D15-H6W, minor вердикта C-H6W кандидат 1): у серии нет stdio-отката (изолированный
/// профиль node не несёт), поэтому при выключенном рубильнике или UseHttp=false
/// сервер в серии НЕ объявляется (fail-closed: тулза исчезает у модели, но не уходит
/// молча в http в обход отката). Crowd-записи реестра — исключение: Transport там
/// выбор владельца по записи, и продукт рубильником реестр не гейтит вовсе
/// (ClaudeSession пишет записи реестра как есть) — passthrough намеренный.
/// Ключи серий: "notes"/"tasks" совпадают с wire-именами продуктовых серверов,
/// "knowledge" — поверхность баз знаний Dify (эндпоинт /mcp/dify/…, DifyName):
/// ключ серии — wire-имя в конфиге движка, маршрут эндпоинта задаёт URL, не ключ.
/// Crowd-набор снимка (mcp-crowd) — серверы личного реестра владельца
/// (context.ExternalMcpProvider, шов H6L): http/sse-записи проходят как есть
/// (Key/Url/Headers уже развёрнуты, McpSecretStore), stdio-записи серия НЕ объявляет
/// (изолированный профиль пилота не несёт ни node, ни путей хоста — fail-closed,
/// сервер просто отсутствует в списке). Коллизии ключей: продуктовые серверы
/// ПЕРВЕНСТВУЮТ реестру (тот же порядок, что в ClaudeSession: встроенные ставятся
/// последними и выигрывают — :1801-1804).</summary>
public static class HarnessSeriesMcp
{
    public static IReadOnlyList<HarnessSeriesMcpServer> Build(LlmSessionContext context,
        string callerSessionId)
    {
        var result = new List<HarnessSeriesMcpServer>();

        void AddProduct(string key, string serverName, string apiUrl, Func<string> tokenFactory) =>
            result.Add(new HarnessSeriesMcpServer(key,
                McpEndpoints.EndpointFor(apiUrl, serverName, callerSessionId),
                new Dictionary<string, string>(StringComparer.Ordinal)
                {
                    // Сервисный токен владельца — на каждую сборку (ADR-012 волна 2):
                    // захваченный JWT у долгоживущего чата истекал бы и сервер отвечал 401.
                    // ЖИВОЙ процесс этот токен обновляет отпечатком снимка запуска
                    // (AuthFingerprint ниже, D15-H6W блокер): смена заголовков делает
                    // адаптер устаревшим, и он пересоздаётся с новым конфигом движка.
                    ["Authorization"] = $"Bearer {tokenFactory()}",
                    [McpEndpoints.CallerSessionHeader] = callerSessionId,
                }));

        // http-гейт серии — тот же, что у продуктовой ветки эталона (ClaudeSession:
        // tasksHttp/notesHttp/difyHttp = UseHttp контекста && живой рубильник
        // HttpMcpEnabledProvider, ClaudeSession.cs:1570-1578). Рубильник null
        // (тесты без SessionManager) — включён, как в LlmSessionContext.
        var httpOn = context.HttpMcpEnabledProvider?.Invoke() ?? true;

        if (context.NotesMcp is { UseHttp: true } notes && httpOn)
            AddProduct("notes", McpEndpoints.NotesName, notes.ApiUrl, notes.TokenFactory);
        if (context.TasksMcp is { UseHttp: true } tasks && httpOn)
            AddProduct("tasks", McpEndpoints.TasksName, tasks.ApiUrl, tasks.TokenFactory);
        if (context.DifyMcp is { UseHttp: true } dify && httpOn)
            AddProduct("knowledge", McpEndpoints.DifyName, dify.ApiUrl, dify.TokenFactory);

        // Crowd-набор снимка (mcp-crowd): http/sse-серверы реестра — passthrough.
        // stdio-запись серия пропускает (изолированный профиль её не исполнит).
        var external = context.ExternalMcpProvider?.Invoke();
        if (external is not null)
            foreach (var srv in external.Servers)
            {
                if (string.Equals(srv.Transport, "stdio", StringComparison.OrdinalIgnoreCase))
                    continue;
                if (result.Any(r => string.Equals(r.Key, srv.Key, StringComparison.Ordinal)))
                    continue; // продукт первенствует реестру (порядок ClaudeSession :1801-1804)
                result.Add(new HarnessSeriesMcpServer(srv.Key, srv.Url ?? "",
                    srv.Headers, srv.Transport.ToLowerInvariant()));
            }

        return result;
    }

    // Отпечаток авторизации MCP-записей (D15-H6W, блокер вердикта C-H6W кандидат 9):
    // One-way снимок (key, transport, url, отсортированные заголовки) в SHA-256 —
    // продуктовая идиома AuthVersion из отпечатка запуска (ClaudeSession.cs:1838-1840,
    // LlmSessionContext.cs:241-242): заголовки серии ЗАПЕКАЮТСЯ в конфиг движка на
    // старте процесса (OpenCodeProcess.cs:314-317), адаптер живёт между ходами
    // (TurnProcessHost.cs:215) — без отпечатка истёкший baked-токен (OAuth-заголовок
    // реестра с TTL часы; сервисный JWT — 7 сут, McpEndpoint.GetServiceToken) оставил
    // бы живой процесс с 401 от MCP-вызовов до конца его жизни. Сам секрет в отпечаток
    // не попадает обратно (SHA-256 необратим), в конфиг и журналы не пишется — отпечаток
    // живёт только в памяти адаптера. Стабилен, пока записи не менялись (тёплый процесс
    // не тревожится): порядок серверов и заголовков в словаре на форму не влияет.
    public static string AuthFingerprint(
        IEnumerable<(string Key, string Transport, string Url,
            IReadOnlyDictionary<string, string>? Headers)> servers)
    {
        var sb = new StringBuilder();
        foreach (var s in servers.OrderBy(s => s.Key, StringComparer.Ordinal))
        {
            sb.Append(s.Key).Append('\u0000').Append(s.Transport).Append('\u0000')
                .Append(s.Url).Append('\u0000');
            if (s.Headers is { Count: > 0 })
                foreach (var (name, value) in s.Headers.OrderBy(kv => kv.Key, StringComparer.Ordinal))
                    sb.Append(name).Append('=').Append(value).Append('\u0001');
            sb.Append('\n');
        }
        return Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(
            System.Text.Encoding.UTF8.GetBytes(sb.ToString())));
    }

    // Тот же отпечаток по списку серийных записей (тесты и вызывающие, которым не нужен
    // промежуточный словарь конфига движка).
    public static string AuthFingerprint(IReadOnlyList<HarnessSeriesMcpServer> servers) =>
        AuthFingerprint(servers.Select(s =>
            (s.Key, s.Transport, s.Url, (IReadOnlyDictionary<string, string>?)s.Headers)).ToList());
}
