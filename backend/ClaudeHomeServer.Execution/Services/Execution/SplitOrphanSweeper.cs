using System.Diagnostics;
using System.Globalization;

namespace ClaudeHomeServer.Services.Execution;

// Уборка сирот пары split-host (OC-ISO, OC-2A0, У14). Гашение пары висит на StopAsync/DisposeAsync,
// а они живут ровно столько же, сколько процесс бэкенда: упал бэкенд посреди хода — контейнеры
// пары переживают его, и ProcessRegistry о них не знает (там только claude/node на хосте).
// Сироту видно при следующем старте и на периодическом тике.
//
// Три замка отличения своего от чужого (образец — ScopeOrphanSweeper):
// <list type="number">
// <item>Контейнер не нашего формата (нет меток ccs.split.* и имени ccs-split-…) не трогаем вовсе:
// чужой контейнер — не сирота пары.</item>
// <item>Метка ccs.split.owner-pid — отпечаток владельца (pid бэкенда, поднявшего пару). Живой
// владелец (в том числе мы сами и соседний дев-стенд) — не сирота.</item>
// <item>Гасим только доказанно мёртвого владельца; номер, переиспользованный системой, оставляет
// сироту до следующего старта — ошибка в безопасную сторону.</item>
// </list>
// Fail-open: любой сбой — запись в журнал, не исключение (старт бэкенда не роняем).

/// <summary>Контейнер пары, как его видит уборщик: имя и метки владельца/сессии/инстанса.</summary>
internal sealed record SplitContainerInfo(string Name, int OwnerPid, string Instance, string Session);

/// <summary>Шов перечисления и снятия контейнеров пары (двойник в тестах, docker CLI в бою).</summary>
internal interface ISplitContainerInventory
{
    Task<IReadOnlyList<SplitContainerInfo>> ListAsync(CancellationToken cancellationToken);
    Task RemoveAsync(string name, CancellationToken cancellationToken);
}

/// <summary>
/// Сторож сирот пары: при старте бэкенда и периодически. Три замка — см. шапку файла.
/// </summary>
public sealed class SplitOrphanSweeper : IAsyncDisposable
{
    /// <summary>Префикс имён наших контейнеров: чужое имя формата не имеет — мимо.</summary>
    internal const string ContainerPrefix = "ccs-split-";

    private readonly SplitHostOptions _options;
    private readonly ISplitContainerInventory _inventory;
    private readonly Func<int, bool> _isAlive;
    private readonly Action<string> _log;
    private CancellationTokenSource? _periodic;

    public SplitOrphanSweeper(SplitHostOptions options, Action<string>? log = null)
        : this(options, new DockerCliSplitInventory(), DefaultIsProcessAlive, log)
    {
    }

    // Шов для тестов: инвентарь и «жив ли владелец» подставляются двойниками.
    internal SplitOrphanSweeper(
        SplitHostOptions options,
        ISplitContainerInventory inventory,
        Func<int, bool> isAlive,
        Action<string>? log = null)
    {
        _options = options;
        _inventory = inventory;
        _isAlive = isAlive;
        _log = log ?? (_ => { });
    }

    /// <summary>
    /// Чистая часть решения: какие из контейнеров — сироты. Чужой формат (нет префикса или
    /// неразбираемый owner-pid) — мимо; живой владелец — мимо; иначе — сирота.
    /// </summary>
    internal static List<SplitContainerInfo> SelectOrphans(
        IEnumerable<SplitContainerInfo> containers, Func<int, bool> isAlive)
    {
        var orphans = new List<SplitContainerInfo>();
        foreach (var container in containers)
        {
            if (!container.Name.StartsWith(ContainerPrefix, StringComparison.Ordinal)) continue;
            if (container.OwnerPid <= 0) continue;
            if (isAlive(container.OwnerPid)) continue;
            orphans.Add(container);
        }
        return orphans;
    }

    /// <summary>Один проход уборки (старт и тик). Fail-open: сбой — запись в журнал.</summary>
    public async Task SweepAsync(CancellationToken cancellationToken = default)
    {
        try
        {
            var containers = await _inventory.ListAsync(cancellationToken).ConfigureAwait(false);
            foreach (var orphan in SelectOrphans(containers, _isAlive))
            {
                _log($"split-host: гашу сироту пары {orphan.Name}: владелец {orphan.OwnerPid} мёртв");
                try
                {
                    await _inventory.RemoveAsync(orphan.Name, cancellationToken).ConfigureAwait(false);
                }
                catch (Exception ex)
                {
                    _log($"split-host: сирота {orphan.Name} не погашена ({ex.GetType().Name})");
                }
            }
        }
        catch (Exception ex)
        {
            _log($"split-host: уборка сирот пары не удалась ({ex.GetType().Name})");
        }
    }

    /// <summary>
    /// Запуск сторожа при старте: один проход сразу и периодический тик до гашения.
    /// Периодический механизм живёт здесь, а не в таймере снаружи: у сторожа должен быть
    /// владелец жизни, иначе тик переживёт свой бэкенд.
    /// </summary>
    public void StartPeriodic()
    {
        _periodic?.Cancel();
        _periodic?.Dispose();
        _periodic = new CancellationTokenSource();
        var token = _periodic.Token;
        _ = Task.Run(async () =>
        {
            await SweepAsync(token).ConfigureAwait(false);
            using var timer = new PeriodicTimer(_options.OrphanSweepInterval);
            try
            {
                while (await timer.WaitForNextTickAsync(token).ConfigureAwait(false))
                    await SweepAsync(token).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                // Гашение сторожа — штатное завершение.
            }
        }, CancellationToken.None);
    }

    /// <summary>Один тик периодического механизма — та же уборка, что при старте (для тестов).</summary>
    internal Task OnPeriodicTickAsync(CancellationToken cancellationToken = default) => SweepAsync(cancellationToken);

    public ValueTask DisposeAsync()
    {
        _periodic?.Cancel();
        _periodic?.Dispose();
        _periodic = null;
        return ValueTask.CompletedTask;
    }

    private static bool DefaultIsProcessAlive(int pid)
    {
        if (pid <= 0) return false;
        try
        {
            using var process = Process.GetProcessById(pid);
            return !process.HasExited;
        }
        catch (ArgumentException) { return false; }
        // Нет доступа к чужому процессу — он существует, значит владелец жив.
        catch (Exception) { return true; }
    }
}

/// <summary>
/// Боевой инвентарь: <c>docker ps -a</c> по метке ccs.split.session и <c>docker rm -f</c>.
/// Метки читаются одним вызовом, чтобы имя и владелец были из одного снимка.
/// </summary>
internal sealed class DockerCliSplitInventory : ISplitContainerInventory
{
    private const string Format = "{{.Names}}|{{.Label \"ccs.split.owner-pid\"}}|{{.Label \"ccs.split.instance\"}}|{{.Label \"ccs.split.session\"}}";

    public async Task<IReadOnlyList<SplitContainerInfo>> ListAsync(CancellationToken cancellationToken)
    {
        var result = await RunDockerAsync(
            ["ps", "-a", "--filter", "label=ccs.split.session", "--format", Format], cancellationToken)
            .ConfigureAwait(false);
        if (result.Code != 0)
            throw new InvalidOperationException($"docker ps не удался: {result.StdErr}");

        var containers = new List<SplitContainerInfo>();
        foreach (var line in result.StdOut.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var parts = line.Split('|');
            if (parts.Length < 4) continue;
            if (!int.TryParse(parts[1], NumberStyles.Integer, CultureInfo.InvariantCulture, out var ownerPid))
                ownerPid = 0;
            containers.Add(new SplitContainerInfo(parts[0], ownerPid, parts[2], parts[3]));
        }
        return containers;
    }

    public async Task RemoveAsync(string name, CancellationToken cancellationToken)
    {
        var result = await RunDockerAsync(["rm", "-f", name], cancellationToken).ConfigureAwait(false);
        if (result.Code != 0)
            throw new InvalidOperationException($"docker rm {name} не удался: {result.StdErr}");
    }

    private static async Task<SplitDockerResult> RunDockerAsync(IReadOnlyList<string> args, CancellationToken cancellationToken)
    {
        var psi = new ProcessStartInfo("docker")
        {
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
        };
        foreach (var arg in args) psi.ArgumentList.Add(arg);
        using var process = Process.Start(psi)
                            ?? throw new InvalidOperationException("docker не запустился");
        var stdout = process.StandardOutput.ReadToEndAsync(cancellationToken);
        var stderr = process.StandardError.ReadToEndAsync(cancellationToken);
        await process.WaitForExitAsync(cancellationToken).ConfigureAwait(false);
        return new SplitDockerResult(process.ExitCode, await stdout.ConfigureAwait(false), await stderr.ConfigureAwait(false));
    }
}
