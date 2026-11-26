using System.Text.RegularExpressions;

namespace ClaudeHomeServer.Services.Llm;

// Семейство моделей родного Claude — единственный источник правды о том, какие модели Claude
// мы знаем. Храним ТОЛЬКО семейство (opus/fable/sonnet/haiku): версию CLI выбирает сам по
// алиасу (opus → последняя Opus), окно 1M дописывает сервер при сборке --model
// (ClaudeSubscriptionPool.LaunchModel). Номер версии или суффикс [1m] в сохранённом значении
// прибивает чат к устаревшей модели — каталог CLI отдаёт часть пунктов версионными id.
//
// Supports1M — «запускать семейство с окном [1m], если подписка тянет», а не «модель умеет
// 1M»: сервер дописывает суффикс [1m] при запуске (ClaudeSubscriptionPool.LaunchModel), если
// флаг true и подписка хода тянет окно.
//
// Окно 1M объявлено у opus-5-5, fable-5-1, sonnet-5 (реестр моделей CLI 2.1.283, window 1e6);
// вышедшая 2026-11-09 fable-5-2 — тоже 1M по докам Anthropic.
//
// Для haiku флаг false, хотя claude-haiku-5-5 (куда ведёт алиас haiku с CLI 2.1.2xx) умеет
// 1M: окно не включаем — тариф Haiku 5.5 ×5 за промпт свыше 100K, порог автокомпакта
// (CLAUDE_CODE_MAX_CONTEXT_TOKENS) держим 200K.
public sealed record ClaudeModelFamily(string Alias, string DisplayName, bool Supports1M)
{
    public const string WindowSuffix = "[1m]";

    // DisplayName — человеческий тир, а не имя семейства (решение Андрея 26.11.2026:
    // в компоузере единый вид имён у всех провайдеров — Ультра/Сильная/Универсальная/Лёгкая).
    // Порядок списка — по убыванию мощности, так пункты и стоят в выборе моделей.
    // Alias менять нельзя: он уходит в CLI и хранится в чатах.
    public static readonly IReadOnlyList<ClaudeModelFamily> All =
    [
        new("fable", "Ультра", Supports1M: true),
        new("opus", "Сильная", Supports1M: true),
        new("sonnet", "Универсальная", Supports1M: true),
        new("haiku", "Лёгкая", Supports1M: false),
    ];

    // Алиас с окном: «opus[1m]».
    public string WindowAlias => Alias + WindowSuffix;

    // Техническое имя семейства («Opus») — для подписи версии («Opus 5.5») и логов:
    // DisplayName теперь человеческий тир («Сильная»), и без этого пользователь потерял бы,
    // какая именно модель реально стоит под пунктом.
    public string FamilyName => char.ToUpperInvariant(Alias[0]) + Alias[1..];

    // Полный id Anthropic: claude-opus-4-8, claude-3-5-sonnet-20241022, claude-fable-5-1[1m].
    private static readonly Regex FullId = new(
        @"^claude-(?:\d+-)*(?<family>[a-z]+)(?:-[\w.-]*)?(?:\[1m\])?$",
        RegexOptions.IgnoreCase | RegexOptions.Compiled | RegexOptions.CultureInvariant);

    // Голый алиас семейства («opus»), без суффикса окна.
    public static ClaudeModelFamily? FromAlias(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        var v = value.Trim();
        return All.FirstOrDefault(f => f.Alias.Equals(v, StringComparison.OrdinalIgnoreCase));
    }

    // Алиас семейства с окном или без («opus», «opus[1m]»).
    public static ClaudeModelFamily? FromAliasOrWindowAlias(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        var v = value.Trim();
        if (v.EndsWith(WindowSuffix, StringComparison.OrdinalIgnoreCase)) v = v[..^WindowSuffix.Length];
        return FromAlias(v);
    }

    // Семейство по любой форме id: алиас, алиас с окном, полный id claude-* с версией и окном.
    // null — не модель Claude известного семейства (default, сторонний id, claude-mythos-*).
    public static ClaudeModelFamily? Resolve(string? value)
    {
        if (FromAliasOrWindowAlias(value) is { } byAlias) return byAlias;
        if (string.IsNullOrWhiteSpace(value)) return null;
        var match = FullId.Match(value.Trim());
        return match.Success ? FromAlias(match.Groups["family"].Value) : null;
    }

    // Свести значение модели к семейству. Идемпотентна; пусто, default и всё, что не узнано
    // как семейство Claude, возвращается как есть. Сторонний провайдер, объявивший id вида
    // claude-*, этой функции не виден — на записи зови LlmProviderRegistry.CanonicalizeModel,
    // он сперва спрашивает ResolveByModel.
    public static string? Canonicalize(string? value) =>
        Resolve(value) is { } family ? family.Alias : value;
}
