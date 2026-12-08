using ClaudeHomeServer.Services;
using FluentAssertions;
using Xunit;
using ClaudeHomeServer.Services.Files;

namespace ClaudeHomeServer.Tests.Services;

public class FileServiceTests : IDisposable
{
    private readonly string _root;
    private readonly FileService _svc = new();

    public FileServiceTests()
    {
        _root = Path.Combine(Path.GetTempPath(), "fs_tests_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_root);
    }

    // Фолбэк без GitService: с «:(literal)» пустой путь — всё дерево, откат «одного
    // файла» вернул бы к HEAD все правки репозитория
    [Theory]
    [InlineData("")]
    [InlineData(".")]
    public void RevertFile_БезGitService_ПутьКорень_ПравкиЦелы(string path)
    {
        Git("init", "-q");
        Git("config", "user.email", "t@t");
        Git("config", "user.name", "t");
        File.WriteAllText(Path.Combine(_root, "a.txt"), "один\n");
        Git("add", "-A");
        Git("commit", "-q", "-m", "init");
        File.WriteAllText(Path.Combine(_root, "a.txt"), "правка\n");

        _svc.RevertFile(_root, path).Should().BeFalse();
        File.ReadAllText(Path.Combine(_root, "a.txt")).Should().Be("правка\n");
    }

    // Фолбэк без GitService: «[ab].txt» маской совпадает с a.txt — без «:(literal)» в
    // дифф одного файла попали бы и правки соседа
    [Fact]
    public async Task GetDiff_БезGitService_СкобкиВИмени_СоседНеПопадает()
    {
        Git("init", "-q");
        Git("config", "user.email", "t@t");
        Git("config", "user.name", "t");
        File.WriteAllText(Path.Combine(_root, "a.txt"), "один\n");
        File.WriteAllText(Path.Combine(_root, "[ab].txt"), "скобки\n");
        Git("add", "-A");
        Git("commit", "-q", "-m", "init");
        File.WriteAllText(Path.Combine(_root, "a.txt"), "правка соседа\n");
        File.WriteAllText(Path.Combine(_root, "[ab].txt"), "правка скобок\n");

        var diff = await _svc.GetDiffAsync(_root, "[ab].txt");

        diff.Should().Contain("правка скобок");
        diff.Should().NotContain("a/a.txt").And.NotContain("правка соседа");
    }

    private void Git(params string[] args)
    {
        var psi = new System.Diagnostics.ProcessStartInfo("git")
        {
            WorkingDirectory = _root,
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        foreach (var a in args) psi.ArgumentList.Add(a);
        using var p = System.Diagnostics.Process.Start(psi)!;
        p.WaitForExit();
        p.ExitCode.Should().Be(0, string.Join(' ', args));
    }

    // ─── List ────────────────────────────────────────────────────────────────

    [Fact]
    public void List_EmptyDir_ReturnsOnlyVirtualNotes()
    {
        // Корень всегда содержит виртуальную папку заметок (vault проекта)
        _svc.List(_root).Should().ContainSingle(e => e.IsDirectory && e.Name == "notes");
    }

    [Fact]
    public void List_WithFiles_ReturnsFiles()
    {
        File.WriteAllText(Path.Combine(_root, "a.txt"), "");
        File.WriteAllText(Path.Combine(_root, "b.txt"), "");

        var entries = _svc.List(_root).Where(e => e.Name != "notes").ToList();
        entries.Should().HaveCount(2);
        entries.Should().AllSatisfy(e => e.IsDirectory.Should().BeFalse());
    }

    [Fact]
    public void List_WithSubDir_ReturnsDirFirst()
    {
        Directory.CreateDirectory(Path.Combine(_root, "subdir"));
        File.WriteAllText(Path.Combine(_root, "file.txt"), "x");

        var entries = _svc.List(_root).Where(e => e.Name != "notes").ToList();
        entries.Should().HaveCount(2);
        entries.Should().ContainSingle(e => e.IsDirectory && e.Name == "subdir");
        entries.Should().ContainSingle(e => !e.IsDirectory && e.Name == "file.txt");
    }

    [Fact]
    public void List_ПапкаВложенийЧата_СкрытаДажеСПоказомСкрытых()
    {
        // Вложения сообщений живут в рабочей папке, но это не файлы проекта:
        // ни в списке, ни в дереве их быть не должно даже при showHidden
        var att = Path.Combine(_root, FileService.AttachmentsDir, "abc123");
        Directory.CreateDirectory(att);
        File.WriteAllText(Path.Combine(att, "ТЗ.pdf"), "x");

        _svc.List(_root, showHidden: true).Should().NotContain(e => e.Name == FileService.AttachmentsDir);
        _svc.Tree(_root, showHidden: true).Should()
            .NotContain(e => e.Path.StartsWith(FileService.AttachmentsDir, StringComparison.Ordinal));
    }

    [Fact]
    public void List_NotesVirtual_ExpandsToEmptyAndNotDuplicated()
    {
        // Раскрытие несозданной notes/ — пустой список, не исключение
        _svc.List(_root, "notes").Should().BeEmpty();

        // Физическая notes/ не дублируется виртуальной записью
        Directory.CreateDirectory(Path.Combine(_root, "notes"));
        _svc.List(_root).Count(e => e.Name == "notes").Should().Be(1);
    }

    [Fact]
    public void List_БезКорняЗаметок_ВиртуальнойВставкиНет_aNotesКакОтсутствующийКаталог()
    {
        // Х-9 (дефект 44718bbf): корень без заметок (личный «Личное») — ни виртуальной вставки,
        // ни пустого раскрытия: несозданная notes/ отказывается как любой отсутствующий каталог
        _svc.List(_root, withNotesRoot: false).Should().BeEmpty();
        var act = () => _svc.List(_root, "notes", withNotesRoot: false).ToList();
        act.Should().Throw<DirectoryNotFoundException>();

        // Физическая notes/ — обычное содержимое: свой листинг, в корень ничего не добавляется
        Directory.CreateDirectory(Path.Combine(_root, "notes"));
        File.WriteAllText(Path.Combine(_root, "notes", "x.md"), "x");
        _svc.List(_root, withNotesRoot: false).Should().ContainSingle(e => e.IsDirectory && e.Name == "notes");
        _svc.List(_root, "notes", withNotesRoot: false).Select(e => e.Name).Should().Equal("x.md");

        // Поведение проекта (default) не изменилось: физическая папка и с параметром не дублируется
        _svc.List(_root).Count(e => e.Name == "notes").Should().Be(1);
    }

    [Fact]
    public void List_SubPath_ListsSubdirContents()
    {
        Directory.CreateDirectory(Path.Combine(_root, "sub"));
        File.WriteAllText(Path.Combine(_root, "sub", "inner.txt"), "");

        var entries = _svc.List(_root, "sub").ToList();
        entries.Should().ContainSingle(e => e.Name == "inner.txt");
    }

    [Fact]
    public void List_NonExistentSubDir_ThrowsDirectoryNotFound()
    {
        var act = () => _svc.List(_root, "ghost").ToList();
        act.Should().Throw<DirectoryNotFoundException>();
    }

    [Fact]
    public void List_FileEntry_HasCorrectRelativePath()
    {
        File.WriteAllText(Path.Combine(_root, "f.txt"), "");
        var entry = _svc.List(_root).Single(e => !e.IsDirectory);
        entry.Path.Should().Be("f.txt");
    }

    // ─── Устойчивость к битым записям (зарезервированные DOS-имена, гонки) ─────

    // На Windows файл с DOS-резервированным именем (nul, con, prn, com1…) физически хранится
    // в каталоге, но открытие/чтение метаданных через FileInfo.* падает с IOException.
    // Баг: одна такая запись валила весь листинг папки (включая уже собранные подкаталоги).
    // Фикс: try/catch вокруг чтения метаданных одной записи — битая пропускается.
    [SkippableFact]
    public void List_ФайлСDosReservedИменем_НеРоняетЛистинг()
    {
        // На Linux «nul» — обычное имя, IOException на чтение не воспроизводится.
        // Гонку «файл удалён между GetFiles и FileInfo» в одном юнит-тесте не сэмулировать
        // без DI-хука в FileService (не делаем — задача не требует), поэтому кейс покрыт
        // только на Windows тем же механизмом try/catch, что и реальный продакшен.
        Skip.IfNot(OperatingSystem.IsWindows(),
            "DOS-резервированные имена — Windows only; на Linux нужен отдельный хук");

        File.WriteAllText(Path.Combine(_root, "ok.txt"), "");
        File.WriteAllText(Path.Combine(_root, "another.txt"), "data");

        // Префикс «\\?\» обходит DOS-валидацию имён в WinAPI: создаётся реальный файл,
        // который FileInfo.Length считать не сможет.
        var nulPath = @"\\?\" + Path.Combine(_root, "nul");
        using (File.Create(nulPath)) { }

        // Должны получить оба «нормальных» файла; «nul» — без падения, без записи в выдаче.
        var act = () => _svc.List(_root).Where(e => e.Name != "notes").ToList();
        act.Should().NotThrow();
        var entries = act();
        entries.Should().HaveCount(2);
        entries.Select(e => e.Name).Should().BeEquivalentTo(["ok.txt", "another.txt"]);
    }

    // Регрессия: после фикса try/catch обычное чтение списка папки работает как раньше —
    // добавление защиты не должно ломать нормальный кейс. На любой ОС.
    [Fact]
    public void List_НесколькоОбычныхФайлов_ВсеВозвращаются()
    {
        File.WriteAllText(Path.Combine(_root, "a.txt"), "x");
        File.WriteAllText(Path.Combine(_root, "b.txt"), "y");
        File.WriteAllText(Path.Combine(_root, "c.txt"), "z");

        var entries = _svc.List(_root).Where(e => e.Name != "notes").ToList();
        entries.Should().HaveCount(3);
        entries.Select(e => e.Name).Should().BeEquivalentTo(["a.txt", "b.txt", "c.txt"]);
    }

    // Несуществующая папка остаётся DirectoryNotFoundException — её НЕЛЬЗЯ глотать
    // вместе с битыми записями (это контракт безопасности для контроллера → 404).
    [Fact]
    public void List_НесуществующаяПодпапка_ВсёЕщёБросаетDirectoryNotFound()
    {
        var act = () => _svc.List(_root, "ghost").ToList();
        act.Should().Throw<DirectoryNotFoundException>();
    }

    // ─── Tree ────────────────────────────────────────────────────────────────

    [Fact]
    public void Tree_ShowHiddenTrue_ReturnsFileInHiddenDir()
    {
        Directory.CreateDirectory(Path.Combine(_root, ".omc", "specs"));
        File.WriteAllText(Path.Combine(_root, ".omc", "specs", "a.md"), "");

        _svc.Tree(_root, showHidden: true).Should()
            .Contain(e => e.Path == ".omc/specs/a.md");
    }

    [Fact]
    public void Tree_ShowHiddenFalse_HiddenDirExcluded()
    {
        Directory.CreateDirectory(Path.Combine(_root, ".omc", "specs"));
        File.WriteAllText(Path.Combine(_root, ".omc", "specs", "a.md"), "");

        _svc.Tree(_root, showHidden: false).Should()
            .NotContain(e => e.Path.StartsWith(".omc", StringComparison.Ordinal));
    }

    [Fact]
    public void Tree_ClaudeWorktrees_ExcludedEvenWithShowHidden()
    {
        // .claude/worktrees/<имя> — полные копии репозитория (git worktree);
        // не должны раздувать дерево ни при каком значении showHidden
        var wt = Path.Combine(_root, ".claude", "worktrees", "feature-x");
        Directory.CreateDirectory(wt);
        File.WriteAllText(Path.Combine(wt, "Program.cs"), "");

        _svc.Tree(_root, showHidden: true).Should()
            .NotContain(e => e.Path.StartsWith(".claude/worktrees", StringComparison.Ordinal));
    }

    [Fact]
    public void Tree_RegularFolderNamedWorktrees_NotExcluded()
    {
        // Исключение — по пути ".claude/worktrees", а не по имени "worktrees":
        // обычная папка с таким именем в другом месте проекта не должна пострадать
        var dir = Path.Combine(_root, "packages", "worktrees");
        Directory.CreateDirectory(dir);
        File.WriteAllText(Path.Combine(dir, "readme.txt"), "");

        _svc.Tree(_root, showHidden: true).Should()
            .Contain(e => e.Path == "packages/worktrees/readme.txt");
    }

    // ─── Search ──────────────────────────────────────────────────────────────

    [Fact]
    public void Search_ByName_ReturnsMatches()
    {
        File.WriteAllText(Path.Combine(_root, "alpha.txt"), "");
        File.WriteAllText(Path.Combine(_root, "beta.txt"), "");

        _svc.Search(_root, "alpha").Should().HaveCount(1)
            .And.Contain(e => e.Name == "alpha.txt");
    }

    [Fact]
    public void Search_CaseInsensitive()
    {
        File.WriteAllText(Path.Combine(_root, "README.md"), "");
        _svc.Search(_root, "readme").Should().HaveCount(1);
    }

    [Fact]
    public void Search_NoMatch_ReturnsEmpty()
    {
        File.WriteAllText(Path.Combine(_root, "file.txt"), "");
        _svc.Search(_root, "xyz").Should().BeEmpty();
    }

    [Fact]
    public void Search_InSubDirs_ReturnsNestedFiles()
    {
        Directory.CreateDirectory(Path.Combine(_root, "deep", "nested"));
        File.WriteAllText(Path.Combine(_root, "deep", "nested", "found.cs"), "");

        _svc.Search(_root, "found").Should().HaveCount(1);
    }

    // ─── ReadFile / WriteFile ────────────────────────────────────────────────

    [Fact]
    public void WriteFile_ThenReadFile_ReturnsSameContent()
    {
        _svc.WriteFile(_root, "test.txt", "hello world");
        _svc.ReadFile(_root, "test.txt").Should().Be("hello world");
    }

    [Fact]
    public void WriteFile_Overwrites_ExistingContent()
    {
        _svc.WriteFile(_root, "f.txt", "first");
        _svc.WriteFile(_root, "f.txt", "second");
        _svc.ReadFile(_root, "f.txt").Should().Be("second");
    }

    [Fact]
    public void ReadFile_PathTraversal_ThrowsUnauthorizedAccess()
    {
        var act = () => _svc.ReadFile(_root, "../../etc/passwd");
        act.Should().Throw<UnauthorizedAccessException>();
    }

    [Fact]
    public void WriteFile_PathTraversal_ThrowsUnauthorizedAccess()
    {
        var act = () => _svc.WriteFile(_root, "../../malicious", "bad");
        act.Should().Throw<UnauthorizedAccessException>();
    }

    // ─── CreateFile ──────────────────────────────────────────────────────────

    [Fact]
    public void CreateFile_CreatesEmptyFile()
    {
        _svc.CreateFile(_root, "new.txt");
        File.Exists(Path.Combine(_root, "new.txt")).Should().BeTrue();
        File.ReadAllText(Path.Combine(_root, "new.txt")).Should().BeEmpty();
    }

    [Fact]
    public void CreateFile_CreatesParentDirectories()
    {
        _svc.CreateFile(_root, "sub/deep/new.txt");
        File.Exists(Path.Combine(_root, "sub", "deep", "new.txt")).Should().BeTrue();
    }

    // ─── CreateDirectory ─────────────────────────────────────────────────────

    [Fact]
    public void CreateDirectory_CreatesDir()
    {
        _svc.CreateDirectory(_root, "newdir");
        Directory.Exists(Path.Combine(_root, "newdir")).Should().BeTrue();
    }

    [Fact]
    public void CreateDirectory_NestedPath_CreatesAllDirs()
    {
        _svc.CreateDirectory(_root, "a/b/c");
        Directory.Exists(Path.Combine(_root, "a", "b", "c")).Should().BeTrue();
    }

    // ─── Delete ──────────────────────────────────────────────────────────────

    [Fact]
    public void Delete_ExistingFile_DeletesFile()
    {
        File.WriteAllText(Path.Combine(_root, "del.txt"), "");
        _svc.Delete(_root, "del.txt");
        File.Exists(Path.Combine(_root, "del.txt")).Should().BeFalse();
    }

    [Fact]
    public void Delete_ExistingDirectory_DeletesRecursively()
    {
        Directory.CreateDirectory(Path.Combine(_root, "todelete"));
        File.WriteAllText(Path.Combine(_root, "todelete", "inner.txt"), "");
        _svc.Delete(_root, "todelete");
        Directory.Exists(Path.Combine(_root, "todelete")).Should().BeFalse();
    }

    [Fact]
    public void Delete_NonExistent_ThrowsFileNotFound()
    {
        var act = () => _svc.Delete(_root, "ghost.txt");
        act.Should().Throw<FileNotFoundException>();
    }

    // ─── Rename ──────────────────────────────────────────────────────────────

    [Fact]
    public void Rename_File_RenamesSuccessfully()
    {
        File.WriteAllText(Path.Combine(_root, "old.txt"), "content");
        _svc.Rename(_root, "old.txt", "new.txt");
        File.Exists(Path.Combine(_root, "old.txt")).Should().BeFalse();
        File.ReadAllText(Path.Combine(_root, "new.txt")).Should().Be("content");
    }

    [Fact]
    public void Rename_Directory_RenamesSuccessfully()
    {
        Directory.CreateDirectory(Path.Combine(_root, "olddir"));
        _svc.Rename(_root, "olddir", "newdir");
        Directory.Exists(Path.Combine(_root, "olddir")).Should().BeFalse();
        Directory.Exists(Path.Combine(_root, "newdir")).Should().BeTrue();
    }

    // ─── IsBinaryFile ────────────────────────────────────────────────────────

    [Fact]
    public void IsBinaryFile_TextFile_ReturnsFalse()
    {
        File.WriteAllText(Path.Combine(_root, "t.txt"), "hello");
        _svc.IsBinaryFile(_root, "t.txt").Should().BeFalse();
    }

    [Fact]
    public void IsBinaryFile_PngExtension_ReturnsTrue()
    {
        File.WriteAllBytes(Path.Combine(_root, "img.png"), [1, 2, 3]);
        _svc.IsBinaryFile(_root, "img.png").Should().BeTrue();
    }

    [Fact]
    public void IsBinaryFile_ExeExtension_ReturnsTrue()
    {
        File.WriteAllBytes(Path.Combine(_root, "app.exe"), []);
        _svc.IsBinaryFile(_root, "app.exe").Should().BeTrue();
    }

    [Fact]
    public void IsBinaryFile_NonExistentFile_ReturnsFalse()
    {
        _svc.IsBinaryFile(_root, "ghost.exe").Should().BeFalse();
    }

    [Theory]
    [InlineData("voice.wav")]
    [InlineData("track.flac")]
    [InlineData("clip.webm")]
    [InlineData("pic.webp")]
    public void IsBinaryFile_MediaExtensions_ReturnsTrue(string filename)
    {
        File.WriteAllBytes(Path.Combine(_root, filename), [1, 2, 3]);
        _svc.IsBinaryFile(_root, filename).Should().BeTrue();
    }

    [Fact]
    public void FileContentReader_Wav_IsAudioWithWavMime()
    {
        File.WriteAllBytes(Path.Combine(_root, "voice.wav"), [0x52, 0x49, 0x46, 0x46]);
        var view = FileContentReader.Read(_svc, _root, "voice.wav");
        view.IsAudio.Should().BeTrue();
        view.MimeType.Should().Be("audio/wav");
    }

    [Fact]
    public void FileContentReader_StreamMime_Wav_IsAudioWav()
    {
        FileContentReader.StreamMime("a.wav").Should().Be("audio/wav");
    }

    // ─── IsImageFile ─────────────────────────────────────────────────────────

    [Theory]
    [InlineData("photo.png")]
    [InlineData("photo.jpg")]
    [InlineData("photo.jpeg")]
    [InlineData("icon.gif")]
    [InlineData("icon.svg")]
    [InlineData("icon.webp")]
    public void IsImageFile_ImageExtensions_ReturnsTrue(string filename)
    {
        _svc.IsImageFile(_root, filename).Should().BeTrue();
    }

    [Theory]
    [InlineData("file.txt")]
    [InlineData("app.exe")]
    [InlineData("doc.pdf")]
    [InlineData("archive.zip")]
    public void IsImageFile_NonImageExtensions_ReturnsFalse(string filename)
    {
        _svc.IsImageFile(_root, filename).Should().BeFalse();
    }

    // ─── GetFileBase64 ───────────────────────────────────────────────────────

    [Fact]
    public void GetFileBase64_ReturnsCorrectBase64()
    {
        var bytes = new byte[] { 0x89, 0x50, 0x4E, 0x47 };
        File.WriteAllBytes(Path.Combine(_root, "img.png"), bytes);
        _svc.GetFileBase64(_root, "img.png").Should().Be(Convert.ToBase64String(bytes));
    }

    public void Dispose()
    {
        if (!Directory.Exists(_root)) return;
        // Объекты .git на Windows read-only — без сброса атрибутов удаление падает
        var dotGit = Path.Combine(_root, ".git");
        if (Directory.Exists(dotGit))
            foreach (var f in Directory.EnumerateFiles(dotGit, "*", SearchOption.AllDirectories))
                File.SetAttributes(f, FileAttributes.Normal);
        Directory.Delete(_root, recursive: true);
    }
}
