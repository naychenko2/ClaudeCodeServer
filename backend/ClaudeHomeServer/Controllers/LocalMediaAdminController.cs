using ClaudeHomeServer.Services.Images.LocalMedia;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace ClaudeHomeServer.Controllers;

/// <summary>
/// Админ-ручки режима поставщика картинок площадки (ADR-043): проверка связи с медиа-шлюзом
/// кнопкой и просмотр настроек. Только JWT + роль admin — как у MediaGatewayAdminController.
///
/// Настройки отдают режим и адрес шлюза; ключ инсталляции — только в маске, сам ключ
/// наружу не выезжает ни здесь, ни в логах тихого клиента.
/// </summary>
[ApiController]
[Route("api/admin/local-media")]
[Authorize(Roles = "admin")]
public class LocalMediaAdminController(LocalMediaProviderSettingsStore settings, MediaGatewayClient gateway)
    : ControllerBase
{
    /// <summary>
    /// Проверка связи: health + capabilities шлюза. Успех — ok:true со списком моделей
    /// и операций; любой отказ — ok:false и причина по-русски (HTTP 200: это не ошибка
    /// запроса админа, а результат проверки).
    /// </summary>
    [HttpPost("check")]
    public async Task<IActionResult> Check(CancellationToken ct)
    {
        var current = settings.Read();
        try
        {
            var health = await gateway.GetHealthAsync(ct);
            var capabilities = await gateway.GetCapabilitiesAsync(ct);
            return Ok(new
            {
                ok = true,
                mode = current.Mode,
                gatewayUrl = current.GatewayUrl,
                version = health.Version,
                models = capabilities.Models,
                ops = capabilities.Ops,
            });
        }
        catch (MediaGatewayException ex)
        {
            return Ok(new { ok = false, mode = current.Mode, gatewayUrl = current.GatewayUrl, reason = ex.Message });
        }
    }

    /// <summary>Настройки режима: режим, адрес шлюза и маска ключа (хвост), не сам ключ.</summary>
    [HttpGet("settings")]
    public IActionResult GetSettings()
    {
        var current = settings.Read();
        var key = settings.ReadKey();
        return Ok(new
        {
            mode = current.Mode,
            gatewayUrl = current.GatewayUrl,
            keyMasked = key is null ? null : "••••" + key[^Math.Min(4, key.Length)..],
        });
    }
}