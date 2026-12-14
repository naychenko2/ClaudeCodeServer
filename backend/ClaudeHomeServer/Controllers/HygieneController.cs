using System.Text.Json;
using ClaudeHomeServer.Services.Hygiene;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace ClaudeHomeServer.Controllers;

// Админский REST гигиены (S4): статус для панели (S5) — снимок инвентаря, режим, диск,
// последняя запись истории и следующее ночное окно; ручной скан; план чистки и его исполнение
// через HygieneExecutor; смена режима и паузы; история проходов.
//
// Инвариант шага: удаляет ТОЛЬКО clean и ТОЛЬКО через HygieneExecutor (перепроверка гейтов
// на каждом объекте, снос только force:false); scan/plan/settings ничего не сносят.
// Конкурентность: план исполняется ровно один раз — CAS-занятие по planId (два параллельных
// clean: один 200, второй 409 plan_used); план старше часа — 409 plan_stale; объект, занятый
// между планом и чисткой, — пропуск с причиной, а не отказ всей операции.
[ApiController]
[Route("api/admin/hygiene")]
[Authorize(Roles = "admin")]
public class HygieneController(
    HygieneService hygiene,
    HygieneInventoryStore inventoryStore,
    HygienePassHistory history,
    HygienePlanStore plans,
    HygieneRuntimeSettings settings,
    HygieneExecutor executor,
    IConfiguration config,
    ILogger<HygieneController> log) : ControllerBase
{
    /// <summary>
    /// Снимок статуса для панели: режим, диск, последняя запись истории, следующее ночное
    /// окно, пауза, категории и проекты из последнего снимка инвентаря (нет снимка —
    /// категории реестра с нулями, проекты пусты).
    /// </summary>
    [HttpGet]
    [ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public IActionResult GetStatus()
    {
        var configOptions = HygieneOptions.From(config);
        var options = settings.Apply(configOptions);
        var snapshot = inventoryStore.Load(hygiene.InventoryPath());
        var categories = snapshot?.Categories
            ?? HygieneCategories.All.Select(info => new InventoryCategoryEntry(
                info.Id, info.Name, info.Mode.ToString(), 0, 0, "точно")).ToList();
        var disk = TryDiskSpace();
        return Ok(new
        {
            mode = options.Mode.ToString(),
            enabled = options.Enabled,
            // S12: источник действующих режима и паузы — конфиг или панель (файл
            // data/hygiene/settings.json); settingsUpdatedAt/By — кто и когда писал.
            configMode = configOptions.Mode.ToString(),
            modeSource = !configOptions.Enabled ? "disabled"
                : settings.FileMode is not null ? "panel" : "config",
            pauseSource = PauseSource(configOptions.PauseUntil, settings.FilePauseUntil),
            settingsUpdatedAt = settings.FileUpdatedAt,
            settingsUpdatedBy = settings.FileUpdatedBy,
            disk = disk is null ? null : new
            {
                freeBytes = disk.Value.Free,
                totalBytes = disk.Value.Total,
                minFreeGb = options.MinFreeGb,
                belowThreshold = disk.Value.Free / 1024L / 1024 / 1024 < options.MinFreeGb,
            },
            lastPass = history.Load(hygiene.PassesPath(), days: 30).LastOrDefault(),
            nextPass = NextNightWindow(options),
            pauseUntil = options.PauseUntil,
            // S18: /tmp (категория 5) чистится ГЛОБАЛЬНО по возрасту — белый список
            // OnlyProjects на него не влияет. Панель показывает порог, чтобы охват
            // не был сюрпризом (инвариант в docs/features/project-hygiene.md).
            tmpMaxAgeHours = options.TmpMaxAgeHours,
            categories,
            projects = snapshot?.Projects ?? [],
        });
    }

    /// <summary>
    /// Ручной скан: свежий снимок инвентаря → data/hygiene/inventory.json. Ничего не удаляет:
    /// инвентарь только измеряет и помечает решениями. Обход по всем серверным проектам —
    /// дорогой вызов: админ дёргает по кнопке.
    /// </summary>
    [HttpPost("scan")]
    public async Task<IActionResult> Scan(CancellationToken ct)
    {
        var options = CurrentOptions();
        var snapshot = await hygiene.RunInventorySafeAsync(options, "manual", ct);
        if (snapshot is null)
            return StatusCode(503, new { error = "scan_failed", detail = "скан не собран — см. логи сервера" });
        return Ok(new
        {
            scannedAt = snapshot.ScannedAt,
            state = snapshot.ScanState,
            trigger = snapshot.Trigger,
            categories = snapshot.Categories,
            projects = snapshot.Projects,
        });
    }

    /// <summary>
    /// Ручной план: кандидаты из готового снимка инвентаря (дефект «Почистить не даёт
    /// отклика»: полный обход парка ~2000 объектов на каждый клик шёл десятками секунд).
    /// Снимок собирается сканами (ночь/кнопка/старт) и лежит в data/hygiene/inventory.json;
    /// решения снимка перепроверяются свежо на clean (RecheckCandidateAsync) — тяжёлый git-
    /// этап в план не входит. Снимка нет (инвентарь никогда не собирался) ИЛИ он старше
    /// HygieneService.SnapshotMaxAge (ревью 05541a60 major 2: решения и HEAD заморожены
    /// на момент скана) — откат к полному сбору. Опциональное сужение projectIds —
    /// поверх белого списка OnlyProjects конфига.
    /// Ответ несёт scope (охват: «все проекты» / «белый список» / «выбранные») —
    /// панель показывает его в подтверждении чистки; при охвате «все проекты»
    /// подтверждение явное (хвост R-S17-д, п.1: ручная чистка — осознанное
    /// действие, гейт автоматических проходов — S17). source/scannedAt — откуда план
    /// («snapshot» — из снимка инвентаря, «collect» — полный обход) и возраст снимка.
    /// </summary>
    [HttpPost("plan")]
    public async Task<IActionResult> Plan([FromBody] PlanRequest? request, CancellationToken ct)
    {
        var options = CurrentOptions();
        // Быстрый путь: план строится по снимку инвентаря — без повторного обхода проектов.
        // Гейт свежести (ревью 05541a60 major 2): решения и HEAD снимка заморожены на момент
        // скана — протухший снимок (старше SnapshotMaxAge) плану не доверяем.
        var snapshot = inventoryStore.Load(hygiene.InventoryPath());
        IReadOnlyList<HygieneCandidate> candidates;
        var source = "collect";
        DateTime? scannedAt = null;
        if (snapshot is not null && HygieneService.IsSnapshotFresh(snapshot, DateTime.UtcNow))
        {
            candidates = hygiene.CandidatesFromSnapshot(snapshot, options, request?.ProjectIds);
            source = "snapshot";
            scannedAt = snapshot.ScannedAt;
        }
        else
        {
            // Снимка нет (инвентарь не собирался) либо он старше порога — прежний полный сбор
            candidates = await hygiene.CollectCandidatesAsync(options, request?.ProjectIds, ct);
        }
        var items = candidates.Select(c => new HygienePlanItem(
            c.ProjectId, c.OwnerId, c.RootPath, c.TreePath, c.Head, c.Action, c.Reason)).ToList();
        var plan = plans.Create(items);
        var scope = hygiene.DescribePlanScope(options, request?.ProjectIds);
        return Ok(new
        {
            planId = plan.PlanId, createdAt = plan.CreatedAtUtc,
            source, scannedAt,
            scope = new { kind = scope.Kind, projects = scope.Projects },
            items = plan.Items.Select(i => new
            {
                projectId = i.ProjectId, ownerId = i.OwnerId, rootPath = i.RootPath,
                treePath = i.TreePath, head = i.Head,
                action = i.Action.ToString(), reason = i.Reason,
            }),
        });
    }

    /// <summary>
    /// Исполнение плана — единственный удаляющий вызов админки: идёт через HygieneExecutor
    /// (перепроверка гейтов на каждом объекте, снос только force:false, потолки и бюджет).
    /// Режим и пауза проверяются ДО занятия плана: отказ по режиму/паузе не сжигает план.
    /// Объект, занятый между планом и чисткой, — пропуск с причиной; необработанных
    /// исключений наружу нет.
    /// </summary>
    [HttpPost("clean")]
    public async Task<IActionResult> Clean([FromBody] CleanRequest request, CancellationToken ct)
    {
        var options = CurrentOptions();
        if (options.Mode != HygieneMode.On)
            return Conflict(new { error = "mode_not_on", detail = $"ручная чистка работает только при Mode=On (сейчас {options.Mode})" });
        if (options.IsPaused(DateTime.UtcNow))
            return Conflict(new { error = "paused", detail = $"пауза до {options.PauseUntil:yyyy-MM-dd HH:mm} UTC" });
        var (plan, takeError) = plans.TryTakeForExecution(request.PlanId);
        if (plan is null)
        {
            return takeError switch
            {
                "plan_not_found" => NotFound(new { error = "plan_not_found", detail = "план не найден или сервер перезапускался — составьте план заново" }),
                "plan_stale" => Conflict(new { error = "plan_stale", detail = $"план старше {HygienePlanStore.PlanTtlHours} ч — составьте план заново" }),
                _ => Conflict(new { error = "plan_used", detail = "план уже исполнялся или исполняется" }),
            };
        }

        var candidates = plan.Items
            .Select(i => new HygieneCandidate(
                i.ProjectId, i.OwnerId, i.RootPath, i.TreePath, i.Head, i.Action, i.Reason)).ToList();
        try
        {
            // Ручная чистка НЕ уступает тяжёлым сборкам: человек нажал «Освободить» сам,
            // непрерывные сборки не должны вечно обрывать проход (уступка — только у авто-проходов).
            var outcome = await executor.ExecuteAsync(candidates, options, cursor: null,
                (c, token) => hygiene.RecheckCandidateAsync(c, token), ct, yieldToHeavyBuilds: false);
            plans.MarkExecuted(plan.PlanId);
            // S14: ручная чистка попадает в «Историю» — запись trigger="manual" той же формы,
            // что у ночного прохода; сбой записи внутри сервиса ответ clean не меняет.
            hygiene.AppendManualPass(outcome, candidates.Count, options.Mode.ToString());
            var removed = outcome.RemovedPaths ?? new List<string>();
            var cleaned = outcome.CleanedPaths ?? new List<string>();
            var skips = outcome.Skips ?? new List<HygieneSkip>();
            return Ok(new
            {
                removed,
                cleaned,
                skipped = skips,
                aborted = outcome.Aborted,
                freedBytes = outcome.FreedBytes,
                planId = plan.PlanId,
            });
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception ex)
        {
            // Необработанных исключений наружу нет: сбой clean — aborted с причиной, план
            // помечен исполненным (частично исполненный план исполнять повторно нельзя).
            log.LogWarning(ex, "Гигиена: clean плана {PlanId} упал", plan.PlanId);
            plans.MarkExecuted(plan.PlanId);
            return Ok(new { removed = new List<string>(), cleaned = new List<string>(), skipped = new List<HygieneSkip>(), aborted = ex.Message, freedBytes = 0, planId = plan.PlanId });
        }
    }

    /// <summary>
    /// Смена режима и паузы (S12: переживают рестарт — сначала файл, потом память).
    /// mode — off/on/dryrun. pauseUntil различает «поле не прислано» и «явный null»: не
    /// прислано — пауза не трогается (смена режима не снимает паузу из конфига), явный
    /// null — снята ФАЙЛОВАЯ пауза (пауза из конфига действует, панель её не отменяет),
    /// дата (ISO) — «не удалять до». Сбой записи файла — 500 settings_not_saved,
    /// память не меняется. S17: mode=on при пустом белом списке конфига — 409
    /// only_projects_required (панель не включает снос по всем проектам; S17-d:
    /// гейт не зависит от Enabled — файл settings.json переживает рестарт).
    /// S26: WorktreeCleanup:AllowAllProjects=true — осознанное разрешение уборки по
    /// всем серверным проектам: PUT mode=on с пустым списком разрешён (200).
    /// </summary>
    [HttpPut("settings")]
    public IActionResult Settings([FromBody] SettingsRequest? request)
    {
        HygieneMode? mode = null;
        var modeSpecified = false;
        if (request?.Mode is { } raw)
        {
            mode = raw.Trim().ToLowerInvariant() switch
            {
                "off" => HygieneMode.Off,
                "on" => HygieneMode.On,
                "dryrun" or "dry-run" or "dry_run" => HygieneMode.DryRun,
                _ => (HygieneMode?)null,
            };
            if (mode is null)
                return BadRequest(new { error = "bad_mode", detail = $"неизвестный режим «{raw}» — допустимы off/on dryrun" });
            modeSpecified = true;
        }
        // S17 (инцидент 09.12.2026): панельный On при пустом белом списке превращает любую
        // тревогу диска в снос по ВСЕМУ парку без ведома человека — OnlyProjects берётся из
        // конфига, панель его не создаёт. Mode=On из панели разрешён, только когда белый
        // список в конфиге есть.
        // S17-d (R-S17 major 1, путь 2): гейт НЕ зависит от Enabled — PUT mode=on пишет
        // mode=On в settings.json, а файл переживает рестарт: позднее config-apply включает
        // Enabled=true (или из конфига убирают OnlyProjects) — и эффективный режим становится
        // On с пустым белым списком. Отказ ДО TryUpdate: файл настроек не пишется, режим
        // не меняется.
        // S26: AllowAllProjects=true в конфиге — осознанное разрешение админа на уборку
        // по всем серверным проектам: PUT mode=on с пустым списком разрешён.
        if (mode == HygieneMode.On)
        {
            var configOptions = HygieneOptions.From(config);
            if (configOptions.OnlyProjects is not { Count: > 0 } && !configOptions.AllowAllProjects)
                return Conflict(new { error = "only_projects_required",
                    detail = "Mode=On без белого списка не включается: добавьте id проектов в секцию " +
                             "WorktreeCleanup:OnlyProjects конфига (appsettings.Local.json) или включите " +
                             "WorktreeCleanup:AllowAllProjects — осознанное разрешение уборки по всем " +
                             "серверным проектам. Без белого списка или флага уборка по всем проектам " +
                             "не запускается" });
        }
        // Пауза ставится/снимается только когда поле прислано: default(JsonElement) —
        // Undefined — «поле не прислано», пауза не трогается; Null — снята (файловая);
        // ISO-строка — поставлено. (JsonElement? не годится: STJ null-литерал даёт
        // Nullable без значения — неотличимо от отсутствия поля.)
        DateTime? pause = null;
        var pauseSpecified = false;
        if (request is not null)
        {
            switch (request.PauseUntil.ValueKind)
            {
                case JsonValueKind.Undefined:
                    break;
                case JsonValueKind.Null:
                    pauseSpecified = true;
                    break;
                case JsonValueKind.String when DateTime.TryParse(request.PauseUntil.GetString(), null, System.Globalization.DateTimeStyles.RoundtripKind, out var parsed):
                    pause = parsed.ToUniversalTime();
                    pauseSpecified = true;
                    break;
                default:
                    return BadRequest(new { error = "bad_pause_until", detail = "pauseUntil — ISO-строка или null" });
            }
        }
        // Сначала файл атомарно, потом память: сбой записи — 500, память не меняется.
        // Пустой запрос (ни mode, ни pauseUntil) — нечего записывать, ответ — текущее состояние.
        if ((modeSpecified || pauseSpecified) &&
            !settings.TryUpdate(new HygieneSettingsUpdate(modeSpecified, mode, pauseSpecified, pause, User.Identity?.Name)))
            return StatusCode(500, new { error = "settings_not_saved", detail = "файл настроек не записан — см. логи сервера" });
        var options = CurrentOptions();
        return Ok(new { mode = options.Mode.ToString(), pauseUntil = options.PauseUntil });
    }

    /// <summary>
    /// Сброс настроек (S12): удалить data/hygiene/settings.json и оверрайд — снова
    /// действует конфиг. Ответ — тот же, что у PUT.
    /// </summary>
    [HttpDelete("settings")]
    public IActionResult DeleteSettings()
    {
        if (!settings.Reset())
            return StatusCode(500, new { error = "settings_not_saved", detail = "файл настроек не удалён — см. логи сервера" });
        var options = CurrentOptions();
        return Ok(new { mode = options.Mode.ToString(), pauseUntil = options.PauseUntil });
    }

    /// <summary>История проходов за N дней (по умолчанию 30, потолок — хранение 180 дней).</summary>
    [HttpGet("history")]
    public IActionResult History([FromQuery] int days = 30)
    {
        var clamped = Math.Clamp(days, 1, HygienePassHistory.RetentionDays);
        return Ok(new { passes = history.Load(hygiene.PassesPath(), clamped) });
    }

    // Текущие опции: конфиг + runtime-оверрайды админки (режим/пауза).
    private HygieneOptions CurrentOptions() => settings.Apply(HygieneOptions.From(config));

    // Источник действующей паузы: файл даёт паузу, только когда она БОЛЬШЕ конфиг-паузы
    // (панель продлевает, но не отменяет); равная/пустая файловая — источник конфиг.
    private static string? PauseSource(DateTime? configPause, DateTime? filePause)
    {
        if (filePause is not null && (configPause is null || filePause > configPause)) return "panel";
        return configPause is not null ? "config" : null;
    }

    // Свободное и полный объём на корне диска бэкенда — тем же расчётом (тот же DriveInfo),
    // что у тревоги HygieneService: второй расчёт диска не заводим.
    private (long Free, long Total)? TryDiskSpace()
    {
        try
        {
            var drive = new DriveInfo(Path.GetPathRoot(Path.GetFullPath(AppContext.BaseDirectory)) ?? "/");
            return (drive.AvailableFreeSpace, drive.TotalSize);
        }
        catch (Exception ex)
        {
            log.LogDebug(ex, "Гигиена: объём диска не прочитан");
            return null;
        }
    }

    // Следующее ночное окно (начало, локальное время сервера): окно уже идёт — его начало,
    // до окна — сегодня, после — завтра. Окно через полночь поддержано (NightFrom > NightTo).
    private static DateTime NextNightWindow(HygieneOptions options)
    {
        var nowLocal = DateTime.Now;
        var todayStart = nowLocal.Date.AddHours(options.NightFromHour);
        return options.IsNight(nowLocal) || nowLocal < todayStart ? todayStart : todayStart.AddDays(1);
    }
}

public sealed record PlanRequest(IReadOnlyList<string>? ProjectIds);
public sealed record CleanRequest(string PlanId);

// pauseUntil — не-nullable JsonElement: default(JsonElement) — Undefined — «поле не
// прислано», Null — «явный null» снятие, String — дата. У DateTime? они неразличимы,
// у JsonElement? null-литерал тоже даёт Nullable без значения — S4-д major 2.
public sealed class SettingsRequest
{
    public string? Mode { get; set; }
    public JsonElement PauseUntil { get; set; }
}

