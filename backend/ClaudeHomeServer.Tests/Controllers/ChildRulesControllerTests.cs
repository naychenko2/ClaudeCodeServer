using System.Globalization;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.ChildMode;
using ClaudeHomeServer.Services.Spend;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

/// <summary>
/// KM-B6b: онбординг правил — POST /api/child/rules/start и POST /api/child/rules/agree
/// (ADR-041 «Контракт», ручки №6–7). Профиль ребёнка заводится боевой админской ручкой
/// (тьютор создаётся ею же), стаб расхода — как у ChildChatsControllerTests. Окна профиля
/// включают «сейчас»: чат правил подчиняется окну и лимитам И3 (rulesExempt снимает только
/// rules_pending), и первый ход тьютора должен иметь шанс состояться.
/// </summary>
[Trait("Category", "Host")]
public class ChildRulesControllerTests : IClassFixture<ChildRulesControllerTests.Hosts>
{
    public sealed class Hosts : TestWebApplicationFactory
    {
        public Hosts() => ExtraServices = services =>
        {
            services.AddSingleton<IOwnerSpendReader>(new FixedSpend());
            // Политика — цепочка обёрток (см. ниже): RacePolicy для одного ребёнка по имени роняет
            // профиль после первого чтения (тот же приём, что у ChildStatusControllerTests);
            // VanishingPolicy поверх неё для другого — гасит профиль после второго успешного
            // чтения с момента взвода тестом. Для всех прочих — точная делегация боевой политике.
            services.AddSingleton<IChildModePolicy>(sp =>
            {
                var users = sp.GetRequiredService<IUserStore>();
                return new VanishingPolicy(new RacePolicy(users), users);
            });
        };
    }

    // Ребёнок теста-гонки: единственный, чей профиль обёртка роняет после первого
    // успешного чтения; остальные имена проходят насквозь без изменений.
    private const string RaceUsername = "kid-rules-denyall-race";

    // Ребёнок теста «профиль пропал между гейтом и записью»: единственный, чей профиль
    // обёртка гасит после второго успешного чтения с момента взвода — гейт и первая
    // проверка контроллера проходят по живому профилю, вторая проверка и запись — уже без него.
    private const string VanishUsername = "kid-rules-profile-vanish";

    /// <summary>
    /// Обёртка боевой политики, воспроизводящая гонку гейта и контроллера — одну из дорог к
    /// ветке DenyAll в контроллере. С Г14 статичный DenyAll-ребёнок доходит до неё и напрямую
    /// (middleware отвечает только за allow-list и его не отсекает), но гонка остаётся отдельной
    /// проверкой той же ветки. Первое успешное чтение профиля RaceUsername отдаётся как есть
    /// (гейт проходит) и сразу роняет профиль в сторе — правка «взрослого» посреди запроса;
    /// следующее чтение (контроллера) — настоящий DenyAll.
    /// </summary>
    private sealed class RacePolicy(IUserStore users) : IChildModePolicy
    {
        private readonly ChildModePolicy _inner = new(users);

        public ChildPolicySnapshot? For(string ownerId)
        {
            var snapshot = _inner.For(ownerId);
            if (snapshot is { DenyAll: false } && users.GetById(ownerId) is { Username: RaceUsername, ChildMode: { } profile })
                profile.TutorPersonaId = ""; // невалиден по IsValid (ChildModePolicy.cs:36) → следующее чтение — DenyAll
            return snapshot;
        }
    }

    /// <summary>
    /// Обёртка над обёрткой (регистрируется только поверх RacePolicy): для VanishingUsername
    /// после второго успешного чтения с момента взвода (Arm() теста перед запросом) гасит
    /// профиль в сторе (ChildMode=null — «отключение режима посреди запроса»). На дороге agree
    /// первое чтение — гейт, второе — проверка контроллера «уже согласованы?»: третья проверка
    /// и запись в сторе профиль уже не видят. Отсчёт с момента взвода делает обёртку
    /// независимой от предшествующих чтений (создание чата через PersonaLayerBuilder читает
    /// политику само — PersonaLayerBuilder.cs:410). Остальные чтения и остальные имена —
    /// точная делегация.
    /// </summary>
    private sealed class VanishingPolicy(IChildModePolicy inner, IUserStore users) : IChildModePolicy
    {
        private bool _armed;
        private int _armedReads;

        public void Arm() => _armed = true;

        public ChildPolicySnapshot? For(string ownerId)
        {
            var snapshot = inner.For(ownerId);
            // For() зовётся по id владельца (sub claim), имя проверяется по стору — как в RacePolicy.
            if (_armed && snapshot is { DenyAll: false } && users.GetById(ownerId) is { Username: VanishUsername } &&
                ++_armedReads == 2)
                users.GetById(ownerId)!.ChildMode = null;
            return snapshot;
        }
    }

    private sealed class FixedSpend : IOwnerSpendReader
    {
        public decimal TodayUsd(string ownerId, TimeZoneInfo timeZone) => 0.1m;
        public decimal MonthUsd(string ownerId, TimeZoneInfo timeZone) => 0.5m;
    }

    private const string KidsKey = "kids-api";
    private const string ChildPassword = "kids-test-password";
    private static readonly TimeZoneInfo Moscow = TimeZoneInfo.FindSystemTimeZoneById("Europe/Moscow");

    private readonly Hosts _hosts;
    private readonly HttpClient _admin;
    private readonly UserStore _users;
    private SessionManager Sessions => _hosts.Services.GetRequiredService<SessionManager>();

    public ChildRulesControllerTests(Hosts hosts)
    {
        _hosts = hosts;
        _hosts.ExtraConfig[$"ClaudeSubscriptions:{KidsKey}:ApiKey"] = "sk-ant-test-kids";
        // Не-Anthropic провайдер с ценой (тот же набор, что у UsersChildProfileTests/ChildRouteKit):
        // тесту смены маршрута (Г25) нужен живой альтернативный маршрут, резолвящийся в реестре
        // хоста, — меняться может только то, что ChildRoute принимает.
        _hosts.ExtraConfig["LlmProviders:deepseek:AnthropicBaseUrl"] = "https://api.deepseek.test/anthropic";
        _hosts.ExtraConfig["LlmProviders:deepseek:ApiKey"] = "sk-ds";
        _hosts.ExtraConfig["LlmProviders:deepseek:Models:0:Id"] = "deepseek-v4-pro";
        _hosts.ExtraConfig["LlmProviders:deepseek:Models:0:PriceInMissPer1M"] = "0.5";
        _hosts.ExtraConfig["LlmProviders:deepseek:Models:0:PriceOutPer1M"] = "1.0";
        // Ребёнок — container-владелец: корень его чатов лежит в песочнице (CliRoute.ResolveChatRoot);
        // чат «Уроков» после согласия (agree → обычный чат пространства) — чат проекта-предмета,
        // ему нужны папка песочницы и рубильник общих проектов.
        ChildTestSubjects.ConfigureSubjectHost(_hosts, "ccs-child-rules");
        _admin = _hosts.CreateAuthenticatedClient();
        _users = _hosts.Services.GetRequiredService<UserStore>();
    }

    /// <summary>
    /// Ребёнок с профилем «lessons»: окном, накрывающим сейчас (иначе окно И3 не пустит первый
    /// ход тьютора), или без окон вовсе — для тестов отказа первого входа (Г23): «входить некуда»
    /// законно и для профиля, и для валидатора (пустые окна — не отказ, ChildProfileValidator.cs:85).
    /// </summary>
    private async Task<string> NewChild(string name, int dailyMinutes = 40, bool withWindow = true)
    {
        var resp = await _admin.PostAsJsonAsync("/api/users", new
        {
            username = name, password = ChildPassword, role = "user",
            executionEnvironment = ExecutionEnvironments.Container,
        });
        resp.StatusCode.Should().Be(HttpStatusCode.Created);
        var id = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync()).GetProperty("id").GetString()!;
        var local = TimeZoneInfo.ConvertTime(DateTimeOffset.UtcNow, Moscow).DateTime;
        var windows = new List<object>();
        if (withWindow)
            windows.Add(new { from = local.AddHours(-2).ToString("HH:mm", CultureInfo.InvariantCulture),
                to = local.AddHours(3).ToString("HH:mm", CultureInfo.InvariantCulture) });
        var put = await _admin.PutAsJsonAsync($"/api/users/{id}/child-profile", new
        {
            enabled = true, acknowledgeRouteRisk = true, providerKey = KidsKey, model = ChildTestSubjects.TutorModel,
            spaces = new Dictionary<string, object> { ["lessons"] = new { windows, dailyMinutes } },
            dailyBudgetUsd = 2m, monthlyBudgetUsd = 40m,
        });
        put.StatusCode.Should().Be(HttpStatusCode.OK);
        ChildTestSubjects.Seed(_hosts.Services, id);
        // Живой маршрут репетитора (И10) — модель его персоны-руководителя: без неё обычный чат
        // «Уроков» (его создают тесты agree) не создан — 409 subject_not_ready.
        ChildTestSubjects.SetTutorModel(_hosts.Services);
        return id;
    }

    /// <summary>
    /// Мёртвый маршрут профиля: ключ поставщика правится в сторе напрямую (тот же приём, что у
    /// RacePolicy) — валидность профиля (ChildModePolicy.IsValid) на резолвимость маршрута не
    /// смотрит, а через PUT такой профиль не завести: валидатор меряет его тем же
    /// ChildRoute.Evaluate (ChildProfileValidator.cs:56).
    /// </summary>
    private void KillRoute(string childId) => _users.GetById(childId)!.ChildMode!.ProviderKey = "no-such-provider";

    private HttpClient ChildClient(string name) => _hosts.CreateAuthenticatedClient(name, ChildPassword);

    private static async Task<(HttpStatusCode Status, JsonElement Body)> ReadAsync(HttpResponseMessage r)
    {
        var text = await r.Content.ReadAsStringAsync();
        return (r.StatusCode, text.Length > 0 ? JsonSerializer.Deserialize<JsonElement>(text) : default);
    }

    // Перегрузка для тестов гонки: pending не ждётся внутри аргументов Task.WhenAll — иначе
    // второй запрос стартует только после ответа первого и гонки нет (тот же приём, что у
    // AgreeAsync в Agree_Parallel_OneWins).
    private static async Task<(HttpStatusCode, JsonElement)> ReadAsync(Task<HttpResponseMessage> pending) =>
        await ReadAsync(await pending);

    private static string CodeOf(JsonElement b) => b.TryGetProperty("code", out var c) ? c.GetString() ?? "" : "";

    // start → 200 с sessionId
    private async Task<string> StartAs(HttpClient client)
    {
        var (status, body) = await ReadAsync(await client.PostAsync("/api/child/rules/start", null));
        status.Should().Be(HttpStatusCode.OK);
        return body.GetProperty("sessionId").GetString()!;
    }

    private async Task<(HttpStatusCode, JsonElement)> AgreeAsync(HttpClient client, string sessionId, string summary) =>
        await ReadAsync(await client.PostAsJsonAsync("/api/child/rules/agree", new { sessionId, summary }));

    // Отказ первого входа не породил чата онбординга: проверяется конечное состояние, а не только
    // код ответа.
    private void NoRulesChat(string childId) =>
        Sessions.GetProjectlessChats(childId).Count(s => s.OnboardingKind == OnboardingKinds.ChildRules)
            .Should().Be(0, "отказ стоит до всякого создания чата");

    // ─── №6: start ───

    [Fact]
    public async Task Start_200_ЗакреплённыеПоляКакУЧатаУроков_ПервоеСообщениеТьютораОбъясняетПравила()
    {
        var id = await NewChild("kid-rules-start");
        var sid = await StartAs(ChildClient("kid-rules-start"));

        var chat = Sessions.GetById(sid)!;
        var profile = _users.GetById(id)!.ChildMode!;
        chat.OwnerId.Should().Be(id);
        chat.ProjectId.Should().BeNull();
        chat.ChildSpace.Should().Be("lessons");
        chat.OnboardingKind.Should().Be(OnboardingKinds.ChildRules);
        chat.PersonaId.Should().Be(profile.TutorPersonaId).And.NotBeNullOrEmpty();
        chat.Provider.Should().Be(KidsKey);
        chat.Model.Should().Be("sonnet");
        chat.Mode.Should().Be(ChildModeLaunch.RequiredMode);

        // «Немого» онбординга нет: тьютор начинает первым, и его затравка пересказывает
        // правила из профиля (дневный предел — факт из него), а не общий текст знакомства.
        var adapter = _hosts.LlmAdapters.Adapters[sid];
        adapter.SentMessages.Should().ContainSingle("старт онбординга запускает ровно один ход тьютора");
        adapter.SentMessages[0].Should().Contain("Системный старт онбординга правил")
            .And.Contain("40 мин", "затравка переносит дневный предел из профиля");
        var history = await Sessions.GetHistoryAsync(sid);
        history.OfType<StoredUserMessage>().Should().Contain(m => m.SystemDirective == true,
            "директива записана в историю служебным сообщением");
    }

    [Fact]
    public async Task Start_Повторный_ТотЖеЧат_БезВторогоХода()
    {
        var id = await NewChild("kid-rules-resume");
        var client = ChildClient("kid-rules-resume");
        var first = await StartAs(client);
        var second = await StartAs(client);

        second.Should().Be(first, "незавершённый чат онбординга возвращается как есть");
        _hosts.LlmAdapters.Adapters[first].SentMessages.Should().ContainSingle(
            "kickoff в полёте (статус Working) — повторный не уходит");
        Sessions.GetProjectlessChats(id).Count(s => s.OnboardingKind == OnboardingKinds.ChildRules)
            .Should().Be(1);
    }

    [Fact]
    public async Task Start_УжеДоговорены_409_rules_already_agreed()
    {
        await NewChild("kid-rules-agreed-first");
        var client = ChildClient("kid-rules-agreed-first");
        var sid = await StartAs(client);
        (await AgreeAsync(client, sid, "Уроки по будням, время меряет сердцебиение.")).Item1
            .Should().Be(HttpStatusCode.OK);

        var (s, b) = await ReadAsync(await client.PostAsync("/api/child/rules/start", null));
        s.Should().Be(HttpStatusCode.Conflict);
        CodeOf(b).Should().Be("rules_already_agreed");
    }

    [Fact]
    public async Task Start_Взрослый_403_not_child()
    {
        var (s, b) = await ReadAsync(await _admin.PostAsync("/api/child/rules/start", null));
        s.Should().Be(HttpStatusCode.Forbidden);
        CodeOf(b).Should().Be("not_child");
    }

    [Fact]
    public async Task Start_ГонкаСГатом_НечитаемыйПрофиль_503_PolicyUnavailable()
    {
        await NewChild(RaceUsername);
        // Единственная достижимая через HTTP дорога к «профиль не читается»: гейт читает
        // профиль валидным и пропускает запрос; к чтению контроллера он уже нечитаем
        // (RacePolicy — «правка взрослого» посреди запроса). Ответ — 503, не 403 гейта и не 500.
        var (s, b) = await ReadAsync(await ChildClient(RaceUsername).PostAsync("/api/child/rules/start", null));
        s.Should().Be(HttpStatusCode.ServiceUnavailable);
        CodeOf(b).Should().Be("policy_unavailable");
    }

    [Fact]
    public async Task Start_Parallel_CreatesOneChat()
    {
        var id = await NewChild("kid-rules-race-start");
        var client = ChildClient("kid-rules-race-start");
        var ids = await Task.WhenAll(StartAs(client), StartAs(client));
        ids[1].Should().Be(ids[0], "два start под локами ownerId — один чат онбординга");
        Sessions.GetProjectlessChats(id).Count(s => s.OnboardingKind == OnboardingKinds.ChildRules)
            .Should().Be(1);
        _hosts.LlmAdapters.Adapters[ids[0]].SentMessages.Should().ContainSingle(
            "второй start — резюм, второго kickoff нет");
    }

    // ─── №6, Г23: коды отказа первого входа (инвариант: ни один отказ не отдаёт общий 503) ───

    [Fact]
    public async Task Start_НетОкон_409_out_of_window_ЧатНеСоздан()
    {
        var id = await NewChild("kid-rules-no-windows", withWindow: false);
        var (s, b) = await ReadAsync(await ChildClient("kid-rules-no-windows").PostAsync("/api/child/rules/start", null));
        s.Should().Be(HttpStatusCode.Conflict);
        CodeOf(b).Should().Be("out_of_window");
        b.GetProperty("message").GetString().Should().NotBeNullOrWhiteSpace();
        NoRulesChat(id);
    }

    [Fact]
    public async Task Start_МаршрутНеРезолвится_409_route_unavailable_ЧатНеСоздан()
    {
        var id = await NewChild("kid-rules-dead-route");
        KillRoute(id);
        var (s, b) = await ReadAsync(await ChildClient("kid-rules-dead-route").PostAsync("/api/child/rules/start", null));
        s.Should().Be(HttpStatusCode.Conflict, "мёртвый маршрут — отказ с причиной, а не общий 503");
        CodeOf(b).Should().Be("route_unavailable");
        b.GetProperty("message").GetString().Should().NotBeNullOrWhiteSpace("текст отказа маршрута (ChildRoute.RefusedTextFor)");
        NoRulesChat(id);
    }

    [Fact]
    public async Task Start_ПравилаУжеСогласованы_409_РаньшеЛимитов()
    {
        var id = await NewChild("kid-rules-agreed-out-of-window", withWindow: false);
        // Согласие стоит И ДО лимитов: профиль без окна блокировал бы и без него — ответ обязан
        // назвать первую по порядку причину (rules_already_agreed), а не состояние И3.
        _users.GetById(id)!.ChildMode!.RulesAgreedAt = DateTime.UtcNow;
        var (s, b) = await ReadAsync(await ChildClient("kid-rules-agreed-out-of-window").PostAsync("/api/child/rules/start", null));
        s.Should().Be(HttpStatusCode.Conflict);
        CodeOf(b).Should().Be("rules_already_agreed");
        NoRulesChat(id);
    }

    [Fact]
    public async Task Start_ПараллельноМаршрутМёртв_Оба409_ЧатовНоль()
    {
        var id = await NewChild("kid-rules-dead-route-race");
        KillRoute(id);
        var client = ChildClient("kid-rules-dead-route-race");
        var results = await Task.WhenAll(
            ReadAsync(client.PostAsync("/api/child/rules/start", null)),
            ReadAsync(client.PostAsync("/api/child/rules/start", null)));
        foreach (var (s, b) in results)
        {
            s.Should().Be(HttpStatusCode.Conflict);
            CodeOf(b).Should().Be("route_unavailable");
        }
        NoRulesChat(id);
    }

    [Fact]
    public async Task Start_ЧатНеСверяетсяСЖивымМаршрутом_409_chat_mismatch()
    {
        var id = await NewChild("kid-rules-stale-chat");
        var client = ChildClient("kid-rules-stale-chat");
        var sid = await StartAs(client);
        // Маршрут профиля цел (иначе отказ встал бы раньше — route_unavailable), а полей чата в
        // нём нет: резюм вернул бы чат, который не сможет ходить (сверка LaunchMismatch по полям
        // профиля, ChildModeGate.cs:173-178).
        Sessions.GetById(sid)!.Provider = "no-such-provider";
        Sessions.SaveSessions();
        var (s, b) = await ReadAsync(await client.PostAsync("/api/child/rules/start", null));
        s.Should().Be(HttpStatusCode.Conflict);
        CodeOf(b).Should().Be("chat_mismatch");
        Sessions.GetById(sid)!.Should().NotBeNull("отказ ничего не тронул: чат на месте");
    }

    [Fact]
    public async Task Start_СменаМаршрута_ПовторныйВход_200_ТотЖеЧат()
    {
        // Г25: тот же путь, что выше, но расхождение внес адмен живым PUT, а не правкой стора:
        // PUT со сменой маршрута профиля приводит незавершённый чат правил к новым полям
        // (UsersController.SetChildProfile → SessionManager.RepinChildRulesAsync), и повторный
        // вход ребёнка — 200 на том же чате. До правки этот путь давал 409 chat_mismatch
        // (репродукция — тест выше: она остаётся красной проверкой самой сверки).
        var id = await NewChild("kid-rules-repath");
        var client = ChildClient("kid-rules-repath");
        var sid = await StartAs(client);

        // Живая смена маршрута: тот же PUT, что делает адмен (валидатор меряет пару
        // ChildRoute.Evaluate — deepseek резолвится в реестре хоста и с ценой). Предмет
        // переносим в теле как есть: он добавлен фикстурой NewChild (ChildTestSubjects.Seed),
        // опустить его — значит удалить предмет валидным PUT и снять с теста молчание о чужом.
        var local = TimeZoneInfo.ConvertTime(DateTimeOffset.UtcNow, Moscow).DateTime;
        var put = await _admin.PutAsJsonAsync($"/api/users/{id}/child-profile", new
        {
            enabled = true, acknowledgeRouteRisk = true, providerKey = "deepseek", model = "deepseek-v4-pro",
            spaces = new Dictionary<string, object>
            {
                ["lessons"] = new
                {
                    windows = new[] { new { from = local.AddHours(-2).ToString("HH:mm", CultureInfo.InvariantCulture), to = local.AddHours(3).ToString("HH:mm", CultureInfo.InvariantCulture) } },
                    dailyMinutes = 40,
                },
            },
            dailyBudgetUsd = 2m, monthlyBudgetUsd = 40m,
            subjects = new[] { new { id = "russian", label = "Русский язык", glyph = "Аа", color = "info" } },
        });
        put.StatusCode.Should().Be(HttpStatusCode.OK);

        var chat = Sessions.GetById(sid)!;
        var profile = _users.GetById(id)!.ChildMode!;
        chat.Provider.Should().Be("deepseek", "поля чата правил приведены к живому профилю");
        chat.Model.Should().Be("deepseek-v4-pro");
        chat.PersonaId.Should().Be(profile.TutorPersonaId, "тьютор не менялся");

        var (s, b) = await ReadAsync(await client.PostAsync("/api/child/rules/start", null));
        s.Should().Be(HttpStatusCode.OK, $"повторный вход к правилам закрыт отказом: {b}");
        b.GetProperty("sessionId").GetString().Should().Be(sid, "start идемпотентен: тот же чат");
        Sessions.GetProjectlessChats(id).Count(c => c.OnboardingKind == OnboardingKinds.ChildRules)
            .Should().Be(1, "догон не создаёт второго чата правил");
    }

    // ─── №7: agree ───

    [Fact]
    public async Task Agree_200_ПишетТолькоПравила_ЛимитыИЧатЦелы()
    {
        var id = await NewChild("kid-rules-agree");
        var client = ChildClient("kid-rules-agree");
        var sid = await StartAs(client);
        var profile = _users.GetById(id)!.ChildMode!;
        var before = (profile.Spaces["lessons"].DailyMinutes, profile.DailyBudgetUsd,
            profile.MonthlyBudgetUsd, profile.ProviderKey, profile.Model);

        var t0 = DateTimeOffset.UtcNow;
        var (s, b) = await AgreeAsync(client, sid, "Уроки по будням в окно, время считает сердцебиение, неприятно — кнопка.");
        var t1 = DateTimeOffset.UtcNow;
        s.Should().Be(HttpStatusCode.OK);
        var agreedAt = DateTimeOffset.Parse(b.GetProperty("rulesAgreedAt").GetString()!, CultureInfo.InvariantCulture);
        agreedAt.ToUniversalTime().Should().BeOnOrAfter(t0).And.BeOnOrBefore(t1);

        var stored = _users.GetById(id)!.ChildMode!;
        stored.RulesAgreedAt.Should().NotBeNull();
        stored.RulesSummary.Should().Be("Уроки по будням в окно, время считает сердцебиение, неприятно — кнопка.");
        stored.Spaces["lessons"].DailyMinutes.Should().Be(before.Item1);
        stored.DailyBudgetUsd.Should().Be(before.Item2);
        stored.MonthlyBudgetUsd.Should().Be(before.Item3);
        stored.ProviderKey.Should().Be(before.Item4);
        stored.Model.Should().Be(before.Item5);

        // Чат онбординга после согласия не меняется: agree пишет только факт согласия
        Sessions.GetById(sid)!.OnboardingKind.Should().Be(OnboardingKinds.ChildRules);

        // Согласие открывает «Уроки»: обычный чат пространства создаётся
        var (cs, _) = await ReadAsync(await ChildTestSubjects.CreateChat(client));
        cs.Should().Be(HttpStatusCode.Created);
    }

    [Fact]
    public async Task Agree_ПустойSummary_400_summary_empty()
    {
        var id = await NewChild("kid-rules-empty");
        var client = ChildClient("kid-rules-empty");
        var sid = await StartAs(client);
        foreach (var summary in new[] { "", "   " })
        {
            var (s, b) = await AgreeAsync(client, sid, summary);
            s.Should().Be(HttpStatusCode.BadRequest);
            CodeOf(b).Should().Be("summary_empty");
        }
        _users.GetById(id)!.ChildMode!.RulesAgreedAt.Should().BeNull("отказ ничего не записал");
    }

    [Fact]
    public async Task Agree_SummaryДлиннее2000_400_summary_too_long()
    {
        var id = await NewChild("kid-rules-long");
        var client = ChildClient("kid-rules-long");
        var sid = await StartAs(client);
        var (s, b) = await AgreeAsync(client, sid, new string('а', 2001));
        s.Should().Be(HttpStatusCode.BadRequest);
        CodeOf(b).Should().Be("summary_too_long");
        // Граница бюджета: ровно 2000 — проходит
        (await AgreeAsync(client, sid, new string('а', 2000))).Item1.Should().Be(HttpStatusCode.OK);
    }

    [Fact]
    public async Task Agree_НеЧатПравил_404_not_rules_chat()
    {
        var id = await NewChild("kid-rules-wrong-chat");
        var client = ChildClient("kid-rules-wrong-chat");
        var sid = await StartAs(client);
        (await AgreeAsync(client, sid, "договорили")).Item1.Should().Be(HttpStatusCode.OK);
        // Обычный чат «Уроков» (после согласия создаётся) — не чат онбординга
        var (cs, cb) = await ReadAsync(await ChildTestSubjects.CreateChat(client));
        cs.Should().Be(HttpStatusCode.Created);
        var (s1, b1) = await AgreeAsync(client, cb.GetProperty("sessionId").GetString()!, "не туда");
        s1.Should().Be(HttpStatusCode.NotFound);
        CodeOf(b1).Should().Be("not_rules_chat");
        // Чужого id нет — то же 404 (существование не раскрываем)
        var (s2, b2) = await AgreeAsync(client, Guid.NewGuid().ToString("N"), "не туда");
        s2.Should().Be(HttpStatusCode.NotFound);
        CodeOf(b2).Should().Be("not_rules_chat");
    }

    [Fact]
    public async Task Agree_ЧужогоРебёнка_404_not_rules_chat()
    {
        var other = await NewChild("kid-rules-other-owner");
        var otherSid = await StartAs(ChildClient("kid-rules-other-owner"));
        await NewChild("kid-rules-me");
        var (s, b) = await AgreeAsync(ChildClient("kid-rules-me"), otherSid, "не мой чат");
        s.Should().Be(HttpStatusCode.NotFound);
        CodeOf(b).Should().Be("not_rules_chat");
        _users.GetById(other)!.ChildMode!.RulesAgreedAt.Should().BeNull("чужой agree не пишет чужие правила");
    }

    [Fact]
    public async Task Agree_Повторный_409_rules_already_agreed()
    {
        var id = await NewChild("kid-rules-twice");
        var client = ChildClient("kid-rules-twice");
        var sid = await StartAs(client);
        (await AgreeAsync(client, sid, "первые правила")).Item1.Should().Be(HttpStatusCode.OK);
        var (s, b) = await AgreeAsync(client, sid, "вторые правила");
        s.Should().Be(HttpStatusCode.Conflict);
        CodeOf(b).Should().Be("rules_already_agreed");
        _users.GetById(id)!.ChildMode!.RulesSummary.Should().Be("первые правила", "повтор не перезаписывает");
    }

    [Fact]
    public async Task Agree_Взрослый_403_not_child()
    {
        var id = await NewChild("kid-rules-adult-agree");
        var sid = await StartAs(ChildClient("kid-rules-adult-agree"));
        var (s, b) = await AgreeAsync(_admin, sid, "взрослый не может согласить за ребёнка");
        s.Should().Be(HttpStatusCode.Forbidden);
        CodeOf(b).Should().Be("not_child");
    }

    [Fact]
    public async Task Agree_Parallel_OneWins()
    {
        var id = await NewChild("kid-rules-race-agree");
        var client = ChildClient("kid-rules-race-agree");
        var sid = await StartAs(client);
        // Порядок прихода двух concurrent-запросов к стору не детерминирован: контракт —
        // ровно один 200 и один 409, а в сторе summary того, чей вызов вернул 200.
        var summaries = new[] { "первый", "второй" };
        var results = await Task.WhenAll(AgreeAsync(client, sid, summaries[0]), AgreeAsync(client, sid, summaries[1]));
        results.Select(r => r.Item1).Should().ContainSingle(c => c == HttpStatusCode.OK)
            .And.ContainSingle(c => c == HttpStatusCode.Conflict);
        results.First(r => r.Item1 == HttpStatusCode.Conflict).Item2.GetProperty("code").GetString()
            .Should().Be("rules_already_agreed");
        var winner = results[0].Item1 == HttpStatusCode.OK ? summaries[0] : summaries[1];
        var stored = _users.GetById(id)!.ChildMode!;
        stored.RulesAgreedAt.Should().NotBeNull();
        stored.RulesSummary.Should().Be(winner, "запись сделал победитель гонки, проигравший не затёр");
    }

    [Fact]
    public async Task Agree_ПрофильПропалМеждуГейтомИЗаписью_503_policy_unavailable()
    {
        var id = await NewChild(VanishUsername);
        var profile = _users.GetById(id)!.ChildMode!;
        // Чат правил заводится напрямую SessionManager — теми же закрепленными полями, что и
        // у start: к моменту agree важен только сам чат; счёт обёртки начинается с её взвода,
        // поэтому предшествующие чтения (включая чтение при создании чата) на него не влияют.
        var chat = await Sessions.CreateChatAsync(id, ChildModeLaunch.RequiredMode,
            model: profile.Model, personaId: profile.TutorPersonaId,
            onboardingKind: OnboardingKinds.ChildRules, childSpace: ChildSpaces.Lessons,
            providerKey: profile.ProviderKey);

        // Гейт и проверка «уже согласованы?» проходят по живому профилю; обёртка, взведённая
        // прямо перед запросом, гасит его после второй проверки — запись в сторе уже нечего
        // писать. Ответ обязан отражать суть: не ложное 409 «уже согласованы», а 503
        // policy_unavailable.
        ((VanishingPolicy)_hosts.Services.GetRequiredService<IChildModePolicy>()).Arm();
        var (s, b) = await AgreeAsync(ChildClient(VanishUsername), chat.Id, "договорились, но профиль пропал");
        s.Should().Be(HttpStatusCode.ServiceUnavailable);
        CodeOf(b).Should().Be("policy_unavailable");
        _users.GetById(id)!.ChildMode.Should().BeNull("согласие при пропавшем профиле не записано");
    }

    [Fact]
    public async Task Agree_ConcurrentWithAdminPut_KeepsBoth()
    {
        var id = await NewChild("kid-rules-race-put");
        var client = ChildClient("kid-rules-race-put");
        var sid = await StartAs(client);

        // Тело с длинным списком опекунов: путь PUT до записи под локом — десятки обращений
        // к стору, и agree успевает встать в ту же очередь (тот же утяжелитель, что у
        // UsersChildProfileTests.PutProfile_ConcurrentWithAgree)
        var manyGuardians = Enumerable.Repeat(_users.FindByUsername(TestWebApplicationFactory.TestUsername)!.Id, 60).ToArray();
        var put = _admin.PutAsJsonAsync($"/api/users/{id}/child-profile", new
        {
            enabled = true, acknowledgeRouteRisk = true, guardianUserIds = manyGuardians, providerKey = KidsKey, model = ChildTestSubjects.TutorModel,
            spaces = new Dictionary<string, object> { ["lessons"] = new { windows = new[] { new { from = "06:00", to = "22:00" } }, dailyMinutes = 99 } },
            dailyBudgetUsd = 3m, monthlyBudgetUsd = 50m,
        });

        var agreeTask = Task.Run(() => AgreeAsync(client, sid, "согласие во время правки"));
        var putResp = await put;
        var (agreeStatus, _) = await agreeTask;

        putResp.StatusCode.Should().Be(HttpStatusCode.OK);
        agreeStatus.Should().Be(HttpStatusCode.OK, "согласие не потерялось под параллельным PUT");
        var stored = _users.GetById(id)!.ChildMode!;
        stored.RulesAgreedAt.Should().NotBeNull();
        stored.RulesSummary.Should().Be("согласие во время правки");
        // Лимиты — целиком из PUT админа: agree их не тронул, PUT их не затёр
        stored.Spaces["lessons"].DailyMinutes.Should().Be(99);
        stored.DailyBudgetUsd.Should().Be(3m);
        stored.MonthlyBudgetUsd.Should().Be(50m);
    }
}
