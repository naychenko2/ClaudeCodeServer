using ClaudeHomeServer.Services.ImageEditor;
using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Services.MediaGateway;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace ClaudeHomeServer.Controllers;

/// <summary>
/// Управление ключами инсталляции медиа-шлюза: список, выпуск (ключ возвращается ОДИН раз —
/// на диске только SHA-256 хеш), отзыв, удаление отозванных записей, правка лимитов.
///
/// Только JWT + роль admin: схема MediaGatewayKey в политиках этого контроллера отсутствует —
/// ключ шлюза админ-ручки не открывает (периметр дефолтный, JwtBearer).
/// </summary>
[ApiController]
[Route("api/admin/media-gateway")]
[Authorize(Roles = "admin")]
public class MediaGatewayAdminController(
    InstallationStore store, MediaGatewayUsageService usage, IServiceProvider services) : ControllerBase
{
    // Потолки лимитов — одни и на выпуск, и на PUT
    private const int MaxRequestsPerMinuteCeiling = 100_000;
    private const int MaxConcurrentCeiling = 1_000;

    // MaxRequestsPerMinute — лимит частоты задаётся атомарно при выпуске (§Д3, решение 16):
    // null — дефолт InstallationLimits.DefaultMaxRequestsPerMinute, отдельного PUT не требуется
    public sealed record IssueRequest(string? Name, int? MaxRequestsPerMinute);

    // Частичная правка: null-поле оставляет нынешнее значение. AllowedKinds — набор типов
    // моделей ключа (§Д2); null — не менять, [] — не разрешено ничего
    public sealed record LimitsRequest(
        int? MaxRequestsPerMinute, int? MaxConcurrentRequests, IReadOnlyList<string>? AllowedKinds);

    // Список с статистикой по каждому ключу (§Д2): счётчики из журнала истории медиа.
    // Один проход по журналу на всю выдачу; секретов в ответе нет (только хеш на диске).
    // М2б: вместе со списком — stand, нагрузка стенда за сутки (только измерение, без лимитов)
    [HttpGet("installations")]
    public IActionResult List()
    {
        var installations = store.Snapshot();
        var usageById = usage.DescribeAll(installations.Select(i => i.Id));
        return Ok(new
        {
            installations = installations
                .Select(i => Describe(i, usageById.GetValueOrDefault(i.Id) ?? MediaGatewayUsage.Empty))
                .ToList(),
            stand = usage.DescribeStand(),
            // Какие виды медиа шлюз РЕАЛЬНО исполняет в этом процессе (v1 — image, v2 — video
            // и audio): админка показывает их отдельно от разрешённых ключу limits.allowedKinds.
            // Фактическая доступность, а не «что собрано»: подсистема images отключена или шов
            // не зарегистрирован — типа в списке нет (замечание ревью М3)
            servedKinds = ServedKinds(),
        });
    }

    // Виды медиа, у которых шов зарегистрирован в этом процессе. Порядок фиксирован (image,
    // video, audio), чтобы ответ админки был стабилен
    private IReadOnlyList<string> ServedKinds()
    {
        var kinds = new List<string>(3);
        if (services.GetService<ILocalImageMedia>() is not null)
            kinds.Add(MediaGatewayProtocol.MediaTypeImage);
        if (services.GetService<ILocalVideoMedia>() is not null)
            kinds.Add(MediaGatewayProtocol.MediaTypeVideo);
        if (services.GetService<ILocalAudioMedia>() is not null)
            kinds.Add(MediaGatewayProtocol.MediaTypeAudio);
        return kinds;
    }

    [HttpPost("installations")]
    public IActionResult Issue([FromBody] IssueRequest? req)
    {
        // Границы те же, что у PUT лимитов, и проверка ДО записи: отвергнутый лимит не
        // создаёт инсталляцию вовсе (иначе фронт получил бы ключ с чужим лимитом)
        if (req?.MaxRequestsPerMinute is { } maxPerMinute && (maxPerMinute < 1 || maxPerMinute > MaxRequestsPerMinuteCeiling))
            return BadRequest(new { error = $"Лимит частоты должен быть в пределах 1..{MaxRequestsPerMinuteCeiling} запросов/мин" });

        try
        {
            var (installation, key) = store.Issue(req?.Name, req?.MaxRequestsPerMinute);
            // Ключ показывается ровно один раз: повторить его нечем — хеш необратим
            return Ok(new { installation = Describe(installation, MediaGatewayUsage.Empty), key });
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

    // Удаление отозванной записи (чистка временных заглушек без правки файла и рестарта
    // стора): живую не удаляем — сначала отзыв. Изменение идёт через стор, поэтому запись
    // исчезает из списка сразу и на диске
    [HttpDelete("installations/{id}")]
    public IActionResult Delete(string id)
    {
        var result = store.Delete(id);
        return result switch
        {
            InstallationStore.InstallationDeletion.NotFound => NotFound(new { error = $"Инсталляция «{id}» не найдена" }),
            InstallationStore.InstallationDeletion.NotRevoked => BadRequest(new { error = "Сначала отзовите ключ" }),
            _ => NoContent(),
        };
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
        if (maxPerMinute > MaxRequestsPerMinuteCeiling || maxConcurrent > MaxConcurrentCeiling)
            return BadRequest(new { error = $"Лимиты слишком велики: не более {MaxRequestsPerMinuteCeiling} запросов/мин и {MaxConcurrentCeiling} одновременных" });

        // Типы моделей: null — оставить нынешний набор; неизвестное значение — 400, дубли
        // схлопываются, пустой список допустим (ключ не может ни одного типа)
        List<string> allowedKinds;
        if (req?.AllowedKinds is null)
        {
            allowedKinds = [.. current.Limits.AllowedKinds ?? []];
        }
        else
        {
            allowedKinds = [];
            foreach (var raw in req.AllowedKinds)
            {
                var kind = (raw ?? "").Trim().ToLowerInvariant();
                if (!InstallationLimits.KnownKinds.Contains(kind))
                    return BadRequest(new { error = $"Неизвестный тип модели «{raw}»: допустимы image, video, audio" });
                if (!allowedKinds.Contains(kind)) allowedKinds.Add(kind);
            }
        }

        var updated = store.UpdateLimits(id, new InstallationLimits
        {
            MaxRequestsPerMinute = maxPerMinute,
            MaxConcurrentRequests = maxConcurrent,
            AllowedKinds = allowedKinds,
        });
        var usageById = usage.DescribeAll([id]);
        return Ok(Describe(updated!, usageById.GetValueOrDefault(id) ?? MediaGatewayUsage.Empty));
    }

    private static object Describe(Installation i, MediaGatewayUsage usage) => new
    {
        id = i.Id,
        name = i.Name,
        // Метка ключа «mgw_<id8>» — то, чем ключ показывается в списке; секрета в ней нет.
        // null — ключ выдан до §Д2, метки у него не было
        prefix = i.Prefix,
        createdAt = i.CreatedAt,
        revokedAt = i.RevokedAt,
        revoked = i.Revoked,
        limits = new
        {
            maxRequestsPerMinute = i.Limits.MaxRequestsPerMinute,
            maxConcurrentRequests = i.Limits.MaxConcurrentRequests,
            allowedKinds = i.Limits.AllowedKinds ?? [],
        },
        // Статистика ключа (§Д2): «всего» и «за сутки» по типам, среднее время, последнее
        // использование. Источник — журнал истории медиа, окно журнала — 7 дней
        usage = new
        {
            totalRuns = usage.TotalRuns,
            runsLast24Hours = usage.RunsLast24Hours,
            runsByKind = usage.RunsByKind,
            runsLast24HoursByKind = usage.RunsLast24HoursByKind,
            // М2б: GPU-секунды прогонов ключа за 24 ч по виду
            gpuSecondsLast24HoursByKind = usage.GpuSecondsLast24HoursByKind,
            averageRunSeconds = usage.AverageRunSeconds,
            lastUsedAt = usage.LastUsedAt,
        },
    };
}
