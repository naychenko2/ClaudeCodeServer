using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Controllers;

// api/usage/provider-billing (фича ba1509e6, волна 2, шаг Б1): админский срез моделей
// оплаты и запись выбора. Контракт проверяется на живом HTTP-JSON: что видит фронт, а не
// что возвращает резолвер.
//
// Хост класса настраивает провайдеров: подключённый, известный без ключа доступа, локальный
// и «freellm*» — последние двое вне круга настройки по общим предикатам, и их отсутствие
// в срезе проверяется на настоящем реестре. Каждый тест, который пишет, берёт свой ключ:
// стор на хосте общий, и два теста на одном ключе читали бы правку друг друга.
[Trait("Category", "Host")]
public class ProviderBillingControllerTests : IClassFixture<ProviderBillingControllerTests.Hosts>
{
    private const string ReadKey = "test-billing-read";
    private const string OfflineReadKey = "test-billing-offline-read";
    private const string OfflineWriteKey = "test-billing-offline-write";
    private const string LocalKey = "test-billing-local";
    private const string FreeKey = "freellm-test-billing";
    private const string UnknownKey = "test-billing-unknown";
    private const string InvalidKey = "test-billing-invalid";
    private const string VersionKey = "test-billing-version";
    private const string NoVersionKey = "test-billing-noversion";

    public sealed class Hosts : TestWebApplicationFactory
    {
        public Hosts()
        {
            Provider(ReadKey, withApiKey: true);
            Provider(OfflineReadKey, withApiKey: false);
            Provider(OfflineWriteKey, withApiKey: false);
            Provider(LocalKey, withApiKey: true, isLocal: true);
            Provider(FreeKey, withApiKey: true);
            Provider(InvalidKey, withApiKey: true);
            Provider(VersionKey, withApiKey: true);
            Provider(NoVersionKey, withApiKey: true);
            // Машинное предложение — ненастроенным известным ключам; на нём проверяется,
            // что после записи подсказка уходит (своя запись сильнее предложения).
            ExtraConfig[$"ProviderBilling:Preview:{OfflineReadKey}"] = "subscription";
            ExtraConfig[$"ProviderBilling:Preview:{OfflineWriteKey}"] = "subscription";
        }

        private void Provider(string key, bool withApiKey, bool isLocal = false)
        {
            ExtraConfig[$"LlmProviders:{key}:DisplayName"] = "Тест " + key;
            ExtraConfig[$"LlmProviders:{key}:AnthropicBaseUrl"] = $"https://{key}.invalid";
            if (withApiKey) ExtraConfig[$"LlmProviders:{key}:ApiKey"] = "sk-test-secret";
            if (isLocal) ExtraConfig[$"LlmProviders:{key}:IsLocal"] = "true";
        }
    }

    private readonly HttpClient _admin;
    private readonly HttpClient _plain;

    public ProviderBillingControllerTests(Hosts factory)
    {
        _admin = factory.CreateAuthenticatedClient();
        _plain = factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);
    }

    private static async Task<JsonElement> Slice(HttpClient c) =>
        await c.GetFromJsonAsync<JsonElement>("/api/usage/provider-billing");

    private static async Task<JsonElement> Body(HttpResponseMessage r)
    {
        r.EnsureSuccessStatusCode();
        return await r.Content.ReadFromJsonAsync<JsonElement>();
    }

    private static JsonElement FindRow(JsonElement slice, string key) =>
        slice.GetProperty("providers").EnumerateArray()
            .First(p => p.GetProperty("key").GetString() == key);

    private static bool HasRow(JsonElement slice, string key) =>
        slice.GetProperty("providers").EnumerateArray().Any(p => p.GetProperty("key").GetString() == key);

    private Task<HttpResponseMessage> Put(string key, string? model, DateTime? updatedAt = null) =>
        _admin.PutAsJsonAsync($"/api/usage/provider-billing/{key}", new { model, updatedAt });

    private static async Task<string?> ErrorOf(HttpResponseMessage r) =>
        (await r.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("error").GetString();

    // === 403: срез и запись — только админу, на обоих маршрутах ===

    [Fact]
    public async Task ОбаМаршрута_НеАдмину_403()
    {
        (await _plain.GetAsync("/api/usage/provider-billing")).StatusCode
            .Should().Be(HttpStatusCode.Forbidden, "GET");
        (await _plain.PutAsJsonAsync($"/api/usage/provider-billing/{ReadKey}",
            new { model = "subscription" })).StatusCode.Should().Be(HttpStatusCode.Forbidden, "PUT");
    }

    // === Срез: круг кандидатов и их состояние ===

    [Fact]
    public async Task Срез_ЛокальныйИБесплатныйВнеКруга_НеподключённыйПоказанКакНеПодключён()
    {
        var slice = await Slice(_admin);

        FindRow(slice, ReadKey).GetProperty("connected").GetBoolean().Should().BeTrue();

        var offline = FindRow(slice, OfflineReadKey);
        offline.GetProperty("connected").GetBoolean().Should().BeFalse("известный без ключа доступа — «Не подключён»");
        offline.GetProperty("suggestion").GetString().Should().Be("subscription",
            "ненастроенному известному ключу отдаётся предложение конфига");
        offline.GetProperty("model").ValueKind.Should().Be(JsonValueKind.Null, "предложение — не запись");

        HasRow(slice, LocalKey).Should().BeFalse("локальный провайдер бесплатен — модель оплаты ему не выбирается");
        HasRow(slice, FreeKey).Should().BeFalse("«freellm*» бесплатен — тот же общий предикат");
    }

    [Fact]
    public async Task Срез_УпорядоченПоКлючу_ИБезСекретовПровайдеров()
    {
        var raw = await _admin.GetStringAsync("/api/usage/provider-billing");
        var slice = JsonDocument.Parse(raw).RootElement;

        var keys = slice.GetProperty("providers").EnumerateArray()
            .Select(p => p.GetProperty("key").GetString()).ToList();
        keys.Should().Equal(keys.OrderBy(k => k, StringComparer.Ordinal), "порядок среза — по ключу");

        // Безопасный DTO: ключей доступа, URL и env в ответе нет вовсе.
        foreach (var forbidden in new[] { "apikey", "anthropicBaseUrl", "apiBaseUrl", "extraEnv", "balanceSecret" })
            raw.Contains(forbidden, StringComparison.OrdinalIgnoreCase)
                .Should().BeFalse($"поле «{forbidden}» не входит в срез");
        raw.Should().NotContain(".invalid", "URL провайдера в срезе нет");
        raw.Should().NotContain("sk-test-secret", "ключ доступа в срезе нет");
    }

    // === Запись: валидация ключа ===

    [Fact]
    public async Task НеизвестныйКлюч_404_ИНеЗаписывается()
    {
        var put = await Put(UnknownKey, "subscription");
        put.StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await ErrorOf(put)).Should().Be("billing_unknown_key");

        HasRow(await Slice(_admin), UnknownKey).Should().BeFalse();
    }

    [Fact]
    public async Task ЛокальныйКлюч_400_ИНеЗаписывается()
    {
        var put = await Put(LocalKey, "subscription");
        put.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await ErrorOf(put)).Should().Be("billing_not_applicable");

        HasRow(await Slice(_admin), LocalKey).Should().BeFalse();
    }

    [Fact]
    public async Task МодельВнеСписка_400_ИЗаписиНет()
    {
        var put = await Put(InvalidKey, "monthly");
        put.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await ErrorOf(put)).Should().Be("billing_invalid");

        FindRow(await Slice(_admin), InvalidKey).GetProperty("model").ValueKind
            .Should().Be(JsonValueKind.Null, "отказ не оставил после себя записи");
    }

    // === Неподключённый провайдер: выбор модели доступен, подключение — нет ===

    [Fact]
    public async Task НеподключённыйСохраняетМодельИОстаётсяНеподключённым()
    {
        var put = await Put(OfflineWriteKey, "usage");
        put.StatusCode.Should().Be(HttpStatusCode.OK);

        var row = FindRow(await Body(put), OfflineWriteKey);
        row.GetProperty("model").GetString().Should().Be("usage");
        row.GetProperty("connected").GetBoolean().Should().BeFalse("выбор модели не подключает провайдера");
        row.GetProperty("suggestion").ValueKind.Should().Be(JsonValueKind.Null,
            "настроенному ключу подсказки больше нет");
        row.GetProperty("updatedAt").ValueKind.Should().Be(JsonValueKind.String);

        var again = FindRow(await Slice(_admin), OfflineWriteKey);
        again.GetProperty("model").GetString().Should().Be("usage");
        again.GetProperty("connected").GetBoolean().Should().BeFalse();
    }

    // === Версия: правка с устаревшей — 409 без изменения записи ===

    [Fact]
    public async Task ПравкаСоСтаройВерсией_409_ЗаписьНеМеняется()
    {
        var put = await Put(VersionKey, "subscription");
        put.StatusCode.Should().Be(HttpStatusCode.OK);
        var version = FindRow(await Body(put), VersionKey).GetProperty("updatedAt").GetDateTime();

        var stale = await Put(VersionKey, "usage", version.AddDays(-1));
        stale.StatusCode.Should().Be(HttpStatusCode.Conflict);
        (await ErrorOf(stale)).Should().Be("billing_conflict");

        var row = FindRow(await Slice(_admin), VersionKey);
        row.GetProperty("model").GetString().Should().Be("subscription");
        row.GetProperty("updatedAt").GetDateTime().Should().Be(version);
    }

    [Fact]
    public async Task ПовторныйПервыйВыборБезВерсии_409_ПрежнийВыборЦел()
    {
        var first = await Put(NoVersionKey, "subscription");
        first.StatusCode.Should().Be(HttpStatusCode.OK);

        var again = await Put(NoVersionKey, "usage");
        again.StatusCode.Should().Be(HttpStatusCode.Conflict);
        (await ErrorOf(again)).Should().Be("billing_conflict");

        FindRow(await Slice(_admin), NoVersionKey).GetProperty("model").GetString().Should().Be("subscription");
    }
}
