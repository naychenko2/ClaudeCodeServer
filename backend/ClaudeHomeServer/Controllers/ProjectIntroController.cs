using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Onboarding;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace ClaudeHomeServer.Controllers;

/// <summary>
/// Выход из баннера знакомства проекта (D2, разрез онбординга): отказ, возврат и быстрый
/// проход «под ключ» (Б3). Проверка-и-запись — под <see cref="ProjectIntroLocks.For"/> по id
/// проекта: устаревшее состояние отвечает 409 по ТЕКУЩЕМУ состоянию, повторный отказ/возврат — 409.
/// Право — <see cref="ProjectRight.Configure"/> (классовый атрибут: ключ "id", общее право для
/// decline/restore/quick; методный ProjectScope без Key="id" сломал бы резолв ключа маршрута).
/// </summary>
[ProjectCapability(ProjectCapabilityArea.Platform, ProjectKey = "id")]
[ProjectScope(Key = "id", Right = ProjectRight.Configure)]
[ApiController]
[Authorize]
[Route("api/projects/{id}/intro")]
public class ProjectIntroController(ProjectManager projects, ProjectQuickIntroService quick)
    : ControllerBase
{
    // Быстрый проход знакомства «под ключ» (Б3, вариант В2): руководитель проекта и каркас
    // одним кликом человека, без вызова модели. Тело { leadPersonaId?, presetKey }. Все записи —
    // под ProjectIntroLocks.For(id) (общий с start/preset/decline): два параллельных quick →
    // одна персона, второй 409 (перечитывание под замком в сервисе). Ответ
    // { leadPersonaId, preset: { created, skipped } | null }.
    [HttpPost("quick")]
    public async Task<IActionResult> Quick(string id, [FromBody] QuickIntroRequest req,
        CancellationToken ct)
    {
        // Доступ к проекту проверил [ProjectScope] (чужой — 404, а не 403: существование не
        // подтверждаем). Перечитывание под замком и 409 — в сервисе.
        if (projects.GetById(id) is null) return NotFound();

        var gate = ProjectIntroLocks.For(id);
        await gate.WaitAsync(HttpContext.RequestAborted);
        try
        {
            // Ключ хранилищ — арендатор из RequestScope ([ProjectScope] его заполнил), а не id
            // вызывающего: в общем проекте персона-руководитель и её профиль принадлежат
            // владельцу проекта (сторож ProjectActionCallerKeyGuardTests).
            var tenantId = HttpContext.GetRequestScope().TenantOwnerId;
            return await quick.QuickAsync(id, tenantId, req.LeadPersonaId, req.PresetKey, ct);
        }
        finally
        {
            gate.Release();
        }
    }

    // Снять баннер знакомства: IntroState=declined, незавершённая сессия знакомства чистится
    // (ProjectManager.SetIntroState). Повторный decline → 409.
    [HttpPost("decline")]
    public async Task<IActionResult> Decline(string id)
    {
        // Доступ к проекту проверил [ProjectScope] (чужой — 404, а не 403: существование не подтверждаем)
        if (projects.GetById(id) is null) return NotFound();

        var gate = ProjectIntroLocks.For(id);
        await gate.WaitAsync(HttpContext.RequestAborted);
        try
        {
            // Перечитываем под замком: параллельный restore мог сменить состояние
            if (projects.GetById(id)!.IntroState == ProjectIntroState.Declined)
                return Conflict(new { error = "Знакомство проекта уже отклонено" });
            projects.SetIntroState(id, ProjectIntroState.Declined);
            return Ok(new { introState = ProjectIntroState.Declined });
        }
        finally
        {
            gate.Release();
        }
    }

    // Вернуть баннер: IntroState=null. Не declined → 409.
    [HttpPost("restore")]
    public async Task<IActionResult> Restore(string id)
    {
        if (projects.GetById(id) is null) return NotFound();

        var gate = ProjectIntroLocks.For(id);
        await gate.WaitAsync(HttpContext.RequestAborted);
        try
        {
            if (projects.GetById(id)!.IntroState != ProjectIntroState.Declined)
                return Conflict(new { error = "Знакомство проекта не отклонено" });
            projects.SetIntroState(id, null);
            return Ok(new { introState = (string?)null });
        }
        finally
        {
            gate.Release();
        }
    }
}

// Тело быстрого прохода (Б3): leadPersonaId — выбрать руководителем существующую персону
// команды проекта (иначе создаётся новая из шаблона); presetKey — ключ каркаса из каталога
// или "none" (отказ). Оба необязательны: без leadPersonaId создаётся шаблон, без/пустой
// presetKey трактуется как "none".
public record QuickIntroRequest(string? LeadPersonaId, string? PresetKey);
