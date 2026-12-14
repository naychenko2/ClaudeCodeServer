using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Sessions;
using FluentAssertions;
using Moq;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// Блокер C-D-H5B-2 (вердикт c2a7f48b, второй возврат доработки H5B): reconnect-проводка
// EnsureProcessCoreAsync обязана откатывать entry.Process/RunId/ProcessRunId при отказе
// adapter.StartAsync — по образцу catch в StartNewSessionAsync (отказ не оставляет запись).
// Без отката мёртвый адаптер остаётся в entry.Process, каждый следующий ход получает
// «Process is not null → return» и адаптер отказывает «Сессия … не запущена: StartAsync
// не вызывался или завершился отказом» (OpenCodeSession.SendMessageAsync) — тупик до
// рестарта CCS. Откат — в состояние «процесса в записи нет» (ноль — именно это значение,
// SessionEntry.RunId/ProcessRunId).
public sealed class TurnProcessHostStartRollbackTests : SessionManagerTestBase
{
    private TurnProcessHost ProcessHost => (TurnProcessHost)OwnerOf("RestoreSteerCoreAsync");

    // Личный чат резолвит корень через UserStore.ResolveChatRoot — владелец зарегистрирован
    // (как в HarnessEntryTests.MkOwner).
    private string MkOwner(string tag) => _userStore.Add("h5b-rb-" + tag, "password123", "user").Id;

    [Fact]
    public async Task OtkazStartAsync_OtkatyvaetZapis_SleduyushchiHodPodnimaetNovyAdapter()
    {
        // Фабрика-двойник: создание чата (CreateChatAsync → StartNewSessionAsync) —
        // исправный адаптер; ПЕРВОЕ переподключение — отказ StartAsync; ВТОРОЕ — исправный.
        var okAdapter = new Mock<ILlmSessionAdapter>();
        okAdapter.Setup(p => p.StartAsync()).Returns(Task.CompletedTask);
        var failAdapter = new Mock<ILlmSessionAdapter>();
        failAdapter.Setup(p => p.StartAsync())
            .ThrowsAsync(new InvalidOperationException("отказ запуска (имитация блокера C-D-H5B-2)"));
        var okAdapter2 = new Mock<ILlmSessionAdapter>();
        okAdapter2.Setup(p => p.StartAsync()).Returns(Task.CompletedTask);
        var creates = 0;
        var factory = new Mock<ILlmSessionAdapterFactory>();
        factory.Setup(f => f.Create(It.IsAny<Session>(), It.IsAny<LlmSessionContext>()))
            .Returns(() => ++creates switch
            {
                1 => okAdapter.Object,   // создание чата
                2 => failAdapter.Object, // первое переподключение — отказ запуска
                _ => okAdapter2.Object,  // следующий ход — новый адаптер
            });
        SetPrivateField(ProcessHost, "_adapters", factory.Object);

        var chat = await _sut.CreateChatAsync(MkOwner("rollback"), ClaudeMode.Auto);
        var entry = (SessionEntry)GetEntry(chat.Id);
        SetProcess(entry, null!); // без процесса — путь переподключения

        // Первый ход падает на запуске адаптера: отказ уходит вызывающему.
        var act = () => ProcessHost.EnsureProcessAsync(chat.Id, entry);
        await act.Should().ThrowAsync<InvalidOperationException>().WithMessage("*отказ запуска*");

        // Отказ запуска ОТКАТЫВАЕТ запись: мёртвый адаптер не остаётся (ноль — «процесса
        // в этой записи ещё нет», SessionEntry.ProcessRunId).
        entry.Process.Should().BeNull(
            "отказ запуска откатывает запись: мёртвый адаптер не остаётся на следующий ход");
        entry.RunId.Should().Be(0, "идентификатор прогона откатан вместе с процессом");
        entry.ProcessRunId.Should().Be(0, "идентичность ЖИВОГО процесса откатана вместе с процессом");

        // Следующий ход: поднимается НОВЫЙ адаптер (не отказавший), StartAsync проходит.
        // Без отката EnsureProcessAsync вышел бы на «Process is not null → return», и ход
        // получил бы мёртвый адаптер с «Сессия … не запущена» до рестарта CCS.
        await ProcessHost.EnsureProcessAsync(chat.Id, entry);
        entry.Process.Should().BeSameAs(okAdapter2.Object,
            "следующий ход получает новый адаптер, а не отказавший");
        entry.RunId.Should().BeGreaterThan(0, "у живого процесса есть идентификатор прогона");
    }
}