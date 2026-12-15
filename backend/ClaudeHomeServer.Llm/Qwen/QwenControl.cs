using System.Collections.Concurrent;

namespace ClaudeHomeServer.Services.Llm.Qwen;

// =================================================================================================
// Управление харнесса qwen-code (фича «Сменные харнессы CCS», шаг H3B; эпик c4946503).
//
// Два слоя файла:
//  1. QwenControlMatrix — сверка каждого пути управления/запуска с исходниками тега
//     @qwen-code/qwen-code v0.29.10 (headlessSession.ts, controlStream.ts, sessionPermissionChannel.ts,
//     permission.ts, sessionResume.ts, sessionSlashCommands.ts, streamJsonOutput.ts,
//     utils/controlProtocol.ts). Статус пути — ЧЕСТНЫЙ: отложенная схема не запрещена
//     (механизм адаптера реализован и протестирован на синтетических кадрах), но и не выдан
//     за работающий (канал в текущей конфигурации запуска отсутствует — трасса в Reason).
//  2. QwenPendingControls — реестр отложенных control-ответов (карточки прав): один ответ
//     на ID в рамках попытки/хода; повторный ID, запоздалый ответ после отмены/смерти/рестарта
//     и ответ чужой попытки отклоняются (QwenReplyRace). Тайм-аут, отмена и рестарт гасят
//     ожидание; сбой записи — отказ без повтора.
//
// Инвариант H2E (HarnessLaunchPolicy.DecideToolPermission) наследуется КАК ЕСТЬ: цепочка
// решения по инструменту (отказ → запреты проекта/вики → гарды → авто-согласие → Ask) lives
// в политике, адаптер зовёт её и сохраняет за собой только карточку, ожидатель и тайм-аут —
// тот же порядок, что у эталона (ClaudeSession.DecidePermissionAsync :3497-3568).
// =================================================================================================

// Пути управления и запуска пилота qwen-code — инвариант H3B (постановка шага:
// «control_request/can_use_tool → control_response, вопрос/отмена, MCP, встроенный инструмент
// и субагент, interrupt, setModel, resume, сжатие → QwenControlCase(путь)»). Поверх —
// поверхности запуска, проверяемые отдельно («initialPrompt, Skills, Hooks, память, effort
// и списки потомков»).
internal enum QwenControlCase
{
    // ─── Пути управления ─────────────────────────────────────────────────────────────────────
    PermissionCard,    // control_request/can_use_tool → control_response (карточка прав)
    Question,          // вопрос с вариантами (AskUserQuestion/options) и его отмена
    PlanApproval,      // решение по плану (ExitPlanMode)
    Interrupt,         // остановка на генерации/инструменте/ожидании
    SetModel,          // смена модели
    SetPermissionMode, // смена режима прав на лету
    Resume,            // восстановление родной сессии движка (--resume)
    Compact,           // сжатие контекста (/compact)
    Steer,             // уточнение ИДУЩЕГО хода (mid-turn input)
    Mcp,               // MCP-инструменты (вызовы и карточки)
    BuiltInTool,       // встроенные инструменты движка
    Subagent,          // субагенты (потомки) и их запросы

    // ─── Поверхности запуска (проверяются отдельно) ───────────────────────────────────────────
    InitialPrompt,     // начальный промпт сессии
    Skills,            // скиллы
    Hooks,             // хуки
    Memory,            // память (контекстные файлы)
    Effort,            // усилие рассуждений
    DescendantLists,   // явные списки потомков (субагенты)
}

// Статус пути в текущей конфигурации запуска (headless stream-json, H3A-состав флагов).
internal enum QwenControlStatus
{
    // Механизм реализован адаптером и работает в текущей конфигурации.
    Available,
    // Применяется только перезапуском прогона (подпись запуска: --model, режим, resume).
    RestartOnly,
    // В текущей конфигурации решает движок ВНУТРИ (внешнего канала нет); отказ fail-closed.
    EngineInternal,
    // Механизма у тега в этой конфигурации нет вовсе (отложенная схема — не запрет, трасса в Reason).
    Unsupported,
    // Требует моста/смены транспорта (именованный permission-tool или qwen serve) —
    // серьёзное изменение: согласовать и переоценить, не automático.
    NeedsCoordination,
    // Поверхность запуска не доставляется пилоту (изолированный профиль/конфигурация хода).
    NotDelivered,
}

// Вердикт пути: статус + трасса (почему — с ссылкой на исходник тега v0.29.10).
internal sealed record QwenControlVerdict(QwenControlCase Case, QwenControlStatus Status, string Reason);

// Сверка путей с тегом. Reason — доказательная трасса (файл:строка тега), не пересказ.
internal static class QwenControlMatrix
{
    public static IReadOnlyList<QwenControlVerdict> All { get; } =
    [
        Verdict(QwenControlCase.PermissionCard, QwenControlStatus.NeedsCoordination,
            "Канал can_use_tool у тега есть только как --permission-prompt-tool stdio "
            + "(controlStream.ts StdioPermissionChannel), но он НЕсовместим с --input-format "
            + "stream-json (headlessSession.ts:274-282 — FatalError). Без флага canUseTool=undefined "
            + "(headlessSession.ts:643-652): движок судит сам, ask-вердикты при «没人可问» "
            + "ОТКАЗЫВАЮТСЯ (sessionPermissionChannel.ts:110-111). Мост для прав CCS — именованный "
            + "permission-tool (permission.ts:42-155, совместим со stream-json) или qwen serve "
            + "(packages/cli/src/serve/routes/permission.ts): серьёзная смена транспорта — "
            + "согласовать и переоценить, не автоматический переход. Механизм адаптера "
            + "(реестр+карточка+цепочка H2E) реализован и протестирован на синтетических кадрах."),
        Verdict(QwenControlCase.Question, QwenControlStatus.Unsupported,
            "Вопросы движок гасит сам: elicit → ({action:'cancel'}) в headless "
            + "(headlessSession.ts:658); elicitation_complete — только уведомление (wire messages.ts). "
            + "Карточка вопроса с вариантами в текущей конфигурации не показывается; механизм адаптера "
            + "(AskQuestionMessage + control_response allow/updatedInput — зеркало эталона "
            + "ClaudeSession.cs:3184-3195, 3236-3264) отложен до моста прав и протестирован "
            + "синтетическим кадром."),
        Verdict(QwenControlCase.PlanApproval, QwenControlStatus.Unsupported,
            "Headless отклоняет /plan фиксированным отказом (headlessSession.ts:718-736 "
            + "emitPlanRejection — тот же факт, что зафиксирован в H3A для SupportsPlanMode=false). "
            + "Обработчик карточки плана в адаптере — зеркало эталона (ClaudeSession.cs:3199-3217), "
            + "срабатывает только если кадр всё же придёт (мост прав)."),
        Verdict(QwenControlCase.Interrupt, QwenControlStatus.Available,
            "Кадрового interrupt у headless нет (stdin читает ТОЛЬКО type=user, остальное молча "
            + "пропускается — headlessSession.ts:757): остановка = убийство дерева процесса "
            + "(Interrupt → KillTree, как в H3A) + гашение отложенных control-ожиданий "
            + "(QwenPendingControls.CancelAll). Продолжение истории после остановки — resume "
            + "(QwenResume), транскрипт живёт в изолированном профиле."),
        Verdict(QwenControlCase.SetModel, QwenControlStatus.RestartOnly,
            "Живого канала set_model нет (stdin только user-кадры — headlessSession.ts:757): "
            + "TrySetModelLive → false честно. Смена модели = новая подпись запуска (--model в "
            + "аргументах и settings) → перезапуск процессом следующего хода; подтверждение — "
            + "кадр init (SessionStarted с фактической моделью), отказ маршрута — ErrorMessage "
            + "жетона шлюза ДО запуска."),
        Verdict(QwenControlCase.SetPermissionMode, QwenControlStatus.NeedsCoordination,
            "Живого канала set_permission_mode нет (head→CLI control_request не читается — "
            + "headlessSession.ts:757): TrySetPermissionModeLive → false. Маппинг режимов CCS "
            + "на --approval-mode (plan/default/auto-edit/auto/yolo — headless.md:307) НЕ вводится "
            + "молча: auto-режимы движка (yolo/auto-edit) обходят жёсткие отказы H2E (вики, "
            + "гард координатора, deny-правила) без запроса к CCS — это обход прав. Решение о "
            + "маппинге/мосте — за согласованием (см. PermissionCard)."),
        Verdict(QwenControlCase.Resume, QwenControlStatus.Available,
            "--resume <sessionId> восстановим из process-level transcript store "
            + "(sessionResume.ts:77-106; headless.md:309). Неизвестный/чужой ID — явный отказ "
            + "движка (exitOnResumeError, sessionResume.ts:104,115-130: «Error resuming "
            + "session», FATAL_INPUT_ERROR); адаптер не подменяет провал новой сессией. "
            + "Известный ID восстанавливает историю (в т.ч. после сжатия: transcript хранит "
            + "compact_boundary). Оговорка движка: transcript, ставший нечитаемым между "
            + "резолвом и загрузкой, продолжится как НОВАЯ сессия с warn (threadSession.ts:2044-2050) "
            + "— на уровне адаптера не контролируется, живая проверка H6P."),
        Verdict(QwenControlCase.Compact, QwenControlStatus.Available,
            "/compact — команда сессии: разбирается (sessionSlashCommands.ts:76-84: "
            + "/compact|/compress|/summarize), перехват в ThreadSession.runTurn, фреймы "
            + "status('compacting')→сжатие→compact_boundary→синтетический result с num_turns=0 "
            + "(sessionCompactCommand.ts, compactWireFrames.ts). Инициация адаптером: ход "
            + "«/compact» в stdin живого прогона (зеркало эталона ClaudeSession.CompactAsync "
            + ":2988). Живой прогон сжатия — H6P (артефакт CLI на стенде с H6A, прогон не выполнялся)."),
        Verdict(QwenControlCase.Steer, QwenControlStatus.Unsupported,
            "Уточнение идущего хода невозможно: stdin-строки обрабатываются СТРОГО последовательно "
            + "(runStreamJsonInput → await submitTurn на каждую строку — headlessSession.ts:746-771; "
            + "beginTurn бросает при идущем ходу :836-847). Вторая user-строка mid-turn — это ход "
            + "СЛЕДУЮЩИЙ (очередь), а не уточнение: маскировать под Accepted запрещено контрактом "
            + "H2C (очередь следующего хода ≠ уточнение идущего). TrySteerAsync → Unsupported "
            + "(умолчание контракта), вызывающий идёт видимой очередью."),
        Verdict(QwenControlCase.Mcp, QwenControlStatus.EngineInternal,
            "Вне серии H6W MCP-конфиг хода пилоту не собирается (умолчание H3A: "
            + "SupportsMcp=false). В серии (LlmSessionContext.HarnessToolMode = "
            + "tools.toolSearch | tools.eager, H6W) конфиг ЯВНЫЙ: HarnessSeriesMcp.Build "
            + "кладёт в settings.json хода mcpServers (notes/tasks/knowledge + crowd-снимок "
            + "реестра, alwaysLoadTools: true — mcp-server-config.ts:157), SupportsMcp=true; "
            + "состав от хода не зависит (снимок запуска неизменяем, HarnessSeriesRace). "
            + "Вызовы MCP-инструментов судятся тем же внутренним конвейером "
            + "(sessionPermissionChannel.ts:110-111: ask → отказ); mcp_servers видны в кадре "
            + "init; MCP elicitation гасится движком (headlessSession.ts:658). Отложенная "
            + "схема (tools.eager: [] в серии tools.toolSearch) — НЕ запрет: не-исключённые "
            + "тулзы остаются зарегистрированы и достижимы мостом tool_search+tool_call "
            + "(settingsSchema.ts:3512), мост от ключей прав не зависит. Оговорка честности "
            + "(D15-H6W, minor вердикта C-H6W кандидат 14): ссылки на исходники тега "
            + "(mcp-server-config.ts:116,157; settingsSchema.ts:3512,4055; "
            + "headlessSession.ts:658) — по прочтению тега v0.29.10; исходников в репозитории "
            + "пакета нет, в пакете не сверяемы — живая проверка поведения это H6P "
            + "(прогон не выполнялся)."),
        Verdict(QwenControlCase.BuiltInTool, QwenControlStatus.EngineInternal,
            "Встроенные инструменты без запроса (чтение/поиск — intrinsic default, "
            + "permissionFlow.ts L3) работают; требующие согласования ask-вердикты в текущей "
            + "конфигурации ОТКАЗЫВАЮТСЯ движком (sessionPermissionChannel.ts:110-111 — «没人可问» "
            + "трактуется как отказ каждого ask), отказ виден кадром system/permission_denied "
            + "(wire messages.ts:331, decision_reason_type без значения user). Карточки прав — "
            + "только через мост (PermissionCard)."),
        Verdict(QwenControlCase.Subagent, QwenControlStatus.EngineInternal,
            "Субагенты движка (agent tool) живут внутри прогона: их кадры несут parent_tool_use_id "
            + "(отсеиваются диспетчером в основную ленту — H3A), запросы прав субагентов — тот же "
            + "внутренний конвейер. Кадр can_use_tool с agent_id (потомок) проходит ту же цепочку "
            + "H2E: deny-правила проекта и вики-отказ действуют на потомка так же (проверено "
            + "тестом QwenControlCase_ЗапретУПотомка). Явные списки потомков — см. DescendantLists."),
        Verdict(QwenControlCase.InitialPrompt, QwenControlStatus.NotDelivered,
            "initialPrompt движка — свойство агента/сессии (headlessSession.ts:294-300: argv prompt "
            + "+ initialPrompt агента + stdin). Пилот доставляет инструкции ТОЛЬКО системным "
            + "промптом (--append-system-prompt, слои композера в исходном порядке — H3A); "
            + "отдельной доставки initialPrompt нет и не заявлено."),
        Verdict(QwenControlCase.Skills, QwenControlStatus.NotDelivered,
            "Скиллы движка читаются из профиля/проекта; изолированный пустой профиль "
            + "(QWEN_HOME=HOME=USERPROFILE — H3A) отсекает хостовые скиллы. Проектные .qwen/skills "
            + "в cwd — конфигурация самого проекта (как CLAUDE.md у эталона), вектор подмены — "
            + "проверка H6P. Отдельная доставка CCS-скиллов пилоту не введена."),
        Verdict(QwenControlCase.Hooks, QwenControlStatus.Unsupported,
            "Хуки в headless недоступны by design: runHookCallback → throw 'Hook callbacks are "
            + "not available in headless mode' (headlessSession.ts:659-661); hook-кадры "
            + "(hook_started/progress/response) движок не шлёт без хук-моста. Хук-only арбитраж "
            + "прав (sessionPermissionChannel.ts:110-127) в текущей конфигурации — отказ ask."),
        Verdict(QwenControlCase.Memory, QwenControlStatus.NotDelivered,
            "Память хоста (~/.qwen, QWEN.md пользователя) отрезана изолированным профилем (H3A). "
            + "Проектная память (QWEN.md/.qwen в cwd сессии) читается движком как конфигурация "
            + "проекта — тот же разрез, что у H3A («рабочий каталог .qwen читается: конфигурация "
            + "проекта»); отдельной доставки CCS-памяти пилоту нет."),
        Verdict(QwenControlCase.Effort, QwenControlStatus.NotDelivered,
            "Усилие рассуждений CCS (--effort эталона) на запуск qwen не маппится: SupportsEffort "
            + "=false (fail-closed H3A). Единая точка подгонки effort — документация эталона "
            + "(llm-providers.md «Усилие рассуждений»); для пилота вопрос вынесен в H6P/переоценку "
            + "моста, в текущей конфигурации не заявлен."),
        Verdict(QwenControlCase.DescendantLists, QwenControlStatus.NotDelivered,
            "Явные списки потомков (какие инструменты видит субагент) — конфигурация проекта/ "
            + "профиля (.qwen-агенты); изолированный профиль → грузятся только встроенные субагенты "
            + "(headless.md:303 safe-mode: «only built-in subagents load» — граница подтверждена "
            + "докой тега). Заметка фичы: «без явного списка субагент может получать полные схемы "
            + "инструментов» — проверка вектора на H6P. H6W: списки по-прежнему не доставляются, "
            + "но ограничение субагентов серии ВВОДИТСЯ в конфиг: agents.crossSessionMessaging="
            + "false (settings.json хода, settingsSchema.ts:4055) гасит send_message/peer "
            + "discovery; встроенный канал делегирования agent (изолированные субагенты "
            + "серии: CaseIsolation стенда, ровно два — гарантия харнесса, не адаптера) "
            + "остаётся; вне серии конфиг прежний."),
    ];

    public static QwenControlVerdict Verdict(QwenControlCase c) =>
        All.First(v => v.Case == c);

    // Завод вердикта для инициализатора All (перегрузка по числу аргументов, не коллизия
    // с поиском выше).
    private static QwenControlVerdict Verdict(QwenControlCase c, QwenControlStatus status, string reason) =>
        new(c, status, reason);
}

// ─── Реестр отложенных control-ответов (QwenReplyRace) ────────────────────────────────────────

// Исход попытки ответа на control-запрос.
internal enum QwenRespondOutcome
{
    Responded,   // ответ заявлен: ожидание разрешено behavior, control_response пишет ожидающий
    Unknown,     // записи нет: ответа не было, либо он уже заявлен/отменён/отогран
    Duplicate,   // повторный ID: первая заявка владеет, повторная отклонена без повтора
    // Отклонён без действия (D-H3B BLOCKER 1): клик проиграл гонку «тайм-аут/клик»
    // (решение уже атомарно заявлено тайм-аутом внутри AwaitDecisionAsync) либо пришёл
    // от прежней попытки (фокус не совпал). Responded в реестре при этом НЕ фиксируется —
    // согласие не может выглядеть заявленным, если движку уже ушёл другой вердикт.
    StaleAttempt,
}

// Запись реестра: один ID — одна заявка в рамках попытки/хода. TCS разрешает ожидающий
// DecidePermissionAsync (behavior), TryRemove+Settled-гейт дают ровно ОДИН ответ на ID.
internal sealed class QwenPendingControls
{
    internal sealed class Entry
    {
        public required string RequestId { get; init; }
        public required QwenAttempt Attempt { get; init; }
        public required long TurnSeq { get; init; }
        public required string ToolName { get; init; }
        public required string ToolUseId { get; init; }
        public readonly TaskCompletionSource<string> Tcs =
            new(TaskCreationOptions.RunContinuationsAsynchronously);
        private int _settled;
        public bool IsSettled => Volatile.Read(ref _settled) != 0;
        // Единственность погашения/ответа: CAS-гейт, выигрывает ровно один заявитель.
        public bool TryMarkSettled() => Interlocked.Exchange(ref _settled, 1) == 0;
        // Погашение (тайм-аут/отмена/смерть/рестарт): ожидание гаснет ОДИН раз, поздний
        // ответ после погашения отклоняется (TryMarkSettled-гейт + TryRemove-гонка).
        public void SettleCancelled()
        {
            if (TryMarkSettled()) Tcs.TrySetResult("cancelled");
        }
    }

    private readonly ConcurrentDictionary<string, Entry> _pending = new(StringComparer.Ordinal);

    public int Count => _pending.Count;

    // Регистрация заявки; null — повторный ID при живой первой заявке (вторая не заводится,
    // карточка и ожидание остаются у первой — QwenReplyRace_ПовторныйId).
    public Entry? TryRegister(string requestId, QwenAttempt attempt, long turnSeq,
        string toolName, string toolUseId)
    {
        var entry = new Entry
        {
            RequestId = requestId,
            Attempt = attempt,
            TurnSeq = turnSeq,
            ToolName = toolName,
            ToolUseId = toolUseId,
        };
        return _pending.TryAdd(requestId, entry) ? entry : null;
    }

    // Снять заявку после тайм-аута: ожидание погашено, поздний ответ отклоняется (Unknown),
    // запись не висит в реестре до конца жизни сессии.
    public void Abandon(Entry entry)
    {
        if (_pending.TryRemove(entry.RequestId, out var removed) && ReferenceEquals(removed, entry))
            entry.SettleCancelled();
    }

    // Отзыв запроса клипом control_cancel_request (CLI снял ожидание): заявка гасится,
    // control_response не пишется. Чужого id в реестре нет — no-op.
    public bool CancelRequest(string requestId)
    {
        if (!_pending.TryRemove(requestId, out var entry)) return false;
        entry.SettleCancelled();
        return true;
    }

    // Ответ пользователя: ровно один на ID и только текущей попытке. currentAttempt —
    // фокус (ReferenceEquals): ответ ушедшей попытки отклоняется даже если запись ещё не
    // успели снять смертью (вторая линия защиты после CancelForAttempt).
    public QwenRespondOutcome TryRespond(string requestId, string behavior, QwenAttempt? currentAttempt)
    {
        Entry? entry = null;
        while (true)
        {
            if (!_pending.TryGetValue(requestId, out var found)) return QwenRespondOutcome.Unknown;
            if (!ReferenceEquals(found.Attempt, currentAttempt))
            {
                _pending.TryRemove(requestId, out _);
                found.SettleCancelled();
                return QwenRespondOutcome.StaleAttempt;
            }
            if (_pending.TryRemove(requestId, out _)) { entry = found; break; } // сняли мы — право наше
            // Иначе гонка removal'а — перечитываем.
        }
        // Единственный заявитель ответа: CAS-гейт. Отмена/смерть/рестарт снимают запись
        // из реестра ДО погашения — запоздалый клик на них получает Unknown; до этого
        // ветки доходит клик, проигравший гонку «тайм-аут/клик» (D-H3B BLOCKER 1):
        // решение уже атомарно заявлено тайм-аутом (погашение внутри AwaitDecisionAsync),
        // поэтому проигравший получает StaleAttempt, а не Responded — движку не уходит
        // «согласие» с вердиктом тайм-аута.
        if (!entry.TryMarkSettled()) return QwenRespondOutcome.StaleAttempt;
        entry.Tcs.TrySetResult(behavior);
        return QwenRespondOutcome.Responded;
    }

    // Смерть/рестарт попытки: гасит все её ожидания (карточки не зависают — P30 эталона).
    public int CancelForAttempt(QwenAttempt attempt)
    {
        var n = 0;
        foreach (var (id, entry) in _pending.ToArray())
        {
            if (!ReferenceEquals(entry.Attempt, attempt)) continue;
            if (_pending.TryRemove(id, out _)) { entry.SettleCancelled(); n++; }
        }
        return n;
    }

    // Interrupt/Dispose: гасит все ожидания (процесс убивается — отвечать некому).
    public int CancelAll()
    {
        var n = 0;
        foreach (var (id, entry) in _pending.ToArray())
            if (_pending.TryRemove(id, out _)) { entry.SettleCancelled(); n++; }
        return n;
    }

    // Ожидание ответа по заявке (страница ожидания карточки): timeout — из шва сессии
    // (60 минут эталона, в тестах — укороченный). Исход: behavior | "cancelled" (ожидание
    // погашено отменой/смертью) | null (тайм-аут — пользователь не ответил).
    //
    // Решение «тайм-аут/клик» АТОМАРНО (D-H3B BLOCKER 1, вердикт C-H3B): по тайм-ауту
    // заявка идёт через тот же CAS-гейт, что и клик. Клик, успевший заявиться раньше,
    // разбудил ожидание своим behavior — заявка тайм-аута проигрывает, ожидающий получает
    // вердикт клика (allow уходит движку), а проигравший клик — StaleAttempt. Без заявки
    // клик, упавший в окно между WaitAsync-тайм-аутом и Abandon, выигрывал CAS: в реестре
    // Responded, а движку уже писался deny — согласие пользователя молча подменялось
    // отказом. Выигравший тайм-аут возвращает null (отказ): Tcs кликом не занят, писать
    // в него некому и незачем.
    public static async Task<string?> AwaitDecisionAsync(Entry entry, TimeSpan timeout)
    {
        try { return await entry.Tcs.Task.WaitAsync(timeout); }
        catch (TimeoutException)
        {
            if (entry.TryMarkSettled()) return null; // тайм-аут выиграл гонку — клика не было
            return await entry.Tcs.Task;              // клик/отмена выиграли — вердикт движку
        }
    }
}