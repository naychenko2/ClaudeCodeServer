using System.Diagnostics;
using ClaudeHomeServer.Services.Images.LocalMedia;
using ClaudeHomeServer.Services.Media;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace ClaudeHomeServer.Controllers;

/// <summary>
/// Админ-ручки режима поставщика картинок площадки (ADR-044): проверка связи с медиа-шлюзом
/// кнопкой, просмотр и ЗАПИСЬ настроек (К11). Только JWT + роль admin — как у
/// MediaGatewayAdminController.
///
/// Настройки отдают режим и адрес шлюза; ключ инсталляции — только в маске, сам ключ
/// наружу не выезжает ни здесь, ни в логах тихого клиента. Запись тоже не возвращает ключ:
/// ответ PUT — свежий снимок настроек с маской.
/// </summary>
[ApiController]
[Route("api/admin/local-media")]
[Authorize(Roles = "admin")]
public class LocalMediaAdminController(LocalMediaProviderSettingsStore settings, MediaGatewayClient gateway)
    : ControllerBase
{
    /// <summary>
    /// Проверка связи: health + capabilities шлюза. HTTP-ответ получен — связь есть, время
    /// круга — latencyMs. Готовность движка — отдельный факт (health.Status): шлюз может
    /// ответить при лежащем ComfyUI, и тогда ok:false, engineOnline:false с причиной, а не
    /// ложное «всё хорошо» (§Д2, замечание ревью макетов). Любой отказ связи — ok:false и
    /// причина по-русски (HTTP 200: это результат проверки, а не ошибка запроса админа).
    /// </summary>
    [HttpPost("check")]
    public async Task<IActionResult> Check(CancellationToken ct)
    {
        var current = settings.Read();
        var stopwatch = Stopwatch.StartNew();
        try
        {
            var health = await gateway.GetHealthAsync(ct);
            var capabilities = await gateway.GetCapabilitiesAsync(ct);
            stopwatch.Stop();

            var engineOnline = health.Status == MediaGatewayProtocol.HealthOk;
            return Ok(new
            {
                // ok — общий исход проверки: движок готов. Связь видна по version/models,
                // а engineOnline называет факт явно
                ok = engineOnline,
                engineOnline,
                latencyMs = stopwatch.ElapsedMilliseconds,
                mode = current.Mode,
                gatewayUrl = current.GatewayUrl,
                version = health.Version,
                models = capabilities.Models,
                ops = capabilities.Ops,
                reason = engineOnline ? null : "Шлюз ответил, но движок медиа недоступен",
            });
        }
        catch (MediaGatewayException ex)
        {
            stopwatch.Stop();
            // Лимит частоты — отдельная причина со сроком повтора: связь есть, шлюз жив,
            // а «очередь занята» тут врала (R-Р47, замечание 3)
            return Ok(new
            {
                ok = false,
                engineOnline = false,
                latencyMs = stopwatch.ElapsedMilliseconds,
                mode = current.Mode,
                gatewayUrl = current.GatewayUrl,
                reason = ex.Message,
                retryAfterSeconds = ex.RetryAfterSeconds,
            });
        }
    }

    /// <summary>Настройки режима: режим, адрес шлюза и маска ключа (хвост), не сам ключ.</summary>
    [HttpGet("settings")]
    public IActionResult GetSettings()
    {
        return Ok(SettingsSnapshot());
    }

    /// <summary>
    /// Запись настроек из админки (К11): режим (off|comfy|gateway), адрес шлюза и ключ.
    /// Ключ — с триадой «пустая строка = не менять / непустая = сохранить / clearKey = сбросить»:
    /// фронт не знает текущий ключ, поэтому PUT не обязан его передавать. Валидация ДО записи:
    /// режим — из трёх, адрес — https (http только loopback), gateway без адреса или без ключа
    /// (существующего и переданного) — 400 с понятным текстом; непустой ключ в non-gateway —
    /// 400 (К14: ключ задаётся только в gateway — иначе молчаливый игнор открывал двухшаговый
    /// обход guard'а смены адреса); смена адреса с унаследованным ключом — 400 (ключ не уезжает
    /// новому адресату сам); невалидное на диск не ложится.
    /// </summary>
    [HttpPut("settings")]
    public IActionResult PutSettings([FromBody] UpdateSettingsRequest request)
    {
        var current = settings.Read();
        var currentKey = settings.ReadKey();

        // Режим обязателен: PUT задаёт полный снимок режима и адреса; пусто — не «дефолт»,
        // а ошибка запроса (снисходительный дефолт comfy молча бы переключил поставщика)
        var rawMode = (request.Mode ?? "").Trim().ToLowerInvariant();
        if (rawMode.Length == 0)
            return BadRequest(new { error = "Режим поставщика обязателен: off, comfy или gateway" });

        // Незнакомый режим — 400 с текстом стора (перечисляет допустимые)
        string mode;
        try
        {
            mode = LocalMediaProviderSettings.NormalizeMode(rawMode);
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(new { error = ex.Message });
        }

        // Ключ: противоречие «новый ключ + clearKey» — ошибка запроса, а не выбор за админа
        var rawKey = (request.Key ?? "").Trim();
        if (request.ClearKey && rawKey.Length > 0)
            return BadRequest(new { error = "Нельзя одновременно передать новый ключ и clearKey — выбери одно: либо ключ, либо сброс" });

        // Ключ инсталляции используется только режимом gateway: в non-gateway переданный
        // непустой ключ раньше молча игнорировался — и это создало обход guard'а смены
        // адреса (comfy с новым адресом и переданным, но «неактуальным» ключом → 200,
        // затем gateway с тем же адресом видит «адрес не изменился» и унаследованный ключ,
        // привязанный к ДРУГОМУ адресату). Честный 400 вместо молчаливого игнора закрывает
        // обход: настройка с ключом в non-gateway на диск не ложится, gateway-PUT обязан
        // принести ключ заново — ключ не уходит на адрес, отличный от привязанного
        if (mode != LocalMediaProviderSettings.ModeGateway && rawKey.Length > 0)
            return BadRequest(new
            {
                error = "Ключ инсталляции задаётся только в режиме «gateway»: переключи режим и передай ключ одним запросом или передай пустой ключ",
            });

        // Эффективный ключ: переданный, либо (при clear) null, либо существующий без изменений
        var newKey = rawKey.Length > 0 ? rawKey : request.ClearKey ? null : currentKey;

        // Валидация адреса ДО записи: невалидное на диск не ложится
        var url = (request.GatewayUrl ?? "").Trim();
        try
        {
            LocalMediaProviderSettings.ValidateGatewayUrl(url, mode);
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(new { error = ex.Message });
        }

        // gateway без ключа (ни переданного, ни уже хранимого) — 400 с понятным текстом
        if (mode == LocalMediaProviderSettings.ModeGateway && newKey is null)
            return BadRequest(new { error = "Для режима «gateway» нужен ключ инсталляции: передай ключ или не сбрасывай существующий" });

        // Смена адреса шлюза с унаследованным ключом отправила бы прежний ключ новому
        // адресату (клиент вешает ключ на адрес из того же снимка настроек): ключ не должен
        // покидать контур сам — при смене адреса его передают заново или сбрасывают
        if (!string.Equals(url, current.GatewayUrl, StringComparison.Ordinal) && newKey is not null && rawKey.Length == 0)
            return BadRequest(new
            {
                error = "Адрес шлюза изменился — передай ключ инсталляции заново или сбрось его (clearKey): прежний ключ новому адресату не отправляется",
            });

        // Валидно целиком — пишем. Инвариант «gateway ⇒ ключ есть» держится порядком:
        // в gateway ключ ложится ДО настроек (сбой записи настроек оставит прежний режим,
        // а он gateway-инвариант не ломает); из gateway — наоборот, настройки ДО сброса
        // ключа (сбой сброса оставит ключ при негateway-режиме — это безопасно)
        if (mode == LocalMediaProviderSettings.ModeGateway)
        {
            if (rawKey.Length > 0)
                settings.SaveKey(rawKey);
            settings.Save(new LocalMediaProviderSettings(mode, url));
        }
        else
        {
            settings.Save(new LocalMediaProviderSettings(mode, url));
            if (request.ClearKey)
                settings.ClearKey();
        }

        // Ответ — свежий снимок, как у GET: режим, адрес, маска. Ключ наружу не выезжает
        return Ok(SettingsSnapshot());
    }

    // Свежий снимок настроек (общий для GET и ответа PUT): режим, адрес, маска ключа.
    // Возвращает payload, а не IActionResult: Ok(IActionResult) дважды обёрнул бы ответ
    private object SettingsSnapshot()
    {
        var current = settings.Read();
        var key = settings.ReadKey();
        return new
        {
            mode = current.Mode,
            gatewayUrl = current.GatewayUrl,
            // Хвост ключа наружу только при длине > 4: у короткого ключа «хвост из 4»
            // раскрыл бы его целиком
            keyMasked = key is null ? null : key.Length > 4 ? "••••" + key[^4..] : "••••",
        };
    }

    /// <summary>Тело PUT: режим и адрес обязательны, ключ и сброс — опциональны.</summary>
    public sealed record UpdateSettingsRequest
    {
        public string? Mode { get; init; }
        public string? GatewayUrl { get; init; }

        // Пустая строка или null — «не менять»; непустая — сохранить новый
        public string? Key { get; init; }

        // true — удалить секретный файл: ReadKey снова null
        public bool ClearKey { get; init; }
    }
}