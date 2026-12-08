using ClaudeHomeServer.Services.MediaGateway;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace ClaudeHomeServer.Controllers;

/// <summary>
/// Первая ручка медиа-шлюза — проба живости за ключом инсталляции. Схема названа явно:
/// пользовательский JWT (дефолтный JwtBearer) её НЕ открывает — 401; открывает только
/// <c>Authorization: MediaKey &lt;ключ&gt;</c> при включённом MediaGateway:Enabled.
/// </summary>
[ApiController]
[Route("api/media-gw/v1")]
public class MediaGatewayHealthController : ControllerBase
{
    [HttpGet("health")]
    [Authorize(AuthenticationSchemes = MediaGatewayKeyHandler.SchemeName)]
    public IActionResult Health() => Ok(new { status = "ok" });
}