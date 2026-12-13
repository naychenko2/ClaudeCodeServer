using System.Globalization;
using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.Tasks.Projector;

// ─── Волна 6: «Сводка состояния фичи» (GET features/{id} → brief), шаги B1a+B2b ────────────────
// Чистая функция над УЖЕ посчитанными объектами страницы фичи (FeatureRun, FeatureTimeline и
// выборкой FeatureTypical): ни чтения стора, ни журнала, ни собственного вывода состояния.
// kind — словарь от run.State (+ Hold.Reason, run.Closed), now — run.Now[0] либо Attention,
// done — счётчики run, elapsed — работа по часам стены из timeline.Totals.
//
// B2b: estimate — формула разреза п.3 над чужой выборкой: вызывающий передаёт тот же typical,
// что пошёл в stats; своего прохода по смерженным фичам здесь нет (EstimateOf).
//
// B5: note — голос эпика из TaskItem.Note (NoteOf/StaleOf, разрез п.1–2); queue всегда null
// (за скобками этой волны).
//
// B6 (дефект f2da9354): updatedAt — время последнего ЗАПИСАННОГО события состояния фичи (UpdatedAtOf),
// отдельное от computedAt: computedAt — момент этого ответа («насколько свеж снимок»), updatedAt —
// время состояния («насколько old показано»); снятие паузы/ожидания состояние меняет, но события не
// создаёт — значение откатывается к предыдущему событию. Оба поля остаются: они отвечают на разные вопросы.
//
// B8 (MAJOR-1 ревью R-F8): queueWaitMinutes — время в очереди для kind=queued (QueueWaitOf): от
// момента постановки удержания (FeatureHold.Since) до now, НЕ из work-интервалов (у фичи в очереди
// elapsed = WorkWallMinutes = 0, и подпись «в очереди N мин» была бы недостижима). Null — фича
// не в очереди.
//
// FS-E4: ask — одна фраза «что нужно от тебя» с источником тревоги (AskOf): источник — уже
// вычисленный run.Attention (FeatureProjector.cs:175-216), тот же единственный элемент и тот же
// приоритет stopped → wait → merge, второго расчёта нет; фразы по кодам остановки — словарь
// StopReasonPhrases. Тревоги нет — null.
//
// FS-V2 (макет v2 «Срок»): eta — ОДИН срок с источником (EtaOf): выбор между оценкой оркестратора
// и историей делает бэк (приоритет note → history), карточка фронта больше не выбирает сама;
// clockStopped — признак «часы стоят» (вид тревоги), при нём endsAt=null — отсутствие даты
// объяснено, а не молча спрятано (в note.estimate она гасилась без причины).
// FS-V2 доработка (ревью f03f4f60): устаревший голос срока не даёт — при brief.note.stale
// источник history (тот же предикат StaleOf, что у brief.note.stale, без второго расчёта).
//
// FS-O2c: в StaleOf добавлены возраст голоса (> StaleAgeHours) и число вердиктов принятия после
// записи (≥ StaleAcceptedSteps): стадия и категория prod-этапа не меняются днями, и оценка
// суточной давности выглядела свежей. «Сейчас» — тот же now, что у Build (чистая функция,
// подставляемые часы в тестах); напоминание оркестратору читает brief.note.stale и начинает
// срабатывать по возрасту само.
public static class FeatureBrief
{
    // Категории сводки (brief.kind, JSON camelCase-совместимые строки как в контракте разреза п. 4).
    public static class Kinds
    {
        public const string Running = "running";
        public const string WaitingYou = "waiting_you";
        public const string Error = "error";
        public const string Paused = "paused";
        public const string Queued = "queued";
        public const string Draft = "draft";
        public const string Idle = "idle";
        public const string Merged = "merged";
        public const string Closed = "closed";

        // Все категории разом (B15): значение, записанное в голос, может быть САМОЙ категорией
        // (новый штамп) или состоянием (голоса до B15 — достраиваются таблицей KindByState).
        internal static readonly IReadOnlySet<string> All = new HashSet<string>
        {
            Running, WaitingYou, Error, Paused, Queued, Draft, Idle, Merged, Closed,
        };
    }

    // Максимум элементов brief.next.
    public const int MaxNext = 3;

    // Коэффициент «на ревью» (разрез п.3): виток ревью стоит половины работы шага. Это константа,
    // не настройка: тест считает числа фикстуры по 0.5 (мутация 0.5 → 1 даёт красный).
    public const double ReviewCoefficient = 0.5;

    // estimate.source: единственный источник v1 — история проекта (разрез п.3).
    public const string EstimateSource = "history";

    // eta.source (FS-V2): сначала оценка оркестратора (note), затем история (порядок — план FS-V2).
    public const string EtaSourceNote = "note";
    public const string EtaSourceHistory = "history";

    // eta.clockStopped (FS-V2): вид тревоги, стоящей часами (run.Attention.Kind как есть:
    // FeatureProjector.cs:175-216). merge — не «часы стоят»: фича дошла до решения человека
    // по мержу, работа не встала.
    public const string ClockStoppedWait = "wait";
    public const string ClockStoppedStopped = "stopped";

    // «Сейчас»: = run.Now[0] либо Attention (без Now).
    public sealed record BriefNow(
        string Stage, string? TaskId, string? PersonaId, string? StepRef, string? Lane, DateTime? Since);

    // «Сделано»: счётчики run как есть.
    public sealed record BriefDone(int StepsAccepted, int StepsTotal, int Loops, string PlanState);

    // «Дальше»: ближайшие не начатые стадии.
    public sealed record BriefNext(string Stage, string? PersonaId);

    // estimate (B2b): «осталось», минуты — формула EstimateOf; p25–p75 — та же формула по тем же
    // квантилям выборки; sampleSize — n шаговой выборки (FeatureTypical.StepCount).
    public sealed record BriefEstimate(
        int RemainingMinutes, int P25, int P75, string Source, int SampleSize);
    // Заглушка: queue — шов очереди (за скобками этой волны).
    public sealed record BriefQueue(int Position, int Total);
    // BriefNote — контракт голоса наружу (разрез п.6): ровно эти поля. StateAtWrite хранимого
    // FeatureNote наружу не уходит (нужен только StaleOf), BySessionId — тем более.
    public sealed record BriefNote(
        string Text, DateTime At, string? ByPersonaId, bool ByUser, string StageAtWrite, bool Stale,
        BriefNoteEstimate? Estimate = null);

    // Оценка оркестратора наружу (макет 2, «Данные» таблицы 1–3): только срок и «что дальше», процент
    // фичи — один, из run.stepProgress; agreement — within/above/below
    // против истории (null — сравнивать не с чем); etaEndsAt — At + etaMinutes (null на паузе, в
    // очереди, в «ждёт вас» и без срока).
    public sealed record BriefNoteEstimate(
        List<string> Remaining, int? EtaMinutes, string? Why, string? Agreement, DateTime? EtaEndsAt);

    // Метки согласия (brief.note.estimate.agreement).
    public static class Agreements
    {
        public const string Within = "within";
        public const string Above = "above";
        public const string Below = "below";
    }

    // Порог правила двух оценок: расхождение — вне [p25, p75] И не меньше 30 мин против remainingMinutes.
    public const int AgreementMinGapMinutes = 30;

    // Состояния строки brief.active[] (макет 2, «Данные» таблица 3).
    public static class ActiveStates
    {
        public const string Working = "working";
        public const string Review = "review";
        public const string WaitingYou = "waiting_you";
        public const string Error = "error";
        public const string Held = "held";
    }

    // Строка «Сейчас» (brief.active[]): текст строки собирает фронт по stage/stepRef/lane, бэк
    // его не склеивает. Stage — стадия конвейера (cut|design|plan|prod|review|qa|final|merge);
    // у эпика, ждущего человека, — «feature».
    public sealed record BriefActive(
        string TaskId, string Stage, string? StepRef, string? Lane, string? PersonaId,
        string State, DateTime Since, string? Reason);

    // FS-E4: фиксированные фразы brief.ask — для тревоги merge и для реального wait без текста
    // причины (аномальные данные: wait пишется с текстом — SetAwaitingHuman пишет Since и Reason
    // парой, TaskManager.cs:1611-1626).
    public const string MergeAskText = "Нужно решение по мержу";
    public const string WaitAskFallback = "Жду вашего решения";

    // brief.ask (FS-E4): одна фраза «что нужно от тебя» с источником тревоги. text — фраза
    // (≤ TaskManager.AwaitingAskMaxLength), source — вид тревоги (stopped|wait|merge,
    // run.Attention.Kind как есть), since/personaId/sessionId — поля тревоги как есть.
    public sealed record BriefAsk(
        string Text, string Source, DateTime? Since, string? PersonaId, string? SessionId);

    // brief.eta (FS-V2, макет v2 «Срок»): ОДИН срок вместо выбора карточки между note.estimate
    // и estimate. minutes — срок всегда есть (eta null ⇔ числа нет — «одного срока» без числа
    // не бывает); endsAt — дата от оценки оркестратора (note.estimate), у «истории» её нет
    // никогда; при clockStopped='wait' гасится, при 'stopped' остаётся прежней оценкой —
    // «оценка до остановки» (FS-T2, EtaOf ниже); source — что именно показано (note|history);
    // clockStopped — почему часы стоят: stopped — остановка, wait — ждём ответа человека,
    // null — часы идут.
    public sealed record BriefEta(int Minutes, DateTime? EndsAt, string Source, string? ClockStopped);

    // brief: контракт ответа (разрез п. 6).
    public sealed record Brief(
        string Kind,
        BriefNow? Now,
        string? Reason,
        BriefDone Done,
        List<BriefNext> Next,
        int? ElapsedMinutes,
        BriefEstimate? Estimate,
        BriefQueue? Queue,
        // B8 (MAJOR-1 ревью R-F8): время в очереди (минуты) — только у kind=queued, от момента
        // постановки удержания (FeatureHold.Since) до now. Отдельное от ElapsedMinutes: у фичи в
        // очереди work-интервалов нет (elapsed = 0), и «в очереди N мин» отдаёт ровно это поле.
        // null — фича не в очереди.
        int? QueueWaitMinutes,
        BriefNote? Note,
        // Срок первой оценки оркестратора после старта фичи (TaskItem.InitialEtaMinutes, пишется один
        // раз): итог закрытой фичи «на старте обещали ≈ N». null — оценки со сроком после старта не было.
        int? InitialEtaMinutes,
        // B6 (дефект f2da9354): время последнего записанного события состояния фичи (UpdatedAtOf).
        // Отличается от ComputedAt: он — момент этого ответа, updatedAt — момент последнего записанного
        // события состояния (снятие паузы/ожидания события не создаёт, значение откатывается).
        // null — событий состояния нет вовсе (run без эпика и без задач — тестовая фикстура);
        // в реальных данных эпик есть всегда, поэтому у живой фичи поле заполнено.
        DateTime? UpdatedAt,
        // Все активные задачи фичи (макет 2, таблица 3); brief.now остаётся для совместимости.
        List<BriefActive> Active,
        // Оценка старта фичи в очереди по впереди стоящим фичам и их remainingMinutes
        // (QueueStartEstimateOf); null — не в очереди или данных нет.
        DateTime? QueueStartEstimate,
        // FS-E4: одна фраза «что нужно от тебя» с источником тревоги (AskOf из run.Attention).
        // null — тревоги нет.
        BriefAsk? Ask,
        // FS-V2: один «Срок» с источником и признаком «часы стоят» (EtaOf): выбор источника
        // делает бэк (note → history), карточка фронта не выбирает сама. null — ни одной
        // оценки нет.
        BriefEta? Eta,
        DateTime ComputedAt);

    // Таблица kind: FeatureStates → категория. paused расщепляется по Hold.Reason, merged — по
    // run.Closed (см. KindOf). Единая точка правды; тест перебирает константы FeatureStates
    // рефлексией, поэтому новое состояние без строки здесь даёт красный тест (и исключение в Build).
    internal static readonly IReadOnlyDictionary<string, string> KindByState = new Dictionary<string, string>
    {
        [FeatureStates.Running] = Kinds.Running,
        [FeatureStates.Merging] = Kinds.Running,
        [FeatureStates.Waiting] = Kinds.WaitingYou,
        [FeatureStates.MergePending] = Kinds.WaitingYou,
        [FeatureStates.Stopped] = Kinds.Error,
        [FeatureStates.Paused] = Kinds.Paused,
        [FeatureStates.Draft] = Kinds.Draft,
        [FeatureStates.NotStarted] = Kinds.Idle,
        [FeatureStates.Idle] = Kinds.Idle,
        [FeatureStates.Merged] = Kinds.Merged,
        [FeatureStates.Closed] = Kinds.Closed,
    };

    // timeline — null, если статистики нет (elapsedMinutes тогда null). typical — чужая выборка,
    // тот же экземпляр, что пошёл в stats; null или без шаговых метрик — estimate null. Состояние
    // вне таблицы — InvalidOperationException: молча подставлять категорию нельзя (фронт сам не маппит).
    // projectRuns — все фичи владельца (для queueStartEstimate; null — очередь не считаем),
    // slotLimit — FeatureQueuePolicy.Limit(config).
    public static Brief Build(FeatureRun run, FeatureTimeline? timeline,
        FeatureTypical.TypicalFeatureStats? typical, DateTime now,
        IReadOnlyList<FeatureRun>? projectRuns = null, int slotLimit = 1)
    {
        ArgumentNullException.ThrowIfNull(run);

        var kind = KindOf(run);

        var estimate = EstimateOf(run, typical, kind);
        // Голос считается раньше eta: оценка оркестратора для eta — та же вычисленная
        // note.estimate (EstimateOfNote), второго расчёта по тем же входам нет.
        var note = NoteOf(run, kind, estimate, now);

        return new Brief(
            kind,
            NowOf(run),
            ReasonOf(run, kind),
            new BriefDone(run.StepsAccepted, run.StepsTotal, run.Verdicts.Loops, run.StepProgress.PlanState),
            NextOf(run),
            timeline?.Totals.WorkWallMinutes,
            estimate,
            Queue: null,
            QueueWaitMinutes: QueueWaitOf(run, kind, now),
            Note: note,
            InitialEtaMinutes: run.Epic?.InitialEtaMinutes,
            UpdatedAt: UpdatedAtOf(run),
            Active: ActiveOf(run),
            QueueStartEstimate: QueueStartEstimateOf(run, kind, typical, now, projectRuns, slotLimit),
            Ask: AskOf(run),
            Eta: EtaOf(note, estimate, ClockStoppedOf(run)),
            now);
    }

    // brief.active[] (макет 2, таблица 3): InProgress-задачи фичи (эпик — только когда он ждёт
    // человека) без хвостов после мержа. Состояние: прервана паузой (run.Interrupted) → held;
    // валидная остановка → error (приоритет stopped → wait, как у Attention); AwaitingHumanSince
    // → waiting_you; ревью/проверка/финал → review; иначе working. Порядок: ждёт человека →
    // ошибка/стоит (error, held) → остальные; внутри первых двух групп давно ждущая выше, у
    // остальных свежая выше — как в Now, чтобы brief.now (первая строка) совпадал с active[0].
    private static List<BriefActive> ActiveOf(FeatureRun run)
    {
        var tails = run.PostMergeTails.ToHashSet(StringComparer.Ordinal);
        var rows = new List<BriefActive>();
        foreach (var t in AllTasksOf(run))
        {
            if (t.Status == TaskItemStatus.Done || tails.Contains(t.Id)) continue;
            var isEpic = ReferenceEquals(t, run.Epic);
            var inWork = !isEpic && t.Status == TaskItemStatus.InProgress;
            if (!inWork && t.AwaitingHumanSince is null) continue;

            var stage = isEpic ? "feature" : FeatureTimeMath.RoleToStage(t.Role);
            string state;
            DateTime since;
            string? reason = null;
            if (run.Interrupted.Contains(t.Id))
            {
                state = ActiveStates.Held;
                since = t.ExecutorStoppedAt ?? run.Hold?.Since ?? t.CreatedAt;
            }
            else if (FeatureProjector.HasValidStopMark(t))
            {
                state = ActiveStates.Error;
                since = t.ExecutorStoppedAt!.Value;
                reason = t.ExecutorStopReason;
            }
            else if (t.AwaitingHumanSince is { } awaiting)
            {
                state = ActiveStates.WaitingYou;
                since = awaiting;
                reason = t.AwaitingHumanReason;
            }
            else
            {
                state = stage is "review" or "qa" or "final" ? ActiveStates.Review : ActiveStates.Working;
                since = t.ClaudeStartedAt ?? t.CreatedAt;
            }
            rows.Add(new BriefActive(t.Id, stage, t.StepRef, t.Lane ?? LaneOf(run, t.StepRef),
                t.PersonaId, state, since, reason));
        }

        static int Group(BriefActive a) => a.State switch
        {
            ActiveStates.WaitingYou => 0,
            ActiveStates.Error or ActiveStates.Held => 1,
            _ => 2,
        };
        return rows
            .OrderBy(Group)
            .ThenBy(a => Group(a) < 2 ? a.Since : DateTime.MinValue)
            .ThenByDescending(a => Group(a) < 2 ? DateTime.MinValue : a.Since)
            .ThenBy(a => a.TaskId, StringComparer.Ordinal)
            .ToList();
    }

    // brief.queueStartEstimate (макет 2, таблица 2): старт фичи в очереди = now + время, когда
    // освободится слот для неё. Очередь и занятость слота — те же функции, по которым очередь
    // снимает следующую фичу (FeatureQueuePolicy.Order, FeatureProjector.OccupiesSlot) — второго
    // порядка нет. Слоты — limit штук: занятые фичи освобождают слот через свой remainingMinutes,
    // фичи очереди впереди берут самый ранний слот и держат его свой remainingMinutes. Нет данных
    // хотя бы по одной фиче впереди (RemainingOf = null) — null: частичное число обещать нельзя.
    // Для фичи не в очереди и без набора фич проекта — null.
    private static DateTime? QueueStartEstimateOf(FeatureRun run, string kind,
        FeatureTypical.TypicalFeatureStats? typical, DateTime now,
        IReadOnlyList<FeatureRun>? projectRuns, int slotLimit)
    {
        if (kind != Kinds.Queued || projectRuns is null) return null;
        var peers = projectRuns.Where(r => r.Epic.ProjectId == run.Epic.ProjectId).ToList();
        var queue = FeatureQueuePolicy.Order(peers);
        var index = -1;
        for (var i = 0; i < queue.Count; i++)
            if (queue[i].FeatureId == run.FeatureId) { index = i; break; }
        if (index < 0) return null;

        var finish = new List<int>();
        foreach (var busy in peers.Where(FeatureProjector.OccupiesSlot))
        {
            if (RemainingOf(busy, typical) is not { } minutes) return null;
            finish.Add(minutes);
        }
        var limit = Math.Max(1, slotLimit);
        finish.Sort();
        // Занято больше лимита: голова очереди стартует, когда число занятых упадёт ниже лимита.
        if (finish.Count > limit) finish.RemoveRange(0, finish.Count - limit);
        while (finish.Count < limit) finish.Add(0);

        for (var i = 0; i < index; i++)
        {
            if (RemainingOf(queue[i], typical) is not { } minutes) return null;
            var slot = finish.IndexOf(finish.Min());
            finish[slot] += minutes;
        }
        return now.AddMinutes(finish.Min());
    }

    // paused + Hold.Reason = queue → queued («в очереди»), иначе paused («на паузе»).
    // merged + run.Closed → closed: смерженная с закрытым эпиком закрыта; смерженная с открытым
    // эпиком (Closed=false, FeatureRun.cs:95-98) остаётся merged — то же расщепление, что
    // FeatureProjector.Bucket (FeatureProjector.cs:1764), kind и bucket не расходятся.
    // internal — для строки индекса: Б-1.2 берёт из этой же функции, своего маппинга не заводим.
    internal static string KindOf(FeatureRun run)
    {
        if (!KindByState.TryGetValue(run.State, out var kind))
            throw new InvalidOperationException(
                $"Состояние фичи «{run.State}» не описано в таблице brief.kind (FeatureBrief.KindByState).");
        if (run.State == FeatureStates.Paused && run.Hold?.Reason == FeatureHoldReasons.Queue)
            return Kinds.Queued;
        return run.State == FeatureStates.Merged && run.Closed ? Kinds.Closed : kind;
    }

    // B15: категория ДЛЯ ШТАМПА голоса — та же величина, что и brief.kind (тот же KindOf).
    // Ею, а не сырым run.State, помечается голос в момент записи: у фичи в очереди run.State =
    // «paused» (причина удержания не хранится), а категория — «queued»; сравнение штампа с текущей
    // категорией иначе даёт «сменилась» с первой секунды (дефект 415c1c80).
    // Состояние вне таблицы — сырым state: StaleOf его не достроит (fail-closed) и голос будет
    // устаревшим, но штамп не уронит запись голоса исключением.
    internal static string KindAtWriteOf(FeatureRun run) =>
        KindByState.ContainsKey(run.State) ? KindOf(run) : run.State;

    // B8 (MAJOR-1 ревью R-F8): время в очереди — от момента постановки удержания до now. Момент —
    // FeatureHold.Since: TaskManager.SetHold штампует его моментом постановки, проектор копирует
    // поле эпика в run.Hold (FeatureRun.cs:29) — нового хранилища нет. Не work-интервалы: у фичи
    // в очереди elapsedMinutes = WorkWallMinutes = 0. Null — фича не в очереди (kind ≠ queued —
    // paused/черновик/остальные, и queue-удержание вне paused); 0 — граница [Since, now): удержание,
    // поставленное в момент ответа, и будущий Since (аномалия данных: отрицательного времени не
    // обещаем). При пере-постановке в очередь Since — момент последней постановки: честное время
    // ТЕКУЩЕГО стояния, прошлые интервалы очереди сюда не суммируются.
    private static int? QueueWaitOf(FeatureRun run, string kind, DateTime now)
    {
        if (kind != Kinds.Queued || run.Hold is null) return null;
        var minutes = (long)(now - run.Hold.Since).TotalMinutes;
        return minutes < 0 ? 0 : (int)minutes;
    }

    // FS-V1 (разрез §2.1 П2): ЕДИНАЯ «текущая стадия» фичи — стадия первой идущей задачи
    // (run.Now[0]), иначе первая активная стадия конвейера. Приём как у ComputeState для
    // состояния (ADR-031 §3.1): одна функция, потребители своей правила не держат. Через неё
    // работают все четыре пути величины: ActiveStageOf (штамп StageAtWrite и StaleOf),
    // brief.now.stage (NowOf), stages[].state = "active" (FeatureProjector.BuildCore, расчёт
    // activeIndex — держит то же правило) и row.now0.stage (Now0Of берёт run.Now[0]).
    // Следствие принято разрезом: у старых голосов StageAtWrite мог быть «первой активной»
    // стадией, а работа шла в другой — «устарел» у таких голосов меняется (тест
    // Note_ШтампПервойАктивнойПриРаботеВДругойСтадииДаётStale).
    // Идущих задач нет — вторая половина правила (FirstActiveStageOf): на паузе Now гасится
    // намеренно (W4-HOLD-D), в stopped/waiting/idle в Now только идущие — голос, записанный там,
    // не устаревший с первой секунды (B14, возврат FIN 74722f13).
    internal static string CurrentStageOf(FeatureRun run) =>
        run.Now.FirstOrDefault()?.Stage ?? FirstActiveStageOf(run);

    // Первая активная стадия конвейера — вторая половина CurrentStageOf: по ней судится фича без
    // идущих задач. Стадии считает проектор (FeatureProjector.BuildCore, расчёт activeIndex): фича без задач стоит
    // на «cut», с todo-шагом — на «prod»; пусто только когда все стадии пройдены (merge done).
    private static string FirstActiveStageOf(FeatureRun run) =>
        run.Stages.FirstOrDefault(s => s.State == "active")?.Key ?? "";

    // Активная стадия — существующий внешний вход штампа голоса (TasksController.cs:1276,
    // TasksToolset.cs:617): их правка вне шага FS-V1, поэтому имя сохранено; правило одно —
    // CurrentStageOf, своего «первого активного» эта точка больше не держит.
    internal static string ActiveStageOf(FeatureRun run) => CurrentStageOf(run);

    // «Сейчас»: первая запись Now; иначе тревога (Attention). Стадия — CurrentStageOf: для Now[0]
    // это его стадия, для тревоги без идущих задач — первая активная стадия конвейера (у Attention
    // своего ключа стадии нет). Ни того ни другого — null.
    private static BriefNow? NowOf(FeatureRun run)
    {
        var first = run.Now.FirstOrDefault();
        if (first is not null)
            return new BriefNow(CurrentStageOf(run), first.TaskId, first.PersonaId, first.StepRef,
                LaneOf(run, first.StepRef), first.StartedAt);

        var attention = run.Attention;
        if (attention is null) return null;
        return new BriefNow(CurrentStageOf(run), attention.TaskId, attention.PersonaId, null, null, attention.Since);
    }

    // Линия — у готовой цепочки шага (FeatureStepChain.Lane); шага нет — null.
    private static string? LaneOf(FeatureRun run, string? stepRef) =>
        stepRef is null ? null : run.StepChains.FirstOrDefault(c => c.StepRef == stepRef)?.Lane;

    // Причина: Attention.Reason; у паузы/очереди без тревоги — код Hold.Reason (manual/queue).
    private static string? ReasonOf(FeatureRun run, string kind)
    {
        if (!string.IsNullOrEmpty(run.Attention?.Reason)) return run.Attention!.Reason;
        return kind is Kinds.Paused or Kinds.Queued ? run.Hold?.Reason : null;
    }

    // brief.ask (FS-E4): одна фраза «что нужно от тебя». Источник — уже вычисленный run.Attention
    // (FeatureProjector.cs:175-216): приоритет stopped → wait → merge и выбор задачи решены там;
    // здесь отображение единственного элемента, второго расчёта тревоги нет (как NowOf/ReasonOf).
    // Тревоги нет — null. Текст: wait — AwaitingHumanReason задачи (пишется парой с Since, ≤120 —
    // TaskManager.SetAwaitingHuman); merge — фиксированная; stopped — StopReasonPhrases по коду
    // (неизвестный код или пометка без кода — общая фраза). Реальный wait без текста (аномальные
    // данные) — общая фраза: сигнал «ждёт вас» не должен теряться. Лимит держится и здесь: хранилище
    // могло быть правлено минуя продюсера.
    // FS-V4: internal — ту же функцию зовёт строка индекса (FeatureProjector.BuildRow): своей копии
    // логики в индексе нет, инвариант row.ask == brief.ask держится одной функцией.
    internal static BriefAsk? AskOf(FeatureRun run)
    {
        var attention = run.Attention;
        if (attention is null) return null;

        var text = attention.Kind switch
        {
            "wait" => string.IsNullOrWhiteSpace(attention.Reason) ? WaitAskFallback : attention.Reason!.Trim(),
            "merge" => MergeAskText,
            "stopped" => StopReasonPhrases.PhraseFor(attention.Reason),
            // Виды attention — только эти три (FeatureProjector.cs:175-216); иное — аномальные данные.
            _ => null,
        };
        if (text is null) return null;
        if (text.Length > TaskManager.AwaitingAskMaxLength) text = TrimToTextElements(text, TaskManager.AwaitingAskMaxLength);

        return new BriefAsk(text, attention.Kind, attention.Since, attention.PersonaId, attention.LinkedSessionId);
    }

    // Обрезка под лимит по границе text-элемента (StringInfo), а не по индексу UTF-16: суррогатная
    // пара (эмодзи) и кластер с комбинингом не рвутся пополам — cut встаёт на последнюю границу
    // текста, укладывающуюся в лимит. Лимит остаётся в единицах UTF-16: тот же, что проверяет
    // SetAwaitingHuman (TaskManager.cs:1641).
    private static string TrimToTextElements(string text, int limit)
    {
        var cut = 0;
        while (cut < text.Length)
        {
            var next = cut + StringInfo.GetNextTextElement(text, cut).Length;
            if (next > limit) break;
            cut = next;
        }
        return text[..cut];
    }

    // «Дальше»: стадии ПОСЛЕ активной со state pending (skipped/absent пропускаются), ≤ MaxNext.
    // Нет активной стадии (всё пройдено) — пусто. Исполнитель — первый из PersonaIds стадии.
    private static List<BriefNext> NextOf(FeatureRun run)
    {
        var activeIndex = run.Stages.FindIndex(s => s.State == "active");
        if (activeIndex < 0) return [];
        return run.Stages
            .Skip(activeIndex + 1)
            .Where(s => s.State == "pending")
            .Take(MaxNext)
            .Select(s => new BriefNext(s.Key, s.PersonaIds.FirstOrDefault()))
            .ToList();
    }

    // estimate (B2b, разрез п.3): «осталось» ≈ stepMinutes × (Work + NotCreated + 0.5 × Review) + tailMinutes,
    // где stepMinutes/tailMinutes — медианы выборки FeatureTypical (чужой, см. Build), Work/NotCreated/
    // Review — корзины шагов run.StepProgress. Лента p25–p75 — та же формула по тем же квантилям
    // выборки: k ≥ 0 и p25 ≤ медиана ≤ p75 по каждой метрике — порядок ленты не инвертируется,
    // округление одно по концу (Math.Round, как хвостовые числа FeatureTypical).
    // Оценки нет в случаях (разрез п.3 «Когда оценки нет»): состояние queued/paused/closed/draft/merged
    // (часы стоят, фича не идёт или уже смержена — вместо «осталось» итог Summary), план не нарезан
    // или нарезан частично (PlanState = pending/partial:
    // знаменатель шагов неизвестен или неполон — при partial NotCreated считает только шаги нарезанных
    // планов, оценка вышла бы заниженной; решение Софьи: обещать число по неполному плану хуже, чем
    // не обещать ничего), выборка не построена (n < 3 — FeatureTypical отдаёт шаговые метрики null).
    // PlanState сравнивается только с константами FeatureStepAccounting.Plan* — определение значения
    // одно, сравнение с литералом разъехало бы с ним молча.
    private static BriefEstimate? EstimateOf(FeatureRun run,
        FeatureTypical.TypicalFeatureStats? typical, string kind)
    {
        if (kind is Kinds.Queued or Kinds.Paused or Kinds.Closed or Kinds.Draft or Kinds.Merged) return null;
        return EstimateCore(run, typical);
    }

    // «Осталось» фичи без проверки категории: нужна и для фич впереди в очереди (у них kind=queued,
    // EstimateOf там null по смыслу «часы стоят», а работа до конца остаётся тем же числом).
    private static int? RemainingOf(FeatureRun run, FeatureTypical.TypicalFeatureStats? typical) =>
        EstimateCore(run, typical)?.RemainingMinutes;

    private static BriefEstimate? EstimateCore(FeatureRun run, FeatureTypical.TypicalFeatureStats? typical)
    {
        if (run.StepProgress.PlanState is FeatureStepAccounting.PlanPending or FeatureStepAccounting.PlanPartial)
            return null;
        var steps = typical?.StepMinutes;
        var tails = typical?.TailMinutes;
        if (steps is null || tails is null) return null;

        double k = run.StepProgress.Work + run.StepProgress.NotCreated
            + ReviewCoefficient * run.StepProgress.Review;
        return new BriefEstimate(
            (int)Math.Round(steps.Median * k + tails.Median),
            (int)Math.Round(steps.P25 * k + tails.P25),
            (int)Math.Round(steps.P75 * k + tails.P75),
            EstimateSource,
            typical!.StepCount);
    }

    // B5 (разрез п.1–2, п.6): голос эпика из TaskItem.Note (хранимое поле B3; доходит сюда через
    // FeatureRun.Epic — BuildCore держит исходный TaskItem). Наружу — ровно поля контракта:
    // text/at/byPersonaId/byUser/stageAtWrite/stale; bySessionId наружу не уходит, stateAtWrite
    // служит только StaleOf. ByPersonaId — null: хранимый FeatureNote (B3) persona автора не несёт
    // (только чат BySessionId); заполнить его — аддитивная правка модели, не проектора.
    // Run без эпика (тестовая фикстура) или без голоса — null: «голоса нет → строки нет совсем».
    // FS-V4: internal — вход EtaOf для строки индекса (FeatureProjector.BuildRow): тот же голос и
    // тот же StaleOf, без истории (history там null); логики здесь нет — только видимость.
    // FS-O2c: now — «сейчас» вызывающего (тот же, что у Build; BuildRow получает его из
    // BuildIndexCore): по нему StaleOf меряет возраст голоса.
    internal static BriefNote? NoteOf(FeatureRun run, string kind, BriefEstimate? history, DateTime now)
    {
        var note = run.Epic?.Note;
        if (note is null) return null;

        return new BriefNote(
            note.Text, note.At, null, note.ByUser, note.StageAtWrite,
            StaleOf(run, note, kind, now), EstimateOfNote(note, kind, history));
    }

    // Оценка оркестратора (макет 2): устаревание — то же StaleOf, что у голоса (отдельной логики нет:
    // фронт берёт brief.note.stale).
    // etaEndsAt = note.At + etaMinutes от момента записи, а не от «сейчас» (срок не «уползает» с
    // каждым обновлением страницы); на паузе, в очереди и в «ждёт вас» не отдаётся.
    private static BriefNoteEstimate? EstimateOfNote(FeatureNote note, string kind, BriefEstimate? history)
    {
        if (note.Estimate is not { } e) return null;
        DateTime? endsAt = e.EtaMinutes is { } eta && kind is not (Kinds.Paused or Kinds.Queued or Kinds.WaitingYou)
            ? note.At.AddMinutes(eta)
            : null;
        return new BriefNoteEstimate((e.Remaining ?? []).ToList(),
            e.EtaMinutes, e.Why, AgreementOf(e.EtaMinutes, history), endsAt);
    }

    // Правило двух оценок: вне [p25, p75] истории И разница с remainingMinutes ≥ 30 мин — above/below,
    // иначе within; нет срока оркестратора или истории — null.
    internal static string? AgreementOf(int? eta, BriefEstimate? history)
    {
        if (eta is not { } minutes || history is null) return null;
        if (Math.Abs(minutes - history.RemainingMinutes) < AgreementMinGapMinutes) return Agreements.Within;
        if (minutes > history.P75) return Agreements.Above;
        if (minutes < history.P25) return Agreements.Below;
        return Agreements.Within;
    }

    // brief.eta (FS-V2, макет v2 «Срок»): один срок — выбор источника делает бэк, карточка
    // фронта больше не выбирает между note.estimate и estimate. Приоритет (план FS-V2):
    // оценка оркестратора, затем история.
    // «Оценка отдаётся» = etaMinutes есть: оценка без срока — не срок (её «что дальше» и why
    // остаются в note.estimate), срок тогда берётся из истории — иначе карточке доставался бы
    // пустый срок там, где число есть.
    // FS-V2 доработка (ревью f03f4f60): устаревшая оценка — не срок: пока голос устарел
    // (note.stale), число из голоса не берётся, источник — история (то же правило, что у фронта,
    // FeatureBriefModel.ts estimateView). Предикат один: StaleOf, уже вычисленный NoteOf
    // (тот же brief.note.stale), второго расчёта нет. Инвариант: eta.source == "note"
    // ⇒ note.stale == false.
    // Нижний порог: меньше минуты — не срок (фронт отбрасывает remainingMinutes < 1,
    // FeatureBriefModel.ts:589): такая оценка считается отсутствующей.
    // minutes — всегда число (eta без числа — null: «одного срока» без числа не бывает);
    // endsAt — дата note.estimate (от момента записи голоса, не от «сейчас» — та же база, что
    // EstimateOfNote), у истории даты нет никогда. Оценок нет обеих — eta null.
    // FS-T2 (решение Андрея 11.11, карточка 47a8f163): дата гасится только при 'wait' — часы
    // стоят из-за ожидания человека, и обещание «к чему» при таких часах не держится. При
    // 'stopped' дата остаётся: оценка при остановке — оценка «до остановки», её дата прежняя
    // (макет v2: подпись «оценка до остановки» — на фронте, отдельная карточка). Раньше дата
    // гасилась при любом непустом clockStopped.
    // FS-V4: internal — ту же функцию зовёт строка индекса (FeatureProjector.BuildRow) с history=null:
    // срок по истории в индексе не считаем (ADR-031 §3.4), поэтому source там только "note" или null.
    internal static BriefEta? EtaOf(BriefNote? note, BriefEstimate? history, string? clockStopped)
    {
        int minutes;
        DateTime? endsAt;
        string source;
        if (note is { Stale: false, Estimate: { EtaMinutes: >= 1 } est })
        {
            minutes = est.EtaMinutes!.Value;
            endsAt = est.EtaEndsAt;
            source = EtaSourceNote;
        }
        else if (history is { RemainingMinutes: >= 1 })
        {
            minutes = history.RemainingMinutes;
            endsAt = null;
            source = EtaSourceHistory;
        }
        else
        {
            return null;
        }
        if (clockStopped == ClockStoppedWait) endsAt = null;
        return new BriefEta(minutes, endsAt, source, clockStopped);
    }

    // Признак «часы стоят» (FS-V2): вид тревоги как есть (тот же единственный источник, что
    // ask/now/reason — run.Attention, FeatureProjector.cs:175-216, второго расчёта нет):
    // wait — фича ждёт человека, stopped — исполнитель встал. merge — не «часы стоят»: до
    // решения по мержу работа дошла сама; тревоги нет — null.
    // FS-V4: internal — вход EtaOf для строки индекса (тот же признак, что у страницы).
    internal static string? ClockStoppedOf(FeatureRun run) => run.Attention?.Kind switch
    {
        "wait" => ClockStoppedWait,
        "stopped" => ClockStoppedStopped,
        _ => null,
    };

    // Пороги устаревания голоса (FS-O2c): возраст (часы) и число вердиктов принятия после записи.
    // Значения — вопрос Андрея (план волны), правка только здесь: потребители читают признак
    // brief.note.stale, а не пороги.
    public const int StaleAgeHours = 12;
    public const int StaleAcceptedSteps = 3;

    // Признак устаревания (разрез п.2, B14 возврат FIN 74722f13, B15 дефект 415c1c80, FS-O2c):
    // голос устарел, если StageAtWrite ≠ текущей стадии ИЛИ категория (brief.kind) сменилась
    // с момента записи ИЛИ голос старше StaleAgeHours ИЛИ после записи принято не меньше
    // StaleAcceptedSteps вердиктов принятия (AcceptedVerdictsAfter).
    // Единая база: StageAtWrite штампуется той же CurrentStageOf, что и это сравнение (её зовут
    // REST PUT и MCP featureNote) — голос, записанный на «ждёт вас» / паузе / idle (Now пуст,
    // работает вторая половина правила), не устаревший с первой секунды: стадия не менялась.
    // FS-V1: «текущей» считается стадия идущей задачи, а не первая непройденная стадия конвейера,
    // поэтому голос, записанный, когда работа шла не там, где «первая активная», устаревает —
    // следствие принято разрезом (§2.1, П2), оно покрыто тестом. Стадия задачи в петле на штамп
    // отдельно не влияет: штамп — та же величина, что у всех потребителей стадии.
    // Категория на момент записи (B15): штамп — САМА категория (FeatureBrief.KindAtWriteOf, та же
    // величина, что brief.kind), поэтому голос, записанный в очереди, свежий до смены категории.
    // Старые голоса (до B15) хранят СОСТОЯНИЕ — они достраиваются таблицей KindByState (fail-closed
    // для неизвестного значения).
    // FS-O2c (два новых условия через «или», пороги — константы выше): стадия и категория
    // prod-этапа не меняются днями, и оценка суточной давности выглядела свежей.
    // Возраст: строго больше StaleAgeHours (ровно StaleAgeHours — ещё не устарел).
    // Принятые вердикты: не меньше StaleAcceptedSteps с временем вердикта позже Note.At
    // (AcceptedVerdictsAfter). now — тот же, что у Build/BuildRow, второго источника времени нет.
    private static bool StaleOf(FeatureRun run, FeatureNote note, string kind, DateTime now)
    {
        if (note.StageAtWrite != CurrentStageOf(run)) return true;
        var kindAtWrite = KindFromStamp(note.StateAtWrite);
        if (kindAtWrite is null) return true;
        if (kindAtWrite != kind) return true;
        if (now - note.At > TimeSpan.FromHours(StaleAgeHours)) return true;
        return AcceptedVerdictsAfter(run, note.At) >= StaleAcceptedSteps;
    }

    // FS-O2c: число вердиктов принятия (FeatureProjector.IsAcceptance — единый предикат, своего
    // словаря здесь нет) задач рана с временем вердикта позже момента записи голоса. Время
    // вердикта — Verification.VerifiedAt: его ставит сервер на всех путях вердикта
    // (TaskManager.cs:586/1439, TasksController.cs:646, TasksToolset.cs:508/691); без отметки
    // (старые/синтетические данные) вердикт не считается — его возраст неизвестен. Состав задач
    // — AllTasksOf (тот же, что у UpdatedAtOf): вердикт на ревью/проверке/финале — вердикт о
    // шаге, вердикт на самой задаче-шаге — тоже вердикт. Своего прохода по цепочкам нет,
    // хранить ничего не нужно. Шаг с несколькими принятыми витками даёт несколько вердиктов:
    // порог считается по вердиктам (правило задачи FS-O2c), не по шагам.
    private static int AcceptedVerdictsAfter(FeatureRun run, DateTime after)
    {
        var count = 0;
        // B1: этап поиска суждения о коде не выносит — его вердикт (даже исторический accepted
        // без перезаписи данных) в порог принятых голосов не входит: признак структурный
        // (маршрут эпика), имя и модель не читаются.
        foreach (var t in AllTasksOf(run))
            if (!SearchReviewPair.IsSearchStage(t, run.Epic.Workflow)
                && t.Verification is { } v && FeatureProjector.IsAcceptance(v.Verdict) && v.VerifiedAt > after)
                count++;
        return count;
    }

    // Категория, записанная в голос: новое значение — сама категория (brief.kind); старое (до B15) —
    // состояние проекции, достраивается таблицей KindByState. Пересечений нет: имя состояния,
    // совпадающее с именем категории, отображается в ту же категорию (running → running,
    // paused → paused, draft → draft, idle → idle, closed → closed); «stopped» → error,
    // «waiting» → waiting_you. «merged» — то же отображение (merged → merged), но с коллизией
    // имён: теперь это и имя состояния (FeatureStates.Merged), и категория (Kinds.Merged,
    // «Фильтр фич по состоянию»); старые голоса со штампом «merged» читаются как категория
    // «merged», а закрывшейся фиче дают ложную метку «устарел» (R-Б1/1, безопасное направление
    // ошибки: голос только помечается, не прячется). Ничего не известно — null: голос устарел
    // (fail-closed).
    private static string? KindFromStamp(string stamp) =>
        KindByState.TryGetValue(stamp, out var kind) ? kind
            : Kinds.All.Contains(stamp) ? stamp
            : null;

    // B6 (дефект f2da9354): updatedAt — время последнего записанного события состояния: максимум событий
    // состояния её задач — моментов, которыми такие события записаны: CreatedAt (задача появилась —
    // состав задач и знаменатель плана), ClaudeStartedAt (running/merging), ExecutorStoppedAt (stopped),
    // CompletedAt (прогресс, merge_pending, merged/closed), AwaitingHumanSince (waiting),
    // Hold.Since эпика (paused/draft). Иных событий состояния у трекера нет. Снятие паузы (ClearHold,
    // TaskManager.cs:1421) и снятие ожидания (ClearAwaitingHuman, :1357) состояние меняют, но события
    // не записывают: вклад отметки исчезает из максимума, значение откатывается к предыдущему событию
    // и может уменьшиться (финал принят 10:00, пауза 12:00, снята 12:05 → updatedAt снова 10:00).
    // Характеризующий тест — FeatureBriefTests.UpdatedAt_СнятиеПаузыИОжиданияНеСоздаётСобытияЗначениеОткатывается.
    // НЕ TaskItem.UpdatedAt: это время касания записи, оно двигается настройками (метки, приоритет) —
    // состояние от них не меняется. НЕ LastActivityAt: в нём только CompletedAt/ClaudeStartedAt,
    // а случай дефекта («исполнитель встал N часов назад» / «ждёт вас») в нём не виден.
    // null — событий нет вовсе (run без эпика и без задач — тестовая фикстура): подставлять «сейчас»
    // значит врать; в реальных данных эпик есть всегда, и его CreatedAt — якорь (тот же, что
    // quietAnchor в FeatureProjector.cs:507 для Quiet).
    private static DateTime? UpdatedAtOf(FeatureRun run)
    {
        DateTime? updatedAt = null;
        foreach (var t in AllTasksOf(run))
        {
            if (updatedAt is null || t.CreatedAt > updatedAt) updatedAt = t.CreatedAt;
            if (t.ClaudeStartedAt is not null && (updatedAt is null || t.ClaudeStartedAt > updatedAt))
                updatedAt = t.ClaudeStartedAt;
            if (t.ExecutorStoppedAt is not null && (updatedAt is null || t.ExecutorStoppedAt > updatedAt))
                updatedAt = t.ExecutorStoppedAt;
            if (t.CompletedAt is not null && (updatedAt is null || t.CompletedAt > updatedAt))
                updatedAt = t.CompletedAt;
            if (t.AwaitingHumanSince is not null && (updatedAt is null || t.AwaitingHumanSince > updatedAt))
                updatedAt = t.AwaitingHumanSince;
        }
        // Пауза — событие состояния фичи (paused/draft), её момент лежит на эпике (run.Hold — его копия).
        if (run.Hold is not null && (updatedAt is null || run.Hold.Since > updatedAt))
            updatedAt = run.Hold.Since;
        return updatedAt;
    }

    // Все задачи рана: эпик + всё, что BuildCore разложил по ролям (Fields непересекающиеся,
    // FeatureProjector.cs:547-581) — двойного счёта нет; отсутствующий эпик (тестовая фикстура) пропускается.
    private static IEnumerable<TaskItem> AllTasksOf(FeatureRun run) =>
        (run.Epic is not null ? new[] { run.Epic } : Array.Empty<TaskItem>())
            .Concat(run.Steps).Concat(run.Reviews).Concat(run.Qa)
            .Concat(run.Final is not null ? [run.Final] : Array.Empty<TaskItem>())
            .Concat(run.Merge is not null ? [run.Merge] : Array.Empty<TaskItem>())
            .Concat(run.Cut).Concat(run.Design).Concat(run.Plan).Concat(run.Unroled);
}
