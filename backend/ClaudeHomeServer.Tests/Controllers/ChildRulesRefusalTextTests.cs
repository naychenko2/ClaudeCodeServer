using System.Globalization;
using System.Net;
using System.Net.Http.Json;
using System.Security.Claims;
using System.Text.Json;
using ClaudeHomeServer.Controllers;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace ClaudeHomeServer.Tests.Controllers;

/// <summary>
/// Г23-д1 (доработка ревью e3f93405, п.1–3): текст отказа первого входа в онбординге правил
/// не обещает уведомления, которого эти точки не рассывают. 409 route_unavailable и 409
/// chat_mismatch события child/route-refusal не публикуют (единственная публикация —
/// ChildModeGate.LogRefusal), поэтому даже при опекуне в профиле ответ обязан быть ровно
/// RefusedTextNoGuardians, а не только «без обещания». Плюс: причина отказа маршрута
/// (ChildRouteDecision.Refusal) попадает в журнал — по ней взрослый отличит «нет маршрута»
/// от «модели не той» и от «нет согласия на риск». И отсутствие реестра провайдеров:
/// контроллер конструируется и без него, а Evaluate на null — fail-closed (409), не 500.
///
/// Отдельный файл: ChildRulesControllerTests.cs занят параллельным шагом Г25 — его правки
/// этим классом не перезаписываются.
/// </summary>
[Trait("Category", "Host")]
public class ChildRulesRefusalTextTests : IClassFixture<ChildRulesRefusalTextTests.Hosts>
{
    public sealed class Hosts : TestWebApplicationFactory
    {
        internal LogSink Sink { get; } = new();

        public Hosts() => ExtraServices = services => services.AddSingleton<ILoggerProvider>(Sink);
    }

    // Запись пула для валидного PUT профиля: сам тест её роняет (мёртвый ключ) — через PUT
    // мёртвый маршрут не завести, валидатор меряет его ChildRoute.Evaluate (тот же приём,
    // что KillRoute в ChildRulesControllerTests).
    private const string KidsKey = "kids-refusal-text-api";
    private const string ChildPassword = "kids-test-password";
    private static readonly TimeZoneInfo Moscow = TimeZoneInfo.FindSystemTimeZoneById("Europe/Moscow");

    private readonly Hosts _hosts;
    private readonly HttpClient _admin;
    private readonly UserStore _users;
    private SessionManager Sessions => _hosts.Services.GetRequiredService<SessionManager>();

    public ChildRulesRefusalTextTests(Hosts hosts)
    {
        _hosts = hosts;
        _hosts.ExtraConfig[$"ClaudeSubscriptions:{KidsKey}:ApiKey"] = "sk-ant-refusal";
        // Ребёнок — container-владелец: корень его чатов лежит в песочнице (CliRoute.ResolveChatRoot);
        // без неё первый же start даёт 503 на «Песочница не настроена» (тот же состав, что у
        // ChildRulesControllerTests).
        ChildTestSubjects.ConfigureSubjectHost(_hosts, "ccs-child-refusal");
        _admin = _hosts.CreateAuthenticatedClient();
        _users = _hosts.Services.GetRequiredService<UserStore>();
    }

    /// <summary>
    /// Ребёнок с опекунем в профиле (адмен — живой пользователь). Именно при опекуне
    /// RefusedTextFor дал бы текст с обещанием — тест проверяет, что эти точки его не дают.
    /// Окно накрывает «сейчас»: до лимитов доходит только тот тест, где маршрут жив
    /// (chat_mismatch), и отказ сверки обязан встать после живых лимитов, а не вместо них.
    /// </summary>
    private async Task<string> NewChildWithGuardian(string name)
    {
        var resp = await _admin.PostAsJsonAsync("/api/users", new
        {
            username = name, password = ChildPassword, role = "user",
            executionEnvironment = ExecutionEnvironments.Container,
        });
        resp.StatusCode.Should().Be(HttpStatusCode.Created);
        var id = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync()).GetProperty("id").GetString()!;

        var guardianId = _users.FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;
        var local = TimeZoneInfo.ConvertTime(DateTimeOffset.UtcNow, Moscow).DateTime;
        var put = await _admin.PutAsJsonAsync($"/api/users/{id}/child-profile", new
        {
            enabled = true, acknowledgeRouteRisk = true,
            guardianUserIds = new[] { guardianId },
            providerKey = KidsKey, model = ChildTestSubjects.TutorModel,
            spaces = new Dictionary<string, object>
            {
                ["lessons"] = new
                {
                    windows = new[] { new { from = local.AddHours(-2).ToString("HH:mm", CultureInfo.InvariantCulture), to = local.AddHours(3).ToString("HH:mm", CultureInfo.InvariantCulture) } },
                    dailyMinutes = 40,
                },
            },
            dailyBudgetUsd = 2m, monthlyBudgetUsd = 40m,
        });
        put.StatusCode.Should().Be(HttpStatusCode.OK);

        var profile = _users.GetById(id)!.ChildMode!;
        profile.GuardianUserIds.Should().NotBeEmpty(
            "без опекуна текст без обещания законен и сам по себе — тест проверяет случай, когда обещание было бы правдой RefusedTextFor");
        return id;
    }

    private HttpClient ChildClient(string name) => _hosts.CreateAuthenticatedClient(name, ChildPassword);

    private static async Task<(HttpStatusCode, JsonElement)> ReadAsync(HttpResponseMessage r)
    {
        var text = await r.Content.ReadAsStringAsync();
        return (r.StatusCode, text.Length > 0 ? JsonSerializer.Deserialize<JsonElement>(text) : default);
    }

    // Отказ первого входа не породил чата онбординга: проверяется конечное состояние.
    private void NoRulesChat(string childId) =>
        Sessions.GetProjectlessChats(childId).Count(s => s.OnboardingKind == OnboardingKinds.ChildRules)
            .Should().Be(0, "отказ стоит до всякого создания чата");

    [Fact]
    public async Task Start_МаршрутМёртв_ОпекунЕсть_409_ТекстБезОбещания_ПричинаВЖурнале()
    {
        var id = await NewChildWithGuardian("kid-refusal-dead-route");
        _users.GetById(id)!.ChildMode!.ProviderKey = "no-such-provider";

        var (status, body) = await ReadAsync(await ChildClient("kid-refusal-dead-route")
            .PostAsync("/api/child/rules/start", null));

        status.Should().Be(HttpStatusCode.Conflict);
        body.GetProperty("code").GetString().Should().Be("route_unavailable");
        body.GetProperty("message").GetString().Should().Be(ChildRoute.RefusedTextNoGuardians,
            "эта точка не публикует child/route-refusal: «уведомление отправлено» было бы ложным обещанием даже при опекуне");

        // Причина отказа — в журнале: по ней взрослый отличит «нет маршрута» от «модели не той»
        // и от «нет согласия на риск» (в ответе внутреннего имени причины нет никогда).
        _hosts.Sink.Snapshot().Should().Contain(
            e => e.Contains(id, StringComparison.Ordinal) &&
                 e.Contains(nameof(ChildRouteRefusal.NoRoute), StringComparison.Ordinal),
            "Refusal маршрута обязан попасть в журнал (п.2 вердикта)");

        NoRulesChat(id);
    }

    [Fact]
    public async Task Start_ЧатНеСверяется_ОпекунЕсть_409_ТекстБезОбещания()
    {
        var id = await NewChildWithGuardian("kid-refusal-stale-chat");
        var client = ChildClient("kid-refusal-stale-chat");

        var first = await ReadAsync(await client.PostAsync("/api/child/rules/start", null));
        first.Item1.Should().Be(HttpStatusCode.OK, "маршрут жив: первый вход обязан открыть чат — иначе к сверке не дойти");
        var sid = first.Item2.GetProperty("sessionId").GetString()!;

        // Маршрут профиля цел, а полей чата в нём нет: резюм вернул бы чат, который не сможет
        // ходить (сверка LaunchMismatch по полям профиля).
        Sessions.GetById(sid)!.Provider = "no-such-provider";
        Sessions.SaveSessions();

        var (status, body) = await ReadAsync(await client.PostAsync("/api/child/rules/start", null));
        status.Should().Be(HttpStatusCode.Conflict);
        body.GetProperty("code").GetString().Should().Be("chat_mismatch");
        body.GetProperty("message").GetString().Should().Be(ChildRoute.RefusedTextNoGuardians,
            "чат правил этой точки рассылки не касается никогда: обещать нечего");
        Sessions.GetById(sid)!.Should().NotBeNull("отказ ничего не тронул: чат на месте");
    }

    [Fact]
    public async Task Start_БезРеестраПровайдеров_409_Не_500_ТотЖеТекст()
    {
        var id = await NewChildWithGuardian("kid-refusal-no-registry");

        // П.3: реестр — необязательная зависимость и передаётся в Evaluate как есть. Через HTTP
        // хоста отсутствие вертикали не сыграть (снять LlmProviderRegistry — обронить состав:
        // Warmup зовёт GetRequiredService), поэтому тот же путь, что делает Start: конструктор
        // из состава хоста, где вместо реестра — null. Без реестра отказывает чистая функция
        // (ChildRoute.cs:147: «providers is null — NoRoute»), а не DI: 409 с причиной,
        // не 500 на неконструируемом контроллере и не исключение наружу.
        var ctor = typeof(ChildRulesController).GetConstructors().Single();
        var args = new object?[ctor.GetParameters().Length];
        foreach (var p in ctor.GetParameters())
        {
            if (p.ParameterType == typeof(LlmProviderRegistry))
            {
                p.HasDefaultValue.Should().BeTrue("реестр обязан быть необязательной зависимостью (п.3)");
                args[p.Position] = null;
                continue;
            }
            var svc = _hosts.Services.GetService(p.ParameterType);
            (svc is not null || p.HasDefaultValue).Should().BeTrue($"параметр {p.Name} берётся из состава или имеет значение по умолчанию");
            args[p.Position] = svc;
        }
        var controller = (ChildRulesController)ctor.Invoke(args);
        controller.ControllerContext = new ControllerContext
        {
            HttpContext = new DefaultHttpContext { User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", id)], "test")) },
        };

        var result = (JsonResult)(await (Task<IActionResult>)typeof(ChildRulesController)
            .GetMethod("Start")!.Invoke(controller, null)!);
        result.StatusCode.Should().Be(409, "без реестра — отказ маршрута (fail-closed), а не 500");
        var body = JsonSerializer.SerializeToElement(result.Value);
        body.GetProperty("code").GetString().Should().Be("route_unavailable");
        body.GetProperty("message").GetString().Should().Be(ChildRoute.RefusedTextNoGuardians);
        NoRulesChat(id);
    }

    // Записи журнала хоста уровня Warning и выше (образец — LogSink из HubDenialCodeTests):
    // тест читает фактические строки контроллера.
    // internal (не private): публичный Hosts держит его в свойстве — тип члена обязан быть
    // не менее доступен, чем сам член (CS0053).
    internal sealed class LogSink : ILoggerProvider
    {
        private readonly List<string> _entries = [];

        public IReadOnlyList<string> Snapshot()
        {
            lock (_entries) return [.. _entries];
        }

        public ILogger CreateLogger(string categoryName) => new Sink(this, categoryName);

        public void Dispose() { }

        private void Add(string entry)
        {
            lock (_entries) _entries.Add(entry);
        }

        private sealed class Sink(LogSink owner, string category) : ILogger
        {
            public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
            public bool IsEnabled(LogLevel logLevel) => logLevel >= LogLevel.Warning;

            public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
                Func<TState, Exception?, string> formatter)
            {
                if (logLevel < LogLevel.Warning) return;
                owner.Add($"{category}: {formatter(state, exception)}");
            }
        }
    }
}
