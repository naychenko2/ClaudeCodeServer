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
/// AG-2 доработка (вердикт ревью eb2db70d, M1): режим steer не прерывает ни Working, ни Waiting
/// цели — сквозным тестом на цель в Waiting через боевой вход (MCP chats_send, параметры не
/// переданы, флаг владельца цели). До AG-3 Steer доезжал до ядра как preempt=false, а
/// TurnIntake прерывал Waiting при любом preempt: «уточнение» убивало ход на карточке
/// разрешения, не доставившись. AG-3 провёл режим как таковой (DeliveryMode) и снял interim-
/// перевод; здесь — доказательство инварианта на внешнем контракте:
/// • флаг ON, параметров нет → резолвер Steer → предикат ядра отрезает Waiting → ровно одна
///   агентская запись в очереди, ни TrySteerAsync, ни Interrupt (разрез 92e77822 §2);
/// • флаг OFF → прежнее поведение целиком: queued + одна запись + прерывание Waiting (тот же
///   контракт, что держался до AG-серии);
/// • флаг OFF, цель — чат-штаб → прежние цифры квоты: единица списана и не возвращена
///   (принято в очередь), прерывания нет и раньше (общий гейт штаба).
///
/// Мутации (проверены в копии, каждая краснит ровно названный тест):
/// • убрать `mode != DeliveryMode.Steer` из условия прерывания (TurnIntake.cs:1244) —
///   краснеет ровно флаг-ON тест (Interrupt на Waiting-цели);
/// • заменить то же звено `(mode == Preempt || status is Waiting)` на
///   `mode == Preempt && status is Working` — краснеет ровно флаг-OFF тест (нет Interrupt
///   на Waiting-цели);
/// • ослабить условие рефанда до любого `Queued` (SessionMessagingService.cs:198) —
///   краснеет ровно тест квоты (единица возвращена: 0 вместо 1).
/// </summary>
[Trait("Category", "Host")]
public class WorkspaceHttpChatsSendWaitingTests : IClassFixture<WorkspaceHttpChatsSendWaitingTests.Hosts>
{
    /// <summary>
    /// Хост на весь класс (вложенная фикстура), а не на тест: раньше класс поднимал полный хост на
    /// каждый тест — это вес класса под параллелью, а не проверка (сторож HostPerClassRatchet).
    /// Общее состояние тесты не делят: каждый сам ставит флаг владельца, заводит свой чат/свою
    /// персону-координатор с уникальным тегом и обращается только к своим id — сброс стора в
    /// конструкторе не нужен. Клиент — свой на тест-экземпляр: конструктор xUnit выполняется
    /// перед каждым тестом.
    /// </summary>
    public sealed class Hosts : TestWebApplicationFactory
    {
    }

    private readonly TestWebApplicationFactory _factory;

    public WorkspaceHttpChatsSendWaitingTests(Hosts hosts) => _factory = hosts;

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

    private object GetEntry(string sessionId)
    {
        var field = typeof(SessionManager).GetProperty("_sessions",
            BindingFlags.NonPublic | BindingFlags.Instance)!;
        var map = (System.Collections.IDictionary)field.GetValue(Sessions)!;
        return map[sessionId]!;
    }

    // Занятый получатель на карточке разрешения: статус Waiting + подставной адаптер на месте
    // процесса — Interrupt верифицируется на моке, живой CLI не поднимается (тот же приём, что
    // SetWorkingAdapter в WorkspaceHttpChatsSendPreemptTests). Живого TurnWaiter нет: стир
    // здесь не нужен вовсе — по инварианту он не допускается к Waiting.
    private Mock<ILlmSessionAdapter> SetWaitingAdapter(string sessionId)
    {
        var entry = GetEntry(sessionId);
        var adapter = new Mock<ILlmSessionAdapter>();
        adapter.SetupGet(a => a.Info).Returns((Session)entry.GetType().GetField("Info")!.GetValue(entry)!);
        adapter.SetupGet(a => a.HasLiveTurn).Returns(true);
        adapter.SetupGet(a => a.OrchestrationActive).Returns(false);
        entry.GetType().GetField("Process")!.SetValue(entry, adapter.Object);
        Sessions.GetById(sessionId)!.Status = SessionStatus.Waiting;
        return adapter;
    }

    // Чат-штаб: единственный вид цели, который расходует квоту пробуждения агентом (Э4).
    // Форма — как в ChatsSendAwaitingHumanClearTests.MakeStabChatAsync.
    private async Task<string> MakeStabChatAsync(string projectId, string tag)
    {
        var personas = _factory.Services.GetRequiredService<PersonaManager>();
        var coordinator = personas.Create(OwnerId, "Координатор-" + tag, "Тимлид", null, null, null, null,
            PersonaScope.Project, projectId, null, null, memoryEnabled: false);
        var chat = await Sessions.CreateAsync(projectId, ClaudeMode.Auto, personaId: coordinator.Id);
        await Sessions.SetTeamImplementAsync(chat.Id, enabled: true,
            coordinatorPersonaId: coordinator.Id, userId: OwnerId);
        return chat.Id;
    }

    private int WakeupsUsed(string sessionId)
    {
        var used = 0;
        ((ClaudeHomeServer.Services.Team.ITeamRunState)Sessions)
            .WithTeamState(sessionId, t => { used = t.Budget.WakeupsUsed; return true; });
        return used;
    }

    /// <summary>
    /// Инвариант M1 (разрез 92e77822 §2): цель в Waiting, флаг включён, параметры не переданы →
    /// резолвер даёт Steer, ядро его к Waiting не допускает — ровно одна агентская запись в
    /// очереди, без прерывания чужого хода на карточке разрешения. До правки AG-3 (interim
    /// «Steer как preempt=false») этот же вызов делал Interrupt: «худший из двух режимов».
    /// </summary>
    [Fact]
    public async Task ChatsSend_ФлагВключёнБезПараметров_ЦельВWaiting_НеПрерываетХод()
    {
        var client = Client;
        SetFlag(true);
        var caller = await CreateChatAsync(client);
        var target = await CreateChatAsync(client);
        var adapter = SetWaitingAdapter(target);

        var result = await CallToolAsync(client, caller, "chats_send",
            new { sessionId = target, text = "уточнение к ходу на карточке", wait = "none" });

        IsError(result).Should().BeFalse(TextOf(result));
        JsonDocument.Parse(TextOf(result)).RootElement.GetProperty("status").GetString()
            .Should().Be("queued", "Waiting не стирается: доставка — обычная очередь");
        adapter.Verify(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>()), Times.Never,
            "не-Working в предикат не проходит: стир к Waiting не пробуется вовсе");
        adapter.Verify(a => a.Interrupt(), Times.Never(),
            "steer не рвёт ни Working, ни Waiting (M1): уточнение не убивает чужой ход");
        Sessions.GetPending(target).Should().ContainSingle().Which.Kind.Should().Be(PendingKind.Agent,
            "ровно одна агентская запись: ни дубля, ни прерывания");
    }

    /// <summary>
    /// Обратная половина (п.4 ревью): при выключенном флаге и без параметров — прежнее
    /// поведение целиком: queued + ровно одна запись + прерывание Waiting (ход на карточке
    /// сам не закончится, «не прерывать» там — висеть вечно). Мутация «снять status is
    /// Waiting из условия прерывания» краснит ровно этот тест.
    /// </summary>
    [Fact]
    public async Task ChatsSend_ФлагВыключенБезПараметров_ЦельВWaiting_ПрежнийКонтрактСПрерыванием()
    {
        var client = Client;
        SetFlag(false);
        var caller = await CreateChatAsync(client);
        var target = await CreateChatAsync(client);
        var adapter = SetWaitingAdapter(target);

        var result = await CallToolAsync(client, caller, "chats_send",
            new { sessionId = target, text = "срочный доклад", wait = "none" });

        IsError(result).Should().BeFalse(TextOf(result));
        TextOf(result).Should().Contain("queued");
        adapter.Verify(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>()), Times.Never,
            "при выключенном флаге стир не пробуется");
        adapter.Verify(a => a.Interrupt(), Times.Once(),
            "flag dark — прежний дефолт Preempt: Waiting прерывается, как до AG-серии");
        Sessions.GetPending(target).Should().ContainSingle().Which.Kind.Should().Be(PendingKind.Agent);
    }

    /// <summary>
    /// «Прежние цифры квоты» (п.4 ревью): цель — чат-штаб в Waiting, флаг выключен. Единица
    /// пробуждения списана авансом и НЕ возвращается: сообщение принято в очередь (тот же
    /// список рефанда, что был раньше — Duplicate/QueueFull/Busy/Refused). Прерывания нет и
    /// не было: штаб стир-допуска и агентского прерывания не имеет (общий гейт TeamImplement).
    /// Мутация «добавить Queued в условие рефанда» краснит ровно счётчик здесь.
    /// </summary>
    [Fact]
    public async Task ChatsSend_ФлагВыключенБезПараметров_ШтабВWaiting_ЦифрыКвотыПрежние()
    {
        var client = Client;
        SetFlag(false);
        var caller = await CreateChatAsync(client);
        var dir = Path.Combine(_factory.TempDir, "chatsend_waiting_quota_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(dir);
        var project = await client.PostAsJsonAsync("/api/projects",
            new { name = "ChatsSendWaitingQuota", rootPath = dir, createDirectory = true });
        project.EnsureSuccessStatusCode();
        var projectId = JsonSerializer.Deserialize<JsonElement>(await project.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;
        var stab = await MakeStabChatAsync(projectId, "waiting-quota");
        var adapter = SetWaitingAdapter(stab);
        WakeupsUsed(stab).Should().Be(0, "счётчик до вызова пуст — иначе проверка не проверяет");

        var result = await CallToolAsync(client, caller, "chats_send",
            new { sessionId = stab, text = "доклад координатору на карточке", wait = "none" });

        IsError(result).Should().BeFalse(TextOf(result));
        TextOf(result).Should().Contain("queued");
        Sessions.GetPending(stab).Should().ContainSingle().Which.Kind.Should().Be(PendingKind.Agent);
        adapter.Verify(a => a.Interrupt(), Times.Never(),
            "прежнее поведение штаба: общий гейт TeamImplement не рвёт — и до, и после правки");
        WakeupsUsed(stab).Should().Be(1, "единица не возвращена: принято в очередь — не рефанд");
    }
}
