using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.ChildMode;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Sessions;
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
        // Стаб вещания живёт на фикстуре, а не на тест-классе: xunit строит тест-класс на каждый
        // тест, а хост — один на класс (тот же приём, что у BroadcasterStub в UsersChildProfileTests).
        internal readonly SwitchCounter BroadcasterStub = new();

        public Hosts() => ExtraServices = services =>
        {
            services.AddSingleton<ISessionBroadcaster>(BroadcasterStub);
            services.AddSingleton<IOwnerSpendReader>(new FixedSpend());
            // Политика — цепочка обёрток (см. ниже): RacePolicy для одного ребёнка по имени роняет
            // профиль после первого чтения (тот же приём, что у ChildStatusControllerTests);
            // VanishingPolicy поверх неё для другого — гасит профиль после второго успешного
            // чтения с момента взвода тестом; RouteChangePolicy для третьего — меняет маршрут
            // профиля при чтении из сверки запуска (детерминированный repro гонки «PUT ↔ вход»,
            // Г32 c4). Для всех прочих — точная делегация боевой политике.
            services.AddSingleton<IChildModePolicy>(sp =>
            {
                var users = sp.GetRequiredService<IUserStore>();
                return new VanishingPolicy(new RouteChangePolicy(new RacePolicy(users), users), users);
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

    // Ребёнок детерминированного repro гонки «PUT ↔ вход» (Г32 c4): единственный, чей профиль
    // обёртка меняет при чтении из сверки запуска (LaunchMismatch) — сверка видит новый маршрут,
    // а чат правил ещё на старом (догон читал старый профиль).
    private const string RouteChangeUsername = "kid-rules-catchup-det";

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

        // Соседняя обёртка цепочки (RouteChangePolicy) — для взвода тестом гонки «PUT ↔ вход».
        internal IChildModePolicy Inner => inner;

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

    /// <summary>
    /// Детерминированный repro гонки «PUT ↔ вход» (Г32 c4): с момента взвода меняет маршрут ребёнка
    /// в сторе (kids-api/sonnet → deepseek) в тот момент, когда чтение профиля приходит из сверки
    /// запуска (LaunchMismatch в стеке) — так, будто параллельный PUT админа зафиксировал новый
    /// маршрут, а чат правил ещё не перезакреплён (RepinChildRulesAsync PUT'а зовётся только после
    /// провижна). Догон (LiveRulesRouteFor) к этому моменту уже видел СТАРЫЙ профиль, а сверка
    /// видит НОВЫЙ, чат на старом → расхождение. Без повторного догона в Start вход отказал бы
    /// 409 chat_mismatch; с ним — догон тянет чат за живым профилем и вход 200. Тот же приём,
    /// что у RacePolicy/VanishingPolicy: обёртка симулирует «правку взрослого посреди запроса».
    /// </summary>
    private sealed class RouteChangePolicy(IChildModePolicy inner, IUserStore users) : IChildModePolicy
    {
        private bool _armed;

        public void Arm() => _armed = true;

        public ChildPolicySnapshot? For(string ownerId)
        {
            if (_armed && users.GetById(ownerId) is { Username: RouteChangeUsername, ChildMode: { } profile })
            {
                // Маршрут меняется, когда чтение пришло из сверки запуска (LaunchMismatch в стеке):
                // догон (LiveRulesRouteFor) уже видел СТАРЫЙ профиль, а сверка обязана увидеть НОВЫЙ —
                // это и есть гонка «PUT ↔ вход» (Г32 c4). Скан стека, а не номер чтения: сверка —
                // не последнее чтение по счёту (политику читает и limits.Evaluate в FirstEntryRefusal),
                // и индекс был бы хрупок. Догон (LiveRulesRouteFor) в стеке LaunchMismatch не имеет —
                // он остаётся на старом профиле, чат не трогает.
                var frames = new System.Diagnostics.StackTrace(1, false).GetFrames();
                if (frames is not null
                    && Array.Exists(frames, f => f.GetMethod()?.Name == nameof(ChildModeGate.LaunchMismatch)))
                {
                    profile.ProviderKey = "deepseek";
                    profile.Model = "deepseek-v4-pro";
                }
            }
            return inner.For(ownerId);
        }
    }

    private sealed class FixedSpend : IOwnerSpendReader
    {
        public decimal TodayUsd(string ownerId, TimeZoneInfo timeZone) => 0.1m;
        public decimal MonthUsd(string ownerId, TimeZoneInfo timeZone) => 0.5m;
    }

    /// <summary>
    /// Пассивный стаб вещания со счётчиком «provider-switched» одного чата (Г32): тест читает его
    /// до и после входа/PUT — на один переезд ровно одно сообщение, повторный вход не добавляет.
    /// Чужие сообщения и чужие чаты — молчание: в тестовом хосте зрителей нет, доставка не
    /// проверяется, но подмена ISessionBroadcaster обязана сохранять весь контракт шва.
    /// </summary>
    // internal: тип поля фикстуры — private-класс был бы менее доступен, чем его поле (CS0052)
    internal sealed class SwitchCounter : ISessionBroadcaster
    {
        private int _count;
        private string? _for;

        public int CountSwitches(string sessionId)
        {
            Volatile.Write(ref _for, sessionId);
            return Volatile.Read(ref _count);
        }

        public Task ToSession(string sessionId, ServerMessage message)
        {
            if (message is ProviderSwitchedMessage && sessionId == Volatile.Read(ref _for))
                Interlocked.Increment(ref _count);
            return Task.CompletedTask;
        }

        public Task ToSessionExcept(string sessionId, string exceptConnectionId, ServerMessage message) => Task.CompletedTask;
        public Task ToOwner(string ownerId, ServerMessage message) => Task.CompletedTask;
        public Task ToProject(string projectId, ServerMessage message) => Task.CompletedTask;
        public Task ToPreviewLog(string projectId, string serviceId, ServerMessage message) => Task.CompletedTask;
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

    /// <summary>
    /// Админский PUT со сменой маршрута профиля (kids-api/sonnet → providerKey/model): окна
    /// «сейчас», предметы — как их завёл NewChild. Смена только в паре маршрута: валидатор
    /// меряет её тем же ChildRoute.Evaluate, что и первая дверь rules/start.
    /// </summary>
    private async Task<HttpResponseMessage> ChangeRouteAsync(string childId, string providerKey, string model)
    {
        var local = TimeZoneInfo.ConvertTime(DateTimeOffset.UtcNow, Moscow).DateTime;
        return await _admin.PutAsJsonAsync($"/api/users/{childId}/child-profile", new
        {
            enabled = true, acknowledgeRouteRisk = true, providerKey, model,
            spaces = new Dictionary<string, object>
            {
                ["lessons"] = new
                {
                    windows = new[] { new { from = local.AddHours(-2).ToString("HH:mm", CultureInfo.InvariantCulture),
                        to = local.AddHours(3).ToString("HH:mm", CultureInfo.InvariantCulture) } },
                    dailyMinutes = 40,
                },
            },
            dailyBudgetUsd = 2m, monthlyBudgetUsd = 40m,
            subjects = new[] { new { id = "russian", label = "Русский язык", glyph = "Аа", color = "info" } },
        });
    }

    /// <summary>Помечает чат идущим ходом (признак awaited-хода агента, один из входов HasTurnInFlight).</summary>
    private void MarkTurnInFlight(string chatId)
    {
        var store = _hosts.Services.GetRequiredService<SessionStore>();
        store.HasTurnInFlight(chatId).Should().BeFalse("чат до пометки свободен");
        store.Sessions[chatId].TurnWaiter = new TaskCompletionSource<TurnResult>();
        store.HasTurnInFlight(chatId).Should().BeTrue("пометка сработала");
    }

    /// <summary>Ход тьютора закончился: пометка снята, чат свободен.</summary>
    private void ClearTurnInFlight(string chatId) =>
        _hosts.Services.GetRequiredService<SessionStore>().Sessions[chatId].TurnWaiter = null;

    /// <summary>
    /// Транскрипт чата в профиле поставщика fromKey: файл по соглашению CLI + ClaudeSessionId на
    /// чате. Возвращает путь приёмника — куда переезд обязан перенести файл (тот же приём, что у
    /// SeedTranscript в UsersChildProfileTests).
    /// </summary>
    private string SeedTranscript(string childId, Session chat, string fromKey, string csid, string toKey)
    {
        var route = _hosts.Services.GetRequiredService<CliRoute>();
        var cwd = route.CwdForOwner(childId, route.TryResolveCwd(chat)!);
        var flat = ClaudeHomeServer.Services.Llm.TranscriptMigrator.FlattenCwd(cwd);
        var src = Path.Combine(route.ConfigRootFor(childId, fromKey), "projects", flat, csid + ".jsonl");
        Directory.CreateDirectory(Path.GetDirectoryName(src)!);
        File.WriteAllText(src, "{\"type\":\"user\"}\n");
        Sessions.GetById(chat.Id)!.ClaudeSessionId = csid;
        return Path.Combine(route.ConfigRootFor(childId, toKey), "projects", flat, csid + ".jsonl");
    }

    /// <summary>Число «provider-switched» конкретного чата: на один переезд — ровно одно.</summary>
    private int CountSwitches(string sessionId) => _hosts.BroadcasterStub.CountSwitches(sessionId);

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
        // Маршрут профиля цел (иначе отказ встал бы раньше — route_unavailable), а полей чата в
        // нём нет: резюм вернул бы чат, который не сможет ходить (сверка LaunchMismatch по полям
        // профиля, ChildModeGate.cs:173-178). С Г32 свободный чат дотягивается догом выше резюма,
        // поэтому красной остаётся ровно сверка под живым ходом: перенос под ним отложен, и отказ
        // называет ожидание честно (текст с «дождись окончания»), а не молчит про расхождение.
        var id = await NewChild("kid-rules-stale-chat");
        var client = ChildClient("kid-rules-stale-chat");
        var sid = await StartAs(client);
        Sessions.GetById(sid)!.Provider = "no-such-provider";
        Sessions.SaveSessions();
        MarkTurnInFlight(sid);

        var (s, b) = await ReadAsync(await client.PostAsync("/api/child/rules/start", null));
        s.Should().Be(HttpStatusCode.Conflict);
        CodeOf(b).Should().Be("chat_mismatch");
        b.GetProperty("message").GetString().Should().Contain("Дождись окончания ответа",
            "под живым ходом отказ говорит правду: перенос ждёт конца ответа");
        var chat = Sessions.GetById(sid)!;
        chat.Provider.Should().Be("no-such-provider", "отказ ничего не тронул: чат на прежних полях");
        _hosts.LlmAdapters.Adapters[sid].SentMessages.Should().ContainSingle(
            "отказ не запускает нового хода тьютора");
    }

    [Fact]
    public async Task Start_СменаМаршрута_ПовторныйВход_200_ТотЖеЧат()
    {
        // Г25: тот же путь, что выше, но расхождение внес адмен живым PUT, а не правкой стора:
        // PUT со сменой маршрута профиля приводит незавершённый чат правил к новым полям
        // (UsersController.SetChildProfile → SessionManager.RepinChildRulesAsync), и повторный
        // вход ребёнка — 200 на том же чате. До правки этот путь давал 409 chat_mismatch
        // (репродукция — тест выше: он остаётся красной проверкой самой сверки, уже под живым
        // ходом: свободный чат с Г32 дотягивается догом на rules/start).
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

    // ─── Г32: догон чата правил на rules/start (самовосстановление без второго PUT) ───

    [Fact]
    public async Task Start_PerenezPodIdushchimHodomOtlozhen_PosleKontsaHoda_200TotZheChatSNovymiPolyami()
    {
        // Г32 (c1): PUT со сменой поставщика под идущим ходом пропустил чат правил, а догона на
        // старте хода (LiveRouteFor / CatchUpChildChatAsync) ему нет — выходом было «сохрани
        // профиль ещё раз». Теперь следующий rules/start приводит чат сам: 200 на том же чате,
        // новые поля, транскрипт перенесён, второго чата нет, UpdatedAt не тронут.
        // Мутация «убрать RepinChildRulesAsync из rules/start» — красный этот тест: после снятия
        // занятости чат остался бы на прежних полях, и вход дал бы 409 chat_mismatch.
        var id = await NewChild("kid-rules-catchup-move");
        var client = ChildClient("kid-rules-catchup-move");
        var sid = await StartAs(client);
        var chat = Sessions.GetById(sid)!;
        var updatedAt = chat.UpdatedAt;
        var dst = SeedTranscript(id, chat, KidsKey, "csid-rules-catchup-1", "deepseek");

        // Живая смена поставщика под идущим ходом: PUT 200, чат и транскрипт не тронуты.
        MarkTurnInFlight(sid);
        (await ChangeRouteAsync(id, "deepseek", "deepseek-v4-pro")).StatusCode.Should().Be(HttpStatusCode.OK);
        var profile = _users.GetById(id)!.ChildMode!;
        profile.ProviderKey.Should().Be("deepseek", "профиль живый — дальше решает вход ребёнка");
        chat.Provider.Should().Be(KidsKey, "идущий ход доживает на прежнем поставщике");
        chat.Model.Should().Be("sonnet");
        File.Exists(dst).Should().BeFalse("под идущим ходом транскрипт не копируется");

        // Ход закончился — обычный вход ребёнка, без второго сохранения профиля взрослым.
        ClearTurnInFlight(sid);
        var (s, b) = await ReadAsync(await client.PostAsync("/api/child/rules/start", null));
        s.Should().Be(HttpStatusCode.OK, $"догон на rules/start не состоялся: {b}");
        b.GetProperty("sessionId").GetString().Should().Be(sid, "start идемпотентен: тот же чат");

        var live = Sessions.GetById(sid)!;
        live.Provider.Should().Be("deepseek", "поля чата приведены к живому профилю");
        live.Model.Should().Be("deepseek-v4-pro");
        live.PersonaId.Should().Be(profile.TutorPersonaId, "тьютор не менялся");
        live.UpdatedAt.Should().Be(updatedAt, "перезакрепление — настройка чата, не активность");
        File.Exists(dst).Should().BeTrue("транскрипт перенесён в профиль нового поставщика");
        _hosts.Services.GetRequiredService<IChildModeGate>().LaunchMismatch(id, live).Should().BeNull();
        Sessions.GetProjectlessChats(id).Count(c => c.OnboardingKind == OnboardingKinds.ChildRules)
            .Should().Be(1, "догон не создаёт второго чата правил");
    }

    [Fact]
    public async Task Start_PodIdushchimHodom_409_chat_mismatchPrositDozhdatsya_BezNovogoKichoffa()
    {
        // Г32 (c2): пока ход тьютора идёт, догон не двигает поля и не запускает новый kickoff.
        // Wire-код прежний — chat_mismatch, нового не заводим, — но текст называет ожидание честно.
        // Мутация «убрать guard HasTurnInFlight в RepinOneChildChatAsync» — красный этот тест:
        // переезд случился бы под живым ходом, и ответ был бы 200.
        var id = await NewChild("kid-rules-catchup-wait");
        var client = ChildClient("kid-rules-catchup-wait");
        var sid = await StartAs(client);
        var chat = Sessions.GetById(sid)!;
        var updatedAt = chat.UpdatedAt;
        var dst = SeedTranscript(id, chat, KidsKey, "csid-rules-catchup-2", "deepseek");
        MarkTurnInFlight(sid);
        (await ChangeRouteAsync(id, "deepseek", "deepseek-v4-pro")).StatusCode.Should().Be(HttpStatusCode.OK);

        var before = CountSwitches(sid);
        var (s, b) = await ReadAsync(await client.PostAsync("/api/child/rules/start", null));
        s.Should().Be(HttpStatusCode.Conflict);
        CodeOf(b).Should().Be("chat_mismatch");
        b.GetProperty("message").GetString().Should().Contain("Дождись окончания ответа",
            "отказ под живым ходом говорит причину, а не общий текст");
        chat.Provider.Should().Be(KidsKey, "под живым ходом поля не двигаются");
        chat.Model.Should().Be("sonnet");
        chat.UpdatedAt.Should().Be(updatedAt);
        File.Exists(dst).Should().BeFalse("транскрипт под живым ходом не копируется");
        CountSwitches(sid).Should().Be(before, "переезда не было");
        _hosts.LlmAdapters.Adapters[sid].SentMessages.Should().ContainSingle(
            "отказ не запускает нового kickoff");
    }

    [Fact]
    public async Task Start_DvaVhodaPosleKontsaHoda_OdinPerenezVToroyNoop()
    {
        // Г32 (c3): после конца хода первый вход делает ровно один переезд — одно
        // ProviderSwitchedMessage; второй вход — no-op: ни новых полей, ни второго сообщения,
        // ни работы репина.
        var id = await NewChild("kid-rules-catchup-twice");
        var client = ChildClient("kid-rules-catchup-twice");
        var sid = await StartAs(client);
        var chat = Sessions.GetById(sid)!;
        var dst = SeedTranscript(id, chat, KidsKey, "csid-rules-catchup-3", "deepseek");
        MarkTurnInFlight(sid);
        (await ChangeRouteAsync(id, "deepseek", "deepseek-v4-pro")).StatusCode.Should().Be(HttpStatusCode.OK);
        ClearTurnInFlight(sid);

        var before = CountSwitches(sid);
        (await StartAs(client)).Should().Be(sid);
        CountSwitches(sid).Should().Be(before + 1, "один переезд — ровно одно сообщение");

        var updatedAt = Sessions.GetById(sid)!.UpdatedAt;
        (await StartAs(client)).Should().Be(sid, "второй вход — тот же чат");
        CountSwitches(sid).Should().Be(before + 1, "второго переезда нет");
        Sessions.GetById(sid)!.UpdatedAt.Should().Be(updatedAt, "no-op не двигатель активности");
        (await Sessions.RepinChildRulesAsync(id)).Should().Be(0, "догон нечего делать: поля уже живые");
        File.Exists(dst).Should().BeTrue();
    }

    [Fact]
    public async Task Start_ParallelnyePutIVhodPosledniyMartBezDvoynogoPereneza()
    {
        // Г32 (c4): PUT со сменой поставщика и вход ребёнка идут одновременно — итог: живой
        // последний маршрут профиля, ровно один переезд и одна копия транскрипта; оба запроса 200,
        // второй точки отказа нет. Это проверка ИСХОДА гонки, а не детектор снятия ChildRepinGate:
        // обе точки целят один живой профиль (LiveRulesRouteFor), и вторая из них — no-op при любом
        // состоянии гейта (RepinOneChildChatAsync: поля уже цели). Критическая секция репина
        // (чтение полей → MoveTranscript → запись) синхронная — test-side барьера, способного
        // развести две точки, в ней нет; без гейта двойной переезд возможен только при реальном
        // наложении двух потоков, и в этом прогоне оно не случается — тест с мутацией гейта зелёный.
        // Детерминированно снятие ChildRepinGate ловит PutProfile_ПараллельныеСменыМаршрута_20итераций
        // (UsersChildProfileTests): там две точки на разные цели — без очереди репина обе двигают.
        var id = await NewChild("kid-rules-catchup-race");
        var client = ChildClient("kid-rules-catchup-race");
        var sid = await StartAs(client);
        var dst = SeedTranscript(id, Sessions.GetById(sid)!, KidsKey, "csid-rules-catchup-4", "deepseek");
        var before = CountSwitches(sid);

        var put = ChangeRouteAsync(id, "deepseek", "deepseek-v4-pro");
        var start = ReadAsync(client.PostAsync("/api/child/rules/start", null));
        var putStatus = (await put).StatusCode;
        var (s, b) = await start;

        putStatus.Should().Be(HttpStatusCode.OK);
        s.Should().Be(HttpStatusCode.OK, $"параллельный вход отказал: {b}");
        b.GetProperty("sessionId").GetString().Should().Be(sid);
        var profile = _users.GetById(id)!.ChildMode!;
        var live = Sessions.GetById(sid)!;
        live.Provider.Should().Be(profile.ProviderKey, "итог — живой последний маршрут");
        live.Model.Should().Be(profile.Model);
        CountSwitches(sid).Should().Be(before + 1, "две параллельные точки догона дали один переезд");
        File.Exists(dst).Should().BeTrue("копия транскрипта — одна");
        Sessions.GetProjectlessChats(id).Count(c => c.OnboardingKind == OnboardingKinds.ChildRules)
            .Should().Be(1);
    }

    [Fact]
    public async Task Start_ParallelnyPutMezhduDogonomISverkoy_PovtornyDogonDaet200()
    {
        // Детерминированный repro флейка Start_ParallelnyePutIVhodPosledniyMartBezDvoynogoPereneza
        // (Г32 c4): гонка «PUT ↔ вход» ловится под нагрузкой редко (окно — между записью профиля PUT
        // и его RepinChildRulesAsync), поэтому здесь чередование форсировано обёрткой политики:
        // RouteChangePolicy на чтении из сверки запуска (LaunchMismatch в стеке) меняет маршрут,
        // как параллельный PUT, зафиксировавший новый маршрут, а чат правил ещё не перезакреплён
        // (догон читал старый).
        // Мутация «убрать повторный догон в Start» — красный этот тест: вход получил бы 409
        // chat_mismatch вместо 200. С повторным догоном — чат дотянут к живому профилю, ровно один переезд.
        var id = await NewChild(RouteChangeUsername);
        var client = ChildClient(RouteChangeUsername);
        var sid = await StartAs(client);
        var dst = SeedTranscript(id, Sessions.GetById(sid)!, KidsKey, "csid-rules-catchup-det", "deepseek");
        var before = CountSwitches(sid);

        var policy = (RouteChangePolicy)((VanishingPolicy)_hosts.Services.GetRequiredService<IChildModePolicy>()).Inner;
        policy.Arm();
        var (s, b) = await ReadAsync(await client.PostAsync("/api/child/rules/start", null));

        s.Should().Be(HttpStatusCode.OK, $"параллельный вход отказал: {b}");
        b.GetProperty("sessionId").GetString().Should().Be(sid);
        var live = Sessions.GetById(sid)!;
        live.Provider.Should().Be("deepseek", "повторный догон привёл чат к живому профилю");
        live.Model.Should().Be("deepseek-v4-pro");
        CountSwitches(sid).Should().Be(before + 1, "повторный догон дал ровно один переезд");
        File.Exists(dst).Should().BeTrue("транскрипт скопирован в профиль нового поставщика");
        Sessions.GetProjectlessChats(id).Count(c => c.OnboardingKind == OnboardingKinds.ChildRules)
            .Should().Be(1, "догон не создаёт второго чата правил");
    }

    [Fact]
    public async Task Start_MartNePrinyat_ChatPravilNaPrezhnihPolyah_409_route_unavailable()
    {
        // Г32 (c5): непринятый ChildRoute — не цель догона (ProviderMigration.LiveRulesRouteFor):
        // его называет первая дверь rules/start (route_unavailable, Г23), а чат ждёт согласия на
        // прежних полях. Состояние — отзывание согласия живым профилем (решение 26), как его
        // оставляет resetRisk админа; телом PUT такой профиль не завести (валидатор меряет его
        // тем же ChildRoute.Evaluate).
        var id = await NewChild("kid-rules-catchup-unaccepted");
        var client = ChildClient("kid-rules-catchup-unaccepted");
        var sid = await StartAs(client);
        var chat = Sessions.GetById(sid)!;
        var updatedAt = chat.UpdatedAt;
        var profile = _users.GetById(id)!.ChildMode!;
        profile.ProviderKey = "deepseek";
        profile.Model = "deepseek-v4-pro";
        profile.RouteRiskAcknowledgedAt = null;

        var before = CountSwitches(sid);
        var (s, b) = await ReadAsync(await client.PostAsync("/api/child/rules/start", null));
        s.Should().Be(HttpStatusCode.Conflict);
        CodeOf(b).Should().Be("route_unavailable");
        CountSwitches(sid).Should().Be(before, "догон не звался: непринятый маршрут — не цель");
        chat.Provider.Should().Be(KidsKey, "чат ждёт согласия на прежних полях");
        chat.Model.Should().Be("sonnet");
        chat.UpdatedAt.Should().Be(updatedAt);
    }

    [Fact]
    public async Task Start_SboyPerenosaTranskriptaNeOstavlyaetChastichnyhPolyah()
    {
        // Г32 (c5): сорванный перенос НАЙДЕННОГО транскрипта — исключение в MoveTranscript ДО
        // записи полей: ни частично обновлённых полей, ни сообщения о переезде, ни второго чата.
        // Коллизия приёмника: папка профиля deepseek, куда обязана лечь копия, — файл,
        // Directory.CreateDirectory в TryMigrate падает сразу (без ретрая копирования).
        var id = await NewChild("kid-rules-catchup-move-fails");
        var client = ChildClient("kid-rules-catchup-move-fails");
        var sid = await StartAs(client);
        var chat = Sessions.GetById(sid)!;
        var updatedAt = chat.UpdatedAt;
        var dst = SeedTranscript(id, chat, KidsKey, "csid-rules-catchup-5", "deepseek");
        var dstDir = Path.GetDirectoryName(dst)!;
        Directory.CreateDirectory(Path.GetDirectoryName(dstDir)!);
        File.WriteAllText(dstDir, "");

        var before = CountSwitches(sid);
        (await ChangeRouteAsync(id, "deepseek", "deepseek-v4-pro")).StatusCode.Should().Be(HttpStatusCode.OK);
        chat.Provider.Should().Be(KidsKey, "сбой переноса — чат на прежних полях");
        chat.Model.Should().Be("sonnet");

        var (s, b) = await ReadAsync(await client.PostAsync("/api/child/rules/start", null));
        s.Should().Be(HttpStatusCode.Conflict);
        CodeOf(b).Should().Be("chat_mismatch");
        b.GetProperty("message").GetString().Should().NotContain("Дождись окончания ответа",
            "ход не идёт: текст ожидания был бы неправдой");
        chat.Provider.Should().Be(KidsKey);
        chat.Model.Should().Be("sonnet");
        chat.UpdatedAt.Should().Be(updatedAt);
        CountSwitches(sid).Should().Be(before, "сообщения о переезде не было");
    }

    [Fact]
    public async Task Start_PravilaSoglasovany_DogonIhNeTrogatsya_409_rules_already_agreed()
    {
        // Г32 (c5): согласованный чат правил — история: он снимается кандидатом догона
        // (LiveRulesRouteFor по RulesAgreedAt), а первая дверь называет согласие раньше любого
        // догона. Смена маршрута его не трогает ни через PUT, ни через вход.
        var id = await NewChild("kid-rules-catchup-agreed");
        var client = ChildClient("kid-rules-catchup-agreed");
        var sid = await StartAs(client);
        var chat = Sessions.GetById(sid)!;
        var updatedAt = chat.UpdatedAt;
        (await AgreeAsync(client, sid, "Уроки по будням, время меряет сердцебиение.")).Item1
            .Should().Be(HttpStatusCode.OK);

        var before = CountSwitches(sid);
        (await ChangeRouteAsync(id, "deepseek", "deepseek-v4-pro")).StatusCode.Should().Be(HttpStatusCode.OK);
        chat.Provider.Should().Be(KidsKey, "согласованный чат не перезакрепляется");

        var (s, b) = await ReadAsync(await client.PostAsync("/api/child/rules/start", null));
        s.Should().Be(HttpStatusCode.Conflict);
        CodeOf(b).Should().Be("rules_already_agreed");
        chat.Provider.Should().Be(KidsKey);
        chat.Model.Should().Be("sonnet");
        chat.UpdatedAt.Should().Be(updatedAt);
        CountSwitches(sid).Should().Be(before, "переезда не было");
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
