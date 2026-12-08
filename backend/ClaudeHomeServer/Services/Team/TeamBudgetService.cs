using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;

namespace ClaudeHomeServer.Services.Team;

// Квоты и бюджет практики (этап 4, шаг 2г-3з, волна Е плана выноса штаба,
// docs/research/session-core-split-2026-09.md). Сюда переехал блок SessionManager
// целиком — квоты запуска исполнителей и пробуждения штаба агентом, подъём от чата
// исполнения к штабу и карточка «бюджет исрасходован»:
//
//   • TryConsumeTeamImplementRun — гейт лавины запусков исполнителей с реакционного
//     хода координатора: списывает единицу бюджета RunsUsed/TasksUsed авансом, иначе
//     цикл «доклад → запуск → доклад» уходил бы в бесконечный платный круг (Э4).
//   • RaiseTeamBudgetExhaustedAsync — карточка «Бюджет итерации израсходован» с
//     кнопкой «Добавить бюджет» (путь через EscalationRaiser — push и уведомление,
//     иначе публикация без хука — молчаливая остановка). Блок отложен до волны Е
//     сознательно: зовёт публикацию эскалации, а та уехала в волне Д — без обратного
//     ребра в ядро.
//   • RefundTeamImplementRun — компенсация квоты запуска (m3, второй проход Глеба):
//     реальный запуск может не состояться (404/400), и платить команде не за что.
//   • ResolveTeamStabId — чат-штаб для запроса: сам чат, если режим включён у него,
//     иначе ближайший предок в режиме; null — запрос отношения к режиму не имеет.
//   • TryConsumeTeamWakeup — квота пробуждения штаба агентом (Э4): любой платный ход
//     чата-штаба, поднятый НЕ человеком, считается против отдельного потолка, иначе
//     бюджет обходится соседним инструментом (доклад-блокер / chats_send).
//   • RefundTeamWakeup — симметрия: ReportBlockerAsync может упереться в TooDeep,
//     а chats_send — в дубль/переполнение/занятость; единица возвращается.
//
// Все шесть блоков работают через шов _teamState.WithTeamState (транзакция над
// SessionTeamImplement) и публичный API ядра: GetById, GetOwned, BroadcastTeamImplementAsync,
// SaveSessions и обработчик EscalationRaiser из TeamCoordinator. Owning-паттерн (экземпляр создаётся
// в конструкторе SessionManager) разрывает цикл DI, как у TeamDecisionService — регистрация
// переедет в Program.cs на шаге 2г-4, owning-обёртки в SessionManager будут сняты.
//
// Лок штаба — на стороне TeamStateService: блокировка командой ThroughWithTeamState лежит
// в её словаре, и любой обход (прямая правка team.Budget) обнулил бы счётчик ровно там,
// ради чего Э4 и затевался. Имена швов и инварианты — TeamStateService.WithTeamState.
internal sealed class TeamBudgetService
{
    private readonly SessionManager _sessions;
    private readonly ITeamSessionDirectory _dir;
    private readonly ITeamRunState _run;
    private readonly ITeamHistoryStore _history;
    private readonly ILogger<TeamBudgetService> _log;
    private readonly TeamStateService _state;
    // C1b1: стор задач для единого читателя стадии (правила 5–7 проекции — step-задачи
    // фичи). null — читатель без задач, правила 5–7 молчат.
    private readonly TaskManager? _tasks;

    internal TeamBudgetService(SessionManager sessions, ITeamSessionDirectory dir,
        ITeamRunState run, TeamStateService state, ILogger<TeamBudgetService> log,
        TaskManager? tasks = null)
    {
        _sessions = sessions;
        _dir = dir;
        _run = run;
        _history = sessions;
        _state = state;
        _log = log;
        _tasks = tasks;
    }

    // Вердикт квоты запуска исполнителя со штабного хода-реакции (Э4). Enum живёт в Models
    // (TeamRunQuota): вертикаль принимает и возвращает его, ядро только прокидывает через
    // обёртку-делегат.

    // Гейт лавины запусков: на реакционном ходу координатора (ответ на доклад исполнителя)
    // запуск задачи разрешён, ПОКА цел бюджет итерации — запрет заменён квотой, а не снят.
    // Списание единицы отложено до итогового Allowed (M2, фикс-волна): раньше RunsUsed++
    // и TasksUsed++ шли ДО проверки открытых карточек и не компенсировались на отказе —
    // пять отказов подряд жгли пять единиц бюджета впустую.
    public (TeamRunQuota Verdict, string? Reason) TryConsumeTeamImplementRun(string sessionId, string ownerId)
    {
        // Запуск приходит не только из самого штаба, но и со второго уровня — из чата
        // исполнения под ним: расход ложится на бюджет ЕГО штаба, иначе исполнитель заводит
        // и запускает задачи мимо квоты (тот же обход, только этажом ниже).
        if (ResolveTeamStabId(sessionId, ownerId) is not { } stabId) return (TeamRunQuota.NotTeamMode, null);
        if (_sessions.GetById(stabId) is not { } stab) return (TeamRunQuota.NotTeamMode, null);
        if (stab.TeamImplement is not { } team) return (TeamRunQuota.NotTeamMode, null);

        string? reason = null;
        // Причина именно из бюджета (а не «остановлено»/«ждёт решения»/«план не подтверждён») —
        // по ней ниже поднимается карточка с кнопкой «Добавить бюджет»
        string? budgetReason = null;
        // C1b1: стадия — через единый читатель (штаб-фича — проекция, легаси — Stage).
        var stage = TeamStageReader.Read(stabId, team, _history, _run, _tasks, _log);
        // WithTeamState — единственная транзакция над SessionTeamImplement (TeamStateService):
        // иначе «int++» не атомарен и счётчик теряет инкременты между потоками (раздача волны,
        // колбэки задач, HTTP-фильтр).
        _run.WithTeamState(stabId, t =>
        {
            // Приоритет гейта: 1) Stopped — человек сам остановил практику
            if (t.Stopped)
            {
                reason = "практика остановлена человеком — новые запуски не идут, пока он не продолжит";
                return true;
            }
            // M1 (фикс-волна): бюджет проверяется ВСЕГДА, независимо от стадии и состава
            // карточек. Раньше ветка `else if (Stage == AwaitingDecision) reason = null;`
            // съедала следующий `else` с Budget.ExceededReason().
            if (t.Budget.ExceededReason() is { } b)
            {
                reason = budgetReason = b;
                return true;
            }
            // Стадия — после потолков
            if (stage == TeamImplementStage.AwaitingDecision)
            {
                // «ждёт решения» — допустимая стадия: проверка открытых карточек ниже
            }
            else if (stage != TeamImplementStage.Wave)
            {
                reason = "план ещё не подтверждён человеком — запуск исполнителей доступен только " +
                         "в стадии волны, единственное согласование — карточка плана";
            }
            return true;
        });

        // Проверка открытых карточек отдельно от WithTeamState: она читает чужое хранилище
        // и не должна идти под локом SessionTeamImplement. Если в «ждёт решения» все
        // открытые карточки — блокеры, координатор сам разбирается с ними (TryResolveBlockerByFactAsync
        // уже отработал по факту: переписал задачу, ответил исполнителю, перезапустил его) —
        // и запуск исполнителя не должен отбиваться текстом про «ждёт вашего решения».
        // Если открытых карточек вообще нет — стадия «ждёт решения» осталась по инерции
        // (TryResolveBlockerByFactAsync должен был вернуть её), и запуск всё равно разрешён.
        if (reason is null && stab.TeamImplement is { } stabTeam
            && TeamStageReader.Read(stabId, stabTeam, _history, _run, _tasks, _log)
                == TeamImplementStage.AwaitingDecision)
        {
            // Sync-over-async был здесь: гейт вызывается из MVC-фильтра DenyOnDelegatedTurn
            // на запросном потоке, у неактивного чата читался диск через .GetAwaiter().GetResult().
            // Синхронный шов GetOpenTeamEscalationsSync — тот же путь, что у TryResolveBlockerByFactAsync
            // в TeamDecisionService:799, и он безопасен с точки зрения потоков (читает только
            // персистентное состояние).
            var openCards = _history.GetOpenTeamEscalationsSync(stabId);
            // Решающая НЕ-блокер карточка (Stopped, TaskFailed, PlanDeviation, CheckFailed,
            // ProductDecision, BudgetExhausted, WaveStalled, WaveGate, NeedsClarification) —
            // ждём человека. Блокер — координатор обычно снимает сам, и гейт обязан это уважать
            var hasNonBlockerDecisional = openCards.Any(c =>
                !c.Kind.IsInformational() && c.Kind != TeamEscalationKind.Blocker);
            if (hasNonBlockerDecisional)
                reason = "практика ждёт решения человека по карточке остановки — запуск исполнителей " +
                         "возобновится, когда он ответит (кнопкой карточки или сообщением в чат)";
            // Иначе — все блокеры (координатор разбирается сам) или открытых карточек
            // нет вообще (стадия осталась по инерции). reason остаётся null → запуск разрешён.
        }

        if (reason is not null)
        {
            if (budgetReason is not null)
                FireAndForget(RaiseTeamBudgetExhaustedAsync(stabId, budgetReason),
                    $"карточка исчерпанного бюджета итерации ({stabId})");
            // M2 (фикс-волна): на отказе счётчики НЕ списаны
            return (TeamRunQuota.Exhausted, reason);
        }

        // M2 (фикс-волна): списание бюджета — после ВСЕХ проверок, в т.ч. после sync-read
        // открытых карточек. Раньше RunsUsed++/TasksUsed++ шли в той же транзакции, что
        // и проверки — поэтому отказ «ждёт решения» (с reason != null уже после инкремента)
        // списывал единицу впустую. Здесь же reason == null (все гейты зелёные), и мы
        // честно платим за запуск.
        _run.WithTeamState(stabId, t =>
        {
            t.Budget.RunsUsed++;
            t.Budget.TasksUsed++;
            return true;
        });

        stab.UpdatedAt = DateTime.UtcNow;
        _dir.Persist();
        FireAndForget(_state.BroadcastTeamImplementAsync(stabId, stab),
            $"рассылка состояния режима после расхода квоты ({stabId})");
        return (TeamRunQuota.Allowed, null);
    }

    // Карточка «Бюджет итерации израсходован» из точки отказа квоты: у человека появляется
    // кнопка «Добавить бюджет» — единственный способ поднять потолки (агенту он недоступен).
    // Публикация переводит практику в «ждёт решения», поэтому следующий отказ придёт уже с
    // другой причиной и второй карточки не даст. Через EscalationRaiser, когда он есть:
    // хук вдобавок шлёт уведомление и push, иначе остановка осталась бы только в ленте.
    private async Task RaiseTeamBudgetExhaustedAsync(string stabId, string reason)
    {
        if (_sessions.GetById(stabId) is not { TeamImplement: { } team } stab) return;
        // C1b1: стадия — через единый читатель.
        if (TeamStageReader.Read(stabId, team, _history, _run, _tasks, _log)
                == TeamImplementStage.AwaitingDecision) return;

        var card = new TeamEscalation
        {
            Kind = TeamEscalationKind.BudgetExhausted,
            Title = TeamImplementPrompts.EscalationTitle(TeamEscalationKind.BudgetExhausted, reason),
            Details = $"Запуск исполнителя отклонён: {reason}.\n\n"
                      + TeamImplementPrompts.BudgetLine(team.Budget),
            // C1c (I5): номер волны — из снимка step-задач (вычисляемое значение).
            Wave = TeamStageReader.ReadWave(stabId, team, _tasks).WaveNumber,
            Actions = TeamEscalationActions.For(TeamEscalationKind.BudgetExhausted),
        };
        if (_sessions.TeamHandlers.EscalationRaiser is { } raise) await raise(stab, card);
        else await _history.PublishTeamEscalationAsync(stabId, card);
    }

    // Компенсация квоты запуска (m3, второй проход Глеба): TryConsumeTeamImplementRun списывает
    // единицу авансом, в точке РЕШЕНИЯ (до попытки запуска) — иначе гейт нечестно разрешал бы
    // потратить лишнее между «проверить» и «списать». Но реальный запуск может не состояться
    // (задача не найдена, неверное состояние) — тогда платить команде не с чего, и вызывающая
    // сторона (фильтр DenyOnDelegatedTurn.OnActionExecuted) возвращает единицу сюда.
    public void RefundTeamImplementRun(string sessionId, string ownerId)
    {
        if (ResolveTeamStabId(sessionId, ownerId) is not { } stabId) return;
        if (_sessions.GetById(stabId) is not { TeamImplement: { } team } stab) return;

        _run.WithTeamState(stabId, t =>
        {
            if (t.Budget.RunsUsed > 0) t.Budget.RunsUsed--;
            if (t.Budget.TasksUsed > 0) t.Budget.TasksUsed--;
            return true;
        });
        stab.UpdatedAt = DateTime.UtcNow;
        _dir.Persist();
        FireAndForget(_state.BroadcastTeamImplementAsync(stabId, stab),
            $"рассылка состояния режима после возврата квоты ({stabId})");
    }

    // Чат-штаб для запроса: сам чат, если режим включён у него, иначе ближайший предок
    // в режиме (чат исполнения висит под штабом через вычисляемый ParentSessionId).
    // null — к режиму запрос отношения не имеет. Шагов немного: иерархия исполнения мелкая,
    // а счётчик — страховка от кольца в данных (как в IsDescendantOf).
    private string? ResolveTeamStabId(string sessionId, string ownerId)
    {
        var cur = _sessions.GetOwned(sessionId, ownerId);
        for (var steps = 0; cur is not null && steps < 8; steps++)
        {
            if (cur.TeamImplement is not null) return cur.Id;
            if (_sessions.EffectiveParentSessionId(cur) is not { } parentId) return null;
            cur = _sessions.GetOwned(parentId, ownerId);
        }
        return null;
    }

    // Квота пробуждения штаба агентом (Э4): любой платный ход чата-штаба, поднятый НЕ
    // человеком, а другим агентом (доклад-блокер, chats_send из чата исполнителя), считается
    // против отдельного потолка. Без этого бюджет обходится соседним инструментом: запуск
    // задач гейтит квота `TryConsumeTeamImplementRun`, а разбудить координатора можно было
    // бесплатно и бесконечно.
    // Волна 1 team-blocker-honest: отказ ТОЛЬКО по «остановлено» и `WakeupsUsed >= MaxWakeups`.
    // Раньше текст шёл через общий `Budget.ExceededReason()`, и исчерпание волн/задач глушило
    // канал блокеров — координатор не получал блокер в последней волне (прод 2026-09-08,
    // блокер Киры в волне 4/4). Канал пробуждений — для блокеров, остальные потолки
    // проверяются в TryConsumeTeamImplementRun и в TryStartWave (для волн/задач — там).
    // TeamMode=false — чат не штаб: ограничение не наше дело, пропускаем как раньше.
    public (bool TeamMode, bool Allowed, string? Reason) TryConsumeTeamWakeup(string sessionId)
    {
        if (_sessions.GetById(sessionId) is not { TeamImplement: { } team } stab)
            return (false, true, null);

        string? reason = null;
        var allowed = _run.WithTeamState(sessionId, t =>
        {
            if (t.Stopped)
                reason = "практика остановлена человеком — команда не будит координатора, пока он не продолжит";
            else if (t.Budget.WakeupsUsed >= t.Budget.MaxWakeups)
                reason = $"исчерпано срочных вызовов координатора: {t.Budget.WakeupsUsed} из {t.Budget.MaxWakeups}";
            if (reason is not null) return false;
            t.Budget.WakeupsUsed++;
            return true;
        }) is true;

        if (allowed)
        {
            stab.UpdatedAt = DateTime.UtcNow;
            _dir.Persist();
            FireAndForget(_state.BroadcastTeamImplementAsync(sessionId, stab),
                $"рассылка состояния режима после расхода пробуждения ({sessionId})");
        }
        return (true, allowed, reason);
    }

    // Компенсация квоты пробуждения (m3, второй проход Глеба): TryConsumeTeamWakeup списывает
    // единицу авансом, ДО того как сообщение реально дойдёт — ReportBlockerAsync может после
    // этого упереться в TooDeep, а chats_send — в дубль/переполнение очереди/занятость
    // (SessionMessagesController). Платить за несостоявшееся пробуждение команде не с чего —
    // возвращаем единицу.
    public void RefundTeamWakeup(string sessionId)
    {
        if (_sessions.GetById(sessionId) is not { TeamImplement: { } team } stab) return;

        _run.WithTeamState(sessionId, t =>
        {
            if (t.Budget.WakeupsUsed > 0) t.Budget.WakeupsUsed--;
            return true;
        });
        stab.UpdatedAt = DateTime.UtcNow;
        _dir.Persist();
        FireAndForget(_state.BroadcastTeamImplementAsync(sessionId, stab),
            $"рассылка состояния режима после возврата пробуждения ({sessionId})");
    }

    // Для fire-and-forget задач: ошибку логируем, а не теряем молча. Копия приватного
    // хелпера SessionManager — у вертикали свой логгер, и тащить ради одной строчки
    // отдельный шов нерационально.
    private static void FireAndForget(Task task, string context) =>
        task.ContinueWith(
            t => Console.Error.WriteLine($"[TeamBudgetService] {context}: {t.Exception?.GetBaseException().Message}"),
            TaskContinuationOptions.OnlyOnFaulted);
}
