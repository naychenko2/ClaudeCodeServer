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
        PromptSessionContext sessionContext, string? turnText) =>
        Task.FromResult<PromptSectionContribution?>(new PromptSectionContribution(
            [new PromptSection(Key, OrchestratorDirective.SectionText, Title)]));
}
