using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Services;

// Два ключа у подписки (SUB-2KEY A): OAuth — основной маршрут, FallbackApiKey —
// резервный. Состояние ведётся по маршрутам: исчерпание OAuth-окна не банит API-маршрут,
// отказ API-маршрута не банит OAuth (критерий приёмки c3).
public class ClaudeSubscriptionRouteTests : IDisposable
{
    private readonly string _tempDir;

    public ClaudeSubscriptionRouteTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "subroute_tests_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
    }

    public void Dispose()
    {
        if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, recursive: true);
    }

    private IConfiguration Config(Dictionary<string, string?> extra)
    {
        var dict = new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
        };
        foreach (var (k, v) in extra) dict[$"{ClaudeSubscriptionPool.Section}:{k}"] = v;
        return new ConfigurationBuilder().AddInMemoryCollection(dict).Build();
    }

    // Запись с двумя ключами: OAuth — основной маршрут, резервный API-ключ — второй.
    private IConfiguration TwoKeyConfig(string key = "claude-1") => Config(new()
    {
        [$"{key}:OAuthToken"] = "oauth-" + key,
        [$"{key}:FallbackApiKey"] = "sk-ant-fallback-" + key,
    });

    [Fact]
    public void ResolveRoute_ДваКлюча_ПоУмолчаниюOAuth()
    {
        var pool = new ClaudeSubscriptionPool(TwoKeyConfig());

        pool.ResolveRoute("claude-1").Should().Be(ClaudeSubRoute.OAuth);
        var auth = pool.ResolveAuth("claude-1");
        auth.Should().NotBeNull();
        auth!.Route.Should().Be(ClaudeSubRoute.OAuth);
        auth.OAuthToken.Should().Be("oauth-claude-1");
        auth.ApiKey.Should().BeEmpty();
        pool.HasFallbackApiKey("claude-1").Should().BeTrue();
        pool.IsFallbackApiRoute("claude-1").Should().BeFalse();
    }

    [Fact]
    public void ResolveRoute_OAuthИсчерпан_ХодИдётПоРезервномуApi()
    {
        var pool = new ClaudeSubscriptionPool(TwoKeyConfig());
        pool.MarkExhausted("claude-1", DateTime.UtcNow.AddHours(2));

        pool.ResolveRoute("claude-1").Should().Be(ClaudeSubRoute.Api);
        var auth = pool.ResolveAuth("claude-1")!;
        // Резервный маршрут: API-ключ едет, OAuth-токен в env не кладём
        auth.Route.Should().Be(ClaudeSubRoute.Api);
        auth.ApiKey.Should().Be("sk-ant-fallback-claude-1");
        auth.OAuthToken.Should().BeEmpty();
        pool.IsFallbackApiRoute("claude-1").Should().BeTrue();
    }

    [Fact]
    public void ResolveRoute_OAuthAuthDead_ХодИдётПоРезервномуApi()
    {
        var pool = new ClaudeSubscriptionPool(TwoKeyConfig());
        pool.MarkAuthDead("claude-1");

        pool.ResolveRoute("claude-1").Should().Be(ClaudeSubRoute.Api);
    }

    [Fact]
    public void ОтказApiМаршрута_НеБанитПодписку_OAuthПродолжаетРаботать()
    {
        // Критерий c3: кредиты API-маршрута кончились, OAuth-окно живо — ход идёт по OAuth.
        var pool = new ClaudeSubscriptionPool(TwoKeyConfig());
        pool.MarkApiExhausted("claude-1", DateTime.UtcNow.AddHours(1));

        pool.IsApiExhausted("claude-1").Should().BeTrue();
        pool.ResolveRoute("claude-1").Should().Be(ClaudeSubRoute.OAuth);
        pool.IsExhausted("claude-1").Should().BeFalse();
    }

    [Fact]
    public void ОбаМаршрутаМертвы_МаршрутаНет()
    {
        var pool = new ClaudeSubscriptionPool(TwoKeyConfig());
        pool.MarkExhausted("claude-1", DateTime.UtcNow.AddHours(2));
        pool.MarkApiExhausted("claude-1", DateTime.UtcNow.AddHours(1));

        pool.ResolveRoute("claude-1").Should().BeNull();
        pool.ResolveAuth("claude-1").Should().BeNull();
    }

    [Fact]
    public void ApiAuthDead_БезTtl_СнимаетсяТолькоЯвно()
    {
        var pool = new ClaudeSubscriptionPool(TwoKeyConfig());
        pool.MarkExhausted("claude-1", DateTime.UtcNow.AddHours(2));
        pool.MarkApiAuthDead("claude-1");

        pool.ResolveRoute("claude-1").Should().BeNull();
        pool.ClearApiAuthDead("claude-1");
        pool.ResolveRoute("claude-1").Should().Be(ClaudeSubRoute.Api);
    }

    [Fact]
    public void Reset_ЧиститСостояниеОбоихМаршрутов()
    {
        var pool = new ClaudeSubscriptionPool(TwoKeyConfig());
        pool.MarkExhausted("claude-1", DateTime.UtcNow.AddHours(2));
        pool.MarkApiExhausted("claude-1", DateTime.UtcNow.AddHours(1));

        pool.Reset("claude-1");

        pool.IsExhausted("claude-1").Should().BeFalse();
        pool.IsApiExhausted("claude-1").Should().BeFalse();
        pool.ResolveRoute("claude-1").Should().Be(ClaudeSubRoute.OAuth);
    }

    [Fact]
    public void IsSetupToken_СРезервнымКлючомОстаётсяTrue()
    {
        // П.2 требования A: резервный API-ключ не выбивает запись из PickSetupToken —
        // интерактивный логин по-прежнему нужен (шлюз локальных проектов).
        var pool = new ClaudeSubscriptionPool(TwoKeyConfig());

        var sub = pool.All.Single(s => s.Key == "claude-1");
        sub.IsSetupToken.Should().BeTrue();
        sub.Enabled.Should().BeTrue();
        pool.SetupTokenOf("claude-1").Should().Be("oauth-claude-1");
        pool.PickSetupToken().Should().Be("claude-1");
    }

    [Fact]
    public void ЗаписьТолькоСРезервнымКлючом_НеВключается()
    {
        // Резервный ключ без основного маршрута запись не включает: без OAuthToken/ApiKey
        // пускать ходы нечем.
        var pool = new ClaudeSubscriptionPool(Config(new()
        {
            ["only-fallback:FallbackApiKey"] = "sk-ant-fallback",
        }));

        pool.All.Should().BeEmpty();
        pool.ResolveRoute("only-fallback").Should().BeNull();
    }

    [Fact]
    public void ЗаписьТолькоАпиКлюч_МаршрутApi()
    {
        // Прежняя семантика ApiKey («только API, без OAuth») не сломана.
        var pool = new ClaudeSubscriptionPool(Config(new()
        {
            ["api-only:ApiKey"] = "sk-ant-api",
        }));

        pool.ResolveRoute("api-only").Should().Be(ClaudeSubRoute.Api);
        pool.ResolveAuth("api-only")!.ApiKey.Should().Be("sk-ant-api");
        pool.IsFallbackApiRoute("api-only").Should().BeFalse();
    }

    [Fact]
    public void Pick_ЗдороваяПодпискаПредпочтительнееРезервногоМаршрута()
    {
        // A8: API-маршрут платный (кредиты) — пока OAuth жив у соседней подписки, новый чат
        // идёт туда, а не на резервный ключ выбывшей.
        var config = Config(new()
        {
            ["claude-1:OAuthToken"] = "oauth-1",
            ["claude-1:FallbackApiKey"] = "sk-ant-fallback-1",
            ["claude-2:OAuthToken"] = "oauth-2",
        });
        var pool = new ClaudeSubscriptionPool(config);
        pool.MarkExhausted("claude-1", DateTime.UtcNow.AddHours(2));

        for (var i = 0; i < 20; i++)
            pool.Pick().Should().Be("claude-2");
    }

    [Fact]
    public void Pick_ЕдинственнаяПодпискаНаРезерве_ВыбираетсяОна()
    {
        var pool = new ClaudeSubscriptionPool(TwoKeyConfig());
        pool.MarkExhausted("claude-1", DateTime.UtcNow.AddHours(2));

        pool.Pick().Should().Be("claude-1");
        // Запись обслужит ход резервным маршрутом — ротация на неё законна
        pool.ResolveRoute("claude-1").Should().Be(ClaudeSubRoute.Api);
    }

    [Fact]
    public void Pick_НеВыдаётЗаписьСМёртвымApiМаршрутом()
    {
        // Обязательный пункт 2, второй вход (ревью b5ef6e28): запись с OAuthToken+ApiKey
        // (приоритет ApiKey), у которой умер API-маршрут. Легаси-карты у неё чистые
        // (пометка API-маршрута живёт отдельно), ResolveRoute == null — выдавать её новым
        // чатам нельзя: ход такой записи отказывает (ResolveAuth == null), и раньше Pick
        // продолжал её отдавать, уводя чаты в тихий отказ на первом же ходе.
        var config = Config(new()
        {
            ["a:OAuthToken"] = "oauth-a",
            ["a:ApiKey"] = "sk-ant-api-a",
            ["b:OAuthToken"] = "oauth-b",
        });
        var pool = new ClaudeSubscriptionPool(config);
        pool.MarkRouteExhausted("a", ClaudeSubRoute.Api, DateTime.UtcNow.AddHours(1));

        pool.ResolveRoute("a").Should().BeNull("API-маршрут записи мёртв");
        for (var i = 0; i < 20; i++)
            pool.Pick().Should().Be("b", "запись с мёртвым маршрутом не выдаётся новым чатам");
    }

    [Fact]
    public void Recorder_СобытиеApiМаршрутаНеЗасоряетСнимокОкнаПодписки()
    {
        // Хвост ревью b5ef6e28: usage.Record вызывался ДО раннего возврата — события
        // API-маршрута писались в снимок подписки как события её 5-часового окна.
        // Теперь событие API-маршрута снимок не пишет вовсе.
        var config = TwoKeyConfig();
        var usage = new UsageService(config);
        var pool = new ClaudeSubscriptionPool(config, usage);
        var recorder = new SubscriptionLimitRecorder(usage, pool);
        pool.MarkExhausted("claude-1", DateTime.UtcNow.AddHours(2));

        var allowed = new RateLimitMessage("five_hour", DateTime.UtcNow.AddHours(2).ToString("o"),
            "allowed", 0.1);
        var outcome = recorder.Record("claude-1", allowed, "turn", context: "тест");

        outcome.Should().Be(LimitRecordOutcome.Recorded);
        usage.GetAllBySubscription().Should().NotContainKey("claude-1",
            "события API-маршрута не должны попадать в снимок окна подписки");
        pool.IsExhausted("claude-1").Should().BeTrue("состояние OAuth-маршрута не тронуто");
    }

    [Fact]
    public void Recorder_СобытиеApiМаршрутаОбновляетАктивностьНоНеСнимок()
    {
        // Активность аккаунта touch-ится и событием API-маршрута (ход был) — иначе
        // warmup счёл бы аккаунт простаивающим; снимок при этом не пишется.
        var config = TwoKeyConfig();
        var usage = new UsageService(config);
        var pool = new ClaudeSubscriptionPool(config, usage);
        var activity = new SubscriptionActivityTracker();
        var recorder = new SubscriptionLimitRecorder(usage, pool, activity);
        pool.MarkExhausted("claude-1", DateTime.UtcNow.AddHours(2));

        var allowed = new RateLimitMessage("five_hour", DateTime.UtcNow.AddHours(2).ToString("o"),
            "allowed", 0.1);
        recorder.Record("claude-1", allowed, "turn", context: "тест");

        activity.IsIdle("claude-1", TimeSpan.FromMinutes(1)).Should().BeFalse(
            "API-маршрутный ход — активность аккаунта");
        usage.GetAllBySubscription().Should().NotContainKey("claude-1");
    }

    [Fact]
    public void Recorder_СобытиеApiМаршрутаНеСамолечитИсчерпаниеOAuth()
    {
        // Ход идёт резервным API-ключом (OAuth-окно исчерпано). rate_limit_event от
        // API-эндпоинта не должен снимать пометку исчерпания OAuth (ложное самолечение
        // вернуло бы ход на мёртвый маршрут до сброса окна).
        var config = TwoKeyConfig();
        var usage = new UsageService(config);
        var pool = new ClaudeSubscriptionPool(config, usage);
        var recorder = new SubscriptionLimitRecorder(usage, pool);
        pool.MarkExhausted("claude-1", DateTime.UtcNow.AddHours(2));

        var allowed = new RateLimitMessage("five_hour", DateTime.UtcNow.AddHours(2).ToString("o"),
            "allowed", 0.1);
        var outcome = recorder.Record("claude-1", allowed, "turn", context: "тест");

        outcome.Should().Be(LimitRecordOutcome.Recorded);
        pool.IsExhausted("claude-1").Should().BeTrue();
        pool.ResolveRoute("claude-1").Should().Be(ClaudeSubRoute.Api);
    }

    [Fact]
    public void Recorder_ДоказательствоЖивостиСнимаетAuthПометкуApiМаршрута()
    {
        // Находка 4 ревью 59eb0e06: снятие auth-пометки API-маршрута стояло ВНУТРИ гейта
        // IsFallbackApiRoute, который с IsApiAuthDead несовместим — ветка была практически
        // недостижима, и при гонке пометок (401 пометил ключ, пока идущий ход другого
        // доказывал его живость) маршрут оставался помеченным негодным до ручного Reset.
        // Теперь снятие — ПЕРЕД гейтом: любое доказательство живости снимает пометку.
        var config = TwoKeyConfig();
        var usage = new UsageService(config);
        var pool = new ClaudeSubscriptionPool(config, usage);
        var recorder = new SubscriptionLimitRecorder(usage, pool);
        pool.MarkExhausted("claude-1", DateTime.UtcNow.AddHours(2));
        pool.MarkApiAuthDead("claude-1");
        pool.ResolveRoute("claude-1").Should().BeNull("предусловие: маршрут помечен негодным");

        var allowed = new RateLimitMessage("five_hour", DateTime.UtcNow.AddHours(2).ToString("o"),
            "allowed", 0.1);
        var outcome = recorder.Record("claude-1", allowed, "turn", context: "тест");

        outcome.Should().Be(LimitRecordOutcome.Recorded);
        pool.IsApiAuthDead("claude-1").Should().BeFalse(
            "доказательство живости сняло auth-пометку API-маршрута");
        pool.IsExhausted("claude-1").Should().BeTrue("состояние OAuth-маршрута не тронуто");
        pool.ResolveRoute("claude-1").Should().Be(ClaudeSubRoute.Api,
            "после снятия пометки запись обслужит ход резервным ключом");
        usage.GetAllBySubscription().Should().NotContainKey("claude-1",
            "событие API-маршрута снимок окна подписки не пишет (как и прежде)");
    }

    [Fact]
    public void Recorder_RejectedОтApiМаршрутаНеБанитOAuth()
    {
        // Событие rejected от API-маршрута — про кредиты API, не про окно подписки:
        // состояние OAuth-маршрута не трогается (c3).
        var config = TwoKeyConfig();
        var usage = new UsageService(config);
        var pool = new ClaudeSubscriptionPool(config, usage);
        var recorder = new SubscriptionLimitRecorder(usage, pool);
        pool.MarkAuthDead("claude-1"); // OAuth auth-dead, ход уже на API-маршруте

        var rejected = new RateLimitMessage("five_hour", DateTime.UtcNow.AddHours(2).ToString("o"),
            "rejected", 1.0);
        var outcome = recorder.Record("claude-1", rejected, "turn", context: "тест");

        outcome.Should().Be(LimitRecordOutcome.Recorded);
        pool.IsAuthDead("claude-1").Should().BeTrue();
        pool.ResolveRoute("claude-1").Should().Be(ClaudeSubRoute.Api);
    }
}
