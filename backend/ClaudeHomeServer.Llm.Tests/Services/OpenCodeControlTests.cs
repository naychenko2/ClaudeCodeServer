using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Gateway;
using ClaudeHomeServer.Services.Llm.OpenCode;
using ClaudeHomeServer.Services.Turn;
using ClaudeHomeServer.Tests.Services.Gateway;
using FluentAssertions;
using Microsoft.AspNetCore.Builder;
using Microsoft.Extensions.Logging;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// =================================================================================================
// Пилот OpenCode V2, шаг H4B (эпик c4946503, задача 98e7b5b5): права, формы и восстановление.
//
// Двойник — FakeOpenCodeControlServer (Kestrel на loopback): полная контрольная плоскость тега
// v2.5.1, сверенная с OpenAPI: права (pending-список + reply), формы (list + reply + cancel),
// switchModel, interrupt (с записью query — инвариант «без resume=true»), inbox-постановки
// (prompt resume:false + delivery), compact, история (message list/get), durable-журнал сессии
// (/api/experimental/session/{sid}/log?after= — восстановление разрыва), SSE /api/event.
// Двойник ВЕРИФИЦИРУЕТ форму запросов так же, как тег: id сессии — паттерн «^ses», id
// сообщения — «^msg_» (openapi.json Session.ID/Session.Message.ID): нарушение паттерна — 400.
//
// Классы:
//  • OpenCodeControlTests — контрольная плоскость (c1): согласие один раз → одно действие;
//    отказ/просрочка/чужой вызов → ноль; вопрос и отмена раздельны; остановка в трёх фазах §5
//    (генерация, инструмент, ожидание разрешения) без resume=true; switchModel; steer/queue;
//    неподдерживаемое отключено с доказательством (c3).
//  • OpenCodeControlRecoveryTests — восстановление (c2/c3): разрыв → durable-журнал?after
//    восполняет пропущенное без дублей; 404 и чужой sessionID не создают сессию; сжатие с
//    контрольными фактами и парой вызов/результат, модель — сверка с журналом, effort — явный
//    отказ; RecoveryRace: неизвестный исход постановки — ноль повторов, сверка по ID.
// =================================================================================================

[Collection(TestCollections.OpenCodePilot)]
public sealed class OpenCodeControlTests : IAsyncLifetime
{
    // ─── Двойник контрольной плоскости OpenCode V2 (тег v2.5.1) ─────────────────────────────

    internal sealed class FakeOpenCodeControlServer : IAsyncDisposable
    {
        private readonly WebApplication _app;
        private readonly ConcurrentDictionary<Guid, Channel<string>> _streams = new();
        private readonly ConcurrentDictionary<string, SessionState> _sessions = new(StringComparer.Ordinal);

        public string BaseUrl { get; }

        // Записи пришедших запросов (что именно контрольная плоскость отправляет тегу).
        public readonly ConcurrentQueue<PromptRecord> Prompts = new();
        public readonly ConcurrentQueue<(string Sid, string Query)> Interrupts = new();
        public readonly ConcurrentQueue<(string Sid, string ModelId, string? ProviderId)> ModelSwitches = new();
        public readonly ConcurrentQueue<(string Sid, string Id, string? Delivery)> Compacts = new();
        public readonly ConcurrentQueue<(string Sid, string RequestId, string Decision)> PermissionReplies = new();
        public readonly ConcurrentQueue<(string Sid, string FormId, string AnswerJson)> FormAnswers = new();
        public readonly ConcurrentQueue<(string Sid, string FormId, string? Reason)> FormCancels = new();
        public readonly ConcurrentQueue<string> MessageGets = new();
        public int ExecutedOnceActions;
        public int TotalRequests;
        public int ActiveConnections;
        public readonly List<string> CreatedSessionIds = [];

        // Режимы сбоев (сценарии RecoveryRace и «сессия потеряна»): запись тестом
        // предшествует HTTP-вызову, видимость обработчику обеспечивает сам запрос.
        public PromptFailMode PromptFail = PromptFailMode.Ok;
        // Заморозка ответа POST /session/{id}/prompt (тест п.6 вердикта RP-2B): если
        // задан — обработчик замирает ПОСЛЕ записи запроса (тест дождётся Prompts)
        // и ДО классификации исхода. Тест замораживает постановку на время смерти пары,
        // затем снимает заморозку. По умолчанию null — поведение остальных тестов не
        // меняется (дополнительный кнот, H4B-тесты его не ставят).
        public volatile TaskCompletionSource? PromptGate;
        public volatile bool MessageGetBreak;
        public volatile bool SessionGone;
        // Режим сбоя сверки существования (блокер C-D-H5B-3): 5xx на GET /api/session/{id} —
        // сверка НЕДОСТУПНА (сессия может быть жива): вызывающий обязан отвечать fail-closed
        // (null), а не читать 5xx как 404 «сессия не найдена» со сбросом привязки.
        public volatile bool SessionGetFail500;
        // Режим сбоя создания родной сессии (блокер C-D2-H5B): не-2xx (Fail500) или обрыв
        // соединения (Break) на POST /api/session. Запрос доходит до сервера — дерево процесса
        // к этому моменту уже живо (адаптер в ветке создания), поэтому StartAsync обязан
        // погасить дерево до throw (ноль сирот). Отказ — ДО записи сессии: CreatedSessionIds
        // не пополняется.
        public volatile SessionCreateFailMode SessionCreateFail = SessionCreateFailMode.Ok;
        // События «на время обрыва»: пишутся в журнал, но НЕ рассылаются в живой поток (поток
        // тега volatile: события на время обрыва теряются — восполнение через журнал, H4B).
        public volatile bool SilentDurable;

        // Режимы сбоя ответов на права/формы (тесты C-H4B-1/2): 5xx до обработки — claim
        // адаптера должен сниматься, повтор с валидным решением доходит до тега.
        public volatile bool PermissionReplyFail;
        public volatile bool FormReplyFail;
        // Счётчики обращений (включая неуспешные): тест ждёт, пока первый POST состоится.
        public int PermissionReplyRequests;
        public int FormReplyRequests;

        // Шлюз чтения журнала (тест окна C-H4B-4): обработчик /log замирает ПОСЛЕ снятия
        // watermark-снимка и ДО записи кадров — тест пишет событие «в окне» (между
        // снимком и концом проигрыша) и сам управляет моментом завершения проигрыша.
        public volatile bool HoldLogSnapshot;
        public readonly ManualResetEventSlim LogSnapshotReached = new(false);
        public readonly ManualResetEventSlim LogSnapshotRelease = new(false);

        public enum PromptFailMode { Ok, Fail500AfterRecord, Fail500WithoutRecord }

        // Режим сбоя POST /api/session (блокер C-D2-H5B): Ok — штатно; Fail500 — сервер отвечает
        // 500; Break — соединение обрывается (адаптер видит сетевое исключение, не HTTP-код).
        public enum SessionCreateFailMode { Ok, Fail500, Break }

        internal sealed class SessionState
        {
            public long Seq;
            public readonly List<(long Seq, string Type, string DataJson)> Log = [];
            public readonly List<string> Messages = [];
            public readonly ConcurrentDictionary<string, JsonElement> PendingPermissions = new(StringComparer.Ordinal);
            public readonly ConcurrentDictionary<string, JsonElement> PendingForms = new(StringComparer.Ordinal);
            public string? Model;
        }

        private FakeOpenCodeControlServer(string baseUrl)
        {
            BaseUrl = baseUrl;
            _app = Build();
        }

        public static async Task<FakeOpenCodeControlServer> StartAsync()
        {
            var port = OpenCodeProcess.ReserveFreePort();
            var server = new FakeOpenCodeControlServer($"http://127.0.0.1:{port}");
            await server._app.StartAsync();
            return server;
        }

        public async ValueTask DisposeAsync()
        {
            BreakAllStreams();
            await _app.DisposeAsync();
        }

        private WebApplication Build()
        {
            var builder = WebApplication.CreateBuilder();
            // Двойник неуязвим к конфигурации хоста (урок H4A: appsettings из bin Main с
            // Windows-путями сертификатов ронял Kestrel под Production): источники снимаем,
            // адрес задаётся только UseUrls.
            builder.Configuration.Sources.Clear();
            builder.Configuration.AddInMemoryCollection(new Dictionary<string, string?>());
            builder.Logging.ClearProviders();
            builder.WebHost.UseUrls(BaseUrl);
            var app = builder.Build();

            // /api/info — открытая точка тега: версия/адреса (готовность адаптера, H4A).
            app.MapGet("/api/info", async context =>
            {
                await context.Response.WriteAsync(JsonSerializer.Serialize(new
                {
                    version = OpenCodeContract.ExpectedServerVersion,
                    pid = 4242,
                    urls = new[] { BaseUrl },
                    paths = new { tmp = Path.Combine(Path.GetTempPath(), "oc-control-tmp") },
                }));
            });

            // Остальной API — Basic-пароль scope'а (пароль генерирует адаптер: двойник
            // принимает ЛЮБОЙ Basic, как acceptAnyBasic-режим H4A-двойника).
            app.MapGet("/api/session", async context =>
            {
                Count();
                if (!AuthOk(context)) { context.Response.StatusCode = 401; return; }
                await context.Response.WriteAsync("{\"data\":[]}");
            });
            // Родная сессия как ресурс (GET /api/session/{sid} — «Get session» тега,
            // session.get /api/session/:sessionID): сверка существования для resume-пути
            // D-H5B-2. ЗНАЧИМОЕ отличие от State(sid) (GetOrAdd): незнакомый ID —
            // 404 SessionNotFoundError (движок сессию не знает), а не пустой 200.
            app.MapGet("/api/session/{id}", async context =>
            {
                Count();
                if (!AuthOk(context)) { context.Response.StatusCode = 401; return; }
                var sid = (string)context.Request.RouteValues["id"]!;
                // 5xx сверки существования: «сервер недоступен» — отдельное состояние
                // от 404 (блокер C-D-H5B-3), ставится тестом до HTTP-вызова.
                if (SessionGetFail500) { context.Response.StatusCode = 500; return; }
                if (SessionGone || !_sessions.TryGetValue(sid, out var st))
                {
                    WriteGone(context, sid);
                    return;
                }
                await context.Response.WriteAsync(
                    JsonSerializer.Serialize(new { data = new { id = sid, model = st.Model } }));
            });
            app.MapPost("/api/session", async context =>
            {
                Count();
                if (!AuthOk(context)) { context.Response.StatusCode = 401; return; }
                // Кнот C-D2-H5B: отказ создания — ДО записи сессии (CreatedSessionIds не
                // пополняется: движок POST не принял).
                if (SessionCreateFail == SessionCreateFailMode.Fail500)
                {
                    context.Response.StatusCode = 500;
                    return;
                }
                if (SessionCreateFail == SessionCreateFailMode.Break)
                {
                    // Обрыв: часть ответа отправлена, затем исключение при ЗАПУЩЕННОМ ответе —
                    // 500 выдать уже нечем, Kestrel рвёт соединение; адаптер видит сетевой
                    // сбой (преждевременный конец ответа), а не HTTP-код. Способ детерминирован
                    // в любой среде (исключение-middleware не спасает начавшийся ответ).
                    await context.Response.WriteAsync("{\"data\":", context.RequestAborted);
                    await context.Response.Body.FlushAsync(context.RequestAborted);
                    throw new IOException("Кнот разрыва двойника C-D2-H5B: ответ оборван");
                }
                using var body = JsonDocument.Parse(await ReadBodyAsync(context));
                var id = body.RootElement.ValueKind == JsonValueKind.Object
                    && body.RootElement.TryGetProperty("id", out var el)
                    && el.ValueKind == JsonValueKind.String ? el.GetString() : null;
                // Паттерн тега Session.ID «^ses»: голый Guid (формат H4A) тег отклоняет.
                if (id is null || !id.StartsWith(OpenCodeContract.SessionIdPrefix, StringComparison.Ordinal))
                {
                    context.Response.StatusCode = 400;
                    return;
                }
                lock (CreatedSessionIds) CreatedSessionIds.Add(id);
                var st = State(id);
                if (body.RootElement.TryGetProperty("model", out var m)
                    && m.ValueKind == JsonValueKind.Object
                    && m.TryGetProperty("id", out var mid)
                    && mid.ValueKind == JsonValueKind.String)
                    st.Model = mid.GetString();
                await context.Response.WriteAsync(JsonSerializer.Serialize(new { data = new { id } }));
            });

            // ─── Ход и inbox-постановки ───
            app.MapPost("/api/session/{id}/prompt", async context =>
            {
                Count();
                if (!AuthOk(context)) { context.Response.StatusCode = 401; return; }
                var sid = (string)context.Request.RouteValues["id"]!;
                using var body = JsonDocument.Parse(await ReadBodyAsync(context));
                var root = body.RootElement;
                var msgId = root.ValueKind == JsonValueKind.Object
                    && root.TryGetProperty("id", out var idEl)
                    && idEl.ValueKind == JsonValueKind.String ? idEl.GetString() : null;
                var text = root.ValueKind == JsonValueKind.Object
                    && root.TryGetProperty("text", out var t) ? t.GetString() : null;
                var resume = root.ValueKind == JsonValueKind.Object
                    && root.TryGetProperty("resume", out var r)
                    ? r.ValueKind == JsonValueKind.True : true;
                var delivery = root.ValueKind == JsonValueKind.Object
                    && root.TryGetProperty("delivery", out var d)
                    && d.ValueKind == JsonValueKind.String ? d.GetString() : null;
                if (SessionGone) { WriteGone(context, sid); return; }
                if (!_sessions.TryGetValue(sid, out var st)) { context.Response.StatusCode = 404; return; }
                // Паттерн тега Session.Message.ID «^msg_».
                if (msgId is null || !msgId.StartsWith(OpenCodeContract.MessageIdPrefix, StringComparison.Ordinal))
                {
                    context.Response.StatusCode = 400;
                    return;
                }
                Prompts.Enqueue(new PromptRecord(sid, msgId, text, resume, delivery));
                // Заморозка ответа (тест RP-2B п.6): запрос записан — ответ удерживается.
                if (PromptGate is not null) await PromptGate.Task;
                if (PromptFail == PromptFailMode.Fail500WithoutRecord)
                {
                    // Запрос дошёл, но действие НЕ записано (сценарий «не состоялась»).
                    context.Response.StatusCode = 500;
                    return;
                }
                if (!resume)
                {
                    // Inbox-постановка: durable session.inbox.enqueued — эхо для адаптера.
                    // Элемент inbox — сообщение сессии (сверка RecoveryRace/C-H4B-3):
                    // steer-постановка, записанная до сбоя ответа, находится по ID в
                    // истории — сверка MessageExistsAsync для steer работает так же.
                    // ДОПУЩЕНИЕ (inbox-постановка находится через GET /message/{id}) не
                    // сверено с реальным тегом v2.5.1 — исходника тега в дереве нет, стенд
                    // H6M заблокирован (п.2 вердикта C-D-H4B). Продакшен-семантика от него
                    // не зависит: негативная сторона сверки (404) — не вывод «не состоялась»
                    // (SteerOutcome.Unconfirmed), положительная (200) — доказательство.
                    lock (st.Messages)
                        st.Messages.Add(JsonSerializer.Serialize(new { id = msgId, sessionID = sid, type = "user", text }));
                    RecordDurableLocked(st, sid, OpenCodeContract.EvInboxEnqueued, new
                    {
                        inboxID = msgId,
                        sessionID = sid,
                        item = new { type = "user", payload = new { text = text ?? "" }, delivery = delivery ?? "steer" },
                    });
                }
                else
                {
                    lock (st.Messages)
                        st.Messages.Add(JsonSerializer.Serialize(new { id = msgId, sessionID = sid, type = "user", text }));
                }
                if (PromptFail == PromptFailMode.Fail500AfterRecord)
                {
                    // Действие состоялось (записано в историю), ответ потерян — RecoveryRace.
                    context.Response.StatusCode = 500;
                    return;
                }
                await context.Response.WriteAsync("{\"data\":{\"id\":\"ok\"}}");
            });

            // ─── Остановка (запись query — инвариант «без resume=true») ───
            app.MapPost("/api/session/{id}/interrupt", async context =>
            {
                Count();
                if (!AuthOk(context)) { context.Response.StatusCode = 401; return; }
                var sid = (string)context.Request.RouteValues["id"]!;
                Interrupts.Enqueue((sid, context.Request.QueryString.Value ?? string.Empty));
                if (SessionGone || !_sessions.ContainsKey(sid)) { context.Response.StatusCode = 404; return; }
                await context.Response.WriteAsync("{\"interrupted\":true}");
            });

            // ─── switchModel ───
            app.MapPost("/api/session/{id}/model", async context =>
            {
                Count();
                if (!AuthOk(context)) { context.Response.StatusCode = 401; return; }
                var sid = (string)context.Request.RouteValues["id"]!;
                using var body = JsonDocument.Parse(await ReadBodyAsync(context));
                var modelEl = body.RootElement.ValueKind == JsonValueKind.Object
                    && body.RootElement.TryGetProperty("model", out var m) ? m : default;
                var modelId = modelEl.ValueKind == JsonValueKind.Object
                    && modelEl.TryGetProperty("id", out var idEl) ? idEl.GetString() : null;
                var providerId = modelEl.ValueKind == JsonValueKind.Object
                    && modelEl.TryGetProperty("providerID", out var p) ? p.GetString() : null;
                if (SessionGone || !_sessions.TryGetValue(sid, out var st)) { context.Response.StatusCode = 404; return; }
                if (string.IsNullOrEmpty(modelId) || string.IsNullOrEmpty(providerId))
                {
                    context.Response.StatusCode = 400;
                    return;
                }
                var previous = st.Model;
                st.Model = modelId;
                ModelSwitches.Enqueue((sid, modelId, providerId));
                RecordDurableLocked(st, sid, OpenCodeContract.EvModelSelected, new
                {
                    sessionID = sid,
                    model = new { id = modelId, providerID = providerId },
                    previous = previous is null ? null : (object?)new { id = previous, providerID = providerId },
                });
                await context.Response.WriteAsync("{\"data\":{}}");
            });

            // ─── Сжатие ───
            app.MapPost("/api/session/{id}/compact", async context =>
            {
                Count();
                if (!AuthOk(context)) { context.Response.StatusCode = 401; return; }
                var sid = (string)context.Request.RouteValues["id"]!;
                using var body = JsonDocument.Parse(await ReadBodyAsync(context));
                var root = body.RootElement;
                var msgId = root.ValueKind == JsonValueKind.Object
                    && root.TryGetProperty("id", out var idEl)
                    && idEl.ValueKind == JsonValueKind.String ? idEl.GetString() : null;
                var delivery = root.ValueKind == JsonValueKind.Object
                    && root.TryGetProperty("delivery", out var d)
                    && d.ValueKind == JsonValueKind.String ? d.GetString() : null;
                if (SessionGone || !_sessions.TryGetValue(sid, out var st)) { context.Response.StatusCode = 404; return; }
                if (msgId is null || !msgId.StartsWith(OpenCodeContract.MessageIdPrefix, StringComparison.Ordinal))
                {
                    context.Response.StatusCode = 400;
                    return;
                }
                Compacts.Enqueue((sid, msgId, delivery));
                RecordDurableLocked(st, sid, OpenCodeContract.EvInboxEnqueued, new
                {
                    inboxID = msgId,
                    sessionID = sid,
                    item = new { type = "compaction", payload = new { }, delivery = delivery ?? "steer" },
                });
                await context.Response.WriteAsync("{\"data\":{\"id\":\"ok\"}}");
            });

            // ─── Права: pending-список и ответ ───
            app.MapGet("/api/session/{id}/permission", async context =>
            {
                Count();
                if (!AuthOk(context)) { context.Response.StatusCode = 401; return; }
                var sid = (string)context.Request.RouteValues["id"]!;
                if (SessionGone) { WriteGone(context, sid); return; }
                var data = State(sid).PendingPermissions.Values.ToList();
                await context.Response.WriteAsync(JsonSerializer.Serialize(new { data }));
            });
            app.MapPost("/api/session/{id}/permission/{requestId}/reply", async context =>
            {
                Count();
                if (!AuthOk(context)) { context.Response.StatusCode = 401; return; }
                var sid = (string)context.Request.RouteValues["id"]!;
                var requestId = (string)context.Request.RouteValues["requestId"]!;
                using var body = JsonDocument.Parse(await ReadBodyAsync(context));
                var decision = body.RootElement.ValueKind == JsonValueKind.Object
                    && body.RootElement.TryGetProperty("decision", out var d)
                    && d.ValueKind == JsonValueKind.String ? d.GetString() : null;
                if (SessionGone) { WriteGone(context, sid); return; }
                Interlocked.Increment(ref PermissionReplyRequests);
                // C-H4B-1 (тест): 5xx ответа на право — pending не трогает, claim
                // адаптера должен сниматься, повтор с валидным решением доходит.
                if (Volatile.Read(ref PermissionReplyFail)) { context.Response.StatusCode = 500; return; }
                // Тег: decision — Permission.Reply (once|always|reject); прочее — 400.
                if (decision is not ("once" or "always" or "reject")) { context.Response.StatusCode = 400; return; }
                if (!State(sid).PendingPermissions.TryRemove(requestId, out _))
                {
                    context.Response.StatusCode = 404; // запрос не висит — «просроченный ответ»
                    return;
                }
                PermissionReplies.Enqueue((sid, requestId, decision));
                // «Действие» пилота исполняется ТОЛЬКО по одобрению один раз.
                if (decision == "once") Interlocked.Increment(ref ExecutedOnceActions);
                BroadcastEphemeral(OpenCodeContract.EvPermissionReplied,
                    new { sessionID = sid, requestID = requestId, reply = decision });
                context.Response.StatusCode = 204;
            });

            // ─── Формы: pending-список, ответ, отмена ───
            app.MapGet("/api/session/{id}/form", async context =>
            {
                Count();
                if (!AuthOk(context)) { context.Response.StatusCode = 401; return; }
                var sid = (string)context.Request.RouteValues["id"]!;
                if (SessionGone) { WriteGone(context, sid); return; }
                var data = State(sid).PendingForms.Values.ToList();
                await context.Response.WriteAsync(JsonSerializer.Serialize(new { data }));
            });
            app.MapPost("/api/session/{id}/form/{formId}/reply", async context =>
            {
                Count();
                if (!AuthOk(context)) { context.Response.StatusCode = 401; return; }
                var sid = (string)context.Request.RouteValues["id"]!;
                var formId = (string)context.Request.RouteValues["formId"]!;
                using var body = JsonDocument.Parse(await ReadBodyAsync(context));
                if (SessionGone) { WriteGone(context, sid); return; }
                Interlocked.Increment(ref FormReplyRequests);
                // C-H4B-2 (тест): 5xx ответа на форму — pending не трогает, claim
                // адаптера должен сниматься, повтор с валидным ответом доходит.
                if (Volatile.Read(ref FormReplyFail)) { context.Response.StatusCode = 500; return; }
                if (!body.RootElement.TryGetProperty("answer", out var answer)
                    || answer.ValueKind != JsonValueKind.Object) { context.Response.StatusCode = 400; return; }
                if (!State(sid).PendingForms.TryRemove(formId, out _)) { context.Response.StatusCode = 404; return; }
                FormAnswers.Enqueue((sid, formId, answer.GetRawText()));
                BroadcastEphemeral(OpenCodeContract.EvFormReplied, new { id = formId, sessionID = sid, answer });
                context.Response.StatusCode = 204;
            });
            app.MapDelete("/api/session/{id}/form/{formId}", async context =>
            {
                Count();
                if (!AuthOk(context)) { context.Response.StatusCode = 401; return; }
                var sid = (string)context.Request.RouteValues["id"]!;
                var formId = (string)context.Request.RouteValues["formId"]!;
                if (SessionGone) { WriteGone(context, sid); return; }
                if (!State(sid).PendingForms.TryRemove(formId, out _)) { context.Response.StatusCode = 404; return; }
                var reason = context.Request.Query.TryGetValue("message", out var m) ? m.ToString() : null;
                FormCancels.Enqueue((sid, formId, reason));
                BroadcastEphemeral(OpenCodeContract.EvFormCancelled, new { id = formId, sessionID = sid });
                context.Response.StatusCode = 204;
            });

            // ─── История: список и проверка по ID (сверка постановки, RecoveryRace) ───
            app.MapGet("/api/session/{id}/message", async context =>
            {
                Count();
                if (!AuthOk(context)) { context.Response.StatusCode = 401; return; }
                var sid = (string)context.Request.RouteValues["id"]!;
                if (SessionGone) { WriteGone(context, sid); return; }
                var st = State(sid);
                var data = new List<string>();
                lock (st.Messages) data.AddRange(st.Messages);
                await context.Response.WriteAsync(
                    "{\"data\":[" + string.Join(",", data) + "],\"cursor\":{\"previous\":null,\"next\":null}}");
            });
            app.MapGet("/api/session/{id}/message/{messageId}", async context =>
            {
                Count();
                if (!AuthOk(context)) { context.Response.StatusCode = 401; return; }
                var sid = (string)context.Request.RouteValues["id"]!;
                var messageId = (string)context.Request.RouteValues["messageId"]!;
                MessageGets.Enqueue(messageId);
                if (MessageGetBreak) { context.Response.StatusCode = 500; return; }
                if (SessionGone) { WriteGone(context, sid); return; }
                var st = State(sid);
                string? found = null;
                lock (st.Messages)
                    found = st.Messages.FirstOrDefault(
                        m => m.Contains("\"id\":\"" + messageId + "\"", StringComparison.Ordinal));
                if (found is null) { context.Response.StatusCode = 404; return; }
                await context.Response.WriteAsync("{\"data\":" + found + "}");
            });

            // ─── Durable-журнал сессии (восстановление разрыва, openapi session.log) ───
            app.MapGet("/api/experimental/session/{id}/log", async context =>
            {
                Count();
                if (!AuthOk(context)) { context.Response.StatusCode = 401; return; }
                var sid = (string)context.Request.RouteValues["id"]!;
                if (SessionGone) { WriteGone(context, sid); return; }
                var st = State(sid);
                var afterRaw = context.Request.Query.TryGetValue("after", out var a) ? a.ToString() : "0";
                var after = long.TryParse(afterRaw, out var parsed) ? parsed : 0;
                context.Response.ContentType = "text/event-stream";
                List<(long Seq, string Type, string DataJson)> snapshot;
                lock (st.Log) snapshot = st.Log.Where(e => e.Seq > after).ToList();
                // Шлюз теста окна C-H4B-4: после снимка watermark и до записи кадров —
                // тест пишет событие «в окне» (между снимком и концом проигрыша журнала)
                // и сам управляет моментом завершения. Потолок ожидания — защита от
                // зависшего теста, не от сценария.
                if (Volatile.Read(ref HoldLogSnapshot))
                {
                    LogSnapshotReached.Set();
                    LogSnapshotRelease.Wait(TimeSpan.FromSeconds(15));
                }
                foreach (var (seq, type, dataJson) in snapshot)
                {
                    await context.Response.WriteAsync($"data: {Envelope(sid, seq, type, dataJson)}\n\n",
                        context.RequestAborted);
                    await context.Response.Body.FlushAsync(context.RequestAborted);
                }
                // Маркер watermark: log.synced (плоский кадр, без data-конверта).
                long last;
                lock (st.Log) last = snapshot.Count > 0 ? snapshot[^1].Seq : after;
                await context.Response.WriteAsync(
                    $"data: {{\"type\":\"log.synced\",\"aggregateID\":\"{sid}\","
                    + $"\"seq\":{last.ToString(System.Globalization.CultureInfo.InvariantCulture)}}}\n\n",
                    context.RequestAborted);
                await context.Response.Body.FlushAsync(context.RequestAborted);
            });

            // SSE /api/event — живой поток (обрыв — BreakAllStreams; поток тега volatile).
            app.MapGet("/api/event", async (HttpContext context) =>
            {
                if (!AuthOk(context)) { context.Response.StatusCode = 401; return; }
                var id = Guid.NewGuid();
                var channel = Channel.CreateUnbounded<string>();
                _streams[id] = channel;
                Interlocked.Increment(ref ActiveConnections);
                context.Response.ContentType = "text/event-stream";
                try
                {
                    await context.Response.WriteAsync(": streaming\n\n", context.RequestAborted);
                    await context.Response.Body.FlushAsync(context.RequestAborted);
                    await foreach (var frame in channel.Reader.ReadAllAsync(context.RequestAborted))
                    {
                        await context.Response.WriteAsync(frame, context.RequestAborted);
                        await context.Response.Body.FlushAsync(context.RequestAborted);
                    }
                }
                catch (OperationCanceledException) { /* отключение клиента — штатно */ }
                catch (IOException) { }
                finally
                {
                    _streams.TryRemove(id, out _);
                    Interlocked.Decrement(ref ActiveConnections);
                }
            });

            return app;
        }

        // ─── Серверные хелперы сценариев ───

        private void Count() => Interlocked.Increment(ref TotalRequests);

        private SessionState State(string sid) => _sessions.GetOrAdd(sid, _ => new SessionState());

        // Запись durable-события: журнал (seq) + живая рассылка, если поток открыт и не в
        // режиме SilentDurable (события «на время обрыва» живут только в журнале).
        internal void RecordDurable(string sid, string type, object data)
        {
            var st = State(sid);
            var json = JsonSerializer.Serialize(data);
            long seq;
            lock (st.Log)
            {
                seq = Interlocked.Increment(ref st.Seq);
                st.Log.Add((seq, type, json));
            }
            if (!SilentDurable) BroadcastFrame(type, Envelope(sid, seq, type, json));
        }

        // Запись durable-события под блокировкой журнала (вызывается из обработчиков двойника).
        private void RecordDurableLocked(SessionState st, string sid, string type, object data)
        {
            var json = JsonSerializer.Serialize(data);
            long seq;
            lock (st.Log)
            {
                seq = Interlocked.Increment(ref st.Seq);
                st.Log.Add((seq, type, json));
            }
            if (!SilentDurable) BroadcastFrame(type, Envelope(sid, seq, type, json));
        }

        // Эфемерная рассылка (permission.asked/replied, form.* — в журнал не входят): общий
        // хелпер тестов и обработчиков двойника.
        internal void BroadcastEphemeral(string type, object data) => BroadcastFrame(type, JsonSerializer.Serialize(
            new
            {
                id = "evt-" + Guid.NewGuid().ToString("N"),
                created = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                type,
                data,
            }));

        // Запрос прав от имени движка: pending + ephemeral permission.asked. sessionIdOverride —
        // item с ЧУЖИМ sessionID (ServerRace-гонка: область решается по payload, не по вложению).
        internal void AskPermission(string sid, string requestId, string action, string[] resources,
            string? message = null, string? sessionIdOverride = null)
        {
            var st = State(sid);
            var request = new
            {
                id = requestId,
                sessionID = sessionIdOverride ?? sid,
                action,
                resources,
                save = Array.Empty<string>(),
                message = message ?? $"Разрешить «{action}»?",
            };
            st.PendingPermissions[requestId] = JsonSerializer.SerializeToElement(request);
            if (!SilentDurable) BroadcastEphemeral(OpenCodeContract.EvPermissionAsked, request);
        }

        // Урегулирование запроса ВНЕ ответа CCS (тайм-аут/отказ движка/закрытие): pending-список
        // чист, эмитится permission.replied (ledger адаптера снимает карточку).
        internal void SettlePermissionExternally(string sid, string requestId, string reply)
        {
            var st = State(sid);
            if (!st.PendingPermissions.TryRemove(requestId, out _)) return;
            BroadcastEphemeral(OpenCodeContract.EvPermissionReplied,
                new { sessionID = sid, requestID = requestId, reply });
        }

        // Форма-вопрос от имени движка: pending + ephemeral form.created (Form.Info тега).
        internal void CreateForm(string sid, string formId, string title, object[] fields,
            string? sessionIdOverride = null)
        {
            var st = State(sid);
            var form = new { id = formId, sessionID = sessionIdOverride ?? sid, title, fields };
            st.PendingForms[formId] = JsonSerializer.SerializeToElement(form);
            if (!SilentDurable) BroadcastEphemeral(OpenCodeContract.EvFormCreated, new { form });
        }

        public void BreakAllStreams()
        {
            foreach (var channel in _streams.Values) channel.Writer.TryComplete();
        }

        public async Task WaitForConnectionsAsync(int count, int timeoutMs = 5000)
        {
            var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
            while (Volatile.Read(ref ActiveConnections) != count && DateTime.UtcNow < deadline)
                await Task.Delay(40);
            Volatile.Read(ref ActiveConnections).Should().Be(count, "число активных SSE-подключений двойника");
        }

        public PromptRecord LastPrompt { get { lock (Prompts) return Prompts.Last(); } }
        public int CreatedSessions { get { lock (CreatedSessionIds) return CreatedSessionIds.Count; } }

        // ─── HTTP-инфраструктура ───

        private void BroadcastFrame(string type, string envelopeJson)
        {
            var frame = $"event: {type}\ndata: {envelopeJson}\n\n";
            foreach (var channel in _streams.Values) channel.Writer.TryWrite(frame);
        }

        // Envelope V2Event тега v2.5.1: {id, created, type, durable{aggregateID, seq, version}, data}.
        private static string Envelope(string sid, long seq, string type, string dataJson) =>
            $"{{\"id\":\"evt-{seq.ToString(System.Globalization.CultureInfo.InvariantCulture)}\","
            + $"\"created\":{DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()},"
            + $"\"type\":\"{type}\","
            + $"\"durable\":{{\"aggregateID\":\"{sid}\",\"seq\":{seq.ToString(System.Globalization.CultureInfo.InvariantCulture)},\"version\":1}},"
            + $"\"data\":{dataJson}}}";

        // 404 в кодировке тега (SessionNotFoundError — JSON-тело): пустой 404 — «маршрута нет».
        private static void WriteGone(HttpContext context, string sid)
        {
            context.Response.StatusCode = 404;
            context.Response.WriteAsync(JsonSerializer.Serialize(new
            {
                name = "SessionNotFoundError",
                message = $"Session not found: {sid}",
            }));
        }

        private static async Task<string> ReadBodyAsync(HttpContext context)
        {
            using var reader = new StreamReader(context.Request.Body, Encoding.UTF8);
            return await reader.ReadToEndAsync(context.RequestAborted);
        }

        private static bool AuthOk(HttpContext context) =>
            context.Request.Headers.Authorization.FirstOrDefault() is { } head
            && head.StartsWith("Basic ", StringComparison.Ordinal);

        internal sealed record PromptRecord(string Sid, string Id, string? Text, bool Resume, string? Delivery);
    }

    // ─── Хелперы тестов (общие с классом восстановления) ────────────────────────────────────

    internal static async Task WaitUntilAsync(Func<bool> condition, int timeoutMs = 5000)
    {
        var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        while (!condition() && DateTime.UtcNow < deadline) await Task.Delay(30);
        condition().Should().BeTrue("асинхронное ожидание уложилось в дедлайн");
    }

    internal static async Task WaitForQueueCountAsync<T>(ConcurrentQueue<T> queue, int count, int timeoutMs = 5000)
    {
        var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        while (queue.Count < count && DateTime.UtcNow < deadline) await Task.Delay(30);
        queue.Count.Should().BeGreaterThanOrEqualTo(count, "очередь двойника дождалась нужного числа записей");
    }

    // Родной id сессии двойника (после StartAsync) — паттерн «ses» тега.
    internal static string NativeId(FakeOpenCodeControlServer server)
    {
        lock (server.CreatedSessionIds)
        {
            server.CreatedSessionIds.Should().NotBeEmpty("родная сессия создана при старте");
            return server.CreatedSessionIds[^1];
        }
    }

    // Ход, доведённый до execution.started (ход активен): отправка + старт-событие.
    internal static async Task<(Task turn, string sid)> StartTurnAsync(OpenCodeSession session,
        FakeOpenCodeControlServer server, int expectedPrompts, string text = "задача")
    {
        var turn = session.SendMessageAsync(text);
        await WaitForQueueCountAsync(server.Prompts, expectedPrompts);
        var sid = NativeId(server);
        server.RecordDurable(sid, OpenCodeContract.EvExecutionStarted, new { sessionID = sid });
        await WaitUntilAsync(() => session.HasLiveTurn);
        return (turn, sid);
    }

    // ─── Инфраструктура сессии (ланчер-двойник H4A, шлюз, контекст) ─────────────────────────

    private readonly string _tempBase = Path.Combine(Path.GetTempPath(), "oc-control-" + Guid.NewGuid().ToString("N"));
    private readonly GatewayTestKit _kit = new();
    private readonly TurnTokenService _tokens = new(new TurnEventBus());
    private readonly List<FakeOpenCodeControlServer> _servers = [];
    private readonly List<OpenCodeProcessTests.FakeOpenCodeLauncher> _launchers = [];

    public Task InitializeAsync()
    {
        Directory.CreateDirectory(_tempBase);
        return Task.CompletedTask;
    }

    public async Task DisposeAsync()
    {
        foreach (var launcher in _launchers)
            foreach (var process in launcher.Processes)
            {
                try { if (!process.HasExited) process.Kill(entireProcessTree: true); } catch { /* уже мёртв */ }
                ProcessTestCleanup.SafeDispose(process);
            }
        foreach (var server in _servers) await server.DisposeAsync();
        _kit.Dispose();
        if (Directory.Exists(_tempBase)) Directory.Delete(_tempBase, recursive: true);
    }

    private async Task<(OpenCodeSession session, FakeOpenCodeControlServer server,
            OpenCodeProcessTests.FakeOpenCodeLauncher launcher, ConcurrentQueue<ServerMessage> messages)>
        CreateSessionAsync(string? model = "deepseek-v4-flash")
    {
        var server = await FakeOpenCodeControlServer.StartAsync();
        _servers.Add(server);
        var root = Path.Combine(_tempBase, "project-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var launcher = new OpenCodeProcessTests.FakeOpenCodeLauncher();
        _launchers.Add(launcher);
        _kit.Options.CurrentValue = new LlmGatewayOptions
        {
            Enabled = true, AllowSubscriptions = false, AnthropicBaseUrl = "https://anthropic.test",
        };
        var messages = new ConcurrentQueue<ServerMessage>();
        var context = new LlmSessionContext(
            RootPath: root,
            OnMessage: m => { messages.Enqueue(m); return Task.CompletedTask; },
            RawSystemPrompt: null, BuiltInSystemPrompt: ClaudeHomeServer.Services.ProjectManager.BuiltInSystemPrompt,
            PermissionRules: null,
            TasksMcp: null,
            Launcher: launcher,
            LlmGatewayApiUrl: "http://ccs-gw.test:5000",
            OwnerId: "owner-1");
        var info = new Session { Id = "chat-1", OwnerId = "owner-1", Model = model };
        var session = new OpenCodeSession(info, context,
            new ServerTurnGateway(_kit.Selector, _tokens, _kit.Options),
            executable: "opencode",
            readyTimeout: TimeSpan.FromSeconds(20),
            apiBaseUrlOverride: server.BaseUrl,
            tempBase: _tempBase);
        return (session, server, launcher, messages);
    }

    // ─── c1: права — согласие один раз → одно действие; отказ/просрочка/чужой → ноль ─────────

    [Fact]
    public async Task СогласиеОдинРазОдноДействиеОтказИПросрочкаНоль()
    {
        var (session, server, _, messages) = await CreateSessionAsync();
        await session.StartAsync();
        var (turn, sid) = await StartTurnAsync(session, server, 1);

        // Согласие один раз: РОВНО одно действие (одобренный вызов исполняется движком).
        server.AskPermission(sid, "per-1", "bash", ["ls"], "Разрешить команду?");
        await WaitUntilAsync(() => messages.OfType<PermissionRequestMessage>().Any(m => m.RequestId == "per-1"));
        session.RespondPermission("per-1", "allow");
        await WaitForQueueCountAsync(server.PermissionReplies, 1);
        server.PermissionReplies.Single().Decision.Should().Be("once", "согласие — однократное разрешение тега");
        Volatile.Read(ref server.ExecutedOnceActions).Should().Be(1, "одно действие на согласие");
        // Повторный клик по тому же requestId — второго решения нет (claim-слот адаптера).
        session.RespondPermission("per-1", "allow");
        await Task.Delay(250);
        server.PermissionReplies.Should().HaveCount(1, "повторный клик — одно решение на requestId");
        Volatile.Read(ref server.ExecutedOnceActions).Should().Be(1);

        // Отказ: ответ-reject уходит, ДЕЙСТВИЙ ноль.
        server.AskPermission(sid, "per-2", "edit", ["/tmp/x"], "Разрешить правку?");
        await WaitUntilAsync(() => messages.OfType<PermissionRequestMessage>().Any(m => m.RequestId == "per-2"));
        session.RespondPermission("per-2", "deny");
        await WaitForQueueCountAsync(server.PermissionReplies, 2);
        server.PermissionReplies.Last().Decision.Should().Be("reject");
        Volatile.Read(ref server.ExecutedOnceActions).Should().Be(1, "отказ — ноль действий");

        // Просроченный ответ (тайм-аут): запрос урегулирован вне CCS, поздний ответ
        // пользователя — ноль действий (ledger адаптера пуст).
        server.AskPermission(sid, "per-3", "bash", ["whoami"], "Разрешить?");
        await WaitUntilAsync(() => messages.OfType<PermissionRequestMessage>().Any(m => m.RequestId == "per-3"));
        server.SettlePermissionExternally(sid, "per-3", "reject");
        await WaitUntilAsync(() => messages.OfType<InteractionResolvedMessage>()
            .Any(m => m.Kind == "permission" && m.Id == "per-3"));
        session.RespondPermission("per-3", "allow");
        await Task.Delay(250);
        server.PermissionReplies.Should().HaveCount(2, "просроченный ответ — ноль POST в тег");

        // Неизвестный/чужой запрос: ноль действий (область — родная сессия).
        session.RespondPermission("per-нет-такого", "allow");
        server.AskPermission(sid, "per-foreign", "bash", ["rm"], "Запрещённый дочерний вызов",
            sessionIdOverride: "ses-чужой");
        await Task.Delay(150); // чужая карточка в ленту не пришла (фильтр области H4A)
        messages.OfType<PermissionRequestMessage>().Should()
            .NotContain(m => m.RequestId == "per-foreign", "чужой дочерний запрос не применяется");
        session.RespondPermission("per-foreign", "allow");
        await Task.Delay(250);
        server.PermissionReplies.Should().HaveCount(2, "запрещённый чужой вызов — ноль действий");

        // «Всегда» НЕ уходит в тег (решение всегда — в CCS): тегу — однократность.
        server.AskPermission(sid, "per-5", "bash", ["git status"], "Разрешить?");
        await WaitUntilAsync(() => messages.OfType<PermissionRequestMessage>().Any(m => m.RequestId == "per-5"));
        session.RespondPermission("per-5", "allow_always");
        await WaitForQueueCountAsync(server.PermissionReplies, 3);
        server.PermissionReplies.Last().Decision.Should().Be("once");
        server.PermissionReplies.Should().NotContain(r => r.Decision == "always",
            "решение «всегда» остаётся в CCS (AutoAllowTools), тег не получает бессрочных прав");
        Volatile.Read(ref server.ExecutedOnceActions).Should().Be(2);

        server.RecordDurable(sid, OpenCodeContract.EvExecutionSucceeded, new { sessionID = sid });
        await turn.WaitAsync(TimeSpan.FromSeconds(10));
        await session.DisposeAsync();
    }

    // ─── C-H4B-1: 5xx на ответ → повтор с валидным решением доходит до тега ─────────────────────

    [Fact]
    public async Task ПовторныйОтветНаПравоПослеСбояДоставкиДоходит()
    {
        var (session, server, _, messages) = await CreateSessionAsync();
        await session.StartAsync();
        var (turn, sid) = await StartTurnAsync(session, server, 1);

        // Первый «allow» доставляется со сбоем 5xx: claim должен сниматься, иначе повтор
        // отбрасывается молча и право теряет возможность ответа (блокер C-H4B-1).
        server.AskPermission(sid, "per-5xx", "bash", ["deploy"], "Разрешить деплой?");
        await WaitUntilAsync(() => messages.OfType<PermissionRequestMessage>().Any(m => m.RequestId == "per-5xx"));
        server.PermissionReplyFail = true;
        session.RespondPermission("per-5xx", "allow");
        await WaitUntilAsync(() => Volatile.Read(ref server.PermissionReplyRequests) >= 1);
        server.PermissionReplyFail = false;
        // Повтор: опрос до момента, когда claim снят (сбой доставки асинхронен); при
        // удержанном claim повтор отбрасывается молча — дедлайн опроса снимает гонку.
        var deadline = DateTime.UtcNow.AddSeconds(5);
        while (server.PermissionReplies.IsEmpty && DateTime.UtcNow < deadline)
        {
            session.RespondPermission("per-5xx", "allow");
            await Task.Delay(100);
        }
        server.PermissionReplies.Should().HaveCount(1, "5xx → повтор с валидным решением доходит до тега");
        server.PermissionReplies.Single().Decision.Should().Be("once");
        Volatile.Read(ref server.ExecutedOnceActions).Should().Be(1, "одобренное действие исполняется один раз");

        // Неизвестный behavior claim-слот НЕ израсходует (блокер C-H4B-1: claim берётся
        // после валидации): явный отказ — и валидный ответ по тому же запросу проходит.
        server.AskPermission(sid, "per-unknown", "bash", ["ls"], "Разрешить?");
        await WaitUntilAsync(() => messages.OfType<PermissionRequestMessage>().Any(m => m.RequestId == "per-unknown"));
        var before = Volatile.Read(ref server.PermissionReplyRequests);
        session.RespondPermission("per-unknown", "магия");
        await Task.Delay(200);
        Volatile.Read(ref server.PermissionReplyRequests).Should().Be(before, "неизвестный behavior — ноль POST в тег");
        session.RespondPermission("per-unknown", "allow");
        await WaitForQueueCountAsync(server.PermissionReplies, 2);
        server.PermissionReplies.Last().Decision.Should().Be("once", "валидный ответ прошёл — слот не израсходован");

        server.RecordDurable(sid, OpenCodeContract.EvExecutionSucceeded, new { sessionID = sid });
        await turn.WaitAsync(TimeSpan.FromSeconds(10));
        await session.DisposeAsync();
    }

    // ─── c1: вопрос и отмена — РАЗДЕЛЬНЫЕ операции ───────────────────────────────────────────

    [Fact]
    public async Task ВопросИОтменаРаздельныеОперации()
    {
        var (session, server, _, messages) = await CreateSessionAsync();
        await session.StartAsync();
        var (turn, sid) = await StartTurnAsync(session, server, 1);

        // Форма-вопрос: карточка в ленте (AskQuestionMessage), ответ — POST reply.
        server.CreateForm(sid, "frm_1", "Уточнить параметры?",
            [new { key = "q1", type = "string", title = "Какой вариант?" }]);
        await WaitUntilAsync(() => messages.OfType<AskQuestionMessage>().Any(m => m.ToolUseId == "frm_1"));
        session.AnswerQuestion("frm_1", "{\"answers\":{\"q1\":\"да\"}}");
        await WaitForQueueCountAsync(server.FormAnswers, 1);
        server.FormAnswers.Single().FormId.Should().Be("frm_1");
        // Ответ доставлен без искажений: JSON парсится, значение поля восстановимо
        // (сырой текст может нести \u-экранировку — сверяем РАСПАРСЕННЫМ).
        server.FormAnswers.Single().AnswerJson.Should().Contain("q1");
        JsonDocument.Parse(server.FormAnswers.Single().AnswerJson).RootElement
            .GetProperty("q1").GetString().Should().Be("да");
        server.FormCancels.IsEmpty.Should().BeTrue("ответ — не отмена: операции раздельны");

        // Отмена — отдельная операция (гашение висящих форм при остановке хода).
        server.CreateForm(sid, "frm_2", "Второй вопрос?", [new { key = "q", type = "boolean" }]);
        await WaitUntilAsync(() => messages.OfType<AskQuestionMessage>().Any(m => m.ToolUseId == "frm_2"));
        session.Interrupt();
        await WaitForQueueCountAsync(server.FormCancels, 1);
        server.FormCancels.Single().FormId.Should().Be("frm_2");
        server.FormCancels.Single().Reason.Should().Be("Ход остановлен пользователем");
        server.FormAnswers.Should().HaveCount(1, "отмена не подменяется пустым ответом");

        // Просроченный ответ на форму: форма не висит — ноль действий.
        session.AnswerQuestion("frm-нет-такого", "{\"answers\":{}}");
        await Task.Delay(250);
        server.FormAnswers.Should().HaveCount(1);
        server.FormCancels.Should().HaveCount(1);

        // Терминал interrupted — закрываем ход честно.
        server.RecordDurable(sid, OpenCodeContract.EvExecutionInterrupted, new { sessionID = sid });
        await turn.WaitAsync(TimeSpan.FromSeconds(10));
        await session.DisposeAsync();
    }

    // ─── C-H4B-2: 5xx/неразборчивый ответ на форму → повтор доходит до тега ──────────────────────

    [Fact]
    public async Task ПовторныйОтветНаФормуПослеСбояДоставкиДоходит()
    {
        var (session, server, _, messages) = await CreateSessionAsync();
        await session.StartAsync();
        var (turn, sid) = await StartTurnAsync(session, server, 1);

        // Первый ответ доставляется со сбоем 5xx: claim должен сниматься — повторный
        // ответ на тот же вопрос доходит (блокер C-H4B-2, тот же класс, что C-H4B-1).
        server.CreateForm(sid, "frm_5xx", "Уточнить параметры?",
            [new { key = "q1", type = "string", title = "Какой вариант?" }]);
        await WaitUntilAsync(() => messages.OfType<AskQuestionMessage>().Any(m => m.ToolUseId == "frm_5xx"));
        server.FormReplyFail = true;
        session.AnswerQuestion("frm_5xx", "{\"answers\":{\"q1\":\"да\"}}");
        await WaitUntilAsync(() => Volatile.Read(ref server.FormReplyRequests) >= 1);
        server.FormReplyFail = false;
        var deadline = DateTime.UtcNow.AddSeconds(5);
        while (server.FormAnswers.IsEmpty && DateTime.UtcNow < deadline)
        {
            session.AnswerQuestion("frm_5xx", "{\"answers\":{\"q1\":\"да\"}}");
            await Task.Delay(100);
        }
        server.FormAnswers.Should().HaveCount(1, "5xx → повторный ответ на вопрос доходит до тега");
        JsonDocument.Parse(server.FormAnswers.Single().AnswerJson).RootElement
            .GetProperty("q1").GetString().Should().Be("да");

        // Неразборчивый ответ (парсинг падает ДО отправки) claim-слот не израсходует:
        // валидный повтор по той же форме проходит.
        server.CreateForm(sid, "frm_broken", "Второй вопрос?", [new { key = "q" }]);
        await WaitUntilAsync(() => messages.OfType<AskQuestionMessage>().Any(m => m.ToolUseId == "frm_broken"));
        var before = Volatile.Read(ref server.FormReplyRequests);
        session.AnswerQuestion("frm_broken", "не-json");
        await Task.Delay(200);
        Volatile.Read(ref server.FormReplyRequests).Should().Be(before, "неразборчивый ответ — ноль POST в тег");
        session.AnswerQuestion("frm_broken", "{\"answers\":{\"q\":\"значение\"}}");
        await WaitForQueueCountAsync(server.FormAnswers, 2);
        server.FormAnswers.Last().FormId.Should().Be("frm_broken", "слот не израсходован — валидный ответ дошёл");

        server.RecordDurable(sid, OpenCodeContract.EvExecutionInterrupted, new { sessionID = sid });
        await turn.WaitAsync(TimeSpan.FromSeconds(10));
        await session.DisposeAsync();
    }

    // ─── c1: остановка в трёх фазах §5 (генерация, инструмент, ожидание разрешения) ───────────

    [Fact]
    public async Task ОстановкаВТрёхФазахГенерацияИнструментРазрешение()
    {
        var (session, server, _, messages) = await CreateSessionAsync();
        await session.StartAsync();
        var sid = NativeId(server);

        // Фаза 1 — остановка на генерации (текст идёт).
        var turn1 = await StartTurnAsync(session, server, 1, "долгая генерация");
        server.RecordDurable(sid, OpenCodeContract.EvTextDelta,
            new { sessionID = sid, delta = "думаю" });
        session.Interrupt();
        await WaitForQueueCountAsync(server.Interrupts, 1);
        server.RecordDurable(sid, OpenCodeContract.EvExecutionInterrupted, new { sessionID = sid });
        await turn1.turn.WaitAsync(TimeSpan.FromSeconds(10));

        // Фаза 2 — остановка на инструменте (карточка инструмента без результата).
        var turn2 = await StartTurnAsync(session, server, 2, "вызов инструмента");
        server.RecordDurable(sid, OpenCodeContract.EvToolInputStarted,
            new { sessionID = sid, id = "t1", name = "Bash" });
        session.Interrupt();
        await WaitForQueueCountAsync(server.Interrupts, 2);
        server.RecordDurable(sid, OpenCodeContract.EvExecutionInterrupted, new { sessionID = sid });
        await turn2.turn.WaitAsync(TimeSpan.FromSeconds(10));

        // Фаза 3 — остановка при ожидании разрешения (карточка висит).
        var turn3 = await StartTurnAsync(session, server, 3, "запрос разрешения");
        server.AskPermission(sid, "per-stop3", "bash", ["deploy"], "Разрешить деплой?");
        await WaitUntilAsync(() => messages.OfType<PermissionRequestMessage>().Any(m => m.RequestId == "per-stop3"));
        session.Interrupt();
        await WaitForQueueCountAsync(server.Interrupts, 3);
        // Движок урегулировал висящий запрос при остановке (эмуляция тега) + терминал.
        server.SettlePermissionExternally(sid, "per-stop3", "reject");
        server.RecordDurable(sid, OpenCodeContract.EvExecutionInterrupted, new { sessionID = sid });
        await turn3.turn.WaitAsync(TimeSpan.FromSeconds(10));
        // Просроченный ответ после остановки — ноль действий.
        session.RespondPermission("per-stop3", "allow");
        await Task.Delay(250);
        server.PermissionReplies.IsEmpty.Should().BeTrue("после остановки ответ на права не уходит");

        // Инвариант: все три остановки — БЕЗ resume=true (возобновление steer-хвоста «стопом»
        // не называется; query у тега resume возвращает отложенные steer/compaction элементы).
        server.Interrupts.Should().HaveCount(3);
        foreach (var (_, query) in server.Interrupts)
            query.Should().NotContain("resume=true", "инвариант H4B: interrupt без resume=true");
        messages.OfType<ResultMessage>().Should().HaveCount(3);
        messages.OfType<ResultMessage>().Should().OnlyContain(r => r.Subtype == "interrupted");
        await session.DisposeAsync();
    }

    // ─── switchModel: отправка Model.Ref, чужой провайдер — отказ ДО отправки ────────────────

    [Fact]
    public async Task SwitchModelСвояМодельИЧужойПровайдерОтказ()
    {
        var (session, server, _, messages) = await CreateSessionAsync();
        await session.StartAsync();

        // Своя модель (без префикса — провайдер пилота подставляется).
        session.TrySetModelLive("deepseek-v4-pro").Should().BeTrue("запрос отправлен живому процессу");
        await WaitForQueueCountAsync(server.ModelSwitches, 1);
        var rec = server.ModelSwitches.Single();
        rec.Sid.Should().Be(NativeId(server));
        rec.ModelId.Should().Be("deepseek-v4-pro");
        rec.ProviderId.Should().Be("ccs-gw", "провайдер пилота — только шлюз /gw");

        // Модель с явным своим префиксом — принимается.
        session.TrySetModelLive("ccs-gw/deepseek-v4-max").Should().BeTrue();
        await WaitForQueueCountAsync(server.ModelSwitches, 2);
        server.ModelSwitches.Last().ModelId.Should().Be("deepseek-v4-max");

        // Чужой провайдер — отказ ДО отправки (тихой подмены провайдера нет).
        var before = server.TotalRequests;
        session.TrySetModelLive("anthropic/claude-x").Should().BeFalse();
        server.TotalRequests.Should().Be(before, "отказ ДО HTTP-запроса");
        server.ModelSwitches.Should().HaveCount(2);

        // Режимы прав на лету — честный false (живого канала у OpenCode нет).
        session.TrySetPermissionModeLive(ClaudeMode.Auto).Should().BeFalse();

        // Без отправки хода в ленте ничего нет.
        messages.Where(m => m is not SessionStartedMessage).Should().BeEmpty();
        await session.DisposeAsync();
    }

    // ─── steer/queue: inbox-постановка, эхо, очередь ─────────────────────────────────────────

    [Fact]
    public async Task SteerЧерезInboxЭхоИОчередьСледующегоХода()
    {
        var (session, server, _, _) = await CreateSessionAsync();
        await session.StartAsync();
        var (turn, sid) = await StartTurnAsync(session, server, 1);

        // Уточнение ИДУЩЕГО хода: POST prompt resume:false + delivery:steer, id — «msg_»+steerId.
        var outcome = await session.TrySteerAsync("уточнение к ходу", "steer-1");
        outcome.Should().Be(SteerOutcome.Accepted);
        await WaitForQueueCountAsync(server.Prompts, 2);
        var steer = server.LastPrompt;
        steer.Id.Should().Be("msg_steer-1", "id сообщения тега — ключ идемпотентности");
        steer.Resume.Should().BeFalse("резюме:false — в inbox без запуска агента");
        steer.Delivery.Should().Be("steer", "доставка до следующего вызова модели, посреди работы");

        // Эхо: движок взял постановку (двойник эмитит durable session.inbox.enqueued сам).
        await WaitUntilAsync(() => session.HasSteerEcho("steer-1"));
        server.RecordDurable(sid, OpenCodeContract.EvInboxDelivered, new { inboxID = "msg_steer-1", sessionID = sid });
        await WaitUntilAsync(() => session.HasSteerEcho("steer-1"));

        // Очередь следующего хода: queue-элемент — HasQueuedTurn до доставки.
        server.RecordDurable(sid, OpenCodeContract.EvInboxEnqueued, new
        {
            inboxID = "msg_q-1",
            sessionID = sid,
            item = new { type = "user", payload = new { text = "в очередь" }, delivery = "queue" },
        });
        await WaitUntilAsync(() => session.HasQueuedTurn);
        server.RecordDurable(sid, OpenCodeContract.EvInboxDelivered, new { inboxID = "msg_q-1", sessionID = sid });
        await WaitUntilAsync(() => !session.HasQueuedTurn);

        // Ход завершён: уточнение задним числом — TurnEnded (вызывающий уходит в очередь).
        server.RecordDurable(sid, OpenCodeContract.EvExecutionSucceeded, new { sessionID = sid });
        await turn.WaitAsync(TimeSpan.FromSeconds(10));
        (await session.TrySteerAsync("позднее уточнение", "steer-2")).Should().Be(SteerOutcome.TurnEnded);
        server.Prompts.Should().HaveCount(2, "TurnEnded — ноль новых постановок");
        await session.DisposeAsync();
    }

    // ─── C-H4B-3 + C-D-H4B: steer-Unknown сверяется по ID — Unconfirmed без очереди и повтора ───

    [Fact]
    public async Task SteerНеизвестныйИсходСверкаПоIdБезДвойнойДоставки()
    {
        var (session, server, _, _) = await CreateSessionAsync();
        await session.StartAsync();
        var (turn, sid) = await StartTurnAsync(session, server, 1);

        // A) 5xx ПОСЛЕ записи: постановка состоялась — сверка по сохранённому ID даёт
        // положительное доказательство (200) → Accepted. Потребитель НЕ ставит текст
        // в очередь (иначе — двойная доставка: steer в текущий прогон + очередь как
        // следующий ход).
        server.PromptFail = FakeOpenCodeControlServer.PromptFailMode.Fail500AfterRecord;
        var accepted = await session.TrySteerAsync("уточнение-A", "steer-a");
        accepted.Should().Be(SteerOutcome.Accepted, "сверка подтвердила доставку — повторной постановки нет");
        server.Prompts.Should().HaveCount(2, "ноль повторов действия — один POST");

        // B) 5xx БЕЗ записи: сверка по ID отвечает 404. Прежняя семантика делала вывод
        // «не состоялась» (WriteFailed) — C-D-H4B: допущение, что inbox-постановка
        // находится через GET /message/{id}, не сверено с тегом, поэтому 404 — НЕ
        // доказательство отсутствия: Unconfirmed. Потребитель текст не ставит в очередь
        // (ложный 404 при состоявшейся доставке не рождает двойную доставку).
        server.PromptFail = FakeOpenCodeControlServer.PromptFailMode.Fail500WithoutRecord;
        var refused = await session.TrySteerAsync("уточнение-B", "steer-b");
        refused.Should().Be(SteerOutcome.Unconfirmed,
            "404 непроверенного канала — не вывод «не состоялась» (допущение не сверено с тегом)");
        server.Prompts.Should().HaveCount(3, "ноль повторов и на 404");

        // C) Сверка недоступна (история отвечает 500): Unconfirmed без повтора — явный
        // исход потребителя (ни очереди, ни повтора действия), не молчаливый WriteFailed
        // (инвариант RecoveryRace: не повтор действия и не молчаливый исход).
        server.PromptFail = FakeOpenCodeControlServer.PromptFailMode.Fail500AfterRecord;
        server.MessageGetBreak = true;
        var stop = await session.TrySteerAsync("уточнение-C", "steer-c");
        stop.Should().Be(SteerOutcome.Unconfirmed,
            "исход неопределён — явный исход, а не молчаливый «не состоялась»");
        server.Prompts.Should().HaveCount(4, "повтора нет даже при недоступной сверке");
        server.MessageGets.Should().Contain("msg_steer-c", "сверка по сохранённому ID состоялась");
        // C-D-H4B-3 (п.7 замечаний b2af50ef): эффекты журнала двойника после Unconfirmed
        // сверены. Пример ревьюера («эха у двойника нет, HasSteerEcho остаётся false»)
        // с фактическим поведением двойника расходится: Fail500AfterRecord записывает
        // постановку в историю И эмитит durable session.inbox.enqueued (этот обработчик,
        // RecordDurableLocked EvInboxEnqueued — выше по сценарию), а эхо адаптера
        // взводится по enqueued (OpenCodeEvents.cs: case EvInboxEnqueued) — эхо
        // msg_steer-c ПРИСУТСТВУЕТ. Это и есть предпосылка Unconfirmed на уровне
        // журнала: движок строку взял, постановка могла состояться — при таком
        // допущении непроверенная сверка (404 или обрыв) не доказывает ни сторону.
        // Чего не было — так доставки: session.inbox.delivered для msg_steer-c двойник
        // сам не эмитит никогда, текст в идущий ход не доставлен.
        await WaitUntilAsync(() => session.HasSteerEcho("steer-c"));
        session.HasSteerEcho("steer-c").Should().BeTrue(
            "движок строку взял (журнал: inbox.enqueued) — предпосылка «постановка могла состояться»");

        server.RecordDurable(sid, OpenCodeContract.EvExecutionSucceeded, new { sessionID = sid });
        await turn.WaitAsync(TimeSpan.FromSeconds(10));
        await session.DisposeAsync();
    }

    // ─── c3: неподдерживаемое отключено с доказательством ────────────────────────────────────

    [Fact]
    public async Task НеподдерживаемоеОтключеноСДоказательством()
    {
        var (session, server, _, messages) = await CreateSessionAsync();
        await session.StartAsync();
        var before = server.TotalRequests;

        // План: режима нет (SupportsPlanMode=false) — no-op, ноль запросов к тегу.
        session.RespondPlan("req-1", true, null);
        session.RespondPlan("req-1", false, "переделай");
        server.TotalRequests.Should().Be(before, "неподдерживаемая операция — ноль HTTP-запросов");

        // Делегированный ход (потомок из другого чата): явный отказ ДО отправки.
        await Assert.ThrowsAsync<InvalidOperationException>(
            () => session.SendMessageAsync("делегат", agentDepth: 1));
        server.Prompts.IsEmpty.Should().BeTrue("отказ ДО отправки хода");

        // Уточнение без живого хода — TurnEnded, ноль постановок.
        (await session.TrySteerAsync("текст", "steer-x")).Should().Be(SteerOutcome.TurnEnded);
        server.Prompts.IsEmpty.Should().BeTrue();
        session.HasSteerEcho("steer-x").Should().BeFalse();

        // Возможности-доказательства: план/агенты/effort/картинки/MCP-тулсеты — выключены.
        session.Capabilities.SupportsPlanMode.Should().BeFalse();
        session.Capabilities.SupportsAgents.Should().BeFalse("потомки пилота не подключены");
        session.Capabilities.SupportsEffort.Should().BeFalse("effort явно отклонён (сверка c2)");
        session.Capabilities.SupportsImages.Should().BeFalse();
        session.Capabilities.SupportsMcp.Should().BeFalse("тулсеты MCP — регистрация H5B");
        session.Capabilities.SupportsCompact.Should().BeTrue("сжатие реализовано (H4B)");
        session.Capabilities.SupportsMidTurnInput.Should().BeTrue("уточнение идущего хода реализовано (H4B)");

        // Ничего не эмитилось сверх стартовой карточки.
        messages.Where(m => m is not SessionStartedMessage).Should().BeEmpty();
        await session.DisposeAsync();
    }

    [Fact]
    public async Task СжатиеДоЗапускаЯвныйОтказНеМолчаливыйУспех()
    {
        var (session, _, _, _) = await CreateSessionAsync();
        // До StartAsync сжимать нечем: явный отказ, а не молчаливый «успех» (контракт H2C).
        await Assert.ThrowsAsync<InvalidOperationException>(() => session.CompactAsync());
        await session.DisposeAsync();
    }
}

// =================================================================================================
// Восстановление (c2) и RecoveryRace (c3): разрыв → durable-журнал, 404/чужой ID, сжатие с
// контрольными фактами и журналом модели, ноль повторов при неизвестном исходе постановки.
// =================================================================================================
[Collection(TestCollections.OpenCodePilot)]
public sealed class OpenCodeControlRecoveryTests : IAsyncLifetime
{
    private readonly string _tempBase = Path.Combine(Path.GetTempPath(), "oc-recovery-" + Guid.NewGuid().ToString("N"));
    private readonly GatewayTestKit _kit = new();
    private readonly TurnTokenService _tokens = new(new TurnEventBus());
    private readonly List<OpenCodeControlTests.FakeOpenCodeControlServer> _servers = [];
    private readonly List<OpenCodeProcessTests.FakeOpenCodeLauncher> _launchers = [];
    private readonly List<OpenCodeProcess> _processes = [];
    private readonly List<OpenCodeEvents> _events = [];

    public Task InitializeAsync()
    {
        Directory.CreateDirectory(_tempBase);
        return Task.CompletedTask;
    }

    public async Task DisposeAsync()
    {
        foreach (var events in _events) await events.DisposeAsync();
        foreach (var process in _processes) await process.DisposeAsync();
        foreach (var launcher in _launchers)
            foreach (var process in launcher.Processes)
            {
                try { if (!process.HasExited) process.Kill(entireProcessTree: true); } catch { /* уже мёртв */ }
                ProcessTestCleanup.SafeDispose(process);
            }
        foreach (var server in _servers) await server.DisposeAsync();
        _kit.Dispose();
        if (Directory.Exists(_tempBase)) Directory.Delete(_tempBase, recursive: true);
    }

    // Сессия уровня чата (полная контрольная плоскость + ланчер-двойник H4A).
    private async Task<(OpenCodeSession session, OpenCodeControlTests.FakeOpenCodeControlServer server,
            ConcurrentQueue<ServerMessage> messages)> CreateSessionAsync(string? model = "deepseek-v4-flash")
    {
        var server = await OpenCodeControlTests.FakeOpenCodeControlServer.StartAsync();
        _servers.Add(server);
        var root = Path.Combine(_tempBase, "project-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var launcher = new OpenCodeProcessTests.FakeOpenCodeLauncher();
        _launchers.Add(launcher);
        _kit.Options.CurrentValue = new LlmGatewayOptions
        {
            Enabled = true, AllowSubscriptions = false, AnthropicBaseUrl = "https://anthropic.test",
        };
        var messages = new ConcurrentQueue<ServerMessage>();
        var context = new LlmSessionContext(
            RootPath: root,
            OnMessage: m => { messages.Enqueue(m); return Task.CompletedTask; },
            RawSystemPrompt: null, BuiltInSystemPrompt: ClaudeHomeServer.Services.ProjectManager.BuiltInSystemPrompt,
            PermissionRules: null,
            TasksMcp: null,
            Launcher: launcher,
            LlmGatewayApiUrl: "http://ccs-gw.test:5000",
            OwnerId: "owner-1");
        var info = new Session { Id = "chat-1", OwnerId = "owner-1", Model = model };
        var session = new OpenCodeSession(info, context,
            new ServerTurnGateway(_kit.Selector, _tokens, _kit.Options),
            executable: "opencode",
            readyTimeout: TimeSpan.FromSeconds(20),
            apiBaseUrlOverride: server.BaseUrl,
            tempBase: _tempBase);
        return (session, server, messages);
    }

    // Событийный адаптер на НЕзапущенном процессе (образец H4A OpenCodeProcessEventsTests):
    // ридер ходит настоящим HTTP к двойнику контрольной плоскости.
    private async Task<(OpenCodeControlTests.FakeOpenCodeControlServer server, OpenCodeProcess process,
            OpenCodeEvents events, ConcurrentQueue<ServerMessage> messages)> StartEventsAsync(string sessionId)
    {
        var server = await OpenCodeControlTests.FakeOpenCodeControlServer.StartAsync();
        _servers.Add(server);
        var process = new OpenCodeProcess(new OpenCodeProcessOptions
        {
            OwnerId = "owner-1", ChatId = "chat-1", RootPath = _tempBase,
            Model = "deepseek-v4-flash", ApiBaseUrlOverride = server.BaseUrl, TempBase = _tempBase,
        });
        _processes.Add(process);
        // Пароль scope'а двойнику не ставится: FakeOpenCodeControlServer принимает любой Basic
        // (как acceptAnyBasic-режим H4A) — пароль генерируется внутри адаптера.
        var messages = new ConcurrentQueue<ServerMessage>();
        var events = new OpenCodeEvents(process, sessionId,
            m => { messages.Enqueue(m); return Task.CompletedTask; });
        _events.Add(events);
        await events.StartAsync();
        await server.WaitForConnectionsAsync(1);
        return (server, process, events, messages);
    }

    // ─── c2: разрыв → durable-журнал восполняет пропущенное без дублей ──────────────────────

    [Fact]
    public async Task РазрывЖурналВосполняетБезДублей()
    {
        var (session, server, messages) = await CreateSessionAsync();
        await session.StartAsync();
        var (turn, sid) = await OpenCodeControlTests.StartTurnAsync(session, server, 1);

        server.RecordDurable(sid, OpenCodeContract.EvTextDelta, new { sessionID = sid, delta = "до-обрыва" });
        await OpenCodeControlTests.WaitUntilAsync(
            () => messages.OfType<TextDeltaMessage>().Any(t => t.Text == "до-обрыва"));

        // События «на время обрыва»: в журнал пишутся, в живой поток — НЕТ (volatile-поток
        // тега: события на время обрыва теряются).
        server.SilentDurable = true;
        server.RecordDurable(sid, OpenCodeContract.EvToolInputStarted,
            new { sessionID = sid, id = "t1", name = "Bash" });
        server.RecordDurable(sid, OpenCodeContract.EvTextDelta, new { sessionID = sid, delta = "после-провала" });
        server.RecordDurable(sid, OpenCodeContract.EvToolSuccess,
            new { sessionID = sid, id = "t1", content = new[] { new { type = "text", text = "ok" } } });
        server.RecordDurable(sid, OpenCodeContract.EvExecutionSucceeded, new { sessionID = sid });
        server.SilentDurable = false;

        server.BreakAllStreams(); // обрыв: ридер зовёт восстановление ДО переподключения
        await turn.WaitAsync(TimeSpan.FromSeconds(20)); // журнал восполнил провал

        await OpenCodeControlTests.WaitUntilAsync(() =>
            messages.OfType<TextDeltaMessage>().Count(t => t.Text == "после-провала") == 1);
        await Task.Delay(300); // страховка: дублей не появится

        messages.OfType<TextDeltaMessage>().Select(t => t.Text)
            .Should().Equal(new[] { "до-обрыва", "после-провала" },
                "блоки восстановлены из журнала?after без дублей и в порядке seq");
        messages.OfType<ToolUseMessage>().Should().HaveCount(1, "карточка инструмента одна");
        messages.OfType<ToolResultMessage>().Should().HaveCount(1);
        var result = messages.OfType<ResultMessage>().Single();
        result.Subtype.Should().Be("success");
        server.CreatedSessions.Should().Be(1, "восстановление сессию не пересоздаёт");
        messages.OfType<ErrorMessage>().Should().BeEmpty();
        await session.DisposeAsync();
    }

    // ─── C-H4B-4: терминал в окне журнал→SSE не теряется (Expectation не виснет) ────────────────

    [Fact]
    public async Task ТерминалВОкнеЖурналДоПереподключенияНеТеряется()
    {
        var (session, server, messages) = await CreateSessionAsync();
        await session.StartAsync();
        var (turn, sid) = await OpenCodeControlTests.StartTurnAsync(session, server, 1);

        // Шлюз журнала: двойник замирает после снимка watermark. Поток рвётся — ридер
        // обязан ПЕРЕПОДКЛЮЧИТЬСЯ и только потом запросить журнал («подписка до
        // чтения», блокер C-H4B-4): снимок снят ПОСЛЕ подключения, события после него
        // накрывает живой поток.
        server.HoldLogSnapshot = true;
        server.BreakAllStreams();

        server.LogSnapshotReached.Wait(TimeSpan.FromSeconds(5)).Should().BeTrue(
            "журнал запрошен после разрыва потока (при новом порядке — после переподключения)");

        // Терминал «в окне»: записан, пока проигрыш журнала заперт. При старом порядке
        // (провал ДО переподключения) он потерялся бы навсегда — живой поток ещё не
        // подключён, а снимок watermark уже снят: WaitForTerminalAsync без таймаута
        // висел бы вечно (блокер C-H4B-4).
        server.RecordDurable(sid, OpenCodeContract.EvExecutionSucceeded, new { sessionID = sid });
        server.HoldLogSnapshot = false;
        server.LogSnapshotRelease.Set();

        await turn.WaitAsync(TimeSpan.FromSeconds(10));
        messages.OfType<ResultMessage>().Single().Subtype.Should().Be("success",
            "терминал в окне подхвачен (журнал или живой поток) — ожидание не висит");
        await session.DisposeAsync();
    }

    // ─── c2: 404 на восстановлении — сессия НЕ создаётся, ход рвётся честной ошибкой ────────

    [Fact]
    public async Task СессияПотерянаЧестнаяОстановкаБезПересоздания()
    {
        var (session, server, messages) = await CreateSessionAsync();
        await session.StartAsync();
        var (turn, sid) = await OpenCodeControlTests.StartTurnAsync(session, server, 1);

        server.SessionGone = true; // сессия утрачена на сервере: журнал/pending → 404
        server.BreakAllStreams();

        await turn.WaitAsync(TimeSpan.FromSeconds(20));

        messages.OfType<ErrorMessage>().Should().ContainSingle(e => e.Text.Contains("потеряна"),
            "404 на восстановлении — честная остановка хода");
        messages.OfType<ResultMessage>().Should().BeEmpty("обрыв не даёт Result(success)");
        server.CreatedSessions.Should().Be(1, "404 НЕ создаёт сессию заново");
        await session.DisposeAsync();
    }

    // ─── c2: чужой sessionID (ServerRace) не применяется ни в потоке, ни при перелисте ───────

    [Fact]
    public async Task ЧужойIdНеПрименяетсяНиПотокомНиПерелистом()
    {
        var (server, process, events, messages) = await StartEventsAsync("ses-native");
        var control = new OpenCodeControl(process, "ses-native");
        var recovery = new OpenCodeRecovery(process, control, events,
            m => { messages.Enqueue(m); return Task.CompletedTask; });

        // Карточки прав/форм — события вывода (фильтр 3 применяется только при активном ходе):
        // армим прогон и старт, иначе свои карточки отбросился бы фильтром поколения.
        events.ArmRun();
        server.RecordDurable("ses-native", OpenCodeContract.EvExecutionStarted, new { sessionID = "ses-native" });
        await OpenCodeControlTests.WaitUntilAsync(() => events.RunActive);

        // Чужой запрос прав и чужая форма (ServerRace-гонка): live-кадры игнорируются
        // (область — sessionID в payload; у формы — вложенный form.sessionID), карточек нет.
        server.AskPermission("ses-native", "per-foreign", "bash", ["rm"], "чужой", sessionIdOverride: "ses-чужой");
        server.CreateForm("ses-native", "frm-foreign", "Чужой вопрос?",
            [new { key = "q" }], sessionIdOverride: "ses-чужой");
        await Task.Delay(300);
        messages.OfType<PermissionRequestMessage>().Should().BeEmpty();
        messages.OfType<AskQuestionMessage>().Should().BeEmpty();

        // Своя карточка: дошла до ленты живьём; перелист после разрыва её НЕ дублирует.
        server.AskPermission("ses-native", "per-own", "bash", ["ls"], "свой");
        await OpenCodeControlTests.WaitUntilAsync(
            () => messages.OfType<PermissionRequestMessage>().Any(m => m.RequestId == "per-own"));
        var outcome = await recovery.ReplayGapAsync();
        outcome.Should().Be(OpenCodeRecoveryOutcome.Ok);
        await Task.Delay(200);
        messages.OfType<PermissionRequestMessage>().Should().HaveCount(1,
            "перелист не дублирует карточку, дошедшую до ленты");
        messages.OfType<PermissionRequestMessage>().Should()
            .NotContain(m => m.RequestId == "per-foreign",
                "чужая запись pending-списка при перелисте отбрасывается по области");
        await events.DisposeAsync();
    }

    // ─── c3/RecoveryRace: неизвестный исход — НОЛЬ повторов, сверка по сохранённому ID ──────

    [Fact]
    public async Task RecoveryRaceНеизвестныйИсходНольПовторовСверкаПоId()
    {
        var (session, server, messages) = await CreateSessionAsync();
        await session.StartAsync();
        // Действие состоялось (записано в историю), ответ потерян: 500 после записи.
        server.PromptFail = OpenCodeControlTests.FakeOpenCodeControlServer.PromptFailMode.Fail500AfterRecord;

        var send = session.SendMessageAsync("рискованный ход");
        await OpenCodeControlTests.WaitForQueueCountAsync(server.Prompts, 1);
        // Сверка по сохранённому ID состоялась (GET /message/{id}) — до любых выводов.
        await OpenCodeControlTests.WaitUntilAsync(() => server.MessageGets.Count >= 1);

        var sid = OpenCodeControlTests.NativeId(server);
        server.RecordDurable(sid, OpenCodeContract.EvExecutionStarted, new { sessionID = sid });
        await OpenCodeControlTests.WaitUntilAsync(() => session.HasLiveTurn);
        server.RecordDurable(sid, OpenCodeContract.EvExecutionSucceeded, new { sessionID = sid });
        await send.WaitAsync(TimeSpan.FromSeconds(10));

        server.Prompts.Should().HaveCount(1, "ноль повторов при неизвестном исходе — один POST действия");
        server.MessageGets.Should().HaveCount(1, "сверка по сохранённому ID — GET истории");
        messages.OfType<ResultMessage>().Single().Subtype.Should().Be("success",
            "постановка состоялась — ход дожил до терминала");
        await session.DisposeAsync();
    }

    // ─── c3/RecoveryRace: исход «не состоялась» (500 без записи) — явный отказ ──────────────

    [Fact]
    public async Task ПостановкаНеСостояласьЯвныйОтказ()
    {
        var (session, server, messages) = await CreateSessionAsync();
        await session.StartAsync();
        server.PromptFail = OpenCodeControlTests.FakeOpenCodeControlServer.PromptFailMode.Fail500WithoutRecord;

        var refusal = await Assert.ThrowsAsync<InvalidOperationException>(
            () => session.SendMessageAsync("ход"));
        refusal.Message.Should().Contain("не состоялась");
        server.Prompts.Should().HaveCount(1, "POST был — но действие в историю не записано");
        server.MessageGets.Should().HaveCount(1, "сверка по ID состоялась");
        session.HasLiveTurn.Should().BeFalse("ожидатель не висит: постановка не состоялась");
        messages.OfType<ResultMessage>().Should().BeEmpty();
        await session.DisposeAsync();
    }

    // ─── c3/RecoveryRace: сверка недоступна — явная остановка, а не повтор ───────────────────

    [Fact]
    public async Task СверкаНедоступнаяЯвнаяОстановкаБезПовтора()
    {
        var (session, server, messages) = await CreateSessionAsync();
        await session.StartAsync();
        server.PromptFail = OpenCodeControlTests.FakeOpenCodeControlServer.PromptFailMode.Fail500AfterRecord;
        server.MessageGetBreak = true; // история недоступна: сверка невозможна

        var stop = await Assert.ThrowsAsync<InvalidOperationException>(
            () => session.SendMessageAsync("ход"));
        stop.Message.Should().Contain("неизвестен",
            "неопределённость — явная остановка, а не повтор действия и не молчаливый успех");
        await OpenCodeControlTests.WaitUntilAsync(() => server.MessageGets.Count >= 1);
        server.Prompts.Should().HaveCount(1, "повтора нет — даже при недоступной сверке");
        session.HasLiveTurn.Should().BeFalse();
        messages.OfType<ResultMessage>().Should().BeEmpty();
        await session.DisposeAsync();
    }

    // ─── c2: сжатие — контрольные факты, пара вызов/результат, журнал модели ────────────────

    [Fact]
    public async Task СжатиеКонтрольныеФактыПорядокПарыИЖурналМодели()
    {
        var (server, _, events, messages) = await StartEventsAsync("ses-comp");
        events.ArmRun();
        server.RecordDurable("ses-comp", OpenCodeContract.EvExecutionStarted, new { sessionID = "ses-comp" });
        await OpenCodeControlTests.WaitUntilAsync(() => events.RunActive);

        // Индикатор «Сжимаю…» (словарь фронта: status=compacting).
        server.RecordDurable("ses-comp", OpenCodeContract.EvCompactionStarted, new { sessionID = "ses-comp" });
        await OpenCodeControlTests.WaitUntilAsync(
            () => messages.OfType<CompactStatusMessage>().Any(m => m.Status == "compacting"));

        // Пара вызов/результат (§5.10: порядок tool_use/tool_result и соседних блоков сохранён).
        server.RecordDurable("ses-comp", OpenCodeContract.EvToolInputStarted,
            new { sessionID = "ses-comp", id = "t1", name = "Bash" });
        server.RecordDurable("ses-comp", OpenCodeContract.EvToolSuccess,
            new { sessionID = "ses-comp", id = "t1", content = new[] { new { type = "text", text = "результат" } } });
        await OpenCodeControlTests.WaitUntilAsync(() => messages.OfType<ToolResultMessage>().Any());

        // Граница сжатия: контрольный факт — модель сжатия из журнала (сверка c2).
        server.RecordDurable("ses-comp", OpenCodeContract.EvCompactionEnded, new
        {
            sessionID = "ses-comp",
            reason = "manual",
            model = new { id = "deepseek-v4-pro" },
            native = "deepseek-v4-pro",
            text = "сжатый контекст",
            cost = 0.02,
            tokens = new { input = 100, output = 20 },
        });
        await OpenCodeControlTests.WaitUntilAsync(() => messages.OfType<CompactBoundaryMessage>().Any());
        await OpenCodeControlTests.WaitUntilAsync(
            () => messages.OfType<CompactStatusMessage>().Any(m => m.Status == "completed"));

        var boundary = messages.OfType<CompactBoundaryMessage>().Single();
        boundary.Trigger.Should().Be("manual");
        events.LastCompactionModel.Should().Be("deepseek-v4-pro",
            "модель сжатия сверена с журналом (c2), а не с обещанием HTTP");

        // Порядок блоков §5.10: compacting → карточка инструмента → результат → граница.
        // Снимок очереди: порядок вставки FIFO, гонка с ридером исключена.
        var feed = messages.ToArray();
        var idxCompacting = Array.FindIndex(feed, m => m is CompactStatusMessage s && s.Status == "compacting");
        var idxToolUse = Array.FindIndex(feed, m => m is ToolUseMessage tu && tu.Id == "t1");
        var idxToolResult = Array.FindIndex(feed, m => m is ToolResultMessage tr && tr.ToolUseId == "t1");
        var idxBoundary = Array.FindIndex(feed, m => m is CompactBoundaryMessage);
        idxCompacting.Should().BeGreaterThanOrEqualTo(0).And.BeLessThan(idxToolUse);
        idxToolUse.Should().BeLessThan(idxToolResult);
        idxToolResult.Should().BeLessThan(idxBoundary);

        // Ошибка сжатия — в ленту (failed + текст ошибки).
        server.RecordDurable("ses-comp", OpenCodeContract.EvCompactionFailed, new
        {
            sessionID = "ses-comp",
            reason = "manual",
            error = new { message = "мало контекста" },
        });
        await OpenCodeControlTests.WaitUntilAsync(
            () => messages.OfType<CompactStatusMessage>().Any(m => m.Status == "failed"));
        messages.OfType<CompactStatusMessage>().First(m => m.Status == "failed")
            .CompactError.Should().Be("мало контекста");

        // Журнал выбора модели (сверка c2): durable session.model.selected.
        server.RecordDurable("ses-comp", OpenCodeContract.EvModelSelected, new
        {
            sessionID = "ses-comp",
            model = new { id = "deepseek-v4-max", providerID = "ccs-gw" },
        });
        await OpenCodeControlTests.WaitUntilAsync(() => events.SelectedModel == "deepseek-v4-max");

        server.RecordDurable("ses-comp", OpenCodeContract.EvExecutionSucceeded, new { sessionID = "ses-comp" });
        await OpenCodeControlTests.WaitUntilAsync(() => events.LastTerminal == OpenCodeRunTerminal.Succeeded);
        await events.DisposeAsync();
    }

    // ─── c2: сжатие из простоя — control-элемент inbox с пробуждением (POST /compact) ────────

    [Fact]
    public async Task СжатиеИзПростояКонтрольЭлементInbox()
    {
        var (session, server, messages) = await CreateSessionAsync();
        await session.StartAsync();
        var sid = OpenCodeControlTests.NativeId(server);

        await session.CompactAsync();
        await OpenCodeControlTests.WaitForQueueCountAsync(server.Compacts, 1);
        var rec = server.Compacts.Single();
        rec.Sid.Should().Be(sid);
        rec.Delivery.Should().Be("steer", "сжатие — control-элемент inbox с пробуждением движка");
        rec.Id.Should().StartWith("msg_", "id сжатия — ключ идемпотентности паттерна тега");

        // Индикатор в ленту приходит durable-событием compaction.started.
        server.RecordDurable(sid, OpenCodeContract.EvCompactionStarted, new { sessionID = sid });
        await OpenCodeControlTests.WaitUntilAsync(
            () => messages.OfType<CompactStatusMessage>().Any(m => m.Status == "compacting"));
        await session.DisposeAsync();
    }
}