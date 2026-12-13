using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace ClaudeHomeServer.Services.Hygiene;

// Только измерение. Не HygieneCandidate: даже при Mode=On результаты не подаются
// в InTreeDirs, Clean или план. Проектный файл не доказывает воспроизводимость содержимого.
public sealed record BuildOutputMeasure(string Path, long Files, long LogicalBytes, long AllocatedBytes);
public sealed record BuildAuditReport(string? Device, IReadOnlyList<BuildOutputMeasure> Outputs,
    int Excluded, int DuplicateLinks, string? Error);

// Один экземпляр на выборку: ссылки между деревьями учитываются единожды.
// Linux statx даёт и число 512-байтных блоков, и id монтирования (st_dev одинаков у bind).
internal sealed class NestedBuildAudit
{
    internal const int SampleSize = 30;
    private readonly HashSet<(uint, uint, ulong)> _roots = [];
    private readonly HashSet<(uint, uint, ulong)> _links = [];

    internal BuildAuditReport Measure(string tree, CancellationToken ct)
    {
        var outputs = new List<BuildOutputMeasure>();
        int excluded = 0, duplicates = 0, visited = 0;
        string? device = null;
        if (!OperatingSystem.IsLinux()) return new(null, [], 0, 0, "нужен Linux statx");
        try
        {
            ct.ThrowIfCancellationRequested();
            using var root = OpenTree(tree);
            var fs = Info(root, ".");
            device = $"{fs.Major}:{fs.Minor}";
            if (!_roots.Add(fs.Key)) return new(device, [], 1, 0, "повтор дерева");
            string[] Names(SafeFileHandle directory)
            {
                var result = new List<string>();
                foreach (var entry in Entries(directory))
                {
                    ct.ThrowIfCancellationRequested();
                    if (++visited > 500_000) throw new IOException("лимит обхода");
                    result.Add(entry);
                }
                return result.ToArray();
            }
            var top = Names(root);
            if (!top.Contains(".git") || !Info(root, ".git").Regular)
                return new(device, [], 1, 0, "нет файла .git рабочего дерева");

            foreach (var name in top.Where(n => n is "backend" or "android").Order(StringComparer.Ordinal))
                Visit(root, name, name, 0, null);
            return new(device, outputs, excluded, duplicates, null);

            void Visit(SafeFileHandle parent, string name, string relative, int depth, Counter? counter)
            {
                ct.ThrowIfCancellationRequested();
                if (depth > 48) throw new IOException("лимит глубины обхода");
                var item = Info(parent, name);
                if (item.Mount != fs.Mount) { excluded++; return; }
                if (item.Regular)
                {
                    if (counter is null) return;
                    if (item.Links > 1 && !_links.Add(item.Key)) { duplicates++; return; }
                    counter.Files++;
                    counter.Logical += item.Size;
                    counter.Allocated += checked(item.Blocks * 512);
                    return;
                }
                if (!item.Directory) { excluded++; return; }
                using var dir = Open(parent, name);
                var actual = Info(dir, ".");
                if (actual.Mount != fs.Mount || actual.Key != item.Key) throw new IOException("каталог сменился");
                var names = Names(dir);
                if (names.Contains(".git")) { excluded++; return; }
                var android = relative == "android" || relative.StartsWith("android/", StringComparison.Ordinal);
                // backend/<проект>/{bin,obj} уже в штатном инвентаре — не считать повторно.
                bool project = counter is null && (android || depth >= 2) && names.Any(n =>
                    (android ? n is "build.gradle" or "build.gradle.kts" : n.EndsWith(".csproj", StringComparison.Ordinal))
                    && Info(dir, n) is { Regular: true } marker && marker.Mount == fs.Mount);
                foreach (var child in names.Order(StringComparer.Ordinal))
                {
                    var path = relative + "/" + child;
                    if (counter is null && child is "bin" or "obj" or "build")
                    {
                        if (!project || android != (child == "build")) continue;
                        if (!Info(dir, child).Directory) { excluded++; continue; }
                        var count = new Counter();
                        Visit(dir, child, path, depth + 1, count);
                        if (count.Files > 0) outputs.Add(new(path, count.Files, count.Logical, count.Allocated));
                        continue;
                    }
                    if (counter is null && (depth >= 6 || child.StartsWith('.') || child is "node_modules" or "dist")) continue;
                    Visit(dir, child, path, depth + 1, counter);
                }
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or EntryPointNotFoundException
            or DllNotFoundException or OverflowException or ArgumentException)
        {
            return new(device, outputs, excluded, duplicates, ex.Message);
        }
    }

    private sealed class Counter { public long Files, Logical, Allocated; }

    // Держим каталоги за дескриптор: подмена родителя ссылкой во время обхода
    // не переключает перечисление на чужой путь. O_PATH не открывает файлы на чтение.
    private static IEnumerable<string> Entries(SafeFileHandle dir) =>
        Directory.EnumerateFileSystemEntries($"/proc/self/fd/{dir.DangerousGetHandle()}").Select(p => Path.GetFileName(p));

    private static SafeFileHandle OpenTree(string tree)
    {
        if (!Path.IsPathFullyQualified(tree)) throw new IOException("не абсолютный путь");
        var dir = Open(null, "/");
        try
        {
            foreach (var part in tree.Split('/', StringSplitOptions.RemoveEmptyEntries))
            {
                if (part is "." or "..") throw new IOException("неканонический путь");
                var next = Open(dir, part);
                dir.Dispose();
                dir = next;
            }
            return dir;
        }
        catch { dir.Dispose(); throw; }
    }

    private static SafeFileHandle Open(SafeFileHandle? parent, string name)
    {
        // O_PATH | O_CLOEXEC | O_NOFOLLOW. У ссылки последующая statx(fd, ".") откажет.
        var fd = openat(parent?.DangerousGetHandle().ToInt32() ?? -100, name, 0x200000 | 0x80000 | 0x20000);
        GC.KeepAlive(parent);
        if (fd < 0) throw new IOException($"openat: errno {Marshal.GetLastPInvokeError()}");
        return new SafeFileHandle(fd, ownsHandle: true);
    }

    private static Metadata Info(SafeFileHandle dir, string name)
    {
        const uint required = 0x1000 | 0x400 | 0x200 | 0x100 | 0x04 | 0x01; // mount, blocks, size, ino, nlink, type
        if (statx(dir, name, 0x100, required, out var info) != 0) // AT_SYMLINK_NOFOLLOW
            throw new IOException($"statx: errno {Marshal.GetLastPInvokeError()}");
        if ((info.Mask & required) != required) throw new IOException("неполный statx");
        return info;
    }

    [StructLayout(LayoutKind.Explicit, Size = 256)]
    private struct Metadata
    {
        [FieldOffset(0)] public uint Mask;
        [FieldOffset(16)] public uint Links;
        [FieldOffset(28)] public ushort Mode;
        [FieldOffset(32)] public ulong Inode;
        [FieldOffset(40)] public long Size;
        [FieldOffset(48)] public long Blocks;
        [FieldOffset(136)] public uint Major;
        [FieldOffset(140)] public uint Minor;
        [FieldOffset(144)] public ulong Mount;
        public readonly bool Regular => (Mode & 0xf000) == 0x8000;
        public readonly bool Directory => (Mode & 0xf000) == 0x4000;
        public readonly (uint, uint, ulong) Key => (Major, Minor, Inode);
    }

    [DllImport("libc", SetLastError = true)]
    private static extern int openat(int dir, string name, int flags);
    [DllImport("libc", SetLastError = true)]
    private static extern int statx(SafeFileHandle dir, string name, int flags, uint mask, out Metadata info);
}
