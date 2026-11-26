using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Sessions;
using FluentAssertions;
using Moq;

namespace ClaudeHomeServer.Tests.Services.Sessions;

/// <summary>
/// S-SRV-3: исход постановки «refused» — только там, где реплика НЕ принята в переписку.
///
/// Прежний исход: SendMessageCoreAsync возвращал Started безусловно, после SendDirectAsync —
/// и при отказе сферы, и при отказе не-владельца детского чата. Клиент по «started» рисовал
/// оптимистичный баллон, которого нет ни в ленте (live-рассылка не прошла), ни в истории
/// (реплика не записана): после перезагрузки реплика исчезала, и пользователь видел то, чего
/// не было нигде.
///
/// Граница — точка live-рассылки реплики в SendDirectAsync (TurnIntake.cs:489-498): до неё
/// ранние точки отказа (сфера персоны, не-владелец детского чата) — Refused, ни баллона, ни
/// записи; после неё (вердикт детского маршрута и лимитов, пересборка процесса) и парковка
/// DeviceWait — исход остаётся «принято»: реплику человек уже увидел или увидит.
///
/// Живая карточка отказа при этом несёт CanRetry=false: повтор той же отправкой упирается в
/// тот же отказ, а кнопка «Повторить» отправила бы ПРЕДЫДУЩУЮ реплику вместо отклонённой.
/// В историю поле не идёт (StoredErrorMessage его не несёт, снимок истории всегда canRetry=false
/// — chatReducer.ts:233), поэтому здесь оно проверяется на живом канале.
///
/// Мутации (каждая краснит ровно названное, проба — в копии scripts/mutation-copy.sh):
/// • вернуть безусловный `return SendUserOutcome.Started` в SendMessageCoreAsync — краснеет
///   РаннийОтказ… (исход снова «принято» при непринятой реплике);
/// • вернуть default `action = PersonaZone.ChangeCompanionAction` в RefuseTurnAsync — краснеет
///   сверка Action == null в РаннийОтказ… (чужое предложение на чужом отказе);
/// • снять `CanRetry: false` в RefuseTurnAsync — краснеет сверка CanRetry (кнопка «Повторить»
///   на отказе);
/// • вернуть `return true` в ветке ChildTurnRefusal и `return false` в ветке вердикта
///   ЖивойПроцессНедопустимыйМаршрут… — краснеет контроль ХодВладельца_Принят (отказом
///   становился бы любой детский ход).
/// </summary>
public class TurnIntakeRefusedOutcomeTests : SessionManagerTestBase
{
    // Детский урок (тот же признак, что у ChildToolResultRedactionTests.MkChatAsync): чат
    // свободный, под процесса — считющий мокадтер, чтобы по нему видеть: отказ не дошёл до хода.
    private async Task<(Session Session, Mock<ILlmSessionAdapter> Adapter)> MkChildLessonAsync(string suffix)
    {
        // Тот же «свободный чат с подставным процессом», что MkFreeSessionWithStubAsync, но мокадтер
        // остаётся в тесте: по нему видно, что отказанный ход до процесса не дошёл.
        var session = await MkBusySessionAsync("refused_" + suffix, SessionStatus.Active);
        session.Name = "есть имя"; // иначе фоновый уточнятор заголовка полезет в локальную модель
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        session.ChildSpace = ChildSpaces.Lessons;
        return (session, adapter);
    }

    private static void AssertTurnNotSent(Mock<ILlmSessionAdapter> adapter, string what) =>
        adapter.Verify(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>?>(),
            It.IsAny<int>(), It.IsAny<bool>(), It.IsAny<string?>()), Times.Never, what);

    // ── c1+c3+c4+c5: ранний отказ (не-владелец детского чата) ────────────────────────

    [Fact]
    public async Task РаннийОтказНеВладельцаДетскогоЧата_Refused_БезРеплики_ОднаКарточкаБезДействия()
    {
        var (session, adapter) = await MkChildLessonAsync("stranger");
        var stranger = _userStore.Add("refused-stranger", "refused-stranger-pw-123456", "user");

        var outcome = await _sut.SendMessageAsync(session.Id, "чужая реплика", [],
            senderUserId: stranger.Id);

        outcome.Should().Be(SendUserOutcome.Refused,
            "реплика не дошла до live-рассылки: «started» обещал бы баллон, которого нет нигде");
        AssertTurnNotSent(adapter, "отказанный ход не дошёл до процесса");

        // Живая лента: ни баллона реплики, ни второй ошибки — ровно одна карточка отказа.
        Sent<UserMessageMessage>().Should().BeEmpty("отклонённая реплика не рассылалась");
        var card = Sent<ErrorMessage>().Should().ContainSingle("отказ — одна карточка").Subject;
        card.Text.Should().Contain("владелец-ребёнок", "отказ назван, а не молчание");
        card.Action.Should().BeNull(
            "это не отказ сферы: собеседник урока при ребёнке остаётся, «сменить собеседника» здесь нечего предлагать");
        card.CanRetry.Should().Be(false,
            "повтор той же отправкой упирается в тот же отказ — «Повторить» отправил бы предыдущую реплику");

        var history = await _sut.GetHistoryAsync(session.Id);
        history.OfType<StoredUserMessage>().Should().BeEmpty("реплика в переписку не принята");
        history.OfType<StoredErrorMessage>().Should().ContainSingle(
            "в истории — только причина отказа (та же одна карточка, что в ленте)");
    }

    // ── контроль границы: та же фикстура, отправитель — владелец → реплика принята ────

    // Без этого контроля «Refused» значал бы просто «любой детский ход отказан»: граница
    // проходит по отправителю, а не по тому, что чат детский.
    [Fact]
    public async Task ХодВладельцаДетскогоЧата_Принят_РепликаРовноОдинРаз()
    {
        var (session, adapter) = await MkChildLessonAsync("owner");

        var outcome = await _sut.SendMessageAsync(session.Id, "свой урок", []);

        outcome.Should().Be(SendUserOutcome.Started, "свой чат своего ребёнка: граница не тронута");
        adapter.Verify(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>?>(),
            It.IsAny<int>(), It.IsAny<bool>(), It.IsAny<string?>()), Times.AtLeastOnce,
            "принятый ход дошёл до процесса");
        Sent<UserMessageMessage>().Should().ContainSingle("баллон ровно один").Which.Text.Should().Be("свой урок");
        Sent<ErrorMessage>().Should().BeEmpty("отказа нет");
    }
}
