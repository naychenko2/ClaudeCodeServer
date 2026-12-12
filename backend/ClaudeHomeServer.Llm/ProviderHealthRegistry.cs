using System.Collections.Concurrent;

namespace ClaudeHomeServer.Services.Llm;

// Кулдаун недоступности провайдера (волна 2 ADR-007): пассивный in-memory наблюдатель —
// запоминает, что провайдер вернул ошибку доставки класса Unreachable/ProviderError (либо
// исчерпал квоту — UsageLimit), и считает его «недоступным» TTL минут, чтобы не биться головой
// о мёртвый эндпоинт в следующих ходах и шагах цепочки. TTL зависит от причины: минуты на
// упавший эндпоинт, час на исчерпанную квоту (см. константы ниже). Не персистируется, в бэкап
// не едет, warmup-пингов сторонних провайдеров не шлёт — только накапливает наблюдения и
// забывает их по TTL либо снимает успешным ходом на этом провайдере (Clear).
//
// Singleton на процесс: ключ провайдера (как в LlmProviderRegistry / ClaudeSubscriptionPool)
// → (дедлайн, причина). Семантика fail-open: callers сами решают, что делать, когда ВСЕ
// кандидаты в кулдауне (обычно — пробовать несмотря, ведь кулдаун — наблюдение, а не запрет).
public sealed class ProviderHealthRegistry
{
    // Сколько минут провайдер считается недоступным после ошибки доставки. Подобрано под
    // типичный цикл «эндпоинт упал → поднялся»: меньше — гоняем мёртвые попытки, больше —
    // пропускаем уже живого. Не настраивается извне: это наблюдение, а не политика.
    public const int CooldownMinutes = 5;

    // Кулдаун исчерпанной квоты стороннего провайдера. Отдельный TTL, потому что событие другого
    // масштаба: «эндпоинт прилёг» лечится минутами, а исчерпанный лимит биллингового цикла живёт
    // часами-сутками — с пятиминутным TTL каждый двенадцатый ход снова стартовал бы на мёртвом
    // провайдере, тратя попытку. Час — компромисс: тариф могут пополнить в любой момент, поэтому
    // кулдаун не бесконечный, а fail-open «все кандидаты в кулдауне → берём остывшего» остаётся.
    public const int QuotaCooldownMinutes = 60;

    // Кулдаун негодного auth стороннего провайдера (плохой/протухший API-ключ, P29). Длиннее
    // квоты: ключ не чинится сам — только сменой в конфиге, поэтому короткий TTL гнал бы каждый
    // ход на мёртвый ключ до конца смены. Не бесконечный: fail-open «все шаги цепочки в кулдауне →
    // берём остывшего» сохраняется, а Clear по успешному ходу снимает, если ключ починили.
    public const int AuthCooldownMinutes = 360;

    // Источник времени TTL: опциональные часы (по образцу HiggsfieldVideoEngine — TimeProvider,
    // боевой вызывающий их не передаёт, дефолт — системный UTC). Единая точка отсчёта остаётся:
    // их не задаёт вызывающий; тест шагает часами и проверяет истечение без sleep.
    // Семантика при этом не меняется: ключи, fail-open, значения TTL.
    private readonly TimeProvider _time;

    public ProviderHealthRegistry(TimeProvider? time = null) => _time = time ?? TimeProvider.System;

    // Минимум паузы по известному сроку провайдера (инцидент 2026-12-08): мусорный/нулевой
    // Retry-After не должен давать нулевую паузу — иначе следующий ход стартовал бы на только
    // что отвергнувшем нас эндпоинте. 15 с согласованы с боевым порогом AbortRetryDelayMs
    // (прод-конфиг, 12 с): известный срок меньше порога обрыва до нас обычно не доходит — CLI
    // переживает короткую паузу сам.
    public const int MinRateLimitCooldownSeconds = 15;

    // (дедлайн кулдауна, его причина). Причина хранится, чтобы стартовая подмена показала
    // пользователю каноническую формулировку («Исчерпан лимит» вместо «Эндпоинт недоступен»),
    // а не универсальную — исчерпанная квота и мёртвый эндпоинт лечатся по-разному.
    private readonly ConcurrentDictionary<string, (DateTimeOffset Until, FallbackErrorClass Reason)> _entries = new();

    // Ошибка доставки (Unreachable/ProviderError) — короткий кулдаун. reason хранится для
    // стартовой подмены: фронт отличит «Эндпоинт недоступен» от «Провайдер выключен».
    // С известным сроком провайдера (Retry-After обрывка ожидания повтора, инцидент
    // 2026-12-12): пауза = срок, клампнутый [MinRateLimitCooldownSeconds; CooldownMinutes] —
    // 503 с просьбой «подождать 5 с» больше не выключает модель на фиксированные 5 минут
    // (5-секундная просьба не должна превращаться в пятиминутное выключение). Без срока —
    // прежний CooldownMinutes. Кламп общий с MarkRateLimited: у обеих ветвей одна природа
    // срока — провайдер сам назвал, когда его отпустить.
    public void MarkUnavailable(string? key, FallbackErrorClass reason = FallbackErrorClass.Unreachable,
        DateTimeOffset? untilUtc = null)
    {
        if (string.IsNullOrWhiteSpace(key)) return;
        var now = _time.GetUtcNow();
        var until = untilUtc is not { } u
            ? now.AddMinutes(CooldownMinutes)
            : ClampProviderDeadline(now, u);
        MarkEntry(key, until, reason);
    }

    // Провайдер исчерпал квоту (UsageLimit) — тот же кулдаун, но с длинным TTL. Только для
    // СТОРОННИХ провайдеров: здоровье подписок пула Claude ведёт ClaudeSubscriptionPool
    // (ADR-007 §4.3), дублировать его здесь нельзя.
    public void MarkQuotaExhausted(string? key)
        => MarkUntil(key, QuotaCooldownMinutes, FallbackErrorClass.UsageLimit);

    // Сторонний провайдер с негодным auth (401/протухший ключ, P29) — тот же кулдаун, но с самым
    // длинным TTL. Как и квота, только для СТОРОННИХ провайдеров: здоровье подписок пула Claude
    // ведёт ClaudeSubscriptionPool.MarkAuthDead (постоянная пометка, без TTL).
    public void MarkAuthDead(string? key)
        => MarkUntil(key, AuthCooldownMinutes, FallbackErrorClass.AuthFailure);

    // Пауза аккаунта по RateLimit с известным сроком провайдера (инцидент 2026-12-08, OpenCode Go:
    // 429 с Retry-After 6 с клампился к фиксированным 5 минутам, и пять минут ВСЕ ходы инстанса
    // пропускали живого провайдера). Пауза = срок провайдера, клампнутый [15 с; CooldownMinutes]:
    // минимум — мусорный Retry-After не даёт нулевой паузы, потолок — окно запросов дольше 5 минут
    // не живёт, а всё, что просит дольше, — фактически исчерпание (UsageLimit-масштаб), оно и
    // классифицируется UsageLimit. Без срока — прежние CooldownMinutes.
    public void MarkRateLimited(string? key, DateTimeOffset? untilUtc = null)
    {
        if (string.IsNullOrWhiteSpace(key)) return;
        var now = _time.GetUtcNow();
        var until = untilUtc is not { } u
            ? now.AddMinutes(CooldownMinutes)
            : ClampProviderDeadline(now, u);
        MarkEntry(key, until, FallbackErrorClass.RateLimit);
    }

    // Кламп дедлайна в границы [now + Min…сек; now + CooldownMinutes] — общий для ветки
    // RateLimit (MarkRateLimited) и ветки ошибки доставки с известным сроком (MarkUnavailable).
    private DateTimeOffset ClampProviderDeadline(DateTimeOffset now, DateTimeOffset untilUtc)
    {
        var min = now.AddSeconds(MinRateLimitCooldownSeconds);
        var max = now.AddMinutes(CooldownMinutes);
        if (untilUtc < min) return min;
        if (untilUtc > max) return max;
        return untilUtc;
    }

    // Отметку только продлеваем: наблюдения приходят лишь на ошибках, поэтому короткий кулдаун
    // «эндпоинт прилёг» не должен обрезать уже стоящий длинный кулдаун исчерпанной квоты —
    // вместе с дедлайном сохраняем и его причину (более длинное наблюдение важнее).
    private void MarkEntry(string? key, DateTimeOffset until, FallbackErrorClass reason)
    {
        if (string.IsNullOrWhiteSpace(key)) return;
        _entries.AddOrUpdate(key, (until, reason), (_, prev) => prev.Until > until ? prev : (until, reason));
    }

    private void MarkUntil(string? key, int minutes, FallbackErrorClass reason)
    {
        if (string.IsNullOrWhiteSpace(key)) return;
        MarkEntry(key, _time.GetUtcNow().AddMinutes(minutes), reason);
    }

    // Снять кулдаун успешной попыткой на этом провайдере (ADR-007 §4.3). TTL — это верхняя
    // граница «скорее всего ещё мёртв», а успешный ход — прямой сигнал «уже жив»: без очистки
    // пополенный тариф или поднятий эндпоинт простаивал бы в кулдауне, уводя стартовые подмены
    // на чужие модели. Вызывает ветка успеха по ключу ФАКТИЧЕСКОЙ попытки.
    public void Clear(string? key)
    {
        if (string.IsNullOrWhiteSpace(key)) return;
        _entries.TryRemove(key, out _);
    }

    // true — провайдер в кулдауне (недоступен до T). Источник времени — часы реестра
    // (дефолт — системный UTC), вызывающий их не задаёт: единая точка отсчёта.
    public bool IsUnavailable(string? key) => UnavailableUntil(key) is not null;

    // Дедлайн кулдауна (UTC) либо null, если ключ не в кулдауне (отметки нет или уже истекла).
    // Публичный — чтобы тесты проверяли TTL напрямую, а не только сам факт IsUnavailable:
    // иначе регрессия «схлопнуть QuotaCooldownMinutes обратно в CooldownMinutes» осталась бы
    // зелёной (IsUnavailable true в обоих случаях, разница в минутах невидна).
    public DateTimeOffset? UnavailableUntil(string? key)
    {
        if (string.IsNullOrWhiteSpace(key)) return null;
        if (!_entries.TryGetValue(key, out var e)) return null;
        if (e.Until <= _time.GetUtcNow()) return null;
        return e.Until;
    }

    // Причина кулдауна wire-именем класса — для Reason стартовой подмены. null, если ключ
    // не в кулдауне: вызывающий подставляет свой дефолт.
    public string? UnavailableReason(string? key)
    {
        if (string.IsNullOrWhiteSpace(key)) return null;
        if (!_entries.TryGetValue(key, out var e)) return null;
        if (e.Until <= _time.GetUtcNow()) return null;
        return TurnErrorClassifier.WireName(e.Reason);
    }
}
