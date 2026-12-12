using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;

namespace ClaudeHomeServer.Services.Team;

// === Четыре шва данных «штаб → ядро сессии» ===
// Этап 4, шаг 2г-3б плана выноса штаба (docs/research/session-core-split-2026-09.md, §5(4)).
// Заводятся ОТДЕЛЬНЫМ шагом, без переноса блоков тела: спор о форме шва отделён от риска
// переезда — тот же приём, что в шаге 2б с ITeamNotifier.
//
// Направление здесь обратное ITeamNotifier: там ядро уведомляет вертикаль, здесь вертикаль
// спрашивает ядро. Общее у них одно — контракт объявлен в вертикали, реализация в ядре, и это
// не одиннадцатый делегат: реализация интерфейса видна сторожу границ Implements-ребром, а
// метод в поименованном контракте — review-абельная единица (присвоение Func-поля не видно ни
// рефлексии, ни IL-скану — так их и стало десять в LlmSessionContext).
//
// Реализация ПОКА внутри SessionManager обёрткой над прежними приватными методами (явные
// реализации в конце штабного блока, поведение один в один). В шаге 2г тело штаба переедет в
// вертикаль, и штаб будет получать эти четыре интерфейса через DI, а не upcast'ом.
//
// Почему ровно четыре и почему пятого нет: каталог персон швом не оформляется — вертикаль
// берёт PersonaManager напрямую через DI, а он уже отдаёт объект Persona (Get(id, userId)) и
// умеет перечислять по проекту (GetForContext(userId, projectId)). Требование ревью швов
// («каталог персон обязан отдавать Persona и перечислять по проекту, а не string GetName(id)»)
// выполнено без нового интерфейса.

/// <summary>
/// Что штабу нужно знать о чате. Отдельный снимок, а не сама <see cref="Session"/>: 128
/// обращений вертикали через <c>entry.Info</c> — не повод протаскивать наружу 40-польную
/// персистентную модель. Состав — строго по
/// фактической потребности переведённых точек: тишина задачи по чату-исполнителю, признак
/// занятости исполнителя, якоря активности дочерних чатов волны.
/// </summary>
internal sealed record TeamSessionInfo(
    string Id,
    string? ParentSessionId,
    string? ProjectId,
    string? OwnerId,
    SessionStatus Status,
    DateTime UpdatedAt);

/// <summary>
/// Шов 1 — каталог сессий снимком. Реализация ядра остаётся единственным местом, которое
/// знает <c>SessionEntry</c>: вертикаль не получает ни его, ни сам словарь сессий (это была бы
/// общая память двух подсистем — доступ к 40 полям, включая пять примитивов синхронизации).
/// </summary>
internal interface ITeamSessionDirectory
{
    /// <summary>Снимок чата, либо null — чата больше нет.</summary>
    TeamSessionInfo? Get(string sessionId);

    /// <summary>
    /// Дочерние чаты-исполнители одного штаба. <c>ParentSessionId</c> вычисляемый (из
    /// <c>Task.SourceSessionId</c>), поэтому фильтр живёт на стороне ядра.
    /// </summary>
    IReadOnlyList<TeamSessionInfo> ListChildren(string parentSessionId);

    /// <summary>
    /// Дети ВСЕХ штабов одним проходом — для тика пульса волн: собирать их внутри каждого
    /// снапшота значило бы полный перебор чатов на каждый штаб (O(N×M)).
    /// </summary>
    ILookup<string, TeamSessionInfo> ChildrenByParent();

    /// <summary>
    /// Сбросить каталог сессий на диск. Вызывающий код уже обновил нужные поля на
    /// снимке/через публичный API; метод только персистит (SaveSessions). Идемпотентен
    /// и безопасен под concurrent: реализация сама держит свой лок. Заведён достройкой
    /// шага 2г-3в (волна А) под точки штаба, которые правят каталог и НЕ шлют состояние;
    /// связки «правка + бродкаст» идут в PersistAndBroadcastAsync ниже. Шов не пятый —
    /// это метод в уже заведённый контракт.
    /// </summary>
    void Persist();

    /// <summary>
    /// Выполнить запись режима штаба под замком видимости чата, предварительно проверив, что чат
    /// не приватный (иначе <c>PrivateChatModeException</c>, запись не выполняется). Достройка
    /// S2d-7b-3: проверка приватности и запись <c>TeamImplement</c> не должны разделяться окном
    /// гонки с тумблером видимости. Шов не пятый — метод в существующем контракте.
    /// </summary>
    void WriteUnlessPrivate(string sessionId, Action write);

    /// <summary>
    /// Обновить <c>UpdatedAt</c> чата, сбросить каталог на диск и разослать состояние
    /// режима. Достройка шага 2г-4 (волна 3): единый путь для шести точек «правка +
    /// бродкаст» (TeamWaveService — пять вызовов, TeamTurnCompletionService — один).
    /// Тело прежнего
    /// <c>TeamStateService.SaveTeamImplementStateAsync</c> перенесено сюда, и обёртка
    /// <c>SessionManager.SaveTeamImplementStateAsync</c> снята — она держалась
    /// единственным способом дать публичному <c>TeamWaveService</c> доступ к
    /// внутреннему телу (CS0051), а с методом шва нужен только upcast.
    /// </summary>
    Task PersistAndBroadcastAsync(string sessionId);
}

/// <summary>
/// Шов 2 — история чата. Транзакционный, а НЕ набор геттеров, и причина механическая: правка
/// карточки у неактивного чата (аккумулятора ещё нет — обычное дело сразу после рестарта) есть
/// read-modify-write файла истории, и идёт она под общим <c>_falPersistLock</c> вместе со всеми
/// внеходовыми записями. Без общего лока двойной клик по карточке применился бы дважды:
/// удвоенная прибавка бюджета и двойная раздача волны. Отдать вертикали сам <c>SemaphoreSlim</c>
/// нельзя — это утечка примитива синхронизации через границу, худший вид шва; значит лок
/// остаётся внутри реализации, а наружу выходит операция целиком.
/// </summary>
internal interface ITeamHistoryStore
{
    /// <summary>
    /// Найти последнюю карточку типа <typeparamref name="T"/>, удовлетворяющую
    /// <paramref name="match"/>, и изменить её ПОД ЛОКОМ внеходовых записей. false — карточки
    /// нет, чат без транскрипта либо запись не удалась (причина уходит в лог реализации).
    /// Мутатор обязан быть синхронным и коротким: он выполняется под локом.
    /// </summary>
    Task<bool> MutateCardAsync<T>(string sessionId, Func<T, bool> match, Action<T> mutate)
        where T : StoredMessage;

    /// <summary>
    /// Дописать сообщение в историю и разослать его в ленту. Вторая половина того же лока:
    /// внеходовая запись сериализуется с правкой карточек, иначе снимок хода и файл истории
    /// разъезжаются.
    /// </summary>
    Task AppendAsync(string sessionId, StoredMessage stored, ServerMessage broadcast);

    /// <summary>
    /// Сохранить или обновить карточку плана с правильным персистом в обеих ветках
    /// «активный аккумулятор» против «диск». Это второй метод шва (волна В плана выноса
    /// штаба): размазанная развилка из шести точек ушла внутрь реализации.
    ///
    /// Семантика <paramref name="request"/>:
    /// <list type="bullet">
    ///   <item><c>Resolved=false, SupersededBy=null</c> — append (публикация новой карточки).</item>
    ///   <item><c>SupersededBy=X</c> — правка с <c>Resolved=true, Approved=false, SupersededBy=X</c>.</item>
    ///   <item><c>Resolved=true, Approved=…</c> — правка с <c>Resolved=true, Approved=…</c>.</item>
    ///   <item><c>Resolved=false</c> — простая правка <c>Plan</c>, флаг <c>Resolved</c> остаётся прежним.</item>
    /// </list>
    /// Активный чат → <c>Accumulator.OnTeamPlan/OnTeamPlanUpdated/OnTeamPlanSuperseded</c> +
    /// FireAndForget <c>SaveSnapshotAsync</c>; неактивный → <c>LoadAsync</c> + append/mutate +
    /// <c>SaveAsync</c> под <c>_falPersistLock</c>. true — карточка добавлена/найдена и обновлена,
    /// false — чата нет, нет транскрипта или карточка не найдена (причина уходит в лог реализации).
    /// </summary>
    Task<bool> SavePlanCardAsync(string sessionId, PlanCardWriteRequest request);

    /// <summary>
    /// Публикация карточки остановки в ленту + история + WS + стадия «ждёт решения».
    /// Переживает рестарт сервера. Единая точка публикации для штабных триггеров (блокер,
    /// таймаут, отклонение плана) и кнопки «Остановить». Развилка «активный аккумулятор
    /// против диска» спрятана внутри реализации — вертикаль не видит ни <c>SessionEntry</c>,
    /// ни <c>Accumulator</c>, ни <c>_falPersistLock</c>.
    /// </summary>
    Task PublishTeamEscalationAsync(string sessionId, TeamEscalation escalation);

    /// <summary>
    /// Открытые (не resolved) карточки остановки чата — для сторожа напоминаний
    /// (TeamWaveService.CheckAwaitingEscalationsAsync). Та же скрытая развилка
    /// Accumulator/диск, что у <see cref="PublishTeamEscalationAsync"/>.
    /// </summary>
    Task<IReadOnlyList<TeamEscalation>> GetOpenTeamEscalationsAsync(string sessionId);

    /// <summary>
    /// То же, что <see cref="GetOpenTeamEscalationsAsync"/>, но СИНХРОННЫЙ. Достройка
    /// шва (фикс-волна): нужен TeamBudgetService.TryConsumeTeamImplementRun из
    /// MVC-фильтра (S6 — никакого async на запросном потоке) и TeamDecisionService
    /// для объединения чтения с мутацией в одной WithTeamState-транзакции (S4 —
    /// иначе гонка с параллельным сигналом успевает поднять новую карточку и поставить
    /// AwaitingDecision, которую мы затираем на Wave). Реализация обязана быть
    /// безопасной для синхронного вызова: у активного чата читает Accumulator (исторически
    /// без явного lock), у неактивного — LoadSync: прямой синхронный читатель (с H3
    /// LoadAsync настоящий async, sync-обёртка над ним была бы блокировкой потока).
    /// </summary>
    IReadOnlyList<TeamEscalation> GetOpenTeamEscalationsSync(string sessionId);

    /// <summary>
    /// Пометка отправленного напоминания по карточке остановки: счётчик и момент
    /// последнего оклика пишутся на карточку в истории — переживают рестарт сервера,
    /// чтобы после перезапуска не начать оклик заново. false — карточка уже закрыта
    /// либо её нет.
    /// </summary>
    Task<bool> MarkTeamEscalationRemindedAsync(string sessionId, string escalationId);

    /// <summary>
    /// План итерации по id карточки. Accumulator.FindTeamPlanAny для активного чата,
    /// TeamStateService.GetTeamPlanFromHistoryAsync для неактивного.
    /// </summary>
    Task<TeamImplementPlan?> GetTeamPlanAsync(string sessionId, string planId);
}

/// <summary>
/// Параметры правки карточки плана для <see cref="ITeamHistoryStore.SavePlanCardAsync"/>.
/// Подробнее о комбинациях — в xml-комментарии к методу.
/// </summary>
internal sealed record PlanCardWriteRequest(
    TeamImplementPlan Plan,
    bool Resolved,
    bool? Approved,
    int? SupersededBy);

/// <summary>
/// Шов 3 — рантайм-состояние прогона и собственные рантайм-поля штаба. Живут они в приватном
/// <c>SessionEntry</c> (в памяти, не в файле): <c>TeamPlanningInFlight</c>,
/// <c>TeamTurnFromHuman</c> и признаки живости прогона. Часть из них штабу нужна на запись —
/// поэтому шов не read-only. Обратное направление (ядро спрашивает штаб «занят ли он»)
/// закрыто отдельно: <see cref="ITeamNotifier.IsSessionBusy"/>.
/// </summary>
internal interface ITeamRunState
{
    /// <summary>
    /// Живой прогон CLI: ход идёт либо принят адаптером и вот-вот начнётся. Для пульса волны
    /// это «активность сейчас» — UpdatedAt-якоря на длинном ходу статичны, и честная
    /// 35-минутная сборка исполнителя без этого признака читалась бы как зависание.
    /// </summary>
    bool HasLiveTurn(string sessionId);

    /// <summary>
    /// У прогона остались фоновые агенты (ход отдал текст, но Tool-вызов ещё жив). Гард
    /// молчаливого тупика такой ход тупиком не считает: координатор ждёт своего результата.
    /// </summary>
    bool HasAsyncAgent(string sessionId);

    /// <summary>
    /// Есть ли зритель у чата. Человек, который прямо сейчас в чате, и так видит карточку —
    /// повторные напоминания и push ему не нужны.
    /// </summary>
    bool HasViewers(string sessionId);

    /// <summary>
    /// Текущий ход поднял человек, а не агент. Признак однонаправленный («на будущее внутри
    /// того же хода»): пишет его ядро на приёме хода, читает штаб при планировании.
    /// </summary>
    bool TurnStartedByHuman(string sessionId);

    /// <summary>Идёт ли планирование штаба прямо сейчас (потолок 300 с без прогона CLI).</summary>
    bool IsPlanningInFlight(string sessionId);

    /// <summary>
    /// Отметить начало и конец планирования. По этому признаку молчат сразу двое: гард
    /// молчаливого тупика по концу хода и sweep зависших сессий — второй через
    /// <see cref="ITeamNotifier.IsSessionBusy"/>.
    /// </summary>
    void SetPlanningInFlight(string sessionId, bool inFlight);

    /// <summary>
    /// true, если гард молчаливого тупика по концу хода должен молчать из-за живого
    /// async-субагента координатора (entry.Process.HasPendingBg == true). Подавление
    /// ограничено собственным потолком длительности (см. <see cref="TeamAsyncAgentStallGuard"/>):
    /// async-агент, который молчит дольше порога, тупиком считается — иначе гард молчал бы
    /// бессрочно (баг b63fd8ea, фоновый агент с heartbeat'ами не доводил координатора до
    /// маркера часами). Метод сам ведёт метку начала подавления на SessionEntry и сбрасывает
    /// её, когда async-агент уходит — следующий всплеск считается с нуля, а не копит
    /// длительность от НЕсвязанного прошлого агента.
    /// </summary>
    bool ShouldSuppressAsyncAgentStallGuard(string sessionId);

    /// <summary>
    /// Сменить permission-mode живому CLI-прогону (control-протокол set_permission_mode).
    /// Зовётся из вертикали штаба при входе в план-фазу (Э5) и при возврате режима
    /// человека после согласования плана — без него режим применился бы только к
    /// следующему ходу, а идущий остался бы в прежнем. Реализация в ядре: оно знает про
    /// <c>entry.Process</c> (живой <c>ILlmSessionAdapter</c>).
    /// </summary>
    void TrySetPermissionModeLive(string sessionId, ClaudeMode mode);

    /// <summary>
    /// Установить <c>entry.Info.Mode = mode</c>, отправить <c>set_permission_mode</c>
    /// живому процессу и взвести <c>entry.AdapterStale</c> при его наличии — тройная
    /// синхронизация для включения режима штаба (волна Ж, достройка ITeamRunState).
    /// Гард «координатор не пишет код» (CoordinatorWriteGuard) пересекается с
    /// <c>--disallowedTools</c>: первый режет на приёме permission, второй — на
    /// создании адаптера. Без AdapterStale правка доехала бы только до следующего
    /// пересоздания процесса, а живой ход остался бы с прежним набором инструментов.
    /// Реализация — обёртка над entry, потому что три поля лежат в SessionEntry.
    /// </summary>
    void TrySetEntryModeLiveAndStaleAdapter(string sessionId, ClaudeMode mode);

    /// <summary>
    /// Транзакция над SessionTeamImplement (штабные рантайм-поля): единственный способ
    /// править счётчики бюджета и попытки под-задач. Точки записи разнесены по потокам
    /// (раздача волны из колбэка завершения задачи, перевыдача из колбэка провала хода,
    /// квота из HTTP-фильтра), а <c>int++</c> не атомарен — частичный лок означал бы
    /// потерянные инкременты и нечестный счёт ровно там, ради чего Э4 и делался.
    /// Реализация хранит собственный лок-словарь и доступ к SessionTeamImplement через
    /// снимок ядра — вертикаль не видит ни SessionEntry, ни ConcurrentDictionary, ни
    /// сам объект блокировки. Достройка шага 2г-3з (волна Е): квоты бюджета практики
    /// переехали в вертикаль, и шов нужен TeamBudgetService (TryConsume/Refund).
    /// </summary>
    T? WithTeamState<T>(string sessionId, Func<SessionTeamImplement, T> mutate);

    /// <summary>
    /// Положить план вызова штабного разбора по ключу turnSeq (text/failed/asked).
    /// Достройка шага 2г-3и (волна Ж): подписчик turn/completed переехал в вертикаль
    /// TeamTurnCompletionService, и ему нужен доступ к LastTeamTurnEnds без прямого
    /// входа в SessionEntry (это утечка 40-полейной персистентной модели). Ядро
    /// пишет план на терминале хода (ResultMessage/ErrorMessage), подписчик забирает
    /// — оба идут через этот шов, чтобы вертикаль не видела SessionEntry.
    /// Потолок 8 записей, ключ TurnSeq, симметричные LastTurnTexts правила (первая
    /// запись выигрывает, повторная не затирает непустую). turnSeq &lt;= 0 — невалидный
    /// ключ, метод no-op.
    /// </summary>
    void RecordTeamTurnEnd(string sessionId, int turnSeq, string? text, bool failed, bool asked);

    /// <summary>
    /// Изъять план вызова штабного разбора по ключу turnSeq. true и заполненные out'ы —
    /// ключ найден (запись при этом удаляется атомарно, под TeamTurnLock). false — записи
    /// нет (потолок вытеснил, либо OnMessageAsync ещё не положил). Достройка шага 2г-3и
    /// (волна Ж) — парный к RecordTeamTurnEnd.
    /// </summary>
    bool TryTakeTeamTurnEnd(string sessionId, int turnSeq,
        out string? text, out bool failed, out bool asked);

    /// <summary>
    /// Атомарный pre-claim публикации карточки молчаливого тупика (волна 3 задачи b63fd8ea,
    /// C1c: резерв — рантайм-метка SessionEntry.SilentStallClaimed, стадия с I5 вычисляется
    /// и резервироваться не может). Под локом <see cref="WithTeamState{T}"/> резервирует
    /// публикацию: true — резерв этот вызов (метка поставлена), false — параллельный путь
    /// уже зарезервировал.
    ///
    /// Назначение: оба пути публикации молчаливого тупика (хук <c>BgAgentDoneMessage</c> и
    /// обычный <c>HandleTeamTurnEndAsync</c>) могут прийти в почти одновременную попытку
    /// публикации; без pre-claim оба пройдут через собственные проверки гарда и опубликуют
    /// карточку дважды. Гард (stalledStage — вычисленная стадия и волна) проверяет вызывающий
    /// код ПЕРЕД claim'ом (он же строит заголовок карточки); claim — мьютекс между read
    /// гарда и публикацией.
    ///
    /// Окно устаревания: между проверкой гарда (вне лока) и claim'ом состояние может уйти
    /// вперёд (раздача волны) — карточка тогда ложная, но редкая и снимается решением
    /// человека; прежнее резервирование хранимой стадии закрывала это окно только для
    /// полей сессии, вычисленную стадию — не закрывает ни один вариант.
    ///
    /// Откат — <see cref="RollbackSilentStallClaim"/>: зовётся при ЛЮБОМ исходе публикации
    /// (упала — гард снова открыт, следующий конец хода поднимет карточку; опубликовалась —
    /// гард закрыт фактом открытой карточки, метка не нужна).
    ///
    /// Достройка шва <see cref="ITeamRunState"/> (методы существующего контракта, не новый
    /// интерфейс) — общее число швов Team остаётся прежним.
    /// </summary>
    bool TryClaimSilentStall(string sessionId);

    /// <summary>
    /// Снять резерв публикации карточки молчаливого тупика, поставленный
    /// <see cref="TryClaimSilentStall"/>. Под локом <see cref="WithTeamState{T}"/>:
    /// true — резерв был и снят; false — резерва нет (параллельный путь уже снял —
    /// откат пропущен).
    ///
    /// С C1c откат не восстанавливает состояние: резерв — рантайм-метка, а не поле сессии,
    /// и «откатывать» ему нечего. CAS-гейт прежнего отката (стадия ровно та, что поставил
    /// клейм) больше не нужен: вычисленная стадия от метки не зависит, а после успешной
    /// публикации гард закрыт открытой карточкой (правило 1 проекции) — вторая карточка
    /// поверх видимой пользователю не поднимется ни при каком снятии метки.
    /// Сторона вызова зовёт метод после публикации карточки в обоих исходах (finally).
    /// </summary>
    bool RollbackSilentStallClaim(string sessionId);

    /// <summary>
    /// Атомарный захват ВХОДА в планирование штаба (P1-1, дефект 5b72a084 — дубль
    /// планирования). Под локом <see cref="WithTeamState{T}"/> резервирует вход: true —
    /// вход этот вызов (метка поставлена), false — параллельный вход уже зарезервировал.
    ///
    /// Назначение: оба входа в планирование (маркер работы <c>StartTeamWorkAsync</c> и
    /// правка плана кнопкой <c>RespondTeamPlanAsync</c>, ветка Edit) могут прийти в
    /// почти одновременную попытку; окно между чтением стадии (вычисленная стадия ещё не
    /// Planning — <c>SetPlanningInFlight</c> ставится только внутри
    /// <c>RunTeamPlanningAsync</c>) и этим флагом без захвата пропускает второй вход через
    /// гард стадии, и планировщик бежит дважды (вторая карточка той же версии — репро
    /// 5b72a084). Захват берут ОБА входа: <c>StartTeamWorkAsync</c> — в начале, до чтения
    /// стадии; ветка Edit — до первой записи (AppendAsync). Ключ — чат (sessionId), не
    /// экземпляр вызова и не team: два входа одного чата сериализуются, разные чаты — нет.
    ///
    /// Отклонённый вход ничего не пишет (версия плана, Replanning) — лог и выход, без
    /// исключения и карточки. Метка — рантайм (SessionEntry.TeamPlanningClaimed), не
    /// персистентное поле: рестарт её не воскрешает.
    ///
    /// Откат — <see cref="RollbackTeamPlanningClaim"/>: зовётся в finally при ЛЮБОМ
    /// исходе входа (упал — вход снова открыт, retryPlan планирует снова; прошёл — вход
    /// закрыт фактом планирования/публикации, метка не нужна).
    ///
    /// Достройка шва <see cref="ITeamRunState"/> (методы существующего контракта, не новый
    /// интерфейс) — общее число швов Team остаётся прежним. Образец —
    /// <see cref="TryClaimSilentStall"/>.
    /// </summary>
    bool TryClaimTeamPlanning(string sessionId);

    /// <summary>
    /// Снять резерв входа в планирование, поставленный <see cref="TryClaimTeamPlanning"/>.
    /// Под локом <see cref="WithTeamState{T}"/>: true — резерв был и снят; false — резерва
    /// нет (параллельный путь уже снял — откат пропущен). Сторона вызова зовёт метод в
    /// finally при любом исходе входа — иначе метка залипнет и все последующие входы в
    /// планирование чата будут отклонены.
    /// </summary>
    bool RollbackTeamPlanningClaim(string sessionId);

    /// <summary>
    /// Атомарный захват «раздача волны версии N плана начата» (SA1, инвариант I1 — волна
    /// версии N раздаётся не больше одного раза). Под локом <see cref="WithTeamState{T}"/>
    /// резервирует раздача: true — раздача этой версии этот вызов (метка поставлена),
    /// false — параллельная дверь уже зарезервировала.
    ///
    /// Назначение: продолжение после согласования плана имеют ДВЕ двери с одной семантикой
    /// — хаб «Запустить» (TeamDecisionService.RespondTeamPlanAsync, Run) и REST-дверь
    /// «Согласовать» (TasksController.DecideStage → ContinueAfterPlanApprovedAsync). Два
    /// одновременно пришедших вызова (хаб+REST, REST+REST) на один чат и одну версию:
    /// проигравший получает «already» и WaveStarter не зовёт. Ключ — чат+версия
    /// (рантайм-метка HashSet версий на записи чата), не экземпляр сервиса и не экземпляр
    /// вызова: гонка мерится парой «чат+версия».
    ///
    /// Откат — <see cref="RollbackTeamWaveClaim"/>: зовётся при ЛЮБОМ исходе продолжения
    /// КРОМЕ успешной раздачи (сбой WaveStarter, пауза, бюджет, отсутствие карточки) —
    /// решение человека при этом сохранено, и следующий клик раздачу дожимает. Успешная
    /// раздача метку ДЕРЖИТ: повтор того же версия-решения (Unchanged, повторный хаб)
    /// вторую волну не поднимет.
    ///
    /// Достройка шва <see cref="ITeamRunState"/> (методы существующего контракта, не новый
    /// интерфейс) — общее число швов Team остаётся прежним. Образец —
    /// <see cref="TryClaimTeamPlanning"/>.
    /// </summary>
    bool TryClaimTeamWave(string sessionId, int version);

    /// <summary>
    /// Снять резерв раздачи волны версии N, поставленный <see cref="TryClaimTeamWave"/>.
    /// Под локом <see cref="WithTeamState{T}"/>: true — резерв был и снят; false — резерва
    /// нет (параллельный путь уже снял — откат пропущен). Сторона вызова зовёт метод при
    /// любом исходе КРОМЕ успешной раздачи — иначе метка залипнет и повторный клик после
    /// сбоя раздачи молча ничего не раздаст.
    /// </summary>
    bool RollbackTeamWaveClaim(string sessionId, int version);
}

/// <summary>
/// Шов 4 — приём хода. Штаб не поднимает процесс сам: он отдаёт текст ядру, а тот либо
/// стартует ход, либо ставит его в очередь идущего. Прерывание здесь же — это та же ось
/// управления ходом, только с другого конца.
/// </summary>
internal interface ITeamTurnIntake
{
    /// <summary>
    /// Отправить ход в чат либо поставить в очередь, если чат занят. true — ход поднят,
    /// false — встал в очередь. Штабные ходы всегда silent + suppressTasksExecute: в ленте
    /// человек видит плашку механики, а не пузырь с сырой директивой.
    /// </summary>
    Task<bool> SendOrEnqueueAsync(string sessionId, string text,
        string? senderPersonaId = null, bool silent = false,
        bool suppressTasksExecute = false, string? staffNote = null, string? senderUserId = null,
        // D1 (FINAL-3, дефект fc57b013): ход-решение «Завести фичу» в чате без штаба —
        // пометить доставленный ход обсуждающим. Метка ставится точкой доставки (номер
        // хода известен только там) и едет с сообщением через очередь: на своём конце
        // ход пройдёт разбор исхода обсуждения (фича не запущена — карточка поднимется).
        bool discussionTurn = false);

    /// <summary>
    /// Прервать ход чата: зависший статус реанимируется, живой зависший прогон убивается.
    /// Нужно перед перевыдачей под-задачи — иначе она упрётся в гейт «по задаче уже работает
    /// сессия».
    /// </summary>
    void InterruptTurn(string sessionId);
}
