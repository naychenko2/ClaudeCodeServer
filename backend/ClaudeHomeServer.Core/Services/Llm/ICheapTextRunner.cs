namespace ClaudeHomeServer.Services.Llm;

// Расход одного вызова: токены по видам, стоимость и модель, которой он реально
// посчитан. Вход разбит на виды — они тарифицируются по-разному (cache read дешевле).
public sealed record OneShotUsage(
    long InputTokens, long CacheCreationTokens, long CacheReadTokens, long OutputTokens,
    double? CostUsd, string? Model)
{
    public long TotalInputTokens => InputTokens + CacheCreationTokens + CacheReadTokens;
}

// Ответ вызова вместе с расходом. Usage = null, если CLI метрик не дал
// (нераспознанный формат ответа) — потребитель должен это пережить.
public sealed record OneShotResult(string Text, OneShotUsage? Usage, long DurationMs);

// Отказ one-shot вызова по таймауту. Наследник InvalidOperationException — потребители,
// ловящие её, ведут себя как раньше; отдельный тип нужен, чтобы CheapTextRunner мог
// сделать ОДИН повтор (обрыв по таймауту — не приговор), а человек увидел честную
// причину отказа вместо «уточните задачу». Базовое сообщение обязано сохранять подстроку
// «не ответил за отведённое время»: по ней ChangelogService.DescribeFailure различает
// таймаут и сбой CLI. Вариант с деталями (TimeoutMessage) называет применённый лимит
// и фактическую длительность — без них лог места («модель не ответила») не разбирается.
public sealed class LlmTimeoutException(string? message = null)
    : InvalidOperationException(message ?? "AI не ответил за отведённое время");

// Отказ места вики по переполнению входа (Q1-S10, LocalAction.FailOnInputOverflow): для этих
// мест обрезка хвоста промпта — не работа, а потеря смысла (ночь не увидела бы половины
// дельты, судья судил бы по неполным цитатам), поэтому переполнение отказывает ДО вызова
// движка: модель не звалась ни разу, слот не занят. Типизирован, чтобы вызывающий различал
// его от сбоя движка и отказа по слоту (тот же приём, что у LocalEngineSlotRefusalException).
// Сообщение с нижнего регистра и с цифрами: им вызывающий составляет причину отказа окна, а
// лог места по ним разбирает, чьё окно и в какой бюджет не влезло.
public sealed class LocalInputOverflowException(int promptChars, int budgetChars, int numCtx, int numPredict)
    : InvalidOperationException(
        $"вход окна не влезает в контекст движка: {promptChars} симв. при бюджете {budgetChars} "
        + $"(NumCtx {numCtx} − NumPredict {numPredict})");

// Исполнитель-движок места: какая локальная модель способна принять его работу и как она
// подписана для владельца. Engine — «local» (основная локальная модель, значение
// LocalActionOverridesStore.LocalRoute) или имя движка LocalEngines:<имя>; третьего вида
// исполнителя шов не знает. Title — подпись движка для UI владельца (Title/ModelLabel его
// спецификации) — владельцу нужно видеть, КУДА он отправляет ночь, а не технический ключ.
// Parallel — СКОЛЬКО работ места этот исполнитель ведёт одновременно: сколько слотов ему дал
// админ (1..потолка его движка), уже урезанное до потолка maxTotal места — сумма Parallel по
// списку не больше него (координатор ночи заводит ровно столько окон, сколько здесь слотов;
// см. LocalAction.ParallelExecutors).
public sealed record LocalEngineExecutor(string Engine, string Title, int Parallel);

// Единая точка «дешёвого» текстового one-shot вызова для фоновых действий. Скрывает от
// потребителя выбор исполнителя: если действие сконфигурировано на локаль (LocalActionRouter)
// и Ollama доступна — идёт бесплатный локальный вызов; при недоступности/ошибке/пустом ответе
// откатывается на существующий путь claude (OneShotClaudeRunner). Действие не на локали —
// сразу claude. Контракт RunAsync намеренно совпадает с прежним прямым вызовом раннера
// (единый prompt → строка ответа), чтобы потребители разбирали ответ теми же парсерами.
//
// Контракт и связанные DTO (OneShotResult/OneShotUsage/LlmTimeoutException) живут в Core,
// чтобы вертикали (Skills, Git, Notes, Tasks, …) могли зависеть от шва без ProjectReference
// на Main: следующие волны модульности выносят их в отдельные .csproj, и без общего
// интерфейса в спинке каждый вынос дублировал бы ICheapTextRunner у себя.
public interface ICheapTextRunner
{
    bool UsesLocal(string actionKey);

    // Есть ли у места ХОТЬ КАКОЙ-ТО бесплатный маршрут (прямой адаптер агрегатора →
    // локальная модель). Без вызова: нужно только знать «пройдёт ли», а не вызывать.
    // Используется потребителями, которые включают/выключают себя по наличию бесплатного
    // пути.
    bool HasFreeRoute(string actionKey);

    // Есть ли у места исполнимый маршрут по фактическому выбору (LocalActionRouter.Resolve):
    // локаль — только когда движок настроен, слот/модель/claude — всегда (исполнитель есть).
    // Для мест, которые показывают «не настроено»/включают себя по готовности маршрута,
    // а не по наличию бесплатного шага (темы чатов, ранжир действий).
    bool HasRoute(string actionKey);

    // Краткое описание маршрута действия для лога и события: «kind=model/tier/local/claude»,
    // конкретная модель или слот если применимо. Нужно диагностике в местах, где чейн
    // разводится (планировщик «Командной реализации», сводка «Что нового»): без этого в
    // логе «не ответил» без версий и провайдера, и разбор каждого сбоя — раскопки.
    string DescribeRoute(string actionKey, string? fallbackModel);

    // actionKey — ключ из LocalActionCatalog (определяет маршрут и профиль вызова).
    // fallbackModel — модель claude для существующего пути (как раньше читалась из конфига).
    // ownerId — владелец для среды исполнения claude-пути (Ollama ходит по HTTP независимо).
    // jsonFormat — формат ответа для действий со СТРОГИМ JSON-контрактом: строка "json"
    // (просто «отвечай валидным JSON») либо полноценная JSON-схема. Локальный путь тогда идёт
    // в ChatJsonAsync (structured output Ollama) вместо свободной генерации: без этого мелкая
    // модель регулярно оборачивает JSON в прозу, парсер падает и действие всё равно уходит в
    // фолбэк на claude — экономии не возникает. Обычно достаточно "json": форму ответа задаёт
    // текст промпта, а схему пришлось бы держать в синхроне с моделями руками. На claude-путь
    // не влияет (там контракт задаётся промптом, как и раньше).
    Task<string> RunAsync(string actionKey, string prompt, string? fallbackModel = null,
        string? ownerId = null, object? jsonFormat = null, CancellationToken ct = default);

    // То же с признаком ЛОКАЛЬНОГО проекта (фича «Запрещённые провайдеры в локальных
    // проектах», шаг B5): при признаке шаг цепочки, чья модель резолвится в провайдера
    // с флагом LlmProviderConfig.HiddenInLocalProjects, пропускается так же, как
    // недоступный — цепочка идёт дальше (локаль → claude). Признак — НА ВЫЗОВ: маршрут
    // места не мутируется, глобального состояния нет. Тело по умолчанию делегирует методу
    // без признака: заглушки, которые про локальность не знают, не меняются (образец —
    // LocalExecutorsFor). Вызывающие проставляют его через ProjectCapabilities.IsDeviceBound.
    Task<string> RunAsync(string actionKey, string prompt, string? fallbackModel, string? ownerId,
        object? jsonFormat, bool localProject, CancellationToken ct)
        => RunAsync(actionKey, prompt, fallbackModel, ownerId, jsonFormat, ct);

    // Та же цепочка, что RunAsync (выбранное → локаль → claude), но БЕЗ финального claude-шага,
    // когда маршрут места — локальная модель (дефолт или явный выбор админа): сбой/пустой ответ
    // локали не уводит содержимое в облако молча. Для мест, чьи данные (реплики чатов, память)
    // не должны уходить наружу без явного выбора облака. Явный выбор облака/слота/модели —
    // цепочка полная, как в RunAsync. null — ни выбранное, ни локаль не дали ответа (и облака
    // по маршруту нет).
    Task<string?> RunLocalOrChosenAsync(string actionKey, string prompt, string? ownerId = null,
        object? jsonFormat = null, CancellationToken ct = default);

    // То же с признаком локального проекта — семантика localProject см. у RunAsync выше.
    Task<string?> RunLocalOrChosenAsync(string actionKey, string prompt, string? ownerId,
        object? jsonFormat, bool localProject, CancellationToken ct)
        => RunLocalOrChosenAsync(actionKey, prompt, ownerId, jsonFormat, ct);

    // Та же цепочка, что RunLocalOrChosenAsync (тот же путь без финального claude-шага на
    // локальном маршруте), но с расходом вызова: для шага локали — токены, которые отдал
    // движок (CostUsd 0: локаль бесплатна, кеша у неё нет), для выбранной модели и облачного
    // шага — usage провайдера. Нужен местам, которым важна фактическая нагрузка локали
    // (ночной разбор вики и ступень 2 отбора чатов), а не деньги. null — ни выбранное, ни
    // локаль не дали ответа. Usage = null при метриках, которых движок не дал, — вызов при
    // этом успешен, потребитель прибавляет 0.
    // Реализация по умолчанию обёртывает строковый метод без usage: подменённые швы и
    // потребители, которым метрик не нужен, не меняются.
    public async Task<OneShotResult?> RunLocalOrChosenDetailedAsync(string actionKey, string prompt,
        string? ownerId = null, object? jsonFormat = null, CancellationToken ct = default)
    {
        var text = await RunLocalOrChosenAsync(actionKey, prompt, ownerId, jsonFormat, ct);
        return text is null ? null : new OneShotResult(text, null, 0);
    }

    // То же с признаком локального проекта — семантика localProject см. у RunAsync выше.
    // Дефолт делегирует СТАРОМУ detailed-члену (не строковому): заглушки, переопределившие
    // detailed (ночная ступень 2 несёт там usage), не должны обходить свою реализацию.
    public Task<OneShotResult?> RunLocalOrChosenDetailedAsync(string actionKey, string prompt,
        string? ownerId, object? jsonFormat, bool localProject, CancellationToken ct)
        => RunLocalOrChosenDetailedAsync(actionKey, prompt, ownerId, jsonFormat, ct);

    // То же, что RunAsync, но с расходом вызова (OneShotResult.Usage) — для действий, которым
    // важна стоимость (сводка «Что нового»). На claude-пути usage приходит как раньше; на
    // локали и прямом адаптере usage=null (бесплатно — стоимости нет, что для них корректно).
    // timeout/maxTokens перекрывают профиль действия — для тяжёлых задач с собственными лимитами
    // (changelog: свой большой таймаут, длинный JSON-ответ). null → значения из профиля.
    // jsonFormat — как в RunAsync: structured output локального шага (LLM-канал модулей
    // передаёт сюда responseFormat из §10.3 — просьбу, а не гарантию).
    Task<OneShotResult> RunDetailedAsync(string actionKey, string prompt, string? fallbackModel = null,
        string? ownerId = null, TimeSpan? timeout = null, int? maxTokens = null,
        object? jsonFormat = null, CancellationToken ct = default);

    // То же с признаком локального проекта — семантика localProject см. у RunAsync выше.
    Task<OneShotResult> RunDetailedAsync(string actionKey, string prompt, string? fallbackModel,
        string? ownerId, TimeSpan? timeout, int? maxTokens, object? jsonFormat, bool localProject,
        CancellationToken ct)
        => RunDetailedAsync(actionKey, prompt, fallbackModel, ownerId, timeout, maxTokens, jsonFormat, ct);

    // Исполнители-движки места: какие локальные движки назначены ему по текущему конфигу —
    // основная локаль («local») и именованные движки LocalEngines:*, чей Actions содержит этот
    // ключ. Порядок — тот, по которому работу стоит вести (назначенный месту движок первым).
    // Пусто — исполнителей нет (место не на локали, движков нет, или шов про движки ничего не
    // знает): вызывающий работу не начинает вовсе, а не уходит «куда-нибудь».
    // Число в Parallel — слоты, уже урезанные до потолка места (maxTotal стора): сумма по
    // списку не больше него, исполнитель без слота из списка выпадает.
    // Тело по умолчанию — пустой список: своих движков не знает ни одна существующая реализация
    // и ни одна тестовая заглушка — для них это прежний ответ «движков не вижу». Абстрактный
    // метод сломал бы их всех сразу (их десятки) — поэтому дефолт, а не обязательный член.
    public IReadOnlyList<LocalEngineExecutor> LocalExecutorsFor(string actionKey) => [];

    // Готов ли названный движок принять работу ПРЯМО СЕЙЧАС — без самого вызова. У именованного
    // движка проба — только ReadyUrl (дежурная модель под арбитром GPU выгружается штатно, и
    // отказ обязан быть мгновенным, а не 20-секундным таймаутом): занятость слота она НЕ
    // проверяет — занятость решает сам вызов, он отказывает «слота не дождались»
    // (LocalEngineSlotRefusalException). Основная локаль дополнительно сверяет признак
    // роутера «занят ходом исполнителя». Нужен месту, которое решает «идти или нет» ДО того,
    // как соберёт промпт: ночь не готовит разбор чата, который некуда положить.
    // false — движка нет или он выгружен.
    // Тело по умолчанию — false: шов, который про движки ничего не знает, не должен притворяться
    // готовым (подмена «считаем готовым» дала бы тихий уход в несуществующий шаг).
    public Task<bool> IsLocalEngineReadyAsync(string engine, CancellationToken ct = default) =>
        Task.FromResult(false);

    // Вызов на ОДНОМ названном движке, с расходом. Отличие от RunLocalOrChosenDetailedAsync —
    // здесь нет выбора исполнителя швом: НЕТ шага «выбранная модель» (исполнитель задан
    // аргументом, а не маршрутом места), НЕТ страховочного FallbackRoute этого движка, НЕТ
    // финального claude-шага. Работа идёт ровно там, куда её послали, и сама никуда не уходит
    // (И3: ночь не уходит в облако). null — движок неизвестен (имя сверяется с LocalEngines:*,
    // «local» — основная локаль), не готов или не ответил: подмены нет, решение за вызывающим.
    // jsonFormat — как в RunAsync: structured output шага ("json" или схема). Тело по умолчанию
    // — null: отсутствие реализации здесь читается как отказ окна, а не как подмена другим
    // исполнителем.
    public Task<OneShotResult?> RunOnLocalEngineDetailedAsync(string engine, string actionKey,
        string prompt, string? ownerId = null, object? jsonFormat = null,
        CancellationToken ct = default) => Task.FromResult<OneShotResult?>(null);
}
