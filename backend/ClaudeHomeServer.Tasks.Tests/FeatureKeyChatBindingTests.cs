using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks.Projector;

namespace ClaudeHomeServer.Tasks.Tests;

// Б1 «Имя ключевого чата = название фичи»: привязка для ОТОБРАЖЕНИЯ имени в строке индекса
// (FeatureIndexRow.KeyChat). Источник имени — Title эпика; Session.Name не переписывается,
// маршрут докладов (KeySessionId / FeatureKeyChain) не меняется.
//
// Правило: явный выделенный чат старта при подтверждённой паре (запись FeatureStartStore,
// ReservedChatId == epic.SourceSessionId и чат жив) → иначе единственное живое звено цепочки.
// Привязка выдаётся только однозначному чату (|M[chat]| = 1); общий, удалённый и чужой не дают.
public class FeatureKeyChatBindingTests
{
    private static TaskItem Epic(string id, string? sourceSessionId = null) => new()
    {
        Id = id,
        Role = TaskRoles.Feature,
        SourceSessionId = sourceSessionId,
        CreatedAt = DateTime.UtcNow,
    };

    private static TaskItem Child(string id, string featureId, string? launchedBy = null,
        TaskItemStatus status = TaskItemStatus.Todo) => new()
    {
        Id = id,
        FeatureId = featureId,
        Role = TaskRoles.Step,
        StepRef = "Ш1",
        ExecutorLaunchedBySessionId = launchedBy,
        Status = status,
    };

    private static FeatureIndexSession Live(string id, string? taskId = null) =>
        new(id, taskId, null, false, null, null);

    private static FeatureIndexRow Row(FeatureIndex index, string featureId) =>
        index.Features.Single(f => f.FeatureId == featureId);

    // Стартовая пара: явный чат старта перекрывает цепочку, но маршрут докладов остаётся
    // цепочечным — KeySessionId берётся из FeatureKeyChain, как прежде.
    [Fact]
    public void ЯвныйЧатСтарта_ПерекрываетЦепочку_МаршрутДокладовНеМеняется()
    {
        var epic = Epic("epic-start", sourceSessionId: "chat-start");
        var step = Child("s1", epic.Id, launchedBy: "chat-chain");
        var sessions = new[] { Live("chat-start"), Live("chat-chain"), Live("chat-exec", "s1") };
        var startChats = new Dictionary<string, string> { [epic.Id] = "chat-start" };

        var row = Row(FeatureProjector.BuildIndexCore([epic, step], sessions, null, null, startChats), epic.Id);

        row.KeyChat.Should().NotBeNull();
        row.KeyChat!.ChatId.Should().Be("chat-start");
        row.KeyChat.Source.Should().Be(FeatureKeyChatBinding.SourceStart);
        row.KeyChat.FeatureId.Should().Be(epic.Id);
        // Доклады — по цепочке (самый частый чат-запускающий), FeatureKeyChain не тронут.
        row.KeySessionId.Should().Be("chat-chain", "маршрут докладов остаётся цепочечным");
    }

    // Старая однозначная пара без записи старта: имя берётся у эпика (Title), источник — цепочка.
    [Fact]
    public void СтараяОднозначнаяПара_ИмяЭпика_ИсточникЦепочка()
    {
        var epic = Epic("epic-old", sourceSessionId: "chat-src");
        epic.Title = "Название фичи";
        var sessions = new[] { Live("chat-src") };

        var row = Row(FeatureProjector.BuildIndexCore([epic], sessions), epic.Id);

        row.KeyChat.Should().NotBeNull();
        row.KeyChat!.ChatId.Should().Be("chat-src");
        row.KeyChat.Source.Should().Be(FeatureKeyChatBinding.SourceChain);
        row.KeyChat.Title.Should().Be("Название фичи", "источник имени — TaskItem.Title эпика");
    }

    // Общий неоднозначный чат: чат ведёт две фичи — привязки нет ни у одной.
    [Fact]
    public void ОбщийНеоднозначныйЧат_ПривязкиНет()
    {
        var epicA = Epic("epic-a", sourceSessionId: "chat-shared");
        var epicB = Epic("epic-b", sourceSessionId: "chat-shared");
        var sessions = new[] { Live("chat-shared") };

        var index = FeatureProjector.BuildIndexCore([epicA, epicB], sessions);

        Row(index, epicA.Id).KeyChat.Should().BeNull("чат состоит в двух фичах — защитный случай");
        Row(index, epicB.Id).KeyChat.Should().BeNull();
        // Маршрут докладов при этом прежний: чат остаётся ключевым звеном цепочки.
        Row(index, epicA.Id).KeySessionId.Should().Be("chat-shared");
    }

    // Удалённая (не живая в снимке владельца) связь привязки не даёт.
    [Fact]
    public void УдалённаяПривязка_ПривязкиНет()
    {
        var epic = Epic("epic-gone", sourceSessionId: "chat-gone");
        var startChats = new Dictionary<string, string> { [epic.Id] = "chat-gone" };

        var row = Row(FeatureProjector.BuildIndexCore([epic], [], null, null, startChats), epic.Id);

        row.KeyChat.Should().BeNull("чата старта нет в снимке владельца");
        row.KeySessionId.Should().BeNull();
    }

    // Чат старта удалён, но цепочка находит другое живое звено — привязка по цепочке.
    [Fact]
    public void ЧатСтартаУдалён_ПадаемНаЦепочку()
    {
        var epic = Epic("epic-fallback", sourceSessionId: "chat-gone");
        var step = Child("s1", epic.Id, launchedBy: "chat-chain");
        var sessions = new[] { Live("chat-chain") };
        var startChats = new Dictionary<string, string> { [epic.Id] = "chat-gone" };

        var row = Row(FeatureProjector.BuildIndexCore([epic, step], sessions, null, null, startChats), epic.Id);

        row.KeyChat.Should().NotBeNull();
        row.KeyChat!.ChatId.Should().Be("chat-chain");
        row.KeyChat.Source.Should().Be(FeatureKeyChatBinding.SourceChain);
    }

    // Чужой чат старта (не в снимке владельца) — тоже не привязка.
    [Fact]
    public void ЧужойЧатСтарта_ПривязкиНет()
    {
        var epic = Epic("epic-foreign", sourceSessionId: "chat-foreign");
        var startChats = new Dictionary<string, string> { [epic.Id] = "chat-foreign" };

        var row = Row(FeatureProjector.BuildIndexCore([epic], [Live("chat-own")], null, null, startChats), epic.Id);

        row.KeyChat.Should().BeNull("чужого чата в снимке владельца нет");
    }

    // Чат исполнителя ключевым для имени не становится: имя фичи задаёт только ключевой чат.
    [Fact]
    public void ЧатИсполнителя_ПривязкуНеПолучает()
    {
        var epic = Epic("epic-exec", sourceSessionId: "chat-key");
        var step = Child("s1", epic.Id, launchedBy: "chat-key", status: TaskItemStatus.InProgress);
        var sessions = new[] { Live("chat-key"), Live("chat-exec", "s1") };

        var index = FeatureProjector.BuildIndexCore([epic, step], sessions);
        var row = Row(index, epic.Id);

        row.KeyChat!.ChatId.Should().Be("chat-key");
        index.Chats["chat-exec"].Single().FeatureId.Should().Be(epic.Id);
        index.Chats["chat-exec"].Single().Kind.Should().Be("executor");
    }
}
