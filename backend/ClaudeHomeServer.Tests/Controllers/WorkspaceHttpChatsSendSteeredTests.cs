using System.Net;
using System.Net.Http.Json;
using System.Reflection;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Sessions;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;
using Moq;

namespace ClaudeHomeServer.Tests.Controllers;

/// <summary>
/// AG-1 доработка (вердикт ревью 287e0d21, M1): исход SendOutcome.Steered замапплен явной
/// веткой в обеих внешних точках — REST 202 {status:"steered"} и такой же JSON в http-тулсете.
/// Инвариант: внешний контракт различает «принято в идущий ход» и «ход продолжается» —
/// провал в дефолтный {status:"running"} обещал бы результат через chats_history там, где
/// его нет по построению (AG-3 производит Steered; stdio-модель чинила бы вызов по ложной
/// причине). Ядро (допуск и фолбэки) — AG-3; здесь ровно внешняя ветка.
///
/// Занятый получатель — тот же допуск, что в бою: Working + мокадтер (TrySteerAsync=Accepted)
/// + живой TurnWaiter (AG-3: без живого ожидателя агентский стир не допускается). Флаг
/// mid-turn-steering — по владельцу цели; вызыватель — живой чат того же владельца (MCP-путь).
///
/// Мутации (каждая краснит ровно названное):
/// • убрать ветку Steered в SessionMessagesController — краснеет REST-тест (status=running);
/// • убрать ветку Steered в WorkspaceToolset — краснеет MCP-тест;
/// • заменить hint на текст running-ветки — краснеют оба по hint;
/// • вернуть дефолт Preempt в резолвере (flag-ON без параметров) — краснеет флаг-ON тест.
/// </summary>
[Trait("Category", "Host")]
public class WorkspaceHttpChatsSendSteeredTests : IClassFixture<WorkspaceHttpChatsSendSteeredTests.Hosts>
{
    /// <summary>
    /// Хост на весь класс (вложенная фикстура), а не на тест: раньше класс поднимал полный хост на
    /// каждый тест — это вес класса под параллелью, а не проверка (сторож HostPerClassRatchet).
    /// Общее состояние тесты не делят: каждый сам ставит флаг владельца и заводит свои чаты,
    /// обращается только к своим id — сброс стора в конструкторе не нужен. Клиент — свой на
    /// тест-экземпляр: конструктор xUnit выполняется перед каждым тестом.
    /// </summary>
    public sealed class Hosts : TestWebApplicationFactory
    {
    }

    private const string SteeredHint = "принято в идущий ход; отдельного ответа на эту реплику не будет";

    private readonly TestWebApplicationFactory _factory;

    public WorkspaceHttpChatsSendSteeredTests(Hosts hosts) => _factory = hosts;

    private HttpClient Client => _factory.CreateAuthenticatedClient();

    private SessionManager Sessions => _factory.Services.GetRequiredService<SessionManager>();

    private string OwnerId => _factory.Services.GetRequiredService<UserStore>()
        .FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;

    private void SetFlag(bool on) =>
        _factory.Services.GetRequiredService<UserStore>()
            .SetFeatureFlag(OwnerId, FeatureFlagKeys.MidTurnSteering, on);

    private static async Task<string> CreateChatAsync(HttpClient client)
    {
        var resp = await client.PostAsJsonAsync("/api/chats", new { mode = "auto" });
        resp.EnsureSuccessStatusCode();
        return JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;
    }

    private static async Task<JsonElement> CallToolAsync(HttpClient client, string sessionId,
        string tool, object args)
    {
        var resp = await client.AsCaller(sessionId).PostAsJsonAsync($"/mcp/wsp/{sessionId}", new
        {
            jsonrpc = "2.0",
            id = 1,
            method = "tools/call",
            @params = new { name = tool, arguments = args },
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        return JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
    }

    private static string TextOf(JsonElement rpc) =>
        rpc.GetProperty("result").GetProperty("content")[0].GetProperty("text").GetString()!;

    private static bool IsError(JsonElement rpc) =>
        rpc.GetProperty("result").TryGetProperty("isError", out var e) && e.GetBoolean();

    // Занятый получатель с допуском AG-3: Working + подставной адаптер (стир принимается) +
    // живой TurnWaiter — тот же рефлексивный приём, что у SetWorkingAdapter в
    // WorkspaceHttpChatsSendPreemptTests; без ожидателя агентский стир отрезан предикатом.
    private Mock<ILlmSessionAdapter> SetSteerableWorking(string sessionId)
    {
        var field = typeof(SessionManager).GetProperty("_sessions",
            BindingFlags.NonPublic | BindingFlags.Instance)!;
        var map = (System.Collections.IDictionary)field.GetValue(Sessions)!;
        var entry = map[sessionId]!;
        var adapter = new Mock<ILlmSessionAdapter>();
        adapter.SetupGet(a => a.Info).Returns((Session)entry.GetType().GetField("Info")!.GetValue(entry)!);
        adapter.SetupGet(a => a.HasLiveTurn).Returns(true);
        adapter.SetupGet(a => a.OrchestrationActive).Returns(false);
        adapter.Setup(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>()))
            .ReturnsAsync(SteerOutcome.Accepted);
        entry.GetType().GetField("Process")!.SetValue(entry, adapter.Object);
        entry.GetType().GetField("TurnWaiter")!.SetValue(entry,
            new TaskCompletionSource<TurnResult>(TaskCreationOptions.RunContinuationsAsynchronously));
        Sessions.GetById(sessionId)!.Status = SessionStatus.Working;
        return adapter;
    }

    // Доказанный auto-ход исполнителя (R1-2/R1-3): Working + per-turn маркер + fenced-адаптер,
    // awaited-ожидателя нет по построению. Откроется ли допуск, решает флаг цели — он и есть
    // предмет этих двух проб: внешний контракт REST не меняется (steered/queued).
    private Mock<ILlmSessionAdapter> SetAutoSteerableWorking(string sessionId)
    {
        var entry = GetEntry(sessionId);
        var session = (Session)entry.GetType().GetField("Info")!.GetValue(entry)!;
        session.TaskExecution = true;
        session.TaskId = "task-auto-steer";
        var adapter = new Mock<ILlmSessionAdapter>();
        adapter.SetupGet(a => a.Info).Returns(session);
        adapter.SetupGet(a => a.HasLiveTurn).Returns(true);
        adapter.SetupGet(a => a.OrchestrationActive).Returns(false);
        adapter.SetupGet(a => a.SubmittedTurnSeq).Returns(7L);
        adapter.Setup(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>())).Returns(Task.CompletedTask);
        var fenced = adapter.As<ITurnFencedSteeringAdapter>();
        fenced.Setup(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>(), It.IsAny<long>()))
            .ReturnsAsync(SteerOutcome.Accepted);
        entry.GetType().GetField("Process")!.SetValue(entry, adapter.Object);
        entry.GetType().GetField("TurnWaiter")!.SetValue(entry, null);
        entry.GetType().GetField("ActiveTaskExecutorAutoTurn")!.SetValue(entry, true);
        session.Status = SessionStatus.Working;
        return adapter;
    }

    private object GetEntry(string sessionId)
    {
        var field = typeof(SessionManager).GetProperty("_sessions",
            BindingFlags.NonPublic | BindingFlags.Instance)!;
        var map = (System.Collections.IDictionary)field.GetValue(Sessions)!;
        return map[sessionId]!;
    }

    /// <summary>
    /// Проба из вердикта: вызов на занятом чате при включённом флаге (без явных параметров —
    /// доверенный живой вызыватель) даёт именно {status:"steered"} с подсказкой о принятии,
    /// а не {status:"running"}. Побочные эффекты допустимы ровно как у стира: ни очереди,
    /// ни Interrupt, ожидатель жив.
    /// </summary>
    [Fact]
    public async Task ChatsSend_ФлагВключёнБезПараметров_MCPОтвечаетSteered()
    {
        var client = Client;
        SetFlag(true);
        var caller = await CreateChatAsync(client);
        var target = await CreateChatAsync(client);
        var adapter = SetSteerableWorking(target);

        var result = await CallToolAsync(client, caller, "chats_send",
            new { sessionId = target, text = "уточнение к идущему ходу", wait = "none" });

        IsError(result).Should().BeFalse(TextOf(result));
        var body = JsonDocument.Parse(TextOf(result)).RootElement;
        body.GetProperty("status").GetString().Should().Be("steered",
            "принятие в идущий ход — отдельный статус, не дефолтный running");
        body.GetProperty("hint").GetString().Should().Be(SteeredHint,
            "текст не обещает ответа модели: «результат позже через chats_history» здесь — ложь");

        Sessions.GetVisiblePending(target).Should().BeEmpty("стир не ставит сообщение в очередь");
        adapter.Verify(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>()), Times.Once);
        adapter.Verify(a => a.Interrupt(), Times.Never(), "стир не рвёт идущий ход");
        var entry = GetEntry(target);
        var waiter = (TaskCompletionSource<TurnResult>?)entry
            .GetType().GetField("TurnWaiter")!.GetValue(entry);
        ((object?)waiter).Should().NotBeNull("результат держит исходный ожидатель — стир нового не создаёт");
        waiter!.Task.IsCompleted.Should().BeFalse(
            "этот вызов не резолвит чужой ход: отдельного ответа на реплику нет");
    }

    /// <summary>
    /// Та же ветка в REST-канале: 202 {status:"steered"} при явном deliver=steer (параметр
    /// старше флага — флаг выключен). X-Agent-Depth — фолбэк глубины для прямых REST-вызовов
    /// без сессии-вызывателя: без неё подача не доверенный агент и предикат ядра отрезает её
    /// в очередь. Мутация «убрать ветку Steered в контроллере» краснит ровно этот тест.
    /// </summary>
    [Fact]
    public async Task ChatsSend_ЯвныйDeliverSteer_RESTОтвечает202Steered()
    {
        var client = Client;
        SetFlag(false);
        var target = await CreateChatAsync(client);
        var adapter = SetSteerableWorking(target);

        using var req = new HttpRequestMessage(HttpMethod.Post, $"/api/sessions/{target}/messages");
        req.Headers.TryAddWithoutValidation("X-Agent-Depth", "1");
        req.Content = new StringContent(JsonSerializer.Serialize(
            new { text = "уточнение к идущему ходу", wait = "none", deliver = "steer" }),
            System.Text.Encoding.UTF8, "application/json");
        var resp = await client.SendAsync(req);

        resp.StatusCode.Should().Be(HttpStatusCode.Accepted);
        var body = JsonDocument.Parse(await resp.Content.ReadAsStringAsync()).RootElement;
        body.GetProperty("status").GetString().Should().Be("steered");
        body.GetProperty("hint").GetString().Should().Be(SteeredHint);

        Sessions.GetVisiblePending(target).Should().BeEmpty();
        adapter.Verify(a => a.Interrupt(), Times.Never());
    }

    /// <summary>
    /// Обратная половина критерия: при выключенном флаге и без явных параметров — прежнее
    /// поведение без изменений: 202 {status:"queued"} + Interrupt идущего хода (тот же
    /// контракт, что держался до AG-серии).
    /// </summary>
    [Fact]
    public async Task ChatsSend_ФлагВыключенБезПараметров_ПрежнийКонтрактQueued()
    {
        var client = Client;
        SetFlag(false);
        var caller = await CreateChatAsync(client);
        var target = await CreateChatAsync(client);
        var adapter = SetSteerableWorking(target);

        var result = await CallToolAsync(client, caller, "chats_send",
            new { sessionId = target, text = "срочный доклад", wait = "none" });

        IsError(result).Should().BeFalse(TextOf(result));
        var body = JsonDocument.Parse(TextOf(result)).RootElement;
        body.GetProperty("status").GetString().Should().Be("queued",
            "flag dark — прежний дефолт Preempt: доставка в очередь, не стир");
        adapter.Verify(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>()), Times.Never(),
            "при выключенном флаге стир не пробуется вовсе");
        adapter.Verify(a => a.Interrupt(), Times.Once(), "прежний дефолт прерывает идущий ход");
    }

    /// <summary>
    /// R1-4, auto ON: явный deliver=steer в доказанный auto-ход исполнителя при включённом
    /// флаге цели. Допуск узкий (R1-3) — тот же внешний ответ {status:"steered"}; legacy-метод
    /// не зовётся, очередь пуста, Interrupt нет, ожидателя нет.
    /// </summary>
    [Fact]
    public async Task ChatsSend_AutoХодИсполнителя_ФлагВключён_Steered()
    {
        var client = Client;
        SetFlag(true);
        var target = await CreateChatAsync(client);
        var adapter = SetAutoSteerableWorking(target);

        using var req = new HttpRequestMessage(HttpMethod.Post, $"/api/sessions/{target}/messages");
        req.Headers.TryAddWithoutValidation("X-Agent-Depth", "1");
        req.Content = new StringContent(JsonSerializer.Serialize(
            new { text = "срочная поправка исполнителю", wait = "none", deliver = "steer" }),
            System.Text.Encoding.UTF8, "application/json");
        var resp = await client.SendAsync(req);

        resp.StatusCode.Should().Be(HttpStatusCode.Accepted);
        var body = JsonDocument.Parse(await resp.Content.ReadAsStringAsync()).RootElement;
        body.GetProperty("status").GetString().Should().Be("steered",
            "auto-ход исполнителя принял уточнение через fenced-шов");
        Sessions.GetPending(target).Should().BeEmpty("стир не ставит сообщение в очередь");
        adapter.Verify(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>()), Times.Never(),
            "старый двухаргументный путь для auto не зовётся");
        adapter.Verify(a => a.Interrupt(), Times.Never(), "стир не рвёт рабочий ход");
        var entry = GetEntry(target);
        var waiter = (TaskCompletionSource<TurnResult>?)entry
            .GetType().GetField("TurnWaiter")!.GetValue(entry);
        ((object?)waiter).Should().BeNull("ожидателя у auto-хода нет и стир его не заводит");
    }

    /// <summary>
    /// R1-4, auto OFF: тот же явный deliver=steer в тот же auto-ход, но флаг цели выключен —
    /// прежняя очередь, ровно одна Agent-запись. Режим Steer не рвёт ход и при недопуске:
    /// Interrupt=0, ожидателя нет, legacy не зовётся.
    /// </summary>
    [Fact]
    public async Task ChatsSend_AutoХодИсполнителя_ФлагВыключен_QueuedБезInterrupt()
    {
        var client = Client;
        SetFlag(false);
        var target = await CreateChatAsync(client);
        var adapter = SetAutoSteerableWorking(target);

        using var req = new HttpRequestMessage(HttpMethod.Post, $"/api/sessions/{target}/messages");
        req.Headers.TryAddWithoutValidation("X-Agent-Depth", "1");
        req.Content = new StringContent(JsonSerializer.Serialize(
            new { text = "срочная поправка исполнителю", wait = "none", deliver = "steer" }),
            System.Text.Encoding.UTF8, "application/json");
        var resp = await client.SendAsync(req);

        resp.StatusCode.Should().Be(HttpStatusCode.Accepted);
        var body = JsonDocument.Parse(await resp.Content.ReadAsStringAsync()).RootElement;
        body.GetProperty("status").GetString().Should().Be("queued",
            "без разрешения флага auto-допуск закрыт — прежняя очередь");
        Sessions.GetPending(target).Should().ContainSingle().Which.Kind.Should().Be(PendingKind.Agent,
            "ровно одна Agent-запись");
        adapter.Verify(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>()), Times.Never());
        adapter.Verify(a => a.Interrupt(), Times.Never(), "Steer не рвёт ход даже при недопуске");
        var entry = GetEntry(target);
        var waiter = (TaskCompletionSource<TurnResult>?)entry
            .GetType().GetField("TurnWaiter")!.GetValue(entry);
        ((object?)waiter).Should().BeNull("ожидатель не заводится");
    }
}
