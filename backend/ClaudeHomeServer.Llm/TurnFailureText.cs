using System.Text.RegularExpressions;

namespace ClaudeHomeServer.Services.Llm;

// Единственная точка человеческих формулировок сбоя хода. Сырые тексты .NET-исключений
// («Идет закрытие канала.», «Cannot access a disposed object…») и английские тексты CLI
// («API Error: 529 Overloaded…») в ленту чата не попадают — они уходят в Details ошибки и в
// лог сервера, а человек читает отсюда. Функции чистые: ни логов, ни состояния.
public static class TurnFailureText
{
    // Общий сбой хода на нашей стороне: причину человек всё равно не починит, поэтому
    // формулировка одна на все неопознанные исключения.
    public const string Generic =
        "Ход прервался — что-то пошло не так на стороне сервера. Отправьте сообщение ещё раз.";

    // Запись в stdin закрывающегося CLI: новое сообщение пришло, пока предыдущий ход
    // ещё сворачивался. Единственный случай, где человеку есть что сделать осмысленно.
    public const string PipeClosing =
        "Ход прервался — предыдущий ответ ещё завершался, когда пришло новое сообщение. Отправьте его ещё раз.";

    // Перегрузка провайдера (529/overloaded/5xx). Показывается только когда подмены модели
    // следом НЕ было — иначе ход состоялся, и хватает спокойного маркера подмены.
    public const string Overloaded =
        "Модель перегружена — сервис временно не справляется. Попробуйте через минуту.";

    // Провайдер отклонил запрос и попросил подождать дольше порога, а запасной пары в цепочке
    // не нашлось (FallbackLlmSessionAdapter, обрыв по ApiRetryMessage). Модель не менялась.
    public static string ProviderAsksToWait(string? status, long delayMs) =>
        $"Провайдер отклонил запрос{(string.IsNullOrEmpty(status) ? "" : $" (HTTP {status})")} и просит подождать "
        + $"{Math.Max(1, (delayMs + 999) / 1000)} с. Запасной модели в цепочке не нашлось — "
        + "попробуйте позже или выберите другую модель.";

    // Процесс агента убит системой по нехватке памяти (exit 137, oom-kill). Модель и провайдер
    // ни при чём и не менялись — человеку нужно лишь повторить; формулировка уводит от «сменю модель».
    public const string ProcessKilled =
        "Процесс агента остановлен системой: не хватило памяти на машине.\n\n"
        + "Модель не менялась — отправьте сообщение ещё раз.";

    // Тот же exit 137, но процесс убил САМ сервер (DisposeAsync: остановка для перевыкладки,
    // реанимация зависшего чата, замена устаревшего адаптера) — не oom-kill. Память ни при чём,
    // поэтому текст не должен говорить «не хватило памяти» (ложная причина при простом перезапуске).
    // Маркер [Process:stopped-by-server] (не [Process:killed]): классификатор даёт None,
    // фолбэк модель не подменяет, ход завершается честной ошибкой. Отличается от ProcessKilled
    // только причиной.
    public const string ProcessStoppedByServer =
        "Ход прервался: процесс агента остановлен сервером (перезапуск или восстановление чата). "
        + "Отправьте сообщение ещё раз.";

    // Файл аргумента CLI не найден на старте процесса (exit=1 до первого события): per-run файл
    // --agents / --mcp-config пропал между записью и запуском (гонка). Сбой не в провайдере —
    // модель и подписка ни при чём, поэтому текст уводит от ложного «сервис не отвечает →
    // сменю модель». Адаптер уже один раз повторил ту же пару (CLI пересобрал файлы); повтор
    // не помог — человек просто отправляет сообщение ещё раз. Сырой stderr остаётся в Details.
    public const string LocalFileMissing =
        "Ход не стартовал: временный файл запуска (агенты или MCP-конфиг) не был найден процессом.\n\n"
        + "Это локальный сбой, не провайдер — модель не менялась. Отправьте сообщение ещё раз.";

    // Нет выхода в сеть: исходящий прокси не отвечает, поэтому запрос не дошёл НИ ДО ОДНОЙ
    // модели. Формулировка уводит от ложного вывода «сервис не отвечает → сменю модель»:
    // смена модели здесь не лечит ничего, все они ходят наружу одним каналом.
    public const string EgressDown =
        "Нет связи с интернетом — запрос не дошёл ни до одной модели.\n\n"
        + "Проверьте соединение (прокси/VPN) и отправьте сообщение ещё раз. "
        + "Смена модели тут не поможет: наружу они ходят одним каналом.";

    // Локальная модель не поднята (vLLM/llama.cpp выключен, порт не слушает или модель
    // в статусе unloaded). Pre-flight проба LocalEndpointProbe сняла состояние ДО хода,
    // поэтому идти по цепочке смысла нет — соседний шаг сменит провайдера, но не эндпоинт.
    // Формулировка по образцу EgressDown: смена модели не лечит, эндпоинт один.
    public const string LocalModelDown =
        "Локальная модель не запущена — ход на ней не выполнится.\n\n"
        + "Проверьте, поднят ли движок (vLLM/llama.cpp) и загружена ли модель, "
        + "и отправьте сообщение ещё раз. "
        + "Смена модели не поможет: локальный эндпоинт один и тот же.";

    // Локальные модели на паузе: slice изоляции локальных ходов заморожен (бенч или замер
    // забрал все слоты движка). Движок жив, но ход на нём сейчас не стартует; облачные модели
    // работают. Как и у «занято», ни кулдауна, ни шага цепочки (платный сосед запрещён линией
    // ADR-007) — человек сам решает, переключить чат на облачную модель или подождать.
    public const string LocalModelsPaused =
        "Локальные модели сейчас на паузе: их процессы заморожены на время замера, ход не запущен.\n\n"
        + "Облачные модели работают — переключите чат на облачную модель или повторите отправку, "
        + "когда пауза закончится.";

    // Локальный движок занят: гейт допуска (LocalEngineBusyTracker) не пустил ход — очередь
    // ожидания полна либо время ожидания вышло. Это НЕ отказ провайдера: движок жив и
    // обслуживает другие ходы, поэтому ни кулдауна, ни смены модели (платный сосед тут
    // запрещён линией ADR-007). Ход не запускался — повтор безопасен.
    // Причин две, и человеку они говорят разное: очередь переполнена (ждать негде — подождите
    // и повторите) либо место в очереди было, но время ожидания вышло.
    public static string LocalEngineBusy(int running, LocalTurnRefusal refusal) =>
        refusal == LocalTurnRefusal.Timeout
            ? $"Локальная модель занята: идут {running} ходов, дождаться своей очереди не удалось — время ожидания вышло, ход не запущен. Повторите отправку позже."
            : $"Локальная модель занята: идут {running} ходов, очередь ожидания заполнена — ход не запущен. Подождите немного и повторите отправку.";

    // Окно 1M недоступно: суффикс [1m] тир-алиаса запрошен, живых подписок с доступом к нему
    // нет, и ни один шаг цепочки не смог подхватить ход. Раньше тут был тихий срез в 200K —
    // для длинного чата это мина (контекст сотни тысяч токенов в 200K не влезет, человек
    // получит переполнение вместо причины). Текст не утверждает, что разговор НЕ поместится
    // в 200K: размера разговора мы в этот момент не знаем, а чат на десять тысяч токенов
    // поместится прекрасно — прежняя формулировка была ровно тем враньём, которое эта ветка
    // и лечит. Решение оставлено человеку: кнопка «продолжить в стандартном окне» под
    // карточкой (POST /api/chats/{id}/window-1m/drop).
    public const string Window1MUnavailable =
        "Окно 1M сейчас недоступно: ни у одной подписки нет к нему доступа, и остальные модели цепочки тоже не подошли.\n\n"
        + "Дождитесь сброса лимита или продолжите чат на другом провайдере. "
        + "Если разговор короткий, его можно продолжить в стандартном окне 200 тысяч токенов — кнопка ниже.";

    // Локальный проект (ADR-016 §2): через шлюз ходят только подписки на `claude setup-token`,
    // а живого такого аккаунта в пуле нет. На API-ключ ход сам не переходит — это решает владелец.
    public const string LocalProjectsNeedSetupToken =
        "Для локальных проектов нужна подписка на `claude setup-token`: живого аккаунта с таким токеном сейчас нет.\n\n"
        + "Подключите подписку через `claude setup-token` в настройках пула или выберите модель стороннего провайдера.";

    // Тумблер LlmGateway:Enabled выключен: маршруты шлюза отвечают 404, ход локального проекта
    // не стартует вовсе, а не падает посреди хода.
    public const string GatewayDisabled =
        "Шлюз локальных проектов выключен на сервере (LlmGateway:Enabled), ход на устройстве не запущен.\n\n"
        + "Попросите администратора включить шлюз.";

    // Тумблер LlmGateway:AllowSubscriptions выключен: подписки через шлюз не ходят вовсе.
    public const string GatewaySubscriptionsDisabled =
        "Подписки Claude через шлюз локальных проектов выключены администратором.\n\n"
        + "Выберите модель стороннего провайдера или попросите включить подписки.";

    // Модель хода резолвится в сторонний провайдер, но у него нет ключа или адреса.
    public const string GatewayProviderNotConfigured =
        "Провайдер выбранной модели не настроен на сервере, ход через шлюз не пройдёт.";

    // Срез изоляции агентов заморожен (окно бенча/замера, инцидент 21.11): запуск изолированных
    // процессов ходов невозможен до оттаивания — это отказ среды на сервере, не провайдера.
    // Формулировка зафиксирована постановкой S2: без «смените модель» (облако тут ни при чём)
    // и без «сервис не отвечает» (иначе человек пошёл бы менять модель — фолбэк уводит с ней
    // ровно туда же). Повтор после оттаивания — единственное действие.
    public const string SliceFrozen =
        "среда исполнения на сервере заморожена, повторите позже";

    // Перерасход командной строки: ClaudeSession не смог стартовать процесс CLI
    // (Win32 ERROR_FILENAME_EXCED_RANGE, код 206) — итоговая длина аргументов
    // (--append-system-prompt + --resume + --mcp-config + путь к exe)
    // перевалила лимит Windows в 32 767 символов. Срезка нестабильных секций уже применена,
    // иначе ход вообще не ушёл бы в процесс; остаток — стабильные секции и слой персоны,
    // которые под нож не идут. Сменить модель бесполезно: длина промпта от выбора пары
    // не зависит. По образцу EgressDown/LocalModelDown: формулировка уводит от ложного
    // вывода «сервис не отвечает → сменю модель», иначе фолбэк крутил бы 5 пар впустую
    // (инцидент 2026-09-07, чат 74f1c3d6).
    public const string PromptOverflow =
        "Промпт хода превысил лимит командной строки — системный промпт и обвязка не " +
        "помещаются в вызов процесса даже после срезки нестабильных секций.\n\n"
        + "Сократите объём системного промпта: уберите или упростите контракт персоны, " +
        "снизьте число привязок (базы знаний, заметки, MCP-серверы), уберите материалы " +
        "контекста чата и код-граф — всё это входит в промпт. "
        + "Деление чата и смена модели не помогут: длина промпта от них не зависит.";

    // Локаль-независимые коды закрывающегося именованного канала Windows:
    // ERROR_NO_DATA (232, «Идет закрытие канала») и ERROR_BROKEN_PIPE (109).
    private const int ErrorNoDataHResult = unchecked((int)0x800700E8);
    private const int ErrorBrokenPipeHResult = unchecked((int)0x8007006D);

    // Те же ситуации фразами: HResult приходит не всегда (Linux-раннер, обёрнутые исключения),
    // а формулировка зависит от языка системы — держим и русскую, и английские.
    private static readonly string[] PipePhrases =
    [
        "закрытие канала",
        "pipe is being closed",
        "pipe has been ended",
        "broken pipe",
        "pipe is broken",
    ];

    // Текст для ленты по пойманному исключению хода. Разворачиваем обёртки
    // (AggregateException/TargetInvocation), чтобы не пропустить IOException внутри.
    public static string ForException(Exception? ex)
    {
        foreach (var inner in Unwrap(ex))
        {
            if (inner is IOException io && LooksLikePipeClosing(io))
                return PipeClosing;
            // Отказ устройства локального проекта («… не в сети — сообщение не взято в работу.») — текст уже
            // человеческий и единственный, по которому понятно, что включить
            if (inner is Execution.DeviceExecRefusedException refused)
                return refused.Message;
            if (inner is ChildRouteRefusedException childRefused)
                return childRefused.Message;
            // Мёртвый маршрут подписки (SUB-2KEY): текст отказа уже человеческий — как у
            // ChildRouteRefusedException, несёт ключ записи в момент броска
            if (inner is SubscriptionRouteRefusedException subRefused)
                return subRefused.Message;
            // Ненаведённый провайдер — текст уже человеческий: «Провайдер … не настроен: задай …»
            if (inner is ProviderNotConfiguredException notConfigured)
                return notConfigured.Message;
        }
        return Generic;
    }

    // Текст для ленты по сырому тексту ошибки CLI. null — формулировки нет: вызывающий
    // оставляет сырой текст видимым (лучше непонятный, но настоящий текст, чем выдуманный).
    // CLI не нашёл разговор для --resume там, где запущен: транскрипт убрала плановая уборка
    // CLI или он живёт на другой машине (у локального проекта — только на его устройстве,
    // ADR-016). Сервер --resume не снимает и чат с чистого листа молча не начинает: решение
    // о потере контекста — за человеком. Смена модели не лечит — resume тот же.
    public const string ResumeTranscriptMissing =
        "Память этого разговора не найдена там, где запускается модель — ход не выполнен.\n\n"
        + "Транскрипт CLI удалён или остался на другой машине (у локального проекта он живёт только на его устройстве). "
        + "Продолжить с прежним контекстом нельзя — начните новый чат.";

    // Ход не обслужит ни один маршрут подписки (SUB-2KEY, обязательный пункт 2 ревью
    // b5ef6e28): OAuth-маршрут записи исчерпан/негоден, резервного API-ключа нет или он тоже
    // недоступен. Раньше в этом случае env подписки просто не накладывался — CLI стартовал
    // с учёткой хоста (~/.claude/.credentials.json) и ход уходил чужой квотой. Теперь —
    // явный отказ запуска, формулировка живёт здесь (по образцу LocalProjectsNeedSetupToken:
    // без «смените модель» — смена модели тут не лечит мёртвый маршрут).
    public static string SubscriptionRouteDead(string subKey) =>
        $"Ход не запущен: подписка «{subKey}» не может его обслужить — OAuth-маршрут недоступен, "
        + "резервного API-ключа нет или он тоже недоступен.\n\n"
        + "Дождитесь сброса окна лимита, пополните API-баланс или обновите токен подписки "
        + "в настройках пула. Ход по учётке сервера не уходит — это не сбой модели, повтор без "
        + "починки маршрута повторит отказ.";

    // Маркер отказа CLI «разговор для --resume не найден»: «No conversation found with session ID: <id>».
    // Приходит двумя каналами: в result.errors (subtype error_during_execution — разбирает
    // ForResultErrors ниже) и в stderr при выходе с exit=1 до первого события (сырой текст
    // разбирает TurnErrorClassifier — подпись маркера одна на оба канала).
    public const string NoConversationMarker = "No conversation found with session ID";

    // Человеческий текст по списку result.errors CLI (subtype error_during_execution): null —
    // среди ошибок нет распознанной, показывать как есть
    public static string? ForResultErrors(IEnumerable<string> errors) =>
        errors.Any(e => e.Contains(NoConversationMarker, StringComparison.OrdinalIgnoreCase))
            ? ResumeTranscriptMissing
            : null;

    // Человеческий текст по сырому тексту ошибки CLI. providerIsLocal — провайдер попытки IsLocal
    // (ставит ClaudeSession по EffectiveModel реестра): у локального провайдера 502 «Upstream
    // недоступен: Connection refused» шлюза продукта (ход через /gw при учёте LocalModelStats) —
    // это «движок не запущен», а не перегрузка. Развилка по провайдеру — только здесь, на уровне
    // человеческого текста: классификатор фолбэка (TurnErrorClassifier) остаётся на сыром тексте.
    public static string? ForCliError(string? raw, bool providerIsLocal = false)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        if (providerIsLocal && LooksLocalEngineDown(raw)) return LocalModelDown;
        if (raw.Contains("overload", StringComparison.OrdinalIgnoreCase)) return Overloaded;
        foreach (var phrase in ServerErrorPhrases)
            if (raw.Contains(phrase, StringComparison.OrdinalIgnoreCase)) return Overloaded;
        // Код 5xx в тексте («API Error: 529 …»): 529 у Anthropic — та же перегрузка.
        return HttpServerErrorCode.IsMatch(raw) ? Overloaded : null;
    }

    // Признак отказа соединения к локальному движку в сыром тексте CLI. Наш собственный текст
    // шлюза «Upstream недоступен: …» (LlmGatewayEndpoints) — самый узкий маркер; 5xx-код с
    // контекстом — запасной (CLI кладёт «API Error: <код>» в текст); фразы соединения —
    // «Connection refused» (сообщение .NET HttpRequestException на мёртвом порту) и Node-код
    // ECONNREFUSED. Повторяет паритет «статус ↔ текст» классификатора: CLI часто кладёт код
    // в текст при пустом api_error_status.
    private static readonly string[] LocalDownPhrases = ["connection refused", "econnrefused"];

    private static bool LooksLocalEngineDown(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return false;
        var refused = raw.Contains(LocalDownPhrases[0], StringComparison.OrdinalIgnoreCase)
            || raw.Contains(LocalDownPhrases[1], StringComparison.OrdinalIgnoreCase);
        if (!refused) return false;
        return HttpServerErrorCode.IsMatch(raw)
            || raw.Contains("upstream недоступен", StringComparison.OrdinalIgnoreCase);
    }

    // Канонические reason phrases 5xx — по образцу TurnErrorClassifier.ProviderErrorPhrases
    private static readonly string[] ServerErrorPhrases =
    [
        "internal server error",
        "bad gateway",
        "service unavailable",
        "gateway timeout",
    ];

    // Код 5xx отдельным числом, но только с контекстом кода: «API Error: 529», «status 503»,
    // «HTTP 500», «(503)», «Error 500:». Без контекста ловило «line 512», «took 503 ms»,
    // «port 500» — и человек видел «модель перегружена» на содержательной ошибке. Паритет с
    // TurnErrorClassifier.ProviderErrorHttpCode (та же регулярка, тот же гейт).
    private static readonly Regex HttpServerErrorCode =
        new(@"(?i)(?:API Error:|status|HTTP|\(|Error )\s*(?<!\d)5\d{2}(?!\d)", RegexOptions.Compiled);

    private static bool LooksLikePipeClosing(IOException io)
    {
        if (io.HResult is ErrorNoDataHResult or ErrorBrokenPipeHResult) return true;
        foreach (var phrase in PipePhrases)
            if (io.Message.Contains(phrase, StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }

    // Само исключение плюс его вложенные (включая ветки AggregateException)
    private static IEnumerable<Exception> Unwrap(Exception? ex)
    {
        while (ex is not null)
        {
            yield return ex;
            if (ex is AggregateException agg)
            {
                foreach (var branch in agg.InnerExceptions)
                    foreach (var nested in Unwrap(branch))
                        yield return nested;
                yield break;
            }
            ex = ex.InnerException;
        }
    }
}
