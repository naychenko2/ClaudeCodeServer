using System.Text.RegularExpressions;

namespace ClaudeHomeServer.Services.Llm;

// Классы ошибок хода, запускающих фолбэк (ADR «Порядок резолва модели, классы ошибок
// фолбэка, защита от зацикливания» §2). Фолбэк запускают только ошибки ДОСТАВКИ,
// при которых та же просьба на другой паре «модель × подписка» имеет шанс пройти.
// Ошибки содержания (невалидный ответ, отказ модели, авторизация, сломанный запрос)
// подменой пары не лечатся — их фолбэк маскировал бы, а не лечил.
public enum FallbackErrorClass
{
    // Не фолбэк-класс: неизвестная ошибка либо не ошибка вовсе (успех, interrupt
    // пользователя). Fail-closed: лучше показать ошибку, чем молча жечь лимиты
    // других аккаунтов о неопознанную проблему.
    None,
    // Лимит запросов: HTTP 429; rate_limit_event rejected по окну исчерпания
    RateLimit,
    // Лимит использования: HTTP 403 с семантикой «usage limit reached»
    UsageLimit,
    // Ошибка провайдера: HTTP 5xx, overloaded_error
    ProviderError,
    // Недоступность эндпоинта: DNS-фейл, connection refused/timeout, обрыв TLS,
    // любой обрыв stream — в том числе посреди уже начатого ответа
    Unreachable,
    // Контекст хода не помещается в окно модели («Prompt is too long» и эквиваленты
    // сторонних провайдеров). Отдельный класс: ту же модель/подписку повторять бессмысленно
    // (окно — свойство модели, не аккаунта), но шагать по цепочке к модели с бóльшим окном —
    // можно. Не помечает подписку исчерпанной и эндпоинт недоступным (он ответил, просто отказал).
    ContextOverflow,
    // Ошибка авторизации/аутентификации: HTTP 401, 403-invalid-key, «Failed to authenticate»,
    // «OAuth session expired». AuthFailure сюда ДОЛЖЕН дойти (P29): у следующего шага цепочки
    // свой ключ, и его смена — основной способ лечения. Сторонний провайдер с одним ключом —
    // fail-closed error. Внутри пула подписок Claude AuthFailure триггерит тихую ротацию
    // уровня 1: протухший OAuth/ключ одной подписки закрывается живой другой (P29, инцидент
    // 2026-08-13). Источник ошибки разводит FallbackLlmSessionAdapter: подписка пула → ротация,
    // провайдер/пул без живых → error.
    AuthFailure,
    // Промпт хода превысил лимит командной строки Windows (Win32 ERROR_FILENAME_EXCED_RANGE,
    // код 206). Локальный детерминированный отказ: сбой не в провайдере, и перебор других
    // моделей ничего не лечит (длина промпта от выбора пары не зависит). Маркер ставит
    // ClaudeSession: при сбое старта процесса префикс "[Win32:206]" попадает в Details
    // ErrorMessage, оттуда — в ErrorText попытки. FallbackLlmSessionAdapter: attempts=1,
    // фолбэк не запускается, человек видит TurnFailureText.PromptOverflow. Источник подмены —
    // задача dc641949 (инцидент 2026-09-07, чат 74f1c3d6: 5 попыток цепочки по 9 секунд
    // каждая на сломанном промпте).
    PromptOverflow,
    // Модель недоступна на ЭТОЙ подписке (а не исчерпан лимит подписки). Два корня, оба
    // лечатся сменой пары «подписка × модель»:
    //   ModelNoAccess — подписка не имеет доступа к модели («issue with the selected model» /
    //     «may not have access to it», обычно apiErrorStatus=404). Свойство тарифа, само не
    //     меняется — TTL пометки пары длинный (сутки).
    //   ModelOutOfCredits — у модели кончились usage credits («requires usage credits»).
    //     Отдельный кошелёк кредитов модели, НЕ лимит подписки: Sonnet/Opus на той же
    //     подписке работают. Приезжает как rate_limit_event status=rejected (см. ловушку
    //     в Classify ниже) — кредиты могут пополнить в любой момент, TTL короткий (час).
    ModelNoAccess,
    ModelOutOfCredits,
    // Процесс CLI убит сигналом ОС на нашей стороне (exit 137 / SIGKILL — systemd-oomd или
    // oom-kill cgroup по нехватке памяти на машине). Сбой не в провайдере: соседняя пара пойдёт
    // тем же процессом на той же машине, подмена только сжигает цепочку и уводит чат на чужую
    // модель (инцидент 2026-10-10: три oom-kill подряд → MiniMax → opus → deepseek при живых
    // провайдерах). Фолбэк не запускается, ход завершается честной ошибкой, модель не меняется.
    // Маркер ставит ClaudeSession первым токеном Details (ProcessKilledMarker).
    ProcessKilled,
    // Файл аргумента CLI не найден на старте процесса (exit=1 до первого события): «--agents file
    // not found», «Invalid MCP configuration: config file not found» и родственные «file not
    // found». Локальная гонка: временный файл (per-run --agents / --mcp-config) пропал между
    // записью и запуском. Сбой не в провайдере — соседняя пара пойдёт тем же процессом на той же
    // машине и упрётся в тот же пропавший файл. Повтор той же пары (адаптер перезапускает CLI,
    // тот пересобирает файлы) лечит; после одного повтора — честная ошибка хода (инцидент
    // 2026-10-16: Opus → MiniMax-M3 без спроса, журнал ccs.service 06:37:51–53). Маркер ставит
    // ClaudeSession в Details ErrorMessage (LocalFileMissingMarker) — как ProcessKilledMarker.
    LocalFileMissing,
    // Среда исполнения заморожена: slice изоляции агентов (ccs-agents.slice) заморожен на время
    // бенча/замера — systemd не создаёт в нём scope, запуск процесса CLI невозможен до оттаивания
    // (инцидент 21.11, окна tb21). Отказ СРЕДЫ на нашей стороне, а не провайдера и не сети:
    // соседняя пара «модель × подписка» пойдёт тем же systemd-срезом и упрётся в тот же отказ.
    // Фолбэк не запускается, провайдер не кулдаунится (ProviderHealthRegistry не трогаем), ход
    // завершается честной ошибкой с текстом TurnFailureText.SliceFrozen. Маркер ставит
    // ClaudeSession первым токеном Details (SliceFrozenMarker) — как ProcessKilledMarker.
    SliceFrozen,
    // CLI не нашёл разговор для --resume («No conversation found with session ID», exit=1 до
    // первого события, маркер в stderr). Транскрипт убран плановой уборкой CLI или лежит в
    // другом профиле/на другой машине. Смена пары «модель × подписка» не лечит: resume идёт
    // тем же отсутствующим файлом, цепочка крутилась бы впустую (инцидент 21.11: 5 попыток
    // за 12 с в чатах отключённой подписки). Фолбэк не запускается, ход завершается честной
    // ошибкой (TurnFailureText.ResumeTranscriptMissing).
    ResumeTranscriptMissing,
    // Мёртвый маршрут подписки (SUB-2KEY, находка 3 ревью 59eb0e06): запись пула не может
    // обслужить ход НИ ОДНИМ маршрутом (ResolveAuth == null — OAuth исчерпан/негоден и живого
    // резервного API-ключа нет), отказ бросается на сборке env подписки, до запуска CLI. Это
    // НЕ ошибка доставки: EndKind=FatalError без result, и без отдельного класса ветка «без
    // result → Unreachable» дала бы ложный Unreachable (эндпоинт ни при чём — маршрут не
    // пробуется). Класс фолбэковый: ротация уровня 1 уводит ход на живую соседнюю подписку
    // пула (в master чат, закреплённый на исчерпанной подписке, при живом соседе переезжал
    // тихо); соседей нет — честный отказ с текстом TurnFailureText.SubscriptionRouteDead.
    // В пуле ничего не помечается: запись мертва собственным состоянием. Маркер ставит
    // ClaudeSession первым токеном Details (SubscriptionRouteDeadMarker).
    RouteDead,
}

// Итог одной попытки хода глазами потока событий адаптера. Всё, что нужно
// классификатору, собрано здесь — сама классификация есть одна функция Classify.
public sealed record TurnAttemptOutcome
{
    // Ход завершился result-событием CLI (иначе — процесс умер без result
    // либо запуск/цикл чтения упал исключением)
    public required bool HasResult { get; init; }
    public string? Subtype { get; init; }
    // api_error_status из result (HTTP-статус строкой либо ярлык CLI)
    public string? ApiErrorStatus { get; init; }
    // Текст ошибки хода (API-ошибка провайдера из result / исключение запуска)
    public string? ErrorText { get; init; }
    // Win32 NativeErrorCode исключения запуска процесса (если сбой пришёл через Win32Exception):
    // 0 или null — не Win32, или код не передан адаптером. Сейчас используется только для
    // ERROR_FILENAME_EXCED_RANGE (206) — выставляет PromptOverflow, чтобы сбой старта по
    // перерасходу cmdline не уходил в Unreachable и не крутил фолбэк по живым моделям.
    public int? Win32ErrorCode { get; init; }
    // rate_limit_event rejected по окну исчерпания внутри попытки — CLI приостановил ход
    public bool RateLimitRejected { get; init; }
    // Ход остановил пользователь (Interrupt) — это не ошибка доставки
    public bool InterruptedByUser { get; init; }
}

// Классификатор ошибок фолбэка: ОДНА функция с белым списком классов — по образцу
// TurnTelemetry.ClassifyErrorType (классификация в одной точке, а не разбросанные
// по коду if). Вызывается только для неудачных попыток; неизвестная ошибка = None
// (фолбэк НЕ запускается).
public static class TurnErrorClassifier
{
    // Node/сетевые коды ошибок — стабильные маркеры недоступности эндпоинта
    // (встречаются в тексте ошибки CLI, иногда в api_error_status)
    private static readonly string[] NetworkErrorCodes =
    [
        "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "ENOTFOUND", "ETIMEDOUT",
        "EAI_AGAIN", "EPIPE", "EHOSTUNREACH", "ENETUNREACH", "EPROTO", "UND_ERR_SOCKET",
    ];

    // Те же маркеры фразами: CLI не всегда присылает код ошибки целиком
    private static readonly string[] NetworkPhrases =
        ["fetch failed", "socket hang up", "network socket disconnected", "tls handshake"];

    // Win32-код, который .NET оборачивает в Win32Exception при перерасходе длины командной
    // строки. Маркируется явно — на разных локалях ОС текст ошибки разный, а числовой код
    // стабилен. Полный путь: ClaudeSession при Process.Start ловит Win32Exception, кладёт
    // префикс "[Win32:206]" в Details ErrorMessage; адаптер пробрасывает в outcome.Win32ErrorCode
    // и ищет подстроку в ErrorText как запасной канал на случай потери маркера.
    private const int Win32ErrorFilenameExcedRange = 206;

    // Ищет префикс "[Win32:NNN]" в начале текста ошибки (ClaudeSession ставит его первым
    // токеном в Details ErrorMessage). Возвращает true, если первый маркер имеет искомый код.
    // НЕ проверяет весь текст на вхождение "[Win32:206]" где попало — это спасло бы от
    // ложных срабатываний в чате, который ЦИТИРУЕТ маркер в своей переписке.
    private static bool HasWin32Marker(string? text, int code)
    {
        if (string.IsNullOrEmpty(text)) return false;
        var prefix = $"[Win32:{code}]";
        return text.StartsWith(prefix, StringComparison.Ordinal);
    }

    // Маркер отказа устройства локального проекта (ADR-016): ClaudeSession ставит его первым
    // токеном Details, когда раннер устройства отказал в запуске (офлайн, нет exec, харнес не готов)
    public const string DeviceRefusedMarker = "[Device:refused]";

    // Маркер гибели процесса CLI от сигнала (exit 137): ClaudeSession ставит его первым токеном
    // Details ошибки обрыва хода. Классификатор работает с СЫРЫМ текстом — по русской
    // формулировке в Text гибель не опознать
    public const string ProcessKilledMarker = "[Process:killed]";

    // Маркер «остановлен сервером»: ClaudeSession ставит его первым токеном Details в ветке
    // disposing ProcessDeathMessage (DisposeAsync: остановка сервера / реанимация / замена
    // адаптера). Не oom-kill и не мёртвый эндпоинт: смена пары «модель × подписка» не лечит,
    // поэтому класс None (фолбэк не запускается), а не Unreachable.
    public const string ProcessStoppedByServerMarker = "[Process:stopped-by-server]";

    // Маркер «файл аргумента CLI не найден»: ClaudeSession ставит его первым токеном Details,
    // когда stderr запуска (exit=1 до первого события) несёт «file not found» — пропавший
    // per-run файл --agents / --mcp-config. Локальная гонка, не мёртвый эндпоинт: смена пары
    // не лечит, а повтор той же пары (CLI пересоберёт файлы) — лечит. Сырой stderr остаётся
    // после маркера в Details, человек видит его в «Подробностях».
    public const string LocalFileMissingMarker = "[Local:file-missing]";

    // Маркер «среда исполнения заморожена»: ClaudeSession ставит его первым токеном Details,
    // когда запуск процесса CLI упал IsolationUnavailableException(Reason=SliceFrozen) —
    // заморожен slice изоляции (окно бенча). Классификатор работает с СЫРЫМ текстом, поэтому
    // опознать отказ среды по русской формулировке в Text он не может — только по маркеру.
    public const string SliceFrozenMarker = "[Isolation:slice-frozen]";

    // Маркер «маршрут подписки мёртв» (SUB-2KEY, находка 3 ревью 59eb0e06): ClaudeSession
    // ставит его первым токеном Details, когда ход отказан на сборке env подписки
    // (SubscriptionRouteRefusedException) — CLI не запускался, delivery-ошибки нет. Без
    // маркера отказ (человеческий русский текст) не ловится ни одной проверкой
    // классификатора и давал бы ложный Unreachable по ветке «без result».
    public const string SubscriptionRouteDeadMarker = "[Sub:route-dead]";

    // Транспортный таймаут самого CLI: запрос к модели не получил ответа (API_TIMEOUT_MS) или
    // поток замолчал (CLAUDE_STREAM_IDLE_TIMEOUT_MS). В фолбэк-классы намеренно не входит —
    // используется только отбором кандидатов на авто-возобновление после рестарта.
    public static bool IsTransportTimeout(string? text) =>
        !string.IsNullOrEmpty(text)
        && (text.Contains("Request timed out", StringComparison.OrdinalIgnoreCase)
            || text.Contains("No data arrived for more than", StringComparison.OrdinalIgnoreCase));

    public static FallbackErrorClass Classify(TurnAttemptOutcome outcome)
    {
        // Остановка пользователем — не ошибка доставки
        if (outcome.InterruptedByUser) return FallbackErrorClass.None;

        // Модель недоступна на этой подписке — ДО ветки RateLimitRejected. Ловушка: отказ
        // «нет кредитов» приезжает как rate_limit_event status=rejected (five_hour), и
        // RateLimitRejected был бы поставлен ПЕРВЫМ — до всякого разбора текста. Тогда ход
        // ложно классифицировался бы как RateLimit, подписка помечалась исчерпанной целиком,
        // а человек видел «лимит подписки исчерпан» при живых Sonnet/Opus. Текст ошибки
        // попытки (outcome.ErrorText) смотрим раньше: маркеры у обеих причин канонические
        // и не пересекаются с «You've hit your session limit» (настоящим исчерпанием окна).
        if (LooksModelOutOfCredits(outcome.ErrorText)) return FallbackErrorClass.ModelOutOfCredits;
        if (LooksModelNoAccess(outcome.ErrorText)) return FallbackErrorClass.ModelNoAccess;

        // Исчерпание квоты GLM (z.ai): код [1310] + фраза об исчерпанном окне. Спрашивается ДО
        // RateLimitRejected и ДО ветки статусов (429): GLM кладёт 429 в api_error_status, а статус
        // решает по коду раньше текста — более узкий маркер (код + фраза) обязан быть спрошен
        // первым, иначе боевой текст уходил бы в RateLimit (baseline: три попытки по цепочке,
        // ключ GLM не помечен). Это биллинговое окно (неделя/месяц), а не секундное окно
        // запросов: класс UsageLimit — провайдер уходит в общий кулдаун своей учётной записи
        // (MarkQuotaExhausted), следующие ходы и шаги цепочки пропускают его до сброса окна.
        // Обычный 429 (без кода и фразы) остаётся RateLimit: его лечит ожидание окна, не кулдаун.
        if (LooksGlmQuotaExhausted(outcome.ErrorText)) return FallbackErrorClass.UsageLimit;
        // То же для Kimi (Moonshot): «You've reached your monthly usage limit for this billing
        // cycle» приезжает с api_error_status=429, и ветка статусов раньше текста давала RateLimit —
        // без кулдауна. Разбор 2026-12-03: каждый новый ход на Kimi заново пережидал повторы CLI
        // и только потом уходил по цепочке. Маркер узкий и привязан к началу ошибки (как у GLM).
        if (LooksBillingCycleUsageLimit(outcome.ErrorText)) return FallbackErrorClass.UsageLimit;

        // Мягкий лимит: rejected по окну исчерпания (five_hour/seven_day) — CLI
        // приостановил ход до сброса окна
        if (outcome.RateLimitRejected) return FallbackErrorClass.RateLimit;

        // Локальный детерминированный сбой старта процесса: Win32 ERROR_FILENAME_EXCED_RANGE
        // (206) значит, что командная строка (системный промпт + прочие аргументы + путь
        // к exe + WorkingDirectory) перевалила лимит Windows 32 767 символов. Сменить пару
        // «модель × подписка» бесполезно — длина промпта от неё не зависит. Должно стоять
        // ДО ветки "процесс умер без result → Unreachable", иначе локальная причина маскируется
        // под мёртвый эндпоинт и фолбэк жжёт 5 попыток впустую (инцидент 2026-09-07, чат
        // 74f1c3d6). Код приходит из адаптера (FallbackLlmSessionAdapter → FallbackTurn →
        // outcome.Win32ErrorCode); второй источник — префикс "[Win32:206]" в ErrorText,
        // который ClaudeSession кладёт в Details ErrorMessage на сбое Process.Start.
        if (outcome.Win32ErrorCode == Win32ErrorFilenameExcedRange
            || HasWin32Marker(outcome.ErrorText, Win32ErrorFilenameExcedRange))
            return FallbackErrorClass.PromptOverflow;

        // Локальный ресурс ОС исчерпан (лимит inotify, EMFILE/ENFILE) — ход упал на старте у нас,
        // до всякого провайдера. Тоже ДО ветки "без result → Unreachable": инцидент 2026-09-19 —
        // IOException лимита inotify из TurnFileWatcher.Start ушла в Unreachable, и фолбэк за 0,6 с
        // сжёг три подписки, хотя сеть ни при чём. Другая пара это не лечит — честная ошибка хода.
        if (LooksLocalResourceExhausted(outcome.ErrorText)) return FallbackErrorClass.None;

        // Устройство локального проекта не приняло запуск — тоже ДО ветки "без result →
        // Unreachable": соседняя пара «модель × подписка» пойдёт на то же офлайн-устройство,
        // фолбэк лишь сжёг бы цепочку. Честная ошибка хода с текстом отказа
        if (outcome.ErrorText?.StartsWith(DeviceRefusedMarker, StringComparison.Ordinal) == true)
            return FallbackErrorClass.None;

        // Процесс убит сигналом ОС (oom-kill) — тоже ДО ветки "без result → Unreachable":
        // эндпоинт ни при чём, а смена пары не лечит нехватку памяти на нашей машине
        if (outcome.ErrorText?.StartsWith(ProcessKilledMarker, StringComparison.Ordinal) == true)
            return FallbackErrorClass.ProcessKilled;

        // Процесс остановлен самим сервером (DisposeAsync: остановка/реанимация/замена адаптера)
        // — тоже ДО ветки "без result → Unreachable": не oom-kill и не мёртвый эндпоинт, смена
        // пары «модель × подписка» не лечит. Класс None: фолбэк не запускается, ход завершается
        // честной ошибкой. Маркер ставит ClaudeSession первым токеном Details (ProcessDeathMessage).
        if (outcome.ErrorText?.StartsWith(ProcessStoppedByServerMarker, StringComparison.Ordinal) == true)
            return FallbackErrorClass.None;

        // Файл аргумента CLI не найден на старте (exit=1 до первого события): локальная гонка
        // per-run файла --agents / --mcp-config. Смена пары «модель × подписка» не лечит (тот же
        // процесс на той же машине упрётся в тот же пропавший файл), а повтор той же пары (CLI
        // пересоберёт файлы) — лечит. ДО ветки "без result → Unreachable": иначе пропавший файл
        // маскировался бы под мёртвый эндпоинт и фолбэк жёл подписки (инцидент 2026-10-16).
        // Маркер — основной канал (ClaudeSession ставит его, только когда ход не стартовал).
        // Сырой «file not found» — запасной, но только при !HasResult: ответ провайдера (result
        // есть) с HTML 5xx, содержащим «file not found», — это ProviderError/Unreachable, а не
        // локальная гонка; без гейта по HasResult цитата в теле ответа ложно дала бы LocalFileMissing.
        if (outcome.ErrorText?.StartsWith(LocalFileMissingMarker, StringComparison.Ordinal) == true
            || (!outcome.HasResult && LooksLocalFileMissing(outcome.ErrorText)))
            return FallbackErrorClass.LocalFileMissing;

        // Среда исполнения заморожена (slice изоляции, окно бенча) — тоже ДО ветки "без
        // result → Unreachable": это не мёртвый эндпоинт и не сбой провайдера, а отказ нашей
        // среды запустить процесс. Смена пары не лечит (тот же systemd-срез откажет соседней
        // паре так же), кулдаун провайдеру не ставится — ход завершается честной ошибкой
        // (инцидент 21.11: окна бенча роняли ходы, а фолбэк жёг цепочку живых подписок).
        if (outcome.ErrorText?.StartsWith(SliceFrozenMarker, StringComparison.Ordinal) == true)
            return FallbackErrorClass.SliceFrozen;

        // Мёртвый маршрут подписки (SUB-2KEY, находка 3 ревью 59eb0e06) — ДО ветки «без
        // result → Unreachable»: отказ бросается на сборке env, до запуска CLI, и delivery-
        // ошибки нет вовсе (маркер — единственный сигнал). Класс фолбэковый: ротация уровня 1
        // уводит ход на живую соседнюю подписку пула; соседей нет — FailClosed с тем же
        // человеческим текстом отказа (TurnFailureText.SubscriptionRouteDead).
        if (outcome.ErrorText?.StartsWith(SubscriptionRouteDeadMarker, StringComparison.Ordinal) == true)
            return FallbackErrorClass.RouteDead;
        // Транскрипт resume не найден (exit=1 до первого события, маркер CLI в stderr) — тоже
        // ДО ветки "без result → Unreachable": смена пары «модель × подписка» resume не лечит
        // (ход идёт тем же отсутствующим файлом), цепочка гонялась бы впустую (инцидент 21.11:
        // 5 попыток за 12 с в чатах отключённой подписки). Честная ошибка хода с текстом
        // TurnFailureText.ResumeTranscriptMissing.
        if (LooksResumeTranscriptMissing(outcome.ErrorText)) return FallbackErrorClass.ResumeTranscriptMissing;

        // Процесс умер без result — любой обрыв потока, включая посреди начатого ответа
        if (!outcome.HasResult) return FallbackErrorClass.Unreachable;

        var status = outcome.ApiErrorStatus?.Trim();
        if (string.IsNullOrEmpty(status))
        {
            // Статуса нет — решаем по тексту (напр. «fetch failed» без статуса);
            // порядок: недоступность → лимит использования → ошибка провайдера → лимит
            // запросов → переполнение контекста; не опознали — None (fail-closed).
            // Инвариант паритета «статус ↔ текст» (ADR §2): каждый признак, что ловится по
            // статусу, обязан ловиться и по тексту — CLI часто отдаёт apiErrorStatus=null,
            // и тогда текст единственный сигнал (на этом перекосе вскрылись прод-инциденты).
            if (LooksUnreachable(outcome.ErrorText)) return FallbackErrorClass.Unreachable;
            // Исчерпание квоты при пустом статусе (инцидент 2026-08-11, kimi: CLI не положил
            // 403 в api_error_status, код остался только в тексте «Failed to authenticate.
            // API Error: 403 You've reached your usage limit for this billing cycle»). Раньше
            // ветка про usage limit не спрашивала — класс выходил None, и фолбэк не стартовал.
            // ПЕРЕД auth и лимитом запросов: «usage limit» — маркер более узкий и более длящийся
            // (квота биллингового цикла, а не окно запросов). Прод-кейс kimi начинается той же
            // фразой «Failed to authenticate», но это исчерпание квоты — оно обязано остаться
            // UsageLimit, а не уходить в AuthFailure, поэтому спрашивается ПЕРЕД LooksAuthFailure.
            if (LooksUsageLimited(outcome.ErrorText)) return FallbackErrorClass.UsageLimit;
            // 402 Payment Required при пустом статусе — код остался только в тексте ошибки
            // (паритет «статус ↔ текст» с веткой status == "402" ниже).
            if (LooksPaymentRequired(outcome.ErrorText)) return FallbackErrorClass.UsageLimit;
            // Auth-ошибка при пустом статусе (инцидент 2026-08-13, Claude OAuth: «Failed to
            // authenticate: OAuth session expired and could not be refreshed» пришло БЕЗ кода в
            // api_error_status). AuthFailure запускает эскалацию по пулу и цепочке (P29), а не
            // обрывает ход. «Failed to authenticate» без «usage limit» — auth, не квота.
            if (LooksAuthFailure(outcome.ErrorText)) return FallbackErrorClass.AuthFailure;
            if (LooksAccountRegionBlocked(outcome.ErrorText)) return FallbackErrorClass.AuthFailure;
            // Ошибка провайдера (5xx/перегрузка) перед лимитом запросов: перегруженный эндпоинт
            // уходит в кулдаун, а не ждёт сброса секундного окна — тяжелее по последствиям.
            // Маркеры — канонические reason phrases/type 5xx, не общие слова (см. LooksProviderError):
            // закрывает паритет со статусами overloaded_error/5xx при пустом api_error_status.
            if (LooksProviderError(outcome.ErrorText)) return FallbackErrorClass.ProviderError;
            if (LooksRateLimited(outcome.ErrorText)) return FallbackErrorClass.RateLimit;
            if (LooksContextOverflow(outcome.ErrorText)) return FallbackErrorClass.ContextOverflow;
            return FallbackErrorClass.None;
        }

        // Белый список статусов
        if (status is "429" or "rate_limit") return FallbackErrorClass.RateLimit;
        // Смерть CLI-процесса — тот же класс, что обрыв потока
        if (status == "process_exit") return FallbackErrorClass.Unreachable;
        // Перегрузка провайдера
        if (status == "overloaded_error") return FallbackErrorClass.ProviderError;
        // 401 — авторизация/аутентификация (P29): для подписки пула Claude переход на живую
        // подписку лечит протухший OAuth/ключ, поэтому это отдельный класс AuthFailure —
        // оркестратор разводит его по источнику (подписка пула → ротация, провайдер → error).
        if (status == "401") return FallbackErrorClass.AuthFailure;
        // 403 неоднозначен: исчерпание квоты («usage limit reached») — UsageLimit (кулдаун
        // провайдера); invalid key/авторизация — AuthFailure (ротация подписки пула / fail-closed).
        if (status == "403")
            return LooksUsageLimited(outcome.ErrorText) ? FallbackErrorClass.UsageLimit : FallbackErrorClass.AuthFailure;
        // 402 Payment Required — всегда биллинг: кончился лимит плана и баланс на докупку
        // (инцидент 2026-12-04, OpenCode Go: «API Error: 402 Your OpenCode Go limit is used up…
        // your balance is empty»; DeepSeek напрямую отдаёт 402 «Insufficient Balance»). Раньше
        // статус шёл в «прочие 4xx» → None, и фолбэк по цепочке не запускался вовсе. Повтор той
        // же пары не лечит до пополнения или сброса — UsageLimit (кулдаун провайдера + цепочка).
        if (status == "402") return FallbackErrorClass.UsageLimit;
        // Аккаунт не допущен к модели настройками своей организации (OpenCode Go: «This OpenCode Go
        // model is hosted outside Europe and the United States. Select Global…», 400
        // invalid_request_error). Это свойство АККАУНТА, как негодный ключ: ему ставится пауза, ход
        // уходит на соседний аккаунт или по цепочке (инцидент 2026-12-04, второй ключ без Global).
        if (LooksAccountRegionBlocked(outcome.ErrorText)) return FallbackErrorClass.AuthFailure;
        // authentication_error (OpenAI-совместимый skin) — та же природа, что у 401: AuthFailure.
        if (status == "authentication_error") return FallbackErrorClass.AuthFailure;
        // Класс «5xx» целиком
        if (int.TryParse(status, out var code) && code is >= 500 and <= 599) return FallbackErrorClass.ProviderError;
        // Сетевые маркеры в статусе или тексте ошибки
        if (LooksUnreachable(status) || LooksUnreachable(outcome.ErrorText)) return FallbackErrorClass.Unreachable;
        // Контекст не помещается в окно модели. Anthropic шлёт «Prompt is too long» (видели на проде:
        // kimi-k3 с заявленным окном 1M), OpenAI-совместимые — «context_length_exceeded». Провайдеры
        // кладут это на 400/413, а иные — в поле статуса ТИП ошибки: invalid_request_error,
        // request_too_large. Маркеры в ErrorText трактуем как overflow ТОЛЬКО при этих статусах:
        // иначе ход, ЦИТИРУЮЩИЙ «Prompt is too long» (разбор таких инцидентов в чатах), при прочем
        // сбое классифицировался бы ложно как overflow. Без overflow-текста любой из этих статусов —
        // содержательная ошибка (None): fail-closed сохраняется и для новых ярлыков.
        // Пустой статус (когда маркеры в тексте — единственный сигнал) разобран отдельной веткой выше.
        if (status is "400" or "413" or "invalid_request_error" or "request_too_large"
            && LooksContextOverflow(outcome.ErrorText))
            return FallbackErrorClass.ContextOverflow;

        // Неизвестный статус, прочие 4xx (400/401), содержательные отказы — фолбэк НЕ запускается
        return FallbackErrorClass.None;
    }

    // Имя класса на проводе (ProviderSwitchedMessage.Reason): фронт по нему выбирает
    // каноническую формулировку подсказки. Стиль — как у api_error_status CLI
    // (rate_limit, overloaded_error): snake_case. None наружу не уходит — null.
    public static string? WireName(FallbackErrorClass cls) => cls switch
    {
        FallbackErrorClass.RateLimit => "rate_limit",
        FallbackErrorClass.UsageLimit => "usage_limit",
        FallbackErrorClass.ProviderError => "provider_error",
        FallbackErrorClass.Unreachable => "unreachable",
        FallbackErrorClass.ContextOverflow => "context_overflow",
        // P31: auth_failure несёт причину в маркер смены провайдера. До фикса здесь был null —
        // и маркер уходил с Reason: null (в логе «причина неизвестно»), а стартовая подмена через
        // ProviderHealthRegistry.UnavailableReason подставляла ?? "unreachable" → пользователь
        // видел «Сервис не отвечает» при протухшем ключе. Тот же класс бага, что раньше чинили
        // хардкодом unreachable в стартовой подмене.
        FallbackErrorClass.AuthFailure => "auth_failure",
        // Перерасход командной строки: не идёт в ProviderSwitchedMessage (фолбэк не
        // запускается), но имя полезно для лога/паспорта хода и для будущих подсказок.
        FallbackErrorClass.PromptOverflow => "prompt_overflow",
        // Недоступность модели на подписке: две причины — фронт по ним даёт разные
        // подсказки («нет доступа» — свойство тарифа; «нет кредитов» — пополнить кошелёк).
        FallbackErrorClass.ModelNoAccess => "model_no_access",
        FallbackErrorClass.ModelOutOfCredits => "model_out_of_credits",
        FallbackErrorClass.ProcessKilled => "process_killed",
        // Файл аргумента не найден: не идёт в ProviderSwitchedMessage (фолбэк не запускается),
        // но имя полезно для лога/паспорта хода и для будущих подсказок.
        FallbackErrorClass.LocalFileMissing => "local_file_missing",
        // Заморозка среды исполнения: не идёт в ProviderSwitchedMessage (фолбэк не запускается),
        // имя — для лога/паспорта хода.
        FallbackErrorClass.SliceFrozen => "slice_frozen",
        // Транскрипт resume не найден: фолбэк не запускается, имя — для лога/паспорта хода.
        FallbackErrorClass.ResumeTranscriptMissing => "resume_transcript_missing",
        // Мёртвый маршрут подписки: ротация на соседа пула тиха (Label=null), в ленту имя не
        // уходит — для лога и паспорта хода.
        FallbackErrorClass.RouteDead => "subscription_route_dead",
        _ => null,
    };

    // Семантика исчерпанного лимита использования (а не «ключ плохой»). Спрашивается и при
    // статусе 403, и при пустом статусе — сторонние провайдеры оставляют код только в тексте.
    // «quota» + «exhausted» — исчерпание квоты (биллинговый цикл), а не окно запросов: lived
    // здесь, чтобы провайдер уходил в кулдаун, а не долбился каждый ход (инцидент 2026-08-11,
    // другая формулировка). По отдельности слова не трактуем — слишком обычны в разборе ошибок.
    private static bool LooksUsageLimited(string? text) =>
        text is not null
        && (text.Contains("usage limit", StringComparison.OrdinalIgnoreCase)
            || text.Contains("usage_limit", StringComparison.OrdinalIgnoreCase)
            || (text.Contains("quota", StringComparison.OrdinalIgnoreCase)
                && text.Contains("exhausted", StringComparison.OrdinalIgnoreCase)));

    // Маркеры ошибки авторизации/аутентификации в тексте при пустом статусе (P29, инцидент
    // 2026-08-13: CLI отдал «Failed to authenticate: OAuth session expired…» без кода в
    // api_error_status). Фразы устойчивые — канонические формулировки Claude CLI и сторонних
    // провайдеров, не общие слова: голое «oauth»/«token»/«key» слишком обычны в разборе
    // инцидентов. Спрашивается ПОСЛЕ LooksUsageLimited, поэтому kimi-кейс («Failed to
    // authenticate … usage limit») здесь уже не доходит — ушёл в UsageLimit выше.
    // P31: убраны слишком широкие «unauthorized» и «could not be refreshed». ErrorText
    // собирается не только из is_error-текста CLI, но и из обычных ErrorMessage — ход с
    // MCP-сервером личного реестра с протухшим OAuth давал в тексте «401 Unauthorized» чужого
    // API → ложный AuthFailure → MarkAuthDead на здоровую подписку Claude (навсегда, до бл. 1).
    // Оставлены только канонические формулировки: «Failed to authenticate», «OAuth session
    // expired» (покрывает «…and could not be refreshed»), «invalid api key». Голый статус 401
    // ловится выше по коду статуса, а не по тексту.
    private static readonly string[] AuthFailurePhrases =
    [
        "failed to authenticate",
        "authentication failed",
        "oauth session expired",
        "invalid api key",
        "invalid_api_key",
    ];

    private static bool LooksAuthFailure(string? text)
    {
        if (string.IsNullOrWhiteSpace(text)) return false;
        foreach (var phrase in AuthFailurePhrases)
            if (text.Contains(phrase, StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }

    // Признаки переполнения контекста. Anthropic CLI шлёт «Prompt is too long» (видели на проде:
    // kimi-k3 с заявленным окном 1M упал с этим текстом — тариф режет раньше конфига).
    // Сторонние провайдеры через Anthropic-скин и OpenAI-совместимые эндпоинты дают свои
    // формулировки: «context_length_exceeded», «input length exceeds», «longer than the model's
    // context window». Берём по подстроке без учёта регистра — точного кода ошибки у них нет.
    private static readonly string[] ContextOverflowPhrases =
    [
        "prompt is too long",
        "input length exceeds",
        "context length exceeded",
        "context_length_exceeded",
        "maximum context length",
        "longer than the model",
        "exceeds the model",
        "too long for the model",
    ];

    private static bool LooksContextOverflow(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return false;
        foreach (var phrase in ContextOverflowPhrases)
            if (value.Contains(phrase, StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }

    // Модель недоступна на подписке: подписка не имеет доступа к модели. Формулировка
    // каноническая (Claude CLI, «There's an issue with the selected model (…) or you may not
    // have access to it»), обычно apiErrorStatus=404. Голое «no access»/«access denied» сюда
    // НЕ входит — слишком обычно.
    //
    // Хвост «may not have access to it» принимается ТОЛЬКО рядом со словом «model»: сама по
    // себе фраза не специфична — её возвращают в своих ошибках чужие инструменты и MCP-серверы
    // (ровно так выглядел инцидент P31), а принять такую ошибку за отказ по модели значит
    // пометить живую пару и увести ход с правильной подписки. У канонического текста CLI это
    // соседство есть всегда, так что покрытие не теряется.
    private static bool LooksModelNoAccess(string? text)
    {
        if (string.IsNullOrWhiteSpace(text)) return false;
        if (text.Contains("issue with the selected model", StringComparison.OrdinalIgnoreCase)) return true;
        return text.Contains("may not have access to it", StringComparison.OrdinalIgnoreCase)
            && text.Contains("model", StringComparison.OrdinalIgnoreCase);
    }

    // У модели кончились usage credits — отдельный кошелёк кредитов, НЕ лимит подписки.
    // Формулировка каноническая («requires usage credits. Switch to another model…»). Именно
    // она в тексте, когда подписка жива, но кредиты на конкретную модель (Fable/Opus) иссякли.
    private static bool LooksModelOutOfCredits(string? text) =>
        text is not null
        && text.Contains("requires usage credits", StringComparison.OrdinalIgnoreCase);

    // Маркеры лимита запросов в тексте ошибки при пустом статусе (прод-кейс: сторонние
    // провайдеры отдают в поле статуса «—», а HTTP 429 — только текстом). Формулировки без
    // кода ошибки. Исчерпание квоты («quota exhausted») сюда НЕ относится — это UsageLimit.
    private static readonly string[] RateLimitPhrases =
    [
        "rate limit",
        "too many requests",
    ];

    // Код 429 в связке со словом-квалификатором. Голое «429» ловить нельзя — текст
    // ошибки может ЦИТИРОВАТЬ код (тот же класс грабель, что у overflow-маркеров выше):
    // узнаваем только в окружении «error/status/http/rejected», характерном для самой
    // ошибки, а не для разбора инцидента в чате.
    private static readonly string[] RateLimitCodeMarkers =
    [
        "rejected (429)",
        "error 429",
        "status 429",
        "http 429",
    ];

    private static bool LooksRateLimited(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return false;
        foreach (var phrase in RateLimitPhrases)
            if (value.Contains(phrase, StringComparison.OrdinalIgnoreCase)) return true;
        foreach (var marker in RateLimitCodeMarkers)
            if (value.Contains(marker, StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }

    // Маркеры ошибки провайдера в тексте при пустом статусе — паритет со статусами
    // overloaded_error/5xx (прод-кейс: CLI отдал 5xx без кода в api_error_status). Каждый
    // маркер — канонический error type или HTTP reason phrase 5xx: overloaded_error (Anthropic),
    // internal server error (500), bad gateway (502), service unavailable (503),
    // gateway timeout (504). Голое «server error»/«overloaded» сюда НЕ входят — слишком
    // обычны в разборе инцидентов, и ход, ЦИТИРУЮЩИЙ их, не должен уезжать на фолбэк (тот же
    // гейт от ложных срабатываний, что у ContextOverflow и RateLimit). Редкие 5xx без общей
    // формулировки (501 Not Implemented и т.п.) при пустом статусе остаются None: их код почти
    // всегда приезжает в api_error_status, а ловить «not implemented» как маркер — ловить и
    // содержательные ответы о нереализованных функциях. Fail-closed сохраняется.
    private static readonly string[] ProviderErrorPhrases =
    [
        "overloaded_error",
        "internal server error",
        "bad gateway",
        "service unavailable",
        "gateway timeout",
    ];

    // 5xx-код отдельным числом в тексте — но только с контекстом кода: «API Error: 529»,
    // «status 503», «HTTP 500», «(503)», «Error 500:». Без контекста ловило «line 512»,
    // «took 503 ms», «port 500» — и ошибка, которая должна была кончиться None (без фолбэка),
    // уезжала в ProviderError и запускала цепочку (нарушение «None фолбэк не запускает»).
    // Паритет с TurnFailureText.HttpServerErrorCode: 529 у Anthropic — та же перегрузка, и CLI
    // отдаёт её в api_error_status=null, когда код есть только в тексте. Спрашивается только
    // при ПУСТОМ статусе (ветка статусов решает по коду раньше), поэтому цитата 5xx в разборе
    // инцидента при живом статусе сюда не доходит — тот же гейт, что у RateLimit (429 с
    // квалификатором) и ContextOverflow (маркеры только при 400/413).
    private static readonly Regex ProviderErrorHttpCode =
        new(@"(?i)(?:API Error:|status|HTTP|\(|Error )\s*(?<!\d)5\d{2}(?!\d)", RegexOptions.Compiled);

    private static bool LooksProviderError(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return false;
        foreach (var phrase in ProviderErrorPhrases)
            if (value.Contains(phrase, StringComparison.OrdinalIgnoreCase)) return true;
        return ProviderErrorHttpCode.IsMatch(value);
    }

    // Исчерпание локальных ресурсов ОС. Формулировки .NET для inotify («…user limit (N) on the
    // number of inotify instances/watches has been reached», «The system limit on the number of
    // inotify instances…») и errno открытых дескрипторов. Голое «limit» не берём — слишком обычно.
    private static readonly string[] LocalResourcePhrases =
    [
        "inotify instances",
        "inotify watches",
        "too many open files",
        "EMFILE",
        "ENFILE",
    ];

    private static bool LooksLocalResourceExhausted(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return false;
        foreach (var phrase in LocalResourcePhrases)
            if (value.Contains(phrase, StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }

    // Файл аргумента CLI не найден на старте процесса. Формулировки CLI: «Error: --agents file
    // not found: /tmp/…», «Invalid MCP configuration: config file not found». Общий признак —
    // «file not found» (case-insensitive): покрывает и --agents, и --mcp-config, и родственные
    // «файл аргумента не найден». Узкий маркер (не голое «not found»/«missing»): в stderr запуска
    // это ровно пропавший per-run файл, а не содержательный отказ провайдера.
    private static bool LooksLocalFileMissing(string? value) =>
        value is not null && value.Contains("file not found", StringComparison.OrdinalIgnoreCase);

    // Транскрипт resume не найден: CLI пишет отказ в stderr («No conversation found with
    // session ID: <id>») и выходит с exit=1 до первого события. Маркер канонический и
    // сверхспецифичный; тот же текст в result.errors разбирает TurnFailureText.ForResultErrors
    // (подпись маркера одна — TurnFailureText.NoConversationMarker).
    private static bool LooksResumeTranscriptMissing(string? text) =>
        text is not null
        && text.Contains(TurnFailureText.NoConversationMarker, StringComparison.OrdinalIgnoreCase);

    // [1310] и фраза окна должны идти вместе в начале ошибки GLM. Голый ответ ищем
    // только в начале текста; строку с «API Error:» — и после склейки ошибок через \n.
    // Пробелы и декоративный разделитель CLI не значимы, но произвольный текст перед
    // кодом не допускаем: цитата в середине строки не должна ставить кулдаун.
    private static readonly Regex GlmQuotaError = new(
        @"(?:\A|^[ \t]*API[ \t]+Error[ \t]*:)[ \t]*"
        + @"(?:Request[ \t]+rejected[ \t]*\(429\)[ \t]*[\p{Pd}·•|:]?[ \t]*)?"
        + @"\[1310\][ \t]*\[?(?:weekly(?:/monthly)?|monthly)[ \t]+limit[ \t]+exhausted\b",
        RegexOptions.Compiled | RegexOptions.Multiline | RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    private static bool LooksGlmQuotaExhausted(string? text) =>
        text is not null && GlmQuotaError.IsMatch(text);

    // Исчерпание квоты биллингового цикла (Kimi): «[Failed to authenticate.] API Error:
    // [Request rejected (429) ·|403] You've reached your [monthly ]usage limit for this
    // billing cycle». Только в начале строки ошибки — цитата в середине текста не ставит кулдаун.
    private static readonly Regex BillingCycleUsageLimit = new(
        @"^[ \t]*(?:Failed[ \t]+to[ \t]+authenticate\.?[ \t]*)?(?:API[ \t]+Error[ \t]*:[ \t]*)?"
        + @"(?:(?:Request[ \t]+rejected[ \t]*)?\(?(?:429|403)\)?[ \t]*[\p{Pd}·•|:]?[ \t]*)?"
        + @"You(?:'|’)?ve[ \t]+reached[ \t]+your[ \t]+(?:(?:monthly|weekly|daily)[ \t]+)?usage[ \t]+limit[ \t]+for[ \t]+this[ \t]+billing[ \t]+cycle\b",
        RegexOptions.Compiled | RegexOptions.Multiline | RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    private static bool LooksBillingCycleUsageLimit(string? text) =>
        text is not null && BillingCycleUsageLimit.IsMatch(text);

    // 402 Payment Required в тексте ошибки CLI («API Error: 402 …») — только в начале строки
    // ошибки, как у GLM/Kimi: цитата «402» в середине разбора инцидента кулдаун не ставит.
    // Канонические фразы баланса — запасной маркер для провайдеров, у которых код потерялся.
    private static readonly Regex PaymentRequiredError = new(
        @"^[ \t]*API[ \t]+Error[ \t]*:[ \t]*(?:Request[ \t]+rejected[ \t]*)?\(?402\b",
        RegexOptions.Compiled | RegexOptions.Multiline | RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    private static readonly string[] PaymentRequiredPhrases =
    [
        "insufficient balance",
        "your balance is empty",
    ];

    // Каноническая фраза отказа OpenCode Go по региону размещения модели — узкая, вместе с «Select Global».
    private static bool LooksAccountRegionBlocked(string? text) =>
        text is not null
        && text.Contains("hosted outside Europe and the United States", StringComparison.OrdinalIgnoreCase)
        && text.Contains("Select Global", StringComparison.OrdinalIgnoreCase);

    private static bool LooksPaymentRequired(string? text)
    {
        if (string.IsNullOrWhiteSpace(text)) return false;
        if (PaymentRequiredError.IsMatch(text)) return true;
        foreach (var phrase in PaymentRequiredPhrases)
            if (text.Contains(phrase, StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }

    private static bool LooksUnreachable(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return false;
        foreach (var code in NetworkErrorCodes)
            if (value.Contains(code, StringComparison.OrdinalIgnoreCase)) return true;
        foreach (var phrase in NetworkPhrases)
            if (value.Contains(phrase, StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }
}
