using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Turn;
using FluentAssertions;
using Moq;

namespace ClaudeHomeServer.Tests.Services.Sessions;

// ФИН Б2, п.1-2: повторный вход в проектное знакомство после финала интервью —
// руководитель назначен (Project.DefaultPersonaId живой), каркас ещё pending. Надстройка
// живёт (ProjectOverlayActive), но не должна вести ко второй персоне-руководителю:
// в слой персоны уходит ветка «руководитель уже есть» — только каркас, без
// personas_create/personas_ai_team/personas_set_default. Мёртвый id руководителя
// (персону удалили) — как отсутствие: сценарий полный, предохранитель create разрешает.
public class ProjectOnboardingLeaderOverlayTests
{
    private const string OwnerId = "owner-1";
    private const string ProjectId = "prj-1";

    [Fact]
    public async Task СлойПерсоны_ЖивойРуководительИPendingКаркас_ВеткаТолькоКаркас()
    {
        var layer = await LayerAsync(leaderAlive: true);

        layer.Should().Contain("## Руководитель уже есть", "ветка ФИН Б2 попала в слой");
        layer.Should().Contain("Тимур", "имя живого руководителя доехало до инструкции");
        layer.Should().Contain("<project-preset key=\"ключ\"/>",
            "каркас при pending всё ещё предлагается");
        // Интервью и шаг команды убраны — второй персоны-руководителя не будет
        layer.Should().NotContain("этот проект больше про документы", "вопрос о типе не повторяется");
        layer.Should().NotContain("3–4 вопроса о сути");
        layer.Should().NotContain("Создавай участников через", "шаг создания команды убран");
        layer.Should().NotContain("Кто из них ведёт проект");
        layer.Should().Contain("НЕ вызывай mcp__personas__personas_create",
            "явный запрет создавать вторую персону-руководителя");
    }

    [Fact]
    public async Task СлойПерсоны_РуководительУдалён_СценарийПолный()
    {
        var layer = await LayerAsync(leaderAlive: false);

        layer.Should().NotContain("руководитель уже есть",
            "мёртвый id руководителя — как отсутствие, деградация к полному сценарию");
        layer.Should().Contain("Создавай участников через",
            "полный сценарий: команду можно создать, предохранитель create в этом состоянии разрешает");
    }

    // Слой собирается через контрибьютор живого хода (как в ChildSafetyLayerTests):
    // резолвер и менеджер проектов — моки, сборка слоя — реальная (порядок и текст
    // оверлея проверяются на боевом тексте, а не на заглушке).
    private static async Task<string> LayerAsync(bool leaderAlive)
    {
        var defaultPersona = new Persona { Id = "default-1", Name = "Ассистент", Role = "Личный ассистент" };
        var leader = new Persona { Id = "leader-1", Name = "Тимур", Role = "Руководитель проекта" };

        var resolver = new Mock<IPersonaResolver>();
        resolver.Setup(r => r.Get("default-1", OwnerId)).Returns(defaultPersona);
        resolver.Setup(r => r.Get("leader-1", OwnerId)).Returns(leaderAlive ? leader : null);

        var projects = new Mock<IProjectManager>();
        projects.Setup(p => p.GetById(ProjectId)).Returns(new Project
        {
            Id = ProjectId,
            Name = "Банк",
            OwnerId = OwnerId,
            DefaultPersonaId = "leader-1",
            PresetKey = "pending",
        });

        var contributor = new PersonaLayerContributor(
            new Mock<IUserStore>().Object, resolver.Object, new RealLayerAssembler(),
            projects.Object, null, null, () => true);

        var session = new Session
        {
            Id = "chat-1",
            OwnerId = OwnerId,
            PersonaId = "default-1",
            ProjectId = ProjectId,
            OnboardingKind = OnboardingKinds.Project,
        };
        var ctx = new PromptSessionContext(session, OwnerId, defaultPersona, "/tmp/proj");
        var result = await contributor.BuildAsync(ctx, null);
        return result!.Sections.Single().Text;
    }

    private sealed class RealLayerAssembler : IPersonaPromptAssembler
    {
        public string Build(Persona persona, string? model, bool switched, bool greeted,
            string? teamMechanicsBlock, bool voiceMode, string? voiceStyle, bool childSafety) =>
            PersonaPromptBuilder.BuildCore(persona, "claude", switched, greeted,
                teamMechanicsBlock, voiceMode, voiceStyle, childSafety);
    }
}