using ClaudeHomeServer.Services.Llm;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Кулдаун недоступности провайдера (ADR-007 §4.3): TTL по причине, монотонное продление,
// снятие успехом. Проверяем дедлайны НАПРЯМУЮ (UnavailableUntil), а не только IsUnavailable:
// иначе регрессия «схлопнуть QuotaCooldownMinutes обратно в CooldownMinutes» или «выкинуть
// max() из MarkUntil» осталась бы зелёной — IsUnavailable true в обоих случаях, разница в
// минутах невидна. Для истечения — управляемые часы (TimeProvider в реестре): тест шагает
// время, а не спит; боевой путь (без часов) проверяется существующими тестами на системном UTC.
public class ProviderHealthRegistryTests
{
    // Управляемые часы (тот же приём, что MutableTime в AudioEditJobServiceTests):
    // старт — системный момент, дальше только Advance.
    private sealed class MutableTime : TimeProvider
    {
        private DateTimeOffset _now = DateTimeOffset.UtcNow;
        public void Advance(TimeSpan by) => _now += by;
        public override DateTimeOffset GetUtcNow() => _now;
    }
    // Ошибка доставки → короткий TTL (CooldownMinutes), исчерпанная квота → длинный (Quota).
    // Допуск ±2 минуты: тест меряет на быстроте, без тайминговых гонок.
    [Fact]
    public void MarkUnavailable_КороткийTtl_MarkQuotaExhausted_ДлинныйTtl()
    {
        var sut = new ProviderHealthRegistry();
        var now = DateTimeOffset.UtcNow;

        sut.MarkUnavailable("p", FallbackErrorClass.Unreachable);
        sut.UnavailableUntil("p").Should().BeCloseTo(
            now.AddMinutes(ProviderHealthRegistry.CooldownMinutes), TimeSpan.FromMinutes(2),
            "ошибка доставки — короткий кулдаун");

        sut.MarkQuotaExhausted("q");
        sut.UnavailableUntil("q").Should().BeCloseTo(
            now.AddMinutes(ProviderHealthRegistry.QuotaCooldownMinutes), TimeSpan.FromMinutes(2),
            "исчерпанная квота — часовой кулдаун, не 5 минут");
    }

    // max(): короткий кулдаун не должен обрезать уже стоящий длинный. Иначе один поздний
    // обрыв связи на уже исчерпанном провайдере сократил бы часовую отметку до 5 минут.
    [Fact]
    public void MarkUnavailable_ПослеИсчерпанияКвоты_НеУкорачиваетОтметку()
    {
        var sut = new ProviderHealthRegistry();
        sut.MarkQuotaExhausted("p");                            // до +60 мин
        var afterQuota = sut.UnavailableUntil("p");

        sut.MarkUnavailable("p", FallbackErrorClass.Unreachable);  // попытка сократить до +5 мин

        sut.UnavailableUntil("p").Should().Be(afterQuota,
            "отметку только продлеваем — короткий кулдаун не режет длинный");
    }

    // Причина кулдауна хранится и отдаётся wire-именем — стартовая подмена показывает точную
    // формулировку («Исчерпан лимит» / «Эндпоинт недоступен»), а не универсальную.
    [Fact]
    public void UnavailableReason_ОтдаётКлассОшибки()
    {
        var sut = new ProviderHealthRegistry();

        sut.MarkQuotaExhausted("p");
        sut.UnavailableReason("p").Should().Be("usage_limit");

        sut.MarkUnavailable("u", FallbackErrorClass.Unreachable);
        sut.UnavailableReason("u").Should().Be("unreachable");

        sut.MarkUnavailable("e", FallbackErrorClass.ProviderError);
        sut.UnavailableReason("e").Should().Be("provider_error");
    }

    // Clear снимает кулдаун (ветка успеха адаптера). Записи нет → null, не выбрасывает.
    [Fact]
    public void Clear_СнимаетКулдаун()
    {
        var sut = new ProviderHealthRegistry();
        sut.MarkQuotaExhausted("p");
        sut.IsUnavailable("p").Should().BeTrue();

        sut.Clear("p");

        sut.IsUnavailable("p").Should().BeFalse("успешный ход снимает кулдаун");
        sut.UnavailableUntil("p").Should().BeNull();
        sut.Clear("отсутствует");   // no-op, не выбрасывает
    }

    [Fact]
    public void IsUnavailable_ПустойКлюч_False()
    {
        var sut = new ProviderHealthRegistry();
        sut.IsUnavailable(null).Should().BeFalse();
        sut.IsUnavailable("").Should().BeFalse();
        sut.IsUnavailable("   ").Should().BeFalse();
    }

    // ===== Управляемые часы: истечение TTL без sleep (GLM-Q1) =====
    // Интервал half-open [from, to): ровно на дедлайне кулдаун уже истёк. Граница проверяется
    // явно: «Advance(TTL−1с) ещё в кулдауне → Advance(+1с) ровно на дедлайне уже вне».
    [Fact]
    public void TtlИстекает_ПоУправляемымЧасам_ГраницаHalfOpen()
    {
        var clock = new MutableTime();
        var sut = new ProviderHealthRegistry(clock);

        sut.MarkQuotaExhausted("glm");
        sut.IsUnavailable("glm").Should().BeTrue();

        clock.Advance(TimeSpan.FromMinutes(ProviderHealthRegistry.QuotaCooldownMinutes) - TimeSpan.FromSeconds(1));
        sut.IsUnavailable("glm").Should().BeTrue("за секунду до дедлайна — ещё в кулдауне");

        clock.Advance(TimeSpan.FromSeconds(1));
        // Ровно на дедлайне — уже вне (half-open [from, to)): сравнение e.Until <= now.
        sut.IsUnavailable("glm").Should().BeFalse("ровно на дедлайне кулдаун истёк");
        sut.UnavailableUntil("glm").Should().BeNull();
        sut.UnavailableReason("glm").Should().BeNull();
    }

    // Тот же TTL на боевой ветке — короткий кулдаун по управляемым часам (MarkUntil общий).
    [Fact]
    public void КороткийTtl_ТожеПоУправляемымЧасам()
    {
        var clock = new MutableTime();
        var sut = new ProviderHealthRegistry(clock);

        sut.MarkUnavailable("p", FallbackErrorClass.ProviderError);
        clock.Advance(TimeSpan.FromMinutes(ProviderHealthRegistry.CooldownMinutes) - TimeSpan.FromSeconds(1));
        sut.IsUnavailable("p").Should().BeTrue();
        clock.Advance(TimeSpan.FromSeconds(1));
        sut.IsUnavailable("p").Should().BeFalse();
    }

    // Конкурентность (общий singleton на процесс): параллельные MarkQuotaExhausted по разным
    // ключам не помечают чужой и не бросают исключений наружу. Чужой ключ здесь — и другой
    // провайдер (deepseek), и подписка пула Claude: её здоровье ведёт ClaudeSubscriptionPool,
    // реестр к ней не приписывается (ADR-007 §4.3).
    [Fact]
    public void ПараллельныеМаркиРазныхКлючей_НеПомечаютЧужой_БезИсключений()
    {
        var sut = new ProviderHealthRegistry();
        var marked = Enumerable.Range(0, 40).Select(i => $"glm-{i}").ToArray();
        string[] others = ["deepseek", "acc-a"]; // чужие ключи, их никто не маркирует

        var acts = new List<Task>();
        for (var r = 0; r < 3; r++)
            foreach (var k in marked)
                acts.Add(Task.Run(() => sut.MarkQuotaExhausted(k)));
        foreach (var k in others)
            acts.Add(Task.Run(() =>
            {
                // чтение во время маркировки чужих ключей — не должно бросать и не должно
                // видеть чужую отметку
                var _ = sut.IsUnavailable(k);
                var __ = sut.UnavailableReason(k);
            }));

        var ex = Record.Exception(() => Task.WhenAll(acts).GetAwaiter().GetResult());
        ex.Should().BeNull("отметка одного ключа не должна ронять реестр целиком");

        foreach (var k in marked)
            sut.IsUnavailable(k).Should().BeTrue("каждый маркированный ключ отмечен");
        foreach (var k in others)
            (sut.IsUnavailable(k) || sut.UnavailableUntil(k) is not null || sut.UnavailableReason(k) is not null)
                .Should().BeFalse("чужой ключ (провайдер и подписка пула) остаётся чистым");
    }

    // Параллельные Mark/Clear/чтение по разным ключам — без исключений наружу
    // (ConcurrentDictionary, атомарные операции; боевой ход может Clear'ить ключ, который
    // другой ход только что отметил). Clear'енные ключи маркируются ДО параллельной фазы и
    // больше не маркируются — итоговое состояние детерминированно при любом перемешивании.
    [Fact]
    public void ПараллельныеMarkClearЧтение_БезИсключенийНаружу()
    {
        var sut = new ProviderHealthRegistry();
        var marked = Enumerable.Range(0, 20).Select(i => $"p-{i}").ToArray();
        var cleared = Enumerable.Range(0, 5).Select(i => $"c-{i}").ToArray();
        foreach (var k in cleared) sut.MarkQuotaExhausted(k); // пред-метка: Clear'ить есть что

        var acts = new List<Task>();
        foreach (var k in marked)
        {
            acts.Add(Task.Run(() => sut.MarkQuotaExhausted(k)));
            acts.Add(Task.Run(() => sut.MarkUnavailable(k, FallbackErrorClass.Unreachable)));
            acts.Add(Task.Run(() => { var _ = sut.IsUnavailable(k); }));
            acts.Add(Task.Run(() => { var _ = sut.UnavailableUntil(k); }));
        }
        foreach (var k in cleared)
        {
            acts.Add(Task.Run(() => sut.Clear(k)));
            acts.Add(Task.Run(() => { var _ = sut.IsUnavailable(k); }));
        }

        var ex = Record.Exception(() => Task.WhenAll(acts).GetAwaiter().GetResult());
        ex.Should().BeNull();

        // Состояние после полного перемешивания: не-Clear'енные ключи — в кулдауне (их метки
        // живут час/минуты от «now»), Clear'енные — чистые (их больше никто не маркировал).
        foreach (var k in marked)
            sut.IsUnavailable(k).Should().BeTrue("отметка выжившего ключа осталась");
        foreach (var k in cleared)
            sut.IsUnavailable(k).Should().BeFalse("Clear'енный ключ чист");
    }

    // ===== Пауза RateLimit по сроку провайдера (инцидент 2026-12-08) =====

    // Известный срок провайдера — пауза по сроку (клампнутому), а не фиксированные 5 минут:
    // класс и причина rate_limit, дедлайн точно от провайдерского срока.
    [Fact]
    public void MarkRateLimited_ИзвестныйСрок_ПаузаПоСроку()
    {
        var clock = new MutableTime();
        var sut = new ProviderHealthRegistry(clock);

        sut.MarkRateLimited("a", clock.GetUtcNow().AddSeconds(20));

        var until = sut.UnavailableUntil("a");
        until.Should().NotBeNull();
        (until!.Value - clock.GetUtcNow()).Should().BeCloseTo(TimeSpan.FromSeconds(20), TimeSpan.FromSeconds(2),
            "срок провайдера сильнее фиксированного TTL");
        sut.UnavailableReason("a").Should().Be("rate_limit");
        sut.IsUnavailable("a").Should().BeTrue();
    }

    // Клампы: срок меньше минимума (мусорный/нулевой Retry-After) — к минимуму; срок больше
    // потолка — к CooldownMinutes. Без срока — прежние CooldownMinutes.
    [Fact]
    public void MarkRateLimited_Клампы_МинимумПотолокБезСрока()
    {
        var clock = new MutableTime();
        var sut = new ProviderHealthRegistry(clock);
        var minSec = ProviderHealthRegistry.MinRateLimitCooldownSeconds;
        var cdMin = ProviderHealthRegistry.CooldownMinutes;

        // ниже минимума → минимум
        sut.MarkRateLimited("min", clock.GetUtcNow().AddSeconds(3));
        (sut.UnavailableUntil("min")!.Value - clock.GetUtcNow()).Should().BeCloseTo(
            TimeSpan.FromSeconds(minSec), TimeSpan.FromSeconds(2));

        // выше потолка → потолок (CooldownMinutes)
        sut.MarkRateLimited("max", clock.GetUtcNow().AddSeconds(600));
        (sut.UnavailableUntil("max")!.Value - clock.GetUtcNow()).Should().BeCloseTo(
            TimeSpan.FromMinutes(cdMin), TimeSpan.FromSeconds(5));

        // в границах — срок как есть
        sut.MarkRateLimited("mid", clock.GetUtcNow().AddSeconds(60));
        (sut.UnavailableUntil("mid")!.Value - clock.GetUtcNow()).Should().BeCloseTo(
            TimeSpan.FromSeconds(60), TimeSpan.FromSeconds(2));
    }

    // Без срока — прежние CooldownMinutes (5 минут): срок провайдера не сообщался.
    [Fact]
    public void MarkRateLimited_БезСрока_ПрежниеПятьМинут()
    {
        var sut = new ProviderHealthRegistry();
        sut.MarkRateLimited("d");
        sut.UnavailableUntil("d").Should().BeCloseTo(
            DateTimeOffset.UtcNow.AddMinutes(ProviderHealthRegistry.CooldownMinutes), TimeSpan.FromMinutes(2));
    }

    // ===== Кулдаун ошибки доставки по сроку провайдера (инцидент 2026-12-12) =====

    // 503 с Retry-After: пауза = срок с тем же клампом, что у RateLimit. Просьба «подождать
    // 5 с» больше не глушит модель на фиксированные 5 минут (диагностика 5a31eb6e).
    [Fact]
    public void MarkUnavailable_ИзвестныйСрок_ПаузаПоСрокуСКлампом()
    {
        var clock = new MutableTime();
        var sut = new ProviderHealthRegistry(clock);
        var minSec = ProviderHealthRegistry.MinRateLimitCooldownSeconds;

        // ниже минимума → минимум
        sut.MarkUnavailable("five", FallbackErrorClass.ProviderError, clock.GetUtcNow().AddSeconds(5));
        (sut.UnavailableUntil("five")!.Value - clock.GetUtcNow()).Should().BeCloseTo(
            TimeSpan.FromSeconds(minSec), TimeSpan.FromSeconds(2));
        sut.UnavailableReason("five").Should().Be("provider_error",
            "причина — класс ошибки доставки, срок её не подменяет");

        // в границах — срок как есть
        sut.MarkUnavailable("mid", FallbackErrorClass.ProviderError, clock.GetUtcNow().AddSeconds(30));
        (sut.UnavailableUntil("mid")!.Value - clock.GetUtcNow()).Should().BeCloseTo(
            TimeSpan.FromSeconds(30), TimeSpan.FromSeconds(2));

        // выше потолка → CooldownMinutes
        sut.MarkUnavailable("max", FallbackErrorClass.ProviderError, clock.GetUtcNow().AddSeconds(600));
        (sut.UnavailableUntil("max")!.Value - clock.GetUtcNow()).Should().BeCloseTo(
            TimeSpan.FromMinutes(ProviderHealthRegistry.CooldownMinutes), TimeSpan.FromSeconds(5));
    }

    // Без срока (фатальный 5xx без Retry-After) — прежние CooldownMinutes: там кулдаун уместен.
    [Fact]
    public void MarkUnavailable_БезСрока_ПрежниеПятьМинут()
    {
        var sut = new ProviderHealthRegistry();
        sut.MarkUnavailable("p", FallbackErrorClass.ProviderError);
        sut.UnavailableUntil("p").Should().BeCloseTo(
            DateTimeOffset.UtcNow.AddMinutes(ProviderHealthRegistry.CooldownMinutes), TimeSpan.FromMinutes(2));
    }

    // Дедлайн в прошлом (часы реестра ушли вперёд срока) — кламп к минимуму, не нулевая пауза.
    [Fact]
    public void MarkRateLimited_СрокВПрошлом_Минимум()
    {
        var clock = new MutableTime();
        var sut = new ProviderHealthRegistry(clock);
        sut.MarkRateLimited("p", clock.GetUtcNow().AddSeconds(-5));
        (sut.UnavailableUntil("p")!.Value - clock.GetUtcNow()).Should().BeCloseTo(
            TimeSpan.FromSeconds(ProviderHealthRegistry.MinRateLimitCooldownSeconds), TimeSpan.FromSeconds(2));
    }

    // Границы клампа по управляемым часам: ровно минимум и ровно потолок — срок принимается как есть.
    [Fact]
    public void MarkRateLimited_ГраницыКлампа_ПринимаютсяКакЕсть()
    {
        var clock = new MutableTime();
        var sut = new ProviderHealthRegistry(clock);
        var minSec = ProviderHealthRegistry.MinRateLimitCooldownSeconds;

        sut.MarkRateLimited("lo", clock.GetUtcNow().AddSeconds(minSec));
        (sut.UnavailableUntil("lo")!.Value - clock.GetUtcNow()).Should().BeCloseTo(
            TimeSpan.FromSeconds(minSec), TimeSpan.FromMilliseconds(500));

        sut.MarkRateLimited("hi", clock.GetUtcNow().AddMinutes(ProviderHealthRegistry.CooldownMinutes));
        (sut.UnavailableUntil("hi")!.Value - clock.GetUtcNow()).Should().BeCloseTo(
            TimeSpan.FromMinutes(ProviderHealthRegistry.CooldownMinutes), TimeSpan.FromMilliseconds(500));
    }
}
