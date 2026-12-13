using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Tasks.Journal;
using ClaudeHomeServer.Services.Team;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// Доработка B2 (ревью 0c86cb0d, пункт 1): сценарий «фича поработала в штабе → режим
// выключен». Накопительный счётчик пробуждений копился всю штабную жизнь скрыто
// (продвижением не сбрасывался), и выключение режима (TeamImplement=null) возвращало
// гейт сторожа к нему: немедленная карточка «Бюджет пробуждений исчерпан» и остановка
// пробуждений до «Продолжить». Механизм: переключение режима — явное действие человека,
// TeamEnableService зовёт шов IFeatureWakeBudget (реализация — FeatureWatchService,
// тот же singleton, что и замок тика): сбрасываются накопительный счётчик и серия без
// продвижения. Мутация «не обнулять WakesUsed в ResetAsync» краснит первый тест.
public class TeamModeToggleWakeBudgetTests : SessionManagerTestBase
{
    [Fact]
    public async Task ВыключениеРежимаШтаба_СбрасываетБюджет_КарточкаИсчерпаноНемедленноНеПоявляется()
    {
        // Штаб-чат с координатором (гард B2 приёмки) и штабная фича, привязанная к нему.
        // FeatureId проставляется ПОСЛЕ включения: включение пересоздаёт TeamImplement.
        var session = await MakeStabForModeAsync("wb-off");
        var epic = CreateEpic(session.ProjectId!, session.Id);
        await _sut.SetTeamImplementAsync(session.Id, enabled: true, userId: TestUserId);
        ((ITeamRunState)_sut).WithTeamState(session.Id, t => { t.FeatureId = epic.Id; return true; });

        // Состояние как после штабной жизни: накопительный счётчик за потолком (дефолт 10),
        // серия без продвижения ненулевая.
        var store = new FeatureWatchStateStore(System.IO.Path.Combine(_tempDir, "feature-watch"));
        store.Save(TestUserId, new FeatureWatchOwnerState
        {
            WakesUsed = { [epic.Id] = 10 },
            WakesSinceProgress = { [epic.Id] = 3 },
        });

        // Будильник с подменами — гарнитура UnifiedFeatureAlarmTests: Sender подставной,
        // Sessions — настоящий справочник; DataPath → та же папка feature-watch.
        var alarm = new AlarmSender();
        var fw = new FeatureWatchService(_taskStore,
            new FeatureJournalStore(System.IO.Path.Combine(_tempDir, "feature-journal")),
            new ServiceCollection().BuildServiceProvider(),
            new ConfigurationBuilder()
                .AddInMemoryCollection(new Dictionary<string, string?>
                {
                    ["DataPath"] = System.IO.Path.Combine(_tempDir, "projects.json"),
                }).Build(),
            NullLogger<FeatureWatchService>.Instance)
        { Sender = alarm, Sessions = _sut };

        // Прогрев вешает сброс бюджета на координатор (в проде — конструктор
        // FeatureEscalationChannel, TasksGlue); в тесте вешаем вручную, как
        // TeamFeatureEscalationTests вешает FeatureStallHandler.
        _sut.TeamHandlers.WakeBudget = fw;

        // Выключение режима — та самая операция, на которой блокер проявлялся.
        await _sut.SetTeamImplementAsync(session.Id, enabled: false, userId: TestUserId);

        // Сброс случился: оба счётчика обнулены в состоянии на диске.
        var state = store.Load(TestUserId);
        state.WakesUsed.GetValueOrDefault(epic.Id).Should().Be(0,
            "переключение режима — явное действие человека, сбрасывает бюджет пробуждений");
        state.WakesSinceProgress.GetValueOrDefault(epic.Id).Should().Be(0);

        // Тик будильника по бывшей штабной фиче (now в будущем — фича простаивает):
        // карточки «исчерпано» нет, пробуждение доставляется.
        await fw.TickAsync(DateTime.UtcNow.AddHours(2));
        var card = alarm.Sent.Should().ContainSingle().Subject;
        card.Text.Should().NotContain("Бюджет пробуждений");
        store.Load(TestUserId).WakesUsed.GetValueOrDefault(epic.Id).Should().Be(1,
            "доставленное пробуждение растит свежий счётчик");
    }

    [Fact]
    public async Task ПовторноеВключениеПоверхРежима_БюджетНеСбрасывается()
    {
        // M4: повторное включение поверх активного режима — правка настроек, а не
        // переключение: счётчики сторожа не трогаются (иначе правка настроек смывала бы
        // скрытый прогресс серии).
        var session = await MakeStabForModeAsync("wb-m4");
        var epic = CreateEpic(session.ProjectId!, session.Id);
        await _sut.SetTeamImplementAsync(session.Id, enabled: true, userId: TestUserId);
        ((ITeamRunState)_sut).WithTeamState(session.Id, t => { t.FeatureId = epic.Id; return true; });

        var store = new FeatureWatchStateStore(System.IO.Path.Combine(_tempDir, "feature-watch"));
        store.Save(TestUserId, new FeatureWatchOwnerState { WakesSinceProgress = { [epic.Id] = 3 } });

        var recorder = new RecordingWakeBudget();
        _sut.TeamHandlers.WakeBudget = recorder;
        await _sut.SetTeamImplementAsync(session.Id, enabled: true, userId: TestUserId);

        recorder.Calls.Should().BeEmpty("M4 — не переключение режима, бюджет не сбрасывается");
        store.Load(TestUserId).WakesSinceProgress.GetValueOrDefault(epic.Id)
            .Should().Be(3, "серия на диске не тронута");
    }

    // Записывающая заглушка шва сброса бюджета.
    private sealed class RecordingWakeBudget : IFeatureWakeBudget
    {
        public List<(string OwnerId, string FeatureId)> Calls { get; } = [];

        public Task ResetAsync(string ownerId, string featureId)
        {
            Calls.Add((ownerId, featureId));
            return Task.CompletedTask;
        }
    }

    // Подставная доставка карточек будильника (IKeyChatCardSender) — как в
    // UnifiedFeatureAlarmTests.AlarmSender.
    private sealed class AlarmSender : IKeyChatCardSender
    {
        public List<(string SessionId, string Text)> Sent { get; } = [];

        public Task<bool> TrySendAsync(string sessionId, string text)
        {
            Sent.Add((sessionId, text));
            return Task.FromResult(true);
        }
    }
}