using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Files;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Инвариант SafePath/SafeJoin (категория Invariant, В2-E): любой путь, подмешанный в
/// SafeJoin/SafePath.JoinBelowRoot, либо отклоняется, либо оседает внутри root — выход
/// за пределы корня (траверс «..», сосед с общим префиксом имени, абсолютный путь чужого
/// корня) недопустим ни на одной ОС. Класс выделен из FileServiceTests (монолит): тесты
/// чистые, без хоста и без git-процессов, и должны входить в дешёвый набор инвариантов
/// предгейта, который не собирает монолит.
///
/// Вызовы идут через публичный форвардер <c>SafeJoinPublic</c>: сам <c>SafeJoin</c> —
/// internal, а вертикаль ClaudeHomeServer.Files открывает internals только монолиту
/// (ClaudeHomeServer.Files.csproj). Форвардер — однострочная делегация в SafeJoin,
/// покрытие эквивалентно.
/// </summary>
[Trait("Category", "Invariant")]
public class SafePathTests : IDisposable
{
    private readonly string _root;

    public SafePathTests()
    {
        _root = Path.Combine(Path.GetTempPath(), "safepath_tests_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_root);
    }

    [Fact]
    public void SafeJoin_ValidRelativePath_ReturnsPathUnderRoot()
    {
        var result = FileService.SafeJoinPublic(_root, "sub/file.txt");
        result.Should().StartWith(_root);
    }

    [Fact]
    public void SafeJoin_DotDotTraversal_ThrowsUnauthorizedAccess()
    {
        var act = () => FileService.SafeJoinPublic(_root, "../../etc/passwd");
        act.Should().Throw<UnauthorizedAccessException>();
    }

    [Fact]
    public void SafeJoin_AbsolutePathOutsideRoot_DoesNotEscapeRoot()
    {
        // Абсолютный путь чужого корня не должен давать доступ за пределы root.
        // Семантика зависит от платформы, поэтому берём абсолютный путь под текущую ОС:
        if (OperatingSystem.IsWindows())
        {
            // На Windows путь другого драйва отбрасывает root — SafeJoin отвергает его.
            var act = () => FileService.SafeJoinPublic(_root, @"C:\Windows\System32\cmd.exe");
            act.Should().Throw<UnauthorizedAccessException>();
        }
        else
        {
            // На Unix ведущий «/» срезается, путь остаётся под root — доступа наружу нет.
            var result = FileService.SafeJoinPublic(_root, "/etc/passwd");
            result.Should().StartWith(_root);
        }
    }

    [Fact]
    public void SafeJoin_SiblingWithCommonPrefix_ThrowsUnauthorizedAccess()
    {
        // root "...\proj" не должен пропускать "...\proj2\secret" (общий префикс имени)
        var act = () => FileService.SafeJoinPublic(_root, ".." + Path.DirectorySeparatorChar +
            Path.GetFileName(_root) + "2" + Path.DirectorySeparatorChar + "secret.txt");
        act.Should().Throw<UnauthorizedAccessException>();
    }

    [Fact]
    public void SafeJoin_RootItself_ReturnsRoot()
    {
        var result = FileService.SafeJoinPublic(_root, "");
        result.TrimEnd(Path.DirectorySeparatorChar).Should().Be(_root.TrimEnd(Path.DirectorySeparatorChar));
    }

    [Theory]
    [InlineData("")]
    [InlineData(".")]
    [InlineData("./")]
    [InlineData("d/..")]
    [InlineData("/")]
    public void JoinBelowRoot_ПутьКорень_Отказ(string path)
    {
        var act = () => SafePath.JoinBelowRoot(_root, path);
        act.Should().Throw<UnauthorizedAccessException>();
    }

    [Theory]
    [InlineData("d/")]
    [InlineData("a.txt")]
    public void JoinBelowRoot_ПутьНижеКорня_Пропускает(string path) =>
        SafePath.JoinBelowRoot(_root, path).Should().StartWith(_root);

    [SkippableFact]
    public void SafeJoin_CaseInsensitive_ReEnterRootInDifferentCase_Allowed()
    {
        Skip.IfNot(OperatingSystem.IsWindows(),
            "Только Windows: там ФС регистронезависима; на Linux другой регистр — другой каталог");
        // На Windows сравнение регистронезависимое (OrdinalIgnoreCase):
        // выход из root и возврат в него же другим регистром — не traversal
        var upperName = Path.GetFileName(_root).ToUpperInvariant();
        var result = FileService.SafeJoinPublic(_root,
            ".." + Path.DirectorySeparatorChar + upperName + Path.DirectorySeparatorChar + "file.txt");

        result.Should().EndWith("file.txt");
        result.Should().StartWithEquivalentOf(_root); // регистронезависимое сравнение префикса
    }

    [SkippableFact]
    public void SafePath_Linux_SiblingInDifferentCase_Throws()
    {
        // S8 ревью F2-15: на Linux «/tmp/x/proj» — соседний каталог, а не корень «/tmp/x/Proj»
        Skip.If(OperatingSystem.IsWindows(),
            "Только Linux: на Windows ФС регистронезависима, и «../proj» — тот же корень");
        var act = () => SafePath.Join("/tmp/x/Proj", "../proj/a");
        act.Should().Throw<UnauthorizedAccessException>();
    }

    [Fact]
    public void SafePath_DotDotOutsideRoot_ThrowsOnAnyOs()
    {
        var act = () => SafePath.Join(_root, "../outside/a");
        act.Should().Throw<UnauthorizedAccessException>();
    }

    [Theory]
    [InlineData(true, StringComparison.OrdinalIgnoreCase)]
    [InlineData(false, StringComparison.Ordinal)]
    public void SafePath_ComparisonFor_DependsOnOs(bool isWindows, StringComparison expected)
    {
        SafePath.ComparisonFor(isWindows).Should().Be(expected);
    }

    [Fact]
    public void SafeJoin_AbsoluteSiblingWithCommonPrefix_DoesNotEscapeRoot()
    {
        // root "...\proj" не должен давать доступ к соседнему "...\proj2\secret" (общий префикс имени).
        // Семантика абсолютного пути зависит от платформы:
        var absoluteSibling = _root + "2" + Path.DirectorySeparatorChar + "secret.txt";
        if (OperatingSystem.IsWindows())
        {
            // На Windows это абсолютный путь другого каталога — SafeJoin его отвергает.
            var act = () => FileService.SafeJoinPublic(_root, absoluteSibling);
            act.Should().Throw<UnauthorizedAccessException>();
        }
        else
        {
            // На Unix ведущий «/» срезается, путь оседает под root — до соседнего каталога не дотянуться.
            var result = FileService.SafeJoinPublic(_root, absoluteSibling);
            result.Should().StartWith(_root);
        }
    }

    // Свойство безопасности: любой хитрый относительный путь либо отклоняется,
    // либо нормализуется внутрь root. Trailing dots/spaces и смесь слэшей
    // нормализуются по-разному на Windows/Linux — проверяем инвариант, а не точный вид.
    [Theory]
    [InlineData("sub/../file.txt. ")]     // trailing dot + space
    [InlineData("sub/..././file.txt")]    // сегмент "..." + "."
    [InlineData("sub\\..\\file.txt")]     // backslash-траверс внутри root
    [InlineData("sub/inner\\file.txt")]   // смесь разделителей
    [InlineData(".. \\.. \\secret")]      // ".. " с пробелом
    [InlineData("..\\../..\\secret")]     // смесь слэшей в траверсе наружу
    public void SafeJoin_TrickyPaths_EitherRejectedOrStayUnderRoot(string tricky)
    {
        var rootFull = Path.GetFullPath(_root).TrimEnd(Path.DirectorySeparatorChar);
        try
        {
            var result = FileService.SafeJoinPublic(_root, tricky);
            // Не бросило — результат обязан остаться внутри root
            (result.Equals(rootFull, StringComparison.OrdinalIgnoreCase) ||
             result.StartsWith(rootFull + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                .Should().BeTrue($"путь «{tricky}» нормализовался в «{result}» вне root");
        }
        catch (UnauthorizedAccessException)
        {
            // Отклонён — тоже корректный исход
        }
    }

    [Fact]
    public void SafeJoin_ForwardSlashes_NormalizedUnderRoot()
    {
        var result = FileService.SafeJoinPublic(_root, "a/b/c.txt");
        result.Should().StartWith(_root);
        result.Should().EndWith("c.txt");
    }

    public void Dispose()
    {
        if (!Directory.Exists(_root)) return;
        Directory.Delete(_root, recursive: true);
    }
}