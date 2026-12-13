using ClaudeHomeServer.Services.Hygiene;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services.Hygiene;

public class NestedBuildAuditTests : IDisposable
{
    private readonly string _tree = Directory.CreateTempSubdirectory("ccs-audit-").FullName;

    private void Put(params string[] parts)
    {
        var file = Path.Combine(_tree, Path.Combine(parts));
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        File.WriteAllText(file, "abc");
    }

    [Fact]
    public void ТолькоВложенныеПроекты_БезСсылокИВложенныхРепозиториев()
    {
        if (!OperatingSystem.IsLinux()) return;
        Put(".git");
        Put("backend", "plain", "plain.csproj");
        Put("backend", "plain", "bin", "old");
        Put("backend", "src", "no-project", "bin", "important");
        Put("backend", "src", "a", "app.csproj");
        Put("backend", "src", "a", "obj", "x");
        Put("backend", "src", "a", "obj", "wt", ".git");
        Put("backend", "src", "a", "obj", "wt", "secret");
        Put("android", "app", "build.gradle.kts");
        Put("android", "app", "build", "y");
        Directory.CreateSymbolicLink(Path.Combine(_tree, "backend", "src", "a", "bin"), _tree);
        File.CreateSymbolicLink(Path.Combine(_tree, "android", "app", "build", "link"), Path.Combine(_tree, ".git"));
        var audit = new NestedBuildAudit();
        var report = audit.Measure(_tree, CancellationToken.None);
        report.Error.Should().BeNull();
        report.Outputs.Select(o => o.Path).Should().Equal("android/app/build", "backend/src/a/obj");
        report.Outputs.Sum(o => o.Files).Should().Be(2);
        report.Outputs.Sum(o => o.LogicalBytes).Should().Be(6);
        report.Excluded.Should().Be(3);
        audit.Measure(_tree, CancellationToken.None).Outputs.Should().BeEmpty();
    }

    [Fact]
    public void ОтказБезРабочегоДерева_ИОтмена()
    {
        if (!OperatingSystem.IsLinux()) return;
        var audit = new NestedBuildAudit();
        audit.Measure(_tree, CancellationToken.None).Error.Should().NotBeNull();
        Action run = () => audit.Measure(_tree, new CancellationToken(true));
        run.Should().Throw<OperationCanceledException>();
    }

    public void Dispose() => Directory.Delete(_tree, recursive: true);
}
