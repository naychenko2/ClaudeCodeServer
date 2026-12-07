using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Onboarding;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace ClaudeHomeServer.Controllers;

/// <summary>
/// Выход из баннера знакомства проекта (D2, разрез онбординга): отказ и возврат.
/// Проверка-и-запись — под <see cref="ProjectIntroLocks.For"/> по id проекта: устаревшее
/// состояние отвечает 409 по ТЕКУЩЕМУ состоянию, повторный отказ/возврат — 409.
/// </summary>
[ProjectCapability(ProjectCapabilityArea.Platform, ProjectKey = "id")]
[ProjectScope(Key = "id", Right = ProjectRight.Configure)]
[ApiController]
[Authorize]
[Route("api/projects/{id}/intro")]
public class ProjectIntroController(ProjectManager projects) : ControllerBase
{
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