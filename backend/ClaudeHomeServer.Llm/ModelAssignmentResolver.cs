using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.Llm;

// Резолвер модели для АГЕНТНЫХ мест каталога (группа «Чаты и персоны»: новый чат, чат
// персоны, исполнитель задач, сабагенты, LLM-канал модулей). Единая точка, где маршрут
// (явная модель / уровень / preset / слот) превращается в конкретную модель хода:
//
//   явная модель → назначение админа (модель | слот | preset) → дефолт места (слот)
//
// Уровень (tier) разворачивается в модель единственной точкой — UserModelTierResolver
// (перегрузка с узкими матрицами «персона → специальность → слоты», ADR-007 §2). Пресет
// разворачивается в цепочку единственной точкой — SpecialtySettingsStore.ExpandChain
// (ADR-007 §3). Маркеры tier:*/preset:* наружу (в Session.Model) не текут — разворачиваются
// здесь. Отличие от фоновых действий: у агентных мест нет цепочки «локаль → claude"
// (CheapTextRunner) — local и direct:-шаги пресета им непригодны и пропускаются.
public sealed class ModelAssignmentResolver(
    ITierModelResolver appSettings,
    LocalActionOverridesStore? store = null,
    UserModelTierResolver? userTiers = null,
    SpecialtySettingsStore? specialty = null,
    LlmProviderRegistry? providers = null)
{
    /// <summary>
    /// Модель персоны как «явная» для места (ADR-007 §2): своя модель сильнее уровня,
    /// уровень (задача/этап → персона → специальность → дефолт места) разворачивается
    /// по самым узким матрицам (персона → специальность → слоты владельца). Уровень
    /// персоны — Persona.ModelTier (решение 09.12.2026: поле вернулось в цепочку,
    /// миграция 15.08.2026 в TierMedium снята): null — наследование уровня выше по
    /// цепочке. Ячейка матрицы или явная модель может быть preset:{id} — разворачивается
    /// в первый пригодный шаг. null — ни один шаг не сработал: решает место.
    /// Разворачивается при создании чата (SessionManager) и замораживается в
    /// Session.Model (§5.2).
    ///
    /// placeDefaultTier — дефолтный уровень места (LocalActionCatalog.DefaultTierOf), последний
    /// резерв уровня, когда ни Specialty.DefaultTier, ни уровень задачи не заданы. Без него
    /// персона с заполненной ячейкой, но без уровня, свою ячейку не задействовала —
    /// настройка сохранялась и молча не работала (дефект 2-й итерации). Этим уровнем матрица
    /// разворачивается всё в той же точке — UserModelTierResolver.ModelFor.
    /// </summary>
    public string? PersonaModel(Persona? persona, string? ownerId = null, ModelTier? placeDefaultTier = null)
        => PersonaRoute(persona, ownerId, placeDefaultTier).Model;

    /// <summary>
    /// Маршрут персоны как пара (Model, Effort) (фича tier-effort). Effort — правило Р1:
    /// ищется по матрицам от самой узкой до матрицы, давшей модель, ВКЛЮЧИТЕЛЬНО; если
    /// модель дал слот владельца/инстанса — по всем матрицам. Фолбэк — Persona.Effort
    /// (источник persona-effort).
    /// </summary>
    public (string? Model, string? Effort) PersonaRoute(Persona? persona, string? ownerId = null, ModelTier? placeDefaultTier = null)
    {
        if (persona is null) return (null, null);
        var d = PersonaModelDetailed(persona, persona.Specialty, ownerId, placeDefaultTier, null);
        return (d.Model, d.Effort);
    }

    /// <summary>
    /// Модель исполнителя задачи (ADR-007 §5.3): уровень задачи (постановщик) сильнее
    /// всего, далее — PersonaModel (модель персоны → уровень с матрицами). Уровень
    /// задачи тоже разворачивается по матрицам персоны (если исполнитель — персона).
    /// null — ни один шаг не сработал: сессия возьмёт модель по назначению места.
    /// </summary>
    public string? ExecutorModel(TaskItem task, Persona? persona, string? ownerId)
        => ExecutorRoute(task, persona, ownerId).Model;

    /// <summary>
    /// Маршрут исполнителя как пара (Model, Effort) (фича tier-effort). Уровень задачи
    /// разворачивается через ModelForWithSource — индекс выигравшей матрицы нужен для
    /// усилия (Р1). Ячейка effort этапа (EffortStrong/Medium/Weak) — ЯВНО заданное усилие
    /// выбранного тира: применяется прежде остальных матриц и независимо от того, задана ли
    /// модель в его ячейке; выбор модели настройки этапа не меняют. Без явной ячейки этапа
    /// — прежний порядок: матрицы (Р1), затем фолбэк Persona.Effort.
    /// </summary>
    public (string? Model, string? Effort) ExecutorRoute(TaskItem task, Persona? persona, string? ownerId)
    {
        // Слепок этапа (И4): читается только task.Stage, шаблон не читается никогда. Матрица этапа —
        // самая узкая: идёт перед персоной и специальностью. Явная Persona.Model сильнее этапа.
        var stageMatrix = StageMatrixOf(task.Stage);
        var stageTier = task.Stage?.DefaultTier;
        var stageEfforts = StageEffortsOf(task.Stage);
        if (task.ModelTier is { } taskTier)
        {
            var matrices = new List<TierMatrix>();
            if (stageMatrix is not null) matrices.Add(stageMatrix);
            var personaCount = 0;
            if (persona is not null)
            {
                var (pm, pc) = PersonaMatricesFor(PersonaKeyOf(persona.Specialty, persona.SpecialtyKey),
                    persona, ownerId);
                matrices.AddRange(pm);
                personaCount = pc;
            }
            var cell = userTiers?.ModelForWithSource(taskTier, ownerId, matrices)
                ?? new TierCellResult(appSettings.TierModel(taskTier), TierCellOrigin.InstanceSlot, -1);
            // Усилие этапа — прежде остальных матриц (и независимо от ячейки его модели).
            var effort = StageEffortOf(stageEfforts, taskTier);
            if (effort is null)
                effort = EffortAcrossMatrices(matrices, cell, taskTier, personaCount,
                    stageMatrix is not null ? 1 : 0).Effort;
            if (effort is null && persona is not null) effort = persona.Effort;
            return (PrimaryOf(cell.Value, ownerId), effort);
        }
        // Без уровня задачи — модель персоны; дефолт места «исполнитель задач» (Strong)
        // подхватывает ячейку персоны без явного уровня. Уровень этапа встаёт на место уровня
        // задачи (сильнее уровня персоны, специальности и места), если у персоны нет явной
        // модели.
        var placeTier = LocalActionCatalog.DefaultTierOf(LocalActionCatalog.TasksExecutor);
        if (persona is not null)
        {
            var d = PersonaModelDetailed(persona, persona.Specialty, ownerId, placeTier, stageTier,
                stageMatrix, overrideOrigin: "stage", stageEfforts: stageEfforts);
            return (d.Model, d.Effort);
        }
        // Effort-only этап (ячейки effort без ячеек модели) не смолчается этим guard'ом:
        // модель остаётся null (сессия возьмёт назначение места), усилие — по уровню места,
        // как в ветке персоны. Иначе усилие этапа терялось бы молча (вердикт доработки Ф-1).
        if (stageMatrix is null && stageTier is null)
            return (null, StageEffortOf(stageEfforts, placeTier ?? ModelTier.Strong));
        var level = stageTier ?? placeTier ?? ModelTier.Strong;
        IReadOnlyList<TierMatrix> onlyStage = stageMatrix is null ? [] : [stageMatrix];
        var stageCell = userTiers?.ModelFor(level, ownerId, onlyStage) ?? appSettings.TierModel(level);
        // Усилие — по выбранному уровню (уровень этапа, без него — дефолт места); персоны нет,
        // фолбэк Persona.Effort не существует.
        return (PrimaryOf(stageCell, ownerId), StageEffortOf(stageEfforts, level));
    }

    // Матрица усилий этапа из слепка: null — все ячейки пусты (скажем об усилии этапа
    // ничего). Слепки до фичи effort-ячеек не содержат — читаются как «не задано».
    private static TierEfforts? StageEffortsOf(StageSnapshot? stage) =>
        string.IsNullOrWhiteSpace(stage?.EffortStrong) && string.IsNullOrWhiteSpace(stage?.EffortMedium)
        && string.IsNullOrWhiteSpace(stage?.EffortWeak)
            ? null
            : new TierEfforts(stage?.EffortStrong, stage?.EffortMedium, stage?.EffortWeak);

    // Ячейка effort этапа для выбранного уровня: нижний регистр при резолве (та же
    // нормализация, что у EffortAcrossMatrices). null — ячейка не задана.
    private static string? StageEffortOf(TierEfforts? stageEfforts, ModelTier level)
    {
        var value = stageEfforts?.For(level);
        return string.IsNullOrWhiteSpace(value) ? null : value.Trim().ToLowerInvariant();
    }

    // Правило Р1 (фича tier-effort): усилие ищется по матрицам от самой узкой до матрицы,
    // давшей модель, ВКЛЮЧИТЕЛЬНО; если модель дал слот владельца/инстанса — по всем
    // матрицам. Матрица этапа (stageCount матриц в начале списка) усилия не несёт
    // (Efforts=null) — отсеивается сама. Источник: persona-cell (индексы
    // [stageCount, stageCount+personaMatrixCount)) либо specialty-cell.
    private static (string? Effort, string? Source) EffortAcrossMatrices(
        IReadOnlyList<TierMatrix> matrices, TierCellResult cell, ModelTier level,
        int personaMatrixCount, int stageCount = 0)
    {
        var through = cell.Origin == TierCellOrigin.NarrowMatrix
            ? cell.MatrixIndex
            : matrices.Count - 1;
        for (var i = 0; i <= through && i < matrices.Count; i++)
        {
            var value = matrices[i].Efforts?.For(level);
            if (!string.IsNullOrWhiteSpace(value))
                // Нижний регистр при резолве: stor нормализует ячейку на записи, но ручная
                // правка JSON в верхнем регистре иначе ушла бы в --effort сырой (хвост R1 п.3)
                return (value.Trim().ToLowerInvariant(),
                    i >= stageCount && i < stageCount + personaMatrixCount
                        ? ModelSource.PersonaCell : ModelSource.SpecialtyCell);
        }
        return (null, null);
    }

    // Матрица этапа из слепка; пустая ячейка не участвует (как у персоны).
    private static TierMatrix? StageMatrixOf(StageSnapshot? stage)
    {
        if (stage is null) return null;
        var m = new TierMatrix(stage.TierStrong, stage.TierMedium, stage.TierWeak);
        return m.IsEmpty ? null : m;
    }

    /// <summary>
    /// Модель места (первый пригодный шаг). null — модель не определена, решает CLI.
    /// Разворачивает preset:{id}/tier:* явной модели и назначения админа; local/direct
    /// агентному месту непригодны и пропускаются (как сегодня).
    /// </summary>
    public string? Resolve(string usageKey, string? explicitModel = null, string? ownerId = null) =>
        ResolveChain(usageKey, explicitModel, ownerId).FirstOrDefault();

    /// <summary>
    /// Разворот значения слота/маршрута (id модели | tier:* | preset:{id}) в цепочку конкретных
    /// моделей — для ФОНОВЫХ мест (CheapTextRunner): слот тира может быть маркером, а не
    /// моделью, и тот же разворот, что у маршрута места, обязана пройти единственная точка
    /// (ExpandRouteToModels: preset → шаги цепочки, tier-шаг → слот владельца, защита от цикла
    /// «слот ↔ пресет»). local/direct-шаги пропускаются — это не модель claude CLI (локаль и
    /// прямой адаптер — свои шаги цепочки CheapTextRunner, до этой точки уже пройденные).
    /// Пустой список — разворота нет (битый пресет, пустые слоты): решает вызывающий.
    /// </summary>
    public IReadOnlyList<string> ExpandModelChain(string? routeValue, string? ownerId) =>
        ExpandRouteToModels(routeValue, ownerId, agentic: true);

    /// <summary>
    /// Цепочка конкретных моделей хода (первая = основная, остальные = план фолбэка,
    /// ADR-007 §4). Источник: явная модель → назначение админа → дефолт места (слот).
    /// Разворачивает preset:{id} через ExpandChain, tier:*-шаги по слотам владельца (БЕЗ
    /// матриц — пресет не знает, откуда на него сослались, §1), local/direct агентному
    /// месту непригодны и пропускаются. Защита от цикла «слот ↔ пресет» — набор посещённых.
    ///
    /// Волна 1 (ADR-007 §4): у ЛЮБОГО хода есть цепочка. Явная КОНКРЕТНАЯ модель M (не preset:,
    /// не tier:*) достраивает хвост тира своего слота — шаги развёрнутой цепочки слота ПОСЛЕ
    /// позиции M (или вся цепочка, если M в ней не найдена). Пресет/tier-маршруты уже разворачиваются
    /// в полную цепочку выше, хвост им не нужен. Без хвоста (пустой слот) после пула — честная
    /// ошибка, автоподбора больше нет. Без персоны хвост строится по общему слоту владельца.
    /// </summary>
    public IReadOnlyList<string> ResolveChain(string usageKey, string? explicitModel = null, string? ownerId = null)
        => ResolveChain(usageKey, explicitModel, ownerId, persona: null);

    /// <summary>
    /// Та же цепочка, но достройка хвоста тира идёт по УЗКИМ матрицам персоны
    /// (персона → специальность → слоты владельца). Стартовая модель чата резолвится
    /// с матрицами (PersonaModel замораживается в Session.Model), поэтому и хвост обязан
    /// браться из того же пресета — иначе у персоны со своей матрицей цепочка обрубалась
    /// на хвост общего слота владельца (инцидент 2026-08-26: дизайнер стартовала на kimi-k3
    /// из своего пресета, а хвост взялся из общего «Мощного», где после kimi шёл только
    /// мёртвый deepseek). Без персоны поведение прежнее — общий слот владельца.
    /// </summary>
    public IReadOnlyList<string> ResolveChain(string usageKey, string? explicitModel, string? ownerId, Persona? persona)
    {
        IReadOnlyList<TierMatrix> matrices = persona is null ? [] : PersonaMatrices(persona, ownerId);
        var action = LocalActionCatalog.Find(usageKey);
        var agentic = action?.Agentic ?? false;
        var route = ResolveRawRoute(usageKey, explicitModel, ownerId, action);
        var chain = ExpandRouteToModels(route, ownerId, agentic);

        // Явная конкретная модель → достроить хвост тира (волна 1): цепочка есть у любого хода.
        if (IsConcreteModelRoute(route))
        {
            var tier = TierOfModelWithMatrices(route, ownerId, matrices)
                ?? (action is null ? ModelTier.Medium : LocalActionCatalog.EffectiveDefaultTier(action));
            AppendSlotTail(chain, route!, tier, ownerId, agentic, matrices);
        }

        return chain;
    }

    /// <summary>
    /// Тир модели по членству в развёрнутых цепочках слотов владельца (ADR-007 §5 п.1, волна 1):
    /// обходит тири strong → medium → weak, разворачивает слот каждого (через ExpandRouteToModels —
    /// слот может быть preset:{id}) и возвращает первый, в чьей цепочке найдена модель (без учёта
    /// регистра). null — модель не принадлежит ни одному слоту. Чинит дефект «слот-пресет ломает
    /// реверс-эвристику тира»: сравнение идёт по развёрнутым шагам, а не по литералу слота.
    /// </summary>
    public ModelTier? TierOfModel(string? model, string? ownerId)
        => TierOfModelWithMatrices(model, ownerId, []);

    // Тот же реверс, но по узким матрицам персоны (персона → специальность → слоты):
    // превью чата с персоной обязано совпадать с достройкой хвоста в бою (перегрузка
    // ResolveChain с персоной зовёт ту же точку).
    public ModelTier? TierOfModel(string? model, string? ownerId, Persona? persona)
        => TierOfModelWithMatrices(model, ownerId, persona is null ? [] : PersonaMatrices(persona, ownerId));

    private ModelTier? TierOfModelWithMatrices(string? model, string? ownerId, IReadOnlyList<TierMatrix> matrices)
    {
        if (string.IsNullOrWhiteSpace(model)) return null;
        var m = model.Trim();
        foreach (var tier in TierOrder)
        {
            var slot = userTiers?.ModelFor(tier, ownerId, matrices) ?? appSettings.TierModel(tier);
            if (string.IsNullOrWhiteSpace(slot)) continue;
            var slotChain = ExpandRouteToModels(slot, ownerId, agentic: false);
            if (slotChain.Any(s => string.Equals(s, m, StringComparison.OrdinalIgnoreCase)))
                return tier;
        }
        return null;
    }

    // Порядок проверки тиров при определении принадлежности модели (ADR-007 §2).
    private static readonly ModelTier[] TierOrder = [ModelTier.Strong, ModelTier.Medium, ModelTier.Weak];

    // Истинная конкретная модель (id провайдера), а не маркер tier:/preset:, не легаси
    // local/claude/default и не direct:-адаптер. Только такие маршруты достраивают хвост тира.
    private static bool IsConcreteModelRoute(string? route) =>
        !string.IsNullOrWhiteSpace(route)
        && LocalActionOverridesStore.ParseTierRoute(route) is null
        && !LocalActionOverridesStore.IsPresetRoute(route)
        && !CloudCheapClient.IsDirectRoute(route)
        && route!.Trim() is not (LocalActionOverridesStore.LocalRoute
            or LocalActionOverridesStore.ClaudeRoute
            or LocalActionOverridesStore.DefaultRoute);

    // Хвост цепочки тира после явной модели (волна 1): шаги развёрнутой цепочки слота тира ПОСЛЕ
    // позиции модели (если она в цепочке) либо вся цепочка (если модели в ней нет). Пустой слот —
    // хвоста нет: после пула честная ошибка, без магии автоподбора. Дедуп — существующий AddIfNew.
    // matrices — узкие матрицы персоны (пустой список = общий слот владельца, как раньше).
    private void AppendSlotTail(List<string> chain, string model, ModelTier tier, string? ownerId, bool agentic,
        IReadOnlyList<TierMatrix> matrices)
    {
        var slot = userTiers?.ModelFor(tier, ownerId, matrices) ?? appSettings.TierModel(tier);
        if (string.IsNullOrWhiteSpace(slot)) return;
        var slotChain = ExpandRouteToModels(slot, ownerId, agentic);
        var m = model.Trim();
        var start = slotChain.FindIndex(s => string.Equals(s, m, StringComparison.OrdinalIgnoreCase));
        var tail = start >= 0 ? slotChain.Skip(start + 1) : slotChain;
        foreach (var t in tail) AddIfNew(chain, t);
    }

    // Сырой маршрут места (что выбрано, до разворачивания маркеров): явная модель →
    // назначение админа → дефолт каталога (tier). Делегирует в ResolveRawRouteWithSource.
    private string? ResolveRawRoute(string usageKey, string? explicitModel, string? ownerId, LocalAction? action)
        => ResolveRawRouteWithSource(usageKey, explicitModel, ownerId, action).Route;

    // Тот же маршрут + источник (ModelSource.*) для показа «Сейчас пойдёт». Маршрут может быть
    // маркером tier:*/preset:*; источник описывает, какой шаг приоритета сработал (явная модель /
    // назначение админа / слот дефолта места — личный или глобальный). tier:* с пустым слотом у
    // явной модели не отдаём — падаем на место (как раньше).
    private (string? Route, string? Source) ResolveRawRouteWithSource(
        string usageKey, string? explicitModel, string? ownerId, LocalAction? action)
    {
        if (!string.IsNullOrWhiteSpace(explicitModel))
        {
            var v = explicitModel.Trim();
            // Явный tier:* с пустым слотом — не отдаём маркер наружу, идём на место (как раньше).
            // С заполненным слотом (в т.ч. preset) — возвращаем маркер, развернётся в Expand.
            if (LocalActionOverridesStore.ParseTierRoute(v) is { } et)
            {
                var slot = userTiers?.ModelFor(et, ownerId) ?? appSettings.TierModel(et);
                if (!string.IsNullOrWhiteSpace(slot)) return (v, ModelSource.ExplicitModel);
                // пустой слот — падаем на место (ниже)
            }
            else
            {
                return (v, ModelSource.ExplicitModel); // модель или preset — как есть
            }
        }

        // Назначение админа: local/direct агентному месту непригодны — игнор, падаем на дефолт.
        if (store?.TryGet(usageKey) is { } assigned && !string.IsNullOrWhiteSpace(assigned))
        {
            var v = assigned.Trim();
            if (action?.Agentic == true
                && (v == LocalActionOverridesStore.LocalRoute || CloudCheapClient.IsDirectRoute(v)))
            {
                // непригодно — падаем на дефолт каталога ниже
            }
            else
            {
                return (v, ModelSource.PlaceAssignment);
            }
        }

        // Дефолт места — слот каталога (маркер tier:*, развернётся в Expand). Источник —
        // личный слот владельца либо глобальный слот инстанса (для строки-итога).
        var tier = action is null ? ModelTier.Medium : LocalActionCatalog.EffectiveDefaultTier(action);
        var cell = userTiers?.ModelForWithSource(tier, ownerId, [])
            ?? new TierCellResult(appSettings.TierModel(tier), TierCellOrigin.InstanceSlot, -1);
        var defSource = cell.Origin == TierCellOrigin.OwnerSlot ? ModelSource.OwnerSlot : ModelSource.InstanceSlot;
        return (LocalActionOverridesStore.TierRoute(tier), defSource);
    }

    // Узкие матрицы для разворота уровня персоны (ADR-007 §2): матрица персоны, затем
    // матрицы специальности (запись → DefaultSpecialty). Единый построитель —
    // PersonaMatricesFor: индекс модели и индекс усилия не могут разойтись. Полностью
    // пустую матрицу персоны (модели И усилия) не кладём; персона, у которой заданы
    // ТОЛЬКО усилия, остаётся в списке (иначе индексы разъедутся).
    private List<TierMatrix> PersonaMatrices(Persona persona, string? ownerId)
        => PersonaMatricesFor(PersonaKeyOf(persona.Specialty, persona.SpecialtyKey), persona, ownerId).Matrices;

    // Матрица усилий персоны: null — все ячейки пусты (скажем об усилии ничего).
    private static TierEfforts? EffortsOfPersona(Persona persona) =>
        string.IsNullOrWhiteSpace(persona.EffortStrong) && string.IsNullOrWhiteSpace(persona.EffortMedium)
        && string.IsNullOrWhiteSpace(persona.EffortWeak)
            ? null
            : new TierEfforts(persona.EffortStrong, persona.EffortMedium, persona.EffortWeak);

    // Значение ячейки/модели → конкретная модель хода. preset:{id} → первый пригодный
    // шаг цепочки (агентное место: local/direct пропускаются); модель — как есть; пусто — null.
    private string? PrimaryOf(string? value, string? ownerId)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        if (LocalActionOverridesStore.IsPresetRoute(value))
            return ExpandRouteToModels(value, ownerId, agentic: true).FirstOrDefault();
        return value;
    }

    // Разворот маршрута в упорядоченный список конкретных моделей. См. ResolveChain.
    private List<string> ExpandRouteToModels(string? route, string? ownerId, bool agentic)
    {
        var result = new List<string>();
        if (string.IsNullOrWhiteSpace(route)) return result;
        ExpandInto(route, ownerId, agentic, result, new HashSet<string>(StringComparer.OrdinalIgnoreCase));
        return result;
    }

    private void ExpandInto(string route, string? ownerId, bool agentic,
        List<string> result, HashSet<string> visited)
    {
        if (string.IsNullOrWhiteSpace(route)) return;
        // Пресет → шаги (без рекурсии: вложенность запрещена валидацией). Защита от цикла
        // «слот ↔ пресет»: повторная ссылка — отбрасываем шаг с предупреждением в лог (через ExpandChain).
        if (LocalActionOverridesStore.IsPresetRoute(route))
        {
            if (!visited.Add(route.Trim())) return;
            foreach (var step in specialty?.ExpandChain(route, ownerId) ?? [])
                ExpandStep(step, ownerId, agentic, result, visited);
            return;
        }
        ExpandStep(route, ownerId, agentic, result, visited);
    }

    private void ExpandStep(string step, string? ownerId, bool agentic,
        List<string> result, HashSet<string> visited)
    {
        if (string.IsNullOrWhiteSpace(step)) return;
        var s = step.Trim();
        // tier:* — слот владельца (БЕЗ матриц: пресет/слот не знают о персоне, §1). Слот может
        // сам быть preset (User.ModelTierStrong = "preset:…") — тогда разворачиваем его, защищаясь
        // от цикла; ProtectionKey — само значение слота в visited.
        if (LocalActionOverridesStore.ParseTierRoute(s) is { } tier)
        {
            var slot = userTiers?.ModelFor(tier, ownerId) ?? appSettings.TierModel(tier);
            if (string.IsNullOrWhiteSpace(slot)) return;
            if (LocalActionOverridesStore.IsPresetRoute(slot)) { ExpandInto(slot, ownerId, agentic, result, visited); return; }
            AddIfNew(result, slot);
            return;
        }
        // Легаси pseudo-значения «модель по умолчанию» (v1): оба означали средний слот
        if (s is LocalActionOverridesStore.ClaudeRoute or LocalActionOverridesStore.DefaultRoute)
        {
            var m = userTiers?.ModelFor(ModelTier.Medium, ownerId) ?? appSettings.TierModel(ModelTier.Medium);
            if (!string.IsNullOrWhiteSpace(m)) AddIfNew(result, m);
            return;
        }
        // local — агентному месту непригоден (нужны инструменты CLI); direct:-модель тоже
        if (agentic && (s == LocalActionOverridesStore.LocalRoute || CloudCheapClient.IsDirectRoute(s))) return;
        AddIfNew(result, s);
    }

    private static void AddIfNew(List<string> result, string model)
    {
        if (!result.Contains(model, StringComparer.OrdinalIgnoreCase)) result.Add(model);
    }

    // --- Эффективный резолв для показа «Сейчас пойдёт» (ADR-007 §5 п.5, спека блок 4) ---
    // Та же кодовая дорога, что у боевого резолва (PersonaModel/Resolve), но с фиксацией
    // источника модели и цепочки пресета. Второй точки истины НЕТ: PersonaModel и Resolve
    // делегируют в *Detailed-варианты и берут .Model.

    // Wire-имена источников модели (для API /models/preview). Стабильны — фронт пишет по ним.
    public static class ModelSource
    {
        public const string PersonaModel = "persona-model";        // явная Persona.Model
        public const string StageCell = "stage-cell";              // ячейка матрицы этапа (слепок задачи)
        public const string PersonaCell = "persona-cell";          // ячейка матрицы персоны
        public const string SpecialtyCell = "specialty-cell";      // ячейка матрицы специальности
        public const string OwnerSlot = "owner-slot";              // личный слот тира владельца
        public const string InstanceSlot = "instance-slot";        // глобальный слот инстанса
        public const string PlaceAssignment = "place-assignment";  // назначение админа («Кто что выполняет»)
        public const string ExplicitModel = "explicit";            // явная модель из параметров
        public const string PersonaEffort = "persona-effort";      // Effort персоны (усилие по умолчанию)
        public const string StageEffort = "stage-effort";          // ячейка effort этапа-слепка (выбранный тир)
    }

    // Раскрытие пресета для показа: имя и шаги цепочки, broken=true если ссылка битая
    // (пресет удалён) — тогда Model=null, но это «ответ» превью, а не «падаем дальше».
    public sealed record ModelPresetPreview(string Id, string? Name, IReadOnlyList<string> Steps, bool Broken);

    // Результат эффективного резолва для показа. Model — первая модель хода (развёрнутая,
    // не маркер); null при пустом резолве или битой ссылке пресета. Source — откуда взялась
    // модель (ModelSource.*); TierOrigin — кто задал уровень ("task"|"persona"|"specialty"|"place"|null);
    // Preset — раскрытие, если значение ячейки/слота было preset:{id}; Chain — план фолбэка
    // (развёрнутые модели, для подсказки наведения «Дальше в цепочке: …»).
    public sealed record ModelSourceDetail(
        string? Model,
        string? Source,
        ModelTier? EffectiveTier,
        string? TierOrigin,
        ModelPresetPreview? Preset,
        IReadOnlyList<string> Chain)
    {
        // Усилие хода и его источник (фича tier-effort): persona-cell / specialty-cell —
        // ячейка матрицы выигравшего уровня (правило Р1), persona-effort — фолбэк
        // Persona.Effort. null — усилие не задано.
        public string? Effort { get; init; }
        public string? EffortSource { get; init; }

        public static readonly ModelSourceDetail Empty = new(null, null, null, null, null, []);
        public bool PresetBroken => Preset?.Broken ?? false;

        // Приложить усилие к результату: источник хранится, только когда значение не пусто.
        public ModelSourceDetail WithEffort(string? effort, string? source) =>
            this with { Effort = effort, EffortSource = effort is null ? null : source };
    }

    /// <summary>
    /// Эффективный резолв модели по контексту места выбора (ADR-007 §5 п.5, спека блок 4):
    /// «Сейчас пойдёт: {модель} · {откуда}». Тот же расчёт, что на границе запуска хода, —
    /// персона (её модель → уровень с матрицами) при отсутствии ответа падает на место
    /// (назначение админа → дефолт места). overrideTier — уровень сверху (задача), сильнее
    /// уровня персоны/специальности/места. Возвращает источник, эффективный уровень и
    /// раскрытие пресета — фронт не дублирует логику узости.
    /// </summary>
    public ModelSourceDetail Preview(string? place, Persona? persona, PersonaSpecialty personaSpecialty,
        string? ownerId, ModelTier? overrideTier, string? specialtyKey = null)
    {
        // Резолв по матрицам идёт, если задана персона ИЛИ специальность (превью карточки
        // специальности без персоны). Для specialty-only берём заглушку-персону с пустыми
        // ячейками и Specialty = personaSpecialty (образец — draftOwner в PersonasController:215):
        // её матрица пуста, personaMatrixCount=0, и выигравшая ячейка трактуется как specialty-cell.
        // Ключ-строка (B1a) переносится в снимок: так матрицы резолвятся по специальности-данным.
        Persona? effective = persona;
        if (effective is null && (personaSpecialty != PersonaSpecialty.None
                                  || !string.IsNullOrWhiteSpace(specialtyKey)))
            effective = new Persona { Specialty = personaSpecialty, SpecialtyKey = specialtyKey };

        // Деталь персоны вынесена из ветки: когда матрицы не дали модель, её усилие
        // (фолбэк persona-effort) обязано пережить падение на место (хвост Р1 п.1): чат
        // пишет Session.Effort = persona.Effort (PersonaRoute → тот же PersonaModelDetailed),
        // превью не имеет права его терять — иначе превью и чат расходятся.
        ModelSourceDetail? personaDetail = null;
        if (effective is not null)
        {
            var placeTier = place is null ? null : LocalActionCatalog.DefaultTierOf(place);
            personaDetail = PersonaModelDetailed(effective, personaSpecialty, ownerId, placeTier,
                overrideTier, specialtyKey: specialtyKey);
            // Резолв дал ответ — в т.ч. битую ссылку пресета (показываем «пресет удалён»,
            // а не падаем на место): у Preview это валидный исход строки-итога.
            if (personaDetail.Model is not null || personaDetail.PresetBroken) return personaDetail;
            // Иначе — матрицы ничего не задали, падаем на место.
        }
        if (!string.IsNullOrWhiteSpace(place))
            return personaDetail is null
                ? ResolveDetailed(place!, null, ownerId)
                : ResolveDetailed(place!, null, ownerId).WithEffort(personaDetail.Effort, personaDetail.EffortSource);
        // personaDetail уже несёт своё (Effort, EffortSource) — перезапись теми же значениями
        // тождественна (инвариант «источник хранится только с непустым значением» выполнен
        // на всех точках создания detail), поэтому просто возвращаем его (хвост дельты e81d81dd)
        return personaDetail ?? ModelSourceDetail.Empty;
    }

    // Полный резолв персоны с источником (те же шаги, что PersonaModel). personaSpecialty передаётся
    // снаружи: для превью карточки специальности матрицы строятся по ней даже без персоны.
    // specialtyKey — ключ-строка (B1a): специальность-данные реестра или встроенный ключ;
    // null — выводится из Persona.SpecialtyKey, затем из personaSpecialty.
    private ModelSourceDetail PersonaModelDetailed(Persona persona, PersonaSpecialty personaSpecialty,
        string? ownerId, ModelTier? placeDefaultTier, ModelTier? overrideTier,
        TierMatrix? stageMatrix = null, string overrideOrigin = "task", string? specialtyKey = null,
        TierEfforts? stageEfforts = null)
    {
        var key = specialtyKey ?? PersonaKeyOf(personaSpecialty, persona.SpecialtyKey);
        // 1. Явная модель персоны (в т.ч. preset) — сильнее всего. Усилие — Persona.Effort
        // (источник persona-effort): матрицы в этой ветке не участвуют.
        if (!string.IsNullOrWhiteSpace(persona.Model))
            return PrimaryDetailed(persona.Model.Trim(), ownerId, ModelSource.PersonaModel, null, null)
                .WithEffort(persona.Effort, ModelSource.PersonaEffort);

        // 2. Уровень: задача/этап → персона → специальность → дефолт места. Уровень
        // персоны — Persona.ModelTier (решение 09.12.2026: поле вернулось в цепочку,
        // миграция 15.08.2026 в TierMedium снята); null — уровень наследуется от
        // специальности или дефолта места.
        ModelTier level;
        string origin;
        if (overrideTier is { } ot) { level = ot; origin = overrideOrigin; }
        else if (persona.ModelTier is { } pmt) { level = pmt; origin = "persona"; }
        else if (HasSpecialtyKey(key) && specialty is not null
            && specialty.SpecialtyDefaultTier(ownerId ?? "", key) is { } sdt)
        { level = sdt; origin = "specialty"; }
        else if (placeDefaultTier is { } pdt) { level = pdt; origin = "place"; }
        // Пустой резолв: ни уровень, ни матрицы ничего не сказали — модель null,
        // усилие всё равно Persona.Effort (источник persona-effort).
        else return ModelSourceDetail.Empty.WithEffort(persona.Effort, ModelSource.PersonaEffort);

        var (matrices, personaMatrixCount) = PersonaMatricesFor(key, persona, ownerId);
        // Матрица этапа — первая (самая узкая); индексы персоны и специальности сдвигаются на неё
        var stageCount = 0;
        if (stageMatrix is not null) { matrices.Insert(0, stageMatrix); stageCount = 1; }
        var cell = userTiers?.ModelForWithSource(level, ownerId, matrices)
            ?? new TierCellResult(appSettings.TierModel(level), TierCellOrigin.InstanceSlot, -1);
        var source = cell.Origin switch
        {
            TierCellOrigin.NarrowMatrix when cell.MatrixIndex < stageCount => ModelSource.StageCell,
            TierCellOrigin.NarrowMatrix when cell.MatrixIndex < stageCount + personaMatrixCount => ModelSource.PersonaCell,
            TierCellOrigin.NarrowMatrix => ModelSource.SpecialtyCell,
            TierCellOrigin.OwnerSlot => ModelSource.OwnerSlot,
            TierCellOrigin.InstanceSlot => ModelSource.InstanceSlot,
            _ => null,
        };
        // Усилие: ЯВНО заданная ячейка effort этапа (stageEfforts) для выбранного уровня
        // применяется прежде остальных матриц и независимо от ячейки его модели. Далее — Р1:
        // от самой узкой матрицы до выигравшей ВКЛЮЧИТЕЛЬНО; модель дал слот — по всем
        // матрицам (матрица этапа Efforts=null — отсеивается сама). Фолбэк — Persona.Effort
        // (источник persona-effort).
        var stageEffort = StageEffortOf(stageEfforts, level);
        var (effort, effortSource) = stageEffort is not null
            ? (stageEffort, ModelSource.StageEffort)
            : EffortAcrossMatrices(matrices, cell, level, personaMatrixCount, stageCount);
        if (effort is null) { effort = persona.Effort; effortSource = ModelSource.PersonaEffort; }
        return PrimaryDetailed(cell.Value, ownerId, source, level, origin)
            .WithEffort(effort, effortSource);
    }

    // Узкие матрицы для разворота уровня с подсчётом, сколько матриц в начале относятся к персоне
    // (0 или 1) — чтобы источник выигравшей ячейки назвать «ячейка персоны» vs «ячейка специальности».
    // ЕДИНСТВЕННЫЙ построитель списка (PersonaMatrices делегирует сюда): индекс модели и
    // индекс усилия не могут разойтись. Матрица персоны несёт и модели, и усилия
    // (EffortsOfPersona); в список она не попадает, только если пуста ЦЕЛИКОМ (IsBlank) —
    // персона, у которой заданы лишь усилия, остаётся, иначе индексы разъедутся.
    // По переданному ключу (а не persona.Specialty) — для превью карточки специальности
    // и для специальности-данных: ключ реестра разрешается в сторе, наследования матриц
    // от его базы нет (только запись ключа и DefaultSpecialty).
    private (List<TierMatrix> Matrices, int PersonaMatrixCount) PersonaMatricesFor(
        string specialtyKey, Persona persona, string? ownerId)
    {
        var matrices = new List<TierMatrix>();
        var pm = new TierMatrix(persona.TierStrong, persona.TierMedium, persona.TierWeak,
            EffortsOfPersona(persona));
        var personaCount = 0;
        if (!pm.IsBlank) { matrices.Add(pm); personaCount = 1; }
        if (HasSpecialtyKey(specialtyKey) && specialty is not null)
            matrices.AddRange(specialty.SpecialtyMatrices(ownerId ?? "", specialtyKey));
        return (matrices, personaCount);
    }

    // Ключ специальности персоны: явный SpecialtyKey, иначе camelCase-значение enum.
    private static string PersonaKeyOf(PersonaSpecialty specialty, string? specialtyKey) =>
        string.IsNullOrWhiteSpace(specialtyKey) ? SpecialtyCatalog.KeyOf(specialty) : specialtyKey.Trim();

    // Ключ задаёт специальность (не «none» и не пусто).
    private static bool HasSpecialtyKey(string? specialtyKey) =>
        !string.IsNullOrWhiteSpace(specialtyKey)
        && !string.Equals(specialtyKey.Trim(), SpecialtyCatalog.KeyOf(PersonaSpecialty.None),
            StringComparison.OrdinalIgnoreCase);

    // Значение ячейки/модели → ModelSourceDetail. preset:{id} разворачивается в цепочку
    // (первый шаг = Model); битая ссылка → Model=null, Preset.Broken=true. Пустое значение —
    // Empty (нет ответа, вызывающий падает дальше). baseSource описывает, ГДЕ выбрано значение
    // (ячейка персоны/специальности, слот, явная модель) — он ортогонален раскрытию пресета.
    private ModelSourceDetail PrimaryDetailed(string? value, string? ownerId,
        string? baseSource, ModelTier? tier, string? origin)
    {
        if (string.IsNullOrWhiteSpace(value))
            return new ModelSourceDetail(null, baseSource, tier, origin, null, []);
        if (LocalActionOverridesStore.IsPresetRoute(value))
        {
            var id = LocalActionOverridesStore.ParsePresetRoute(value)!;
            var preset = specialty?.FindPreset(ownerId ?? "", id);
            if (preset is null)
                return new ModelSourceDetail(null, baseSource, tier, origin,
                    new ModelPresetPreview(id, null, [], true), []);
            var chain = ExpandRouteToModels(value, ownerId, agentic: true);
            return new ModelSourceDetail(chain.FirstOrDefault(), baseSource, tier, origin,
                new ModelPresetPreview(preset.Id, preset.Name, preset.Steps, false), chain);
        }
        return new ModelSourceDetail(value, baseSource, tier, origin, null, [value]);
    }

    // Полный резолв места с источником (те же шаги, что Resolve).
    private ModelSourceDetail ResolveDetailed(string usageKey, string? explicitModel, string? ownerId)
    {
        var action = LocalActionCatalog.Find(usageKey);
        var agentic = action?.Agentic ?? false;
        var (route, source) = ResolveRawRouteWithSource(usageKey, explicitModel, ownerId, action);
        if (string.IsNullOrWhiteSpace(route))
            return new ModelSourceDetail(null, source, null, null, null, []);

        var chain = ExpandRouteToModels(route, ownerId, agentic);
        ModelPresetPreview? preset = null;
        if (LocalActionOverridesStore.IsPresetRoute(route))
        {
            var id = LocalActionOverridesStore.ParsePresetRoute(route)!;
            var p = specialty?.FindPreset(ownerId ?? "", id);
            preset = p is null
                ? new ModelPresetPreview(id, null, [], true)
                : new ModelPresetPreview(p.Id, p.Name, p.Steps, false);
        }

        // Эффективный уровень и его источник — только когда шли через слот дефолта места
        // (explicit/assignment уровня не имеют; preset говорит сам за себя).
        ModelTier? effTier = null;
        string? tierOrigin = null;
        if (preset is null && source is ModelSource.OwnerSlot or ModelSource.InstanceSlot)
        {
            effTier = action is null ? ModelTier.Medium : LocalActionCatalog.EffectiveDefaultTier(action);
            tierOrigin = "place";
        }
        var model = preset?.Broken == true ? null : chain.FirstOrDefault();
        return new ModelSourceDetail(model, source, effTier, tierOrigin, preset, chain);
    }

    // --- Чип модели на карточке персоны-сабагента (спека «Чип модели…») ---
    // Состояние — функция пары (персона, сессия): алиас пина из frontmatter .md-агента
    // (та же формула, что генерит PersonaAgentFileSync) + провайдер модели самой сессии.
    // Считается здесь же — второй точки истины нет.

    /// <summary>
    /// Пин сабагента персоны как пара (Model, Effort) (frontmatter .md-агента): модель
    /// персоны/уровня → назначение места «сабагенты-консультанты». Без ?? persona.Model —
    /// его добавляет вызывающий, когда резолв места молчит. Общая точка с
    /// PersonaAgentFileSync.Generate. Effort — из резолва персоны (Р1 / persona-effort):
    /// место «сабагенты-консультанты» усилия не несёт.
    /// </summary>
    public (string? Model, string? Effort) PersonaSubagentPin(Persona persona, string? ownerId)
    {
        var pinTier = LocalActionCatalog.DefaultTierOf(LocalActionCatalog.SubagentConsultant);
        var d = PersonaModelDetailed(persona, persona.Specialty, ownerId, pinTier, null);
        var model = Resolve(LocalActionCatalog.SubagentConsultant, d.Model, ownerId);
        return (model, d.Effort);
    }

    public string? PersonaSubagentPinModel(Persona persona, string? ownerId) =>
        PersonaSubagentPin(persona, ownerId).Model;

    // Машинные kind чипа (wire-имена, фронт рисует по ним стиль, не пересобирая логику):
    //   tier            — Claude-чат, у персоны есть пин (label — сам алиас opus/sonnet/haiku);
    //   chat-model      — Claude-чат, пина нет — сабагент идёт на модели чата;
    //   provider-main   — сторонний чат, сабагент идёт на основной модели провайдера;
    //   provider-medium — сторонний чат, пин sonnet и у провайдера задан MediumModel;
    //   provider-fast   — сторонний чат, пин haiku или пина нет (CLAUDE_CODE_SUBAGENT_MODEL
    //                     = small) и у провайдера задан SmallModel.
    public sealed record SubagentModelChip(string Kind, string Label, string Hint)
    {
        public const string KindTier = "tier";
        public const string KindChatModel = "chat-model";
        public const string KindProviderMain = "provider-main";
        public const string KindProviderMedium = "provider-medium";
        public const string KindProviderFast = "provider-fast";
    }

    private const string ChipHintTier = "Модель персоны · выбрана слотом «Сабагенты-консультанты»";
    private const string ChipHintChatModel = "Своей модели у персоны нет — идёт на модели этого чата";
    private const string ChipHintProvider =
        "У персоны модель стороннего провайдера — в сабагенте она не применяется, ход идёт на модели этого чата";

    /// <summary>
    /// Состояние чипа для пары (персона, сессия): sessionModel — Session.Model чата
    /// (null — родной Claude по подписке). Маппинг стороннего чата строго по BuildCliEnv:
    /// opus/fable→main, sonnet→medium, haiku→small, без пина→CLAUDE_CODE_SUBAGENT_MODEL=small;
    /// незаданный MediumModel/SmallModel провайдера сворачивается в «основная» —
    /// именно так env отображает пустой слот на main.
    /// </summary>
    public SubagentModelChip SubagentChipFor(Persona persona, string? sessionModel, string? ownerId)
    {
        var alias = providers?.ModelTierAlias(PersonaSubagentPinModel(persona, ownerId) ?? persona.Model);
        var provider = providers?.ResolveByModel(sessionModel);

        // Родной Claude: чип показывает пин персоны либо честное «модель чата»
        if (provider is null)
            return alias is not null
                ? new SubagentModelChip(SubagentModelChip.KindTier, alias, ChipHintTier)
                : new SubagentModelChip(SubagentModelChip.KindChatModel, "модель чата", ChipHintChatModel);

        // Сторонний провайдер чата: своя модель персоны в сабагенте не применяется —
        // ход идёт на модели провайдера по слоту алиаса (env-маппинг BuildCliEnv)
        var hasMedium = !string.IsNullOrWhiteSpace(provider.MediumModel);
        var hasSmall = !string.IsNullOrWhiteSpace(provider.SmallModel);
        return alias switch
        {
            "opus" or "fable" => Main(),
            "sonnet" => hasMedium
                ? new SubagentModelChip(SubagentModelChip.KindProviderMedium, "провайдер: средняя", ChipHintProvider)
                : Main(),
            "haiku" => hasSmall ? Fast() : Main(),
            // пина нет: сабагент уходит на CLAUDE_CODE_SUBAGENT_MODEL (= small)
            null => hasSmall ? Fast() : Main(),
            _ => Main(),
        };

        SubagentModelChip Main() =>
            new(SubagentModelChip.KindProviderMain, "провайдер: основная", ChipHintProvider);
        SubagentModelChip Fast() =>
            new(SubagentModelChip.KindProviderFast, "провайдер: быстрая", ChipHintProvider);
    }
}
