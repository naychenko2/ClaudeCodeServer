using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Controllers;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.External;
using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Xunit;

namespace ClaudeHomeServer.Tests.Controllers;

// REST-панель «Локальные модели» (вкладка «Текст»): авторизация (403/401),
// валидация window (400), since (только хвост), отсутствие регистрации IComfyStats
// (configured:false — подменой регистрации в хосте, см. StatsHost.noComfy), unsupported из снимка.
[Trait("Category", "Host")]
public class LocalModelStatsControllerTests : IClassFixture<LocalModelStatsControllerTests.Hosts>, IDisposable
{
    private readonly Hosts _hosts;

    public LocalModelStatsControllerTests(Hosts hosts) => _hosts = hosts;

    // Клиенты базовых тестов создаются при первом обращении (тесты второго стенда хост Plain не
    // поднимают) — один раз на тест, гасятся в Dispose
    private HttpClient? _adminClient, _userClient;
    private HttpClient _admin => _adminClient ??= _hosts.Plain.Use().CreateAuthenticatedClient();
    private HttpClient _user => _userClient ??= _hosts.Plain.Use().CreateAuthenticatedClient(
        TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);

    public void Dispose()
    {
        _adminClient?.Dispose();
        _userClient?.Dispose();
    }

    // Хост на КОНФИГУРАЦИЮ, а не на тест: конфиг и состав DI меняются только хостом, всё остальное
    // (читатель, карты, счётчик хода, Comfy, дорожки, журнал вызовов) тест переключает сам
    // через Use*. Объекты фабрик создаются сразу вместе с фикстурой, а ASP.NET-хост внутри каждой
    // стартует лениво при первом обращении; гасятся вместе с фикстурой.
    public sealed class Hosts : IDisposable
    {
        // Без LocalEngines и без правок конфига
        public StatsHost Plain { get; } = new();
        // Второй стенд gemma: BaseUrl/Model/StateUrl/FallbackRoute/MetricsUrl из конфига
        public StatsHost Engine { get; } = new(EngineConfig(metrics: true));
        public StatsHost EngineLabeled { get; } = new(config: [.. EngineConfig(metrics: true),
            ("LocalEngines:gemma:EngineLabel", "Strata 1.0"),
            ("LocalEngines:gemma:ModelLabel", "Gemma 4 26B")]);
        public StatsHost EngineBlankLabel { get; } = new(config: [.. EngineConfig(metrics: true),
            ("LocalEngines:gemma:EngineLabel", "  "),
            ("LocalEngines:gemma:ModelLabel", "")]);
        public StatsHost EngineNoMetrics { get; } = new(EngineConfig(metrics: false));
        // Контракт деградации по отключаемой images: IComfyStats в хосте нет вовсе —
        // подменой регистрации (см. StatsHost.noComfy), а не ключом Subsystems:images:Enabled
        public StatsHost EngineNoComfy { get; } = new(noComfy: true, config: EngineConfig(metrics: true));
        // Локальный провайдер на СОБСТВЕННОЙ тестовой конфигурации: базовый appsettings.json с 23.11.2026
        // локальных провайдеров не содержит (секция local-qwen снята, 2ab331169) — тест не зависит от боевого
        // конфига. id и окно модели — те, с чем сверяются тесты живой идентичности (qwen3.8-27b / 262144).
        private static (string Key, string Value)[] LocalProvider() =>
        [
            ("LlmProviders:local-qwen:AnthropicBaseUrl", "http://127.0.0.1:18020"),
            ("LlmProviders:local-qwen:IsLocal", "true"),
            ("LlmProviders:local-qwen:Models:0:Id", "qwen3.8-27b"),
            ("LlmProviders:local-qwen:Models:0:ContextWindow", "262144"),
        ];
        // Локальный провайдер без Stats: для теста живой идентичности (drift сверяется с id/окном из конфига)
        public StatsHost LocalPlain { get; } = new(LocalProvider());
        public StatsHost LabelsSet { get; } = new(config: [.. LocalProvider(),
            ("LlmProviders:local-qwen:Stats:Model", "Qwen3.8-Flash-Next IQ3_XXS"),
            ("LlmProviders:local-qwen:Stats:EngineLabel", " Strata 0.2.7 "),
            ("LlmProviders:local-qwen:Stats:Topology", "разрез слоёв 26/22")]);
        public StatsHost LabelsBlank { get; } = new(config: [.. LocalProvider(),
            ("LlmProviders:local-qwen:Stats:Model", "  ")]);
        public StatsHost MediaOff { get; } = new(("LocalModelStats:MediaForUsers", "false"));
        // Внешний доступ, привязанный к main (фича «Ферма → LLM», разрез 29752e2a §4):
        // фасад включён, движок фасада явно указал StatsEngine=main.
        public StatsHost ExternalMain { get; } = new([
            ("ExternalLlm:Enabled", "true"),
            ("ExternalLlm:Engines:0:Model", "ext-model"),
            ("ExternalLlm:Engines:0:StatsEngine", "main"),
        ]);
        // То же для именованной дорожки gemma (конфиг LocalEngines + StatsEngine=gemma).
        public StatsHost ExternalGemma { get; } = new([.. EngineConfig(metrics: true),
            ("ExternalLlm:Enabled", "true"),
            ("ExternalLlm:Engines:0:Model", "ext-model"),
            ("ExternalLlm:Engines:0:StatsEngine", "gemma"),
        ]);
        // Подписи вкладок из конфига + локальный провайдер БЕЗ Stats, который по алфавиту идёт
        // раньше local-qwen (01.11.2026 такой провайдер прятал панель: брался первый IsLocal).
        public StatsHost TitlesSet { get; } = new(config: [.. EngineConfig(metrics: true), .. LocalProvider(),
            ("LocalEngines:gemma:Title", "Gemma 4"),
            ("LlmProviders:local-qwen:Stats:Title", "Flash-Next"),
            ("LlmProviders:local-aaa-chat:DisplayName", "Локальный чат без статистики"),
            ("LlmProviders:local-aaa-chat:AnthropicBaseUrl", "http://127.0.0.1:1"),
            ("LlmProviders:local-aaa-chat:IsLocal", "true"),
            ("LlmProviders:local-aaa-chat:Models:0:Id", "aaa-chat-model")]);
        public void Dispose()
        {
            Plain.Dispose();
            LocalPlain.Dispose();
            Engine.Dispose();
            EngineLabeled.Dispose();
            EngineBlankLabel.Dispose();
            EngineNoMetrics.Dispose();
            EngineNoComfy.Dispose();
            LabelsSet.Dispose();
            LabelsBlank.Dispose();
            MediaOff.Dispose();
            TitlesSet.Dispose();
            ExternalMain.Dispose();
            ExternalGemma.Dispose();
        }

        private static (string Key, string Value)[] EngineConfig(bool metrics)
        {
            var config = new List<(string Key, string Value)>
            {
                ("LocalEngines:gemma:BaseUrl", "http://127.0.0.1:18030"),
                ("LocalEngines:gemma:Model", "gemma-4-26b-a4b"),
                ("LocalEngines:gemma:StateUrl", "http://127.0.0.1:8090/state"),
                ("LocalEngines:gemma:FallbackRoute", "direct:minimax"),
            };
            if (metrics) config.Add(("LocalEngines:gemma:MetricsUrl", "http://127.0.0.1:18030/metrics"));
            return [.. config];
        }
    }

    // Хост с переключаемыми заглушками: сервис в DI — прокси, цель которого тест подставляет
    // на время теста (Use*). Прокси по умолчанию ведут на пустые фейки, поэтому «не подменено»
    // равно «в этом тесте сервис ничего не сообщает»
    public sealed class StatsHost : TestWebApplicationFactory
    {
        private readonly SwapReader _reader = new();
        private readonly SwapGpu _gpu = new();
        private readonly SwapMeter _meter = new();
        private readonly SwapComfy _comfy = new();
        private readonly SwapDirectory _directory = new();
        private readonly SwapArbiter _arbiter = new();
        private readonly SwapAnswerSpeed _answer = new();
        private readonly SwapIdentity _identity = new();

        // Журнал вызовов мест: у каждого теста свой (Use* заводит новый), сервис — transient
        private EngineCallLedger _ledger = new();

        public StatsHost(params (string Key, string Value)[] config) : this(false, config) { }

        // noComfy — хост без IComfyStats вовсе: заглушка регистрируется как обычно и тут же
        // снимается вместе с боевой регистрацией images (RemoveAll по всем её дескрипторам —
        // ExtraServices идёт после регистраций Program.cs). Так проверяется контракт деградации
        // по ОТСУТСТВИЮ РЕГИСТРАЦИИ: ключ Subsystems:images:Enabled до AddSubsystems в Program.cs
        // не доезжает и «выключенной подсистемы» не давал (механизм доставки ExtraConfig —
        // отдельная карточка f0f8da41, здесь не трогается).
        public StatsHost(bool noComfy, params (string Key, string Value)[] config)
        {
            foreach (var (key, value) in config) ExtraConfig[key] = value;
            ExtraServices = services =>
            {
                services.AddSingleton<ILocalModelStatsReader>(_reader);
                services.AddSingleton<IGpuSampler>(_gpu);
                services.AddSingleton<ILocalModelTurnMeter>(_meter);
                services.AddSingleton<ILocalEngineStatsDirectory>(_directory);
                services.AddSingleton<IEngineArbiterStateReader>(_arbiter);
                services.AddTransient<EngineCallLedger>(_ => _ledger);
                services.AddSingleton<IComfyStats>(_comfy);
                // Сборщик скорости ответа: боковая регистрация поверх боевой (тот же приём, что
                // у reader/meter) — тест задаёт снимок агрегатов и смотрит, каким он пришёл на wire.
                services.AddSingleton<ILocalModelAnswerSpeed>(_answer);
                // Живая идентичность (S2): боковая регистрация поверх боевой — как у reader/meter.
                services.AddSingleton<ILocalEngineIdentityProbe>(_identity);
                if (noComfy) services.RemoveAll(typeof(IComfyStats));
            };
        }

        // Чистое состояние: все цели — пустые фейки, журнал вызовов новый
        public StatsHost Use(FakeReader? reader = null, ILocalModelTurnMeter? meter = null, IGpuSampler? gpuSampler = null)
        {
            _reader.Target = reader ?? new FakeReader();
            _gpu.Target = gpuSampler ?? new NoGpuSampler();
            _meter.Target = meter ?? new FakeMeter();
            _comfy.Target = new FakeComfyStats();
            _directory.Target = new FakeDirectory();
            _arbiter.Target = new FakeArbiterReader();
            _answer.Target = new FakeAnswerSpeed();
            _identity.Target = new FakeIdentityProbe(EngineIdentity.Empty);
            _ledger = new EngineCallLedger();
            return this;
        }

        // Живая идентичность (S2): только выставляет цель прокси — не трогает дорожки/читателей,
        // уже заданные UseEngine. Empty — поля modelLive/contextWindowLive/engineLive/drift нет.
        public StatsHost UseIdentity(EngineIdentity identity)
        {
            _identity.Target = new FakeIdentityProbe(identity);
            return this;
        }

        // Скорость ответа (фича «Скорость ответа»): снимок агрегатов по дорожкам — «нет данных»
        // или заданный тестом.
        public StatsHost UseSpeed(FakeAnswerSpeed speed)
        {
            Use();
            _answer.Target = speed;
            return this;
        }

        public StatsHost UseComfy(IComfyStats comfy)
        {
            Use();
            _comfy.Target = comfy;
            return this;
        }

        // Второй стенд: читатель главного — по просьбе, дорожки и арбитр — фейки.
        // reader — свой снимок главного стенда (по умолчанию — по mainConfigured).
        public StatsHost UseEngine(
            FakeDirectory dir, FakeArbiterReader? arbiter = null, IComfyStats? comfy = null,
            bool mainConfigured = false, ILocalModelTurnMeter? meter = null,
            FakeAnswerSpeed? answerSpeed = null, FakeReader? reader = null)
        {
            Use(meter: meter, reader: reader ?? new FakeReader
            {
                Current = new LocalModelStatsCurrent
                {
                    Configured = mainConfigured,
                    Status = mainConfigured ? "working" : "notConnected",
                },
            });
            _directory.Target = dir;
            if (arbiter is not null) _arbiter.Target = arbiter;
            if (comfy is not null) _comfy.Target = comfy;
            if (answerSpeed is not null) _answer.Target = answerSpeed;
            return this;
        }

        private sealed class SwapReader : ILocalModelStatsReader
        {
            public ILocalModelStatsReader Target { get; set; } = new FakeReader();
            public LocalModelStatsCurrent Current => Target.Current;
            public double? TokensPerStep => Target.TokensPerStep;
            public IReadOnlyList<LocalModelStatsPoint> GetHistory(TimeSpan window, long? sinceUnixMs = null) =>
                Target.GetHistory(window, sinceUnixMs);
        }

        private sealed class SwapGpu : IGpuSampler
        {
            public IGpuSampler Target { get; set; } = new NoGpuSampler();
            public Task<IReadOnlyList<GpuSample>> ReadAsync(CancellationToken ct = default) => Target.ReadAsync(ct);
        }

        private sealed class SwapMeter : ILocalModelTurnMeter
        {
            public ILocalModelTurnMeter Target { get; set; } = new FakeMeter();
            public IReadOnlyList<TurnChatLive> ActiveChats(string track = "main") => Target.ActiveChats(track);
            public LocalModelTurnSummary? GetLastTurn(string sessionId) => Target.GetLastTurn(sessionId);
        }

        private sealed class SwapComfy : IComfyStats
        {
            public IComfyStats Target { get; set; } = new FakeComfyStats();
            public Task<ComfyMediaStatsSnapshot?> GetMediaAsync(CancellationToken ct) => Target.GetMediaAsync(ct);
            public string? DescribePromptKind(string idPrefix) => Target.DescribePromptKind(idPrefix);
        }

        private sealed class SwapDirectory : ILocalEngineStatsDirectory
        {
            public ILocalEngineStatsDirectory Target { get; set; } = new FakeDirectory();
            public IReadOnlyList<string> Names => Target.Names;
            public LocalModelStatsCurrent? CurrentOf(string name) => Target.CurrentOf(name);
            public IReadOnlyList<LocalModelStatsPoint> HistoryOf(string name, TimeSpan window, long? sinceUnixMs = null) =>
                Target.HistoryOf(name, window, sinceUnixMs);
        }

        private sealed class SwapArbiter : IEngineArbiterStateReader
        {
            public IEngineArbiterStateReader Target { get; set; } = new FakeArbiterReader();
            public Task<EngineArbiterSnapshot?> GetAsync(string engineName, CancellationToken ct = default) =>
                Target.GetAsync(engineName, ct);
        }

        private sealed class SwapAnswerSpeed : ILocalModelAnswerSpeed
        {
            public ILocalModelAnswerSpeed Target { get; set; } = new FakeAnswerSpeed();
            public void OnRequestStarted(string requestId, string track, DateTimeOffset startedAt) =>
                Target.OnRequestStarted(requestId, track, startedAt);
            public void OnFirstToken(string requestId, DateTimeOffset at) => Target.OnFirstToken(requestId, at);
            public void OnRequestCompleted(string requestId, long? outputTokens, DateTimeOffset completedAt) =>
                Target.OnRequestCompleted(requestId, outputTokens, completedAt);
            public AnswerSpeedSnapshot SnapshotOf(string track) => Target.SnapshotOf(track);
        }

        private sealed class SwapIdentity : ILocalEngineIdentityProbe
        {
            public ILocalEngineIdentityProbe Target { get; set; } = new FakeIdentityProbe(EngineIdentity.Empty);
            public Task<EngineIdentity> ProbeAsync(string? baseUrl, CancellationToken ct = default) =>
                Target.ProbeAsync(baseUrl, ct);
        }
    }

    // ─── Авторизация ─────────────────────────────────────────────────────────────

    // Не-админ (роль user) → 403. Мутация: убрать [Authorize(Roles="admin")] — тест краснеет.
    [Fact]
    public async Task НеАдмин_403()
    {
        var resp = await _user.GetAsync("/api/local-model/stats");
        resp.StatusCode.Should().Be(HttpStatusCode.Forbidden);
    }

    // Аноним (без токена) → 401.
    [Fact]
    public async Task Аноним_401()
    {
        var anon = _hosts.Plain.Use().CreateClient();
        var resp = await anon.GetAsync("/api/local-model/stats");
        resp.StatusCode.Should().Be(HttpStatusCode.Unauthorized);
    }

    // Админ → 200 (даже если вертикаль включена и снимок пуст — configured может быть true/false).
    [Fact]
    public async Task Админ_200()
    {
        var resp = await _admin.GetAsync("/api/local-model/stats");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
    }

    // ─── Валидация window ─────────────────────────────────────────────────────────

    // window=bad (не число+m/h) → 400.
    [Fact]
    public async Task WindowBad_400()
    {
        var resp = await _admin.GetAsync("/api/local-model/stats?window=bad");
        resp.StatusCode.Should().Be(HttpStatusCode.BadRequest);
    }

    // window=30m — не в белом списке (5m/15m/1h) → 400. Мутация: вернуть приём любого <n>m
    // (старое поведение) — 30m снова 200, тест краснеет.
    [Fact]
    public async Task Window30m_400()
    {
        var resp = await _admin.GetAsync("/api/local-model/stats?window=30m");
        resp.StatusCode.Should().Be(HttpStatusCode.BadRequest);
    }

    // window=1m/5m/15m/1h — валидные → 200 (1m — окно графика, v2.4).
    [Theory]
    [InlineData("1m")]
    [InlineData("5m")]
    [InlineData("15m")]
    [InlineData("1h")]
    public async Task WindowВалидный_200(string window)
    {
        var resp = await _admin.GetAsync($"/api/local-model/stats?window={window}");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
    }

    // ─── since: только хвост ─────────────────────────────────────────────────────

    // since=<unix ms> — история отдаёт только точки новее этого момента.
    [Fact]
    public async Task Since_ОтдаётТолькоХвост()
    {
        // Фейковый reader: 4 точки по 5 с, t0..t0+15s. since = t0+10s → только 2 последние.
        var t0 = new DateTimeOffset(2026, 10, 13, 12, 0, 0, TimeSpan.Zero);
        var points = new List<LocalModelStatsPoint>();
        for (var i = 0; i < 4; i++)
            points.Add(new LocalModelStatsPoint
            {
                Timestamp = t0.AddSeconds(5 * i),
                GenThroughput = 10.0 * i,
                Running = 0,
                Waiting = 0,
            });

        var reader = new FakeReader
        {
            Current = new LocalModelStatsCurrent { Configured = true, Status = "working" },
            Points = points,
        };
        var factory = _hosts.Plain.Use(reader);
        using var client = factory.CreateAuthenticatedClient();

        var since = (long)t0.AddSeconds(10).ToUnixTimeMilliseconds();
        var resp = await client.GetAsync($"/api/local-model/stats?since={since}");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        var history = body.GetProperty("history");
        // Точки t0+10s (i=2) и t0+15s (i=3) — 2 точки; t0, t0+5s — нет.
        history.GetArrayLength().Should().Be(2, "since фильтрует кольцо по моменту, не по окну");
    }

    // ─── history.t: unix-мс (long) ─────────────────────────────────────────────────

    // history[].t — long (unix-мс), не ISO-строка. Мутация: вернуть T как DateTimeOffset
    // (сериализуется ISO) → t в JSON станет строкой, тест краснеет.
    [Fact]
    public async Task History_TimeIsUnixMs()
    {
        var t0 = DateTimeOffset.UtcNow;
        var reader = new FakeReader
        {
            Current = new LocalModelStatsCurrent { Configured = true, Status = "working" },
            Points =
            [
                new LocalModelStatsPoint
                {
                    Timestamp = t0,
                    GenThroughput = 42.0,
                    Running = 1,
                    Waiting = 0,
                },
            ],
        };
        var factory = _hosts.Plain.Use(reader);
        using var client = factory.CreateAuthenticatedClient();

        var resp = await client.GetAsync("/api/local-model/stats");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        var history = body.GetProperty("history");
        history.GetArrayLength().Should().Be(1);
        var t = history[0].GetProperty("t");
        // t — число (long), не строка.
        t.ValueKind.Should().Be(JsonValueKind.Number, "t в wire — unix-мс (long), не ISO-строка");
        t.GetInt64().Should().Be(t0.ToUnixTimeMilliseconds());
    }

    // history: серии кэша (v2.1) — шесть полей сериализуются camelCase:
    // kvUsage (доля 0..1), prefixHits/prefixQueries/ramHits/ramQueries/preemptions (приращения).
    // Мутация: не маппить поле из LocalModelStatsPoint в HistoryPointDto → null в JSON, тест краснеет.
    [Fact]
    public async Task History_СерииКэша_Сериализуются()
    {
        var t0 = DateTimeOffset.UtcNow;
        var reader = new FakeReader
        {
            Current = new LocalModelStatsCurrent { Configured = true, Status = "working" },
            Points =
            [
                new LocalModelStatsPoint
                {
                    Timestamp = t0,
                    GenThroughput = 42.0,
                    Running = 1,
                    Waiting = 0,
                    KvUsage = 0.87,
                    PrefixHits = 1234,
                    PrefixQueries = 5000,
                    RamHits = 77,
                    RamQueries = 900,
                    Preemptions = 3,
                },
            ],
        };
        var factory = _hosts.Plain.Use(reader);
        using var client = factory.CreateAuthenticatedClient();

        var resp = await client.GetAsync("/api/local-model/stats");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        var p = body.GetProperty("history")[0];

        p.GetProperty("kvUsage").GetDouble().Should().Be(0.87);
        p.GetProperty("prefixHits").GetInt64().Should().Be(1234);
        p.GetProperty("prefixQueries").GetInt64().Should().Be(5000);
        p.GetProperty("ramHits").GetInt64().Should().Be(77);
        p.GetProperty("ramQueries").GetInt64().Should().Be(900);
        p.GetProperty("preemptions").GetInt64().Should().Be(3);
    }

    // history: скорость на поток (вторая линия графика) — genTokens/itlSeconds сериализуются
    // camelCase. Мутация: не маппить поле из LocalModelStatsPoint в HistoryPointDto → null в JSON,
    // тест краснеет.
    [Fact]
    public async Task History_СкоростьНаПоток_Сериализуются()
    {
        var t0 = DateTimeOffset.UtcNow;
        var reader = new FakeReader
        {
            Current = new LocalModelStatsCurrent { Configured = true, Status = "working" },
            Points =
            [
                new LocalModelStatsPoint
                {
                    Timestamp = t0,
                    GenThroughput = 42.0,
                    Running = 1,
                    GenTokens = 600,
                    ItlSeconds = 10.5,
                },
            ],
        };
        var factory = _hosts.Plain.Use(reader);
        using var client = factory.CreateAuthenticatedClient();

        var resp = await client.GetAsync("/api/local-model/stats");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        var p = body.GetProperty("history")[0];

        p.GetProperty("genTokens").GetInt64().Should().Be(600);
        p.GetProperty("itlSeconds").GetDouble().Should().Be(10.5);
    }

    // ─── chats: phase — required string ─────────────────────────────────────────────

    // Пустая активная сессия → chats: []. ChatDto.Phase — required string (default "unknown"):
    // если шаг 19 начнёт наполнять chats, phase не будет null. Тест минимальный:
    // проверяет, что DTO по умолчанию даёт "unknown" (required string, не null).
    [Fact]
    public void Chats_UnknownPhaseWhenEmpty()
    {
        // DTO: Phase — non-nullable string, default "unknown".
        var dto = new LocalModelStatsController.ChatDto { Own = true };
        dto.Phase.Should().Be("unknown", "Phase — required string; без явного значения → unknown");
    }

    // ─── chats: анонимизация и othersCount (шаг 19) ───────────────────────────────

    // Свой чат — id/проект/название; чужой — «Чат другого пользователя», id/проект null.
    // Мутация: отдать чужой sessionId (или чужой title) — тест краснеет.
    [Fact]
    public async Task Chats_АнонимизацияЧужих()
    {
        var meter = new FakeMeter();
        var reader = new FakeReader
        {
            Current = new LocalModelStatsCurrent { Configured = true, Status = "working", Running = 2, Waiting = 0 },
        };
        var factory = _hosts.Plain.Use(reader, meter);
        using var admin = factory.CreateAuthenticatedClient();

        // OwnerId в grant — user.Id (sub в JWT), не username; id генерируется на фабрику,
        // поэтому берём токены из ТОЙ ЖЕ фабрики, что и запрос.
        var myId = SubOf(factory.GetToken(
            TestWebApplicationFactory.TestUsername, TestWebApplicationFactory.TestPassword));
        var otherId = SubOf(factory.GetToken(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword));
        meter.Chats =
        [
            new TurnChatLive("sess-mine", myId, "proj-1", "Мой чат", 42.0, "generating"),
            new TurnChatLive("sess-other", otherId, "proj-2", "Чат второго", 17.5, "queued"),
        ];

        var resp = await admin.GetAsync("/api/local-model/stats");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        var chats = body.GetProperty("chats");
        chats.GetArrayLength().Should().Be(2);

        var mine = chats[0];
        mine.GetProperty("own").GetBoolean().Should().BeTrue();
        mine.GetProperty("sessionId").GetString().Should().Be("sess-mine");
        mine.GetProperty("projectId").GetString().Should().Be("proj-1");
        mine.GetProperty("title").GetString().Should().Be("Мой чат");

        var other = chats[1];
        other.GetProperty("own").GetBoolean().Should().BeFalse();
        other.GetProperty("sessionId").ValueKind.Should().Be(JsonValueKind.Null, "чужой id наружу не уходит");
        other.GetProperty("projectId").ValueKind.Should().Be(JsonValueKind.Null, "чужой проект наружу не уходит");
        other.GetProperty("title").GetString().Should().Be("Чат другого пользователя");
    }

    // OwnerId — внутренний: в JSON чата его нет. Мутация: добавить ownerId в ChatDto — тест краснеет.
    [Fact]
    public async Task Chats_OwnerId_НеУтекает()
    {
        var meter = new FakeMeter
        {
            Chats = [new TurnChatLive("sess-1", "testuser", null, "Чат", null, "unknown")],
        };
        var reader = new FakeReader
        {
            Current = new LocalModelStatsCurrent { Configured = true, Status = "working" },
        };
        var factory = _hosts.Plain.Use(reader, meter);
        using var admin = factory.CreateAuthenticatedClient();

        var resp = await admin.GetAsync("/api/local-model/stats");
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        var chat = body.GetProperty("chats")[0];
        chat.TryGetProperty("ownerId", out _).Should().BeFalse("OwnerId — признак анонимизации, наружу не отдаём");
    }

    // othersCount = max(0, running + waiting − живых чатов): прогоны, которые счётчик не видит.
    // Мутация: вычесть running+waiting наоборот (active − running) — тест краснеет.
    [Fact]
    public async Task OthersCount_Формула()
    {
        var meter = new FakeMeter
        {
            Chats = [new TurnChatLive("sess-1", "testuser", null, "Чат", null, "generating")],
        };
        var reader = new FakeReader
        {
            Current = new LocalModelStatsCurrent { Configured = true, Status = "working", Running = 3, Waiting = 1 },
        };
        var factory = _hosts.Plain.Use(reader, meter);
        using var admin = factory.CreateAuthenticatedClient();

        var resp = await admin.GetAsync("/api/local-model/stats");
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        // 3 + 1 − 1 живой чат = 3 «других» прогона.
        body.GetProperty("othersCount").GetInt32().Should().Be(3);
    }

    // ─── unsupported из снимка ───────────────────────────────────────────────────

    // unsupported из снимка Current проходит в ответ без искажений.
    [Fact]
    public async Task Unsupported_ИзСнимка()
    {
        var reader = new FakeReader
        {
            Current = new LocalModelStatsCurrent
            {
                Configured = true,
                Status = "working",
                Unsupported = ["vllm:kv_cache_usage_perc", "vllm:ram_tier_hits"],
            },
        };
        var factory = _hosts.Plain.Use(reader);
        using var client = factory.CreateAuthenticatedClient();

        var resp = await client.GetAsync("/api/local-model/stats");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("unsupported").EnumerateArray().Select(s => s.GetString()!)
            .Should().Equal(new[] { "vllm:kv_cache_usage_perc", "vllm:ram_tier_hits" });
    }

    // ─── gpus: ВСЕ карты хоста (ADR-029 п.7) ─────────────────────────────────────────

    // Сэмплер отдаёт 2 карты → gpus в ответе содержит ОБЕ (index 0 и 1).
    // Мутация «маппить только samples[0]» (одну карту) → gpus.length 1, тест краснеет.
    [Fact]
    public async Task Gpus_AllCards_FromSampler()
    {
        var reader = new FakeReader
        {
            Current = new LocalModelStatsCurrent { Configured = true, Status = "working" },
        };
        var gpus = new FakeGpuSampler
        {
            Samples =
            [
                new GpuSample { Index = 0, Uuid = "GPU-uuid-1", Name = "NVIDIA GeForce RTX 3090", Utilization = 99, MemoryUsed = 24000, MemoryTotal = 24576, Temperature = 71, PowerDraw = 338, PowerLimit = 350 },
                new GpuSample { Index = 1, Uuid = "GPU-uuid-2", Name = "NVIDIA GeForce RTX 3090", Utilization = 100, MemoryUsed = 24100, MemoryTotal = 24576, Temperature = 72, PowerDraw = 340, PowerLimit = 350 },
            ],
        };
        var factory = _hosts.Plain.Use(reader, gpuSampler: gpus);
        using var admin = factory.CreateAuthenticatedClient();

        var resp = await admin.GetAsync("/api/local-model/stats");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();

        var g = body.GetProperty("gpus");
        g.GetArrayLength().Should().Be(2, "обе карты хоста, не только первая");
        g[0].GetProperty("index").GetInt32().Should().Be(0);
        g[0].GetProperty("utilPerc").GetInt32().Should().Be(99);
        g[1].GetProperty("index").GetInt32().Should().Be(1);
        g[1].GetProperty("utilPerc").GetInt32().Should().Be(100);
    }

    // Сэмплер отдаёт пустой список (нет nvidia-smi) → gpus null (без блока), а не пустой массив.
    [Fact]
    public async Task Gpus_EmptySampler_IsNull()
    {
        var reader = new FakeReader
        {
            Current = new LocalModelStatsCurrent { Configured = true, Status = "working" },
        };
        var factory = _hosts.Plain.Use(reader, gpuSampler: new FakeGpuSampler { Samples = [] });
        using var admin = factory.CreateAuthenticatedClient();

        var resp = await admin.GetAsync("/api/local-model/stats");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("gpus").ValueKind.Should().Be(JsonValueKind.Null, "нет карт — gpus null (без блока)");
    }

    // ─── tensorParallel: из секции Stats провайдера ───────────────────────────────────

    // Stats:TensorParallel задано (2) → tensorParallel в ответе = 2.
    // Мутация: не передавать Current.TensorParallel в ответ → null, тест краснеет.
    [Fact]
    public async Task TensorParallel_FromConfig()
    {
        var reader = new FakeReader
        {
            Current = new LocalModelStatsCurrent { Configured = true, Status = "working", TensorParallel = 2 },
        };
        var factory = _hosts.Plain.Use(reader);
        using var admin = factory.CreateAuthenticatedClient();

        var resp = await admin.GetAsync("/api/local-model/stats");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("tensorParallel").GetInt32().Should().Be(2);
    }

    // Stats:TensorParallel не задано (null) → tensorParallel null (фронт покажет число карт).
    [Fact]
    public async Task TensorParallel_NotSet_IsNull()
    {
        var reader = new FakeReader
        {
            Current = new LocalModelStatsCurrent { Configured = true, Status = "working" },
        };
        var factory = _hosts.Plain.Use(reader);
        using var admin = factory.CreateAuthenticatedClient();

        var resp = await admin.GetAsync("/api/local-model/stats");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("tensorParallel").ValueKind.Should().Be(JsonValueKind.Null, "не задано → null, фронт покажет число карт");
    }

    // ─── Подписи основного стенда из Stats: Model/EngineLabel/Topology ──────────────────

    // Подписи заданы → model из Stats:Model поверх идентификатора провайдера, engineLabel и
    // topology в ответе, engine — прежний тип формата метрик (по нему выбран парсер).
    // Мутация: не подставлять Stats:Model → в ответе останется "qwen3.8-27b", тест краснеет.
    [Fact]
    public async Task Labels_FromStats_OverrideModelAndAddEngineLabelAndTopology()
    {
        var reader = new FakeReader
        {
            Current = new LocalModelStatsCurrent { Configured = true, Status = "working", Engine = "vllm", Model = "qwen3.8-27b" },
        };
        var factory = _hosts.LabelsSet.Use(reader);
        using var admin = factory.CreateAuthenticatedClient();

        var resp = await admin.GetAsync("/api/local-model/stats");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("model").GetString().Should().Be("Qwen3.8-Flash-Next IQ3_XXS");
        body.GetProperty("engine").GetString().Should().Be("vllm", "тип формата метрик не подменяется");
        body.GetProperty("engineLabel").GetString().Should().Be("Strata 0.2.7", "пробелы по краям срезаются");
        body.GetProperty("topology").GetString().Should().Be("разрез слоёв 26/22");
    }

    // Подписи не заданы (пустая строка — как не задана) → model из снимка, полей engineLabel и
    // topology в ответе нет вовсе (ответ побайтно прежний).
    [Fact]
    public async Task Labels_NotSet_ModelFromSnapshot_NoLabelFields()
    {
        var reader = new FakeReader
        {
            Current = new LocalModelStatsCurrent { Configured = true, Status = "working", Engine = "vllm", Model = "qwen3.8-27b" },
        };
        var factory = _hosts.LabelsBlank.Use(reader);
        using var admin = factory.CreateAuthenticatedClient();

        var resp = await admin.GetAsync("/api/local-model/stats");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("model").GetString().Should().Be("qwen3.8-27b");
        body.TryGetProperty("engineLabel", out _).Should().BeFalse();
        body.TryGetProperty("topology", out _).Should().BeFalse();
    }

    // ─── Живая идентичность (S2): modelLive/contextWindowLive/drift ──────────────

    // Живой id не совпадает с id каталога (qwen3.8-27b — модель тестового провайдера), окно — иное → drift.model=true, contextWindow=true.
    // Мутация: не переключать modelLive на ответ — тест краснеет.
    [Fact]
    public async Task Stats_ЖиваяИдентичность_DriftПриРасхождении()
    {
        var reader = new FakeReader
        {
            Current = new LocalModelStatsCurrent { Configured = true, Status = "working", Engine = "vllm", Model = "qwen3.8-27b" },
        };
        var factory = _hosts.LabelsSet.Use(reader)
            .UseIdentity(new EngineIdentity("inkling-2-mini", 256000, null));
        using var admin = factory.CreateAuthenticatedClient();

        var resp = await admin.GetAsync("/api/local-model/stats");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("modelLive").GetString().Should().Be("inkling-2-mini");
        body.GetProperty("contextWindowLive").GetInt32().Should().Be(256000);
        body.TryGetProperty("engineLive", out _).Should().BeFalse();
        var drift = body.GetProperty("drift");
        drift.GetProperty("model").GetBoolean().Should().BeTrue("живой id не совпал ни с одним id каталога");
        drift.GetProperty("contextWindow").GetBoolean().Should().BeTrue("живое окно 256000 ≠ конфигурационному 262144");
        // Заявленные подписи остаются заявленной конфигурацией, а не подменяются живым:
        body.GetProperty("model").GetString().Should().Be("Qwen3.8-Flash-Next IQ3_XXS");
    }

    // Живой id совпадает с id каталога и окно — то же → drift не срабатывает.
    [Fact]
    public async Task Stats_ЖиваяИдентичность_Совпадение_DriftFalse()
    {
        var reader = new FakeReader
        {
            Current = new LocalModelStatsCurrent { Configured = true, Status = "working", Engine = "vllm", Model = "qwen3.8-27b" },
        };
        // Каталог — модели тестового локального провайдера (в боевом конфиге локальных провайдеров
        // с 23.11.2026 нет): стенд с локальным провайдером без Stats.
        var factory = _hosts.LocalPlain.Use(reader)
            .UseIdentity(new EngineIdentity("qwen3.8-27b", 262144, null));
        using var admin = factory.CreateAuthenticatedClient();

        var resp = await admin.GetAsync("/api/local-model/stats");
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("modelLive").GetString().Should().Be("qwen3.8-27b");
        body.GetProperty("contextWindowLive").GetInt32().Should().Be(262144);
        var drift = body.GetProperty("drift");
        drift.GetProperty("model").GetBoolean().Should().BeFalse();
        drift.GetProperty("contextWindow").GetBoolean().Should().BeFalse();
    }

    // Стенд не опрошен / ответ неоднозначный (Empty) → полей живой идентичности нет вовсе.
    [Fact]
    public async Task Stats_ЖиваяИдентичность_Пустая_ПолейНет()
    {
        var reader = new FakeReader
        {
            Current = new LocalModelStatsCurrent { Configured = true, Status = "working", Engine = "vllm", Model = "qwen3.8-27b" },
        };
        var factory = _hosts.Plain.Use(reader);
        using var admin = factory.CreateAuthenticatedClient();

        var resp = await admin.GetAsync("/api/local-model/stats");
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.TryGetProperty("modelLive", out _).Should().BeFalse();
        body.TryGetProperty("contextWindowLive", out _).Should().BeFalse();
        body.TryGetProperty("engineLive", out _).Should().BeFalse();
        body.TryGetProperty("drift", out _).Should().BeFalse();
    }

    // Именованный стенд: live id не совпадает с id каталога движка → drift.model.
    [Fact]
    public async Task Named_ЖиваяИдентичность_DriftModel()
    {
        var dir = new FakeDirectory();
        dir.Currents["gemma"] = new LocalModelStatsCurrent { Configured = true, Status = "working", Model = "gemma-4-26b-a4b" };
        var factory = _hosts.Engine.UseEngine(dir)
            .UseIdentity(new EngineIdentity("inkling-2-mini", 256000, null));
        using var admin = factory.CreateAuthenticatedClient();

        var resp = await admin.GetAsync("/api/local-model/stats?engine=gemma");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("modelLive").GetString().Should().Be("inkling-2-mini");
        body.GetProperty("contextWindowLive").GetInt32().Should().Be(256000);
        var drift = body.GetProperty("drift");
        drift.GetProperty("model").GetBoolean().Should().BeTrue("живой id не совпал с id каталога gemma-4-26b-a4b");
        drift.GetProperty("contextWindow").GetBoolean().Should().BeFalse("у движка NumCtx не задан — нельзя сравнивать окно");
    }

    // Именованный стенд: пустые identity — полей нет и drift нет.
    [Fact]
    public async Task Named_ЖиваяИдентичность_Пустая_ПолейНет()
    {
        var dir = new FakeDirectory();
        dir.Currents["gemma"] = new LocalModelStatsCurrent { Configured = true, Status = "working", Model = "gemma-4-26b-a4b" };
        var factory = _hosts.Engine.UseEngine(dir);
        using var admin = factory.CreateAuthenticatedClient();

        var resp = await admin.GetAsync("/api/local-model/stats?engine=gemma");
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.TryGetProperty("modelLive", out _).Should().BeFalse();
        body.TryGetProperty("drift", out _).Should().BeFalse();
    }

    // ─── Медиа: GET /api/local-model/stats/media ─────────────────────────────────

    // Не-админ (роль user) → 200 (ADR-030, 2026-10-18: «Медиа» — любой аутентифицированный),
    // scope "self". Мутация: вернуть [Authorize(Roles="admin")] на /stats/media — 403, тест краснеет.
    [Fact]
    public async Task Media_НеАдмин_200_ScopeSelf()
    {
        var resp = await _user.GetAsync("/api/local-model/stats/media");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("scope").GetString().Should().Be("self");
    }

    // Медиа-стенд не настроен (IComfyStats отдаёт снимок Configured:false, status:disabled)
    // → 200 {configured:false}, а не 500. Мутация: бросать при не настроенном / GetRequiredService
    // — 500, тест краснеет. (В тесте — фейк: реальный ComfyStats в Testing не строится,
    // т.к. его зависимость ComfyQueueMonitor — gated hosted, выключенный в тестовой среде.)
    [Fact]
    public async Task Media_НеНастроен_ConfiguredFalse()
    {
        var fake = new FakeComfyStats
        {
            Snapshot = new ComfyMediaStatsSnapshot(
                Configured: false,
                Status: "disabled",
                DownSince: null,
                Version: null,
                LoadedModels: [],
                SlotsUsed: 0,
                SlotsLimit: 4,
                Gpus: [],
                Running: [],
                Queue: [],
                LastHour: [],
                Unsupported: []),
        };
        var factory = _hosts.Plain.UseComfy(fake);
        using var admin = factory.CreateAuthenticatedClient();
        var resp = await admin.GetAsync("/api/local-model/stats/media");
        resp.StatusCode.Should().Be(HttpStatusCode.OK, "не настроенный медиа-стенд — 200, а не 500");
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("configured").GetBoolean().Should().BeFalse();
        body.GetProperty("comfy").GetProperty("status").GetString().Should().Be("disabled");
    }

    // Анонимизация чужих прогонов: свой — own=true, sessionId/projectId отдаются;
    // чужой — own=false, sessionId/projectId null, title «Чат другого пользователя».
    // Мутация: отдать чужой sessionId (или title) — тест краснеет.
    [Fact]
    public async Task Media_АнонимизацияЧужих()
    {
        var fake = new FakeComfyStats();
        var factory = _hosts.Plain.UseComfy(fake);
        using var admin = factory.CreateAuthenticatedClient();

        // Ids из ТОЙ ЖЕ фабрики, что и запрос: sub в JWT генерируется на фабрику,
        // поэтому OwnerId в строках должен совпадать с sub этого же хоста.
        var myId = SubOf(factory.GetToken(TestWebApplicationFactory.TestUsername, TestWebApplicationFactory.TestPassword));
        var otherId = SubOf(factory.GetToken(TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword));
        var t0 = new DateTimeOffset(2026, 10, 13, 12, 0, 0, TimeSpan.Zero);

        // Снимок заполняется ПОСЛЕ получения id: фейк — singleton, контроллер читает его при запросе.
        fake.Snapshot = new ComfyMediaStatsSnapshot(
            Configured: true,
            Status: "working",
            DownSince: null,
            Version: "1.0",
            LoadedModels: [],
            SlotsUsed: 2,
            SlotsLimit: 4,
            Gpus: [],
            Running:
            [
                new ComfyJobRow("image", "t2i", false, myId, "sess-mine", "proj-1", null, null, 40, true, 120, 80, null, t0),
                new ComfyJobRow("video", "t2v", true, otherId, "sess-other", "proj-2", null, null, null, false, 600, null, null, t0),
            ],
            Queue:
            [
                new ComfyJobRow("audio", "tts", false, otherId, "sess-q", "proj-q", "instance", null, null, false, 90, null, 30, null),
            ],
            LastHour:
            [
                new ComfyDoneRow("image", "t2i", otherId, "completed", 60, 120, t0),
            ],
            Unsupported: []);

        var resp = await admin.GetAsync("/api/local-model/stats/media");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();

        // running[0] — свой: sessionId/projectId отдаются, own=true.
        var mine = body.GetProperty("running")[0];
        mine.GetProperty("own").GetBoolean().Should().BeTrue();
        mine.GetProperty("sessionId").GetString().Should().Be("sess-mine");
        mine.GetProperty("projectId").GetString().Should().Be("proj-1");

        // running[1] — чужой: sessionId/projectId null, title «Чат другого пользователя».
        var other = body.GetProperty("running")[1];
        other.GetProperty("own").GetBoolean().Should().BeFalse();
        other.GetProperty("sessionId").ValueKind.Should().Be(JsonValueKind.Null, "чужой id наружу не уходит");
        other.GetProperty("projectId").ValueKind.Should().Be(JsonValueKind.Null, "чужой проект наружу не уходит");
        other.GetProperty("title").GetString().Should().Be("Чат другого пользователя");

        // queue[0] — чужой (instance): position=1, sessionId null, title «Чат другого пользователя».
        var q = body.GetProperty("queue")[0];
        q.GetProperty("position").GetInt32().Should().Be(1);
        q.GetProperty("own").GetBoolean().Should().BeFalse();
        q.GetProperty("sessionId").ValueKind.Should().Be(JsonValueKind.Null);
        q.GetProperty("title").GetString().Should().Be("Чат другого пользователя");
        q.GetProperty("foreign").GetString().Should().Be("instance");

        // lastHour[0] — чужой: own=false.
        var done = body.GetProperty("lastHour")[0];
        done.GetProperty("own").GetBoolean().Should().BeFalse();
        done.GetProperty("outcome").GetString().Should().Be("completed");
    }

    // OwnerId — внутренний: в JSON строк running/queue/lastHour его нет.
    // Мутация: добавить ownerId в любой из DTO — тест краснеет.
    [Fact]
    public async Task Media_OwnerId_НеУтекает()
    {
        var fake = new FakeComfyStats();
        var factory = _hosts.Plain.UseComfy(fake);
        using var admin = factory.CreateAuthenticatedClient();

        var otherId = SubOf(factory.GetToken(TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword));
        var t0 = new DateTimeOffset(2026, 10, 13, 12, 0, 0, TimeSpan.Zero);

        fake.Snapshot = new ComfyMediaStatsSnapshot(
            Configured: true,
            Status: "working",
            DownSince: null,
            Version: null,
            LoadedModels: [],
            SlotsUsed: 1,
            SlotsLimit: 4,
            Gpus: [],
            Running:
            [
                new ComfyJobRow("image", "t2i", false, otherId, "sess-x", "proj-x", null, null, null, false, 100, null, null, t0),
            ],
            Queue:
            [
                new ComfyJobRow("video", "t2v", false, otherId, "sess-y", "proj-y", "external", null, null, false, 200, null, 10, null),
            ],
            LastHour:
            [
                new ComfyDoneRow("audio", "tts", otherId, "failed", 30, 90, t0),
            ],
            Unsupported: []);

        var resp = await admin.GetAsync("/api/local-model/stats/media");
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();

        // Ни в одной строке running/queue/lastHour ownerId наружу не уходит.
        body.GetProperty("running")[0].TryGetProperty("ownerId", out _).Should().BeFalse("ownerId в running наружу не уходит");
        body.GetProperty("queue")[0].TryGetProperty("ownerId", out _).Should().BeFalse("ownerId в queue наружу не уходит");
        body.GetProperty("lastHour")[0].TryGetProperty("ownerId", out _).Should().BeFalse("ownerId в lastHour наружу не уходит");
    }

    // since=<unix ms> — lastHour отдаёт только завершённые новее момента (как хвост в «Текст»).
    [Fact]
    public async Task Media_Since_ФильтруетLastHour()
    {
        var fake = new FakeComfyStats();
        var factory = _hosts.Plain.UseComfy(fake);
        using var admin = factory.CreateAuthenticatedClient();

        var myId = SubOf(factory.GetToken(TestWebApplicationFactory.TestUsername, TestWebApplicationFactory.TestPassword));
        var t0 = new DateTimeOffset(2026, 10, 13, 12, 0, 0, TimeSpan.Zero);

        fake.Snapshot = new ComfyMediaStatsSnapshot(
            Configured: true,
            Status: "working",
            DownSince: null,
            Version: null,
            LoadedModels: [],
            SlotsUsed: 0,
            SlotsLimit: 4,
            Gpus: [],
            Running: [],
            Queue: [],
            LastHour:
            [
                new ComfyDoneRow("image", "t2i", myId, "completed", 60, 120, t0),
                new ComfyDoneRow("video", "t2v", myId, "failed", 300, 600, t0.AddSeconds(30)),
            ],
            Unsupported: []);

        // since = t0+15s → только t0+30s (1 запись); t0 — нет.
        var since = (long)t0.AddSeconds(15).ToUnixTimeMilliseconds();
        var resp = await admin.GetAsync($"/api/local-model/stats/media?since={since}");
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("lastHour").GetArrayLength().Should().Be(1, "since фильтрует lastHour по моменту, не по окну");
    }

    // ─── Медиа: gpus + loadedModels из узла (маршрут /ccs/stats, шаг 31) ───────────────

    // Узел сообщает: gpus (roles:media) + loadedModels в ответе
    [Fact]
    public async Task Media_Gpus_И_LoadedModels_Из_Узла()
    {
        var fake = new FakeComfyStats();
        var factory = _hosts.Plain.UseComfy(fake);
        using var admin = factory.CreateAuthenticatedClient();

        fake.Snapshot = new ComfyMediaStatsSnapshot(
            Configured: true,
            Status: "working",
            DownSince: null,
            Version: "1.0",
            Gpus: [new ComfyGpuInfo(0, "", "NVIDIA GeForce RTX 3090", 97, 21874, 24576, 71, 338, 350)],
            LoadedModels: ["qwen_image.safetensors", "AutoencoderKL"],
            SlotsUsed: 1,
            SlotsLimit: 4,
            Running: [],
            Queue: [],
            LastHour: [],
            Unsupported: []);

        var resp = await admin.GetAsync("/api/local-model/stats/media");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();

        // gpus: одна карта, roles ["media"], данные узла
        var gpus = body.GetProperty("gpus");
        gpus.GetArrayLength().Should().Be(1);
        gpus[0].GetProperty("roles").GetArrayLength().Should().Be(1);
        gpus[0].GetProperty("roles")[0].GetString().Should().Be("media");
        gpus[0].GetProperty("name").GetString().Should().Be("NVIDIA GeForce RTX 3090");
        gpus[0].GetProperty("index").GetInt32().Should().Be(0);
        gpus[0].GetProperty("utilPerc").GetInt32().Should().Be(97);
        gpus[0].GetProperty("memUsedMb").GetInt64().Should().Be(21874);

        // loadedModels: имена моделей
        var loaded = body.GetProperty("loadedModels");
        loaded.GetArrayLength().Should().Be(2);
        loaded[0].GetString().Should().Be("qwen_image.safetensors");
        loaded[1].GetString().Should().Be("AutoencoderKL");
    }

    // Узел не сообщает (gpus/loadedModels пустые): gpus null, loadedModels null
    [Fact]
    public async Task Media_БезДанных_Узла_GpusNull()
    {
        var fake = new FakeComfyStats();
        var factory = _hosts.Plain.UseComfy(fake);
        using var admin = factory.CreateAuthenticatedClient();

        fake.Snapshot = new ComfyMediaStatsSnapshot(
            Configured: true,
            Status: "working",
            DownSince: null,
            Version: "1.0",
            Gpus: [],
            LoadedModels: [],
            SlotsUsed: 0,
            SlotsLimit: 4,
            Running: [],
            Queue: [],
            LastHour: [],
            Unsupported: ["узел не сообщает загруженные модели"]);

        var resp = await admin.GetAsync("/api/local-model/stats/media");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();

        // gpus null (не пустой массив): узел не сообщает
        body.GetProperty("gpus").ValueKind.Should().Be(JsonValueKind.Null, "нет данных узла — gpus null");
        body.GetProperty("loadedModels").ValueKind.Should().Be(JsonValueKind.Null, "нет данных узла — loadedModels null");
        // пометка «не сообщает» проходит в unsupported
        body.GetProperty("unsupported").EnumerateArray().Select(e => e.GetString()!)
            .Should().Contain("узел не сообщает загруженные модели");
    }

    // ─── Медиа: изоляция не-админа (ADR-030, 2026-10-18) ─────────────────────────────

    // Снимок с двумя владельцами: myId (testuser/админ) и otherId (seconduser/не-админ).
    // running: по одному своему/чужому; queue: 4 строки (2 чужих, 2 своих, чередуясь);
    // lastHour: по одной. Не-админ — otherId.
    private static ComfyMediaStatsSnapshot TwoOwnerSnapshot(string myId, string otherId)
    {
        var t0 = new DateTimeOffset(2026, 10, 13, 12, 0, 0, TimeSpan.Zero);
        return new ComfyMediaStatsSnapshot(
            Configured: true,
            Status: "working",
            DownSince: null,
            Version: "1.0",
            Gpus: [new ComfyGpuInfo(0, "", "RTX 3090", 97, 21874, 24576, 71, 338, 350)],
            LoadedModels: ["qwen_image.safetensors"],
            SlotsUsed: 2,
            SlotsLimit: 4,
            Running:
            [
                new ComfyJobRow("image", "t2i", false, otherId, "sess-mine", "proj-1", null, null, 40, true, 120, 80, null, t0),
                new ComfyJobRow("video", "t2v", true, myId, "sess-other", "proj-2", null, null, null, false, 600, null, null, t0),
            ],
            Queue:
            [
                new ComfyJobRow("audio", "tts", false, myId, "sess-a1", "proj-a1", null, null, null, false, 90, null, 30, null),
                new ComfyJobRow("image", "t2i", false, otherId, "sess-a2", "proj-a2", null, null, null, false, 90, null, 30, null),
                new ComfyJobRow("video", "t2v", false, myId, "sess-a3", "proj-a3", null, null, null, false, 90, null, 30, null),
                new ComfyJobRow("image", "t2i", false, otherId, "sess-a4", "proj-a4", null, null, null, false, 90, null, 30, null),
            ],
            LastHour:
            [
                new ComfyDoneRow("image", "t2i", otherId, "completed", 60, 120, t0),
                new ComfyDoneRow("video", "t2v", myId, "failed", 300, 600, t0),
            ],
            Unsupported: []);
    }

    // Не-админ видит только свои строки (OwnerId == sub, не Foreign): чужие (running/queue/lastHour)
    // не попадают в ответ вовсе. Мутация: не фильтровать по OwnerId/Foreign — чужая строка
    // просочится, тест краснеет.
    [Fact]
    public async Task Media_НеАдмин_ТолькоСвоиСтроки()
    {
        var fake = new FakeComfyStats();
        var factory = _hosts.Plain.UseComfy(fake);
        using var nonAdmin = factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);

        var myId = SubOf(factory.GetToken(TestWebApplicationFactory.TestUsername, TestWebApplicationFactory.TestPassword));
        var otherId = SubOf(factory.GetToken(TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword));
        fake.Snapshot = TwoOwnerSnapshot(myId, otherId);

        var resp = await nonAdmin.GetAsync("/api/local-model/stats/media");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();

        // running: только своя (1 строка), own=true; чужая (admin) не попала.
        var running = body.GetProperty("running");
        running.GetArrayLength().Should().Be(1, "не-админ видит только свои прогоны");
        running[0].GetProperty("own").GetBoolean().Should().BeTrue();
        running[0].GetProperty("sessionId").GetString().Should().Be("sess-mine");

        // queue: только свои (2 строки), позиции — в ПОЛНОЙ очереди (2 и 4), не перенумерованные.
        var queue = body.GetProperty("queue");
        queue.GetArrayLength().Should().Be(2, "не-админ видит только свои задачи в очереди");
        queue[0].GetProperty("position").GetInt32().Should().Be(2, "позиция в полной очереди, не в отфильтрованном");
        queue[1].GetProperty("position").GetInt32().Should().Be(4);
        queue[0].GetProperty("sessionId").GetString().Should().Be("sess-a2");

        // lastHour: только свой (1 строка), own=true; чужая (admin) не попала.
        var lastHour = body.GetProperty("lastHour");
        lastHour.GetArrayLength().Should().Be(1, "не-админ видит только свои завершённые");
        lastHour[0].GetProperty("own").GetBoolean().Should().BeTrue();
        lastHour[0].GetProperty("outcome").GetString().Should().Be("completed");
    }

    // Не-админ: gpus null (скрыты), queueAhead — по ПОЛНОЙ очереди (1 задача перед первой своей).
    // Мутация: gpus отдавать не-админу (или queueAhead считать по отфильтрованному) — тест краснеет.
    [Fact]
    public async Task Media_НеАдмин_GpusNull_И_QueueAhead()
    {
        var fake = new FakeComfyStats();
        var factory = _hosts.Plain.UseComfy(fake);
        using var nonAdmin = factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);

        var myId = SubOf(factory.GetToken(TestWebApplicationFactory.TestUsername, TestWebApplicationFactory.TestPassword));
        var otherId = SubOf(factory.GetToken(TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword));
        fake.Snapshot = TwoOwnerSnapshot(myId, otherId);

        var resp = await nonAdmin.GetAsync("/api/local-model/stats/media");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();

        // gpus скрыты у не-админа (null, не пустой массив).
        body.GetProperty("gpus").ValueKind.Should().Be(JsonValueKind.Null, "gpus у не-админа — null");
        // queueAhead: первая своя задача в полной очереди — позиция 2, перед ней 1 (чужая a1).
        body.GetProperty("queueAhead").GetInt32().Should().Be(1, "задач перед первой своей в полной очереди");
        // loadedModels/slots/comfy — как есть (не скрыты).
        body.GetProperty("loadedModels").GetArrayLength().Should().Be(1);
        body.GetProperty("slots").GetProperty("used").GetInt32().Should().Be(2);
    }

    // Админ: scope "all", gpus на месте, ВСЕ строки (свои и чужие), queueAhead по своим.
    // Мутация: scope "self" у админа (или фильтровать чужие) — тест краснеет.
    [Fact]
    public async Task Media_Админ_ScopeAll_ВсеСтроки()
    {
        var fake = new FakeComfyStats();
        var factory = _hosts.Plain.UseComfy(fake);
        using var admin = factory.CreateAuthenticatedClient();

        var myId = SubOf(factory.GetToken(TestWebApplicationFactory.TestUsername, TestWebApplicationFactory.TestPassword));
        var otherId = SubOf(factory.GetToken(TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword));
        fake.Snapshot = TwoOwnerSnapshot(myId, otherId);

        var resp = await admin.GetAsync("/api/local-model/stats/media");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();

        body.GetProperty("scope").GetString().Should().Be("all");
        // gpus на месте (1 карта).
        body.GetProperty("gpus").GetArrayLength().Should().Be(1);
        // ВСЕ строки: running 2, queue 4, lastHour 2.
        body.GetProperty("running").GetArrayLength().Should().Be(2);
        body.GetProperty("queue").GetArrayLength().Should().Be(4);
        body.GetProperty("lastHour").GetArrayLength().Should().Be(2);
        // queueAhead: первая СВОЯ (admin) задача в полной очереди — позиция 1, перед ней 0.
        body.GetProperty("queueAhead").GetInt32().Should().Be(0);
    }

    // М2б: gatewayAhead — сколько из задач, стоящих перед первой своей, поставлены площадкой.
    // Очередь: [чужая шлюзовая, чужая наша, своя] → queueAhead=2, gatewayAhead=1.
    // Мутация: считать все задачи перед своей (а не только шлюзовые) — gatewayAhead=2, тест краснеет.
    [Fact]
    public async Task Media_GatewayAhead_SchitaetTolkoShlyuzovyePeredSvoej()
    {
        var fake = new FakeComfyStats();
        var factory = _hosts.Plain.UseComfy(fake);
        using var admin = factory.CreateAuthenticatedClient();

        var myId = SubOf(factory.GetToken(TestWebApplicationFactory.TestUsername, TestWebApplicationFactory.TestPassword));
        var otherId = SubOf(factory.GetToken(TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword));
        var t0 = new DateTimeOffset(2026, 10, 13, 12, 0, 0, TimeSpan.Zero);
        fake.Snapshot = new ComfyMediaStatsSnapshot(
            Configured: true,
            Status: "working",
            DownSince: null,
            Version: "1.0",
            Gpus: [],
            LoadedModels: [],
            SlotsUsed: 0,
            SlotsLimit: 4,
            Running: [],
            Queue:
            [
                new ComfyJobRow("image", "t2i", false, otherId, null, null, null, null, null, false, 90, null, 30, null, Gateway: true),
                new ComfyJobRow("image", "t2i", false, otherId, null, null, null, null, null, false, 90, null, 30, null),
                new ComfyJobRow("image", "t2i", false, myId, "sess-mine", "proj-1", null, null, null, false, 90, null, 30, null),
            ],
            LastHour: [],
            Unsupported: []);

        var resp = await admin.GetAsync("/api/local-model/stats/media");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();

        body.GetProperty("queueAhead").GetInt32().Should().Be(2, "перед первой своей две чужие");
        body.GetProperty("gatewayAhead").GetInt32().Should().Be(1, "из них площадкой поставлена одна");
    }

    // Рубильник MediaForUsers=false: не-админ → 404 (как будто функции нет), админ работает (200).
    // Мутация: не проверять рубильник для не-админа — 200, тест краснеет.
    [Fact]
    public async Task Media_MediaForUsersFalse_НеАдмин404_Админ200()
    {
        var fake = new FakeComfyStats();
        var factory = _hosts.MediaOff.UseComfy(fake);
        using var nonAdmin = factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);
        using var admin = factory.CreateAuthenticatedClient();

        var myId = SubOf(factory.GetToken(TestWebApplicationFactory.TestUsername, TestWebApplicationFactory.TestPassword));
        var otherId = SubOf(factory.GetToken(TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword));
        fake.Snapshot = TwoOwnerSnapshot(myId, otherId);

        var respUser = await nonAdmin.GetAsync("/api/local-model/stats/media");
        respUser.StatusCode.Should().Be(HttpStatusCode.NotFound, "не-админ без MediaForUsers — 404");

        var respAdmin = await admin.GetAsync("/api/local-model/stats/media");
        respAdmin.StatusCode.Should().Be(HttpStatusCode.OK, "админ не зависит от MediaForUsers");
        var body = await respAdmin.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("scope").GetString().Should().Be("all");
    }

    // Режим поставщика gateway (ADR-044 §7): стенд на стороне поставщика — «Железо» и
    // «Загружено сейчас» в stats/media честно пустые (hardware/gpus/loadedModels пусты), своё
    // железо к локальным картинкам отношения не имеет. Папки-файл нет — comfy: как раньше
    // (gpu и модели узла приходят). Мутация: не гасить блоки в gateway — gpus приходят, тест краснеет.
    [Fact]
    public async Task Media_GatewayMode_ZhelezoIGruzkaPusty()
    {
        var fake = new FakeComfyStats();
        var factory = _hosts.Plain.UseComfy(fake);
        using var admin = factory.CreateAuthenticatedClient();
        fake.Snapshot = new ComfyMediaStatsSnapshot(
            Configured: true,
            Status: "working",
            DownSince: null,
            Version: "1.0",
            Gpus: [new ComfyGpuInfo(0, "", "NVIDIA GeForce RTX 3090", 97, 21874, 24576, 71, 338, 350)],
            LoadedModels: ["qwen_image.safetensors"],
            SlotsUsed: 1,
            SlotsLimit: 4,
            Running: [],
            Queue: [],
            LastHour: [],
            Unsupported: []);

        // gateway-режим включается файлом поставщика рядом с DataPath (чтение живьём);
        // хост стартует лениво — каталог создаём сами
        Directory.CreateDirectory(factory.TempDir);
        var providerFile = Path.Combine(factory.TempDir, "local-media-provider.json");
        File.WriteAllText(providerFile, """{"mode":"gateway"}""");
        try
        {
            var resp = await admin.GetAsync("/api/local-model/stats/media");
            resp.EnsureSuccessStatusCode();
            var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
            // Hardware с WhenWritingNull: при null поля в JSON нет вовсе
            body.TryGetProperty("hardware", out _).Should().BeFalse("«Железо» — стенд на стороне поставщика");
            body.GetProperty("gpus").ValueKind.Should().Be(JsonValueKind.Null, "gpu площадки — не наши gpu");
            body.GetProperty("loadedModels").ValueKind.Should().Be(JsonValueKind.Null,
                "«Загружено сейчас» — модели стенда поставщика");
            // Флаг режима фронту: по нему рисуется «стенд на стороне поставщика», а не «нет данных»
            body.GetProperty("gateway").GetBoolean().Should().BeTrue();
            // Сводка фермы тоже несёт флаг — вкладка «Стенды» по нему показывает то же состояние
            var farm = await (await admin.GetAsync("/api/local-model/hardware/farm")).Content.ReadFromJsonAsync<JsonElement>();
            farm.GetProperty("gateway").GetBoolean().Should().BeTrue();
        }
        finally
        {
            File.Delete(providerFile);
        }

        // comfy (файла нет) — прежнее поведение: gpu и модели узла приходят
        var comfy = await admin.GetAsync("/api/local-model/stats/media");
        comfy.EnsureSuccessStatusCode();
        var comfyBody = await comfy.Content.ReadFromJsonAsync<JsonElement>();
        comfyBody.GetProperty("gpus").GetArrayLength().Should().Be(1, "в comfy — как раньше");
        comfyBody.GetProperty("loadedModels").GetArrayLength().Should().Be(1);
        comfyBody.GetProperty("gateway").GetBoolean().Should().BeFalse("comfy — свой стенд");
    }

    // ─── Второй стенд (Б3c): регрессия основного ответа ─────────────────────────────────

    // Снапшот снят на коде ДО Б3c (временным StatsSnapshotCapture, та же фикстура): ответ
    // без engine не должен меняться ни байтом, когда появляются параметр engine и блок duty.
    // Мутация: снять [JsonIgnore(WhenWritingNull)] с Duty в DTO — в JSON появится "duty":null,
    // тест краснеет.
    // Исключение из «ни байтом» — блок answerSpeed (фича «Скорость ответа», контракт заморожен
    // в docs/features/llm-answer-speed-spec.md): он добавлен в контракт сознательно, снимок
    // обновлён по нему. Пустой сборщик даёт окна с null-метриками и requests 0 — «нет данных»,
    // а не «ноль скорости».
    [Fact]
    public async Task StatsБезEngine_СнапшотJSON()
    {
        var t0 = new DateTimeOffset(2026, 10, 28, 11, 0, 0, TimeSpan.Zero);
        var reader = new FakeReader
        {
            Current = new LocalModelStatsCurrent
            {
                Configured = true, Engine = "vllm", Model = "qwen35-9b", Status = "busy",
                DownSince = t0, Running = 2, Waiting = 1, SpeculativeSpeedup = 3.3, CleanStepMs = 58.0,
                Kv = new LocalModelStatsKv
                {
                    UsagePerc = 0.61, RamTierPerc = 0.39, PrefixHitPerc = 0.87, RamTierHitPerc = 0.52,
                    Preemptions = 7, GenPerStream = 38.0, PrefillPerStream = 640.0,
                },
                Unsupported = ["vllm:request_queue_time_seconds_sum"],
                TensorParallel = 2,
            },
            Points =
            [
                new LocalModelStatsPoint
                {
                    Timestamp = t0, GenThroughput = 42.0, Running = 2, Waiting = 1, KvUsage = 0.61,
                    PrefixHits = 1234, PrefixQueries = 5000, RamHits = 77, RamQueries = 900, Preemptions = 3,
                    GenTokens = 600, ItlSeconds = 10.5, ItlCount = 120, PrefillSeconds = 2.5, QueueSeconds = 1.5, PromptTokens = 900,
                },
            ],
        };
        var factory = _hosts.Plain.Use(reader, gpuSampler: new FakeGpuSampler
        {
            Samples = [new GpuSample { Index = 0, Uuid = "GPU-1", Name = "NVIDIA GeForce RTX 3090", Utilization = 99, MemoryUsed = 24000, MemoryTotal = 24576, Temperature = 71, PowerDraw = 338, PowerLimit = 350 }],
        });
        using var admin = factory.CreateAuthenticatedClient();
        var since = (long)t0.AddSeconds(-60).ToUnixTimeMilliseconds();
        var body = await (await admin.GetAsync($"/api/local-model/stats?since={since}")).Content.ReadAsStringAsync();

        body.Should().Be("""{"configured":true,"engine":"vllm","model":"qwen35-9b","tensorParallel":2,"status":"busy","downSince":1793185200000,"running":2,"waiting":1,"othersCount":3,"speed":{"genPerStream":38,"prefillPerStream":640,"speculativeSpeedup":3.3},"cleanStepMs":58,"answerSpeed":{"windows":[{"window":"5m","endToEndTps":null,"medianTps":null,"medianTtftSec":null,"p90TtftSec":null,"requests":0},{"window":"1h","endToEndTps":null,"medianTps":null,"medianTtftSec":null,"p90TtftSec":null,"requests":0}],"minTokensForMedian":32},"kv":{"usagePerc":0.61,"ramTierPerc":0.39,"prefixHitPerc":0.87,"ramTierHitPerc":0.52,"preemptions15m":7},"gpus":[{"index":0,"name":"NVIDIA GeForce RTX 3090","utilPerc":99,"memUsedMb":24000,"memTotalMb":24576,"tempC":71,"powerW":338,"powerLimitW":350}],"history":[{"t":1793185200000,"genThroughput":42,"waiting":1,"running":2,"kvUsage":0.61,"prefixHits":1234,"prefixQueries":5000,"ramHits":77,"ramQueries":900,"preemptions":3,"genTokens":600,"itlSeconds":10.5,"itlCount":120,"cleanStepMs":58,"prefillSeconds":2.5,"queueSeconds":1.5,"promptTokens":900}],"chats":[],"unsupported":["vllm:request_queue_time_seconds_sum"],"hardware":{"level":"ok","gpus":[],"nodes":[{"key":"worker","level":"ok"}]}}""");
    }

    // ─── Второй стенд (Б3c): GET /api/local-model/engines ───────────────────────────────

    // Роль на действии: не-админ → 403. Мутация: снять [Authorize(Roles="admin")] — 200, краснеет.
    [Fact]
    public async Task Engines_НеАдмин_403()
    {
        var factory = _hosts.Engine.UseEngine(new FakeDirectory());
        using var user = factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);
        (await user.GetAsync("/api/local-model/engines")).StatusCode.Should().Be(HttpStatusCode.Forbidden);
    }

    // Список для переключателя: main — всегда первым; известный движок с дорожкой — configured.
    // «Engine без vLLM тоже configured» (Ф6): main не настроен, gemma — настроен.
    // Мутация: не отдавать title/main — первые assert'ы краснеют.
    [Fact]
    public async Task Engines_СписокДвижков_MainИEngine()
    {
        var dir = new FakeDirectory();
        dir.Currents["main"] = new LocalModelStatsCurrent { Configured = false, Status = "notConnected" };
        dir.Currents["gemma"] = new LocalModelStatsCurrent { Configured = true, Engine = "llama-server", Status = "working" };
        var factory = _hosts.Engine.UseEngine(dir, mainConfigured: false);
        using var admin = factory.CreateAuthenticatedClient();

        var body = await (await admin.GetAsync("/api/local-model/engines")).Content.ReadFromJsonAsync<JsonElement>();
        var list = body.EnumerateArray().ToList();
        list.Count.Should().Be(2, "main + известный gemma");

        list[0].GetProperty("name").GetString().Should().Be("main");
        list[0].GetProperty("title").GetString().Should().Be("Основная");
        list[0].GetProperty("configured").GetBoolean().Should().BeFalse("vLLM не настроен");
        list[1].GetProperty("name").GetString().Should().Be("gemma");
        list[1].GetProperty("title").GetString().Should().Be("Gemma", "подпись сегмента без Title — ключ с заглавной");
        list[1].GetProperty("configured").GetBoolean().Should().BeTrue("Engine без vLLM тоже configured");
    }

    // Подписи вкладок — короткие названия моделей из конфига: Stats:Title основного локального
    // провайдера и LocalEngines:<имя>:Title. Основной провайдер — первый IsLocal СО Stats, даже если
    // раньше по алфавиту стоит локальный провайдер без Stats. Мутация: брать первый IsLocal —
    // main получит «Основная», первый assert краснеет; не читать Title движка — краснеет второй.
    [Fact]
    public async Task Engines_ПодписиИзКонфига_ИПровайдерСоStats()
    {
        var dir = new FakeDirectory();
        dir.Currents["main"] = new LocalModelStatsCurrent { Configured = true, Status = "working" };
        dir.Currents["gemma"] = new LocalModelStatsCurrent { Configured = true, Engine = "llama-server", Status = "working" };
        var factory = _hosts.TitlesSet.UseEngine(dir, mainConfigured: true);
        using var admin = factory.CreateAuthenticatedClient();

        var body = await (await admin.GetAsync("/api/local-model/engines")).Content.ReadFromJsonAsync<JsonElement>();
        var list = body.EnumerateArray().ToList();
        list[0].GetProperty("title").GetString().Should().Be("Flash-Next", "Stats:Title провайдера со Stats, а не первого IsLocal");
        list[1].GetProperty("title").GetString().Should().Be("Gemma 4", "LocalEngines:gemma:Title");
        var main = await admin.GetFromJsonAsync<JsonElement>("/api/local-model/stats");
        main.GetProperty("model").GetString().Should().Be("Flash-Next", "без Stats:Model берём Stats:Title");
    }

    // Условие ревью 1 (R-F1, «Хвосты»): известный, но не настроенный движок — запись с
    // configured:false, а не отсутствие в списке. Фронт трактует пустой список как «ещё не
    // загружен» и держит сохранённый выбор вечно. Мутация: не включать бездорожный движок
    // в список — list.Count 1, тест краснеет.
    [Fact]
    public async Task Engines_ИзвестныйБезДорожки_ConfiguredFalse()
    {
        var dir = new FakeDirectory();
        dir.Currents["main"] = new LocalModelStatsCurrent { Configured = true, Status = "working" };
        var factory = _hosts.EngineNoMetrics.UseEngine(dir, mainConfigured: true);
        using var admin = factory.CreateAuthenticatedClient();

        var body = await (await admin.GetAsync("/api/local-model/engines")).Content.ReadFromJsonAsync<JsonElement>();
        var list = body.EnumerateArray().ToList();
        list.Count.Should().Be(2);
        list[1].GetProperty("name").GetString().Should().Be("gemma");
        list[1].GetProperty("configured").GetBoolean().Should().BeFalse("нет дорожки статистики — не настроен");
    }

    // «Ничего не настроено» — НЕ пустой список: {main, configured:false} (R-F1: пустой список
    // фронт держит как «не загружен» навсегда). Мутация: отдавать [] при пустом словаре — краснеет.
    [Fact]
    public async Task Engines_НичегоНеНастроено_НеПустойСписок()
    {
        var factory = _hosts.Plain.UseEngine(new FakeDirectory());
        using var admin = factory.CreateAuthenticatedClient();

        var body = await (await admin.GetAsync("/api/local-model/engines")).Content.ReadFromJsonAsync<JsonElement>();
        var list = body.EnumerateArray().ToList();
        list.Count.Should().Be(1, "main присутствует всегда");
        list[0].GetProperty("name").GetString().Should().Be("main");
        list[0].GetProperty("configured").GetBoolean().Should().BeFalse();
    }

    // ─── Второй стенд (Б3c): GET /api/local-model/stats?engine= ──────────────────────────

    // Роль на действии, как у /stats без engine: не-админ → 403.
    [Fact]
    public async Task StatsEngine_НеАдмин_403()
    {
        var dir = new FakeDirectory();
        dir.Currents["gemma"] = new LocalModelStatsCurrent { Configured = true, Engine = "llama-server", Status = "working" };
        var factory = _hosts.Engine.UseEngine(dir);
        using var user = factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);
        (await user.GetAsync("/api/local-model/stats?engine=gemma")).StatusCode.Should().Be(HttpStatusCode.Forbidden);
    }

    // Неизвестный движок — 200 {configured:false, status:notConnected}, не 404/500; блока duty нет.
    [Fact]
    public async Task StatsEngine_НеизвестныйДвижок_ConfiguredFalse()
    {
        var factory = _hosts.Engine.UseEngine(new FakeDirectory());
        using var admin = factory.CreateAuthenticatedClient();

        var resp = await admin.GetAsync("/api/local-model/stats?engine=nope");
        resp.StatusCode.Should().Be(HttpStatusCode.OK, "неизвестный движок — configured:false, не 500");
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("configured").GetBoolean().Should().BeFalse();
        body.GetProperty("status").GetString().Should().Be("notConnected");
        body.TryGetProperty("duty", out _).Should().BeFalse("нет дорожки — нет блока «Дежурство»");
    }

    // Стенд именованного движка целиком: снимок дорожки (engine — тип движка, не имя стенда),
    // карта Video из узла ComfyUI, чатов и hardware нет, unsupported — единый словарь (имена
    // полей снимка) проходит как есть, блок «Дежурство» — цепочка с insurance (у движка есть
    // FallbackRoute), арбитр из клиента, причины разбиты на kind/raw, «comfy» — вид по шву
    // Images с known=true, ответы часа — из реального журнала вызовов мест.
    [Fact]
    public async Task StatsEngine_Engine_СтенСБлокомДежурство()
    {
        var t0 = new DateTimeOffset(2026, 10, 28, 11, 0, 0, TimeSpan.Zero);
        var dir = new FakeDirectory();
        dir.Currents["gemma"] = new LocalModelStatsCurrent
        {
            Configured = true, Engine = "llama-server", Model = "gemma-4-26b-a4b", Status = "busy",
            Running = 1, Waiting = 0,
            Kv = new LocalModelStatsKv { GenPerStream = 21.0, PrefillPerStream = 640.0 },
            Unsupported = ["KvUsagePerc", "Preemptions"],
        };
        dir.EnginePoints.Add(new LocalModelStatsPoint { Timestamp = t0, GenThroughput = 21.0, Running = 1, Waiting = 0 });

        var arbiter = new FakeArbiterReader();
        arbiter.Snapshots["gemma"] = new EngineArbiterSnapshot(
            Reachable: true, State: "yielded",
            Reasons: ["comfy:a1b2c3d4", "lease:съёмка хода", "gpu:4217:llama-server --metrics"],
            SinceAt: t0, Yields: 14, Returns: 13, LastYieldS: 0.2, LastReturnS: 6.1,
            Mode: "shared", QuietLeftS: null,
            Leases: [new EngineArbiterLease("съёмка хода", 37.5)],
            SeenAt: t0);

        var factory = _hosts.Engine.UseEngine(dir, arbiter, new KindComfyStats());
        var ledger = factory.Services.GetRequiredService<EngineCallLedger>();
        var done = ledger.Begin("gemma", "chat-retitle")!;
        done.Step(EngineCallLink.Insurance);
        done.End(EngineCallOutcome.Insurance); // закрыт: ушёл из «сейчас» в корзину часа

        using var admin = factory.CreateAuthenticatedClient();
        var resp = await admin.GetAsync($"/api/local-model/stats?engine=gemma&since={(long)t0.AddSeconds(-60).ToUnixTimeMilliseconds()}");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();

        body.GetProperty("configured").GetBoolean().Should().BeTrue();
        body.GetProperty("engine").GetString().Should().Be("llama-server", "engine — тип движка, не имя стенда");
        body.GetProperty("model").GetString().Should().Be("gemma-4-26b-a4b");
        body.GetProperty("status").GetString().Should().Be("busy");
        body.GetProperty("running").GetInt32().Should().Be(1);
        // Счётчик хода не видит вызовов мест (они мимо шлюза): «прочие» — всё, что сообщает движок.
        body.GetProperty("othersCount").GetInt32().Should().Be(1);
        body.GetProperty("chats").GetArrayLength().Should().Be(0, "у именованного движка нет чатов");
        body.TryGetProperty("hardware", out _).Should().BeFalse("сводка «Видеокарты» хоста не относится к стенду Video");
        body.GetProperty("unsupported").EnumerateArray().Select(s => s.GetString()!)
            .Should().Equal(new[] { "KvUsagePerc", "Preemptions" }, "единый словарь сокрытия — имена полей снимка");

        var gpu = body.GetProperty("gpus")[0];
        gpu.GetProperty("index").GetInt32().Should().Be(0);
        gpu.GetProperty("name").GetString().Should().Be("NVIDIA GeForce RTX 3090");
        gpu.GetProperty("utilPerc").GetInt32().Should().Be(34);
        gpu.GetProperty("memUsedMb").GetInt64().Should().Be(8192);

        var duty = body.GetProperty("duty");
        duty.GetProperty("chain").EnumerateArray().Select(s => s.GetString()!)
            .Should().Equal(new[] { "engine", "insurance", "claude" }, "цепочка типичная: own → страховка (есть FallbackRoute) → облако");

        var ar = duty.GetProperty("arbiter");
        ar.GetProperty("reachable").GetBoolean().Should().BeTrue();
        ar.GetProperty("state").GetString().Should().Be("yielded");
        ar.GetProperty("mode").GetString().Should().Be("shared");
        ar.GetProperty("yields").GetInt32().Should().Be(14);
        ar.GetProperty("returns").GetInt32().Should().Be(13);
        ar.GetProperty("lastYieldS").GetDouble().Should().Be(0.2);
        ar.GetProperty("lastReturnS").GetDouble().Should().Be(6.1);
        ar.GetProperty("sinceAt").GetInt64().Should().Be(t0.ToUnixTimeMilliseconds());
        ar.GetProperty("lastSeenAt").GetInt64().Should().Be(t0.ToUnixTimeMilliseconds());

        var reasons = ar.GetProperty("reasons").EnumerateArray().ToList();
        reasons.Count.Should().Be(3);
        reasons[0].GetProperty("kind").GetString().Should().Be("comfy");
        reasons[0].GetProperty("raw").GetString().Should().Be("a1b2c3d4");
        reasons[0].GetProperty("jobKind").GetString().Should().Be("video", "вид по шву IComfyStats, таблица на бэкенде");
        reasons[0].GetProperty("known").GetBoolean().Should().BeTrue("prompt_id в реестре этого инстанса");
        reasons[1].GetProperty("kind").GetString().Should().Be("lease");
        reasons[1].GetProperty("raw").GetString().Should().Be("съёмка хода");
        reasons[1].TryGetProperty("jobKind", out _).Should().BeFalse("вид — только у comfy");
        reasons[2].GetProperty("kind").GetString().Should().Be("gpu");
        reasons[2].GetProperty("raw").GetString().Should().Be("4217:llama-server --metrics", "raw — текст без префикса вида");

        var lease = ar.GetProperty("leases")[0];
        lease.GetProperty("reason").GetString().Should().Be("съёмка хода");
        lease.GetProperty("leftS").GetDouble().Should().Be(37.5);

        var answers = duty.GetProperty("answersLastHour");
        answers.GetProperty("insurance").GetInt32().Should().Be(1);
        answers.GetProperty("engine").GetInt32().Should().Be(0);
        answers.GetProperty("missed").GetInt32().Should().Be(0);
        answers.GetProperty("sinceAt").GetInt64().Should().BeGreaterThan(0, "знаменатель доли — max(now−1ч, старт процесса)");
    }

    // Условие ревью 2 (контракт зафиксирован фронтом в ревью Ф0): callsNow[].link — явно null
    // для вызова, не вошедшего в цепочку («ждёт в очереди»): поле present и равно null, не
    // отсутствие поля и не строка. Б5 заводит записи без звена до первого Step.
    // Мутация: отдать вместо null "queued" — второй assert краснеет.
    [Fact]
    public async Task StatsEngine_Engine_CallsNow_LinkNullЖдётВОчереди()
    {
        var dir = new FakeDirectory();
        dir.Currents["gemma"] = new LocalModelStatsCurrent { Configured = true, Engine = "llama-server", Status = "working" };
        var factory = _hosts.Engine.UseEngine(dir, new FakeArbiterReader());

        var ledger = factory.Services.GetRequiredService<EngineCallLedger>();
        ledger.Begin("gemma", "chat-retitle"); // без Step: ждёт пробы готовности/слота
        var onLink = ledger.Begin("gemma", "note-toc")!;
        onLink.Step(EngineCallLink.Engine);

        using var admin = factory.CreateAuthenticatedClient();
        var body = await (await admin.GetAsync("/api/local-model/stats?engine=gemma")).Content.ReadFromJsonAsync<JsonElement>();

        var calls = body.GetProperty("duty").GetProperty("callsNow").EnumerateArray().ToList();
        calls.Count.Should().Be(2, "открытые вызовы — оба");
        var waiting = calls.Single(c => c.GetProperty("link").ValueKind == JsonValueKind.Null);
        waiting.GetProperty("place").GetString().Should().Be("Обновление названия чата", "название места из каталога");
        waiting.TryGetProperty("link", out var link).Should().BeTrue("link обязан присутствовать — явно null");
        link.ValueKind.Should().Be(JsonValueKind.Null, "null = «ждёт в очереди» (контракт фронта)");
        waiting.GetProperty("durationS").GetDouble().Should().BeGreaterThanOrEqualTo(0);
        calls.Should().Contain(c => c.GetProperty("link").GetString() == "engine", "войдящий в цепочку — со звеном");
    }

    // c3: в сериализованном JSON нет ни id аренд (их создал аноним, их снимает клиент), ни
    // маркера вида "gpu:" (разбит на kind/raw). Аренда — ровно reason/leftS.
    // Мутация: отдать в LeaseDto id — EnumerateObject краснеет; не разбивать префикс — NotContain краснеет.
    [Fact]
    public async Task StatsEngine_Engine_НетIdАрендИПрефиксаGpu()
    {
        var t0 = new DateTimeOffset(2026, 10, 28, 11, 0, 0, TimeSpan.Zero);
        var dir = new FakeDirectory();
        dir.Currents["gemma"] = new LocalModelStatsCurrent { Configured = true, Engine = "llama-server", Status = "working" };
        var arbiter = new FakeArbiterReader();
        arbiter.Snapshots["gemma"] = new EngineArbiterSnapshot(
            Reachable: true, State: "ready",
            Reasons: ["gpu:4217:llama-server --metrics"],
            SinceAt: t0, Yields: 0, Returns: 0, LastYieldS: null, LastReturnS: null,
            Mode: null, QuietLeftS: null,
            Leases: [new EngineArbiterLease("съёмка хода", 37.5)],
            SeenAt: t0);
        var factory = _hosts.Engine.UseEngine(dir, arbiter);
        using var admin = factory.CreateAuthenticatedClient();

        var raw = await (await admin.GetAsync("/api/local-model/stats?engine=gemma")).Content.ReadAsStringAsync();
        raw.Should().NotContain("gpu:", "префикс вида наружу не отдаётся");
        raw.Should().NotContain("lease:", "префикс вида наружу не отдаётся");

        var body = JsonDocument.Parse(raw).RootElement;
        var lease = body.GetProperty("duty").GetProperty("arbiter").GetProperty("leases")[0];
        lease.EnumerateObject().Select(p => p.Name).Should().BeEquivalentTo(new[] { "reason", "leftS" }, "id аренды наружу не уходит");
    }

    // Контракт деградации по отключаемой images (ADR-014 §5): при отсутствии РЕГИСТРАЦИИ
    // IComfyStats именованный стенд отдаёт пустое по картинкам — gpus null, jobKind/known нет
    // (шва нет — вид не утверждаем). Comfy в этом тесте ГРОМКИЙ (KindComfyStats: карта Video и
    // вид задания) и всё равно ничего не даёт: в хосте снята сама регистрация.
    // Мутация бьёт в производителя, а не в тест: убрать services.RemoveAll(typeof(IComfyStats))
    // в StatsHost — громкая заглушка остаётся, gpus не null, тест краснеет.
    [Fact]
    public async Task StatsEngine_Engine_РегистрацииComfyStatsНет_GpusNull_JobKindNull()
    {
        var t0 = new DateTimeOffset(2026, 10, 28, 11, 0, 0, TimeSpan.Zero);
        var dir = new FakeDirectory();
        dir.Currents["gemma"] = new LocalModelStatsCurrent { Configured = true, Engine = "llama-server", Status = "working" };
        var arbiter = new FakeArbiterReader();
        arbiter.Snapshots["gemma"] = new EngineArbiterSnapshot(
            Reachable: true, State: "waiting-vram", Reasons: ["comfy:a1b2c3d4"],
            SinceAt: t0, Yields: 1, Returns: 0, LastYieldS: 0.2, LastReturnS: null,
            Mode: "shared", QuietLeftS: null, Leases: null, SeenAt: t0);
        var factory = _hosts.EngineNoComfy.UseEngine(dir, arbiter, new KindComfyStats());

        using var admin = factory.CreateAuthenticatedClient();
        var resp = await admin.GetAsync("/api/local-model/stats?engine=gemma");
        resp.StatusCode.Should().Be(HttpStatusCode.OK, "нет регистрации IComfyStats — 200, не 500");
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();

        body.GetProperty("gpus").ValueKind.Should().Be(JsonValueKind.Null, "нет регистрации IComfyStats — нет данных о карте");
        var reason = body.GetProperty("duty").GetProperty("arbiter").GetProperty("reasons")[0];
        reason.GetProperty("kind").GetString().Should().Be("comfy");
        reason.TryGetProperty("jobKind", out _).Should().BeFalse("шва Images нет — вид не утверждаем");
        reason.TryGetProperty("known", out _).Should().BeFalse("unknown остаётся unknown");
    }

    // B7: чаты именованной дорожки — только во вкладке своего движка, с той же анонимизацией,
    // что у main; main чужую дорожку не показывает; othersCount named вычитает свои чаты и callsNow.
    // Мутация: вернуть Chats = [] в NamedStatsAsync / звать ActiveChats("main") — тест краснеет.
    [Fact]
    public async Task StatsEngine_Engine_ЧатыДорожкиАнонимизированыИНеПопадаютВMain()
    {
        var dir = new FakeDirectory();
        dir.Currents["gemma"] = new LocalModelStatsCurrent { Configured = true, Engine = "llama-server", Status = "working", Running = 4, Waiting = 1 };
        var meter = new FakeMeter();
        var factory = _hosts.Engine.UseEngine(dir, new FakeArbiterReader(), meter: meter);
        var myId = SubOf(factory.GetToken(TestWebApplicationFactory.TestUsername, TestWebApplicationFactory.TestPassword));
        var otherId = SubOf(factory.GetToken(TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword));
        meter.ByTrack["gemma"] =
        [
            new TurnChatLive("sess-mine", myId, "proj-1", "Мой чат", 30.0, "generating"),
            new TurnChatLive("sess-other", otherId, "proj-2", "Чужой", 10.0, "queued"),
        ];
        factory.Services.GetRequiredService<EngineCallLedger>().Begin("gemma", "chat-retitle");

        using var admin = factory.CreateAuthenticatedClient();
        var body = await (await admin.GetAsync("/api/local-model/stats?engine=gemma")).Content.ReadFromJsonAsync<JsonElement>();

        var chats = body.GetProperty("chats");
        chats.GetArrayLength().Should().Be(2);
        chats[0].GetProperty("sessionId").GetString().Should().Be("sess-mine");
        chats[1].GetProperty("sessionId").ValueKind.Should().Be(JsonValueKind.Null, "чужой чат анонимен");
        chats[1].GetProperty("title").GetString().Should().Be("Чат другого пользователя");
        body.GetProperty("othersCount").GetInt32().Should().Be(2, "5 на движке − 2 чата − 1 вызов места");

        var main = await (await admin.GetAsync("/api/local-model/stats")).Content.ReadFromJsonAsync<JsonElement>();
        main.GetProperty("chats").GetArrayLength().Should().Be(0, "чаты чужой дорожки во вкладку main не попадают");
    }

    // B7 c2: running=3, 1 свой чат, 1 вызов места → othersCount == 1.
    [Fact]
    public async Task StatsEngine_Engine_OthersCount_ВычитаетЧатыИВызовыМест()
    {
        var dir = new FakeDirectory();
        dir.Currents["gemma"] = new LocalModelStatsCurrent { Configured = true, Engine = "llama-server", Status = "working", Running = 3, Waiting = 0 };
        var meter = new FakeMeter();
        var factory = _hosts.Engine.UseEngine(dir, new FakeArbiterReader(), meter: meter);
        var myId = SubOf(factory.GetToken(TestWebApplicationFactory.TestUsername, TestWebApplicationFactory.TestPassword));
        meter.ByTrack["gemma"] = [new TurnChatLive("sess-mine", myId, "proj-1", "Мой чат", 30.0, "generating")];
        factory.Services.GetRequiredService<EngineCallLedger>().Begin("gemma", "chat-retitle");

        using var admin = factory.CreateAuthenticatedClient();
        var body = await (await admin.GetAsync("/api/local-model/stats?engine=gemma")).Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("othersCount").GetInt32().Should().Be(1);
    }

    // B7: подписи именованного движка из LocalEngines (EngineLabel/ModelLabel); пустая — как не заданная.
    [Fact]
    public async Task StatsEngine_Engine_ПодписиИзСпецификации()
    {
        var dir = new FakeDirectory();
        dir.Currents["gemma"] = new LocalModelStatsCurrent { Configured = true, Engine = "vllm", Model = "из-снимка", Status = "working" };
        var factory = _hosts.EngineLabeled.UseEngine(dir);
        using var admin = factory.CreateAuthenticatedClient();
        var body = await (await admin.GetAsync("/api/local-model/stats?engine=gemma")).Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("engineLabel").GetString().Should().Be("Strata 1.0");
        body.GetProperty("model").GetString().Should().Be("Gemma 4 26B");

        var plain = _hosts.Engine.UseEngine(dir);
        using var admin2 = plain.CreateAuthenticatedClient();
        var body2 = await (await admin2.GetAsync("/api/local-model/stats?engine=gemma")).Content.ReadFromJsonAsync<JsonElement>();
        body2.TryGetProperty("engineLabel", out _).Should().BeFalse("подпись не задана — поля нет в ответе");
        body2.GetProperty("model").GetString().Should().Be("из-снимка", "без подписей — модель из снимка");

        using var titled = _hosts.TitlesSet.UseEngine(dir).CreateAuthenticatedClient();
        var body3 = await titled.GetFromJsonAsync<JsonElement>("/api/local-model/stats?engine=gemma");
        body3.GetProperty("model").GetString().Should().Be("Gemma 4", "Title важнее технического алиаса");
    }

    // Пустая строка подписи — null в DTO (общий Label()).
    [Fact]
    public async Task StatsEngine_Engine_ПустаяПодписьЭтоNull()
    {
        var dir = new FakeDirectory();
        dir.Currents["gemma"] = new LocalModelStatsCurrent { Configured = true, Engine = "vllm", Model = "из-снимка", Status = "working" };
        var factory = _hosts.EngineBlankLabel.UseEngine(dir);
        using var admin = factory.CreateAuthenticatedClient();
        var body = await (await admin.GetAsync("/api/local-model/stats?engine=gemma")).Content.ReadFromJsonAsync<JsonElement>();
        body.TryGetProperty("engineLabel", out _).Should().BeFalse("пустая подпись — поля нет в ответе");
        body.GetProperty("model").GetString().Should().Be("из-снимка");
    }

    // Статус "yielded" (Б3b) проходит как есть: выгруженная под арбитром модель — не авария,
    // downSince null. Мутация: подменить "yielded" на "down" в контроллере — тест краснеет.
    [Fact]
    public async Task StatsEngine_Engine_StatusYieldedБезDownSince()
    {
        var dir = new FakeDirectory();
        dir.Currents["gemma"] = new LocalModelStatsCurrent
        {
            Configured = true, Engine = "llama-server", Status = "yielded", DownSince = null,
            Running = 0, Waiting = 0,
        };
        var factory = _hosts.Engine.UseEngine(dir, new FakeArbiterReader());
        using var admin = factory.CreateAuthenticatedClient();

        var body = await (await admin.GetAsync("/api/local-model/stats?engine=gemma")).Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("status").GetString().Should().Be("yielded");
        body.GetProperty("downSince").ValueKind.Should().Be(JsonValueKind.Null, "уступка — не сбой");
    }

    // ─── «Скорость ответа» (фича «Скорость ответа»): блок answerSpeed ──────────────────────

    // Контракт спеки (docs/features/llm-answer-speed-spec.md): окна 5m и 1h в этом порядке,
    // числа снимка как есть, minTokensForMedian рядом. Мутация: не позвать MapAnswerSpeed в
    // Stats() — поля нет в ответе, тест краснеет.
    [Fact]
    public async Task AnswerSpeed_ОсновнойСтенд_БлокПоКонтракту()
    {
        var speed = new FakeAnswerSpeed();
        speed.Snapshots["main"] = FakeAnswerSpeed.Snap(
            FakeAnswerSpeed.Win("5m", 42.1, 46.0, 6.4, 14.2, 402),
            FakeAnswerSpeed.Win("1h", 41.3, 45.1, 6.2, 13.8, 4804));
        var factory = _hosts.Plain.UseSpeed(speed);
        using var admin = factory.CreateAuthenticatedClient();

        var body = await (await admin.GetAsync("/api/local-model/stats")).Content.ReadFromJsonAsync<JsonElement>();
        var block = body.GetProperty("answerSpeed");
        block.GetProperty("minTokensForMedian").GetInt32().Should().Be(32);
        var windows = block.GetProperty("windows");
        windows.GetArrayLength().Should().Be(2);
        windows[0].GetProperty("window").GetString().Should().Be("5m");
        windows[0].GetProperty("endToEndTps").GetDouble().Should().Be(42.1);
        windows[0].GetProperty("medianTps").GetDouble().Should().Be(46.0);
        windows[0].GetProperty("medianTtftSec").GetDouble().Should().Be(6.4);
        windows[0].GetProperty("p90TtftSec").GetDouble().Should().Be(14.2);
        windows[0].GetProperty("requests").GetInt32().Should().Be(402);
        windows[1].GetProperty("window").GetString().Should().Be("1h");
        windows[1].GetProperty("requests").GetInt32().Should().Be(4804);
        speed.AskedTracks.Should().BeEquivalentTo(new[] { "main" }, "основной стенд спрашивает свою дорожку");
    }

    // Стенд именованного движка: блок по ЕГО дорожке (имя движка), а не по main.
    // Мутация: MapAnswerSpeed(LocalModelStatsPoller.MainTrackName) в NamedStatsAsync —
    // снимок "gemma" не запрошен, в ответе пустые окна, тест краснеет.
    [Fact]
    public async Task AnswerSpeed_ИменованныйСтенд_ПоСвоейДорожке()
    {
        var dir = new FakeDirectory();
        dir.Currents["gemma"] = new LocalModelStatsCurrent { Configured = true, Engine = "llama-server", Status = "working" };
        var speed = new FakeAnswerSpeed();
        speed.Snapshots["gemma"] = FakeAnswerSpeed.Snap(
            FakeAnswerSpeed.Win("5m", 12.5, 12.5, 1.5, 2.0, 7),
            FakeAnswerSpeed.Win("1h", 12.5, 12.5, 1.5, 2.0, 40));
        var factory = _hosts.Engine.UseEngine(dir, new FakeArbiterReader(), answerSpeed: speed);
        using var admin = factory.CreateAuthenticatedClient();

        var body = await (await admin.GetAsync("/api/local-model/stats?engine=gemma")).Content.ReadFromJsonAsync<JsonElement>();
        var w = body.GetProperty("answerSpeed").GetProperty("windows")[0];
        w.GetProperty("window").GetString().Should().Be("5m");
        w.GetProperty("endToEndTps").GetDouble().Should().Be(12.5);
        w.GetProperty("requests").GetInt32().Should().Be(7);
        speed.AskedTracks.Should().BeEquivalentTo(new[] { "gemma" }, "стенд именованного движка спрашивает свою дорожку");
    }

    // Нет данных: блок есть, метрики null, requests 0 — «нет данных» не читается как «ноль».
    [Fact]
    public async Task AnswerSpeed_НетДанных_NullМетрикиАНеНоль()
    {
        var factory = _hosts.Plain.Use();
        using var admin = factory.CreateAuthenticatedClient();

        var body = await (await admin.GetAsync("/api/local-model/stats")).Content.ReadFromJsonAsync<JsonElement>();
        var windows = body.GetProperty("answerSpeed").GetProperty("windows");
        windows.GetArrayLength().Should().Be(2);
        foreach (var w in windows.EnumerateArray())
        {
            w.GetProperty("requests").GetInt32().Should().Be(0);
            w.GetProperty("endToEndTps").ValueKind.Should().Be(JsonValueKind.Null);
            w.GetProperty("medianTps").ValueKind.Should().Be(JsonValueKind.Null);
            w.GetProperty("medianTtftSec").ValueKind.Should().Be(JsonValueKind.Null);
            w.GetProperty("p90TtftSec").ValueKind.Should().Be(JsonValueKind.Null);
        }
    }

    // ─── Внешний доступ (фича «Ферма → LLM», разрез 29752e2a §2–4) ─────────────────────

    // Привязанная дорожка: живые строки площадок (только имя и число запросов) и вычитание
    // внешних из «Прочих»: running+waiting=3, чатов 1, внешних 1 → othersCount=1;
    // внешних больше снимка (2) → 0. Сериализованный ответ не содержит id ключа (ccsk_).
    // Мутация: убрать вычитание внешних из othersCount — станет 2, тест краснеет.
    [Fact]
    public async Task External_ПривязаннаяДорожка_СтрокиИВычитаниеПрочих()
    {
        var dir = new FakeDirectory();
        dir.Currents["main"] = new LocalModelStatsCurrent { Configured = true, Status = "working" };
        var reader = new FakeReader
        {
            Current = new LocalModelStatsCurrent { Configured = true, Status = "working", Running = 3, Waiting = 0 },
        };
        var meter = new FakeMeter
        {
            Chats = [new TurnChatLive("sess-1", "testuser", null, "Чат", null, "generating")],
        };
        var factory = _hosts.ExternalMain.UseEngine(dir, mainConfigured: true, meter: meter, reader: reader);
        using var admin = factory.CreateAuthenticatedClient();

        // Живой внешний запрос на дорожке main: счётчик — настоящий синглтон DI,
        // токен держим открытым до конца теста (using).
        var ext = factory.Services.GetRequiredService<ExternalLoadMeter>();
        using var token1 = ext.Begin("main", "ccsk_id1_secret1", "площадка-один");

        var resp = await admin.GetAsync("/api/local-model/stats");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var raw = await resp.Content.ReadAsStringAsync();
        var body = JsonDocument.Parse(raw).RootElement;

        // 3 + 0 − 1 живой чат − 1 внешний = 1 «прочий» прогон.
        body.GetProperty("othersCount").GetInt32().Should().Be(1);

        var keys = body.GetProperty("external").GetProperty("keys");
        keys.GetArrayLength().Should().Be(1);
        keys[0].GetProperty("name").GetString().Should().Be("площадка-один");
        keys[0].GetProperty("requests").GetInt32().Should().Be(1);
        // Только имя и число запросов: ни id, ни префикса, ни хеша (разрез §5).
        keys[0].EnumerateObject().Select(p => p.Name).Should().BeEquivalentTo(new[] { "name", "requests" });
        // Метка ключа (ccsk_<id>) наружу не уходит — в ответе нет ни префикса, ни id.
        raw.Should().NotContain("ccsk_");

        // Внешних больше снимка: 3 − 1 чат − 2 внешних → зажим до 0, строки — обе.
        using var token2 = ext.Begin("main", "ccsk_id2_secret2", "площадка-два");
        var body2 = JsonDocument.Parse(
            await (await admin.GetAsync("/api/local-model/stats")).Content.ReadAsStringAsync()).RootElement;
        body2.GetProperty("othersCount").GetInt32().Should().Be(0, "внешних больше снимка — «Прочие» не уходят в минус");
        body2.GetProperty("external").GetProperty("keys").GetArrayLength().Should().Be(2);
    }

    // Не привязано (в хосте нет секции ExternalLlm — фасад выключен): поля external в ответе
    // нет вовсе (WhenWritingNull — ответ побайтно прежний), «Прочие» — как раньше.
    // Мутация: отдавать External при любой привязке-непривязке — TryGetProperty краснеет.
    [Fact]
    public async Task External_НеПривязан_ПоляНет()
    {
        var reader = new FakeReader
        {
            Current = new LocalModelStatsCurrent { Configured = true, Status = "working", Running = 3, Waiting = 0 },
        };
        var meter = new FakeMeter
        {
            Chats = [new TurnChatLive("sess-1", "testuser", null, "Чат", null, "generating")],
        };
        var factory = _hosts.Plain.Use(reader, meter);
        using var admin = factory.CreateAuthenticatedClient();

        var body = JsonDocument.Parse(
            await (await admin.GetAsync("/api/local-model/stats")).Content.ReadAsStringAsync()).RootElement;
        body.TryGetProperty("external", out _).Should().BeFalse("нет привязки — поля в ответе нет");
        body.GetProperty("othersCount").GetInt32().Should().Be(2, "3 − 1 чат, внешних нет");
    }

    // history[].externalActive: 0 сериализуется (наблюдали, запросов не было — это измерение),
    // null — поля нет (нет данных; старый бэкенд и «нет данных» неразличимы — осознанно).
    // Мутация: не маппить поле из LocalModelStatsPoint в HistoryPointDto — externalActive
    // не появится, тест краснеет.
    [Fact]
    public async Task History_ExternalActive_СериализуетсяИлиСкрыт()
    {
        var t0 = DateTimeOffset.UtcNow;
        var reader = new FakeReader
        {
            Current = new LocalModelStatsCurrent { Configured = true, Status = "working" },
            Points =
            [
                new LocalModelStatsPoint { Timestamp = t0, Running = 0, Waiting = 0, ExternalActive = 0 },
                new LocalModelStatsPoint { Timestamp = t0.AddSeconds(5), Running = 0, Waiting = 0, ExternalActive = null },
            ],
        };
        var factory = _hosts.Plain.Use(reader);
        using var admin = factory.CreateAuthenticatedClient();

        var body = JsonDocument.Parse(
            await (await admin.GetAsync("/api/local-model/stats")).Content.ReadAsStringAsync()).RootElement;
        var history = body.GetProperty("history");
        history[0].GetProperty("externalActive").GetInt32().Should().Be(0, "ноль — измерение, а не пропуск");
        history[1].TryGetProperty("externalActive", out _).Should().BeFalse("null — поля нет (WhenWritingNull)");
    }

    // Не-админ не видит внешние строки даже при живой внешней нагрузке: ручка admin-only → 403.
    // Мутация: снять [Authorize(Roles="admin")] со Stats — 200, тест краснеет.
    [Fact]
    public async Task External_НеАдмин_403()
    {
        var dir = new FakeDirectory();
        dir.Currents["main"] = new LocalModelStatsCurrent { Configured = true, Status = "working" };
        var factory = _hosts.ExternalMain.UseEngine(dir, mainConfigured: true);
        var ext = factory.Services.GetRequiredService<ExternalLoadMeter>();
        using var token = ext.Begin("main", "ccsk_id1_secret1", "площадка");

        using var user = factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);
        (await user.GetAsync("/api/local-model/stats")).StatusCode.Should().Be(HttpStatusCode.Forbidden);
    }

    // Именованная дорожка: внешние вычитаются из «Прочих» наравне с чатами и вызовами мест:
    // running=3, чатов 1, вызов места 1, внешних 1 → othersCount=0.
    // Мутация: убрать вычитание внешних из NamedStatsAsync — станет 1, тест краснеет.
    [Fact]
    public async Task External_ИменованнаяДорожка_ВычитаниеПрочих()
    {
        var dir = new FakeDirectory();
        dir.Currents["gemma"] = new LocalModelStatsCurrent
        {
            Configured = true, Engine = "llama-server", Status = "working", Running = 3, Waiting = 0,
        };
        var meter = new FakeMeter();
        var factory = _hosts.ExternalGemma.UseEngine(dir, new FakeArbiterReader(), meter: meter);
        meter.ByTrack["gemma"] = [new TurnChatLive("sess-1", "testuser", null, "Чат", null, "generating")];
        factory.Services.GetRequiredService<EngineCallLedger>().Begin("gemma", "chat-retitle"); // вызов места

        var ext = factory.Services.GetRequiredService<ExternalLoadMeter>();
        using var token = ext.Begin("gemma", "ccsk_id1_secret1", "площадка");

        using var admin = factory.CreateAuthenticatedClient();
        var body = JsonDocument.Parse(
            await (await admin.GetAsync("/api/local-model/stats?engine=gemma")).Content.ReadAsStringAsync()).RootElement;

        // 3 − 1 чат − 1 вызов места − 1 внешний = 0.
        body.GetProperty("othersCount").GetInt32().Should().Be(0);
        body.GetProperty("external").GetProperty("keys").GetArrayLength().Should().Be(1);
        body.GetProperty("external").GetProperty("keys")[0].GetProperty("name").GetString().Should().Be("площадка");
    }

    // ─── Хелперы ─────────────────────────────────────────────────────────────────

    // Фейковый ILocalModelStatsReader: тест задаёт Current и Points;
    // GetHistory фильтрует по since.
    // Фейковый ILocalEngineIdentityProbe: заданный снимок живой идентичности (S2); Empty —
    // «стенд не опрошен/неизвестно». Сервис ставится боковой регистрацией через UseIdentity.
    public sealed class FakeIdentityProbe : ILocalEngineIdentityProbe
    {
        private readonly EngineIdentity _identity;
        public FakeIdentityProbe(EngineIdentity identity) => _identity = identity;
        public Task<EngineIdentity> ProbeAsync(string? baseUrl, CancellationToken ct = default) =>
            Task.FromResult(_identity);
    }

    public sealed class FakeReader : ILocalModelStatsReader
    {
        public LocalModelStatsCurrent Current { get; init; } = new() { Status = "notConnected", Configured = false };
        public List<LocalModelStatsPoint> Points { get; init; } = [];
        public double? TokensPerStep { get; set; }

        public IReadOnlyList<LocalModelStatsPoint> GetHistory(TimeSpan window, long? sinceUnixMs = null)
        {
            var now = DateTimeOffset.UtcNow;
            var since = sinceUnixMs is long ms
                ? DateTimeOffset.FromUnixTimeMilliseconds(ms).UtcDateTime
                : (now - window).UtcDateTime;
            return Points.Where(p => p.Timestamp >= since).ToList();
        }
    }

    // Фейковый IGpuSampler: пустой список — нет nvidia-smi (блок не показывать).
    public sealed class NoGpuSampler : IGpuSampler
    {
        public Task<IReadOnlyList<GpuSample>> ReadAsync(CancellationToken ct = default) => Task.FromResult<IReadOnlyList<GpuSample>>([]);
    }

    // Фейковый IGpuSampler с управляемым списком карт: тест задаёт, сколько карт «видит» nvidia-smi.
    public sealed class FakeGpuSampler : IGpuSampler
    {
        public IReadOnlyList<GpuSample> Samples { get; set; } = [];
        public Task<IReadOnlyList<GpuSample>> ReadAsync(CancellationToken ct = default) => Task.FromResult(Samples);
    }

    // sub в JWT = user.Id (не username): декодируем payload токена.
    private static string SubOf(string token)
    {
        var payload = token.Split('.')[1].Replace('-', '+').Replace('_', '/');
        payload += new string('=', (4 - payload.Length % 4) % 4);
        var json = System.Text.Encoding.UTF8.GetString(Convert.FromBase64String(payload));
        return JsonSerializer.Deserialize<JsonElement>(json).GetProperty("sub").GetString()!;
    }

    // Фейковый ILocalModelTurnMeter: управляемый список живых чатов (settable — тест
    // заполняет его после старта фабрики, когда известен user.Id).
    public sealed class FakeMeter : ILocalModelTurnMeter
    {
        public List<TurnChatLive> Chats { get; set; } = [];
        // Чаты именованных дорожек: ключ — имя дорожки; main — Chats
        public Dictionary<string, List<TurnChatLive>> ByTrack { get; } = [];
        public IReadOnlyList<TurnChatLive> ActiveChats(string track = "main") =>
            track == "main" ? Chats : ByTrack.GetValueOrDefault(track) ?? [];
        public LocalModelTurnSummary? GetLastTurn(string sessionId) => null;
    }

    // Фейковый IComfyStats: управляемый снимок (тест задаёт ComfyMediaStatsSnapshot).
    public sealed class FakeComfyStats : IComfyStats
    {
        public ComfyMediaStatsSnapshot? Snapshot { get; set; }
        public Task<ComfyMediaStatsSnapshot?> GetMediaAsync(CancellationToken ct) => Task.FromResult(Snapshot);
    }

    // Фейковый справочник дорожек (Б3c): тест задаёт снимки дорожек по именам; HistoryOf —
    // фиксированные точки для "gemma", пусто для остальных.
    public sealed class FakeDirectory : ILocalEngineStatsDirectory
    {
        public Dictionary<string, LocalModelStatsCurrent> Currents { get; } = new(StringComparer.Ordinal);
        public List<LocalModelStatsPoint> EnginePoints { get; } = [];

        public IReadOnlyList<string> Names => [.. Currents.Keys];

        public LocalModelStatsCurrent? CurrentOf(string name) =>
            Currents.TryGetValue(name, out var c) ? c : null;

        public IReadOnlyList<LocalModelStatsPoint> HistoryOf(string name, TimeSpan window, long? sinceUnixMs = null) =>
            name == "gemma" ? EnginePoints : [];
    }

    // Фейковый читатель состояния арбитра: подготовленный снимок по имени движка;
    // null — у движка нет StateUrl (или движок неизвестен) — как настоящий клиент.
    // Фейковый сборщик скорости ответа (фича «Скорость ответа»): снимок по дорожке из таблицы
    // теста; дорожки, которых спрашивали, записываются (тест проверяет, ЧЬЮ дорожку спросил
    // стенд). Без снимка — пустые окна: то же, что отдаёт настоящий сборщик без запросов.
    public sealed class FakeAnswerSpeed : ILocalModelAnswerSpeed
    {
        public Dictionary<string, AnswerSpeedSnapshot> Snapshots { get; } = new(StringComparer.Ordinal);
        public List<string> AskedTracks { get; } = [];

        public void OnRequestStarted(string requestId, string track, DateTimeOffset startedAt) { }
        public void OnFirstToken(string requestId, DateTimeOffset at) { }
        public void OnRequestCompleted(string requestId, long? outputTokens, DateTimeOffset completedAt) { }

        public AnswerSpeedSnapshot SnapshotOf(string track)
        {
            AskedTracks.Add(track);
            return Snapshots.TryGetValue(track, out var s)
                ? s
                : new AnswerSpeedSnapshot
                {
                    MinTokensForMedian = 32,
                    Windows = [new AnswerSpeedWindow { Window = "5m" }, new AnswerSpeedWindow { Window = "1h" }],
                };
        }

        public static AnswerSpeedSnapshot Snap(params AnswerSpeedWindow[] windows) =>
            new() { MinTokensForMedian = 32, Windows = [.. windows] };

        public static AnswerSpeedWindow Win(string name, double? endToEnd, double? medianTps,
            double? medianTtft, double? p90Ttft, int requests) =>
            new()
            {
                Window = name,
                EndToEndTps = endToEnd,
                MedianTps = medianTps,
                MedianTtftSec = medianTtft,
                P90TtftSec = p90Ttft,
                Requests = requests,
            };
    }

    public sealed class FakeArbiterReader : IEngineArbiterStateReader
    {
        public Dictionary<string, EngineArbiterSnapshot?> Snapshots { get; } = new(StringComparer.Ordinal);

        public Task<EngineArbiterSnapshot?> GetAsync(string engineName, CancellationToken ct = default) =>
            Task.FromResult(Snapshots.TryGetValue(engineName, out var s) ? s : null);
    }

    // IComfyStats с реализованным швом вида задания (B4): "a1b2c3d4" → video; снимок — одна
    // карта Video (общая с ComfyUI). Остальные методы — как FakeComfyStats.
    public sealed class KindComfyStats : IComfyStats
    {
        public Task<ComfyMediaStatsSnapshot?> GetMediaAsync(CancellationToken ct) =>
            Task.FromResult<ComfyMediaStatsSnapshot?>(new ComfyMediaStatsSnapshot(
                Configured: true, Status: "working", DownSince: null, Version: "1.0",
                Gpus: [new ComfyGpuInfo(0, "", "NVIDIA GeForce RTX 3090", 34, 8192, 24576, 52, 88, 350)],
                LoadedModels: [], SlotsUsed: 0, SlotsLimit: 4, Running: [], Queue: [], LastHour: [], Unsupported: []));

        public string? DescribePromptKind(string idPrefix) => idPrefix == "a1b2c3d4" ? "video" : null;
    }
}
