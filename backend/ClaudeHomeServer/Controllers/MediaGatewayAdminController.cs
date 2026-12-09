using ClaudeHomeServer.Services.MediaGateway;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace ClaudeHomeServer.Controllers;

/// <summary>
/// Управление ключами инсталляции медиа-шлюза: список, выпуск (ключ возвращается ОДИН раз —
/// на диске только SHA-256 хеш), отзыв, правка лимитов.
///
/// Только JWT + роль admin: схема MediaGatewayKey в политиках этого контроллера отсутствует —
/// ключ шлюза админ-ручки не открывает (периметр дефолтный, JwtBearer).
/// </summary>
[ApiController]
[Route("api/admin/media-gateway")]
[Authorize(Roles = "admin")]
public class MediaGatewayAdminController(InstallationStore store) : ControllerBase
{
    public sealed record IssueRequest(string? Name);

    // Частичная правка: null-поле оставляет нынешнее значение
    public sealed record LimitsRequest(int? MaxRequestsPerMinute, int? MaxConcurrentRequests);

    [HttpGet("installations")]
    public IActionResult List() => Ok(store.Snapshot().Select(Describe).ToList());

    [HttpPost("installations")]
    public IActionResult Issue([FromBody] IssueRequest? req)
    {
        try
        {
            var (installation, key) = store.Issue(req?.Name);
            // Ключ показывается ровно один раз: повторить его нечем — хеш необратим
            return Ok(new { installation = Describe(installation), key });
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(new { error = ex.Message });
        }
    }

    [HttpPost("installations/{id}/revoke")]
    public IActionResult Revoke(string id)
    {
        if (!store.Revoke(id))
            return NotFound(new { error = $"Инсталляция «{id}» не найдена" });
        return Ok(new { ok = true });
    }

    [HttpPut("installations/{id}/limits")]
    public IActionResult SetLimits(string id, [FromBody] LimitsRequest? req)
    {
        var current = store.Snapshot().FirstOrDefault(i => i.Id == id);
        if (current is null)
            return NotFound(new { error = $"Инсталляция «{id}» не найдена" });

        var maxPerMinute = req?.MaxRequestsPerMinute ?? current.Limits.MaxRequestsPerMinute;
        var maxConcurrent = req?.MaxConcurrentRequests ?? current.Limits.MaxConcurrentRequests;
        if (maxPerMinute < 1 || maxConcurrent < 1)
            return BadRequest(new { error = "Лимиты должны быть не меньше 1" });
        if (maxPerMinute > 100_000 || maxConcurrent > 1_000)
            return BadRequest(new { error = "Лимиты слишком велики: не более 100000 запросов/мин и 1000 одновременных" });

        var updated = store.UpdateLimits(id, new InstallationLimits
        {
            MaxRequestsPerMinute = maxPerMinute,
            MaxConcurrentRequests = maxConcurrent,
        });
        return Ok(Describe(updated!));
    }

    private static object Describe(Installation i) => new
    {
        id = i.Id,
        name = i.Name,
        createdAt = i.CreatedAt,
        revokedAt = i.RevokedAt,
        revoked = i.Revoked,
        limits = new
        {
            maxRequestsPerMinute = i.Limits.MaxRequestsPerMinute,
            maxConcurrentRequests = i.Limits.MaxConcurrentRequests,
        },
    };
}