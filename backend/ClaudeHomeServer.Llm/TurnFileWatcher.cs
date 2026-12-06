using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO.Enumeration;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Files;

namespace ClaudeHomeServer.Services.Llm;

// Настройки шумоподавления ватчера (из секции конфига FileWatcher). Дефолты покрывают
// служебные каталоги инструментов (.omc, .claude), вложения чата (TreeExcludes.AttachmentsDir),
// артефакты сборки и временные файлы, чтобы командные ходы (OmO, workflow) не спамили ленту
// чата чужими изменениями, а загрузка вложения не выглядела правкой файла проекта.
// IgnoreDirs работает ДВАЖДЫ: по нему обрезается обход при подписке (RecursiveDirectoryWatcher)
// и фильтруются события. Список один сознательно — второй дал бы разъезд «подписались, но глушим».
public sealed record FileWatcherOptions(
    IReadOnlyList<string> IgnoreDirs,
    IReadOnlyList<string> IgnoreFilePatterns,
    bool RespectGitignore,
    int MaxWatches = RecursiveDirectoryWatcher.DefaultMaxWatches)
{
    // Базовый набор — общий с деревом файлов (TreeExcludes.Names): два независимых списка
    // разъезжались бы при каждом пополнении, а цена расхождения — молчаливая потеря бюджета
    // слежек на чужой `.venv`. Сверх него — служебные каталоги инструментов, которые в дереве
    // файлов человеку показывать надо, а в ленту чата их правки слать не за чем.
    public static readonly FileWatcherOptions Default = new(
        IgnoreDirs: [.. TreeExcludes.Names, ".omc", ".claude", ".playwright"],
        IgnoreFilePatterns: ["*~", "*.tmp", "*.tmp.*"],
        RespectGitignore: true);
}

// Тайминги обработки FS-события. В проде — Default; тесты укорачивают паузы и получают
// точку синхронизации BeforeExternalRetry, чтобы гонку «заявка пришла внутри retry-окна»
// воспроизводить событием, а не сном (на слабом CI-раннере сон уезжает и тест мигает).
public sealed record FileWatcherTiming(
    TimeSpan Debounce,
    TimeSpan ExternalRetry,
    // Вызывается ПЕРЕД паузой retry-атрибуции, аргумент — полный путь файла. В проде null.
    Func<string, Task>? BeforeExternalRetry = null)
{
    // Debounce 400мс — склейка серии событий одной записи файла. ExternalRetry 1.5с — пауза
    // перед вердиктом «правка вне чата»: заявка автора подтверждается только по успешному
    // tool_result (ClaudeSession), который при медленном стриме приходит ПОЗЖЕ самого файла —
    // debounce-проверки на это не хватает, и правка чужого параллельного хода уезжала в ленту
    // этого чата как «Изменение вне чата». Один повтор после паузы закрывает окно гонки.
    public static readonly FileWatcherTiming Default = new(
        Debounce: TimeSpan.FromMilliseconds(400),
        ExternalRetry: TimeSpan.FromSeconds(1.5));
}

// Следит за изменениями файлов в рабочей папке на время хода и шлёт FileChangedMessage.
// Один экземпляр на сессию: кэш содержимого живёт между ходами, чтобы diff считался
// от последнего известного состояния. Общий для всех адаптеров.
public sealed class TurnFileWatcher : IDisposable
{
    private readonly string _rootPath;
    private readonly Func<ServerMessage, Task> _onMessage;
    private readonly FileWatcherOptions _options;
    private readonly HashSet<string> _ignoreDirs;
    private RecursiveDirectoryWatcher? _watcher;
    private readonly ConcurrentDictionary<string, string?> _fileCache = new();
    private readonly ConcurrentDictionary<string, CancellationTokenSource> _debounce = new();
    // Кэш вердикта git check-ignore по полному пути (живёт на сессию — файлы те же
    // ход за ходом, а запуск git-процесса на каждое событие дорог)
    private readonly ConcurrentDictionary<string, bool> _gitIgnoreCache = new();
    private readonly bool _isGitRepo;
    // Атрибуция file_changed чату-источнику (см. FileChangeAttributor): null — фильтрация
    // выключена (тесты, сессия без владельца), как и раньше.
    private readonly FileChangeAttributor? _attributor;
    private readonly string? _ownerSessionId;
    private readonly FileWatcherTiming _timing;

    public TurnFileWatcher(string rootPath, Func<ServerMessage, Task> onMessage, FileWatcherOptions? options = null,
        FileChangeAttributor? attributor = null, string? ownerSessionId = null, FileWatcherTiming? timing = null)
    {
        _rootPath = rootPath;
        _onMessage = onMessage;
        _options = options ?? FileWatcherOptions.Default;
        _timing = timing ?? FileWatcherTiming.Default;
        _attributor = attributor;
        _ownerSessionId = ownerSessionId;
        _ignoreDirs = new HashSet<string>(_options.IgnoreDirs, StringComparer.OrdinalIgnoreCase);
        // Дешёвая проверка «это git-репо»: .git — каталог (обычный клон) или файл
        // (worktree/submodule). Без неё git check-ignore в не-git папке впустую
        // плодит процессы с кодом 128 на каждый новый путь.
        var gitDir = Path.Combine(rootPath, ".git");
        _isGitRepo = Directory.Exists(gitDir) || File.Exists(gitDir);
    }

    public void Start()
    {
        if (!Directory.Exists(_rootPath)) return;
        // Повторный Start без Stop (новый ход при опоздавшей финализации старого прогона)
        // не должен утекать прежним наблюдателем
        _watcher?.Dispose();
        _watcher = null;
        // Служебные каталоги не ПОДПИСЫВАЮТСЯ вовсе, а не просто глушатся на событии:
        // FileSystemWatcher с IncludeSubdirectories на Linux ставил слежку на каждый
        // каталог дерева (16 390 на этом репозитории при потолке ядра 65 536, разбор
        // OOM 2026-09-22). Удалённые события (Deleted) ватчеру хода не нужны — карточку
        // удаления он не рисует, а diff считается от кэша содержимого.
        var watcher = new RecursiveDirectoryWatcher(_rootPath, _options.IgnoreDirs,
            (path, kind) => { if (kind != DirectoryWatchKind.Deleted) OnPathEvent(path); },
            _options.MaxWatches,
            // Частичный отказ (потолок слежек, ENOSPC на каталоге) ход не валит: часть
            // карточек не покажется, сам ход идёт.
            warning => Console.Error.WriteLine($"[file-watcher] {warning}"));
        // Старт — отдельным шагом, а не в конструкторе: бросок (исчерпан лимит inotify)
        // иначе оставлял созданный наблюдатель неприсвоенным и неосвобождённым.
        try { watcher.Start(); }
        catch
        {
            watcher.Dispose();
            throw;
        }
        _watcher = watcher;
    }

    // Для тестов: поднят ли наблюдатель сейчас.
    internal bool IsWatching => _watcher is not null;

    public void Stop()
    {
        _watcher?.Dispose();
        _watcher = null;
        // Отменяем токены ДО Clear: карточка с retry-паузой атрибуции не должна
        // выстрелить после Stop (конец хода) — токен живёт до конца обработки
        foreach (var cts in _debounce.Values) cts.Cancel();
        _debounce.Clear();
    }

    public void Dispose() => Stop();

    private void OnPathEvent(string fullPath)
    {
        // Дешёвый чёрный список (каталоги/маски имён) — до debounce и запуска git
        if (ShouldIgnore(fullPath)) return;

        if (_debounce.TryRemove(fullPath, out var old)) old.Cancel();
        var cts = new CancellationTokenSource();
        _debounce[fullPath] = cts;
        _ = ProcessFileEventAsync(fullPath, cts);
    }

    // Обработка одного FS-события: debounce → чёрный список/gitignore → diff → атрибуция
    // → карточка. Запись в _debounce снимается только в finally: токен живёт ДО КОНЦА
    // обработки, и новое событие того же файла отменяет не только debounce, но и паузу
    // retry-атрибуции — иначе параллельный цикл дал бы вторую карточку по старому срезу.
    private async Task ProcessFileEventAsync(string fullPath, CancellationTokenSource cts)
    {
        var token = cts.Token;
        try
        {
            await Task.Delay(_timing.Debounce, token);
            if (!File.Exists(fullPath) && !_fileCache.ContainsKey(fullPath)) return;
            // Шторм событий (сборка, распаковка, npm install в незаигноренный каталог):
            // каждое событие стоит запуска git, и без потолка тысячи их разом забивали пул
            // потоков на замке Process.Start — прод переставал отвечать (инцидент 06.12.2026).
            // Карточки для тысяч файлов разом человеку всё равно не нужны — сверх очереди
            // событие пропускаем, не запуская git вовсе.
            if (!GitProbeGate.TryEnter()) return;
            try
            {
                // .gitignore проверяем после debounce (реже) и до чтения файла
                if (await IsGitIgnoredAsync(fullPath, token)) return;
            }
            finally { GitProbeGate.Exit(); }
            // Отмена (новое событие того же файла, Stop) прерывает git без исключения —
            // дальше идти нельзя, иначе diff посчитается от пустоты
            token.ThrowIfCancellationRequested();

            var rel = Path.GetRelativePath(_rootPath, fullPath).Replace('\\', '/');
            var newContent = File.Exists(fullPath) ? File.ReadAllText(fullPath) : null;
            // Первое касание файла за сессию: кэша нет, и без базы diff считал бы весь файл
            // добавленным (+274 вместо +1 рядом с честным git diff панели «Изменения»).
            // База — версия из HEAD; нет её (не репо, новый файл) — по-старому от пустоты.
            if (!_fileCache.TryGetValue(fullPath, out var oldContent))
            {
                if (!GitProbeGate.TryEnter()) return;
                try { oldContent = await ReadHeadContentAsync(rel, token); }
                finally { GitProbeGate.Exit(); }
                token.ThrowIfCancellationRequested();
            }
            // Кэш обновляем ДО проверки атрибуции: подавленная карточка не должна оставить
            // это правку в diff-базе для следующего события своего же хода
            _fileCache[fullPath] = newContent;
            // Гасим только реальный no-op (содержимое побайтово то же). Раньше здесь стояла
            // проверка added==0 && removed==0 от CountLineDiff — из-за неё правка, менявшая
            // содержимое строки без изменения их числа (замена значения, переименование),
            // считалась 0/0 и карточка не уходила вовсе.
            if (newContent == oldContent) return;
            var (added, removed) = CountLineDiff(oldContent, newContent);
            // Атрибуция «чей файл». Чужая активная заявка гасит карточку (её покажет
            // собственный watcher чата-источника). А вот отсутствие заявок на момент
            // debounce (400мс) ничего не значит: заявка автора правки подтверждается
            // только по успешному tool_result, который при медленном стриме приходит
            // ПОЗЖЕ самого файла — 400мс на это не хватает, и правка чужого
            // параллельного хода уезжала в ленту этого чата как «Изменение вне чата»
            // (а через историю — в «файлы этого чата» на панели Изменений). Поэтому
            // кандидат на «вне чата» перепроверяется после дополнительной паузы
            // (FileWatcherTiming.ExternalRetry): за суммарные ~1.9с опоздавший
            // tool_result успевает дойти.
            var external = false;
            if (_attributor is not null && _ownerSessionId is not null)
            {
                if (_attributor.IsClaimedByOther(_ownerSessionId, fullPath)) return;
                if (!_attributor.IsClaimedBySelf(_ownerSessionId, fullPath))
                {
                    // Точка синхронизации для тестов (в проде null): позволяет заявке
                    // прийти строго внутри retry-окна, без гонки со сном
                    if (_timing.BeforeExternalRetry is { } beforeRetry) await beforeRetry(fullPath);
                    await Task.Delay(_timing.ExternalRetry, token);
                    // За паузу автор определился: чужая заявка — гасим (карточку покажет
                    // его собственный watcher), своя заявка (опоздавший tool_result) —
                    // правка нашего хода (external=false), по-прежнему никаких заявок —
                    // правка извне (человек, форматтер, bash)
                    if (_attributor.IsClaimedByOther(_ownerSessionId, fullPath)) return;
                    external = !_attributor.IsClaimedBySelf(_ownerSessionId, fullPath);
                }
            }
            _ = _onMessage(new FileChangedMessage(rel, added, removed, external));
        }
        catch (OperationCanceledException) { /* Stop/новый цикл debounce — карточка не нужна */ }
        catch { /* файл занят/удалён между событиями watcher-а — пропускаем */ }
        finally
        {
            // Снять свою запись с дебаунса, только если она всё ещё наша: более свежая
            // гонка событий могла уже заменить её новым CTS — его снимать нельзя.
            // TryRemove(KeyValuePair) атомарен (снимает ровно эту пару), в отличие от
            // пары TryGetValue+TryRemoveByKey с окном подмены между ними
            _debounce.TryRemove(KeyValuePair.Create(fullPath, cts));
        }
    }

    // Игнор по служебным каталогам-сегментам пути и маскам имени файла (из конфига).
    private bool ShouldIgnore(string fullPath)
    {
        var rel = Path.GetRelativePath(_rootPath, fullPath);
        // Путь вне rootPath (GetRelativePath вернул абсолютный/«..») — не наш, игнор
        if (Path.IsPathRooted(rel) || rel.StartsWith("..")) return true;
        var segments = rel.Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        // Любой каталог-сегмент (кроме последнего — имени файла) в чёрном списке
        for (var i = 0; i < segments.Length - 1; i++)
            if (_ignoreDirs.Contains(segments[i])) return true;
        var fileName = segments[^1];
        foreach (var pattern in _options.IgnoreFilePatterns)
            if (FileSystemName.MatchesSimpleExpression(pattern, fileName, ignoreCase: true)) return true;
        return false;
    }

    // Игнорируется ли путь git-ом (git check-ignore). Только в git-репо и при
    // включённой опции; вердикт кэшируется на сессию. Асинхронно и только под
    // GitProbeGate: синхронный WaitForExit на потоке пула при шторме событий держал
    // тысячи потоков разом.
    private async Task<bool> IsGitIgnoredAsync(string fullPath, CancellationToken token)
    {
        if (!_options.RespectGitignore || !_isGitRepo) return false;
        if (_gitIgnoreCache.TryGetValue(fullPath, out var cached)) return cached;
        var (exit, _) = await RunGitAsync(["check-ignore", "-q", fullPath], TimeSpan.FromSeconds(1.5), token);
        // exit 0 — путь игнорируется; 1 — нет; 128 — ошибка/не репо; null — git не ответил
        // (не кэшируем: следующий раз спросим снова)
        if (exit is null) return false;
        var ignored = exit == 0;
        _gitIgnoreCache[fullPath] = ignored;
        return ignored;
    }

    // Содержимое файла в HEAD (git show HEAD:./rel) — база diff для файла, которого ещё нет
    // в кэше. null — не репо, файла в HEAD нет, git не ответил: тогда diff от пустоты.
    private async Task<string?> ReadHeadContentAsync(string rel, CancellationToken token)
    {
        if (!_isGitRepo) return null;
        // «./» — путь от рабочей папки, а не от корня репозитория (проект бывает подпапкой)
        var (exit, stdout) = await RunGitAsync(["show", "HEAD:./" + rel], TimeSpan.FromSeconds(3), token);
        return exit == 0 ? stdout : null;
    }

    // Запуск git в рабочей папке: код выхода (null — не стартовал, таймаут или отмена) и stdout.
    // Оба потока читаются параллельно: иначе большой вывод забьёт буфер pipe и git встанет.
    private async Task<(int? Exit, string? Stdout)> RunGitAsync(string[] args, TimeSpan timeout, CancellationToken token)
    {
        try { await GitProbeGate.WaitSlotAsync(token); }
        catch (OperationCanceledException) { return (null, null); }
        try
        {
            var psi = new ProcessStartInfo("git")
            {
                WorkingDirectory = _rootPath,
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = System.Text.Encoding.UTF8,
            };
            foreach (var a in args) psi.ArgumentList.Add(a);
            using var proc = Process.Start(psi)!;
            var stdout = proc.StandardOutput.ReadToEndAsync();
            var stderr = proc.StandardError.ReadToEndAsync();
            using var cts = CancellationTokenSource.CreateLinkedTokenSource(token);
            cts.CancelAfter(timeout);
            try { await proc.WaitForExitAsync(cts.Token); }
            catch (OperationCanceledException)
            {
                try { proc.Kill(entireProcessTree: true); } catch { }
                // Дождаться смерти, чтобы ребёнок не остался зомби, а пайпы закрылись
                try { await proc.WaitForExitAsync(CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(2)); } catch { }
                return (null, null);
            }
            await stderr;
            return (proc.ExitCode, await stdout);
        }
        catch { return (null, null); }
        finally { GitProbeGate.ReleaseSlot(); }
    }

    // Мультисет-diff по содержимому строк, а не разница счётчиков: O(n) через подсчёт
    // вхождений — правка строки (без изменения их числа) даёт честные 1 добавлена/1 удалена
    // вместо 0/0. Не различает перестановку строк без изменения контента — компромисс ради
    // O(n) вместо LCS/Myers, чтобы большие файлы не подвешивали ход.
    private static (int added, int removed) CountLineDiff(string? oldContent, string? newContent)
    {
        var oldLines = SplitLines(oldContent);
        var newLines = SplitLines(newContent);

        var counts = new Dictionary<string, int>(oldLines.Length);
        foreach (var line in oldLines)
            counts[line] = counts.GetValueOrDefault(line) + 1;

        var added = 0;
        foreach (var line in newLines)
        {
            if (counts.TryGetValue(line, out var count) && count > 0)
                counts[line] = count - 1;
            else
                added++;
        }

        var removed = counts.Values.Sum(c => Math.Max(c, 0));
        return (added, removed);
    }

    // Строки без хвостового '\r': база из HEAD при core.autocrlf приходит с LF, а рабочая
    // копия — с CRLF, и без этого каждая строка считалась бы заменённой. Завершающий '\n'
    // не даёт лишней пустой «строки» (раньше новый файл из N строк показывался как +N+1).
    private static string[] SplitLines(string? content)
    {
        if (string.IsNullOrEmpty(content)) return [];
        var lines = content.Split('\n');
        var count = content.EndsWith('\n') ? lines.Length - 1 : lines.Length;
        var result = new string[count];
        for (var i = 0; i < count; i++) result[i] = lines[i].TrimEnd('\r');
        return result;
    }
}

// Потолок одновременных запусков git ватчерами ходов — общий на ПРОЦЕСС, а не на ватчер:
// шторм событий бывает сразу в нескольких чатах. Ограничена и очередь ожидающих: сверх неё
// событие пропускается без git (карточка теряется, сервер живёт). Ожидание асинхронное —
// потоков пула очередь не занимает.
internal static class GitProbeGate
{
    internal const int MaxConcurrent = 4;
    internal const int MaxPending = 256;
    private static readonly SemaphoreSlim Slots = new(MaxConcurrent, MaxConcurrent);
    private static int _pending;

    // true — место в очереди получено, вызывающий обязан позвать Exit после работы.
    // Слот запуска (WaitSlotAsync/ReleaseSlot) берёт сам RunGitAsync.
    internal static bool TryEnter()
    {
        if (Interlocked.Increment(ref _pending) > MaxPending)
        {
            Interlocked.Decrement(ref _pending);
            return false;
        }
        return true;
    }

    internal static void Exit() => Interlocked.Decrement(ref _pending);

    internal static Task WaitSlotAsync(CancellationToken token) => Slots.WaitAsync(token);
    internal static void ReleaseSlot() => Slots.Release();
}
