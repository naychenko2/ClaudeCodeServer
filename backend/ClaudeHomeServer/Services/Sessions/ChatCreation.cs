using System.Collections.Concurrent;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;


namespace ClaudeHomeServer.Services.Sessions;

// Создание чата (S3-5, docs/research/session-manager-split-2026-11.md §1 «жизненный цикл», §2):
// обычный чат проекта, чат вне проекта, чат от лица персоны, групповой чат, а также
// способ породить чат из существующего — ветка по транскрипту. Тела перенесены из
// SessionManager дословно; фасад держит делегирующие обёртки
// прежних публичных сигнатур (на них сидят контроллеры и тулсеты). Класс internal: его
// никто не принимает в публичном конструкторе — фасад собирает его сам (переходный режим)
// или через AddSessionCore.
//
// Зависимостей девять: стор (реестр, видимость, рассылка), ChatHistoryService (чтение и
// запись истории ветки), маршрут (резолв модели/подписки, корни профиля, cwd, архивная
// копия), хост процесса (старт нового чата, гейт ожидания устройства), проекты, роль слоя
// персоны (резолв персоны — PersonaManager в конструкторы ролей ядра не входит), резолвер
// назначений моделей, настройки чатов (рамка видимости персоны, состав группы) и шина
// событий хода (SessionBranched).
//
// Отклонения от таблицы плана §2 (каждое — с комментарием у места; отдельным решением они не
// подтверждены — на проверке у Александра):
// — pluginDir в конструктор не взят: ни одно тело этой роли его не читает (--plugin-dir
//   относится к контексту запуска и живёт в TurnLaunchContextFactory); вместо него —
//   резолвер назначений и роль слоя персоны, которые здесь нужны;
// — EnsureSuccessorAllowed — здесь же, где его вызывающие (таблица плана их разделяла
//   только по файлам);
// — публичные вложенные типы фасада (ChatBranchResult, ChatBranchInclude) не переезжают:
//   на них смотрит контракт контроллера и тестов, здесь они используются (алиасы выше);
// — GetPersonaChats читает реестр стора напрямую (тот же фильтр, что был в фасаде).
// Класс public по той же причине, что и роли S3-2…S3-4: его принимает публичный конструктор
// фасада (internal-тип в публичном конструкторе — CS0051). Вовне он не назван ни одним типом:
// граница держит сторож правила 4.
public sealed class ChatCreation
{
    private readonly SessionStore _store;
    private readonly ChatHistoryService _history;
    private readonly CliRoute _route;
    private readonly TurnProcessHost _process;
    private readonly ProjectManager _projects;
    private readonly PersonaLayerBuilder _personaLayer;
    private readonly Llm.ModelAssignmentResolver _assignments;
    private readonly ChatSettings _settings;
    // Не readonly, как поле фасада: ленивая шина ниже создаёт локальный экземпляр, когда
    // роль собрана без подсистемы Turn (юниты без DI).
    private Turn.ITurnEventBus? _turnEvents;

    public ChatCreation(SessionStore store, ChatHistoryService history, CliRoute route,
        TurnProcessHost process, ProjectManager projects, PersonaLayerBuilder personaLayer,
        Llm.ModelAssignmentResolver assignments, ChatSettings settings, Turn.ITurnEventBus? turnEvents)
    {
        _store = store;
        _history = history;
        _route = route;
        _process = process;
        _projects = projects;
        _personaLayer = personaLayer;
        _assignments = assignments;
        _settings = settings;
        _turnEvents = turnEvents;
    }

    private ConcurrentDictionary<string, SessionEntry> _sessions => _store.Sessions;
    // Та же ленивая шина, что у фасада: без подсистемы Turn события создаются локально,
    // с ней — идёт общий синглтон (его передаёт конструктор фасада).
    private Turn.ITurnEventBus TurnEvents => _turnEvents ??= new Turn.TurnEventBus();

    // === Ветвление чата (docs/research/chat-branching-2026-09.md) ===

    // Новый чат, который начинается там же, где исходный: транскрипт исходного чата
    // режется по якорю (сообщению пользователя), копия префикса кладётся в новый файл
    // профиля под новым ClaudeSessionId, история ветки строится из истории оригинала по
    // той же границе. Оригинал НЕ изменяется ни одним мутатором (ни SaveSessions по нему, ни
    // UpdatedAt/ArchivedAt/ClaudeSessionId) — источник читается, не трогается.
    //
    // userMessageIndex — 0-based номер элемента StoredUserMessage в истории оригинала
    // (включая служебные ходы auto/staffNote/systemDirective — они тоже user_message).
    // anchorText — фрагмент текста этого сообщения от клиента; сервер сверяет его с
    // найденным по индексу и на расхождении отказывает 409 (индекс — договорённость двух
    // счётчиков, молча резать не там нельзя).
    internal async Task<ChatBranchResult> BranchAsync(string sessionId, string ownerId,
        int userMessageIndex, string anchorText, string include, string? name = null)
    {
        // S2d-7b-1: GetOwnedVisible, а не GetOwned — чужой приватный чат не ветвится даже владельцем
        // проекта (не копируем его транскрипт и не плодим чат-преемник с его содержимым)
        if (_store.GetOwnedVisible(sessionId, ownerId) is not { } source
            || !_sessions.TryGetValue(sessionId, out var entry))
            throw new KeyNotFoundException("Чат не найден");

        // Граница родного состояния (H2D): ветвление читает родной транскрипт, режет префикс
        // и копирует его. Движок пилот операцию не поддерживает — честный отказ ДО всякого
        // чтения (истории и транскрипта) и до создания чата-преемника: новый чат не родится.
        // Эталонный движок (привязки нет) — путь прежний.
        _store.EnsureNativeScope(source, NativeOperation.Branch, source.ClaudeSessionId, ownerId);

        // §9.1 — идёт ход или живут фоновые агенты (копируем файл, в который пишет CLI)
        if (SessionStore.HasTurnInFlight(entry))
            throw new InvalidOperationException(
                "В чате идёт ход — дождитесь его завершения или прервите его, затем попробуйте снова");
        if (entry.Process is { HasTrackedBg: true })
            throw new InvalidOperationException(
                "В чате работают фоновые агенты — дождитесь их завершения, затем попробуйте снова");

        // Локальный проект: транскрипт-источник на устройстве, копировать его серверу неоткуда
        if (source.ProjectId is { } branchProjectId && _projects.GetById(branchProjectId) is { } branchProject)
            Composition.ProjectCapabilityGuard.EnsureAllowed(branchProject, Composition.ProjectCapabilityArea.Transcript);

        // §9.2 — нет ClaudeSessionId: на экране история есть, в памяти модели — нет
        if (source.ClaudeSessionId is not string csid)
            throw new InvalidOperationException("Чат ещё не обращался к модели: ветвить нечего");

        // §9.6, §9.8 — групповой чат, штаб, отдельное worktree: отказы общие для всех
        // способов породить из чата новый (ветвление, перенос в новый чат)
        EnsureSuccessorAllowed(source, "ветвить", "ветки");

        if (include != ChatBranchInclude.Turn && include != ChatBranchInclude.BeforePrompt)
            throw new InvalidOperationException($"Неизвестное значение include: «{include}»");

        // §5 — адресация шага: тот же номер, что считает клиент по StoredUserMessage истории
        var history = await _history.LoadAsync(csid);
        var userMessages = history.OfType<StoredUserMessage>().ToList();
        if (userMessageIndex < 0 || userMessageIndex >= userMessages.Count)
            throw new InvalidOperationException(
                $"Сообщение с индексом {userMessageIndex} не найдено в истории чата");
        var anchorMessage = userMessages[userMessageIndex];

        // Сверка текста с индексом — fail-closed: живая лента клиента и серверная история
        // расходятся штатно, молча резать не там нельзя (§6 документа-основания)
        var normalizedFound = Llm.TranscriptBrancher.Normalize(anchorMessage.Text);
        var normalizedProvided = Llm.TranscriptBrancher.Normalize(anchorText);
        if (normalizedProvided.Length == 0
            || !normalizedFound.Contains(normalizedProvided, StringComparison.Ordinal))
            throw new InvalidOperationException(
                "Индекс сообщения и присланный текст разошлись — обновите чат и попробуйте снова");

        // §Резолв источника: самая длинная копия среди всех профилей (147 из 487 чатов имеют
        // копии разной длины — короткая дала бы ветку без начала разговора), фолбэк — архив
        // заархивированного чата. §9.4 — не найдено нигде — 400 (переносить нечего ≠ копировать
        // нечего). Оригинал из архива не возвращаем — ArchivedAt не трогаем.
        var searchRoots = _route.TranscriptSearchRoots(source);
        var hostCwd = _route.TryResolveCwd(source);
        var sourceCwd = hostCwd is null ? null : _route.CwdForOwner(ownerId, hostCwd);

        string? srcPath = null;
        var bestLen = -1L;
        foreach (var file in Llm.TranscriptMigrator.FindAllTranscripts(searchRoots, sourceCwd, csid))
        {
            var len = new FileInfo(file).Length;
            if (len > bestLen) { bestLen = len; srcPath = file; }
        }
        srcPath ??= _route.FindArchivedCopyPath(csid);

        if (srcPath is null)
            throw new InvalidOperationException(
                "Память этого разговора уже убрана плановой уборкой CLI");

        // §9.7 — потолок размера, тот же, что у ArchivedTranscriptStore.MaxCopyBytes
        if (new FileInfo(srcPath).Length > _route.ArchivedCopyMaxBytes)
            throw new InvalidOperationException(
                "Транскрипт чата слишком большой для ветвления (потолок 512 МБ)");

        // Новый csid — свой, не общий с оригиналом (иначе два чата делили бы один транскрипт
        // и одну историю, и удаление одного унесло бы память другого)
        var newCsid = Guid.NewGuid().ToString();

        // Схема хранения (§3): профиль тот же, что у оригинала; cwd — ВЕТКИ, не оригинала
        // (ветка не наследует WorktreePath — гейт §9.8 гарантирует, что у source его и нет,
        // поэтому cwd ветки = корень проекта/чатов владельца)
        var branchConfigRoot = _route.ConfigRootFor(ownerId, source.Provider);
        var branchRootPath = source.ProjectId is { } sourcePid
            ? (_projects.GetById(sourcePid)?.RootPath
                ?? throw new InvalidOperationException("Проект чата не найден"))
            : _route.ResolveChatRoot(ownerId);
        var branchCwd = _route.CwdForOwner(ownerId, branchRootPath);

        var dstDir = Path.Combine(branchConfigRoot, "projects", Llm.TranscriptMigrator.FlattenCwd(branchCwd));
        Directory.CreateDirectory(dstDir);
        var dstPath = SafePath.Join(dstDir, newCsid + ".jsonl");

        // Якоря для резака: неслужебные сообщения истории до якоря (не включая его) +
        // сам якорь последним (TranscriptBrancher трактует последний элемент как якорь шага)
        var anchors = new List<string>();
        for (var i = 0; i < userMessageIndex; i++)
        {
            var m = userMessages[i];
            if (m.Auto == true || m.SystemDirective == true || m.StaffNote != null || m.ViaAgent == true)
                continue;
            anchors.Add(m.Text);
        }
        anchors.Add(anchorMessage.Text);

        // Точный якорь (шаг 5): uuid хвоста транскрипта, записанный на конце ЯКОРНОГО хода —
        // последний result этого хода, то есть до следующего сообщения пользователя. Есть —
        // резак берёт границу точным сравнением; нет (чат до этого поля) — текстовый путь.
        var anchorHistoryIndex = history.IndexOf(anchorMessage);
        string? anchorUuid = null;
        for (var i = anchorHistoryIndex + 1; i < history.Count; i++)
        {
            if (history[i] is StoredUserMessage) break;
            if (history[i] is StoredResultMessage { TranscriptTailUuid: { } uuid }) anchorUuid = uuid;
        }

        // §9.5 — границу не удалось сопоставить (отказ резака) — 409, резать наугад нельзя.
        // include резак обязан знать: у beforePrompt граница транскрипта — сам якорный промпт
        // (не включая), иначе лента ветки и её транскрипт расходятся — на экране вопроса нет,
        // а в памяти модели и вопрос, и прежний ответ на него.
        // anchorTimestampMs — главный ключ текстового пути резака (ResolveAnchorPrompt):
        // время отправки якорного сообщения, по лагу до записи промпта в транскрипт
        // различаются повторяющиеся тексты («продолжай», тики /loop). null — история до
        // этого поля, там резак работает по цепочке.
        var branchResult = Llm.TranscriptBrancher.Branch(srcPath, anchors, newCsid, dstPath, anchorUuid,
            include == ChatBranchInclude.BeforePrompt
                ? Llm.TranscriptBrancher.BranchInclude.BeforePrompt
                : Llm.TranscriptBrancher.BranchInclude.Turn,
            anchorMessage.Timestamp);
        if (!branchResult.Ok)
        {
            Console.Error.WriteLine($"[SessionManager] Ветвление чата {sessionId} отказано резаком: {branchResult.Reason}");
            throw new InvalidOperationException(
                "Не удалось найти этот шаг в памяти модели; попробуйте ветвиться от другого сообщения");
        }

        // Обрезанная история ветки: turn — по конец хода (следующий user_message или конец
        // файла), beforePrompt — до якорного сообщения (оно не входит, его текст — draft,
        // иначе транскрипт заканчивался бы висящим промптом и следующий ход подклеил бы второй)
        int cutAt;
        string? draft = null;
        if (include == ChatBranchInclude.BeforePrompt)
        {
            cutAt = anchorHistoryIndex;
            draft = anchorMessage.Text;
        }
        else
        {
            // Граница — следующий user_message ИЛИ собственная плашка источника: когда
            // ветвят саму ветку от её последнего хода, чужая плашка «Ветка от …» (§7 — она
            // всегда последняя запись истории) попала бы в копию и встала бы второй рядом
            // со свежей. Унаследованная плашка неверна: у новой ветки источник свой.
            cutAt = history.Count;
            for (var i = anchorHistoryIndex + 1; i < history.Count; i++)
                if (history[i] is StoredUserMessage or StoredBranchedFromMessage) { cutAt = i; break; }
        }

        // Резак отступил назад: хвост последнего хода префикса оказался непарным (прерванный
        // ход, кнопка «Стоп») и фактическая граница транскрипта ушла к НАЧАЛУ этого хода.
        // История обязана совпасть с ней шаг в шаг, иначе в ленте остался бы ход, которого
        // нет в памяти модели. 409 тут не отдаём (продуктовое решение): отказывать за то, что
        // разговор когда-то прервался, хуже, чем перенести незавершённый ввод в черновик —
        // тем же путём, что уже работает у beforePrompt.
        if (branchResult.AnchorTurnExcluded)
        {
            // Сообщение, начавшее исключённый ход: у turn это сам якорь, у beforePrompt —
            // предыдущее сообщение пользователя (якорный ход в ветку и так не входил).
            var droppedIndex = anchorHistoryIndex;
            if (include == ChatBranchInclude.BeforePrompt)
            {
                droppedIndex = -1;
                for (var i = anchorHistoryIndex - 1; i >= 0; i--)
                    if (history[i] is StoredUserMessage) { droppedIndex = i; break; }
                if (droppedIndex < 0)
                    throw new InvalidOperationException(
                        "Не удалось найти этот шаг в памяти модели; попробуйте ветвиться от другого сообщения");
            }
            cutAt = droppedIndex;
            draft = (history[droppedIndex] as StoredUserMessage)?.Text;
        }

        var branchHistory = history.Take(cutAt).ToList();
        // Плашка «Ветка от …» — последней записью, ровно в точке расхождения (§7)
        branchHistory.Add(new StoredBranchedFromMessage
        {
            SourceSessionId = sessionId,
            SourceName = source.Name ?? "Чат",
            Timestamp = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
        });
        await _history.SaveAsync(newCsid, branchHistory);

        // Имя по умолчанию — «{имя оригинала} (ветка)»; явно переданное имя перебивает
        var branchName = string.IsNullOrWhiteSpace(name)
            ? $"{(string.IsNullOrWhiteSpace(source.Name) ? "Чат" : source.Name)} (ветка)"
            : name.Trim();

        // Создание чата штатной фабрикой через общий хелпер преемника: resumeSessionId = новый
        // csid — StartNewSessionAsync подхватит уже подготовленные транскрипт и историю.
        // Поля, специфичные именно для ветки (снимок cost-state родителя и ссылка на источник),
        // передаются configure.
        var branchSession = await CreateSuccessorChatAsync(source, ownerId, branchName, newCsid,
            b =>
            {
                // Накопленный cost-state CLI: транскрипт ветки — копия префикса родителя (с его
                // cost-state), поэтому --resume ветки восстановит накопленный итог родителя. Базой
                // для дельты первого хода ветки берём снимок родителя, иначе он засчитал бы всю
                // историю родителя. (См. Session.LastCostState / ClaudeSession.ComputeTurnDelta.)
                b.LastCostState = source.LastCostState;
                b.BranchedFromSessionId = sessionId;
            });

        // Подсистемы со своим состоянием по sessionId (нити редактора картинок) копируют его под
        // ветку (ADR-019 §2). Notification: сбой подписчика ветвление не роняет
        await TurnEvents.PublishAsync(new Turn.SessionBranched(
            new Turn.TurnContext(branchSession.Id, ownerId, 0, 0, branchSession.ProjectId), sessionId));

        return new ChatBranchResult(branchSession, draft);
    }

    // Отказы, общие для всех способов породить из чата новый (ветвление, перенос в новый чат):
    // состояние группового чата (спикеры) и штаба (волны) живёт в Session, а не в разговоре —
    // преемник унаследовал бы ленту без состояния; worktree-чат указывал бы преемника на
    // дерево, которое сносится вместе с чатом-источником. verb — «ветвить»/«переносить»,
    // successor — родительный падеж преемника («ветки»/«нового чата»).
    private static void EnsureSuccessorAllowed(Session source, string verb, string successor)
    {
        if (source.Participants is { Count: > 0 })
            throw new InvalidOperationException(
                $"Групповой чат нельзя {verb}: состав спикеров живёт в чате, а не в транскрипте");
        if (source.TeamImplement is not null)
            throw new InvalidOperationException(
                $"Чат в режиме «Командная реализация» нельзя {verb}: состояние волн живёт в чате, а не в транскрипте");
        if (source.WorktreePath is not null)
            throw new InvalidOperationException(
                $"Чат в отдельном рабочем дереве нельзя {verb}: контекст {successor} указывал бы на дерево, которое сносится вместе с чатом-источником");
    }

    // Новый чат-преемник штатной фабрикой (выбор по PersonaId/ProjectId источника) плюс
    // наследование полей §11 (docs/research/chat-branching-2026-09.md). Фабрики персоны/проекта
    // не берут все поля параметрами (персональная вовсе подставляет модель персоны, а не
    // источника), поэтому поля §11 переписываются на значения источника уже ПОСЛЕ создания.
    // resumeSessionId — csid заранее подложенных транскрипта и истории (ветвление) или null
    // (перенос: чистый разговор, csid выдаст первый ход). configure — поля конкретного способа
    // (у ветки — BranchedFromSessionId и снимок cost-state), сохраняются тем же SaveSessions.
    private async Task<Session> CreateSuccessorChatAsync(Session source, string ownerId, string name,
        string? resumeSessionId, Action<Session>? configure = null)
    {
        // Приватность преемника (S2d-7b-1): содержимое приватного чата не уходит в общий, ветка/перенос
        // остаются приватными у того же автора. Читаем один раз и синхронно — до первого await
        var privateAuthor = source.PrivateToUserId;
        var successor = !string.IsNullOrWhiteSpace(source.PersonaId)
            // Пара источника передаётся С наследованием (круг 3, Blocker 2): без неё персональный
            // преемник стартовал бы процессом парой ПЕРСОНЫ — корень профиля заморожен при старте,
            // а §11 ниже переписывает только поля: при рассинхроне пары преемник терял бы
            // транскрипт источника (тот же класс, что чинился в круге 2 для проектной ветви).
            ? await CreatePersonaChatAsync(ownerId, source.PersonaId!, source.Mode,
                resumeSessionId: resumeSessionId, name: name, contextProjectId: source.ProjectId,
                createdByUserId: privateAuthor, privateToUserId: privateAuthor,
                model: source.Model, providerKey: source.Provider, inheritPair: true)
            : source.ProjectId is not null
                // Пара источника передаётся С наследованием (inheritPair, круг 2 Blocker 1):
                // фабрика строит контекст хода от корня профиля пары источника — только так
                // StartNewSessionAsync создаёт процесс преемника в правильном профиле и
                // resume находит транскрипт источника. Без передачи пары преемник уезжал бы
                // в чужой (Pick'нутый) профиль навсегда: _profileRoot резолвится при старте.
                // Гейты допуска не спрашиваются (наследование ≠ явный выбор): запрещённая пара
                // источника, созданного ДО фичи, не блокирует ветвление; §11 ниже переписывает
                // Model/Provider/Effort на источник (перестраховка идемпотентна).
                ? await CreateAsync(source.ProjectId, source.Mode, resumeSessionId: resumeSessionId,
                    name: name, model: source.Model, effort: source.Effort,
                    providerKey: source.Provider, inheritPair: true,
                    createdByUserId: privateAuthor, privateToUserId: privateAuthor)
                : await CreateChatAsync(ownerId, source.Mode, resumeSessionId: resumeSessionId,
                    name: name, model: source.Model, effort: source.Effort,
                    providerKey: source.Provider, inheritPair: true);

        if (!_sessions.TryGetValue(successor.Id, out var successorEntry)) return successor;
        var s = successorEntry.Info;
        // Наследуем: Model/Provider/Effort/Context/VoiceMode/VoiceStyle/NotificationsMuted —
        // тот же разговор тем же собеседником; ExcludeFromDossiers — иначе преемник обходит
        // явный opt-out «не сохранять решения» (Session.cs:380-382).
        s.Model = source.Model;
        s.Provider = source.Provider;
        s.Effort = source.Effort;
        s.Context = [.. source.Context.Select(c => new SessionContextEntry
            { Type = c.Type, Id = c.Id, Title = c.Title })];
        s.VoiceMode = source.VoiceMode;
        s.VoiceStyle = source.VoiceStyle;
        s.NotificationsMuted = source.NotificationsMuted;
        s.ExcludeFromDossiers = source.ExcludeFromDossiers;
        // НЕ наследуем: AutoAllowTools (человек переспросит один раз, а не тихая эскалация
        // прав), WorktreePath/WorktreeBranch/TaskId/TaskExecution/ExpiresAfterMinutes/
        // ArchivedAt/ArchiveBatchId/LastReadAt — фабрика их и так не выставляет.
        configure?.Invoke(s);
        _store.SaveSessions();
        return s;
    }

    // === Фабрики чатов ===

    // childSpace/childSubject + providerKey (Б9b): урок ребёнка — чат проекта-предмета с его
    // детской меткой и закреплённым поставщиком. И метка, и поставщик нужны ДО StartNewSessionAsync:
    // сверка И1-бис читает их в момент старта (TurnLaunchContextFactory), а Pick пула здесь не
    // зовётся (И2′: поставщик урока — ровно записанный у предмета, ребёнок не переезжает между
    // аккаунтами молча) — как в CreateChatAsync ниже. Ставит их единственная точка создания
    // урока — POST /api/child/spaces/{space}/chat.
    // harnessKey (H2D): ключ движка, за которым чат закрепится при создании. null/пусто/
    // "claude-code" — эталонный движок (привязки нет, путь прежний); пилотные ключи
    // (qwen-code/opencode-v2) проходят общий допуск создания и восстановления
    // (SessionStore.AdmitHarness) ДО побочных эффектов: без допуска — ни сессии, ни записи.
    // Входы REST/MCP, подающие выбор в фабрику, — H5B; внутренние вызовы ключ не подают.
    internal async Task<Session> CreateAsync(string projectId, ClaudeMode mode,
        string? resumeSessionId = null, string? name = null, string? model = null, string? agentName = null,
        string? effort = null, string? personaId = null, bool taskExecution = false, string? taskId = null,
        string? onboardingKind = null, string? createdByUserId = null, string? privateToUserId = null,
        string? childSpace = null, string? childSubject = null, string? providerKey = null,
        bool inheritPair = false, string? sessionId = null, string? personaRouteModel = null,
        string? harnessKey = null)
    {
        var project = _projects.GetById(projectId)
            ?? throw new KeyNotFoundException($"Проект не найден: {projectId}");

        // Допуск движка (H2D): общий предикат создания и восстановления — до создания сессии
        // и до запуска процесса (порядок: допуск до диска). Владелец допуска — владелец
        // проекта: override флага alternate-harnesses per-user уточнит H5B вместе с входом.
        _store.AdmitHarness(project.OwnerId, harnessKey, resumeSessionId);

        // B3: явный выбор модели/поставщика спрашивает предикат допуска B1 ДО побочных
        // эффектов — сессия не создаётся, процесс не стартует (REST → 400, chats_create →
        // ошибка инструмента; 0 новых сессий и 0 частичных изменений). ПРОВЕРЯЕТСЯ СЫРОЙ
        // ЯВНЫЙ аргумент, не резолв дефолта: назначение места и модель персоны — неявные,
        // их запуск прикрывает B2 (адаптер, блоки (0)/(а1)/(б)/(в)). Проверка живёт в
        // роли миграции (единый предикат) — через настройки чата, прямой зависимости у
        // фабрики нет.
        // inheritPair (круг 2, Blocker 1): пара наследована от источника преемника
        // (ветвление/перенос) — НЕ явный выбор человека: гейты допуска B3 не спрашиваются,
        // назначение места не резолвится, Model и Provider берутся точными значениями
        // аргументов (включая null — без Pick'а пула).
        if (!inheritPair)
        {
            _settings.EnsureExplicitModelAllowed(project.Id, model);
            _settings.EnsureProjectAdmission(project.Id, providerKey);
        }

        // personaRouteModel (дефект beed4992): модель ЯВНОЙ персоны из штатного маршрута
        // ModelAssignmentResolver.PersonaRoute (MCP chats_create с personaId) — НЕЯВНАЯ, как
        // и модель персоны по комментарию гейта выше: в параметр `model` не подмешивается,
        // B3-гейты её не видят (явный выбор человека в локальном проекте отклоняется, а
        // маршрут персоны — нет; до правки маршрутная модель уезжала в `model` и гейт
        // ловил её как явную). Порядок тот же, что у явного аргумента: `model ?? ...` —
        // явный выбор человека сильнее, маршрут заполняет только пробел, дальше дефолт места.
        var defaultModel = inheritPair
            ? model
            : _route.ResolveDefaultModel(CliRoute.UsageKeyFor(taskExecution, taskId, personaId),
                model ?? personaRouteModel, resumeSessionId, project.OwnerId);
        var session = new Session
        {
            // Внутренний id чата (разрез «Персоны заводят фичи сами» §3): B2 передаёт
            // зарезервированный GUID саги — рестарт не порождает дубль чата. REST-аргумента нет:
            // идемпотентный id — внутреннее дело серверных операций, клиенту не выдаётся.
            Id = string.IsNullOrWhiteSpace(sessionId) ? Guid.NewGuid().ToString() : sessionId,
            ProjectId = projectId,
            Mode = mode,
            ClaudeSessionId = resumeSessionId,
            Name = name,
            Model = string.IsNullOrWhiteSpace(defaultModel) ? null : defaultModel.Trim(),
            AgentName = string.IsNullOrWhiteSpace(agentName) ? null : agentName.Trim(),
            // providerKey — закреплённый поставщик (Б9b, И2′): без него сверка И1-бис внутри
            // StartNewSessionAsync видела бы выведенного из модели Pick'ом пула
            // inheritPair — точная пара аргументов источника (null-безопасно: дефолт "claude")
            Provider = inheritPair ? providerKey ?? "claude" : (providerKey ?? _route.ResolveSubscriptionProvider(defaultModel)),
            Effort = string.IsNullOrWhiteSpace(effort) ? null : effort.Trim(),
            // Персона-слой подхватится общим механизмом (BuildPersonaLayer).
            // Маршрутизация остаётся по вызывающему коду (задача), не по зоне персоны.
            PersonaId = string.IsNullOrWhiteSpace(personaId) ? null : personaId,
            TaskExecution = taskExecution,
            TaskId = taskId,
            // Онбординг-сессия: задаётся ДО старта — BuildPersonaLayer читает поле при сборке слоя
            OnboardingKind = onboardingKind,
            // Автор чата — кто его создал (S2d-1c): id вызывающего из JWT контроллера. На видимость
            // не влияет (S2d-1); ключом хранилищ по-прежнему служит владелец проекта, не автор.
            CreatedByUserId = string.IsNullOrWhiteSpace(createdByUserId) ? null : createdByUserId.Trim(),
            // Приватность задаётся ДО регистрации сессии (S2d-7b-1): чат-преемник приватного чата не
            // должен ни на миг стать общим — иначе его увидели бы участники проекта
            // Пустая строка — «не видит никто» (fail-closed): не нормализуем её в null
            PrivateToUserId = privateToUserId,
            // Приватный чат с рождения исключён из «Истории решений» (W4-B1a): тот же смысл, что
            // ставит тумблер (ChatVisibility.cs:115) — паспорта приватного разговора не попадают
            // в общую историю проекта. Отказ от приватности флаг сам не снимает: только явное
            // согласие автора (TrySetExcludeFromDossiers после снятия), как у тумблера.
            ExcludeFromDossiers = privateToUserId is not null,
            // Метка детского урока (Б9b) — до старта: её читает И1-бис в StartNewSessionAsync
            ChildSpace = childSpace,
            ChildSubject = childSubject,
            // Привязка движка (H2D): пилот — с областью (владелец/проект/корень/персона),
            // эталон — null. Допуск выше уже проверил ключ; ClaudeSessionId не перезаписывается.
            HarnessBinding = MakeHarnessBinding(project.OwnerId, projectId, project.RootPath,
                personaId, harnessKey),
        };

        await _process.StartNewSessionAsync(session, project.RootPath, project.SystemPrompt,
            () => _projects.GetById(projectId)?.PermissionRules ?? (IReadOnlyList<PermissionRule>)Array.Empty<PermissionRule>());
        return session;
    }

    // Создание чата вне проекта: рабочая папка — {домашняя папка владельца}/Chats,
    // системный промпт — только встроенная часть (rawSystemPrompt=null), без проектных правил.
    // harnessKey — ключ движка (H2D): допуск и привязка те же, что у CreateAsync
    // (см. комментарий там); входы REST/MCP — H5B.
    internal async Task<Session> CreateChatAsync(string ownerId, ClaudeMode mode,
        string? resumeSessionId = null, string? name = null, string? model = null, string? effort = null,
        string? personaId = null, bool taskExecution = false, string? taskId = null,
        string? onboardingKind = null, string? childSpace = null, string? providerKey = null,
        bool inheritPair = false, string? childSubject = null, string? personaRouteModel = null,
        string? harnessKey = null)
    {
        // Допуск движка (H2D): общий предикат создания и восстановления — до любой записи
        // (порядок: допуск до диска). Делегирование проектной персоне ниже передаёт ключ
        // дальше: CreateAsync спросит допуск ещё раз по владельцу своего проекта (идемпотентно).
        _store.AdmitHarness(ownerId, harnessKey, resumeSessionId);

        // И-6 (W3-B4a): проектная персона не создаёт чат ВНЕ своего проекта. Эта фабрика —
        // «чат вне проекта», и через неё идут POST /api/chats и MCP chats_create с personaId:
        // без сверки проектная персона молча получала чат с ProjectId = null и теряла вместе
        // с ним весь проектный контекст — системный промпт и права проекта, граф кода
        // (BuiltinMcpContexts.BuildCodeGraphContext требует projectId — чат вне проекта его
        // не получает вовсе), tests/dev. Замер 11.12.2026: пилот ревью Ильи и Ники создал
        // восемь таких чатов, и codegraph не доехал ни в один из них, хотя профиль модели
        // и KeepMcpTools его разрешают. Маршрут тот же, что у CreatePersonaChatAsync:
        // проектная персона → её собственный проект. Глобальные и сферные персоны сюда не
        // попадают (OwnProjectId == null) — их чат и должен быть вне проекта.
        if (!string.IsNullOrWhiteSpace(personaId)
            && _personaLayer.ResolvePersona(personaId, ownerId) is { } projectPersona
            && PersonaZone.OwnProjectId(projectPersona) is { } ownProjectId)
        {
            var ownProject = _projects.GetById(ownProjectId);
            if (ownProject is null || ownProject.OwnerId != ownerId)
                throw new InvalidOperationException(
                    $"Персона «{projectPersona.Name}» не работает вне своего проекта");
            // Маршрутная модель персоны едет в свой проект вместе с остальными аргументами
            // (дефект beed4992): в рекурсии CreateAsync она по-прежнему НЕявная — гейт
            // явного выбора её не видит
            return await CreateAsync(ownProjectId, mode, resumeSessionId, name, model,
                effort: effort, personaId: personaId, taskExecution: taskExecution, taskId: taskId,
                onboardingKind: onboardingKind, childSpace: childSpace, providerKey: providerKey,
                childSubject: childSubject, personaRouteModel: personaRouteModel, harnessKey: harnessKey);
        }

        var rootPath = _route.ResolveChatRoot(ownerId);

        // inheritPair — тот же смысл, что в CreateAsync выше: пара источника преемника
        // наследована, а не выбрана явно — гейты тут их и так не спрашивают (проекта нет),
        // назначение места не резолвим, точные значения аргументов (включая null).
        // personaRouteModel — тот же неявный маршрут персоны, что в CreateAsync (дефект
        // beed4992): явный выбор человека сильнее, маршрут заполняет только пробел
        var defaultModel = inheritPair
            ? model
            : _route.ResolveDefaultModel(CliRoute.UsageKeyFor(taskExecution, taskId, personaId),
                model ?? personaRouteModel, resumeSessionId, ownerId);
        var session = new Session
        {
            ProjectId = null,
            OwnerId = ownerId,
            Mode = mode,
            ClaudeSessionId = resumeSessionId,
            Name = name,
            Model = string.IsNullOrWhiteSpace(defaultModel) ? null : defaultModel.Trim(),
            Effort = string.IsNullOrWhiteSpace(effort) ? null : effort.Trim(),
            // Персона-слой подхватится общим механизмом (BuildPersonaLayer)
            // providerKey — закреплённый поставщик детского чата (KM-B6a): без него сверка И1-бис
            // внутри StartNewSessionAsync видела бы выведенного из модели
            // inheritPair — точная пара аргументов источника (null-безопасно: дефолт "claude")
            Provider = inheritPair ? providerKey ?? "claude" : (providerKey ?? _route.ResolveSubscriptionProvider(defaultModel)),
            PersonaId = string.IsNullOrWhiteSpace(personaId) ? null : personaId,
            TaskExecution = taskExecution,
            TaskId = taskId,
            // Онбординг-сессия: задаётся ДО старта — BuildPersonaLayer читает поле при сборке слоя
            OnboardingKind = onboardingKind,
            // Пространство детского чата — тоже до старта: гейты И1-бис/И3 читают его при сборке хода
            ChildSpace = childSpace,
            ChildSubject = childSubject,
            // Привязка движка (H2D): чат вне проекта — корень в области не пишем (null:
            // корень {дом}/Chats стабилен на владельца), область ограничена владельцем и персоной.
            HarnessBinding = MakeHarnessBinding(ownerId, null, null, personaId, harnessKey),
        };

        await _process.StartNewSessionAsync(session, rootPath, rawSystemPrompt: null, permissionRules: null);
        return session;
    }

    // Создание чата от лица персоны. Маршрутизация по зоне:
    // проектная персона → сессия в её проекте (scope = проект); глобальная (или проект
    // недоступен) → чат вне проекта (scope = все данные владельца). Модель по умолчанию — из персоны.
    // contextProjectId — проект, ИЗ которого зовут глобальную персону («Поговорить» в проекте):
    // чат создаётся в нём, а не вне проекта (как давно позволяет смена собеседника SetPersona).
    // inheritPair (круг 3, Blocker 2): точная пара ИСТОЧНИКА (model/providerKey) — для ветвления
    // преемника. Корень профиля процесса резолвится при старте и позже не исправляется, поэтому
    // персональный преемник обязан стартоваться парой источника, а не парой персоны.
    // harnessKey — ключ движка (H2D): допуск и привязка те же, что у CreateAsync
    // (см. комментарий там); входы REST/MCP — H5B.
    internal async Task<Session> CreatePersonaChatAsync(string ownerId, string personaId,
        ClaudeMode mode, string? resumeSessionId = null, string? name = null,
        string? contextProjectId = null, string? automationRuleId = null,
        string? createdByUserId = null, string? privateToUserId = null,
        string? model = null, string? providerKey = null, bool inheritPair = false,
        string? harnessKey = null)
    {
        var persona = _personaLayer.ResolvePersona(personaId, ownerId)
            ?? throw new KeyNotFoundException($"Персона не найдена: {personaId}");

        // Допуск движка (H2D): общий предикат создания и восстановления — до создания чата
        // (порядок: допуск до диска).
        _store.AdmitHarness(ownerId, harnessKey, resumeSessionId);

        // И-6 (W3-B4a, разрез §3.1): проектная персона никогда не создаёт чат вне своего проекта.
        // Проект чужого владельца (или уже удалённый) — отказ, а не тихий фолбэк в чат вне проекта:
        // с ключом арендатора (PersonasController) такой чат родился бы в личном пространстве
        // владельца от лица участника. Из HTTP путь закрыт самим резолвом (ResolvePersona: битая
        // запись — 404, ProjectAccessService.cs:63) — это второй рубеж для прямых внутренних
        // вызовов: преемник/продолжение, исполнитель задач (TaskExecutionService), автономность
        // (PersonaAutomationService).
        if (PersonaZone.IsProjectPersona(persona))
        {
            var ownProject = string.IsNullOrEmpty(persona.ProjectId) ? null : _projects.GetById(persona.ProjectId);
            if (ownProject is null || ownProject.OwnerId != ownerId)
                throw new InvalidOperationException(
                    $"Персона «{persona.Name}» не работает вне своего проекта");
        }

        // Проект сессии: у проектной персоны — её собственный; у глобальной — контекстный
        var targetProjectId = PersonaZone.IsProjectPersona(persona)
            ? persona.ProjectId
            : contextProjectId;
        // Персона сферы без проекта сферы чата не получает: её зона — только проекты сферы
        if (PersonaZone.IsSpherePersona(persona)) _settings.EnsurePersonaVisible(persona, targetProjectId);

        // Глобальной персоне чат общего проекта не назначается (доработка R-S2a-8, дефект D1 W3-B4a):
        // общая проверка рамки — по целевому проекту чата ДО выбора ветки и до всякой работы.
        // Вердикт рамки — по свойствам проекта без актора (TurnFrame), поэтому он одинаков для
        // владельца и для участника; раньше проверка жила в ветке владельца ниже, и участнику
        // общего проекта чат молча уходил вне проекта (И-6: тихого фолбэка в личный чат нет).
        _settings.EnsurePersonasVisibleInFrame(targetProjectId, new[] { persona });

        // Персона без своей модели идёт своим уровнем, без уровня — назначением места «чат с персоной».
        // Дефолт места (Strong) передаётся в резолв, чтобы ячейка персоны без явного уровня сработала.
        // Маршрут (Model, Effort) — единая точка резолвера (фича tier-effort): усилие выигравшей
        // ячейки пишется в Session.Effort СЫРЫМ значением шкалы, подгонка под провайдера — EffortFor при запуске.
        var personaRoute = _assignments.PersonaRoute(persona, ownerId,
            Llm.LocalActionCatalog.DefaultTierOf(Llm.LocalActionCatalog.ChatPersona));
        var personaModel = _route.ResolveDefaultModel(Llm.LocalActionCatalog.ChatPersona,
            personaRoute.Model, resumeSessionId, ownerId);

        // inheritPair — тот же смысл, что в CreateAsync/CreateChatAsync: пара наследована от
        // источника, а не выбрана Explicit-гейтами; модель при пустом значении — дефолт персоны.
        // Provider по умолчанию «claude» — как в CreateAsync (null-безопасно).
        var successorModel = inheritPair && !string.IsNullOrWhiteSpace(model) ? model : personaModel;
        var successorProvider = inheritPair
            ? providerKey ?? "claude"
            : _route.ResolveSubscriptionProvider(personaModel);

        if (!string.IsNullOrEmpty(targetProjectId)
            && _projects.GetById(targetProjectId) is { } project && project.OwnerId == ownerId)
        {
            // Рамка уже проверена выше — по целевому проекту, для любого актора (дефект D1).
            var projectSession = new Session
            {
                ProjectId = project.Id,
                OwnerId = ownerId,
                PersonaId = personaId,
                Mode = mode,
                ClaudeSessionId = resumeSessionId,
                Name = name,
                Model = successorModel,
                Provider = successorProvider,
                Effort = personaRoute.Effort,
                AutomationRuleId = automationRuleId,
                // Преемник приватного чата (S2d-7b-1): автор и приватность — до регистрации сессии.
                // Чат вне проекта (ветка ниже) приватным не бывает: он и так виден только владельцу
                CreatedByUserId = string.IsNullOrWhiteSpace(createdByUserId) ? null : createdByUserId.Trim(),
                // Пустая строка — «не видит никто» (fail-closed): не нормализуем её в null
                PrivateToUserId = privateToUserId,
                // Приватный чат с рождения исключён из «Истории решений» (W4-B1a): тот же смысл,
                // что у тумблера (ChatVisibility.cs:115)
                ExcludeFromDossiers = privateToUserId is not null,
                // Привязка движка (H2D): корень области — корень проекта (каноническая форма).
                HarnessBinding = MakeHarnessBinding(ownerId, project.Id, project.RootPath,
                    personaId, harnessKey),
            };
            await _process.StartNewSessionAsync(projectSession, project.RootPath, project.SystemPrompt,
                () => _projects.GetById(project.Id)?.PermissionRules
                    ?? (IReadOnlyList<PermissionRule>)Array.Empty<PermissionRule>());
            return projectSession;
        }

        var rootPath = _route.ResolveChatRoot(ownerId);
        var session = new Session
        {
            ProjectId = null,
            OwnerId = ownerId,
            PersonaId = personaId,
            Mode = mode,
            ClaudeSessionId = resumeSessionId,
            Name = name,
            Model = successorModel,
            Provider = successorProvider,
            Effort = personaRoute.Effort,
            AutomationRuleId = automationRuleId,
            // Привязка движка (H2D): чат вне проекта — корень в области не пишем (null).
            HarnessBinding = MakeHarnessBinding(ownerId, null, null, personaId, harnessKey),
        };
        await _process.StartNewSessionAsync(session, rootPath, rawSystemPrompt: null, permissionRules: null);
        return session;
    }

    // Привязка свежего чата (H2D): движок пилот — привязка с областью (владелец, проект,
    // канонический корень, персона), версия 1, попытка 0; родной ID выдаёт движок на первом
    // ходу и перевязывается SessionStore.TryBindHarness. Порядок: допуск до диска —
    // AdmitHarness отработал ДО вызова этого хелпера. Эталонный движок (null/пусто/
    // claude-code) — привязки нет: отсутствие = claude-code, как у старых записей.
    // Групповой чат и чаты-исполнители в первой волне остаются на эталонном движке: ключ
    // им не подаётся (разрез ХАРН-1 §3).
    // Корень области — КОРЕНЬ ПРОЕКТА (Canonical(project.RootPath)) и ЭТА ЖЕ формула читается
    // гейтом запуска обратно (TurnLaunchContextFactory.Compose → HarnessLaunchScope.RootPath →
    // RefuseLaunch): эффективный корень хода (WorktreePath ?? root) якорем НЕ является —
    // подвязка worktree не меняет область и не перевязывает привязку (D-H2E, вердикт C-H2E
    // блокер 2: расхождение формул отклоняло каждый запуск пилота с worktree).
    private static SessionHarnessBinding? MakeHarnessBinding(string? ownerId, string? projectId,
        string? rootPath, string? personaId, string? harnessKey)
    {
        var key = harnessKey?.Trim();
        if (string.IsNullOrEmpty(key)
            || string.Equals(key, Llm.HarnessContract.ClaudeCode, StringComparison.Ordinal))
            return null;
        return new SessionHarnessBinding
        {
            HarnessKey = key,
            OwnerId = ownerId,
            ProjectId = projectId,
            RootPath = string.IsNullOrWhiteSpace(rootPath) ? null : SafePath.Canonical(rootPath),
            PersonaId = string.IsNullOrWhiteSpace(personaId) ? null : personaId,
            Attempt = 0,
            Version = 1,
            BoundAtUtc = DateTime.UtcNow,
        };
    }

    // Создание группового чата (флаг persona-group-chats): 2-8 персоны владельца,
    // первая — ведущая (стартовый активный спикер). Зона — по ведущей, как в
    // CreatePersonaChatAsync: проектная персона → сессия её проекта, глобальная → чат вне проекта.
    internal async Task<Session> CreateGroupChatAsync(string ownerId, IReadOnlyList<string> personaIds,
        ClaudeMode mode, string? name = null, string? createdByUserId = null)
    {
        // Проект группового чата — проект ведущей, то есть ПЕРВОГО НЕПУСТОГО id: тот же резолв
        // ведущей, что в ChatsController.CreateGroup (W3-B4c П1). «Сырой» первый id мог быть пустым:
        // тогда проект выходил null, сверка состава ValidateParticipants выключалась, а чат всё
        // равно садился в проект ведущей ниже (по participants[0]) — граница И-3 держала только
        // непустой первый id. У остальных чат вне проекта, и персоне сферы в нём не место.
        var groupProjectId = personaIds.FirstOrDefault(id => !string.IsNullOrWhiteSpace(id)) is { } leadId
            && _personaLayer.ResolvePersona(leadId, ownerId) is { } l
            ? PersonaZone.OwnProjectId(l) : null;
        var participants = _settings.ValidateParticipants(ownerId, personaIds, groupProjectId, createdByUserId);
        var leader = participants[0];
        var participantIds = participants.Select(p => p.Id).ToList();
        // Ведущая без своей модели идёт своим уровнем, без уровня — назначением места «чат с персоной»
        // (дефолт места передаётся в резолв, чтобы ячейка ведущей без уровня сработала).
        // Маршрут (Model, Effort) — единая точка резолвера (фича tier-effort): усилие ячейки
        // ведущей — сырое значение шкалы, подгонка под провайдера — EffortFor при запуске.
        var leaderRoute = _assignments.PersonaRoute(leader, ownerId,
            Llm.LocalActionCatalog.DefaultTierOf(Llm.LocalActionCatalog.ChatPersona));
        var leaderModel = _route.ResolveDefaultModel(Llm.LocalActionCatalog.ChatPersona,
            leaderRoute.Model, resumeSessionId: null, ownerId);

        if (PersonaZone.OwnProjectId(leader) is { } leaderProjectId
            && _projects.GetById(leaderProjectId) is { } project && project.OwnerId == ownerId)
        {
            // Групповой чат общего проекта без глобальных участников (доработка R-S2a-8): та же
            // общая проверка рамки, что для собеседника — состав чата и есть его спикеры.
            // Здесь проект чата известен точно (иначе чат создался бы вне проекта, где отказа нет).
            _settings.EnsurePersonasVisibleInFrame(project.Id, participants);
            var projectSession = new Session
            {
                ProjectId = project.Id,
                OwnerId = ownerId,
                PersonaId = leader.Id,
                Participants = participantIds,
                Mode = mode,
                Name = name,
                Model = leaderModel,
                Provider = _route.ResolveSubscriptionProvider(leaderModel),
                Effort = leaderRoute.Effort,
                // W3-B4c (И-2): ключ записи — арендатор, автор — вызывающий (участник или владелец),
                // тот же приём, что у одиночного чата (CreatePersonaChatAsync). Чат вне проекта автора не несёт.
                CreatedByUserId = string.IsNullOrWhiteSpace(createdByUserId) ? null : createdByUserId.Trim(),
            };
            await _process.StartNewSessionAsync(projectSession, project.RootPath, project.SystemPrompt,
                () => _projects.GetById(project.Id)?.PermissionRules
                    ?? (IReadOnlyList<PermissionRule>)Array.Empty<PermissionRule>());
            return projectSession;
        }

        var rootPath = _route.ResolveChatRoot(ownerId);
        var session = new Session
        {
            ProjectId = null,
            OwnerId = ownerId,
            PersonaId = leader.Id,
            Participants = participantIds,
            Mode = mode,
            Name = name,
            Model = leaderModel,
            Effort = leaderRoute.Effort,
            Provider = _route.ResolveSubscriptionProvider(leaderModel),
        };
        await _process.StartNewSessionAsync(session, rootPath, rawSystemPrompt: null, permissionRules: null);
        return session;
    }

    // Чаты области арендатора, ведущиеся от лица конкретной персоны (для раздела «Персоны») —
    // список человеческой ручки (S2d-4a): VisibleTo фильтрует по вызывающему (И-5, W3-B4a):
    // после перехода ключа на арендатора viewer обязан остаться caller — иначе участник
    // увидел бы приватные чаты владельца с этой персоной.
    internal IReadOnlyList<Session> GetPersonaChats(string ownerId, string personaId, string viewer) =>
        _sessions.Values
            .Select(e => e.Info)
            .Where(s => s.PersonaId == personaId && _store.ResolveOwnerId(s) == ownerId && _store.VisibleTo(s, viewer))
            .OrderByDescending(s => s.UpdatedAt)
            .ToList();
}
