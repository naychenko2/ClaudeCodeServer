using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Core.Telemetry;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Onboarding;

namespace ClaudeHomeServer.Controllers;

/// <summary>
/// Применение пресета каркаса к проекту (знакомство v2, п.3 плана). Единственная дверь:
/// тело строго { presetKey }, никаких путей и имён папок снаружи — состав лежит в
/// PresetCatalog и пишется через ProjectPresetService.
/// </summary>
[ProjectCapability(ProjectCapabilityArea.Platform, ProjectKey = "id")]
[ProjectScope(Key = "id", Right = ProjectRight.Write)]
[ApiController]
[Authorize]
[Route("api/projects/{id}/preset")]
public class ProjectPresetsController(ProjectManager projects, ProjectPresetService presets)
    : ControllerBase
{
    // Доступ к проекту проверил [ProjectScope] (чужой — 404, а не 403: существование не подтверждаем)
    private Project? Scoped(string id) => projects.GetById(id);

    // Применить пресет ({ presetKey: "<ключ каталога>" }) или зафиксировать отказ
    // ({ presetKey: "none" }). Идемпотентность: PresetKey != "pending" → 409 —
    // действует и на применение, и на отказ, и на проекты, созданные до фичи (null).
    // Проверка-и-запись — под ProjectIntroLocks (гонка параллельных /preset).
    // FileBound снят с метода (D2): отказ "none" не ходит на диск и обязан работать у
    // локального проекта (его файлы на устройстве); раскладкой папок правит только
    // ветка реального пресета — она проверяет FileBound в теле (отказ — 409 local_project).
    [HttpPost]
    public async Task<IActionResult> Apply(string id, [FromBody] ApplyPresetRequest req)
    {
        if (Scoped(id) is null) return NotFound();

        var key = (req.PresetKey ?? "").Trim();
        if (key.Length == 0)
            return BadRequest(new { error = "Пустой presetKey" });

        var gate = ProjectIntroLocks.For(id);
        await gate.WaitAsync(HttpContext.RequestAborted);
        try
        {
            // Перечитываем под замком: параллельный запрос мог уже применить каркас
            if (projects.GetById(id) is not { } current) return NotFound();
            if (current.PresetKey != ProjectPreset.Pending)
                return Conflict(new
                {
                    error = "Каркас для этого проекта уже применён, отклонён или проект создан до фичи",
                });

            // Отказ — не пресет: зарезервированное значение, валидацию каталога не проходит.
            // На диск не ходит — FileBound не проверяется
            if (key == ProjectPreset.None)
            {
                projects.SetPresetKey(id, ProjectPreset.None);
                ServerMetrics.RecordPresetApplied(ProjectPreset.None);
                return Ok(new PresetApplyResult([], []));
            }

            // Реальный пресет раскладывает папки и файлы в папку проекта — только серверная
            // группа FileBound (у локального проекта файлы на устройстве)
            if (ProjectCapabilityGuard.Refusal(current, ProjectCapabilityArea.FileBound) is { } refusal)
                return ProjectCapabilityGuard.Denied(refusal);

            var preset = PresetCatalog.Find(key);
            if (preset is null)
                return BadRequest(new { error = $"Неизвестный пресет: {key}" });

            var report = presets.Apply(current, preset);
            ServerMetrics.RecordPresetApplied(preset.Key);
            return Ok(report);
        }
        finally
        {
            gate.Release();
        }
    }
}

public record ApplyPresetRequest(string? PresetKey);
