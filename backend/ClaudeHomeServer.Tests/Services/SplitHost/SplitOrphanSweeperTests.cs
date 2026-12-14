using ClaudeHomeServer.Services.Execution;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services.SplitHost;

/// <summary>
/// Сторож сирот пары split-host (OC-ISO, OC-2A0, У14): гашение пары висит на StopAsync, а он
/// умирает вместе с бэкендом — контейнеры переживают упавший инстанс. Три замка: чужой формат
/// не трогаем, живого владельца не трогаем, мёртвого гасим. Docker — двойник, сбои fail-open.
/// </summary>
public sealed class SplitOrphanSweeperTests
{
    private const int DeadPid = 4242;
    private const int LivePid = 5151;

    private static SplitContainerInfo Container(string name, int ownerPid) =>
        new(name, ownerPid, "instance-1", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");

    [Fact]
    public void Отбор_ГаситТолькоСиротПоТрёмЗамкам()
    {
        string[] units =
        [
            "ccs-split-owner-dead-out",
            "ccs-split-owner-live-in",
            "postgres",                 // чужое имя — не нашего формата
            "ccs-split-foreign",        // наш префикс, но владелец не разобран (0)
        ];
        var containers = new[]
        {
            Container(units[0], DeadPid),
            Container(units[1], LivePid),
            Container(units[2], DeadPid),
            Container(units[3], 0),
        };

        var orphans = SplitOrphanSweeper.SelectOrphans(containers, pid => pid == LivePid);

        orphans.Select(o => o.Name).Should().Equal("ccs-split-owner-dead-out");
    }

    [Fact]
    public async Task Уборка_ГаситНайденныхСиротЧерезШов()
    {
        var inventory = new RecordingInventory(
        [
            Container("ccs-split-a-dead-out", DeadPid),
            Container("ccs-split-a-live-out", LivePid),
            Container("postgres", DeadPid),
        ]);
        var sweeper = new SplitOrphanSweeper(Options(), inventory, pid => pid == LivePid);

        await sweeper.SweepAsync();

        inventory.Removed.Should().Equal("ccs-split-a-dead-out");
    }

    [Fact]
    public async Task Уборка_ПеречислениеУпало_НеБросаетИНеГасит()
    {
        var inventory = new RecordingInventory([]) { FailList = true };
        var sweeper = new SplitOrphanSweeper(Options(), inventory, _ => false);

        var act = async () => await sweeper.SweepAsync();

        await act.Should().NotThrowAsync("уборка сирот fail-open: сбой не роняет старт бэкенда");
        inventory.Removed.Should().BeEmpty();
    }

    [Fact]
    public async Task ПериодическийТик_ТаЖеУборка()
    {
        var inventory = new RecordingInventory([Container("ccs-split-a-dead-in", DeadPid)]);
        var sweeper = new SplitOrphanSweeper(Options(), inventory, _ => false);

        await sweeper.OnPeriodicTickAsync();

        inventory.Removed.Should().Equal("ccs-split-a-dead-in");
    }

    [Fact]
    public async Task СнятиеУпало_ПрочиеСиротыГасятся()
    {
        var inventory = new RecordingInventory(
        [
            Container("ccs-split-a-dead-1", DeadPid),
            Container("ccs-split-a-dead-2", DeadPid),
        ]) { FailFirstRemove = true };
        var sweeper = new SplitOrphanSweeper(Options(), inventory, _ => false);

        var act = async () => await sweeper.SweepAsync();

        await act.Should().NotThrowAsync("сбой снятия одной сироты не срывает уборку остальных");
        inventory.Removed.Should().Contain("ccs-split-a-dead-2");
    }

    private static SplitHostOptions Options() => new()
    {
        OuterImage = "ccs/outer@sha256:" + new string('a', 64),
        InnerImage = "ccs/inner@sha256:" + new string('b', 64),
        StandRoot = "/stand",
        ProfilesRoot = "/stand/profiles",
        ProjectRoot = "/stand/projects/chat",
        SocketRoot = "/stand/sockets",
        ClaudeBinaryPath = "/stand/bin/claude",
        ClaudeBinarySha256 = new string('0', 64),
        StubScriptPath = "/stand/bin/split-claude-stub.mjs",
        OpencodeConfigDir = "/stand/config/opencode",
        OwnerUids = new Dictionary<string, int>(StringComparer.Ordinal) { ["owner"] = 1001 },
    };

    private sealed class RecordingInventory(IReadOnlyList<SplitContainerInfo> containers) : ISplitContainerInventory
    {
        public List<string> Removed { get; } = [];

        public bool FailList { get; init; }

        public bool FailFirstRemove { get; init; }

        private int _removeAttempts;

        public Task<IReadOnlyList<SplitContainerInfo>> ListAsync(CancellationToken cancellationToken) =>
            FailList
                ? throw new TimeoutException("шина молчит")
                : Task.FromResult(containers);

        public Task RemoveAsync(string name, CancellationToken cancellationToken)
        {
            // Срывается ровно первая попытка: следующая сирота обязана всё равно погаснуть.
            if (FailFirstRemove && _removeAttempts++ == 0) throw new IOException("docker rm сорвался");
            Removed.Add(name);
            return Task.CompletedTask;
        }
    }
}
