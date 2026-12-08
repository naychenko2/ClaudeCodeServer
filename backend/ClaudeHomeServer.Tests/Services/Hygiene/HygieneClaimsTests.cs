using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Hygiene;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services.Hygiene;

// Держатели дерева: пять видов, каждый обязан защищать дерево со своей причиной.
// Снятие проверки любого вида — мутация, краснящая соответствующий тест.
public class HygieneClaimsTests
{
    private const string Path1 = "/w/proj/wt-a";

    private sealed class FakeProc(bool available, bool busy) : IWorktreeProcessProbe
    {
        public bool Available => available;
        public bool IsBusy(string worktreePath) => busy && worktreePath == Path1;
    }

    private sealed class FakeDocker(bool busy) : IDockerMountProbe
    {
        public bool Available => true;
        public bool Complete => true;
        public bool IsBusy(string worktreePath) => busy && worktreePath == Path1;
    }

    private static HygieneClaims Claims(
        IEnumerable<TaskItem>? tasks = null,
        IEnumerable<Session>? sessions = null,
        IEnumerable<string>? leases = null,
        IWorktreeProcessProbe? proc = null,
        IDockerMountProbe? docker = null) =>
        new(() => tasks ?? [], () => sessions ?? [], () => leases ?? [],
            proc ?? new FakeProc(available: false, busy: false),
            docker ?? new FakeDocker(busy: false));

    [Fact]
    public void ЗадачаДержитДерево()
    {
        var task = new TaskItem { ProjectId = "p1", Status = TaskItemStatus.InProgress, WorktreePath = Path1 };
        Claims(tasks: [task]).ReasonFor("p1", Path1).Should().Be("держит задача");
    }

    [Fact]
    public void АрхивнаяСессияТожеДержитДерево()
    {
        // Архивный чат может быть resumed и снова держать дерево: сессии берутся ВСЕ,
        // включая архивные (ArchivedAt задан, активности после него нет)
        var archived = new Session
        {
            WorktreePath = Path1,
            ArchivedAt = DateTime.UtcNow.AddHours(-5),
            UpdatedAt = DateTime.UtcNow.AddHours(-6),
        };
        archived.IsArchived.Should().BeTrue("предусловие теста: сессия архивная");
        Claims(sessions: [archived]).ReasonFor("p1", Path1).Should().Be("держит сессия");
    }

    [Fact]
    public void АрендаРевьюДержитДерево()
    {
        Claims(leases: [Path1]).ReasonFor("p1", Path1).Should().Be("аренда ревью");
    }

    [Fact]
    public void ПроцессВProcДержитДерево()
    {
        Claims(proc: new FakeProc(available: true, busy: true)).ReasonFor("p1", Path1)
            .Should().Be("занят процессом");
    }

    [Fact]
    public void МонтированиеDockerДержитДерево()
    {
        Claims(docker: new FakeDocker(busy: true)).ReasonFor("p1", Path1)
            .Should().Be("монтирование docker-контейнера");
    }

    [Fact]
    public void НиктоНеДержит_ЕстьNull()
    {
        Claims().ReasonFor("p1", Path1).Should().BeNull();
    }

    [Fact]
    public void ЗадачаДругогоПроектаИГотоваяЗадача_НеДержат()
    {
        var other = new TaskItem { ProjectId = "p2", Status = TaskItemStatus.InProgress, WorktreePath = Path1 };
        var done = new TaskItem { ProjectId = "p1", Status = TaskItemStatus.Done, WorktreePath = Path1 };
        Claims(tasks: [other, done]).ReasonFor("p1", Path1).Should().BeNull();
    }

    [Fact]
    public void ПробаНедоступна_НеДержит()
    {
        // /proc недоступен — проба ничего не знает; проход в этом случае всё равно
        // прерывается на уровне сервиса (fail-closed), но держателем дерево не считается
        Claims(proc: new FakeProc(available: false, busy: true)).ReasonFor("p1", Path1).Should().BeNull();
    }
}