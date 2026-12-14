using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Turn;

namespace ClaudeHomeServer.Services.Prompts;

// Директива оркестратора (ADR-043 §3): секция orchestrator-directive в СИСТЕМНОМ БЛОКЕ
// для ключевого чата фичи и штаба («Командная реализация»). Гейт — ЕДИНЫЙ флаг
// PromptSessionContext.OrchestratorRole (инвариант I4): вычисляется ровно один раз в
// TurnLaunchContextFactory (там же, где featureCoordinator) и переносится через
// LlmSessionContext. Второе вычисление роли из Session здесь ЗАПРЕЩЕНО: директива ⇔ гейт,
// одно значение — директива без гейта пустое слово, гейт без директивы оставляет модель
// биться в отказы П1–П8.
//
// Секция едет в системном блоке, не хвостом хода: признак меняется только между ходами
// и уже пересоздаёт процесс CLI через сигнатуру запуска (--disallowedTools), prefix cache
// не страдает. Состав tools/list не меняется.
//
// Пространство имён Services.Prompts, а не ядро сессий (Services.Sessions): тип не роль
// ядра, и правило 4 SessionCoreShapeGuardTests допускает ссылки на типы Services.Sessions
// только от фасада, самого ядра и allow-list корней композиции — регистрация в Program (Main)
// краснела бы на ссылке на тип ядра сессий.
public sealed class OrchestratorDirectiveContributor : IPromptSectionContributor
{
    // S-IV (доработка после ревью 5a46e812, M1): вместо TaskManager (вертикаль Tasks) —
    // узкий Core-шов IFeatureInterviewStage: тот же ответ «есть ли у чата незакрытая
    // interview-задача», граница Prompts→Tasks не нарушается. null — прямая сборка/тесты:
    // строка не добавляется, секция равна SectionText (паритет OrchestratorDirectiveParityTests
    // не ломается).
    private readonly IFeatureInterviewStage? _stage;

    public OrchestratorDirectiveContributor(IFeatureInterviewStage? stage = null) => _stage = stage;

    public string Key => "orchestrator-directive";
    public string Title => "Директива оркестратора";
    public int Order => 800;
    public string Group => "misc";

    // Гейт читает ТОЛЬКО перенесённый флаг — не пересчитывает роль из Session (I4).
    // IsChild — fail-closed (ADR-041 §4): директива оркестратора детскому ходу не нужна;
    // тип стоит в списке ClosedForChild сторожа PromptSectionContributorsChildGuardTests.
    public bool IsEnabled(PromptSessionContext sessionContext) =>
        sessionContext.OrchestratorRole && !sessionContext.IsChild;

    public Task<PromptSectionContribution?> BuildAsync(
        PromptSessionContext sessionContext, string? turnText)
    {
        // S-IV (разрез d605d245 §1.5): нештабной фиче строка про этап интервью добавляется,
        // когда этап действительно текущий. Штаб строку не получает: режим интервью уже в
        // TeamImplementPrompts (P2-2), дублирования нет. 2A (фича «требования фичи и
        // сходимость»): поверх строки этапа — строка про список R1…Rn, только когда у
        // открытого интервью флаг RequireRequirements=true (иначе «по ситуации»).
        var text = OrchestratorDirective.SectionText;
        if (IsInterviewStageNow(sessionContext))
        {
            text += "\n" + OrchestratorDirective.InterviewStageLine;
            if (InterviewRequiresRequirementsNow(sessionContext))
                text += "\n" + OrchestratorDirective.InterviewRequirementsLine;
        }
        return Task.FromResult<PromptSectionContribution?>(new PromptSectionContribution(
            [new PromptSection(Key, text, Title)]));
    }

    // Тот же гейт, что у IsInterviewStageNow (нештабный чат, владелец известен), плюс флаг
    // требований из слепка interview-задачи (шов IFeatureInterviewStage, реализация Tasks).
    private bool InterviewRequiresRequirementsNow(PromptSessionContext sessionContext) =>
        _stage is not null
        && sessionContext.Session.TeamImplement is null
        && sessionContext.OwnerId is { } ownerId
        && _stage.InterviewRequiresRequirements(ownerId, sessionContext.Session.Id);

    // Текущий этап фичи — интервью: у владельца есть interview-задача, не доведённая до Done,
    // и привязанная к ЭТОМУ чату (правило — в шве IFeatureInterviewStage, реализация Tasks).
    // Только нештабный чат: Session.TeamImplement здесь — НЕ пересчёт роли оркестратора
    // (I4: гейт читает флаг, секция уже отгейчена им), а различие штаб/нештаб для
    // СОДЕРЖИМОСТИ строки: у штаба интервью ведёт координатор по TeamImplementPrompts,
    // строка ему не нужна.
    private bool IsInterviewStageNow(PromptSessionContext sessionContext) =>
        _stage is not null
        && sessionContext.Session.TeamImplement is null
        && sessionContext.OwnerId is { } ownerId
        && _stage.HasOpenInterview(ownerId, sessionContext.Session.Id);
}
