using System.Collections.Concurrent;
using ClaudeHomeServer.Services.Llm.Gateway;

namespace ClaudeHomeServer.Services.Llm.OpenCodeClaudeAgent;

// =================================================================================================
// Учёт расхода харнесса «opencode-claude-agent» (OC-ISO, шаг OC-2B; эпик 25d6beae, задача
// c22442db; разрез §4.9 карточки CUT: launchId — основной, субагенты, вспомогательные).
//
// Инвариант: РАСХОД ТОЛЬКО ШЛЮЗА — запись расхода считается состоявшейся лишь при живом
// маршруте шлюза (ServerTurnGateway.CurrentRoute(turnId) != null: токен не отозван и не
// истёк). Числа самого OpenCode/движка — сверка, а не источник правды: неизвестное здесь
// null, а не ноль (ноль — это «измерено и равно нулю», подмешивать его к неизвестному
// нельзя — отчёт соврал бы).
//
// Деление по launchId: реестр запусков (RegisterLaunch) раскладывает расход по видам:
//   • Primary — основной запуск хода чата;
//   • Subagent — запуски субагентов (внутренние агенты движка);
//   • Auxiliary — вспомогательные: заголовки, выжимки, сжатие, проверки списка моделей;
//   • нераспознанный/пустой launchId — ОТДЕЛЬНЫЙ бакет (не приписывается основному:
//     незнание вида — не основание записывать расход на счёт хода чата).
//
// Живая проводка launchId (кто и когда регистрирует запуски из событий движка) — зоны
// стенда/поздних шагов (OC-2D/OC-4B): здесь — контракт учёта и его правила, проверенные
// на двойнике шлюза.
// =================================================================================================

// Вид запуска (деление расхода по launchId, §4.9 CUT).
public enum ClaudeAgentLaunchKind { Primary, Subagent, Auxiliary }

// Итоги по одному виду: записей, из них без достоверных чисел, сумма входных/выходных
// токенов. Сумма — null, если хотя бы одна запись вида пришла без чисел (неизвестное
// не складывается с известным в «похоже на правду» число).
public sealed record ClaudeAgentKindTotals(int Records, int UnknownUsage, long? InputTokens, long? OutputTokens);

// Отчёт по видам + отдельный бакет нераспознанного (не приписывается основному).
public sealed record ClaudeAgentAccountingReport(
    ClaudeAgentKindTotals Primary,
    ClaudeAgentKindTotals Subagent,
    ClaudeAgentKindTotals Auxiliary,
    ClaudeAgentKindTotals Unattributed);

// Учёт расхода пары: реестр launchId → вид; записи — только через подтверждение шлюза.
public sealed class ClaudeAgentAccounting
{
    private readonly ServerTurnGateway? _gateway;
    private readonly ConcurrentDictionary<string, ClaudeAgentLaunchKind> _launches =
        new(StringComparer.Ordinal);
    private readonly object _lock = new();
    // Бакеты по видам; нераспознанный launchId — отдельный бакет (null-ключ в Dictionary
    // не выразим, а смешивать «неизвестно» с видом нельзя — отчёт соврал бы).
    private readonly Dictionary<ClaudeAgentLaunchKind, BucketState> _buckets = new();
    private BucketState? _unattributed;

    public ClaudeAgentAccounting(ServerTurnGateway? gateway = null) => _gateway = gateway;

    // Реестр запусков: launchId → вид. Повторная регистрация того же launchId перезаписывает
    // вид (перерегистрация — смена решения проводки, не двойной учёт — документированное
    // поведение). Рост (RP-2B п.5): словарь НЕ чистится — реестр живёт время жизни экземпляра
    // учёта, число записей ограничено РАЗНЫМИ launchId движка (по одной на запуск: основной,
    // субагенты, вспомогательные); удаление по завершении запуска — зона живой проводки
    // (OC-2D/OC-4B), где известен факт завершения запуска. Тихая очистка здесь была бы
    // хуже роста: незаписанный запуск ушёл бы в бакет «нераспознанный» — отчёт соврал бы.
    public void RegisterLaunch(string launchId, ClaudeAgentLaunchKind kind)
    {
        ArgumentException.ThrowIfNullOrEmpty(launchId);
        _launches[launchId] = kind;
    }

    // Запись расхода: считается ТОЛЬКО при живом маршруте шлюза (инвариант «расход только
    // шлюза»): без шлюза, без turnId или с мёртвым/отозванным маршрутом — false, и ничего
    // не накапливается. Числа неизвестны (null) — запись считается, но помечается в бакете
    // как unknown (итог вида становится null, а не ноль).
    public bool Record(string? launchId, string? turnId, long? inputTokens, long? outputTokens)
    {
        if (_gateway is null || string.IsNullOrWhiteSpace(turnId)) return false;
        ClaudeAgentLaunchKind? kind = null;
        if (launchId is not null && _launches.TryGetValue(launchId, out var registered))
            kind = registered;
        lock (_lock)
        {
            // Сверка маршрута — под ТЕМ ЖЕ локом, что накопление (RP-2B п.4, TOCTOU):
            // проверка ДО лока оставляла окно «маршрут умрёт между сверкой и записью —
            // расход спишется на мёртвый маршрут»; в окне успевал и End, и очередь
            // чужих Record под локом. Под локом сверка и накопление атомарны; остаточный
            // микросекундный зазор «отзыв внутри самой секции» без синхронизации со
            // шлюзом не закрывается — принятая цена Minor-правки.
            if (_gateway.CurrentRoute(turnId) is null) return false; // маршрут мёртв — расход не шлюзовый
            BucketState bucket;
            if (kind is { } registeredKind)
            {
                if (!_buckets.TryGetValue(registeredKind, out var existing))
                    _buckets[registeredKind] = existing = new BucketState();
                bucket = existing;
            }
            else
            {
                // нераспознанный launchId — отдельный бакет, не основной
                bucket = _unattributed ??= new BucketState();
            }
            bucket.Records++;
            if (inputTokens is null || outputTokens is null) bucket.UnknownUsage++;
            else { bucket.InputTokens += inputTokens.Value; bucket.OutputTokens += outputTokens.Value; }
        }
        return true;
    }

    // Отчёт по видам: суммы — null там, где есть неизвестные записи (см. Record).
    public ClaudeAgentAccountingReport Report()
    {
        lock (_lock)
        {
            return new ClaudeAgentAccountingReport(
                Totals(ClaudeAgentLaunchKind.Primary),
                Totals(ClaudeAgentLaunchKind.Subagent),
                Totals(ClaudeAgentLaunchKind.Auxiliary),
                Totals(null));
        }
    }

    private ClaudeAgentKindTotals Totals(ClaudeAgentLaunchKind? kind)
    {
        BucketState? bucket = kind is { } k && _buckets.TryGetValue(k, out var b) ? b
            : kind is null ? _unattributed : null;
        if (bucket is null)
            return new ClaudeAgentKindTotals(0, 0, null, null);
        return new ClaudeAgentKindTotals(
            bucket.Records,
            bucket.UnknownUsage,
            bucket.UnknownUsage > 0 ? null : bucket.InputTokens,
            bucket.UnknownUsage > 0 ? null : bucket.OutputTokens);
    }

    private sealed class BucketState
    {
        public int Records;
        public int UnknownUsage;
        public long InputTokens;
        public long OutputTokens;
    }
}