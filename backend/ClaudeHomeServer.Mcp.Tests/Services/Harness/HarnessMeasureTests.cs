using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Gateway;
using ClaudeHomeServer.Services.Turn;
using FluentAssertions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Xunit;

namespace ClaudeHomeServer.Tests.Services.Harness;

// H6M (эпик «Сменные харнессы», карточка e607f022): синтетические контракты парных замеров.
//
// Что здесь фиксируется ДО реальных прогонов (сами прогоны — не в CI, H6M их ведёт вручную):
//  • RouteProof — строка замера действительна, только если заявленный маршрут (провайдер/модель)
//    сверен с журналом шлюза того же прогона. Подставная смена маршрута (например, сжатие ушло
//    в облако под локальным id) делает строку «недействительной», а не «пропуском»/π «успехом»;
//    строка без доказательства тоже недействительна.
//  • MeasureRace — учёт по ключу (версия прогона × пара × сценарий × режим кэша × попытка):
//    поздний итог старой попытки результат не заменяет, повторная запись той же попытки
//    отклоняется (нулевая терпимость к action-duplication), сбой не порождает авто-повтор.
//  • Знаменатель — сценарий засчитан, только если пройдены ОБА режима кэша (холодный и прогретый);
//    недействительная строка в знаменатель не входит.
//  • Файл docs/research/harness-runs.jsonl (выход H6M) обязан быть обезличенным, с версией/маршрутом/
//    окном/лимитами в каждой строке и правилом «недоступное — не ноль»: null-метрика обязана стоять
//    в списке unknown, а список unknown не может ссылаться на измеренное число.
//
// Мутации (только в копии scripts/mutation-copy.sh, не на модели):
//  1. снять сверку RouteProof (stored := row всегда) → красный ПодставнаяСменаМаршрута;
//  2. снять проверку версии в Record → красный ВерсияОбязательна.
public sealed class HarnessMeasureTests
{
    private static MeasureRow Row(
        string caseId = "definition",
        string cacheMode = "cold",
        int attempt = 1,
        MeasureState state = MeasureState.Measured,
        bool passed = true,
        string? routeModel = HarnessMeasureContract.LocalModel,
        string? proofModel = HarnessMeasureContract.LocalModel,
        string engine = "qwen-code",
        string pair = "qwen-code|claude-code",
        string version = "h6m-2026-12-14")
        => new(
            version,
            engine,
            pair,
            caseId,
            cacheMode,
            attempt,
            new MeasureRoute("local-anthropic", routeModel ?? ""),
            proofModel is null ? null : new MeasureProof("local-anthropic", proofModel),
            state,
            passed);

    // --- RouteProof ---

    [Fact]
    public void RouteProof_СовпалСЖурналом_СтрокаЗамерена()
    {
        var ledger = new HarnessMeasureLedger();

        ledger.Record(Row()).Should().BeTrue();

        var stored = ledger.Get("h6m-2026-12-14", "qwen-code|claude-code", "definition", "cold");
        stored.Should().NotBeNull();
        stored!.State.Should().Be(MeasureState.Measured);
    }

    [Fact]
    public void RouteProof_ПодставнаяСменаМаршрута_СтрокаНедействительна()
    {
        var ledger = new HarnessMeasureLedger();

        // Заявлен локальный маршрут, журнал шлюза показывает другой (подмена/сжатие в облако).
        ledger.Record(Row(proofModel: "claude-opus-5-5", passed: true)).Should().BeTrue();

        var stored = ledger.Get("h6m-2026-12-14", "qwen-code|claude-code", "definition", "cold");
        stored!.State.Should().Be(MeasureState.Invalid,
            "маршрут не сверен с журналом — прогон недействителен, а не успешен");
        ledger.PassedCases("qwen-code").Should().Be(0);
    }

    [Fact]
    public void RouteProof_БезДоказательства_СтрокаНедействительна()
    {
        var ledger = new HarnessMeasureLedger();

        ledger.Record(Row(proofModel: null)).Should().BeTrue();

        ledger.Get("h6m-2026-12-14", "qwen-code|claude-code", "definition", "cold")!
            .State.Should().Be(MeasureState.Invalid);
    }

    // --- MeasureRace: атомарная фиксация по версии/паре/режиму/попытке ---

    [Fact]
    public void MeasureRace_ПозднийИтогСтаройПопытки_НеЗаменяетРезультат()
    {
        var ledger = new HarnessMeasureLedger();
        ledger.Record(Row(attempt: 2, passed: true)).Should().BeTrue();

        ledger.Record(Row(attempt: 1, passed: false)).Should().BeFalse();

        ledger.Get("h6m-2026-12-14", "qwen-code|claude-code", "definition", "cold")!
            .Passed.Should().BeTrue("поздний ответ старой попытки результат не перезаписывает");
        ledger.Refusals.Should().Contain(r => r.Contains("старой попытки", StringComparison.Ordinal));
    }

    [Fact]
    public void MeasureRace_ПовторнаяЗаписьТойЖеПопытки_Отклоняется()
    {
        var ledger = new HarnessMeasureLedger();
        ledger.Record(Row()).Should().BeTrue();

        ledger.Record(Row(passed: false)).Should().BeFalse();

        ledger.Get("h6m-2026-12-14", "qwen-code|claude-code", "definition", "cold")!
            .Passed.Should().BeTrue();
        ledger.Refusals.Should().Contain(r => r.Contains("повтор", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public void MeasureRace_СбойНеПорождаетАвтоПовтор()
    {
        var ledger = new HarnessMeasureLedger();
        ledger.Record(Row(state: MeasureState.Failed, passed: false)).Should().BeTrue();

        ledger.Rows.Should().ContainSingle("сбой фиксируется исходом Failed и не запускает второй попытки сам");
        ledger.Rows.Single().State.Should().Be(MeasureState.Failed);
        ledger.PassedCases("qwen-code").Should().Be(0);
    }

    [Fact]
    public void ВерсияОбязательна_СтрокаБезВерсииОтклоняется()
    {
        var ledger = new HarnessMeasureLedger();

        ledger.Record(Row(version: "")).Should().BeFalse("версия прогона — часть ключа зачёта");

        ledger.Rows.Should().BeEmpty();
        ledger.Refusals.Should().Contain(r => r.Contains("версия", StringComparison.OrdinalIgnoreCase));
    }

    // --- Знаменатель ---

    [Fact]
    public void Знаменатель_СценарийЗачтенТолькоЕслиОбаРежимаПрошли()
    {
        var ledger = new HarnessMeasureLedger();
        ledger.Record(Row(cacheMode: "cold", passed: true)).Should().BeTrue();
        ledger.Record(Row(cacheMode: "warm", passed: false)).Should().BeTrue();

        ledger.PassedCases("qwen-code").Should().Be(0,
            "прогретый режим не пройден — сценарий не засчитывается, хотя холодный прошёл");

        var full = new HarnessMeasureLedger();
        full.Record(Row(cacheMode: "cold", passed: true)).Should().BeTrue();
        full.Record(Row(cacheMode: "warm", passed: true)).Should().BeTrue();
        full.PassedCases("qwen-code").Should().Be(1);
    }

    // --- Файл замеров (выход H6M) ---

    [Fact]
    public void ФайлЗамеров_СтрокиВалидны_НеизвестноеНеНоль()
    {
        var path = HarnessCaseSet.RepoFile("docs/research/harness-runs.jsonl");
        var rows = File.ReadAllLines(path)
            .Select((line, i) => (line, i))
            .Where(x => !string.IsNullOrWhiteSpace(x.line))
            .Select(x => (Json: JsonNode.Parse(x.line)!.AsObject(), Line: x.i + 1))
            .ToArray();

        rows.Should().NotBeEmpty("H6M обязан оставить хотя бы короткую пробу и строки аудита");

        foreach (var (row, line) in rows)
        {
            var errors = HarnessMeasureContract.ValidateRow(row);
            errors.Should().BeEmpty($"строка {line} файла замеров: {{0}}", string.Join("; ", errors));
        }

        rows.Select(r => r.Json["runId"]!.GetValue<string>()).Should().OnlyHaveUniqueItems();
        rows.Select(r => r.Json["engine"]!.GetValue<string>())
            .Should().BeSubsetOf(new[] { "claude-code", "qwen-code", "opencode-v2" });
    }
}

// --- Контракт строки замера и учёт попыток ---

public static class HarnessMeasureContract
{
    // Одна локальная модель H6M для всех движков (ревизия — в строке route.revision).
    public const string LocalModel = "qwen3.8-27b-video";

    public static readonly string[] MetricNames =
    [
        "firstEntryMs", "ttftMs", "finalMs", "cacheReadShare", "requests", "retries",
        "toolCalls", "toolSuccessRate", "inputTokens", "outputTokens", "costUsd", "kvPeak",
    ];

    public static readonly string[] RequiredTop =
    [
        "runId", "engine", "engineVersion", "phase", "window", "route", "limits",
        "contention", "metrics", "network", "verdict",
    ];

    /// <summary>Ошибки строки замера; пустой список — строка годна.</summary>
    public static IReadOnlyList<string> ValidateRow(JsonObject row)
    {
        var errors = new List<string>();
        foreach (var key in RequiredTop)
            if (row[key] is null) errors.Add($"нет поля {key}");

        if (row["runId"] is { } runId && string.IsNullOrWhiteSpace(runId.GetValue<string>()))
            errors.Add("runId пуст");

        var route = row["route"] as JsonObject;
        if (route is null) errors.Add("нет route");
        else
        {
            foreach (var key in new[] { "provider", "model", "endpoint", "revision" })
                if (route[key] is null) errors.Add($"route.{key} отсутствует");
            if (route["model"] is { } m && m.GetValue<string>() != LocalModel)
                errors.Add("маршрут не совпадает с зафиксированной локальной моделью H6M");
        }

        var window = row["window"] as JsonObject;
        if (window is null || window["from"] is null || window["to"] is null)
            errors.Add("окно прогона (window.from/to) не задано");

        var limits = row["limits"] as JsonObject;
        if (limits is null) errors.Add("лимиты прогона не заданы");
        else
            foreach (var key in new[] { "turns", "inputTokens", "outputTokens", "seconds" })
                if (limits[key] is null) errors.Add($"limits.{key} отсутствует");

        var metrics = row["metrics"] as JsonObject;
        if (metrics is null) errors.Add("метрики не заданы");
        else
        {
            var unknown = (row["unknown"] as JsonArray)?.Select(x => x!.GetValue<string>()).ToHashSet()
                ?? [];
            foreach (var name in MetricNames)
            {
                if (!metrics.ContainsKey(name))
                {
                    errors.Add($"метрика {name} отсутствует (недоступное — null, а не пропуск)");
                    continue;
                }
                // JSON null и отсутствие ключа — разные вещи: null обязан быть объявлен недоступным.
                var isNull = metrics[name] is null;
                if (isNull && !unknown.Contains(name))
                    errors.Add($"метрика {name} = null, но не объявлена недоступной");
                if (!isNull && unknown.Contains(name))
                    errors.Add($"метрика {name} объявлена недоступной, но содержит число");
            }
            foreach (var name in unknown)
                if (!MetricNames.Contains(name)) errors.Add($"unknown ссылается на неизвестную метрику {name}");
        }

        var network = row["network"] as JsonObject;
        if (network is null) errors.Add("network не задан");
        else
        {
            if (network["externalConnections"] is null) errors.Add("network.externalConnections отсутствует");
            if (network["destinations"] is not JsonArray) errors.Add("network.destinations не список");
        }

        // Обезличивание: ни токенов, ни домашних путей, ни адресов почты в строках.
        var text = row.ToJsonString();
        if (text.Contains("/home/", StringComparison.Ordinal)) errors.Add("абсолютный домашний путь");
        if (text.Contains("sk-", StringComparison.Ordinal)) errors.Add("похоже на секрет (sk-)");
        if (System.Text.RegularExpressions.Regex.IsMatch(text, @"[\w.+-]+@[\w-]+\.[\w.-]+"))
            errors.Add("похоже на адрес почты");

        return errors;
    }
}

public enum MeasureState
{
    Measured,
    Failed,
    Invalid,
}

public sealed record MeasureRoute(string Provider, string Model);

public sealed record MeasureProof(string Provider, string Model);

/// <summary>Одна попытка замера: версия прогона × пара × сценарий × режим кэша × попытка.</summary>
public sealed record MeasureRow(
    string RunVersion,
    string Engine,
    string Pair,
    string CaseId,
    string CacheMode,
    int Attempt,
    MeasureRoute Route,
    MeasureProof? Proof,
    MeasureState State,
    bool Passed);

/// <summary>
/// Учёт замеров: атомарная фиксация по ключу (версия × пара × сценарий × режим) с номером попытки.
/// Поздний итог старой попытки и повторная запись той же попытки отклоняются; сбой не повторяется сам.
/// </summary>
public sealed class HarnessMeasureLedger
{
    private readonly Dictionary<string, MeasureRow> _rows = new(StringComparer.Ordinal);
    private readonly List<string> _refusals = [];

    public IReadOnlyCollection<MeasureRow> Rows => _rows.Values;

    public IReadOnlyList<string> Refusals => _refusals;

    public bool Record(MeasureRow row)
    {
        if (string.IsNullOrWhiteSpace(row.RunVersion))
            return Refuse("версия прогона не указана — ключ зачёта не определён");

        // RouteProof: заявленный маршрут обязан совпасть с журналом шлюза того же прогона.
        var proven = row.Proof is not null
            && string.Equals(row.Proof.Provider, row.Route.Provider, StringComparison.Ordinal)
            && string.Equals(row.Proof.Model, row.Route.Model, StringComparison.Ordinal);
        var stored = proven ? row : row with { State = MeasureState.Invalid };

        var key = Key(row);
        if (!_rows.TryGetValue(key, out var current))
        {
            _rows[key] = stored;
            return true;
        }

        if (row.Attempt == current.Attempt)
            return Refuse($"повтор попытки {row.Attempt} для «{key}» отклонён (действие не повторяется)");
        if (row.Attempt < current.Attempt)
            return Refuse($"поздний итог попытки {row.Attempt} старой попытки «{key}» не заменяет результат {current.Attempt}");

        _rows[key] = stored;
        return true;
    }

    public MeasureRow? Get(string runVersion, string pair, string caseId, string cacheMode) =>
        _rows.GetValueOrDefault(string.Join('\u001f', runVersion, pair, caseId, cacheMode));

    /// <summary>Сценарий засчитан, только если оба режима кэша замерены и пройдены.</summary>
    public int PassedCases(string engine) =>
        _rows.Values
            .Where(r => string.Equals(r.Engine, engine, StringComparison.Ordinal))
            .GroupBy(r => (r.RunVersion, r.Pair, r.CaseId))
            .Count(g =>
            {
                var modes = g.ToDictionary(r => r.CacheMode, StringComparer.Ordinal);
                return modes.ContainsKey("cold") && modes.ContainsKey("warm")
                    && g.All(r => r.State == MeasureState.Measured && r.Passed);
            });

    private bool Refuse(string reason)
    {
        _refusals.Add(reason);
        return false;
    }

    private static string Key(MeasureRow row) =>
        string.Join('\u001f', row.RunVersion, row.Pair, row.CaseId, row.CacheMode);
}

// -------------------------------------------------------------------------------------------------
// Живая короткая проба через настоящий шлюз /gw (шаг 1 H6M). В CI не выполняется: включается
// переменной CCS_HARNESS_LIVE_ROUTE (адрес Anthropic-совместимого локального маршрута, например
// http://127.0.0.1:18022). Проверяет ровно то, чего не даёт синтетика: шлюз реально выбрал
// заявленный провайдер/модель, upstream ответил, журнал маршрута совпал с заявленным.
// -------------------------------------------------------------------------------------------------
public sealed class HarnessLiveRouteProbe
{
    private static readonly string? Endpoint = Environment.GetEnvironmentVariable("CCS_HARNESS_LIVE_ROUTE");
    private const string ProviderKey = "live-probe";

    [SkippableFact]
    [Trait("Category", "Host")]
    public async Task Проба_Gw_ЛокальныйМаршрут_ОтвечаетИМаршрутСовпадает()
    {
        Skip.If(string.IsNullOrWhiteSpace(Endpoint),
            "нет CCS_HARNESS_LIVE_ROUTE — живой маршрут не подключён, проба не выполняется");

        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(Path.GetTempPath(), "h6m-live-" + Guid.NewGuid().ToString("N")),
            [$"LlmProviders:{ProviderKey}:DisplayName"] = "H6M live probe",
            [$"LlmProviders:{ProviderKey}:AnthropicBaseUrl"] = Endpoint,
            [$"LlmProviders:{ProviderKey}:ApiKey"] = "h6m-probe-placeholder",
            [$"LlmProviders:{ProviderKey}:IsLocal"] = "true",
            [$"LlmProviders:{ProviderKey}:Models:0:Id"] = HarnessMeasureContract.LocalModel,
        }).Build();

        var usage = new UsageService(config);
        var pool = new ClaudeSubscriptionPool(config, usage);
        var providers = new LlmProviderRegistry(config);
        var options = new MutableOptionsMonitor<LlmGatewayOptions>(
            new LlmGatewayOptions { Enabled = true, AllowSubscriptions = false, AnthropicBaseUrl = Endpoint! });
        var selector = new UpstreamSelector(pool, providers, options);
        var tokens = new TurnTokenService(new TurnEventBus());

        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Services.AddRouting();
        builder.Services.AddSingleton<IOptionsMonitor<LlmGatewayOptions>>(options);
        builder.Services.AddSingleton(tokens);
        builder.Services.AddSingleton(selector);
        builder.Services.AddSingleton(new SubscriptionLimitRecorder(usage, pool));
        // Настоящий HttpClient: шлюз ходит на локальный маршрут по-настоящему (loopback).
        builder.Services.AddHttpClient(LlmGatewayEndpoints.HttpClientName);

        await using var app = builder.Build();
        app.MapLlmGateway();
        await app.StartAsync();
        using var client = app.GetTestClient();

        var start = selector.StartTurn(tokens, "owner-h6m", "chat-h6m", deviceId: null,
            HarnessMeasureContract.LocalModel);
        start.Token.Should().NotBeNull($"маршрут «{HarnessMeasureContract.LocalModel}» обязан найтись: {start.FailureText}");
        var grant = start.Token!.Grant;
        grant.Route!.ProviderKey.Should().Be(ProviderKey);

        var request = new HttpRequestMessage(HttpMethod.Post,
            $"/gw/t/{grant.TurnId}/llm/v1/messages");
        request.Headers.TryAddWithoutValidation(TurnTokenEndpointFilter.HeaderName, start.Token.Token);
        request.Content = new StringContent(
            JsonSerializer.Serialize(new
            {
                model = HarnessMeasureContract.LocalModel,
                max_tokens = 16,
                stream = true,
                messages = new[] { new { role = "user", content = "Ответь одним словом: ок" } },
            }), Encoding.UTF8, "application/json");

        using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead);
        response.StatusCode.Should().Be(System.Net.HttpStatusCode.OK,
            "локальный маршрут обязан ответить через /gw");
        var body = await response.Content.ReadAsStringAsync();
        body.Should().Contain("message_start").And.Contain("message_stop");
        // RouteProof: upstream назвал ту же модель, что закреплена за токеном хода.
        body.Should().Contain(HarnessMeasureContract.LocalModel,
            "ответ обязан прийти от заявленной локальной модели, а не от подменённого провайдера");
    }

    private sealed class MutableOptionsMonitor<T>(T value) : IOptionsMonitor<T>
    {
        public T CurrentValue { get; } = value;
        public T Get(string? name) => CurrentValue;
        public IDisposable? OnChange(Action<T, string?> listener) => null;
    }
}
