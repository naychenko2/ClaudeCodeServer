using System.Collections.Concurrent;
using System.Text.Json;
using ClaudeHomeServer.Controllers;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Memory;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Personas;
using ClaudeHomeServer.Services.Skills;
using ClaudeHomeServer.Services.Llm;
using Microsoft.AspNetCore.Mvc;

namespace ClaudeHomeServer.Services;

// Оркестрация CRUD персон, вынесенная из PersonasController (ADR-012, фаза 2 волна 2):
// тяжёлые сценарии (создание/правка/удаление/дефолт, AI-команда, подбор привязок,
// аватар, автоматизации) нужны ДВУМ потребителям — REST-контроллеру и http-тулсету
// PersonasToolset — и потому обязаны жить одной копией. Тела перенесены из контроллера
// дословно: UserId → параметр userId, заголовок X-Caller-Session-Id → callerSessionId,
// HttpContext.RequestAborted → ct; статусы и тексты ответов прежние байт-в-байт —
// на этих путях стоят тесты контроллера. MVC-гейт [DenyOnDelegatedTurn] НЕ переносится:
// он остаётся атрибутом на REST-экшенах, а http-тулсет зовёт DelegatedTurnGate сам.
public sealed class PersonasCrudService(
    PersonaManager personas,
    ProjectManager projects,
    SessionManager sessions,
    UserStore users,
    PersonaMemoryService memory,
    PersonaBindingsService bindings,
    SkillsService skills,
    Services.Llm.OneShotClaudeRunner oneShot,
    Services.Llm.ICheapTextRunner cheap,
    SpecialtyTemplatesService specialtyTemplates,
    SpecialtySettingsStore specialtySettings,
    IConfiguration config,
    ILogger<PersonasCrudService> log,
    ISessionBroadcaster broadcaster,
    INoteAccessor? notes = null,
    Services.Spheres.ISphereDirectory? spheres = null,
    // `= null` — при Subsystems:images:Enabled=false генерация и её очередь догона в контейнер
    // не попадают; без значения по умолчанию резолв сервиса падал, не поднимая весь хост (S2a-2,
    // ADR-014). Явный вызов генерации отвечает отказом с причиной, автогенерация аватара —
    // best-effort путь: персона остаётся с инициалами
    Services.Images.ImageGenerationService? images = null,
    Services.Images.ImageBackfillService? imageBackfill = null,
    ChildMode.IChildModeGate? childGate = null,
    // Реестр специальностей-данных (B1b): разбор строки specialty на общем пути REST и MCP —
    // ключ реестра становится SpecialtyKey персоны, встроенный — enum. null (юнит-тесты без
    // реестра) — известны только встроенные ключи.
    ISpecialtyRegistry? specialtyRegistry = null)
{
    // Провайдеров генерации несколько (fal.ai, glif) — про конкретный ключ конфига не пишем
    private const string ImageGenerationOffError =
        "Генерация изображений не настроена: ни один провайдер (fal.ai, glif) не подключён";

    // MVC-хелперы с именами ControllerBase: сервис — не контроллер, а тела перенесённых
    // экшенов обязаны остаться копией 1:1 (включая формы ответов)
    private static ObjectResult BadRequest(object value) => new BadRequestObjectResult(value);
    private static NotFoundResult NotFound() => new();
    private static NotFoundObjectResult NotFound(object value) => new(value);
    private static ObjectResult StatusCode(int statusCode, object value) =>
        new(value) { StatusCode = statusCode };
    private static OkObjectResult Ok(object value) => new(value);
    private static NoContentResult NoContent() => new();

    // И-8 (W3-B6, разрез docs/research/shared-projects-personas-cut-2026-11.md §3.1): событие
    // проектной персоны идёт группе проекта И её владельцу — доходит до всех участников;
    // ToOwner отдельный: вкладки владельца вне проекта (раздел «Персоны») подписаны только на
    // свою группу. Событие личной (глобальной/сферной) — только владельцу, как раньше. Сообщение
    // то же PersonasChangedMessage, без новых полей.
    private Task Broadcast(string userId, Persona persona, string action, string? personaId = null)
    {
        var message = new PersonasChangedMessage(action, personaId);
        if (PersonaZone.IsProjectPersona(persona) && !string.IsNullOrEmpty(persona.ProjectId))
            return Task.WhenAll(
                broadcaster.ToProject(persona.ProjectId, message),
                broadcaster.ToOwner(userId, message));
        return broadcaster.ToOwner(userId, message);
    }

    // --- Создание / правка / удаление / дефолт (тела POST/PUT/DELETE/make-default) ---

    // onAutoVoice — исход автоподбора голоса, если он запускается (MCP сообщает его модели);
    // голос был задан явно (в т.ч. пустым объектом) — не вызывается.
    // initiator — кто подал создание: человек из формы или агент из чата (учёт траты аватара,
    // S-SPEND-2c). Сервис его не вычисывает: у него два входа, REST и MCP, и называет его
    // вызывающий — параметр обязательный, чтобы «забыл» не читалось молча как человек (S-SPEND-8)
    // actorUserId — актор траты аватара (п.2 хвоста R-S-SPEND-2): тот же порядок, что у
    // GenerateAvatarAsync: в REST это сам обратившийся человек, в MCP-тулсете — актор хода
    // (GetTurnActor), а не владелец песочницы; не назван — актор равняется обратившемуся
    // callerRole/projectId — сужение ИИ-подбора при создании (W3-B5b доработка, ревью aaf13fce):
    // контроллер передаёт роль вызывающего из области запроса (ProjectWriteArea) и проект персоны —
    // типовые умения и autoBindings не пишут участнику личных целей владельца и mcp/плагин-целей.
    // Роль по умолчанию — Owner: MCP-тулсет и создание владельцем действуют в пространстве
    // владельца, сужения нет.
    public async Task<ActionResult<Persona>> CreateAsync(string userId, CreatePersonaRequest req,
        string? callerSessionId, string initiator, string? actorUserId = null,
        ProjectRole callerRole = ProjectRole.Owner, string? projectId = null,
        CancellationToken ct = default, Action<AutoVoiceResult>? onAutoVoice = null,
        // Источники наследования роли и аватара (эпик 95956633): null — дефолт по зоне
        // в PersonaManager.Create (проектная — «как у специальности», личные и сферные —
        // свои значения). Передаётся вызывающим, когда wire-поле запроса появится
        PersonaInheritance? inheritance = null)
    {
        if (string.IsNullOrWhiteSpace(req.Name))
            return BadRequest("Не задано имя персоны");

        var scope = req.Scope ?? PersonaScope.Global;
        if (scope == PersonaScope.Project && !ValidProject(userId, req.ProjectId))
            return BadRequest("Для проектной персоны нужен корректный projectId");
        if (scope == PersonaScope.Sphere && !ValidSphere(userId, req.SphereId))
            return BadRequest("Для персоны сферы нужен корректный sphereId");
        if (!TryParseAccess(req.Access, out var access))
            return BadRequest("Неверный профиль доступа (ожидается full | readOnly | custom)");
        if (!ModelTiers.IsValidWireValue(req.ModelTier))
            return BadRequest(new { error = ModelTiers.WireError });
        if (!IsValidTierCell(req.TierStrong) || !IsValidTierCell(req.TierMedium) || !IsValidTierCell(req.TierWeak))
            return BadRequest(new { error = "Модель уровня — это id модели или preset:{id}; tier:* здесь нельзя" });
        // Ячейки усилия — по шкале ModelCellRules.EffortScale (фича tier-effort): без учёта
        // регистра, хранение в нижнем регистре; незнакомое значение → 400 (тот же порядок,
        // что у ячеек моделей: отказ до создания, полусозданной персоны не остаётся)
        var effortError = ModelCellRules.ValidateEffortCell(req.EffortStrong)
            ?? ModelCellRules.ValidateEffortCell(req.EffortMedium)
            ?? ModelCellRules.ValidateEffortCell(req.EffortWeak);
        if (effortError is not null) return BadRequest(new { error = effortError });
        if (PersonaManager.ExceedsContractLimit(req.Contract, req.SystemPrompt, 0, out var tooBig))
            return BadRequest(new { error = tooBig });
        // Явный голос — до создания: кривой не должен оставлять полусозданную персону
        if (VoiceError(req.Voice) is { } voiceError)
            return BadRequest(new { error = voiceError });

        // Серверный предохранитель знакомства (план 2.9): в личном знакомстве (сессия с
        // OnboardingKind == "user") нельзя создавать НОВУЮ персону — интервью дорабатывает
        // заготовку через personas_update. Срабатывает ТОЛЬКО когда вызов пришёл из
        // user-онбординг-сессии И AssistantPersonaId резолвится в ЖИВУЮ персону. Резолв, а не
        // проверка на непустоту: иначе висячий id запирал бы знакомство навсегда (создать нельзя,
        // обновить некого). Проектное знакомство создаёт руководителя штатно — его не трогаем.
        if (callerSessionId is { Length: > 0 } guardCsid
            && sessions.GetOwned(guardCsid, userId) is { OnboardingKind: OnboardingKinds.User }
            && users.GetById(userId)?.AssistantPersonaId is { } liveAssistantId
            && personas.Get(liveAssistantId, userId) is not null)
        {
            return BadRequest(new
            {
                error = $"В знакомстве нельзя создавать новую персону — дорабатывай существующего " +
                    $"ассистента через personas_update (id: {liveAssistantId})",
            });
        }

        // Явные привязки валидируем ДО создания персоны — ошибка не оставляет полусозданную.
        // Персона ещё не существует — для само-проверки ProjectPersonas/ProjectTasks передаём
        // лёгкую заглушку с планируемыми Scope/ProjectId (полноценная персона не нужна).
        var draftOwner = new Persona { Scope = scope, ProjectId = req.ProjectId };
        var bindingList = new List<PersonaBinding>();
        if (req.Bindings is { Count: > 0 })
        {
            foreach (var b in req.Bindings)
            {
                var (binding, parseError) = ParseBinding(b);
                if (binding is null) return BadRequest(new { error = parseError });
                // W3-B5b доработка 2 (возврат дельта-ревью 7ace425a): явные привязки тела создания
                // сужены не-владельцу тем же NonOwnerBindingEditDenied, что запись привязки
                // (AddBinding/SetBindings): без него редактор создал бы проектную персону с
                // привязкой к личным заметкам владельца, и через неё участник читал бы его личные
                // данные. Отказ по праву — ДО ValidateAsync (тот же порядок, что у [ProjectScope]:
                // mcp-цели может не быть в реестре — 403 всё равно 403) и до personas.Create.
                // Роль по умолчанию — Owner: MCP-тулсет и создание владельцем действуют
                // в пространстве владельца, сужения нет.
                if (bindings.NonOwnerBindingEditDenied(callerRole, projectId, binding)
                        is (int deniedStatus, string deniedError))
                    return StatusCode(deniedStatus, new { error = deniedError });
                var err = await bindings.ValidateAsync(userId, binding, bindingList, draftOwner);
                if (err is not null) return BadRequest(new { error = err });
                bindingList.Add(binding);
            }
        }

        // Шаблон специальности: при выборе специальности неподставленные
        // access/tools/disallowedTools берутся из эффективного шаблона;
        // явные поля запроса всегда побеждают, после создания поля правятся вручную.
        // InheritsAccess=true (A1d): явные права запроса игнорируются — персистентные поля
        // пишутся эффективным шаблоном (снимок для отката кода); None — шаблон кода Full без
        // ограничений (дефолты Create), «нет шаблона» — свои права запроса (passthrough Apply).
        // null/false — поведение прежнее.
        // Строка specialty разбирается ОДНИМ разборщиком (B1b): встроенный ключ → enum,
        // ключ реестра → SpecialtyKey (Specialty=None, Д1), неизвестный → 400 со списком.
        var specialtyRef = SpecialtyRefParser.Parse(req.Specialty, specialtyRegistry);
        if (specialtyRef.Error is { } specialtyError)
            return BadRequest(new { error = specialtyError });
        var createSpecialty = specialtyRef.Specialty;
        var templated = req.InheritsAccess == true
            ? InheritedGroupForCreate(userId, specialtyRef.Key, access, req.Tools, req.DisallowedTools)
            : specialtyTemplates.Apply(userId, specialtyRef.Key, currentSpecialtyKey: null,
                access, req.Tools, req.DisallowedTools);

        // Слой секций промпта (Г4, P1d) идёт в менеджер как есть: id по каталогу и лимит текста
        // нормализует он же, тот же catch отдаёт 400, персона не создана. Не передан — «всё как
        // у специальности» (поведение вызовов без поля не меняется).
        Persona persona;
        try
        {
            persona = personas.Create(userId, req.Name, req.Role, req.Description, req.SystemPrompt,
                req.Model, req.Effort, scope, req.ProjectId, req.Color, req.Greeting,
                req.MemoryEnabled ?? true, templated.Tools, req.Contract,
                templated.Access ?? PersonaAccess.Full, templated.DisallowedTools, createSpecialty,
                req.AllProjectsAccess ?? false, req.Handle, req.ModelTier,
                req.TierStrong, req.TierMedium, req.TierWeak,
                req.EffortStrong, req.EffortMedium, req.EffortWeak,
                req.LightContext, req.Gender,
                sphereId: req.SphereId, inheritsAccess: req.InheritsAccess,
                promptSections: req.PromptSections, specialtyKey: specialtyRef.SpecialtyKey,
                // Источники наследования роли и аватара (эпик 95956633): дефолт по
                // зоне применяет сам менеджер — параметр лишь явное переопределение
                inheritance: inheritance);
        }
        catch (ArgumentException ex) { return BadRequest(new { error = ex.Message }); }
        if (bindingList.Count > 0)
            persona = personas.UpdateBindings(persona.Id, userId, bindingList);
        // Проектной персоне — сразу дефолтные привязки к данным её проекта (файлы/заметки/знания)
        persona = bindings.SeedProjectDefaults(userId, persona);
        // Типовые умения специальности: профиль роли (EffectiveDefaultBindings, дефолт —
        // SpecialtyPromptPresets) материализуется в личные привязки персоны. Модель «копия
        // при создании»: смена дефолта роли существующих персон не трогает. Профиль — более
        // конкретная форма авто-подбора: когда он есть, общий autoBindings не нужен.
        // Сбой материализации не роняет создание персоны (как и авто-подбор ниже):
        // умения добавит кнопка «Применить типовые».
        var (withDefaults, defaultsApplied) = (persona, 0);
        try
        {
            (withDefaults, defaultsApplied) = await MaterializeDefaultBindingsAsync(userId, persona,
                callerRole: callerRole, projectId: projectId, ct: ct);
        }
        catch (Exception ex)
        {
            log.LogWarning(ex, "типовые умения: материализация при создании {Persona} не удалась", persona.Id);
        }
        persona = withDefaults;
        // Авто-подбор привязок (autoBindings) — best-effort:
        // сбой подбора не роняет создание, персона остаётся без привязок
        if (defaultsApplied == 0 && req.AutoBindings == true)
            persona = await TryAutoBindAsync(userId, persona,
                callerRole: callerRole, projectId: projectId, ct: ct);
        // Фото-аватар (autoAvatar) — явный опт-ин для путей, где человек не выбирает
        // аватар сам (напр. пакетное создание команды из ai/team); ручное создание
        // через форму/мастер этот параметр не шлёт — там инициалы или явный выбор
        if (req.AutoAvatar == true)
            persona = await TryAutoGenerateAvatarAsync(userId, persona, req.AvatarPrompt, initiator, actorUserId);
        // Голос: явный (непустой) — пишем как есть; явный пустой объект — «без голоса», не
        // подбираем; не передан — подбираем по характеру (best-effort). Последним шагом —
        // после всех прочих one-shot вызовов создания, так их порядок не меняется
        if (req.Voice is { IsEmpty: false } explicitVoice)
            persona = personas.SetVoice(persona.Id, userId, explicitVoice);
        else if (req.Voice is null)
        {
            (persona, var autoVoice) = await TryAutoVoiceAsync(userId, persona, ct);
            onAutoVoice?.Invoke(autoVoice);
        }
        // Персона, созданная из онбординг-сессии (через MCP personas_create), запоминается на ней:
        // финализация досеет профиль дефолта ТОЛЬКО ей, а не выбранной существующей
        // (та прав не получает — молчаливая дозапись Access=Full+manage была бы эскалацией).
        if (callerSessionId is { Length: > 0 } csid)
        {
            var caller = sessions.GetOwned(csid, userId);
            if (caller?.OnboardingKind is not null)
                sessions.SetOnboardingCreatedPersona(csid, userId, persona.Id);
        }
        await Broadcast(userId, persona, "created", persona.Id);
        return Ok(persona);
    }

    // Группа прав при создании с InheritsAccess=true (A1d): персистентные поля — снимок
    // эффективного шаблона специальности (для отката кода), явные права запроса игнорируются.
    // Соглашение M3 (то же, что у Hydrate и миграции): None — не «нет шаблона», а шаблон кода
    // Full без ограничений; «нет шаблона» не становится Full — свои права запроса, как в Apply.
    // Ключ — строкой (B1b): у ключа реестра своего DefaultTemplate нет, права даёт запись
    // настроек этого ключа; нет записи — passthrough.
    private SpecialtyTemplatesService.Applied InheritedGroupForCreate(
        string userId, string specialtyKey,
        PersonaAccess? explicitAccess, List<string>? explicitTools, List<string>? explicitDisallowed)
    {
        if (string.IsNullOrWhiteSpace(specialtyKey)
            || string.Equals(specialtyKey.Trim(), SpecialtyCatalog.KeyOf(PersonaSpecialty.None),
                StringComparison.OrdinalIgnoreCase))
            return new(PersonaAccess.Full, null, null, true);
        if (SpecialtyTemplatesService.EffectiveAccessTemplate(specialtySettings, userId, specialtyKey)
                is { } template)
            // Tools шаблона null = «все»: разворачиваем в полный список — Create нормализует
            // его в null стора («без ограничений»), тот же приём, что у Apply
            return new(template.Access,
                template.Tools?.ToList() ?? SpecialtyTemplatesService.AllToolKeys.ToList(),
                template.DisallowedTools?.ToList(), true);
        return new(explicitAccess, explicitTools, explicitDisallowed, false);
    }

    // broadcast: false — вызывающий доводит правку следующей мутацией (голос в MCP
    // personas_update) и шлёт одно событие «updated» сам, по её итогу
    public async Task<ActionResult<Persona>> UpdateAsync(string userId, string id,
        UpdatePersonaRequest req, string? callerSessionId, bool broadcast = true, bool callerIsOwner = true,
        // Источники наследования роли и аватара (эпик 95956633): null — не менять;
        // патч мержится пофлагово в PersonaManager.Update. Передаётся вызывающим,
        // когда wire-поле запроса появится
        PersonaInheritance? inheritance = null)
    {
        if (personas.Get(id, userId) is not { } current) return NotFound();
        // И-7 (W3-B3b, разрез §3.1 строка «PUT /{id}»): зону персоны не-владелец не меняет никогда.
        // REST-гейт (owner_settings, PersonasController.Update) отказывает такую правку до сервиса;
        // обнуление здесь — собственная граница сервиса: UpdateAsync — общая точка с MCP-тулсетом
        // (personas_update), и если его откроют актору-участнику (открытый вопрос 1 разреза),
        // зона не поедет вместе с ним.
        if (!callerIsOwner) req = req with { Scope = null, ProjectId = null, SphereId = null };
        if (req.Scope == PersonaScope.Project && !ValidProject(userId, req.ProjectId))
            return BadRequest("Для проектной персоны нужен корректный projectId");
        // Любой непустой projectId (в т.ч. при partial-update без scope) — только свой проект
        if (!string.IsNullOrEmpty(req.ProjectId) && !ValidProject(userId, req.ProjectId))
            return BadRequest("Проект не найден или недоступен");
        if (req.Scope == PersonaScope.Sphere && !ValidSphere(userId, req.SphereId))
            return BadRequest("Для персоны сферы нужен корректный sphereId");
        if (!string.IsNullOrEmpty(req.SphereId) && !ValidSphere(userId, req.SphereId))
            return BadRequest("Сфера не найдена или недоступна");
        if (!TryParseAccess(req.Access, out var access))
            return BadRequest("Неверный профиль доступа (ожидается full | readOnly | custom)");
        if (!ModelTiers.IsValidWireValue(req.ModelTier))
            return BadRequest(new { error = ModelTiers.WireError });
        if (!IsValidTierCell(req.TierStrong) || !IsValidTierCell(req.TierMedium) || !IsValidTierCell(req.TierWeak))
            return BadRequest(new { error = "Модель уровня — это id модели или preset:{id}; tier:* здесь нельзя" });
        // Ячейки усилия — по шкале ModelCellRules.EffortScale (фича tier-effort): без учёта
        // регистра, хранение в нижнем регистре; незнакомое значение → 400 (тот же порядок,
        // что у ячеек моделей: отказ до мутаций, персона остаётся нетронутой)
        var effortError = ModelCellRules.ValidateEffortCell(req.EffortStrong)
            ?? ModelCellRules.ValidateEffortCell(req.EffortMedium)
            ?? ModelCellRules.ValidateEffortCell(req.EffortWeak);
        if (effortError is not null) return BadRequest(new { error = effortError });
        // Partial-update: null-поля не меняются, поэтому размер считаем по эффективному контракту.
        // Порог — только на рост: у раздутой персоны остаётся право сохранить сокращение
        if (req.Contract is not null || req.SystemPrompt is not null)
        {
            var currentSize = PersonaManager.ContractSize(current.Contract, current.SystemPrompt);
            if (PersonaManager.ExceedsContractLimit(PersonaManager.MergeContract(current.Contract, req.Contract),
                    req.SystemPrompt ?? current.SystemPrompt, currentSize, out var tooBig))
                return BadRequest(new { error = tooBig });
        }

        // Группа прав (A1d) — что пишется в персистентные поля, с учётом итогового флага
        // наследования: переданного или текущего у персоны (null — не менять).
        // B1b: строка specialty разбирается тем же разборщиком, что и создание. null — поле
        // не пришло («не менять»); «none»/пустая строка — явный сброс.
        var specialtyRef = req.Specialty is null
            ? null
            : SpecialtyRefParser.Parse(req.Specialty, specialtyRegistry);
        if (specialtyRef?.Error is { } specialtyError)
            return BadRequest(new { error = specialtyError });
        var currentSpecialtyKey = PersonaManager.PersonaSpecialtyKey(current);
        var effectiveSpecialtyKey = specialtyRef?.Key ?? currentSpecialtyKey;
        var specialtyEnumArg = specialtyRef is null
            ? null
            : specialtyRef.SpecialtyKey is null ? specialtyRef.Specialty : (PersonaSpecialty?)null;

        var finalInherits = req.InheritsAccess ?? current.InheritsAccess;
        PersonaAccess? writeAccess;
        List<string>? writeTools;
        List<string>? writeDisallowed;
        if (finalInherits)
        {
            // Права — шаблон специальности: access/tools/disallowedTools запроса игнорируются,
            // персистентные поля пишутся эффективным шаблоном — снимок для отката кода.
            // Соглашение M3 (как Hydrate/миграция): None — шаблон кода Full без ограничений;
            // «нет шаблона» не становится Full — поля не трогается (эффективные права такой
            // персоны — её собственные). Ключ реестра без записи настроек — тоже passthrough.
            if (string.Equals(effectiveSpecialtyKey, SpecialtyCatalog.KeyOf(PersonaSpecialty.None),
                    StringComparison.OrdinalIgnoreCase))
                // null в Update значит «не менять», поэтому «без ограничений» — полный список:
                // он нормализуется в null стора (тот же приём, что у Apply)
                (writeAccess, writeTools, writeDisallowed) =
                    (PersonaAccess.Full, SpecialtyTemplatesService.AllToolKeys.ToList(), null);
            else if (SpecialtyTemplatesService.EffectiveAccessTemplate(specialtySettings, userId, effectiveSpecialtyKey)
                     is { } template)
                // Пустые значения шаблона пишутся явно («пустой» список нормализуется в null
                // стора): null в Update означал бы «не менять», и старый снимок пережил бы
                // шаблон, где прав уже нет
                (writeAccess, writeTools, writeDisallowed) = (template.Access,
                    template.Tools?.ToList() ?? SpecialtyTemplatesService.AllToolKeys.ToList(),
                    template.DisallowedTools?.ToList() ?? []);
            else
                (writeAccess, writeTools, writeDisallowed) = (null, null, null);
        }
        else if (current.InheritsAccess)
        {
            // Переход true → false («своё»): человек фиксирует ровно то, что видел — поля
            // запроса побеждают, непереданные берутся из гидратированной персоны (personas.Get
            // уже подставил ей эффективные права), а не из сырой записи. Пустые эффективные
            // значения — тоже явно: «без ограничений» полным списком, пустой запрет — []
            (writeAccess, writeTools, writeDisallowed) = (access ?? current.Access,
                req.Tools ?? current.Tools ?? SpecialtyTemplatesService.AllToolKeys.ToList(),
                req.DisallowedTools ?? current.DisallowedTools ?? []);
        }
        else
        {
            // Флаг false или null у не наследующей персоны — как раньше: шаблон специальности
            // применяется только при реальной СМЕНЕ специальности; неподставленные
            // access/tools/disallowedTools берутся из шаблона, явные поля запроса побеждают.
            // Та же специальность в запросе — поля не трогает (смена — по эффективным ключам).
            var templated = specialtyTemplates.Apply(userId, effectiveSpecialtyKey,
                currentSpecialtyKey, access, req.Tools, req.DisallowedTools);
            (writeAccess, writeTools, writeDisallowed) = (templated.Access, templated.Tools,
                templated.DisallowedTools);
        }

        // Статус заготовки снимает только ЧЕЛОВЕК из раздела «Персоны». Правка, пришедшая из
        // личного знакомства владельца, статус НЕ снимает: интервью само зовёт personas_update
        // на шаге доработки — задолго до финального personas_set_default. Сняв маркер там, мы
        // ломали бы три вещи разом: предохранитель Create переставал держать (модель могла
        // создать вторую персону), apply-transcript отвечал 404 ровно в сценарии «модель не
        // довела интервью до финала», а возврат к чату знакомства деградировал промпт к
        // «создай ассистента» поверх уже настроенного. Проверка — та же, что у предохранителя
        // в Create: вызов из user-онбординг-сессии этого владельца.
        var fromUserIntro = callerSessionId is { Length: > 0 } introCsid
            && sessions.GetOwned(introCsid, userId) is { OnboardingKind: OnboardingKinds.User };
        var isAssistantDraft = !fromUserIntro && users.GetById(userId)?.AssistantPersonaId == id;
        // Снимок характер-релевантных полей ДО мутации: personas.Get отдаёт живую ссылку
        // (не копию), а personas.Update правит персону in-place — current и persona ниже
        // оказались бы ОДНИМ объектом, и сравнение «после == после» никогда не показало бы
        // изменений (дефект нашли тесты AssistantStatusTests). Строки/объект контракта снимаем
        // заранее — сама строка/контракт не мутируется, его лишь переприсваивают новым значением.
        var beforeName = current.Name;
        var beforeRole = current.Role;
        var beforeGreeting = current.Greeting;
        var beforeContract = current.Contract;
        // Признак сброса своих секций промпта (§2.3, P1d) снимается ДО записи: personas.Update
        // правит запись in-place (у не наследующей персоны current — она же), и после неё
        // «был ли слой» уже не увидеть; у наследующей — hydrated-копия держала бы старый список,
        // и проверка после записи врала бы в обратную сторону. Та же функция, которой
        // PersonaManager сбрасывает слой (Г4) — текст ответа и действие не разъедутся.
        var resetsPromptSections = PersonaManager.ResetsPromptSections(current, specialtyRef?.Key);
        Persona persona;
        try
        {
            persona = personas.Update(id, userId, req.Name, req.Role, req.Description, req.SystemPrompt,
                req.Model, req.Effort, req.Scope, req.ProjectId, req.Color, req.Greeting,
                req.MemoryEnabled, writeTools, req.Contract, writeAccess, writeDisallowed,
                specialtyEnumArg, req.AllProjectsAccess, req.Handle, req.ModelTier,
                req.TierStrong, req.TierMedium, req.TierWeak,
                req.EffortStrong, req.EffortMedium, req.EffortWeak,
                req.LightContext, req.Gender,
                sphereId: req.SphereId, inheritsAccess: req.InheritsAccess,
                // Слой секций (Г4): как есть — нормализация и отказ по каталогу в менеджере,
                // этот же catch отдаёт 400, персона остаётся нетронутой (там же порядком,
                // что валидация handle до мутаций)
                promptSections: req.PromptSections,
                specialtyKey: specialtyRef?.SpecialtyKey,
                // Источники наследования роли и аватара (эпик 95956633): null — не
                // менять; мерж пофлагов — в менеджере
                inheritance: inheritance);
        }
        catch (ArgumentException ex) { return BadRequest(new { error = ex.Message }); }
        // Ручная правка заготовки снимает её статус (план 2.8): если у нетронутой заготовки
        // меняется Name/Role/Greeting или любой слот характера — обнуляем AssistantPersonaId.
        // Иначе карточка-приглашение «ассистент пока стандартный» горела бы над персоной,
        // которую человек только что настроил руками, а «Познакомиться» предлагало бы интервью,
        // перезаписывающее его правки. Посторонние поля (цвет, модель, аватар, привязки) не снимают.
        if (isAssistantDraft && IsCharacterRelevantChange(beforeName, beforeRole, beforeGreeting, beforeContract, persona))
            users.SetAssistantPersona(userId, null);
        if (broadcast) await Broadcast(userId, persona, "updated", id);
        // О сбросе своих секций промпта ответ сообщает строкой notice (§2.3): её читает тот,
        // кто правку сделал (REST-форма и personas_update). Событие «updated» идёт карточкой
        // без неё: адресату события эффект не нужен, а хранящаяся запись и personas.json не
        // должны видеть текст ответа (поле ставится на копии — WhenWritingNull в модели).
        return resetsPromptSections ? Ok(WithPromptSectionsReset(persona)) : Ok(persona);
    }

    // Копия персоны с строкой о сбросе слоя (P1d): ShallowCopy — тот же приём, что у Hydrate,
    // чтобы не мутировать запись стора; текст держит PersonaManager — та же формулировка, что
    // описывает мутацию
    private static Persona WithPromptSectionsReset(Persona persona)
    {
        var response = persona.ShallowCopy();
        response.Notice = PersonaManager.PromptSectionsResetNotice;
        return response;
    }

    public async Task<IActionResult> DeleteAsync(string userId, string id, string? successorId)
    {
        // Снимок персоны до удаления нужен и для адресата событий (И-8): по его зоне решает,
        // кому ушло «deleted» и сопутствующее «default»
        if (personas.Get(id, userId) is not { } persona) return NotFound();

        var me = users.GetById(userId);
        var isAssistantDraft = me?.AssistantPersonaId == id;

        // Заготовка-ассистент (план 2.7, решение §3в): AssistantPersonaId обнуляется ВСЕГДА при
        // удалении заготовки — иначе поле повисает на мёртвом id и запирает знакомство навсегда.
        // Если заготовка к тому же дефолт владельца — разрешаем удаление БЕЗ преемника и обнуляем
        // дефолт: у нового пользователя единственная глобальная персона — заготовка, и требование
        // преемника сделало бы её неудаляемой. Следующее создание чата заведёт нового ассистента
        // (рубеж 2.4). Преемник нужен только обычной дефолт-персоне (не заготовке).
        if (isAssistantDraft)
        {
            users.SetAssistantPersona(userId, null);
            if (me?.DefaultPersonaId == id)
            {
                users.SetDefaultPersona(userId, null);
                await Broadcast(userId, persona, "default");
            }
        }
        else
        {
            // Дефолт-персона удаляется только с преемником по той же зоне — остаться без
            // дефолта нельзя (единственная точка каскада)
            var isUserDefault = me?.DefaultPersonaId == id;
            var defaultOfProjects = projects.GetByOwner(userId)
                .Where(p => p.DefaultPersonaId == id).ToList();
            if (isUserDefault || defaultOfProjects.Count > 0)
            {
                if (string.IsNullOrWhiteSpace(successorId))
                    return BadRequest(new { error = "Это дефолт-персона: выберите преемника" });
                var successor = personas.Get(successorId, userId);
                if (successor is null || successor.Id == id)
                    return BadRequest(new { error = "Преемник не найден или совпадает с удаляемой персоной" });
                if (isUserDefault && successor.Scope != PersonaScope.Global)
                    return BadRequest(new { error = "Преемником личной дефолт-персоны может быть только глобальная персона" });
                foreach (var project in defaultOfProjects)
                    if (successor.Scope != PersonaScope.Project || successor.ProjectId != project.Id)
                        return BadRequest(new { error = $"Преемником руководителя проекта «{project.Name}» может быть только персона этого проекта" });

                if (isUserDefault) users.SetDefaultPersona(userId, successor.Id);
                foreach (var project in defaultOfProjects)
                    projects.SetDefaultPersona(project.Id, successor.Id);
                await Broadcast(userId, persona, "default", successor.Id);
            }
        }

        if (!personas.Delete(id, userId)) return NotFound();
        // Чистим долгую память персоны: Dify-датасет + data/persona-memory.json (иначе осиротят)
        await memory.DeletePersonaAsync(id);
        await Broadcast(userId, persona, "deleted", id);
        return NoContent();
    }

    // Назначить персону дефолтной: глобальную — личным дефолтом владельца
    // (User.DefaultPersonaId), проектную — дефолтом её проекта
    // (Project.DefaultPersonaId). REST из UI свободен. Вызов из чата (callerSessionId
    // от MCP personas_set_default) разрешён онбординг-сессии — любой персоне, а обычному
    // чату — только руководителя ПРОЕКТА ЭТОГО ЧАТА из его же команды. Личный дефолт
    // владельца из обычного чата не меняется: он определяет, кто отвечает во всех новых
    // чатах вне проектов, и переназначать его одной репликой модели — слишком широкий рычаг.
    // Персоны сферы руководителями проекта не назначаются (их проект — не ProjectId).
    // Из онбординг-сессии назначение финализирует онбординг: досев профиля дефолта,
    // «просыпание» персоны в том же чате, событие onboarding_completed.
    public async Task<IActionResult> MakeDefaultAsync(string userId, string id, string? callerSessionId)
    {
        var persona = personas.Get(id, userId);
        if (persona is null) return NotFound();

        // MCP-гейт: из обычного чата — только руководитель проекта этого чата
        Session? onboarding = null;
        if (callerSessionId is { Length: > 0 } callerSessionIdValue)
        {
            var caller = sessions.GetOwned(callerSessionIdValue, userId);
            if (caller?.OnboardingKind is not null)
                onboarding = caller;
            else if (!PersonaZone.IsProjectPersona(persona))
                return BadRequest(new
                {
                    error = "Из обычного чата можно назначить только руководителя проекта — проектную "
                        + "персону. Личную дефолт-персону меняют в настройках — попроси об этом пользователя.",
                });
            else if (caller?.ProjectId is null || !PersonaZone.IsProjectTeam(persona, caller.ProjectId))
                return BadRequest(new
                {
                    error = "Руководителем можно назначить только персону команды проекта этого чата. "
                        + "Руководителя другого проекта назначают из его чата или в настройках проекта.",
                });
        }

        if (persona.Scope == PersonaScope.Global)
        {
            users.SetDefaultPersona(userId, id);
        }
        else
        {
            var project = persona.ProjectId is null ? null : projects.GetById(persona.ProjectId);
            if (project is null || project.OwnerId != userId)
                return BadRequest(new { error = "Проект персоны не найден или недоступен" });
            projects.SetDefaultPersona(project.Id, id);
        }

        if (onboarding is not null)
            await FinalizeOnboardingAsync(userId, onboarding, persona);

        // Событие и для инвалидации кэша auth.me / DTO проекта на фронте:
        // смена дефолта видна резолверу аватаров без перезагрузки
        await Broadcast(userId, persona, "default", id);
        return Ok(persona);
    }

    // Замок проверки-и-установки OnboardingFinalized по sessionId (Б2, П8): два финала
    // одной сессии (set_default дважды; apply-transcript + set_default) должны дать одно
    // событие onboarding_completed. Сервис — синглтон, реестр instance-уровня; семафоры
    // копеечные и не чистятся — ключей столько же, сколько онбординг-сессий за жизнь хоста.
    private readonly ConcurrentDictionary<string, SemaphoreSlim> FinalizeLocks = new();

    // Финализация онбординга (make-default пришёл из онбординг-сессии): досев профиля
    // дефолт-персоны, у пользовательского — «просыпание» персоны в этом же чате
    // (SetPersona: адаптер лениво пересоберётся, активный ход не рвётся) и очистка
    // User.OnboardingSessionId; у проектного — очистка Project.OnboardingSessionId ВСЕГДА
    // (D3, П8): каркас после финала выбирается карточкой в той же ленте (POST /preset
    // сессии не требует) или баннером, поэтому живая ссылка на сессию больше не нужна.
    // Публичный — единая точка финализации для make-default, apply-transcript
    // (OnboardingController) и Б3 (POST /intro/quick); без зависимости от HttpContext.
    // via — чем завершено знакомство для метрики ccs.intro.completed ("interview" по
    // умолчанию; быстрый проход (Б3) передаёт "quick"). На поведение финализации не влияет —
    // только тег телеметрии.
    public async Task FinalizeOnboardingAsync(string userId, Session onboarding, Persona persona,
        string? via = null)
    {
        var gate = FinalizeLocks.GetOrAdd(onboarding.Id, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync();
        try
        {
            // Перечитываем под замком: параллельный финал мог уже поставить флаг.
            // Повторная финализация из живой сессии — no-op: событие onboarding_completed
            // и телеметрия уже ушли, досев идемпотентен, но второй карточки в ленте
            // быть не должно.
            //
            // Флаг ставится В КОНЦЕ финализации (R-Б12, M1): раньше он ставился первым,
            // и любое исключение в середине тела (например, досев профиля) оставляло
            // сессию «финализированной» навсегда — событие и метрика глушились, повтор
            // становился no-op. После переноса сбой в середине оставляет флаг снятым,
            // и повтор доводит дело до конца. Проверка под замком по-прежнему гейт
            // от двойного финала: второй вызывающий ждёт семафор и видит флаг,
            // поставленный первым. Флаг переживает рестарт (sessions.json).
            if (sessions.GetOwned(onboarding.Id, userId) is { OnboardingFinalized: true }) return;

            // Досев профиля дефолта (Coordinator+Full+manage) — ТОЛЬКО персоне, созданной в этом
            // онбординге (через personas_create). Выбранная существующая персона прав НЕ получает:
            // молчаливая дозапись Access=Full+manage была бы тихой эскалацией (как и ручная смена
            // дефолта из настроек) — пользователь назначает роль, а не соглашается расширить права.
            if (onboarding.OnboardingCreatedPersonaId is { Length: > 0 } seededId
                && seededId == persona.Id)
            {
                persona = bindings.SeedDefaultPersonaProfile(userId, persona);
            }
            if (onboarding.OnboardingKind == OnboardingKinds.User)
            {
                sessions.SetPersona(onboarding.Id, userId, persona.Id);
                // Финализация знакомства (план 2.6): фиксируем момент завершения и снимаем статус
                // заготовки — ассистент превратился в «своего». IntroCompletedAt гасит карточку-
                // приглашение, обнулённый AssistantPersonaId убирает метку и при будущей смене дефолта.
                users.SetIntroCompleted(userId, DateTime.UtcNow);
                users.SetAssistantPersona(userId, null);
                users.SetOnboardingSession(userId, null);
            }
            else if (onboarding.OnboardingKind == OnboardingKinds.Project && onboarding.ProjectId is { } pid)
            {
                // Ссылка чистится ВСЕГДА (D3, П8) — в том числе при PresetKey == "pending":
                // каркас после финала выбирается карточкой в той же ленте или баннером.
                // Проект мог быть удалён — чистить нечего (SetOnboardingSession бросил бы KeyNotFound).
                if (projects.GetById(pid) is not null)
                    projects.SetOnboardingSession(pid, null);
            }
            // Гейт на фронте снимается не по этому событию mid-turn, а по концу хода (result)
            // или кнопке «Перейти в систему» — событие лишь помечает завершение
            await sessions.BroadcastSessionMessageAsync(onboarding.Id,
                new OnboardingCompletedMessage(onboarding.OnboardingKind!, persona.Id, onboarding.ProjectId));
            // Телеметрия знакомства (план 2.10): без разрезов по пользователю, тег via —
            // чем завершено (интервью по умолчанию, быстрый проход — "quick", Б3).
            Core.Telemetry.ServerMetrics.RecordIntroCompleted(via ?? "interview");
            // Финализация доведена до конца (событие и метрика ушли) — только теперь
            // помечаем сессию финализированной; см. комментарий к проверке выше (R-Б12, M1).
            sessions.SetOnboardingFinalized(onboarding.Id, userId);
        }
        finally
        {
            gate.Release();
        }
    }

    // --- AI-команда ---

    // AI-формирование команды: по промпту + контексту проекта (CLAUDE.md) LLM предлагает набор
    // персон (роль/имя/характер/специальность) для создания в команде проекта. Возвращает
    // черновики — фронт показывает их для одобрения, затем создаёт через обычный POST /api/personas.
    public async Task<ActionResult> AiTeamAsync(string userId, string projectId, string prompt,
        CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(prompt))
            return BadRequest(new { error = "Опишите, какая команда нужна" });
        var project = projects.GetById(projectId);
        if (project is null || project.OwnerId != userId)
            return BadRequest(new { error = "Проект не найден" });

        var model = oneShot.NormalizeModel(config["Notes:AiModel"] ?? config["Tasks:AiModel"] ?? "haiku");
        try
        {
            var raw = await cheap.RunAsync(Services.Llm.LocalActionCatalog.PersonaAiTeam,
                BuildTeamPrompt(project, prompt), model, userId, jsonFormat: "json", ct: ct);
            var drafts = ParseTeamDrafts(raw);
            if (drafts is null || drafts.Count == 0)
            {
                log.LogWarning("ai/team: команда не распознана; сырой ответ: {Raw}",
                    raw.Length > 600 ? raw[..600] + "…" : raw);
                return StatusCode(502, new { error = "Модель не вернула состав команды — попробуйте уточнить промпт" });
            }
            return Ok(new { members = drafts });
        }
        catch (Exception ex)
        {
            return StatusCode(502, new { error = $"Не удалось сформировать команду: {ex.Message}" });
        }
    }

    // internal — для сторожевого теста: подсказка генератору команды НЕ дополняется
    // новыми ключами специальностей (пилоты не должны предлагаться сами)
    internal static string BuildTeamPrompt(Models.Project project, string userPrompt)
    {
        var sb = new System.Text.StringBuilder();
        sb.AppendLine("Ты помогаешь сформировать команду AI-ассистентов (персон) для проекта. " +
                      "Проанализируй проект и промпт пользователя и предложи сбалансированный состав " +
                      "из 3-6 персон, перекрывающих ключевые роли команды.");
        sb.AppendLine($"Проект: {project.Name}.");
        if (!string.IsNullOrWhiteSpace(project.SystemPrompt))
            sb.AppendLine($"Контекст проекта (CLAUDE.md):\n{project.SystemPrompt!.Trim()}");
        sb.AppendLine($"Запрос пользователя: {userPrompt.Trim()}");
        sb.AppendLine("\nВерни ТОЛЬКО JSON-массив (без пояснений и markdown) объектов с полями:");
        sb.AppendLine("  role — роль по-русски, 1-3 слова (напр. «Аналитик», «Исполнитель»);");
        sb.AppendLine("  name — русское имя-человека (одно слово);");
        sb.AppendLine("  description — кратко «кто это», 3-8 слов;");
        sb.AppendLine("  character — характер и стиль общения, обращение на «ты», 2-4 предложения;");
        sb.AppendLine("  tone — тон одной короткой фразой;");
        sb.AppendLine("  specialty — одна из: analyst, planner, reviewer, executor, secretary, coordinator, mentor, designer, consultant, librarian;");
        sb.AppendLine("  color — один из: yellow, orange, blue, green, purple, red, brown, cyan, pink;");
        sb.AppendLine("  greeting — первое приветствие персоны, 1-2 предложения;");
        sb.AppendLine("  avatarPrompt — описание внешности для фотопортрета, по-английски, 5-15 слов (пол, возраст, стиль, настроение, фон).");
        sb.AppendLine("По возможности включи роли для конвейера (аналитик/планировщик/ревьюер/исполнитель), если уместно проекту. Всё по-русски. НЕ упоминай имя модели.");
        return sb.ToString();
    }

    // Парс JSON-массива черновиков команды (устойчиво к преамбуле/markdown; fallback — одиночный объект)
    private static List<TeamMemberDraft>? ParseTeamDrafts(string raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        var start = raw.IndexOf('[');
        if (start < 0)
        {
            var single = PersonaDraftService.ParseJsonObject<TeamMemberDraft>(raw);
            return single is null ? null : [single];
        }
        int depth = 0; bool inStr = false, esc = false;
        for (var i = start; i < raw.Length; i++)
        {
            var c = raw[i];
            if (inStr) { if (esc) esc = false; else if (c == '\\') esc = true; else if (c == '"') inStr = false; continue; }
            if (c == '"') inStr = true;
            else if (c == '[') depth++;
            else if (c == ']' && --depth == 0)
            {
                try
                {
                    return JsonSerializer.Deserialize<List<TeamMemberDraft>>(raw[start..(i + 1)],
                        new JsonSerializerOptions { PropertyNameCaseInsensitive = true });
                }
                catch (JsonException) { return null; }
            }
        }
        return null;
    }

    // --- Аватар ---

    // Атрибуция траты аватара (п.3-4 ревью R-S-SPEND-2): ключ хранилища — владелец-арендатор,
    // актор — разрез, проект называется, если персона проектная. Аватар персоны проекта —
    // достояние проекта: трата адресуется арендатору (владелец проекта — тот же резолв, что у
    // чатового пути, SessionManager.ResolveOwnerId), а не «совпавшему» владельцу персоны;
    // исполнивший назван актором. Персона вне проекта: владелец и актор — один человек,
    // проект не называется. Осиротевший проект не называется: «Расход» не получает
    // несуществующий проект.
    // actorUserId — актор, названный вызывающим (п.2 хвоста R-S-SPEND-2): в REST это сам
    // обратившийся человек (userId), в MCP-тулсете — актор хода (GetTurnActor), а не владелец
    // песочницы: токен арендатора, а ход принадлежит участнику. Не назван — актор равняется
    // обратившемуся (как было).
    // spendOwnerId — владелец расхода, названный вызывающим (Т2c2, путь И5 №12): админская
    // детская ветка (ручки репетитора снимались Б17c; остались двери персон) — персона принадлежит ребёнку, а платит админ,
    // подавший вызов: бюджет ребёнка аватар репетитора не съедает никогда. Применяется только
    // к персоне вне проекта: трата проектной персоны — арендатору проекта (прежний инвариант
    // им не перебивается). Не назван — поведение прежнее: трата владельцу.
    private (string OwnerId, string? ActorUserId, string? ProjectId) AvatarSpendAttribution(
        Persona persona, string userId, string? actorUserId = null, string? spendOwnerId = null)
    {
        var actor = string.IsNullOrWhiteSpace(actorUserId) ? userId : actorUserId;
        var project = persona.ProjectId is { Length: > 0 } pid ? projects.GetById(pid) : null;
        return project is { } p && !string.IsNullOrEmpty(p.OwnerId)
            ? (p.OwnerId, actor, p.Id)
            : (string.IsNullOrWhiteSpace(spendOwnerId) ? userId : spendOwnerId, actor, null);
    }

    // Сгенерировать НЕСКОЛЬКО вариантов аватар-фото по описанию (для выбора); провайдера
    // и модель выбирает роутер по настройке инстанса. Кандидаты сохраняются во временную
    // папку, аватар персоны НЕ меняется до выбора.
    // prompt пуст → строим фото-промпт из имени/описания персоны.
    // initiator — кто подал операцию (SpendInitiators.*): REST из UI — человек, MCP-тулсет из
    // чата — агент; трату роутер пишет с тем же инициатором, что назвал вызывающий (S-SPEND-2c).
    // Параметр обязательный: у метода ровно два входа, и каждый называет свой (S-SPEND-8).
    // actorUserId — актор операции (п.2 хвоста R-S-SPEND-2): называет его вызывающий —
    // MCP-тулсет передаёт актора хода, а не владельца песочницы; не назван (REST) — актор
    // равняется обратившемуся.
    // spendOwnerId — владелец расхода (Т2c2, путь И5 №12): называет его вызывающий для
    // чужой с точки зрения бюджета ветки (админский аватар репетитора ребёнка — платит админ).
    // С названным владельцем расхода фоновый догон не ставится: заявка очереди оплачивается
    // по OwnerId сущности (ImageBackfillService), а другого владельца расхода очередь не
    // называет — это формат очереди (вертикаль images), не этот вызов. Без него — всё прежнее.
    public async Task<ActionResult> GenerateAvatarAsync(string userId, string id, GenerateAvatarRequest req,
        string initiator, string? actorUserId = null, string? spendOwnerId = null)
    {
        // Вертикаль генерации выключена: ни генерировать, ни ставить в очередь нечем — их
        // сервисов нет в контейнере. Отказ с настоящей причиной, а не «провайдер не подключён»
        // (ADR-014 форма 3 — 503 с причиной, а не 400; R-S2b-1 п.4). Гейт ДО разбора персоны:
        // на выключенном хосте причина отказа — вертикаль, а не отсутствие пробы; иначе
        // 404 «персоны нет» мерял бы эту половину матрицы вместо отказа вертикали.
        if (images is null || imageBackfill is null)
            return StatusCode(503, new
            {
                error = "Подсистема генерации изображений выключена (Subsystems:images:Enabled=false)",
                queued = false,
            });

        var persona = personas.Get(id, userId);
        if (persona is null) return NotFound();

        var prompt = string.IsNullOrWhiteSpace(req.Prompt)
            ? BuildAvatarPrompt(persona)
            : $"Photorealistic portrait photo. {req.Prompt.Trim()}";
        var count = req.Count is >= 1 and <= 4 ? req.Count.Value : 4;

        // Очередь снимает заявку, как только у сущности есть картинка (Resolve → HasImage),
        // поэтому перерисовка УЖЕ стоящего аватара фоном не догоняется — обещать «появится
        // сам» здесь нельзя, отказ остаётся отказом.
        // Названный владелец расхода (админская ветка репетитора ребёнка): догон не ставится
        // вовсе — заявка оплачивается по OwnerId сущности (ребёнка), а другой владелец расхода
        // в очереди не назван: отказ возвращается как есть, админ повторит, когда генератор
        // появится (инвариант И5: бюджет ребёнка аватар репетитора не съедает никогда).
        var canBackfill = string.IsNullOrWhiteSpace(spendOwnerId)
            && (persona.Avatar.Kind != PersonaAvatarKind.Image || string.IsNullOrEmpty(persona.Avatar.ImageFile));

        // Атрибуция траты одна на оба пути этого вызова — и на генерацию, и на заявку, если
        // генерации не будет: персона известна здесь, догоняющая генерация её не вычислит
        // (п.1-4 ревью R-S-SPEND-2)
        var (spendOwner, spendActor, spendProject) = AvatarSpendAttribution(persona, userId, actorUserId, spendOwnerId);

        // Провайдера нет — отвечаем отказом, но аватар не теряем: заявка догонит его,
        // как только генерацию настроят
        if (!images.EnabledFor(Services.Images.ImagePlaces.PersonaAvatar))
        {
            if (canBackfill) imageBackfill.Enqueue(Services.Images.ImageBackfillKinds.PersonaAvatar, id, userId,
                prompt, initiator, spendActor, spendProject);
            return BadRequest(new { error = ImageGenerationOffError, queued = canBackfill });
        }

        // Трату пишем на арендатора области персоны (проектная — на владельца проекта), актор
        // и проект называет атрибутция (п.3-4 ревью R-S-SPEND-2); инициатор — тот, который
        // назвал вызывающий (S-SPEND-2, S-SPEND-2c)
        var generated = await images.GenerateManyAsync(
            Services.Images.ImagePlaces.PersonaAvatar, prompt, count, spendOwner, initiator,
            spendActor, spendProject, ct: CancellationToken.None);
        // Провайдер не отдал картинок (таймаут, отказ) — аватар тоже не теряем: заявка
        // догонит персону фоном. queued в ответе — чтобы фронт сказал человеку честное
        // «появится сам», а не «генератор не ответил, аватар остался прежним».
        if (generated.Count == 0)
        {
            if (canBackfill) imageBackfill.Enqueue(Services.Images.ImageBackfillKinds.PersonaAvatar, id, userId,
                prompt, initiator, spendActor, spendProject);
            return StatusCode(502, new { error = "Не удалось сгенерировать изображение", queued = canBackfill });
        }

        // Свежая папка кандидатов (перезатираем прошлую генерацию)
        var candDir = Path.Combine(personas.AssetsDir, id, "candidates");
        try { if (Directory.Exists(candDir)) Directory.Delete(candDir, recursive: true); } catch { }
        Directory.CreateDirectory(candDir);

        var files = new List<string>();
        foreach (var img in generated)
        {
            var ext = ImageAssetHelper.ExtFor(img.ContentType);
            var name = $"cand-{Guid.NewGuid():N}{ext}";
            await System.IO.File.WriteAllBytesAsync(Path.Combine(candDir, name), img.Bytes);
            files.Add(name);
        }
        return Ok(new { candidates = files });
    }

    // Выбрать кандидата как аватар персоны: делаем основным, чистим остальных кандидатов.
    public async Task<ActionResult<Persona>> SelectAvatarAsync(string userId, string id, SelectAvatarRequest req)
    {
        var persona = personas.Get(id, userId);
        if (persona is null) return NotFound();
        if (string.IsNullOrWhiteSpace(req.File)) return BadRequest(new { error = "Не указан файл" });

        var dir = Path.Combine(personas.AssetsDir, id);
        var candPath = Path.Combine(dir, "candidates", Path.GetFileName(req.File));
        if (!System.IO.File.Exists(candPath)) return NotFound(new { error = "Кандидат не найден" });

        var ext = Path.GetExtension(candPath);
        var fileName = $"avatar-{Guid.NewGuid():N}{ext}";   // cache-busting
        System.IO.File.Copy(candPath, Path.Combine(dir, fileName), overwrite: true);

        // Удаляем прежний аватар (с его миниатюрами) и всю папку кандидатов
        personas.DeleteAvatarAssets(id, persona.Avatar.ImageFile);
        try { Directory.Delete(Path.Combine(dir, "candidates"), recursive: true); } catch { }

        var updated = personas.SetAvatarImage(id, userId, fileName);
        await Broadcast(userId, persona, "updated", id);
        return Ok(updated);
    }

    // Фото-промпт аватара по умолчанию — из имени и описания персоны
    private static string BuildAvatarPrompt(Persona persona)
    {
        var who = string.IsNullOrWhiteSpace(persona.Description)
            ? persona.Name
            : $"{persona.Name}, {persona.Description}";
        return $"Photorealistic portrait photo of {who}. Head and shoulders, looking at camera, " +
               "clean solid background, soft studio lighting, natural skin, friendly expression, " +
               "high detail, sharp focus, square crop.";
    }

    // Фото-аватар автоматически, best-effort (создание персоны не срывается из-за картинки).
    // Общий путь для всех авто/LLM-сценариев создания, где человек не выбирает аватар сам —
    // quick-create одной персоны, пакетная команда из ai/team.
    // Не получилось (провайдера нет, отказ, сбой) — персона остаётся с инициалами, а аватар
    // догонит её из очереди, когда генерация заработает.
    // initiator — тот, кто подал создание персоны (через CreateAsync или quick-create из UI):
    // человек или агент; дальше он идёт и в запись траты роутера, и в заявку очереди
    // (S-SPEND-2c, S-SPEND-8). Параметр обязательный: здесь он не вычисляется
    // actorUserId — актор траты (п.2 хвоста R-S-SPEND-2): называет его вызывающий через
    // CreateAsync — в MCP это актор хода, а не владелец песочницы; не назван (REST,
    // quick-create) — актор равняется обратившемуся
    public async Task<Persona> TryAutoGenerateAvatarAsync(string userId, Persona persona, string? avatarPrompt,
        string initiator, string? actorUserId = null)
    {
        var prompt = string.IsNullOrWhiteSpace(avatarPrompt)
            ? BuildAvatarPrompt(persona)
            : $"Photorealistic portrait photo. {avatarPrompt.Trim()}";

        // Вертикаль генерации выключена (её сервисов нет) или провайдера нет: персона остаётся
        // с инициалами, а догонять аватар нечем — очередь принадлежит той же вертикали
        if (images is null || !images.EnabledFor(Services.Images.ImagePlaces.PersonaAvatar))
            return EnqueueAvatarBackfill(userId, persona, prompt, initiator, actorUserId);
        try
        {
            var (spendOwner, spendActor, spendProject) = AvatarSpendAttribution(persona, userId, actorUserId);
            var generated = await images.GenerateManyAsync(
                Services.Images.ImagePlaces.PersonaAvatar, prompt, 1, spendOwner, initiator,
                spendActor, spendProject, ct: CancellationToken.None);
            if (generated.Count == 0) return EnqueueAvatarBackfill(userId, persona, prompt, initiator, actorUserId);
            var dir = Path.Combine(personas.AssetsDir, persona.Id);
            Directory.CreateDirectory(dir);
            var fileName = $"avatar-{Guid.NewGuid():N}{ImageAssetHelper.ExtFor(generated[0].ContentType)}";
            await System.IO.File.WriteAllBytesAsync(Path.Combine(dir, fileName), generated[0].Bytes);
            return personas.SetAvatarImage(persona.Id, persona.OwnerId, fileName);
        }
        catch
        {
            return EnqueueAvatarBackfill(userId, persona, prompt, initiator, actorUserId);
        }
    }

    // Инициатор и атрибуция траты сохраняются вместе с заявкой: догоняющая генерация идёт в
    // другом потоке и сама их решить не может (S-SPEND-8, п.1 хвоста R-S-SPEND-2). Атрибуция —
    // та же AvatarSpendAttribution, что у интерактивной генерации: догоняющая запись проектной
    // персоны попадает в тот же разрез по проекту и называет того же актора. Ключом заявки
    // остаётся владелец сущности (по нему Resolve сверяет, что персона не ушла к другому)
    private Persona EnqueueAvatarBackfill(string userId, Persona persona, string prompt, string initiator,
        string? actorUserId = null)
    {
        // Очереди догона нет вместе с выключенной вертикалью images — просить догон нечего
        if (imageBackfill is null) return persona;

        var (_, spendActor, spendProject) = AvatarSpendAttribution(persona, userId, actorUserId);
        imageBackfill.Enqueue(Services.Images.ImageBackfillKinds.PersonaAvatar,
            persona.Id, string.IsNullOrEmpty(persona.OwnerId) ? userId : persona.OwnerId, prompt, initiator,
            spendActor, spendProject);
        return persona;
    }

    // --- Привязки ---

    // Полная замена набора привязок (PUT-семантика; дёргается MCP personas_bindings_set).
    // callerRole/projectId — сужение для не-владельца общего проекта (W3-B5a доработка, хвост 1
    // возврата 5a794ef5): личные привязки владельца не-владелец не удаляет и не подменяет
    // (403, тот же NonOwnerBindingEditDenied); повторённые запросом дословно — остаются как есть
    // (id и даты не заменяются): полная замена участника — только проектной части набора.
    // Роль по умолчанию — Owner: MCP-тулсет действует в пространстве владельца (его ключ —
    // ownerId из токена), сужения у него нет, поведение не меняется.
    public async Task<ActionResult<IReadOnlyList<PersonaBinding>>> SetBindingsAsync(string userId,
        string id, List<PersonaBindingRequest>? bindingRequests,
        ProjectRole callerRole = ProjectRole.Owner, string? projectId = null)
    {
        var persona = personas.Get(id, userId);
        if (persona is null) return NotFound();

        var requested = new List<PersonaBinding>();
        foreach (var b in bindingRequests ?? [])
        {
            var (binding, parseError) = ParseBinding(b);
            if (binding is null) return BadRequest(new { error = parseError });
            requested.Add(binding);
        }

        var kept = new List<PersonaBinding>();
        if (callerRole != ProjectRole.Owner)
        {
            var existing = persona.Bindings ?? [];
            // Существующие: личная привязка вне запроса — «удаление» (403), с изменёнными
            // полями — «подмена» (403); дословная копия — остаётся оригинальным объектом.
            foreach (var e in existing)
            {
                var mirror = requested.FirstOrDefault(r => SameBindingShape(r, e));
                if (mirror is not null && SameBindingContent(mirror, e)) { kept.Add(e); continue; }
                if (bindings.NonOwnerBindingEditDenied(callerRole, projectId, e, e)
                        is (int deniedStatus, string deniedError))
                    return StatusCode(deniedStatus, new { error = deniedError });
            }
            // Запрошенные: совпадение по ключу дубликата с существующей — «подмена» (текущая
            // как current), остальное — новые (тот же метод, current=null).
            foreach (var r in requested)
            {
                if (kept.Any(e => SameBindingShape(e, r))) continue;
                var current = existing.FirstOrDefault(b => SameBindingShape(b, r));
                if (bindings.NonOwnerBindingEditDenied(callerRole, projectId, r, current)
                        is (int deniedStatus, string deniedError))
                    return StatusCode(deniedStatus, new { error = deniedError });
            }
        }

        var list = new List<PersonaBinding>(kept);
        foreach (var b in requested)
        {
            if (kept.Any(e => SameBindingShape(e, b))) continue; // дословная копия владельца — в сторе её оригинал
            var err = await bindings.ValidateAsync(userId, b, list, persona);
            if (err is not null) return BadRequest(new { error = err });
            list.Add(b);
        }
        var updated = personas.UpdateBindings(id, userId, list);
        await Broadcast(userId, persona, "updated", id);
        return Ok(updated.Bindings ?? []);
    }

    // Идентичность привязки запроса и существующей: тот же ключ дубликата, что в ValidateAsync
    // (type+target+path). Содержание — с condition и mode: равное содержание значит, что копия
    // запроса дословно сохраняет привязку владельца, а не подменяет её.
    private static bool SameBindingShape(PersonaBinding a, PersonaBinding b) =>
        a.Type == b.Type
        && string.Equals(a.Target, b.Target, StringComparison.OrdinalIgnoreCase)
        && string.Equals(a.Path ?? "", b.Path ?? "", StringComparison.OrdinalIgnoreCase);

    private static bool SameBindingContent(PersonaBinding a, PersonaBinding b) =>
        SameBindingShape(a, b)
        && string.Equals(a.Condition ?? "", b.Condition ?? "", StringComparison.Ordinal)
        && a.Mode == b.Mode;

    // Авто-подбор и сохранение привязок для свежесозданной персоны (best-effort).
    // Подобранное ДОПОЛНЯЕТ существующие (явные из запроса и посевные): UpdateBindings
    // заменяет список целиком, отдавать ему только новых кандидатов — молчаливая потеря.
    // callerRole/projectId — то же сужение кандидатов, что у SuggestBindingsAsync (W3-B5b
    // доработка): создающий-участник не получает через подбор личных целей владельца.
    public async Task<Persona> TryAutoBindAsync(string userId, Persona persona,
        ProjectRole callerRole = ProjectRole.Owner, string? projectId = null, CancellationToken ct = default)
    {
        try
        {
            var candidates = await SuggestBindingsAsync(userId, persona,
                callerRole: callerRole, projectId: projectId, ct: ct);
            if (candidates.Count > 0)
                return personas.UpdateBindings(persona.Id, userId,
                    (persona.Bindings ?? []).Concat(candidates).ToList());
        }
        catch (Exception ex)
        {
            log.LogWarning(ex, "autoBindings: подбор привязок для {Persona} не удался", persona.Id);
        }
        return persona;
    }

    // Типовые умения специальности → личные привязки персоны (кнопка «Применить типовые» для
    // существующих). A2 (разрез §2 «Типовые умения»): Skill-часть профиля больше НЕ материализуется
    // — Skill-умения наследуются в рантайме (PersonaBindingsService.EffectiveBindings), копия
    // в сторе была бы тем, от чего этот шаг отказался; существующие копии снимает миграция A1b-шага.
    // Остаётся AI-часть (Knowledge/Project/…): one-shot подбор конкретных целей — она была и
    // остаётся копией (§7 разреза: «их проектные, наследовать нечего»). Дубликаты и недоступные
    // цели отбрасывает валидация. Возвращает персону и число ДОБАВЛЕННЫХ привязок (0 — профиль
    // пуст, Skill-only или ничего не подошло). Сбой (например, недоступность AI-подбора) пробрасывает
    // наружу: вызывающий сам решает семантику — создание персоны глотает его (best-effort),
    // а кнопка «Применить типовые» отдаёт ошибку, иначе её ветка «Не удалось применить»
    // недостижима (до записи привязок сбой ничего не меняет).
    // callerRole/projectId — сужение целей для не-владельца общего проекта (W3-B5b, разрез
    // §3.1 строка «apply-defaults», И-4): типовой профиль материализуется только в цели,
    // разрешённые вызывающему (тот же NonOwnerBindingEditDenied, что у записи привязки);
    // личных целей владельца и mcp/плагин-целей участник персоне не добавляет. Роль по
    // умолчанию — Owner: MCP-тулсет действует в пространстве владельца, сужения нет;
    // создание проектной персоны участником передаёт роль из области запроса (доработка
    // ревью aaf13fce — CreateAsync и кнопка «Применить типовые»).
    public async Task<(Persona Persona, int Applied)> MaterializeDefaultBindingsAsync(string userId,
        Persona persona, ProjectRole callerRole = ProjectRole.Owner, string? projectId = null,
        CancellationToken ct = default)
    {
        if (persona.Specialty == PersonaSpecialty.None) return (persona, 0);
        var profile = specialtySettings.EffectiveDefaultBindings(userId, persona.Specialty);
        if (profile.Count == 0) return (persona, 0);

        var accepted = new List<PersonaBinding>(persona.Bindings ?? []);
        var added = new List<PersonaBinding>();

        // A2: Skill-часть профиля здесь не материализуется — она наследуется в рантайме
        // (PersonaBindingsService.EffectiveBindings). Возврат этого цикла вернул бы копию,
        // от которой шаг отказался (тест MaterializeDefaultBindings_SkillНeМатериализуется краснеет).
        var aiEntries = profile.Where(e => e.Type != PersonaBindingType.Skill).ToList();
        if (aiEntries.Count > 0)
            added.AddRange(await SuggestBindingsAsync(userId, persona, profile: aiEntries, acceptedSeed: accepted,
                callerRole: callerRole, projectId: projectId, ct: ct));

        if (added.Count > 0)
            persona = personas.UpdateBindings(persona.Id, userId,
                (persona.Bindings ?? []).Concat(added).ToList());
        return (persona, added.Count);
    }

    // Подбор кандидатов-привязок: каталог целей владельца + профиль персоны → one-shot LLM
    // (строгий JSON-массив, ретрай как в quick-create), невалидные кандидаты отбрасываются.
    // userPrompt задан — генерация под свободный запрос пользователя, иначе подбор под роль.
    // profile задан — материализация типовых умений роли: AI подбирает только ЦЕЛИ типов
    // профиля (по одному на запись), условие и режим подставляются из профиля сервером.
    // acceptedSeed — уже подготовленные к добавлению привязки: валидация дубликатов
    // должна видеть их рядом с текущими привязками персоны.
    // callerRole/projectId — сужение кандидатов для не-владельца общего проекта (W3-B5b,
    // разрез §3.1 строка «suggest/generate», И-4): кандидат отбрасывается тем же
    // NonOwnerBindingEditDenied ДО валидации и до ответа — праву отказа не мешает ни
    // валидность цели, ни её отсутствие в каталоге. Роль по умолчанию — Owner: MCP-тулсет
    // действует в пространстве владельца, сужения нет; авто-подбор при создании получает
    // роль вызывающего из области запроса (доработка ревью aaf13fce — CreateAsync,
    // TryAutoBindAsync, quick-create).
    public async Task<List<PersonaBinding>> SuggestBindingsAsync(string userId, Persona persona,
        string? userPrompt = null, IReadOnlyList<SpecialtyDefaultBinding>? profile = null,
        List<PersonaBinding>? acceptedSeed = null,
        ProjectRole callerRole = ProjectRole.Owner, string? projectId = null,
        CancellationToken ct = default)
    {
        // Полный каталог знаний (датасеты проектов/заметок + прочие доступные Dify-датасеты) —
        // валидация всё равно принимает любой из KnowledgeTargetsAsync, каталог промпта не должен быть уже
        var datasets = await bindings.KnowledgeTargetsAsync(userId);
        var prompt = profile is not null
            ? BuildProfilePrompt(userId, persona, datasets, profile)
            : BuildSuggestPrompt(userId, persona, datasets, userPrompt);
        var model = oneShot.NormalizeModel(config["Notes:AiModel"] ?? config["Tasks:AiModel"] ?? "haiku");

        List<SuggestRaw>? raws = null;
        for (var attempt = 1; attempt <= 2 && raws is null; attempt++)
        {
            var raw = await cheap.RunAsync(Services.Llm.LocalActionCatalog.PersonaBindingsSuggest,
                prompt, model, userId, jsonFormat: "json", ct: ct);
            raws = ParseSuggestArray(raw);
            if (raws is null)
                log.LogWarning("suggest bindings: ответ не распознан (попытка {Attempt}); сырой ответ: {Raw}",
                    attempt, raw.Length > 600 ? raw[..600] + "…" : raw);
        }
        if (raws is null) return [];

        var accepted = new List<PersonaBinding>(acceptedSeed ?? persona.Bindings ?? []);
        var result = new List<PersonaBinding>();

        if (profile is not null)
        {
            // Слоты профиля: на каждую запись — максимум одна привязка её типа; чужие
            // типы AI (сверх профиля) отбрасываются. Условие и режим — из профиля роли,
            // их формулирует админ, а не модель.
            var slots = profile.Select(e => (Entry: e, Used: false)).ToList();
            foreach (var r in raws.Take(profile.Count))
            {
                var (binding, _) = ParseBinding(new PersonaBindingRequest(
                    r.Type ?? "", r.Target ?? "", r.Path, "", "auto"));
                if (binding is null) continue;
                // W3-B5b: чужая цель отбрана по праву до валидации и до занятия слота
                // (тот же метод И-4) — слот остаётся свободным для разрешённой цели.
                if (bindings.NonOwnerBindingEditDenied(callerRole, projectId, binding) is not null) continue;
                var index = -1;
                for (var i = 0; i < slots.Count; i++)
                    if (!slots[i].Used && slots[i].Entry.Type == binding.Type) { index = i; break; }
                if (index < 0) continue;
                slots[index] = (slots[index].Entry, true);
                binding.Condition = slots[index].Entry.Condition;
                binding.Mode = slots[index].Entry.Mode;
                var err = await bindings.ValidateAsync(userId, binding, accepted, persona);
                if (err is not null) continue;
                accepted.Add(binding);
                result.Add(binding);
            }
            return result;
        }

        foreach (var r in raws.Take(5))
        {
            var (binding, _) = ParseBinding(new PersonaBindingRequest(
                r.Type ?? "", r.Target ?? "", r.Path, r.Condition, r.Mode ?? "auto"));
            if (binding is null) continue;
            // W3-B5b: сужение кандидатов не-владельца — тот же NonOwnerBindingEditDenied
            // до валидации и до ответа (разрез §3.1, И-4).
            if (bindings.NonOwnerBindingEditDenied(callerRole, projectId, binding) is not null) continue;
            var err = await bindings.ValidateAsync(userId, binding, accepted, persona);
            if (err is not null) continue;
            accepted.Add(binding);
            result.Add(binding);
        }
        return result;
    }

    private string BuildSuggestPrompt(string userId, Persona persona,
        IReadOnlyList<(string Id, string Label, string? ProjectId)> datasets, string? userPrompt = null)
    {
        var hasUserPrompt = !string.IsNullOrWhiteSpace(userPrompt);
        var sb = new System.Text.StringBuilder();
        sb.AppendLine(hasUserPrompt
            ? "Составь AI-персоне привязку(и) — источники знаний, навыки и инструменты — по запросу пользователя. " +
              "Выбирай ТОЛЬКО из каталога ниже (target — точный id из каталога)."
            : "Подбери AI-персоне источники знаний и правила («привязки») под её роль. " +
              "Выбирай ТОЛЬКО из каталога ниже (target — точный id из каталога).");
        sb.AppendLine($"\nПерсона: {persona.Role ?? "без роли"} ({persona.Name}).");
        if (!string.IsNullOrWhiteSpace(persona.Description))
            sb.AppendLine($"Кто это: {persona.Description.Trim()}");
        // Характер: у персон с контрактом (P1) источник правды — Contract.Character,
        // SystemPrompt — legacy-фолбэк
        var personaCharacter = persona.Contract?.Character ?? persona.SystemPrompt;
        if (!string.IsNullOrWhiteSpace(personaCharacter))
        {
            var character = personaCharacter.Trim();
            if (character.Length > 800) character = character[..800] + "…";
            sb.AppendLine($"Характер: {character}");
        }

        if (hasUserPrompt)
            sb.AppendLine($"\nЗапрос пользователя (главный ориентир — построй привязку(и) под него): {userPrompt!.Trim()}");

        AppendBindingCatalog(sb, userId, datasets);

        sb.AppendLine("\nВерни ТОЛЬКО JSON-массив (без пояснений и markdown) из НЕ БОЛЕЕ 5 объектов:");
        sb.AppendLine("[{\"type\":\"project|projectPath|knowledge|notes|tool|skill\",\"target\":\"id из каталога\"," +
                      "\"path\":\"папка (опционально; для projectPath обязательна)\"," +
                      "\"condition\":\"когда применять, 1-2 предложения по-русски\",\"mode\":\"auto\"}]");
        sb.AppendLine(hasUserPrompt
            ? "Построй привязку(и) под запрос пользователя, опираясь на каталог; " +
              "если запрос не покрывается ни одной целью каталога — верни []."
            : "Бери только цели, реально полезные роли персоны; если подходящих нет — верни [].");
        return sb.ToString();
    }

    // Каталог целей владельца — общий блок промптов подбора привязок (роль/запрос/профиль роли)
    private void AppendBindingCatalog(System.Text.StringBuilder sb, string userId,
        IReadOnlyList<(string Id, string Label, string? ProjectId)> datasets)
    {
        sb.AppendLine("\nКаталог целей:");
        var ownProjects = projects.GetByOwner(userId);
        if (ownProjects.Count > 0)
        {
            sb.AppendLine("Проекты (type \"project\", target = id; конкретная папка проекта — " +
                          "type \"projectPath\", target = id + обязательный path):");
            foreach (var p in ownProjects.Take(20)) sb.AppendLine($"- {p.Id} — {p.Name}");
        }
        if (datasets.Count > 0)
        {
            sb.AppendLine("Базы знаний (type \"knowledge\", target = id):");
            foreach (var d in datasets.Take(20)) sb.AppendLine($"- {d.Id} — {d.Label}");
        }
        var sources = notes?.GetSources(userId) ?? [];
        if (sources.Count > 0)
        {
            sb.AppendLine("Источники заметок (type \"notes\", target = key):");
            foreach (var s in sources.Take(20)) sb.AppendLine($"- {s.Key} — {s.Label}");
        }
        var globalSkills = skills.GetGlobalSkills();
        if (globalSkills.Count > 0)
        {
            sb.AppendLine("Скиллы (type \"skill\", target = имя):");
            foreach (var s in globalSkills.Take(20))
            {
                var desc = s.Description.Length > 120 ? s.Description[..120] + "…" : s.Description;
                sb.AppendLine($"- {s.Name} — {desc}");
            }
        }
        sb.AppendLine("Инструменты (type \"tool\", target = ключ):");
        foreach (var kv in bindings.ToolCatalogFor(userId))
            sb.AppendLine($"- {kv.Key} — {kv.Value.Label}: {kv.Value.Hint}");
    }

    // Промпт материализации типовых умений роли: AI подбирает КОНКРЕТНУЮ цель каждого
    // типа из профиля; условие и режим модель не формулирует — их подставит сервер из
    // профиля. Сверх профиля брать нечего: список типов закрыт.
    private string BuildProfilePrompt(string userId, Persona persona,
        IReadOnlyList<(string Id, string Label, string? ProjectId)> datasets,
        IReadOnlyList<SpecialtyDefaultBinding> profile)
    {
        var sb = new System.Text.StringBuilder();
        sb.AppendLine("Материализуй типовые привязки AI-персоны: для каждого типа из профиля подбери " +
                      "ОДНУ конкретную цель из каталога ниже (target — точный id из каталога).");
        sb.AppendLine($"\nПерсона: {persona.Role ?? "без роли"} ({persona.Name}).");
        if (!string.IsNullOrWhiteSpace(persona.Description))
            sb.AppendLine($"Кто это: {persona.Description.Trim()}");
        if (persona.Scope == PersonaScope.Project && !string.IsNullOrEmpty(persona.ProjectId))
            sb.AppendLine($"Персона проектная (её проект: {persona.ProjectId}) — Project/ProjectPath к другим проектам не подбирай.");

        sb.AppendLine("\nПрофиль роли (по одной цели на строку):");
        foreach (var entry in profile)
        {
            var line = $"- {WireBindingType(entry.Type)}";
            if (!string.IsNullOrWhiteSpace(entry.Condition))
                line += $" — когда: {entry.Condition.Trim()}";
            sb.AppendLine(line);
        }

        AppendBindingCatalog(sb, userId, datasets);

        sb.AppendLine("\nВерни ТОЛЬКО JSON-массив (без пояснений и markdown):");
        sb.AppendLine("[{\"type\":\"project|projectPath|knowledge|notes|tool|skill|projectPersonas|projectTasks\"," +
                      "\"target\":\"id из каталога\",\"path\":\"папка (для projectPath обязательна)\"}]");
        sb.AppendLine("Если для какого-то типа в каталоге нет подходящей цели — пропусти его. " +
                      "Ничего сверх профиля не добавляй.");
        return sb.ToString();
    }

    // Wire-имя типа привязки (camelCase, как в конвертере персон) — для промптов подбора
    private static string WireBindingType(Models.PersonaBindingType type) =>
        JsonNamingPolicy.CamelCase.ConvertName(type.ToString());

    // Парс JSON-массива из ответа модели (устойчиво к преамбуле/markdown-fence)
    private static List<SuggestRaw>? ParseSuggestArray(string raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        var start = raw.IndexOf('[');
        if (start < 0) return null;
        int depth = 0; bool inStr = false, esc = false;
        for (var i = start; i < raw.Length; i++)
        {
            var c = raw[i];
            if (inStr)
            {
                if (esc) esc = false;
                else if (c == '\\') esc = true;
                else if (c == '"') inStr = false;
                continue;
            }
            if (c == '"') inStr = true;
            else if (c == '[') depth++;
            else if (c == ']' && --depth == 0)
            {
                try
                {
                    return JsonSerializer.Deserialize<List<SuggestRaw>>(raw[start..(i + 1)],
                        new JsonSerializerOptions { PropertyNameCaseInsensitive = true });
                }
                catch (JsonException) { return null; }
            }
        }
        return null;
    }

    private sealed record SuggestRaw(string? Type, string? Target, string? Path, string? Condition, string? Mode);

    // --- Автоматизации (тела POST/PUT/DELETE /automation) ---

    internal const string ChildAutomationRefusal = "В детском режиме автоматика персон недоступна.";

    // Добавить правило (мгновенное сохранение)
    public async Task<ActionResult<PersonaAutomationRule>> AddAutomationRuleAsync(string userId,
        string id, AutomationRuleRequest req)
    {
        // П.18 (ADR-041): у персон детского владельца автоматика не создаётся — правило само
        // запускало бы ходы без ребёнка у экрана. Раньше поиска персоны: отказ не зависит от неё.
        if (childGate?.IsChild(userId) == true) return StatusCode(403, new { error = ChildAutomationRefusal });
        var persona = personas.Get(id, userId);
        if (persona is null) return NotFound();
        // Валидация projectId в triggerArgs
        var error = ValidateTriggerProjectId(persona, req);
        if (error is not null) return BadRequest(new { error });
        var rule = ParseRule(req);
        // Идемпотентность: повторный вызов с теми же параметрами (ретрай MCP-инструмента,
        // автопродолжение цикла, повтор хода после сбоя) не плодит дубль — если правило с той
        // же сигнатурой уже есть, возвращаем существующее вместо создания второго.
        var dup = persona.AutomationRules?.FirstOrDefault(r => AutomationSignature(r) == AutomationSignature(rule));
        if (dup is not null) return Ok(dup);
        var list = new List<PersonaAutomationRule>(persona.AutomationRules ?? []) { rule };
        personas.UpdateRules(id, userId, list);
        await Broadcast(userId, persona, "updated", id);
        return Ok(rule);
    }

    // Изменить одно правило (partial-merge: null-поля наследуются от текущего)
    public async Task<ActionResult<PersonaAutomationRule>> UpdateAutomationRuleAsync(string userId,
        string id, string ruleId, AutomationRuleRequest req)
    {
        if (childGate?.IsChild(userId) == true) return StatusCode(403, new { error = ChildAutomationRefusal });
        var persona = personas.Get(id, userId);
        if (persona is null) return NotFound();
        var current = persona.AutomationRules?.FirstOrDefault(r => r.Id == ruleId);
        if (current is null) return NotFound(new { error = "Правило не найдено" });

        // Валидация projectId — учитываем как новые, так и текущие параметры
        var error = ValidateTriggerProjectId(persona, req, current);
        if (error is not null) return BadRequest(new { error });

        var merged = ParseRule(req, current);
        var list = (persona.AutomationRules ?? []).Select(r => r.Id == ruleId ? merged : r).ToList();
        personas.UpdateRules(id, userId, list);
        await Broadcast(userId, persona, "updated", id);
        return Ok(merged);
    }

    public async Task<IActionResult> DeleteAutomationRule(string userId, string id, string ruleId)
    {
        var persona = personas.Get(id, userId);
        if (persona is null) return NotFound();
        var list = persona.AutomationRules?.Where(r => r.Id != ruleId).ToList();
        if (list is null || list.Count == (persona.AutomationRules?.Count ?? 0))
            return NotFound(new { error = "Правило не найдено" });
        personas.UpdateRules(id, userId, list);
        await Broadcast(userId, persona, "updated", id);
        return NoContent();
    }

    // Сигнатура правила для дедупа: тип и аргументы триггера, тяжесть и инструкция действия, имя.
    // Полное совпадение = дубль (защита от повторных POST при ретраях/сбоях хода).
    private static string AutomationSignature(PersonaAutomationRule r) =>
        string.Join("",
            r.Trigger.Type,
            JsonSerializer.Serialize(r.Trigger.Args),
            r.Action.Weight,
            r.Action.Instruction?.Trim() ?? "",
            r.Name.Trim());

    // Валидация projectId в triggerArgs: для File/GitCommit-триггера нужна
    // Project/ProjectPath-привязка, для остальных — любая.
    // Возвращает null при успехе или текст ошибки для 400.
    private string? ValidateTriggerProjectId(Persona persona, AutomationRuleRequest req,
        PersonaAutomationRule? current = null)
    {
        var triggerArgs = req.TriggerArgs ?? current?.Trigger.Args;
        if (triggerArgs is null) return null;
        var projectId = triggerArgs.TryGetValue("projectId", out var el) ? el.GetString() : null;
        if (string.IsNullOrWhiteSpace(projectId)) return null;

        var triggerType = req.TriggerType ?? current?.Trigger.Type;
        var isFileTrigger = triggerType is AutomationTriggerType.File or AutomationTriggerType.GitCommit;

        if (isFileTrigger)
        {
            if (!bindings.HasFileBindingToProject(persona, projectId))
                return $"Для триггера {triggerType} с projectId нужна привязка Project или ProjectPath к проекту «{projects.GetById(projectId)?.Name ?? projectId}»";
        }
        else
        {
            if (!bindings.HasAnyBindingToProject(persona, projectId))
                return $"Для правила с projectId нужна привязка Project, ProjectPath или ProjectTasks к проекту «{projects.GetById(projectId)?.Name ?? projectId}»";
        }
        return null;
    }

    // Маппинг DTO → модель правила. existing передаётся при обновлении — Id/CreatedAt и
    // null-поля (Args/Condition/Weight/…) наследуются от текущего правила.
    internal static PersonaAutomationRule ParseRule(AutomationRuleRequest req,
        PersonaAutomationRule? existing = null)
    {
        var cond = new AutomationCondition
        {
            OnlyIf = req.ConditionOnlyIf,
            QuietFrom = req.QuietFrom,
            QuietTo = req.QuietTo,
            MinIntervalMinutes = req.MinIntervalMinutes,
        };
        return new PersonaAutomationRule
        {
            Id = existing?.Id ?? Guid.NewGuid().ToString(),
            CreatedAt = existing?.CreatedAt ?? DateTime.UtcNow,
            Enabled = req.Enabled ?? existing?.Enabled ?? true,
            Name = string.IsNullOrWhiteSpace(req.Name) ? (existing?.Name ?? "Правило") : req.Name.Trim(),
            Trigger = new AutomationTrigger
            {
                Type = req.TriggerType ?? existing?.Trigger.Type ?? AutomationTriggerType.Timer,
                Args = req.TriggerArgs ?? existing?.Trigger.Args,
            },
            Condition = cond.IsEmpty ? null : cond,
            Action = new AutomationAction
            {
                Weight = req.ActionWeight ?? existing?.Action.Weight ?? AutomationActionWeight.Gate,
                Instruction = req.ActionInstruction ?? existing?.Action.Instruction ?? "",
                RememberInHistory = req.RememberInHistory ?? existing?.Action.RememberInHistory ?? false,
                // -1 (не передано) — унаследовать текущее значение / дефолт 1440 при создании;
                // null — явный выбор «бессрочно»; N>0 — TTL в минутах
                ExpiresAfterMinutes = req.ActionExpiresAfterMinutes == -1
                    ? existing?.Action.ExpiresAfterMinutes ?? 1440
                    : req.ActionExpiresAfterMinutes,
            },
            UpdatedAt = DateTime.UtcNow,
        };
    }

    // --- Голос (PUT /voice, POST ai/voice/candidates, автоподбор при создании) ---

    // Проверка голоса для записи. Строгая (текст ошибки — человеку или модели), в отличие от
    // пути озвучки: там кривое значение молча вырождается в дефолт, а здесь ошибку надо
    // показать. null/пустой объект — «снять голос», он валиден. Единственная копия правила:
    // ей пользуются и форма (REST), и агент (MCP personas_create/update).
    //
    // Темп у LiveTTS не отвергаем: он хранится и не применяется, а отказ сломал бы старые
    // формы и агента
    internal static string? VoiceError(PersonaVoice? voice)
    {
        if (voice is null || voice.IsEmpty) return null;
        if (!Services.Tts.TtsVoiceCatalog.IsKnown(voice.Voice))
            return string.IsNullOrWhiteSpace(voice.Voice)
                ? "Амплуа и темп задаются вместе с голосом"
                : $"Неизвестный голос синтеза: {voice.Voice}; допустимы: "
                  + string.Join(", ", Services.Tts.TtsVoiceCatalog.All.Select(v => v.Voice));
        if (!string.IsNullOrWhiteSpace(voice.Role)
            && !Services.Tts.TtsVoiceCatalog.SupportsRole(voice.Voice, voice.Role))
        {
            var roles = Services.Tts.TtsVoiceCatalog.RolesFor(voice.Voice);
            return roles.Count == 0
                ? $"Голос {voice.Voice} не поддерживает амплуа"
                : $"Голос {voice.Voice} не умеет «{voice.Role}»; доступны: {string.Join(", ", roles)}";
        }
        if (voice.Speed is { } speed and (< 0.1 or > 3.0))
            return "Темп речи допустим в диапазоне 0.1–3.0";
        return null;
    }

    // Голос персоны в голосовом режиме. Пустой объект (или null) снимает голос — персона
    // возвращается к голосу инстанса
    public async Task<ActionResult<Persona>> SetVoiceAsync(string userId, string id, PersonaVoice? voice)
    {
        if (personas.Get(id, userId) is null) return NotFound();
        if (VoiceError(voice) is { } error)
            return BadRequest(new { error });

        var persona = personas.SetVoice(id, userId, voice);
        // Как и все соседние мутации: смена голоса должна долетать до других вкладок и
        // списка персон, иначе там останется прежний голос до перезагрузки
        await Broadcast(userId, persona, "updated", id);
        return Ok(persona);
    }

    public enum VoicePickOutcome { Picked, NoneFits, Unrecognized }

    // Исход подбора: модель выбрала голос, честно сказала «ничего не подходит» или ответила
    // мусором (Raw — для лога и диагностики вызывающего)
    public sealed record VoicePick(VoicePickOutcome Outcome, string? Voice, string? Role, string Raw);

    // Подбор голоса по характеру персоны (one-shot LLM) для автоподбора при создании. Сбой
    // вызова пробрасывается — автоподбор его глотает
    public async Task<VoicePick> PickVoiceAsync(string userId, AiVoiceRequest req, CancellationToken ct = default)
    {
        var raw = await RunVoicePromptAsync(userId, BuildVoicePrompt(req), ct);

        if (ParseVoiceAnswer(raw) is { } picked)
            return new VoicePick(VoicePickOutcome.Picked, picked.Voice, picked.Role, raw);
        return raw.Contains("none", StringComparison.OrdinalIgnoreCase)
            ? new VoicePick(VoicePickOutcome.NoneFits, null, null, raw)
            : new VoicePick(VoicePickOutcome.Unrecognized, null, null, raw);
    }

    // Один вызов модели на оба подбора: модель и маршрут у них общие (действие PersonaVoice)
    private Task<string> RunVoicePromptAsync(string userId, string prompt, CancellationToken ct)
    {
        var model = oneShot.NormalizeModel(config["Notes:AiModel"] ?? config["Tasks:AiModel"] ?? "haiku");
        return cheap.RunAsync(Services.Llm.LocalActionCatalog.PersonaVoice, prompt, model, userId, ct: ct);
    }

    // Сколько обычных голосов форма показывает за один заход
    public const int VoiceCandidateCount = 3;

    // Кандидат подбора для формы: голос, амплуа и одна строка «почему подходит»
    public sealed record VoiceCandidate(string Voice, string? Role, string Why);

    // Исход подбора кандидатов. Live — отдельный живой вариант (LiveTTS), форма показывает
    // его с ценой. Exhausted — непоказанных обычных голосов после этого захода не осталось,
    // «Подобрать ещё» больше нечего предложить
    public sealed record VoiceCandidates(VoicePickOutcome Outcome, IReadOnlyList<VoiceCandidate> Candidates,
        VoiceCandidate? Live, bool Exhausted, string Raw);

    // Подбор нескольких кандидатов для кнопки «Подобрать под персону». В отличие от
    // автоподбора (PickVoiceAsync) здесь человек выбирает сам, поэтому живой голос
    // предлагается — но отдельной строкой, а не вперемешку с обычными. exclude — уже
    // показанные голоса: их нет ни в промпте, ни в разборе ответа
    public async Task<VoiceCandidates> PickVoiceCandidatesAsync(string userId, AiVoiceRequest req,
        IEnumerable<string>? exclude, CancellationToken ct = default)
    {
        var shown = NormalizeShown(exclude);
        var general = Services.Tts.TtsVoiceCatalog.All
            .Where(v => AutoPickable(v.Voice) && !shown.Contains(v.Voice)).ToList();
        var live = Services.Tts.TtsVoiceCatalog.All
            .Where(v => v.Model == Services.Tts.TtsVoiceCatalog.LiveTts && !shown.Contains(v.Voice)).ToList();
        // Предлагать нечего — модель не зовём: запрос стоит денег, а ответ известен заранее
        if (general.Count == 0 && live.Count == 0)
            return new VoiceCandidates(VoicePickOutcome.NoneFits, [], null, true, "");

        var raw = await RunVoicePromptAsync(userId, BuildCandidatesPrompt(req, general, live), ct);
        var (candidates, liveCandidate) = ParseCandidates(raw, shown);
        var exhausted = general.Count <= candidates.Count;

        if (candidates.Count > 0 || liveCandidate is not null)
            return new VoiceCandidates(VoicePickOutcome.Picked, candidates, liveCandidate, exhausted, raw);
        return raw.Contains("none", StringComparison.OrdinalIgnoreCase)
            ? new VoiceCandidates(VoicePickOutcome.NoneFits, [], null, exhausted, raw)
            : new VoiceCandidates(VoicePickOutcome.Unrecognized, [], null, exhausted, raw);
    }

    // Показанные голоса — в каноне каталога (алиас madirus и madi_ru — один голос);
    // незнакомое молча выкидываем, длину списка режем: это тело запроса извне
    private static HashSet<string> NormalizeShown(IEnumerable<string>? exclude) =>
        (exclude ?? []).Take(64)
            .Select(Services.Tts.TtsVoiceCatalog.Canonical)
            .OfType<string>()
            .ToHashSet(StringComparer.OrdinalIgnoreCase);

    // Ответ модели на подбор кандидатов: по строке на кандидата, «ключ [амплуа] | почему».
    // Голос ищем ТОЛЬКО в части до разделителя: в пояснении легко встретить имя вроде
    // «Вера», и слово vera тихо стало бы живым голосом. Обычные — до трёх, без повторов и
    // без показанных; живой — первый подходящий LiveTTS.
    //
    // Строка, кончающаяся двоеточием, — не кандидат никогда (даже с разделителем внутри):
    // это преамбула вроде «Голоса для Vera:» или «Для Vera — три голоса:», и vera из неё
    // тихо стала бы живым голосом. Строка без разделителя — не кандидат, если в ответе есть
    // строки по формату. Ответ из одних голых ключей при этом разбирается как раньше
    internal static (IReadOnlyList<VoiceCandidate> Candidates, VoiceCandidate? Live) ParseCandidates(
        string raw, IReadOnlySet<string>? shown = null)
    {
        var candidates = new List<VoiceCandidate>();
        VoiceCandidate? live = null;
        if (string.IsNullOrWhiteSpace(raw)) return (candidates, live);

        var lines = raw.Split('\n');
        var anySeparated = lines.Any(l => SeparatorAt(l) >= 0);
        foreach (var line in lines)
        {
            // Двоеточие в конце — преамбула и при найденном разделителе: «Для Vera — три голоса:»
            if (line.TrimEnd().EndsWith(':')) continue;
            var sep = SeparatorAt(line);
            if (sep < 0 && anySeparated) continue;
            var key = sep < 0 ? line : line[..sep];
            var why = sep < 0 ? "" : line[(sep + 1)..].Trim().Trim('"', '«', '»').Trim();
            if (why.Length > 140) why = why[..140].TrimEnd() + "…";

            var words = System.Text.RegularExpressions.Regex.Matches(key, @"[A-Za-z_]+")
                .Select(m => m.Value).ToList();
            var voice = words.Select(Services.Tts.TtsVoiceCatalog.Canonical).FirstOrDefault(v => v is not null);
            if (voice is null || shown?.Contains(voice) == true) continue;
            if (candidates.Any(c => c.Voice == voice) || live?.Voice == voice) continue;

            var role = words.FirstOrDefault(w => Services.Tts.TtsVoiceCatalog.SupportsRole(voice, w));
            var candidate = new VoiceCandidate(voice, role, why);
            if (AutoPickable(voice))
            {
                if (candidates.Count < VoiceCandidateCount) candidates.Add(candidate);
            }
            else live ??= candidate;
        }
        return (candidates, live);
    }

    // Разделитель «ключ | почему»: модель пишет то черту, то длинное тире
    private static int SeparatorAt(string line)
    {
        var sep = line.IndexOf('|');
        return sep >= 0 ? sep : line.IndexOf('—');
    }

    internal static string BuildCandidatesPrompt(AiVoiceRequest req,
        IReadOnlyCollection<Services.Tts.TtsVoiceCatalog.VoiceInfo> general,
        IReadOnlyCollection<Services.Tts.TtsVoiceCatalog.VoiceInfo> live)
    {
        var sb = new System.Text.StringBuilder();
        sb.AppendLine("Подбери голоса синтеза речи, которыми может говорить персона-ассистент.");
        AppendPersona(sb, req);

        sb.AppendLine();
        sb.AppendLine("Обычные голоса (ключ · описание · пол · доступные амплуа):");
        AppendVoices(sb, general);
        if (live.Count > 0)
        {
            sb.AppendLine();
            sb.AppendLine("Живые голоса LiveTTS (ключ · описание · пол · доступные амплуа):");
            AppendVoices(sb, live);
        }

        sb.AppendLine();
        sb.AppendLine($"Выбери до {VoiceCandidateCount} лучших обычных голосов" +
                      (live.Count > 0 ? " и ОДИН живой голос последней строкой" : "") + ". " +
                      "Каждый — отдельной строкой в формате: ключ амплуа | почему подходит. " +
                      "Амплуа указывай только из списка доступных для этого голоса или не указывай вовсе. " +
                      "«Почему подходит» — коротко, по-русски, до 80 символов. " +
                      "Если ни один голос не подходит — ответь: none. " +
                      "Никакого другого текста.");
        return sb.ToString();
    }

    // Исход автоподбора: голос выбран; модель честно сказала «ничего не подходит»; подбор не
    // вышел (мусор в ответе или сбой вызова)
    public enum AutoVoiceResult { Picked, NoneFits, Failed }

    // Автоподбор голоса свежесозданной персоне, best-effort: модель промолчала, ответила
    // мусором или упала — персона остаётся без голоса (говорит голосом инстанса), создание
    // не срывается
    public async Task<(Persona Persona, AutoVoiceResult Result)> TryAutoVoiceAsync(string userId,
        Persona persona, CancellationToken ct = default)
    {
        try
        {
            var pick = await PickVoiceAsync(userId, new AiVoiceRequest(persona.Name, persona.Role,
                persona.Description, persona.Contract?.Character ?? persona.SystemPrompt,
                persona.Contract?.Tone), ct);
            switch (pick.Outcome)
            {
                case VoicePickOutcome.NoneFits:
                    return (persona, AutoVoiceResult.NoneFits);
                case VoicePickOutcome.Unrecognized:
                    log.LogWarning("автоподбор голоса: ответ не распознан для {Persona}; сырой ответ: {Raw}",
                        persona.Id, pick.Raw.Length > 600 ? pick.Raw[..600] + "…" : pick.Raw);
                    return (persona, AutoVoiceResult.Failed);
                default:
                    return (personas.SetVoice(persona.Id, userId,
                        new PersonaVoice { Voice = pick.Voice, Role = pick.Role }), AutoVoiceResult.Picked);
            }
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !ct.IsCancellationRequested)
        {
            log.LogWarning(ex, "автоподбор голоса для {Persona} не удался", persona.Id);
            return (persona, AutoVoiceResult.Failed);
        }
    }

    // Автоподбор предлагает ТОЛЬКО голоса general: LiveTTS дороже в ~1,5 раза и выбирается лишь
    // явно. Набор один и для промпта, и для разбора ответа — фильтра в одном промпте мало
    private static bool AutoPickable(string voice) =>
        Services.Tts.TtsVoiceCatalog.ModelFor(voice) == Services.Tts.TtsVoiceCatalog.General;

    // Ответ модели: «голос» либо «голос амплуа». Ищем ключ каталога по границам слова —
    // модель любит добавить объяснение, и подстрочный поиск увёл бы парсер не туда.
    // Голос LiveTTS в ответе — не голос: у проекта есть персоны «Вера» и handle sergey, и
    // слово vera из пояснения тихо выдало бы дорогую модель
    internal static (string Voice, string? Role)? ParseVoiceAnswer(string raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        var words = System.Text.RegularExpressions.Regex.Matches(raw, @"[A-Za-z_]+")
            .Select(m => m.Value).ToList();

        foreach (var word in words)
        {
            var voice = Services.Tts.TtsVoiceCatalog.Canonical(word);
            if (voice is null || !AutoPickable(voice)) continue;
            // Амплуа берём только рядом стоящее и только поддержанное этим голосом
            var role = words.FirstOrDefault(w => Services.Tts.TtsVoiceCatalog.SupportsRole(voice, w));
            return (voice, role);
        }
        return null;
    }

    internal static string BuildVoicePrompt(AiVoiceRequest req)
    {
        var sb = new System.Text.StringBuilder();
        sb.AppendLine("Подбери голос синтеза речи, которым будет говорить персона-ассистент.");
        AppendPersona(sb, req);

        sb.AppendLine();
        sb.AppendLine("Доступные голоса (ключ · описание · пол · доступные амплуа):");
        AppendVoices(sb, Services.Tts.TtsVoiceCatalog.All.Where(v => AutoPickable(v.Voice)));

        sb.AppendLine();
        sb.AppendLine("Ответь ОДНОЙ строкой: ключ голоса, либо ключ голоса и амплуа через пробел. " +
                      "Амплуа указывай только из списка доступных для этого голоса. " +
                      "Если ни один голос не подходит — ответь: none. " +
                      "Никаких пояснений.");
        return sb.ToString();
    }

    // Описание персоны и перечень голосов — общие у автоподбора и подбора кандидатов
    private static void AppendPersona(System.Text.StringBuilder sb, AiVoiceRequest req)
    {
        if (!string.IsNullOrWhiteSpace(req.Name)) sb.AppendLine($"Имя: {req.Name.Trim()}");
        if (!string.IsNullOrWhiteSpace(req.Role)) sb.AppendLine($"Роль: {req.Role.Trim()}");
        if (!string.IsNullOrWhiteSpace(req.Description)) sb.AppendLine($"Описание: {req.Description.Trim()}");
        if (!string.IsNullOrWhiteSpace(req.Character)) sb.AppendLine($"Характер: {req.Character.Trim()}");
        if (!string.IsNullOrWhiteSpace(req.Tone)) sb.AppendLine($"Тон: {req.Tone.Trim()}");
    }

    private static void AppendVoices(System.Text.StringBuilder sb,
        IEnumerable<Services.Tts.TtsVoiceCatalog.VoiceInfo> voices)
    {
        foreach (var v in voices)
        {
            var roles = v.Roles.Count > 0 ? string.Join(", ", v.Roles) : "нет";
            var gender = v.Gender == Services.Tts.TtsVoiceCatalog.Gender.Female ? "женский" : "мужской";
            sb.AppendLine($"{v.Voice} · {v.Label} · {gender} · амплуа: {roles}");
        }
    }

    // --- Общие хелперы (нужны и контроллеру, и http-тулсету) ---

    // Разбор DTO привязки: строковые type/mode → enum'ы, path нормализуется в валидации
    internal static (PersonaBinding? Binding, string? Error) ParseBinding(PersonaBindingRequest req)
    {
        if (!Enum.TryParse<Models.PersonaBindingType>(req.Type?.Trim(), true, out var type))
            return (null, $"Неизвестный тип привязки: {req.Type}");
        var mode = PersonaBindingMode.Auto;
        if (!string.IsNullOrWhiteSpace(req.Mode) && !Enum.TryParse(req.Mode.Trim(), true, out mode))
            return (null, $"Неизвестный режим привязки: {req.Mode}");
        return (new PersonaBinding
        {
            Type = type,
            Target = req.Target?.Trim() ?? "",
            Path = string.IsNullOrWhiteSpace(req.Path) ? null : req.Path.Trim(),
            Condition = req.Condition?.Trim() ?? "",
            Mode = mode,
        }, null);
    }

    internal static bool ValidColor(string? c) =>
        c is "yellow" or "orange" or "blue" or "green" or "purple" or "red" or "brown" or "cyan" or "pink";

    // Превращение заготовки в «своего» ассистента (план 2.8): Name/Role/Greeting или любой слот
    // характера поменян → статус нетронутой заготовки снимается. Посторонние поля (цвет, модель,
    // аватар, привязки) статус не трогают — карточка-приглашение не должна гаснуть от косметики.
    internal static bool IsCharacterRelevantChange(string beforeName, string? beforeRole,
        string? beforeGreeting, PersonaContract? beforeContract, Persona after) =>
        !string.Equals(beforeName, after.Name, StringComparison.Ordinal)
        || !string.Equals(beforeRole ?? "", after.Role ?? "", StringComparison.Ordinal)
        || !string.Equals(beforeGreeting ?? "", after.Greeting ?? "", StringComparison.Ordinal)
        || !SameCharacterContract(beforeContract, after.Contract);

    // Сравнение только слотов характера контракта (Character/Tone/MustDo/MustNot/OutputFormat/
    // SpeechExamples/Instructions); null-контракт трактуем как пустой. Списки — пословно.
    private static bool SameCharacterContract(PersonaContract? a, PersonaContract? b)
    {
        var ca = a ?? new PersonaContract();
        var cb = b ?? new PersonaContract();
        return Slot(ca.Character) == Slot(cb.Character)
            && Slot(ca.Tone) == Slot(cb.Tone)
            && Slot(ca.OutputFormat) == Slot(cb.OutputFormat)
            && Slot(ca.Instructions) == Slot(cb.Instructions)
            && ListSlot(ca.MustDo).SequenceEqual(ListSlot(cb.MustDo))
            && ListSlot(ca.MustNot).SequenceEqual(ListSlot(cb.MustNot))
            && ListSlot(ca.SpeechExamples).SequenceEqual(ListSlot(cb.SpeechExamples));

        static string Slot(string? s) => s ?? "";
        static IReadOnlyList<string> ListSlot(List<string>? xs) => xs is null ? Array.Empty<string>() : xs;
    }

    // Парс профиля доступа из запроса: null/пусто → «не менять» (out null),
    // валидная строка → значение, мусор → false (400 у вызывающего)
    internal static bool TryParseAccess(string? raw, out PersonaAccess? access)
    {
        access = null;
        if (string.IsNullOrWhiteSpace(raw)) return true;
        if (!Enum.TryParse<PersonaAccess>(raw, ignoreCase: true, out var parsed)) return false;
        access = parsed;
        return true;
    }

    // Валидация ячейки матрицы уровней персоны (ADR-007 §2): пусто — годится, иначе id модели
    // или "preset:{id}". tier:* в ячейке запрещён (ячейка уже адресована уровнем). Наличие
    // пресета не проверяем — как у Model, ссылка становится битой только при удалении пресета.
    internal static bool IsValidTierCell(string? cell)
    {
        if (string.IsNullOrWhiteSpace(cell)) return true;
        var v = cell.Trim();
        if (Services.Llm.LocalActionOverridesStore.IsPresetRoute(v))
            return Services.Llm.LocalActionOverridesStore.ParsePresetRoute(v) is not null;
        // tier:* запрещён в ячейке; прочее трактуется как id модели
        return Services.Llm.LocalActionOverridesStore.ParseTierRoute(v) is null;
    }

    // Проект существует и принадлежит владельцу
    // Сфера валидна, если она есть у ЭТОГО владельца (справочник отдаёт null для чужой/удалённой)
    internal bool ValidSphere(string userId, string? sphereId) =>
        !string.IsNullOrEmpty(sphereId) && spheres?.SphereName(userId, sphereId) is not null;

    internal bool ValidProject(string userId, string? projectId)
    {
        if (string.IsNullOrWhiteSpace(projectId)) return false;
        var project = projects.GetById(projectId);
        return project is not null && project.OwnerId == userId;
    }
}
