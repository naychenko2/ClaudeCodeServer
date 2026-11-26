using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using FluentAssertions;
using Moq;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Дефект 46a86c5f: реплика, дошедшая до live-рассылки, обязана быть в истории.
///
/// Прежний порядок приёма был обратным: live-баллон шёл в ленту до записи (OnUserMessage стоял
/// в конце приёма), а пути отказа после рассылки — вердикт детского маршрута и лимитов,
/// EnsureProcessOrRefuse — выходили раньше записи. Итог для пользователя: хаб вернул Started
/// (клиент нарисовал баллон, useSession.ts:825), реплика видна в живой ленте, карточка отказа в
/// истории есть (RefuseTurnAsync), а самой реплики нет нигде — после перезагрузки исчезает и
/// баллон. Правка — порядок «запись → её live-копия»: реплика пишется до рассылки
/// (TurnIntake.RecordAcceptedUserMessageAsync), и одна эта точка закрывает все пути отказа
/// после неё.
///
/// Сам путь отказа (реплика в истории + ход не дошёл до процесса) меряют ChildLiveProcessRouteRefusalTests
/// и ChildTurnRouteRefusalTests — им добавлена проверка реплики в истории там же, где уже
/// мерится карточка отказа. Здесь — то, чего там нет: порядок записи относительно live-баллона,
/// одиночность записи на обычном ходе и граница правки: до-баллонные точки отказа (сфера персоны,
/// «пиши сюда только владельцу-ребёнку») не записывают — там рассылки не было, а отказ автора
/// держит контракт ADR-041 И9′ (реплика не-участника не входит в переписку ребёнка).
///
/// Мутация (проба — в копии scripts/mutation-copy.sh): вернуть запись на прежнее место —
/// снять её из main-line и поставить обратно после ApplyStatusAsync(Working), т.е. ниже точек
/// отказа. Краснеют ровно названные: ЖивойНетронутыйПроцесс… в ChildLiveProcessRouteRefusalTests
/// (реплики нет в снимке при живом баллоне клиента и текучем отказе — ровно симптом дефекта) и
/// НормальныйХод_РепликаЗаписанаОдинРаз_ИРаньшеLiveБаллона (баллон опережает запись).
/// SetPersona правка не трогает: она остаётся на своей точке, после подъёма процесса.
/// </summary>
public class TurnIntakeUserMessageHistoryTests : SessionManagerTestBase
{
    // Свободный чат с подставным процессом: сообщение идёт прямым путём (SendDirectAsync),
    // минуя очередь. Модель — из конфига базовой фикстуры (LlmProviders:glm), подмена модели
    // персоне нужна только чтобы не остаться без модели при подъёме процесса.
    private async Task<(Session Session, object Entry, Mock<ILlmSessionAdapter> Adapter)> MkFreeChatWithStubAsync(string suffix)
    {
        var dir = MkProjectDir("tmh_" + suffix);
        var project = _projectManager.Create("TMH-" + suffix, dir, TestUserId, TestUsername);
        var persona = _personaManager.Create(TestUserId, "Обычная-" + suffix, role: null, description: null,
            systemPrompt: null, model: "glm-5.2", effort: null, scope: PersonaScope.Project,
            projectId: project.Id, color: null, greeting: null, memoryEnabled: false);
        var session = await _sut.CreateAsync(project.Id, ClaudeMode.Auto, name: "есть имя", personaId: persona.Id);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        adapter.SetupGet(a => a.HasLiveTurn).Returns(false);
        SetProcess(entry, adapter.Object);
        return (session, entry, adapter);
    }

    // ── порядок и идентичность обычного хода: ровно одна запись, раньше своего live-баллона ──

    [Fact]
    public async Task НормальныйХод_РепликаЗаписанаОдинРаз_ИРаньшеLiveБаллона()
    {
        var (session, entry, _) = await MkFreeChatWithStubAsync("order");

        // Снимок в момент рассылки: гейт broadcaster'а стоит ровно там, где live-копия уходит
        // в session-группу, — по нему видно, что запись была раньше баллона.
        var recordedAtBroadcastTime = false;
        _broadcaster.Gate = msg =>
        {
            if (msg is UserMessageMessage { Text: "сделай отчёт" })
                recordedAtBroadcastTime = GetAccumulator(entry).GetAll()
                    .Any(m => m is StoredUserMessage u && u.Text == "сделай отчёт");
            return Task.CompletedTask;
        };
        try
        {
            await _sut.SendMessageAsync(session.Id, "сделай отчёт", [], senderUserId: TestUserId);
        }
        finally { _broadcaster.Gate = null; }

        var history = (await _sut.GetHistoryAsync(session.Id)).ToList();
        history.OfType<StoredUserMessage>().Where(u => u.Text == "сделай отчёт").Should()
            .ContainSingle("точка записи одна: обычный ход не удваивает реплику");
        recordedAtBroadcastTime.Should().BeTrue(
            "live-баллон идёт после записи: живая копия никогда не опережает историю");
        history.OfType<StoredUserMessage>().Single().SenderUserId.Should().Be(TestUserId,
            "автор реплики резолвится приёмом и не теряется из-за смены точки записи");
    }

    // ── авторство постов хода не съехало: SetPersona держится на своей точке (после подъёма
    // процесса и маршрутизации спикера), и пост этого хода несёт персону чата ──

    [Fact]
    public async Task НормальныйХод_ПостХранитАвтораХода()
    {
        var (session, entry, _) = await MkFreeChatWithStubAsync("persona");

        await _sut.SendMessageAsync(session.Id, "сделай отчёт", [], senderUserId: TestUserId);
        var acc = GetAccumulator(entry);
        await InvokeOnMessageAsync(session.Id, acc, new TextDeltaMessage("готово"), TestRunId);
        await InvokeOnMessageAsync(session.Id, acc, new ResultMessage("success", 10, 1, null, null), TestRunId);

        var history = (await _sut.GetHistoryAsync(session.Id)).ToList();
        history.OfType<StoredTextMessage>().Single(m => m.Text == "готово").PersonaId
            .Should().Be(session.PersonaId,
                "текст-сообщения истории получают персону на момент хода — правка точки записи это не трогает");
    }

    // ── граница правки: до-баллонный отказ не записывает. Сферная персона (проект вне её
    // сферы) отказывает в ZoneRefusalForTurn — раньше live-рассылки; реплика в историю урока
    // не легла и не должна лечь: там не было живой копии, которой должна соответствовать запись
    // (тот же контракт, что КураторСообщениеВУроке: реплика не-участника не входит в переписку) ──

    [Fact]
    public async Task ОтказДоLiveРассылки_РепликаНеЗаписывается_БаллонаНет()
    {
        var dir = MkProjectDir("tmh_zone");
        var project = _projectManager.Create("TMH-zone", dir, TestUserId, TestUsername);
        var session = await _sut.CreateAsync(project.Id, ClaudeMode.Auto, name: "есть имя");
        var spherePersona = _personaManager.Create(TestUserId, "Сферная", role: null, description: null,
            systemPrompt: null, model: null, effort: null, scope: PersonaScope.Sphere,
            projectId: null, color: null, greeting: null, memoryEnabled: false, sphereId: "s-gone");
        session.PersonaId = spherePersona.Id;

        await _sut.SendMessageAsync(session.Id, "нужен отчёт", [], senderUserId: TestUserId);

        var history = (await _sut.GetHistoryAsync(session.Id)).ToList();
        history.OfType<StoredErrorMessage>().Should().ContainSingle(
            "отказ в ленте есть — он и есть ответ на попытку");
        history.OfType<StoredUserMessage>().Should().BeEmpty(
            "до точки отказа реплика не публиковалась живьём: записи, которой должна соответствовать live-копия, нет");
        Sent<UserMessageMessage>().Should().BeEmpty("и живой баллон этой реплики сервер не рассылал");
    }
}
