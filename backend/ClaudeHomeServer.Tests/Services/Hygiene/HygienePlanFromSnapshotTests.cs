using System.Diagnostics;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Hygiene;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services.Hygiene;

// Быстрый ручной план (дефект «Почистить не даёт отклика»): POST /plan строится из готового
// снимка инвентаря (HygieneService.CandidatesFromSnapshot), а не повторным полным обходом
// всех проектов. Бюджет скорости (c4): снимок парка ~2000 объектов (62 проекта × ~33 дерева)
// перекладывается в кандидаты за секунды, а не десятки секунд. Мутация «вернуть план на
// CollectCoreAsync» краснит тесты этого класса (на уровне сервиса — подмена пути в
// HygieneControllerTests.Plan_БерётсяИзСнимка).
public class HygienePlanFromSnapshotTests
{
    private HygieneService MakeService(params Project[] projects)
    {
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection([new KeyValuePair<string, string?>("DataPath", Path.Combine(Path.GetTempPath(), "hygiene_plan_snapshot"))])
            .Build();
        var svc = new HygieneService(config, null!, null!, null, null!, null!, null!, null!, null!,
            null!, null!, null!, null!, new HygieneRuntimeSettings(), new HygieneQueue(),
            NullLogger<HygieneService>.Instance);
        svc.ProjectsProvider = () => projects;
        return svc;
    }

    private static InventoryTreeEntry Tree(string path, string decision, string? head = "abc123") =>
        new(path, head, decision, "причина", 1024, "точно", IsPrimary: false, Nested: false);

    private static InventorySnapshot Snapshot(params InventoryProjectEntry[] projects) =>
        new(DateTime.UtcNow, InventorySnapshot.StateDone, "manual", [], projects);

    // c4 (бюджет): снимок ~2000 объектов (62 проекта × 33 дерева, у каждого 1 кандидат)
    // перекладывается в кандидаты быстрее 2 секунд. Полный обход (git на каждое дерево)
    // на таком парке шёл десятками секунд — именно он и был дефектом.
    [Fact]
    public void План_из_снимка_2000_объектов_быстрее_2_секунд()
    {
        var projects = Enumerable.Range(0, 62)
            .Select(i => new Project { Id = $"p{i}", Name = $"Проект {i}", RootPath = $"/srv/{i}", OwnerId = $"u{i}" })
            .ToArray();
        var entries = projects.Select(p => new InventoryProjectEntry(p.Id, p.Name, null,
            Enumerable.Range(0, 33)
                .Select(t => Tree($"/wt/{p.Id}/wt-{t}",
                    // 2/3 деревьев — Skip, 1/3 — кандидаты: 62 × 11 ≈ 680 кандидатов
                    t % 3 == 0 ? HygieneAction.RemoveWorktree.ToString()
                    : t % 3 == 1 ? HygieneAction.CleanArtifacts.ToString()
                    : HygieneAction.Skip.ToString()))
                .ToList(), null)).ToArray();

        var svc = MakeService(projects);
        var sw = Stopwatch.StartNew();
        var candidates = svc.CandidatesFromSnapshot(Snapshot(entries), new HygieneOptions(), null);
        sw.Stop();

        candidates.Should().HaveCount(projects.Length * 22, "Skip-решения в план не берутся");
        sw.Elapsed.Should().BeLessThan(TimeSpan.FromSeconds(2),
            $"план из снимка на ~2000 объектов занял {sw.ElapsedMilliseconds} мс — быстрый путь не медленный обход");
    }

    // Маппинг: RemoveWorktree/CleanArtifacts → кандидаты с OwnerId/RootPath проекта;
    // Skip и мусорное решение — отбрасываются.
    [Fact]
    public void План_из_снимка_маппинг_решений_и_владелей()
    {
        var project = new Project { Id = "p1", Name = "Тест", RootPath = "/srv/p1", OwnerId = "u1" };
        var svc = MakeService(project);
        var snapshot = Snapshot(new InventoryProjectEntry("p1", "Тест", null,
        [
            Tree("/wt/p1/merged", HygieneAction.RemoveWorktree.ToString(), "sha1"),
            Tree("/wt/p1/artifacts", HygieneAction.CleanArtifacts.ToString(), "sha2"),
            Tree("/wt/p1/skip", HygieneAction.Skip.ToString(), "sha3"),
            Tree("/wt/p1/garbage", "Не-решение", "sha4"),
        ], null));

        var candidates = svc.CandidatesFromSnapshot(snapshot, new HygieneOptions(), null);

        candidates.Should().HaveCount(2);
        candidates.Should().Contain(c => c.TreePath == "/wt/p1/merged"
            && c.Action == HygieneAction.RemoveWorktree && c.OwnerId == "u1" && c.RootPath == "/srv/p1");
        candidates.Should().Contain(c => c.TreePath == "/wt/p1/artifacts"
            && c.Action == HygieneAction.CleanArtifacts);
        candidates.Should().NotContain(c => c.TreePath == "/wt/p1/skip");
        candidates.Should().NotContain(c => c.TreePath == "/wt/p1/garbage");
    }

    // Фильтры: исчезнувший со скана проект, не-серверный (G10), проект с ошибкой скана,
    // белый список текущего конфига и сужение projectIds — всё отссекается.
    [Fact]
    public void План_из_снимка_фильтры_исчезнувший_белыйСписок_сужение()
    {
        var server = new Project { Id = "p1", Name = "Тест", RootPath = "/srv/p1", OwnerId = "u1" };
        var device = new Project { Id = "p2", Name = "Устройство", RootPath = "/mnt/p2", DeviceId = "dev-2" };
        var svc = MakeService(server, device); // p-gone — проект исчез со скана

        var snapshot = Snapshot(
            new InventoryProjectEntry("p1", "Тест", null,
                [Tree("/wt/p1/a", HygieneAction.CleanArtifacts.ToString())], "Владелец"),
            new InventoryProjectEntry("p2", "Устройство", null,
                [Tree("/mnt/p2/a", HygieneAction.CleanArtifacts.ToString())], null),
            new InventoryProjectEntry("p-gone", "Снесён", "список деревьев не получен", [], null),
            new InventoryProjectEntry("p-err", "Ошибка", "ошибка проекта",
                [Tree("/wt/err/a", HygieneAction.CleanArtifacts.ToString())], null));

        // Белый список: только p1; p2 (устройство, G10), исчезнувший и ошибочный — вне плана
        var whitelisted = svc.CandidatesFromSnapshot(snapshot,
            new HygieneOptions { OnlyProjects = new[] { "p1" } }, null);
        whitelisted.Should().HaveCount(1);
        whitelisted[0].TreePath.Should().Be("/wt/p1/a");

        // Без белого списка — те же фильтры по признакам проекта (G10, исчез, ошибка)
        var all = svc.CandidatesFromSnapshot(snapshot, new HygieneOptions(), null);
        all.Should().HaveCount(1);
        all[0].ProjectId.Should().Be("p1");

        // Сужение projectIds ПОВЕРХ белого списка: id вне плана — пусто
        var narrowed = svc.CandidatesFromSnapshot(snapshot,
            new HygieneOptions { OnlyProjects = new[] { "p1" } }, new[] { "p1" });
        narrowed.Should().HaveCount(1);
        var narrowedOut = svc.CandidatesFromSnapshot(snapshot,
            new HygieneOptions { OnlyProjects = new[] { "p1" } }, new[] { "no-such" });
        narrowedOut.Should().BeEmpty();
    }

    // Ревью 05541a60 major 3: белый список закреплён на ДВУХ серверных проектах — в
    // снимке два серверных проекта, текущий OnlyProjects содержит один: в плане только
    // он. Прежний тест фильтров мутацию «&& false» в OnlyProjects пропускал: второй
    // проект там — устройство (DeviceId), отсекать его делал FilesOnServer, а не список.
    [Fact]
    public void План_из_снимка_белый_список_из_двух_серверных_проектов()
    {
        var p1 = new Project { Id = "p1", Name = "Один", RootPath = "/srv/p1", OwnerId = "u1" };
        var p2 = new Project { Id = "p2", Name = "Два", RootPath = "/srv/p2", OwnerId = "u2" };
        var svc = MakeService(p1, p2);
        var snapshot = Snapshot(
            new InventoryProjectEntry("p1", "Один", null,
                [Tree("/wt/p1/a", HygieneAction.CleanArtifacts.ToString())], null),
            new InventoryProjectEntry("p2", "Два", null,
                [Tree("/wt/p2/a", HygieneAction.RemoveWorktree.ToString())], null));

        // Белый список содержит p2: p1 в план не попадает, хотя он серверный и с кандидатом
        var whitelisted = svc.CandidatesFromSnapshot(snapshot,
            new HygieneOptions { OnlyProjects = new[] { "p2" } }, null);
        whitelisted.Should().HaveCount(1);
        whitelisted[0].ProjectId.Should().Be("p2");
        whitelisted[0].TreePath.Should().Be("/wt/p2/a");

        // Контроль: без белого списка в плане оба проекта
        var all = svc.CandidatesFromSnapshot(snapshot, new HygieneOptions(), null);
        all.Should().HaveCount(2);
    }

    // Ревью 05541a60 major 1: конфиг-гейт. Решение снимка принято на момент скана, когда
    // RemoveMergedWorktrees был включён; текущий конфиг выключил снос влитых — план
    // не должен нести RemoveWorktree: решение понижается до CleanArtifacts (тот же
    // контракт, что у HygienePlanner.Decide с removeMerged:false). Мутация «убрать
    // понижение» → красный.
    [Fact]
    public void План_из_снимка_снос_влитых_выключен_понижает_до_CleanArtifacts()
    {
        var project = new Project { Id = "p1", Name = "Тест", RootPath = "/srv/p1", OwnerId = "u1" };
        var svc = MakeService(project);
        var snapshot = Snapshot(new InventoryProjectEntry("p1", "Тест", null,
            [Tree("/wt/p1/merged", HygieneAction.RemoveWorktree.ToString(), "sha1")], null));

        // При включённом сносe влитых (дефолт) решение снимка сохраняется
        var kept = svc.CandidatesFromSnapshot(snapshot, new HygieneOptions(), null);
        kept.Should().ContainSingle(c => c.Action == HygieneAction.RemoveWorktree
            && c.TreePath == "/wt/p1/merged");

        // Конфиг выключил снос влитых: RemoveWorktree в плане нет, дерево — CleanArtifacts
        var plan = svc.CandidatesFromSnapshot(snapshot,
            new HygieneOptions { RemoveMergedWorktrees = false }, null);
        plan.Should().NotContain(c => c.Action == HygieneAction.RemoveWorktree,
            "снос влитых выключен текущим конфигом");
        plan.Should().ContainSingle(c => c.TreePath == "/wt/p1/merged"
            && c.Action == HygieneAction.CleanArtifacts
            && c.Reason.Contains("RemoveMergedWorktrees=false"));
    }

    // Ревью 05541a60 major 2: граница порога свежести включительно: ровно на пороге
    // снимок ещё свеж, на тик позже — уже нет.
    [Fact]
    public void Свежесть_снимка_граница_порога()
    {
        var snapshot = Snapshot();
        var at = snapshot.ScannedAt;
        HygieneService.IsSnapshotFresh(snapshot, at).Should().BeTrue();
        HygieneService.IsSnapshotFresh(snapshot, at + HygieneService.SnapshotMaxAge)
            .Should().BeTrue("ровно на пороге снимок ещё свеж");
        HygieneService.IsSnapshotFresh(snapshot, at + HygieneService.SnapshotMaxAge + TimeSpan.FromMilliseconds(1))
            .Should().BeFalse("тиком позже порога — снимок протух, план откатится к collect");
    }
}
