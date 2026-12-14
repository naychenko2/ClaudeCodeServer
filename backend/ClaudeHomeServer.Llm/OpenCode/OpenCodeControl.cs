using System.Net;
using System.Text.Json;
using ClaudeHomeServer.Services.Llm;

namespace ClaudeHomeServer.Services.Llm.OpenCode;

// =================================================================================================
// Контрольная плоскость CCS↔OpenCode V2 (шаг H4B, эпик c4946503, задача 98e7b5b5).
//
// Все операции Control-плоскости адресуются родной сессии OpenCode и сверены с OpenAPI тега
// v2.5.1 (packages/protocol/openapi.json; маршруты — OpenCodeContract):
//  • права: POST /api/session/{sid}/permission/{requestID}/reply {decision} — Permission.Reply
//    тега допускает once|always|reject. Инвариант карточки: В ТАГ уходят ТОЛЬКО once/reject.
//    «always» тега сохраняются в saved-правах проекта (permission-core.ts:427-433) — это
//    бессрочное делегирование движку; решения «всегда» остаются в CCS (TurnProcessHost пишет
//    AutoAllowTools сессии, TurnProcessHost.cs:935-943), а тегу посылается ОДНОВРЕМЕННОЕ
//    разрешение. Отправка «always» в тег — дефект, контрольная плоскость его не допустит.
//  • формы (вопросы): POST /form/{formID}/reply {answer} — ответ; DELETE /form/{formID}?message= —
//    отмена (protocol-groups-session.ts:899-927). Ответ и отмена — РАЗДЕЛЬНЫЕ операции:
//    смешение «отменить = ответить пустым» не допускается.
//  • остановка: POST /interrupt БЕЗ query resume. resume=true возобновил бы отложенные steer-
//    элементы и control-хвост (openapi.json: «With resume=true it continues with pending steer
//    items...») — «Стоп» CCS гасит ход, а не продолжает его хвостом.
//  • switchModel: POST /model {model: Model.Ref{id, providerID}}. Провайдер пилота фиксирован
//    (ccs-gw): модель с чужим префиксом провайдера — отказ ДО отправки (тихой подмены провайдера
//    нет — инвариант H2C).
//  • steer/queue: POST /prompt {id, text, resume:false, delivery:"steer"|"queue"} — inbox-доставка
//    (openapi.json PromptInput: resume=false «adds the message to the inbox without starting the
//    agent»; delivery steer — до следующего вызова модели, в т.ч. посреди работы).
//  • сжатие: POST /compact {id, delivery} — control-элемент inbox с wake исполнения
//    (core-session.ts:282-303): работает и из простоя (движок разбужен).
//  • сверка постановки (RecoveryRace): GET /message/{messageID} — 200 есть ПОЛОЖИТЕЛЬНОЕ
//    доказательство постановки; 404 — НЕ доказательство «не состоялась» (допущение, что
//    inbox-постановка с resume:false находится через этот endpoint, не сверено с тегом —
//    C-D-H4B), прочее/обрыв — сверка недоступна. HTTP-подтверждение действия НЕ доказывает
//    попадания в модель; доказательство — факт в журнале/истории сессии.
//
// Коды ответов (тег): 204/2xx — успех; 404 — сущность не висит (запрос прав уже урегулирован,
// формы нет, сессии нет) — для ответов это «просроченный ответ» (ноль действий, не ошибка);
// 409 — конфликт id (старая попытка/чужой тип) — явный отказ; 4xx прочие — явный отказ;
// 5xx/сеть — исход НЕИЗВЕСТЕН (вызывающий сверяется по истории; повтор действия запрещён).
// =================================================================================================

// Исход постановки POST /prompt (или inbox-постановки): принят сервером / отклонён явно /
// неизвестен (5xx или обрыв — действие могло состояться, нужна сверка по сохранённому ID).
public enum OpenCodePromptSubmit { Accepted, Refused, Unknown }

// Сессии больше нет на сервере (404 SessionNotFoundError): восстановление её НЕ создаёт
// (инвариант c2: 404/чужой ID не создаёт сессию) — вызывающий отвечает честной остановкой.
// detail — пояснение отказа в текст карточки (блокер C-D-H5B-1: на resume-пути 404 после
// рестарта сообщает, что привязка сброшена и следующий ход начнёт НОВУЮ сессию движка).
public sealed class OpenCodeSessionGoneException(string sessionId, string? detail = null)
    : InvalidOperationException($"Сессия OpenCode {sessionId} не найдена на сервере (404).{detail}")
{
    public string SessionId { get; } = sessionId;
}

public sealed class OpenCodeControl
{
    private readonly OpenCodeProcess _process;
    private readonly string _sessionId;

    public OpenCodeControl(OpenCodeProcess process, string sessionId)
    {
        ArgumentNullException.ThrowIfNull(process);
        ArgumentException.ThrowIfNullOrEmpty(sessionId);
        _process = process;
        _sessionId = sessionId;
    }

    public string SessionId => _sessionId;

    // ─── Права (once/reject; always — в CCS) ────────────────────────────────────────────────

    // Ответ на pending-запрос прав. decision — ТОЛЬКО once|reject (инвариант H4B): маппинг
    // «всегда» делает вызывающий (CCS), тегу посылается однократность. false — запрос уже не
    // висит (404): просроченный ответ, ноль действий. Бросок — явный отказ (5xx/сеть/409).
    public async Task<bool> ReplyPermissionAsync(string requestId, string decision, CancellationToken ct = default)
    {
        if (decision is not ("once" or "reject"))
            throw new ArgumentException(
                $"В тег OpenCode уходят только once/reject (решение «всегда» — в CCS): {decision}.",
                nameof(decision));
        var body = new Dictionary<string, object?> { ["decision"] = decision };
        using var response = await _process.SendAsync(
            HttpMethod.Post, OpenCodeContract.PermissionReplyPath(_sessionId, requestId), body, ct)
            .ConfigureAwait(false);
        if (response.StatusCode == HttpStatusCode.NotFound) return false;
        EnsureOk(response, OpenCodeContract.PermissionReplyPath(_sessionId, requestId));
        return true;
    }

    // ─── Формы (вопрос: ответ и отмена — раздельные операции) ──────────────────────────────

    // Ответ на pending-форму: answerJson — карта fieldKey → значение (Form.Answer тега:
    // string|number|boolean|string[]); принимается и «голая» карта, и обёртка {"answers": {...}}
    // (формат заявки TurnProcessHost.AnswerQuestion). 404/409 — форма уже урегулирована
    // (просроченный ответ): ноль действий, false. 400 (FormInvalidAnswerError) — явный отказ.
    public async Task<bool> ReplyFormAsync(string formId, string answerJson, CancellationToken ct = default)
    {
        var answer = ExtractFormAnswer(answerJson);
        var body = new Dictionary<string, object?> { ["answer"] = answer };
        using var response = await _process.SendAsync(
            HttpMethod.Post, OpenCodeContract.FormReplyPath(_sessionId, formId), body, ct)
            .ConfigureAwait(false);
        if (response.StatusCode is HttpStatusCode.NotFound or HttpStatusCode.Conflict) return false;
        EnsureOk(response, OpenCodeContract.FormReplyPath(_sessionId, formId));
        return true;
    }

    // Отмена формы (вопрос не остался без ответа намеренно): DELETE /form/{formID}?message=.
    // Вызывающий — гашение pending-форм при остановке хода (OpenCodeSession.Interrupt).
    public async Task<bool> CancelFormAsync(string formId, string? reason, CancellationToken ct = default)
    {
        using var response = await _process.SendAsync(
            HttpMethod.Delete, OpenCodeContract.FormCancelPath(_sessionId, formId, reason), null, ct)
            .ConfigureAwait(false);
        if (response.StatusCode is HttpStatusCode.NotFound or HttpStatusCode.Conflict) return false;
        EnsureOk(response, OpenCodeContract.FormCancelPath(_sessionId, formId, reason));
        return true;
    }

    // ─── switchModel ────────────────────────────────────────────────────────────────────────

    // Смена модели сессии (POST /model, Model.Ref). Формат входа — «provider/model» или «model»
    // (умолчание — провайдер пилота ccs-gw). Чужой префикс провайдера — отказ ДО отправки.
    public async Task<bool> SwitchModelAsync(string model, CancellationToken ct = default)
    {
        var (providerId, modelId) = ParseModelRef(model);
        var body = new Dictionary<string, object?>
        {
            ["model"] = new Dictionary<string, string> { ["id"] = modelId, ["providerID"] = providerId },
        };
        using var response = await _process.SendAsync(
            HttpMethod.Post, OpenCodeContract.SessionModelPath(_sessionId), body, ct)
            .ConfigureAwait(false);
        if (response.StatusCode == HttpStatusCode.NotFound) return false;
        EnsureOk(response, OpenCodeContract.SessionModelPath(_sessionId));
        return true;
    }

    // Разбор «provider/model»: чужой провайдер — явный отказ (подмена провайдера пилота
    // недопустима: учётные данные даёт только шлюз /gw под ключом ccs-gw).
    internal static (string ProviderId, string ModelId) ParseModelRef(string model)
    {
        if (string.IsNullOrWhiteSpace(model))
            throw new ArgumentException("Модель пуста: switchModel требует явную модель.", nameof(model));
        var slash = model.IndexOf('/');
        if (slash < 0) return (OpenCodeContract.ProviderKey, model);
        var providerId = model[..slash];
        var modelId = model[(slash + 1)..];
        if (!string.Equals(providerId, OpenCodeContract.ProviderKey, StringComparison.Ordinal))
            throw new InvalidOperationException(
                $"Модель «{model}» указывает на чужого провайдера «{providerId}»: пилот работает только через "
                + $"шлюз /gw (провайдер «{OpenCodeContract.ProviderKey}»), тихая смена провайдера недопустима.");
        if (string.IsNullOrWhiteSpace(modelId))
            throw new ArgumentException($"Модель «{model}» без id модели.", nameof(model));
        return (providerId, modelId);
    }

    // ─── Остановка (без resume) ─────────────────────────────────────────────────────────────

    // POST /interrupt без query-параметров: инвариант H4B — БЕЗ resume=true (возобновление
    // steer-хвоста «Стопом» не называется). Возвращает interrupted из ответа тега (что ход
    // действительно шёл) — для журнала; терминал хода приходит потоком событий.
    public async Task<bool> InterruptAsync(CancellationToken ct = default)
    {
        using var response = await _process.SendAsync(
            HttpMethod.Post, OpenCodeContract.SessionInterruptPath(_sessionId), null, ct)
            .ConfigureAwait(false);
        if (response.StatusCode == HttpStatusCode.NotFound) return false;
        EnsureOk(response, OpenCodeContract.SessionInterruptPath(_sessionId));
        var text = await response.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        try
        {
            using var doc = JsonDocument.Parse(text);
            return doc.RootElement.ValueKind == JsonValueKind.Object
                && doc.RootElement.TryGetProperty("interrupted", out var el)
                && el.ValueKind == JsonValueKind.True;
        }
        catch (JsonException) { return false; }
    }

    // ─── Steer/queue (inbox-постановка) ─────────────────────────────────────────────────────

    // Уточнение/очередь через inbox: POST /prompt {id, text, resume:false, delivery}.
    // Accepted — элемент принят сервером ИЛИ неизвестный исход, по которому сверка по ID
    // дала ПОЛОЖИТЕЛЬНОЕ доказательство (200 — постановка находится по сохранённому ID;
    // ключ идемпотентности id: повтор с тем же id безопасен по тегу, но вызывающий не
    // дублирует действие — см. SubmitPromptAsync/MessageExistsAsync).
    // WriteFailed — явный отказ (404 сессии нет, 409 id занят чужим типом — старая попытка):
    // действие заведомо не состоялось, прежний путь вызывающего безопасен.
    // Unconfirmed (блокер C-D-H4B) — исход постановки НЕ доказан: 404 сверки — не доказательство
    // «не состоялась» (допущение, что inbox-постановка с resume:false находится через
    // GET /message/{id}, не сверено с реальным тегом v2.5.1 — исходника тега в дереве нет,
    // стенд H6M заблокирован; при неверном допущении ложный 404 означал бы WriteFailed и
    // очередь потребителя — двойную доставку: steer дошёл до текущего прогона, а очередь
    // стала бы ходом следующего), и недоступная сверка (сервер не ответил и на GET истории)
    // — не доказательство доставки. Потребитель (TurnIntake.TrySteerIntakeAsync) при
    // Unconfirmed НЕ ставит текст в очередь: ноль авто-повторов, исход явится отправителю.
    // Блокер C-H4B-3: Refused и Unknown БОЛЬШЕ не сливаются в WriteFailed без сверки.
    public async Task<SteerOutcome> SteerAsync(string text, string tagMessageId, string delivery,
        CancellationToken ct = default)
    {
        var body = new Dictionary<string, object?>
        {
            ["id"] = tagMessageId,
            ["text"] = text,
            ["resume"] = false,
            ["delivery"] = delivery,
        };
        var promptPath = $"{OpenCodeContract.SessionsPath}/{_sessionId}/prompt";
        var submit = await SubmitPromptAsync(promptPath, body, ct).ConfigureAwait(false);
        if (submit == OpenCodePromptSubmit.Accepted) return SteerOutcome.Accepted;
        // Явный отказ (4xx): действие заведомо не состоялось — вызывающий может безопасно
        // вести текст прежним путём (не TurnEnded: ход мог быть жив — контракт DIM-умолчания).
        if (submit == OpenCodePromptSubmit.Refused) return SteerOutcome.WriteFailed;
        // Unknown (5xx/обрыв): действие МОГЛО состояться — повтор запрещён, нужна сверка
        // по сохранённому ID (RecoveryRace: HTTP-подтверждение не доказательство, но и
        // повтор — нет; доказательство — сам факт в истории сессии).
        var exists = await MessageExistsAsync(tagMessageId, ct).ConfigureAwait(false);
        // Положительное доказательство (200 — постановка находится по ID): доставка состоялась.
        if (exists == true) return SteerOutcome.Accepted;
        // Блокер C-D-H4B: 404 (exists == false) — НЕ доказательство «не состоялась»: допущение,
        // что inbox-постановка с resume:false находится через GET /message/{id}, не сверено с
        // реальным тегом v2.5.1 (исходника тега в дереве нет, стенд H6M заблокирован) — при
        // неверном допущении inbox-элемент не находится, и ложный 404 означал бы WriteFailed
        // и очередь потребителя — двойную доставку (steer дошёл до текущего прогона, а очередь
        // стала бы ходом следующего). Та же неопределённость и у недоступной сверки (null:
        // сервер не ответил и на GET истории). Вывод «не состоялась» из непроверенного канала
        // не делается: Unconfirmed — ноль авто-повторов, потребитель не ставит текст в очередь
        // и являет исход отправителю.
        return SteerOutcome.Unconfirmed;
    }

    // ─── Сжатие ─────────────────────────────────────────────────────────────────────────────

    // POST /compact {id, delivery:"steer"}: control-элемент inbox, движок будится (wake) —
    // сжатие работает и из простоя. id — ключ идемпотентности тега (повтор не плодит сжатий).
    public async Task CompactAsync(string tagMessageId, CancellationToken ct = default)
    {
        var body = new Dictionary<string, object?>
        {
            ["id"] = tagMessageId,
            ["delivery"] = "steer",
        };
        var submit = await SubmitPromptAsync(OpenCodeContract.SessionCompactPath(_sessionId), body, ct)
            .ConfigureAwait(false);
        if (submit == OpenCodePromptSubmit.Accepted) return;
        throw new InvalidOperationException(
            submit == OpenCodePromptSubmit.Refused
                ? "Сервер OpenCode отклонил сжатие сессии (4xx)."
                : "Исход сжатия неизвестен (5xx/обрыв): повтор без сверки запрещён — сжатие не подтверждено.");
    }

    // ─── Постановка хода (RecoveryRace: ноль повторов при неизвестном исходе) ───────────────

    // POST /prompt (или compact) с классификацией исхода: 2xx — принят; 4xx — явный отказ
    // (действие не состоялось); 5xx/обрыв — Unknown (действие могло состояться: повтор запрещён,
    // нужна сверка по сохранённому ID через MessageExistsAsync).
    public async Task<OpenCodePromptSubmit> SubmitPromptAsync(string path, object body, CancellationToken ct = default)
    {
        try
        {
            using var response = await _process.SendAsync(HttpMethod.Post, path, body, ct)
                .ConfigureAwait(false);
            if (response.IsSuccessStatusCode) return OpenCodePromptSubmit.Accepted;
            var status = (int)response.StatusCode;
            return status is >= 400 and < 500 ? OpenCodePromptSubmit.Refused : OpenCodePromptSubmit.Unknown;
        }
        catch (Exception)
        {
            // Обрыв/тайм-аут после отправки: сервер МЁГ выполнить действие — исход неизвестен.
            return OpenCodePromptSubmit.Unknown;
        }
    }

    // Сверка постановки по сохранённому ID: 200 — сообщение в истории (постановка состоялась),
    // 404 — не найдено, прочее/обрыв — null (неопределённость). Потребители отвечают по-разному
    // (двухпотребительская семантика, C-D-H4B-3): MAIN-путь (постановка хода OpenCodeSession)
    // на 404/null отвечает явной остановкой, а не повтором действия; steer-потребитель (SteerAsync
    // ниже) — на 404 И null одинаково Unconfirmed: 404 по каналу, не сверенному с тегом, —
    // не доказательство «не состоялась» (блокер C-D-H4B), ноль авто-повторов.
    public async Task<bool?> MessageExistsAsync(string tagMessageId, CancellationToken ct = default)
    {
        try
        {
            using var response = await _process.SendAsync(
                HttpMethod.Get, OpenCodeContract.SessionMessageByIdPath(_sessionId, tagMessageId), null, ct)
                .ConfigureAwait(false);
            if (response.StatusCode == HttpStatusCode.OK) return true;
            if (response.StatusCode == HttpStatusCode.NotFound) return false;
            return null;
        }
        catch (Exception) { return null; }
    }

    // Сверка существования родной сессии на сервере (resume-путь, D-H5B-2 ремонт
    // блокера C-H5B-2): GET /api/session/{sid} («Get session» тега). true — сессия есть
    // (восстановление, IsResume:true); false — ТОЛЬКО 404 SessionNotFoundError: движок
    // сессию не знает (рестарт/сброс состояния сервера) — восстановление ОТКАЗЫВАЕТ и
    // НОВОЙ сессии не создаёт (note §5.8: молчаливая подмена контекста новой сессией —
    // дефект); любой ДРУГОЙ не-2xx (5xx/401/400) или обрыв — null (сверка недоступна —
    // fail-closed отказ, не создание) и НЕ false: false означало бы для вызывающего
    // «сессия не найдена (404)» — при 5xx это сбросила бы привязку к живой сессии
    // (блокер C-D-H5B-3, fail-open молчаливой подмены контекста).
    public async Task<bool?> SessionExistsAsync(CancellationToken ct = default)
    {
        try
        {
            using var response = await _process.SendAsync(
                HttpMethod.Get, OpenCodeContract.SessionPath(_sessionId), null, ct)
                .ConfigureAwait(false);
            if (response.StatusCode == HttpStatusCode.NotFound) return false;
            if (!response.IsSuccessStatusCode) return null;
            return true;
        }
        catch (Exception) { return null; }
    }

    // ─── Pending-списки (перелист после разрыва: permission/form ЭФЕМЕРНЫ и из durable-журнала
    //     не восстанавливаются — их источник правды только эти списки) ───────────────────────

    // 404 → OpenCodeSessionGoneException (сессия утрачена — восстановление НЕ создаёт её);
    // 200 → {data:[Permission.Request]}; прочее/обрыв → null (неопределённость).
    public async Task<JsonDocument?> ListPendingPermissionsAsync(CancellationToken ct = default)
    {
        var path = OpenCodeContract.SessionPermissionsPath(_sessionId);
        return await GetListAsync(path, ct).ConfigureAwait(false);
    }

    public async Task<JsonDocument?> ListPendingFormsAsync(CancellationToken ct = default)
    {
        var path = OpenCodeContract.SessionFormsPath(_sessionId);
        return await GetListAsync(path, ct).ConfigureAwait(false);
    }

    private async Task<JsonDocument?> GetListAsync(string path, CancellationToken ct)
    {
        try
        {
            var response = await _process.SendAsync(HttpMethod.Get, path, null, ct).ConfigureAwait(false);
            if (response.StatusCode == HttpStatusCode.NotFound)
                throw new OpenCodeSessionGoneException(_sessionId);
            if (!response.IsSuccessStatusCode) { response.Dispose(); return null; }
            var text = await response.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
            response.Dispose();
            return JsonDocument.Parse(text);
        }
        catch (OpenCodeSessionGoneException) { throw; }
        catch (Exception) { return null; }
    }

    // Тело Form.Answer из заявки ответа: обёртка {"answers": {...}} (формат TurnProcessHost)
    // или голая карта fieldKey → value. Карта значений — только скаляры/массив строк (Form.Value
    // тега); не-объект — явный отказ (молчаливой подмены пустым ответом нет).
    internal static JsonElement ExtractFormAnswer(string answerJson)
    {
        if (string.IsNullOrWhiteSpace(answerJson))
            throw new ArgumentException("Ответ на форму пуст: Form.Answer требует карту ответов.", nameof(answerJson));
        JsonDocument doc;
        try { doc = JsonDocument.Parse(answerJson); }
        catch (JsonException ex) { throw new ArgumentException("Ответ на форму не распарсился как JSON: " + ex.Message); }
        using (doc)
        {
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
                throw new ArgumentException("Ответ на форму — не объект (Form.Answer: карта fieldKey → значение).");
            if (root.TryGetProperty("answers", out var answers)
                && answers.ValueKind == JsonValueKind.Object)
                return answers.Clone();
            return root.Clone();
        }
    }

    private static void EnsureOk(HttpResponseMessage response, string path)
    {
        if (response.StatusCode == HttpStatusCode.Unauthorized)
            throw new OpenCodeServerRefusedException(
                "Сервер OpenCode не принял пароль scope'а при операции управления — отказ.");
        if (!response.IsSuccessStatusCode)
            throw new InvalidOperationException(
                $"Сервер OpenCode ответил HTTP {(int)response.StatusCode} на запрос {path}.");
    }
}