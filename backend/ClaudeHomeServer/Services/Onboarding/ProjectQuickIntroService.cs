using ClaudeHomeServer.Core.Telemetry;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Composition;
using Microsoft.AspNetCore.Mvc;

namespace ClaudeHomeServer.Services;

// Итог быстрого прохода: руководитель проекта + отчёт о каркасе (null — каркас не применялся:
// отказ, неприменим или уже решён раньше). Фронт рисует по нему строку-итог (макет
// docs/mockups/onboarding-quick-pass-proposal.md).
public record QuickIntroResult(string LeadPersonaId, PresetApplyResult? Preset);

/// <summary>
/// Быстрый проход знакомства проекта «под ключ» (Б3, вариант В2 разреза онбординга): руководитель
/// и каркас одним кликом человека, БЕЗ вызова модели и без генерации аватара. Три законных финала
/// знакомства: подробный (интервью), быстрый (здесь) и отказ (Б1 /intro/decline).
///
/// Namespace — спинка (<c>ClaudeHomeServer.Services</c>), а не вертикаль <c>Services.Onboarding</c>:
/// сторож границ (SubsystemBoundaryTests) разрешает Onboarding-вертикали только BCL/Models/Core,
/// а сервису нужны PersonaManager/ProjectManager/ProjectPresetService/PersonasCrudService из корня
/// Services — так же живут DefaultAssistantProvisioner и PersonasCrudService. Папка Services/Onboarding/
/// — только физическое размещение рядом с ProjectIntroLocks.
///
/// Все записи — ПОД замком <see cref="Services.Onboarding.ProjectIntroLocks.For"/> вызывающей
/// стороны (контроллер берёт его на всё действие): сервис замок сам не берёт и полагается на
/// взаимоисключение контроллера. Порядок записи идемпотентен — повтор после сбоя добирает
/// недостающее (шаг 5, IntroCompletedVia, пишется последним: до него повтор проходит, после — 409).
/// </summary>
public sealed class ProjectQuickIntroService(
    PersonaManager personas,
    ProjectManager projects,
    ProjectPresetService presets,
    PersonasCrudService crud,
    PersonaBindingsService bindings,
    SessionManager sessions,
    ISessionBroadcaster broadcaster,
    ILogger<ProjectQuickIntroService> log)
{
    // Шаблон персоны-руководителя (статический, без LLM и без аватара) — макет
    // onboarding-quick-pass-proposal.md §«Что создаётся при быстром проходе». Инициалы «РП»
    // фронт выводит из имени сам (как у любой персоны без аватара).
    private const string LeadName = "Руководитель проекта";
    private const string LeadRole = "Ведёт задачи и чаты проекта";
    private const string LeadColor = "orange";

    // Системная строка в ленту живой сессии интервью (макет: «Системная строка в чате
    // интервью»). Рендерится плашкой-разделителем (StoredUserMessage.StaffNote), не пузырём.
    private const string QuickIntroSystemLine = "Знакомство завершено быстрым проходом.";

    // MVC-хелперы с именами ControllerBase: сервис — не контроллер (тот же приём, что в
    // PersonasCrudService), тела ответов обязаны оставаться копией форм контроллеров.
    private static ObjectResult BadRequest(object value) => new BadRequestObjectResult(value);
    private static ObjectResult Conflict(object value) => new ConflictObjectResult(value);
    private static NotFoundResult NotFound() => new();
    private static ObjectResult StatusCode(int statusCode, object value) =>
        new ObjectResult(value) { StatusCode = statusCode };
    private static OkObjectResult Ok(object value) => new OkObjectResult(value);

    // tenantId — ключ хранилищ проектного действия: арендатор проекта (Project.OwnerId),
    // пришедший из RequestScope ([ProjectScope] в контроллере), а не id вызывающего. В общем
    // проекте персона-руководитель и её профиль принадлежат владельцу, а не редактору.
    public async Task<IActionResult> QuickAsync(string projectId, string tenantId,
        string? leadPersonaId, string? presetKey, CancellationToken ct)
    {
        // Перечитываем под замком вызывающей стороны: параллельный start/preset/decline мог
        // сменить состояние с момента проверки доступа контроллером.
        var project = projects.GetById(projectId);
        if (project is null) return NotFound();

        // 409: знакомство уже завершено быстрым проходом (ярлык стора IntroState=done) или
        // отклонено (declined, Б1). Читаем ЯРЛЫК стора, а не производный DTO introState:
        // производный «done» (есть руководитель И каркас не в pending) появляется уже после
        // шага 3, а шаг 5 (IntroCompletedVia) ещё не записан — 409 по нему сломал бы
        // идемпотентность «повтор добирает недостающее».
        if (project.IntroState is ProjectIntroState.Done or ProjectIntroState.Declined)
            return Conflict(new { error = "Знакомство проекта уже завершено или отклонено" });

        // Шаг 1: руководитель — существующий, выбранный из команды или новый из шаблона.
        // leaderError is null ⇒ leader не null (все успешные ветки ResolveLeader отдают персону);
        // проверка по leader покрывает и null-ветку на случай расхождения.
        var (leader, leaderError) = ResolveLeader(project, tenantId, leadPersonaId);
        if (leader is null) return leaderError ?? NotFound();

        // Шаг 2: назначить руководителем (MakeDefault) + personas_changed default. Повторный
        // вызов с тем же руководителем — без записи и без события (идемпотентность).
        if (project.DefaultPersonaId != leader.Id)
        {
            projects.SetDefaultPersona(projectId, leader.Id);
            await BroadcastDefaultAsync(leader, tenantId);
        }

        // Шаг 3: каркас — только ProjectPresetService.Apply; отказ/неприменим → none;
        // неизвестный ключ → 400; сбой применения → 502 preset_failed с leadPersonaId.
        var (presetReport, presetError) = ApplyPreset(project, presetKey, leader.Id);
        if (presetError is not null) return presetError;

        // Шаг 4: финализация — общий метод Б2 (чистит OnboardingSessionId, шлёт
        // onboarding_completed) + системная строка в ленту живой сессии интервью.
        await FinalizeAsync(project, tenantId, leader);

        // Шаг 5 — ПОСЛЕДНИМ: IntroState=done + IntroCompletedVia="quick". До этой записи
        // повтор добирает недостающее, после — 409 (см. проверку выше).
        projects.SetIntroCompleted(projectId, "quick");

        return Ok(new QuickIntroResult(leader.Id, presetReport));
    }

    // Руководитель: существующий (сирота — удалённая персона — считается отсутствующим),
    // иначе выбранный из команды проекта (leadPersonaId), иначе новый из статического шаблона.
    // Права существующей персоне НЕ повышаются (досев — только созданной здесь, как в интервью).
    private (Persona? Leader, IActionResult? Error) ResolveLeader(Project project, string tenantId,
        string? leadPersonaId)
    {
        // Сирота (персона удалена в обход проверки преемника) → null: как отсутствие руководителя.
        // Владелец руководителя — владелец проекта (тот же резолв, что в DTO ProjectsController).
        var existing = project.DefaultPersonaId is { } dpid
            ? personas.Get(dpid, project.OwnerId ?? tenantId)
            : null;
        if (existing is not null) return (existing, null);

        // Выбрать из команды проекта: не из команды → 400 (как make-default из обычного чата).
        if (leadPersonaId is { Length: > 0 } chosenId)
        {
            var chosen = personas.Get(chosenId, tenantId);
            if (chosen is null || !PersonaZone.IsProjectTeam(chosen, project.Id))
                return (null, BadRequest(new
                {
                    error = "Руководителем можно назначить только персону команды этого проекта",
                }));
            return (chosen, null);
        }

        // Новая ПРОЕКТНАЯ персона из шаблона: без LLM, без аватара. Профиль — как у созданной
        // в онбординге (Coordinator + Full + привязки manage/tasks/notes + дефолты проекта).
        var created = personas.Create(
            tenantId,
            LeadName,
            role: LeadRole,
            description: null,
            systemPrompt: null,
            model: null,
            effort: null,
            scope: PersonaScope.Project,
            projectId: project.Id,
            color: LeadColor,
            greeting: null,
            memoryEnabled: true,
            access: PersonaAccess.Full,
            specialty: PersonaSpecialty.Coordinator);
        created = bindings.SeedDefaultPersonaProfile(tenantId, created);
        return (created, null);
    }

    // Каркас: ключ → только ProjectPresetService.Apply (идемпотентен, skip-if-exists, PresetKey
    // последним); "none" или каркас неприменим (локальный/проект-предмет — единственная точка Б1
    // ProjectCapabilities.InitialPresetKey) → none; неизвестный ключ → 400; сбой → 502 preset_failed.
    private (PresetApplyResult? Report, IActionResult? Error) ApplyPreset(Project project,
        string? presetKey, string leadPersonaId)
    {
        // Каркас уже решён (none или конкретный ключ) — повтор после сбоя между шагом 3 и шагом 5:
        // не трогаем диск и не дублируем метрику. PresetKey пишется Apply ПОСЛЕДНИМ, поэтому
        // решённый ключ означает, что применение уже завершилось.
        if (project.PresetKey is not null and not ProjectPreset.Pending)
            return (null, null);

        var key = (presetKey ?? "").Trim();

        // Отказ человека или каркас неприменим этому проекту (локальный: файлы на устройстве,
        // проект-предмет: свой состав папок) → фиксируем none. На диск не ходим.
        if (key == ProjectPreset.None
            || ProjectCapabilities.InitialPresetKey(project) == ProjectPreset.None)
        {
            projects.SetPresetKey(project.Id, ProjectPreset.None);
            ServerMetrics.RecordPresetApplied(ProjectPreset.None);
            return (null, null);
        }

        var preset = PresetCatalog.Find(key);
        if (preset is null)
            return (null, BadRequest(new { error = $"Неизвестный пресет: {key}" }));

        // Apply честен по последствиям (созданное/пропущенное), но файловая система и .docs общей
        // транзакции не имеют — неожиданное исключение здесь = сбой каркаса. Руководитель к этому
        // моменту уже создан: 502 несёт leadPersonaId, чтобы фронт показал «повторите, существующее
        // не задвоит» (макет: «Ошибка каркаса»).
        try
        {
            var report = presets.Apply(project, preset);
            ServerMetrics.RecordPresetApplied(preset.Key);
            return (report, null);
        }
        catch (Exception ex)
        {
            log.LogError(ex, "Быстрый проход: сбой каркаса проекта {ProjectId}", project.Id);
            return (null, StatusCode(502, new
            {
                error = "Не удалось разложить папки. Повторите — существующее не задвоит.",
                code = "preset_failed",
                leadPersonaId,
            }));
        }
    }

    // Финализация: системная строка в ленту живой сессии интервью + общий метод Б2
    // (PersonasCrudService.FinalizeOnboardingAsync — чистит OnboardingSessionId, шлёт
    // onboarding_completed, пишет метрику). Метрика ccs.intro.completed пишется ровно один раз:
    // её записывает финализация (для нефинализированной сессии) либо сам быстрый проход
    // (сессии нет / она уже финализирована — добираем метрику здесь).
    private async Task FinalizeAsync(Project project, string tenantId, Persona leader)
    {
        var onboarding = project.OnboardingSessionId is { } sid
            ? sessions.GetOwned(sid, tenantId)
            : null;

        // Системная строка — только в ЖИВУЮ сессию (AppendStoredAsync пишет в ленту и вещает;
        // сессия из стора живая по построению GetOwned). Удалённую/мёртвую сессию не трогаем.
        if (onboarding is not null)
        {
            await sessions.AppendStoredAsync(onboarding.Id,
                new StoredUserMessage(QuickIntroSystemLine, staffNote: QuickIntroSystemLine),
                new UserMessageMessage(QuickIntroSystemLine, null, null, false,
                    StaffNote: QuickIntroSystemLine));
        }

        var metricRecorded = false;
        if (onboarding is { OnboardingFinalized: false })
        {
            // Единая точка финализации (Б2): флаг OnboardingFinalized, очистка ссылки, событие
            // onboarding_completed, метрика via=quick. Досев профиля здесь не повторится:
            // онбординг-сессия не знала про быструю персону (OnboardingCreatedPersonaId не тот).
            await crud.FinalizeOnboardingAsync(tenantId, onboarding, leader, via: "quick");
            metricRecorded = true;
        }

        // Ссылку чистим, если она ещё жива: финализация снимает её для нефинализированной сессии,
        // а для уже финализированной (застрявшие данные) или мёртвой — снимаем вручную. Проект мог
        // быть удалён — чистить нечего.
        if (projects.GetById(project.Id) is { OnboardingSessionId: not null })
            projects.SetOnboardingSession(project.Id, null);

        if (!metricRecorded)
            ServerMetrics.RecordIntroCompleted("quick");
    }

    // Событие personas_changed default: проектная персона — в группу проекта И владельцу
    // (И-8, W3-B6), как в PersonasCrudService.Broadcast. Вкладки владельца вне проекта подписаны
    // только на свою группу, поэтому ToOwner отдельный.
    private async Task BroadcastDefaultAsync(Persona leader, string tenantId)
    {
        var message = new PersonasChangedMessage("default", leader.Id);
        if (PersonaZone.IsProjectPersona(leader) && !string.IsNullOrEmpty(leader.ProjectId))
        {
            await broadcaster.ToProject(leader.ProjectId!, message);
            await broadcaster.ToOwner(tenantId, message);
            return;
        }
        await broadcaster.ToOwner(tenantId, message);
    }
}
