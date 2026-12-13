using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Tasks;

namespace ClaudeHomeServer.Services.Team;

// Пробуждения штаба «Командной реализации» без прогресса (этап 4, шаг 2г-3з; переписан
// в фиче «Снять бюджетные лимиты», решение Андрея 12.12.2026 — docs/architecture/team-implement-mode.md).
// Бюджет итерации (прежний TeamBudgetService + TeamImplementBudget) снят ВООБЩЕ: квоты
// запусков исполнителей, волн и задач, списания/возврат запусков, карточка «Бюджет
// израсходован» и кнопка «Добавить бюджет» удалены. От петли «доклад → запуск → доклад»
// (Э4) осталась одна защита — серия платных пробуждений штаба агентом БЕЗ ПРОГРЕССА:
//
//   • TryConsumeTeamWakeup — любой платный ход чата-штаба, поднятый НЕ человеком (доклад-
//     блокер, chats_send из чата исполнения), считается против серии. Перед проверкой
//     порога снимается отпечаток продвижения step-задач фичи (id:статус:вердикт):
//     отпечаток изменился (статус шага сменился, шаг принят или возвращён) — серия
//     обнуляется и поколение растёт. Превышение длины серии НЕ останавливает практику:
//     отказ + карточка «координатор крутится без прогресса» (CoordinatorSpinning,
//     информационная — стадию и конвейер не двигает).
//   • RefundTeamWakeup — компенсация несостоявшегося пробуждения (ReportBlockerAsync
//     может упереться в TooDeep, а chats_send — в дубль/переполнение/занятость).
//     Возврат принимает ПОКОЛЕНИЕ списания: если между списанием и возвратом серия
//     обнулилась продвижением (новое поколение), поздний возврат НЕ трогает счётчик
//     новой серии — иначе ретрай «съел» бы честные вызовы идущей серии.
//
// Все блоки работают через шов _run.WithTeamState (транзакция над SessionTeamImplement)
// и публичный API ядра: GetById, BroadcastTeamImplementAsync, SaveSessions. Owning-
// паттерн (экземпляр создаётся в конструкторе SessionManager) разрывает цикл DI —
// как у TeamDecisionService.
//
// Лок штаба — на стороне SessionStore.WithTeamState: блокировка командой лежит в его
// словаре, и любой обход (прямая правка team.WakeupsUsed) обошёл бы сериализацию.
internal sealed class TeamWakeupService
{
    private readonly SessionManager _sessions;
    private readonly ITeamSessionDirectory _dir;
    private readonly ITeamRunState _run;
    private readonly ITeamHistoryStore _history;
    private readonly TeamStateService _state;
    private readonly ILogger<TeamWakeupService> _log;
    // Стор задач — отпечаток продвижения step-задач фичи. null (в тестах без стора) —
    // продвижение не отслеживается: серия накопительная, потолок её всё равно ограничивает.
    private readonly TaskManager? _tasks;

    // Публикация карточки вращения В ПОЛЁТЕ (доработка B1-3, гонка гашения): fire-and-forget
    // задача RaiseCoordinatorSpinningAsync — claim поднят, а AppendAsync карточки ещё не
    // лёг в историю. Гашение обязано дождаться её завершения ИНАЧЕ прочтёт пустую
    // историю, снимет claim в никуда (:285 прежнего кода) и оставит открытую карточку
    // без гашения: следующая серия найдёт СТАРУЮ карточку страховкой и НЕ поднимет
    // новую.
    // Хвост регистрируется ПЕРВЫМ ШАГОМ raiser'а — ДО claim'а (доработка B1-4, канд.4):
    // тело raiser'а синхронно исполняется до первого await (claim-лок, страховка
    // LoadSync с диска, ReadWave стора задач), и регистрация после пролога оставляла
    // конкурентному гасящему окно «claim поднят, хвоста в реестре нет» — гасящий не
    // находил хвост, читал пустую историю и снимал claim. Хвост — TCS-задача: своя
    // задача метода ещё не существует на момент регистрации.
    // Запись реестра не затирается проигравшим (доработка B1-5, канд.2, вердикт
    // 7c48a606): ключ — (чат-штаб, номер по счёту), запись ПРИНАДЛЕЖИТ raiser'у.
    // При параллельных отказах проигравшие claim'а завершаются мгновенно, а победитель
    // публикуется в полёте; прежний реестр «последний wins» (ключ — только чат)
    // затирал полётный хвост победителя завершённым хвостом проигравшего: гасящий
    // потреблял мгновенный хвост, читал историю ДО append'а победителя (пусто) и
    // снимал claim — победитель дописывал карточку, оставаясь открытой при
    // claim=false (следующая серия страховкой находила протухшую карточку — симптом
    // блокера B1-3). Проигравший claim'а снимает СВОЙ хвост; хвост победителя
    // убирает гасящий, дождавшись его.
    private readonly System.Collections.Concurrent.ConcurrentDictionary<(string SessionId, long Seq), Task> _spinningRaises = new();
    // Номер записи реестра: Interlocked — уникальность ключа при параллельной
    // регистрации (без атомики два raiser'а затёрли бы друг друга — тот самый дефект).
    private long _raiseSeq;

    internal TeamWakeupService(SessionManager sessions, ITeamSessionDirectory dir,
        ITeamRunState run, TeamStateService state, ILogger<TeamWakeupService> log,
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

    // Гейт пробуждения штаба агентом (Э4). Возвращает: TeamMode — чат вообще штаб
    // (false — ограничение не наше дело, пропуск); Allowed — ход поднят; Reason — текст
    // отказа; Generation — поколение серии на момент списания (уходит в RefundTeamWakeup).
    public (bool TeamMode, bool Allowed, string? Reason, int Generation) TryConsumeTeamWakeup(string sessionId)
    {
        if (_sessions.GetById(sessionId) is not { TeamImplement: { } team } stab)
            return (false, true, null, 0);

        string? reason = null;
        // Сброс по продвижению состоялся в ЭТОЙ транзакции — карточку гасим после коммита.
        var progressReset = false;
        var res = _run.WithTeamState(sessionId, t =>
        {
            // Приоритет: Stopped — человек сам остановил практику, пробуждения не идут.
            if (t.Stopped)
            {
                reason = "практика остановлена человеком — команда не будит координатора, пока он не продолжит";
                return (Ok: false, Gen: t.WakeupGeneration);
            }
            // Отпечаток продвижения снимается ВНУТРИ транзакции (доработка B1, блокер 1):
            // снимок и списание сериализованы локом штаба — устаревший снимок другого
            // потока не может закоммитить старый ключ ПОСЛЕ нового (фантомный сброс
            // стирал бы легитимные списания, и потолок MaxWakeups обходился бы). Чтение
            // стора задач — чистое перечисление ConcurrentDictionary
            // (TaskManager.GetBySourceSession, TaskManager.cs:469-470), чужих локов не
            // берёт; лок состояния штаба (SessionStore._teamLocks) приватен и в_tasks
            // не виден — дедлока «два лока в обратном порядке» невозможна.
            var progressKey = ComputeProgressKey(sessionId, t);
            // Сброс до проверки порога (порядок контракта): продвижение шагов обнуляет
            // серию и поднимает поколение — поздний возврат старой серии уже не сработает.
            if (progressKey != t.WakeupProgressKey)
            {
                ResetSeriesLocked(t, progressKey);
                progressReset = true;
            }
            if (t.WakeupsUsed >= t.MaxWakeups)
            {
                reason = $"координатор крутится без прогресса: {t.WakeupsUsed} пробуждений подряд, "
                       + $"а step-задачи фичи не двигались (серия {t.MaxWakeups})";
                return (Ok: false, Gen: t.WakeupGeneration);
            }
            t.WakeupsUsed++;
            return (Ok: true, Gen: t.WakeupGeneration);
        });
        var allowed = res.Ok;
        var generation = res.Gen;

        // Продвижение обнулило серию — карточка «координатор крутится без прогресса»
        // устарела: гасим её (путь погашения карточки, доработка B1, пункт 3). Гашение
        // асинхронное (история + рассылка); пока оно не дошло, отказы подавляет claim
        // (SpinningCardRaised), см. RaiseCoordinatorSpinningAsync.
        if (progressReset)
            FireAndForget(AcknowledgeSpinningCardsAsync(stab.Id,
                    "шаги фичи продвинулись — серия пробуждений начата заново"),
                $"гашение карточки «координатор крутится без прогресса» ({stab.Id})");

        if (!allowed)
        {
            // Серия выбрана — карточка «координатор крутится без прогресса» ОДИН раз
            // (атомарный claim, RaiseCoordinatorSpinningAsync): молчаливой остановки
            // в режиме не бывает, но и спама на каждый отказ не должно быть.
            if (reason is not null && !reason.StartsWith("практика остановлена", StringComparison.Ordinal))
            {
                // Публикация регистрируется в реестр В ПОЛЁТЕ своим первым шагом — ДО
                // claim'а (доработки B1-3/B1-4): гашение (AcknowledgeSpinningCardsAsync)
                // дожидается хвоста и не гасит в никуда. Задача к этому моменту уже
                // запущена — claim поднят синхронно внутри неё.
                var raise = RaiseCoordinatorSpinningAsync(stab.Id);
                FireAndForget(raise, $"карточка «координатор крутится без прогресса» ({stab.Id})");
            }
            return (true, false, reason, generation);
        }

        stab.UpdatedAt = DateTime.UtcNow;
        _dir.Persist();
        FireAndForget(_state.BroadcastTeamImplementAsync(stab.Id, stab),
            $"рассылка состояния режима после расхода пробуждения ({sessionId})");
        return (true, true, null, generation);
    }

    // Компенсация несостоявшегося пробуждения: вызывающая сторона (SessionMessagingService
    // при дубле/отказе, ReportBlockerAsync при TooDeep) возвращает серию. Поколение
    // списания обязательно: возврат СТАРОЙ серии после продвижения (сброс серии) отбрасывается.
    public void RefundTeamWakeup(string sessionId, int generation)
    {
        if (_sessions.GetById(sessionId) is not { TeamImplement: { } } stab) return;

        var refunded = _run.WithTeamState(sessionId, t =>
        {
            // Отклонять старое действие ДО записи: поколение не совпало — серию уже
            // обнулили продвижением, вычитать нельзя.
            if (t.WakeupGeneration != generation) return false;
            if (t.WakeupsUsed <= 0) return false;
            t.WakeupsUsed--;
            return true;
        }) is true;

        if (!refunded) return;
        stab.UpdatedAt = DateTime.UtcNow;
        _dir.Persist();
        FireAndForget(_state.BroadcastTeamImplementAsync(sessionId, stab),
            $"рассылка состояния режима после возврата пробуждения ({sessionId})");
    }

    // Единая точка сброса серии пробуждений (доработка B1, пункт 4): вызывают её
    // ТОЛЬКО три точки внутри транзакции WithTeamState (под локом состояния штаба) —
    // продвижение шагов в TryConsumeTeamWakeup, новая вводная в SessionManager
    // .ResetTeamIterationOnUserInput и ветка Idle в TeamDecisionService. Инлайн-
    // дублей сброса больше нет; метод static — у него нет состояния экземпляра,
    // «вызвать без лока» по ссылке на экземпляр не выйдет. Поколение растёт —
    // возвраты прошлой серии отбрасываются (RefundTeamWakeup).
    internal static void ResetSeriesLocked(SessionTeamImplement team, string? progressKey = null)
    {
        team.WakeupsUsed = 0;
        team.WakeupGeneration++;
        team.WakeupProgressKey = progressKey;
    }

    // Отпечаток продвижения step-задач фичи штаба: «id:статус:вердикт» по каждому шагу,
    // отсортированный по id. Любая смена статуса, принятие (verdict) или возврат меняют
    // отпечаток. null — отслеживать нечего (штаб без фичи или стора задач): серия
    // накопительная. Источник шагов — тот же, что у проекции стадии (TeamStageReader):
    // задачи, созданные чатом-штабом (SourceSessionId) с ролью step этой фичи.
    private string? ComputeProgressKey(string sessionId, SessionTeamImplement team)
    {
        if (team.FeatureId is not { } featureId || _tasks is null) return null;
        var steps = _tasks.GetBySourceSession(sessionId)
            .Where(t => t.Role == TaskRoles.Step && t.FeatureId == featureId)
            .OrderBy(t => t.Id, StringComparer.Ordinal)
            .ToList();
        if (steps.Count == 0) return null;
        return string.Join("|", steps.Select(t =>
            $"{t.Id}:{t.Status}:{t.Verification?.Verdict ?? ""}"));
    }

    // Карточка «Координатор крутится без прогресса»: информационная (IsInformational),
    // кнопок нет. Путь погашения (доработка B1, пункт 3) — продвижение step-задач
    // (сброс в TryConsumeTeamWakeup → AcknowledgeSpinningCardsAsync) либо новая вводная
    // человека (ResetTeamIterationOnUserInput / ветка Idle → тот же вызов): серия
    // обнулена — карточка устарела и гаснет. Через EscalationRaiser, когда он есть:
    // хук вдобавок шлёт уведомление и push.
    private async Task RaiseCoordinatorSpinningAsync(string stabId)
    {
        // Регистрация хвоста В ПОЛЁТЕ — ПЕРВЫЙ ШАГ, до claim'а (доработка B1-4, канд.4):
        // тело исполняется синхронно до первого await (claim-лок, страховка GetOpen-
        // EscalationsSync с диска, ReadWave стора задач), и если регистрация случится
        // после пролога, конкурентный гасящий в этом окне не найдёт хвост: прочитает
        // пустую историю, погасит в никуда и снимет только что поднятый claim. Хвост —
        // TCS-задача: задача самого метода на момент регистрации ещё не существует.
        // TrySetResult в finally: гасящему важен сам факт завершения (успех или провал
        // публикации — провал гасящий переживает, карточки в истории при провале нет).
        // Ключ уникален на raiser'а (Interlocked по счёту): параллельные регистрации
        // не затирают друг друга (доработка B1-5, канд.2).
        var registration = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var key = (stabId, Interlocked.Increment(ref _raiseSeq));
        _spinningRaises[key] = registration.Task;
        try
        {
            await RaiseCoordinatorSpinningCoreAsync(stabId, key);
        }
        finally
        {
            registration.TrySetResult();
        }
    }

    private async Task RaiseCoordinatorSpinningCoreAsync(string stabId, (string SessionId, long Seq) registrationKey)
    {
        // Хвост, зарегистрированный ДО claim'а, ПРИНАДЛЕЖИТ этому raiser'у (доработка
        // B1-5, канд.2): проигравшие пути (сессия исчезла, claim занят победителем)
        // снимают СВОЙ хвост; хвост победителя остаётся в реестре до потребления
        // гасящим — гасящий ждёт хвост, чтобы не прочесть историю ДО append'а карточки.
        if (_sessions.GetById(stabId) is not { TeamImplement: { } team } stab)
        {
            _spinningRaises.TryRemove(registrationKey, out _);
            return;
        }

        // Атомарный claim (доработка B1, блокер 2): проверка «карточка уже поднята» и
        // метка поднятия — ОДНА транзакция под локом состояния штаба, параллельные
        // отказы при исчерпанной серии оставляют ровно одного победителя. Прежний
        // дедуп check-then-publish (открытые карточки → публикация) неатомарен, а
        // raiser (TeamWaveService.RaiseEscalationAsync) дедупа не имеет вовсе —
        // параллельные отказы давали дубль карточки и дубль push.
        var claimed = _run.WithTeamState(stabId, t =>
        {
            if (t.SpinningCardRaised) return false;
            t.SpinningCardRaised = true;
            return true;
        }) is true;
        if (!claimed)
        {
            // Проигравший (доработка B1-5, канд.2): claim занят победителем — снимаем
            // СВОЙ хвост (ключ уникален — чужую запись не затираем). Путь до этого
            // синхронен (claim-лок — без await), для внешнего наблюдателя хвост
            // проигравшего живёт ровно до возврата из TryConsumeTeamWakeup.
            _spinningRaises.TryRemove(registrationKey, out _);
            return;
        }

        // Страховка от рассинхрона (легаси-состояния, незавершённое гашение): открытая
        // карточка того же вида уже в ленте — вторую не поднимаем, claim снимаем.
        if (_history.GetOpenTeamEscalationsSync(stabId)
                .Any(c => c.Kind == TeamEscalationKind.CoordinatorSpinning))
        {
            ReleaseSpinningClaim(stabId);
            return;
        }

        var card = new TeamEscalation
        {
            Kind = TeamEscalationKind.CoordinatorSpinning,
            Title = TeamImplementPrompts.EscalationTitle(TeamEscalationKind.CoordinatorSpinning, ""),
            Details = "Серия пробуждений координатора исчерпана, а step-задачи фичи не двигались: "
                    + "исполнители будят штаб, но работа не продвигается. Практика НЕ остановлена — "
                    + "двиньте шаг (смените статус, примите или верните работу), и серия начнётся заново; "
                    + "карточка погасится сама — продвижением или новой вводной.",
            // Номер волны — из снимка step-задач (вычисляемое значение).
            Wave = TeamStageReader.ReadWave(stabId, team, _tasks).WaveNumber,
            Actions = [],
        };
        try
        {
            if (_sessions.TeamHandlers.EscalationRaiser is { } raise) await raise(stab, card);
            else await _history.PublishTeamEscalationAsync(stabId, card);
        }
        catch (Exception ex)
        {
            // Карточка — страховка, а не критичный путь: её провал не роняет отказ.
            // Claim снимаем: следующий отказ имеет право карточку поднять.
            _log.LogWarning(ex, "Карточка «координатор крутится без прогресса» ({SessionId}) не опубликована", stabId);
            ReleaseSpinningClaim(stabId);
        }
    }

    // Снятие claim'а карточки вращения (провал публикации / открытая карточка-страховка).
    private void ReleaseSpinningClaim(string stabId) =>
        _run.WithTeamState(stabId, t => { t.SpinningCardRaised = false; return true; });

    // Погашение карточки «координатор крутится без прогресса» (доработка B1, пункт 3):
    // серию обнулили продвижением step-задач либо новой вводной человека — карточка
    // устарела. Гасим штатным путём ResolveEscalationAsync — тем же, каким гасится
    // ответ человека (прецедент CloseStaleWaveGateCardsAsync) — с явной причиной;
    // гашение рассылаем, иначе подпись «снята» не дойдёт до ленты. Гашение идемпотентно:
    // ResolveEscalationAsync берёт неразрешённые карточки по CAS. Claim снимается
    // ПОСЛЕ гашения: пока гашение неилось, отказы подавляет claim — новая серия не
    // поднимет вторую карточку, пока первая не ушла.
    //
    // Гонка гашения/публикации (доработка B1-3, блокер 1 вердикта 3f967b48): публикация
    // карточки асинхронна (fire-and-forget RaiseCoordinatorSpinningAsync), и «отказ при
    // исчерпанной серии → продвижение» выстраивал чтение истории гашения ДО AppendAsync
    // публикации — прежний код снимал claim безусловно ВНЕ цикла, гасил ВНИКУДЬ и
    // оставлял открытую протухшую карточку при claim=false (страховка следующей серии
    // находила СТАРУЮ карточку и не поднимала новую). Теперь перед чтением ждём
    // завершившейся публикации: к моменту чтения её запись в историю гарантированно
    // легла, цикл гасит реально найденные карточки, и только затем claim снимается.
    //
    // Снятие claim условное (доработка B1-4, канд.3, вердикт 1170d563): окно B1-3
    // закрывало ожидание ОДНОГО хвоста, а снималось claim безусловно — без сверки с
    // реестром. Если пока гасили пришёл НОВЫЙ raiser (старый хвост упал, его catch
    // снял claim; новая серия claim'нула и публикуется), снятие чужого claim'а
    // оставляло открытую карточку при claim=false. Перед снятием реестр перепроверяется
    // ВНУТРИ транзакции: регистрация хвоста предшествует claim'у (B1-4), а claim и
    // снятие сериализованы одним локом штаба — если claim успели поднять, повторная
    // проверка его уже видит и claim не трогается (его снимет провал публикации или
    // следующее гашение, дождавшись этого хвоста).
    //
    // Реестр не затирается проигравшим (доработка B1-5, канд.2, вердикт 7c48a606):
    // гашение ждёт ВСЕ хвосты реестра чата, а не один «последний». Параллельные
    // отказы: победитель публикуется в полёте, проигравшие завершены — прежний
    // реестр «последний wins» хранил только завершённый хвост проигравшего, и
    // гасящий снимал claim до append'а победителя (открытая карточка при
    // claim=false — симптом блокера B1-3). Теперь у каждой записи ключ raiser'а:
    // проигравший claim'а снимает свой хвост, гасящий доживает до хвоста победителя
    // и убирает только переснятые записи.
    internal async Task AcknowledgeSpinningCardsAsync(string stabId, string reason)
    {
        try
        {
            // Публикации в полёте — ждём ВСЕ хвосты реестра этого чата: AppendAsync
            // карточки победителя должен лечь в историю ДО нашего чтения, иначе
            // погасим в никуда и снимем claim раньше времени (см. шапку метода).
            // Ждать «последний» хвост нельзя (доработка B1-5, канд.2): при
            // параллельных отказах он может принадлежать ЗАВЕРШЁННОМУ проигравшему,
            // пока хвост победителя всё ещё в публикации.
            var pending = _spinningRaises.Where(kv => kv.Key.SessionId == stabId).ToList();
            foreach (var entry in pending)
            {
                await entry.Value;
                // Из реестра убираем переснятую запись: ключ уникален на raiser'а —
                // чужую (свежую) запись удаление не трогает; хвосты, зарегистрированные
                // во время ожидания, останутся на следующее гашение.
                _spinningRaises.TryRemove(entry.Key, out _);
            }
            foreach (var card in await _history.GetOpenTeamEscalationsAsync(stabId))
            {
                if (card.Kind != TeamEscalationKind.CoordinatorSpinning) continue;
                var resolved = await _sessions.ResolveEscalationAsync(
                    stabId, card.Id, "resolvedByStaff", reason);
                if (resolved is null) continue;
                await _sessions.BroadcastAsync(stabId, new TeamEscalationMessage(card.Id,
                    card.Kind.ToWireToken(), card.Title, card.Details, card.Actions,
                    card.TaskId, card.Wave, Resolved: true, ChosenActionId: "resolvedByStaff",
                    card.PersonaId, ResolutionNote: reason, TaskTitle: card.TaskTitle));
                _log.LogInformation("Карточка «координатор крутится без прогресса» чата-штаба " +
                    "{SessionId} погашена: {Reason}", stabId, reason);
            }
        }
        catch (Exception ex)
        {
            // Гашение — страховка, не критичный путь: claim остаётся, следующий сброс
            // повторит попытку (отказы всё это время подавлены — дублей нет).
            _log.LogWarning(ex, "Гашение карточки «координатор крутится без прогресса» " +
                "({SessionId}) не удалось", stabId);
            return;
        }
        // Снятие claim условное (доработка B1-4, канд.3): в реестре остался хвост —
        // claim принадлежит новому raiser'у, не трогаем (см. шапку метода). Хвостов
        // на чат может быть НЕСКОЛЬКО (доработка B1-5, канд.2): значим факт любой
        // записи реестра этого чата — регистрация хвоста предшествует claim'у.
        _run.WithTeamState(stabId, t =>
        {
            if (_spinningRaises.Keys.Any(k => k.SessionId == stabId)) return true;
            t.SpinningCardRaised = false;
            return true;
        });
    }

    // Для fire-and-forget задач: ошибку логируем, а не теряем молча. Копия приватного
    // хелпера SessionManager — у вертикали свой логгер.
    private static void FireAndForget(Task task, string context) =>
        task.ContinueWith(
            t => Console.Error.WriteLine($"[TeamWakeupService] {context}: {t.Exception?.GetBaseException().Message}"),
            TaskContinuationOptions.OnlyOnFaulted);
}