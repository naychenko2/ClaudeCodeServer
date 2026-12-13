using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using System.Text.Json.Serialization;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.External;
using ClaudeHomeServer.Services.Media;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Options;

namespace ClaudeHomeServer.Controllers;

// REST-панель «Локальные модели»: вкладка «Текст» (снимок состояния локального движка vLLM +
// история + видеокарты), вкладка «Медиа» (ComfyUI) и второй стенд (B3c): GET engines +
// GET stats?engine=<имя> — стенд именованного движка с блоком «Дежурство».
// Права (ADR-030, изменение правила приватности 2026-10-18): «Текст» — только admin (настройка
// глобальная, влияет на всех, образец — LocalActionsAdminController); «Медиа» — любой
// аутентифицированный, но не-админ видит только свои строки (scope "self", gpus null, счётчик
// queueAhead «перед вами N»). Роль снята с класса и стоит на каждом действии: в ASP.NET Core
// несколько [Authorize] складываются по И, поэтому [Authorize] на действии поверх class-level
// Roles="admin" не ослабил бы доступ.
//
// Зависимости — только через интерфейсы вертикали Llm (ILocalModelStatsReader, IGpuSampler).
// `?` на них — остаток эпохи отключаемой llm, а не контракт: подсистема llm неотключаема
// (ADR-014 §5), её Register ставит все эти сервисы безусловно (LlmSubsystem.cs:296, 486-511),
// поэтому GetService → null и ответ {configured:false, status:notConnected} на рантайме
// не достижимы. Внутренние типы Llm наружу не отдаём: DTO — отдельные записи ниже.
[ApiController]
[Route("api/local-model")]
public class LocalModelStatsController(IServiceProvider services, IOptions<LocalModelStatsMediaOptions> mediaOptions) : ControllerBase
{
    // Llm-зависимости: `?` — остаток эпохи отключаемой llm (ADR-014 §5), на текущем графе DI
    // обе зарегистрированы безусловно.
    private readonly ILocalModelStatsReader? _reader = services.GetService<ILocalModelStatsReader>();
    private readonly IGpuSampler? _gpus = services.GetService<IGpuSampler>();
    // Вкладка «Железо» (Б1): отчёт с уровнями на бэкенде. `?` — тот же остаток (см. выше).
    private readonly IHardwareReportService? _hardware = services.GetService<IHardwareReportService>();
    // Вкладка «Встречи» (Б1): снимок состояния конвейера транскрибации — читается из файлов
    // конвейера при каждом запросе. `?` — тот же остаток (см. выше).
    private readonly ITranscriptionStateReader? _transcription = services.GetService<ITranscriptionStateReader>();
    // Счётчик хода: живые чаты на движке (chats) и прогоны, которые он не видит (othersCount).
    private readonly ILocalModelTurnMeter? _meter = services.GetService<ILocalModelTurnMeter>();
    // Стенд второй модели (Б3c): справочник дорожек статистики, словарь известных движков
    // (список engines и цепочка duty), клиент состояния арбитра и журнал вызовов мест («кто сейчас
    // на модели»). `?` — тот же остаток эпохи отключаемой llm (ADR-014 §5): на текущем графе DI
    // все четыре зарегистрированы. Пустой ответ {configured:false} даёт отсутствие ДОРОЖКИ
    // (неизвестный движок, движок без MetricsUrl), а не отсутствие сервиса.
    private readonly ILocalEngineStatsDirectory? _tracks = services.GetService<ILocalEngineStatsDirectory>();
    private readonly NamedLocalEngines? _namedEngines = services.GetService<NamedLocalEngines>();
    private readonly IEngineArbiterStateReader? _arbiter = services.GetService<IEngineArbiterStateReader>();
    private readonly EngineCallLedger? _callLedger = services.GetService<EngineCallLedger>();
    // Сборщик скорости ответа (фича «Скорость ответа»): агрегаты по запросам шлюза к стенду.
    // `?` — тот же стиль опциональных швов: без сборщика блока answerSpeed в ответе нет вовсе.
    private readonly ILocalModelAnswerSpeed? _answerSpeed = services.GetService<ILocalModelAnswerSpeed>();
    // Подписи основного стенда (Stats:Model/EngineLabel/Topology локального провайдера) — только показ.
    private readonly LlmProviderRegistry? _providers = services.GetService<LlmProviderRegistry>();
    // Живая идентичность движка (S2, feat/local-model-live-identity): что стенд отдаёт в
    // /v1/models, не сравнивая с каталогом. `?` — тот же остаток эпохи отключаемой llm: на текущем
    // графе DI зарегистрирована безусловно (LlmSubsystem).
    private readonly ILocalEngineIdentityProbe? _identity = services.GetService<ILocalEngineIdentityProbe>();
    // Счётчик внешних запросов фасада /ext/llm (фича «Ферма → LLM», разрез 29752e2a §2, §4):
    // живые строки площадок в ответе и вычитание внешних из «Прочих». `?` — тот же стиль
    // опциональных швов: без счётчика блок External в ответе нет, «Прочие» — как раньше.
    private readonly ExternalLoadMeter? _external = services.GetService<ExternalLoadMeter>();
    // Рубильник «медиа для обычных пользователей» (ADR-030, 2026-10-18): единственная точка
    // чтения секции LocalModelStats (связывание в Program.cs).
    private readonly IOptions<LocalModelStatsMediaOptions> _mediaOptions = mediaOptions;

    // Режим поставщика картинок (data/local-media-provider.json): gateway — медиа-стенд на
    // стороне поставщика, своё железо к локальным картинкам отношения не имеет (ADR-044 §7):
    // «Железо» и «Загружено сейчас» в stats/media честно пустые. Опционально: подсистема
    // images отключаема — без неё режима gateway нет.
    private bool GatewayMode => HttpContext.RequestServices
        .GetService<ClaudeHomeServer.Services.Images.LocalMedia.LocalMediaProviderSettingsStore>()
        ?.Read().IsGateway == true;

    private string? UserId => User.FindFirstValue(JwtRegisteredClaimNames.Sub);

    // Роль admin: «Текст» — только админ, «Медиа» — любой аутентифицированный.
    private bool IsAdmin => User.IsInRole("admin");

    // GET /api/local-model/stats?window=1m|5m|15m|1h&since=<unix ms>&engine=<ключ>
    // window: по умолчанию 15m; белый список 1m/5m/15m/1h, иное → 400.
    // since: unix-мс, фильтр «только хвост новее этого момента» (без since — всё окно).
    // Вкладка «Текст» — только admin (настройка глобальная, влияет на всех).
    // engine — только ключ словаря движков (URL из него не строится никогда): без engine или с
    // "main" — основной стенд, поведение ручки и ответ побайтно прежние; с другим engine — стенд именованного движка
    // (NamedStatsAsync ниже).
    [Authorize(Roles = "admin")]
    [HttpGet("stats")]
    public async Task<IActionResult> Stats(
        [FromQuery] string? window,
        [FromQuery] long? since,
        [FromQuery] string? engine,
        CancellationToken ct)
    {
        if (!TryParseWindow(window, out var windowSpan))
            return BadRequest(new { error = $"Неизвестное окно «{window}» (допустимо 1m, 5m, 15m, 1h)" });

        if (!string.IsNullOrEmpty(engine) && !string.Equals(engine, LocalModelStatsPoller.MainTrackName, StringComparison.Ordinal))
            return await NamedStatsAsync(engine, windowSpan, since, ct);

        var current = _reader?.Current;

        // reader null — ветка эпохи отключаемой llm (на текущем графе DI не достижима,
        // ADR-014 §5): notConnected, 200 (не 500).
        if (current is null)
            return Ok(new LocalModelStatsResponse
            {
                Configured = false,
                Status = "notConnected",
                Speed = new SpeedDto(),
                Kv = new KvDto(),
                Gpus = null,
                History = [],
                Chats = [],
                Unsupported = [],
            });

        // gpus — из IGpuSampler: ВСЕ карты хоста (ADR-029 п.7: всё, что видит nvidia-smi, — «текст»).
        // Пустой список/ошибка nvidia-smi → null (без блока).
        GpuDto[]? gpus = null;
        if (_gpus is { } sampler)
        {
            var samples = await sampler.ReadAsync(ct);
            if (samples.Count > 0)
                gpus = samples.Select(MapGpu).ToArray();
        }

        // history — из GetHistory(window, since); при since — только хвост новее момента.
        var points = _reader!.GetHistory(windowSpan, since);
        var history = points.Select(p => MapHistoryPoint(current, p)).ToArray();

        // Чаты на стенде: живые чаты дорожки main (ILocalModelTurnMeter.ActiveChats).
        var active = _meter?.ActiveChats(LocalModelStatsPoller.MainTrackName) ?? [];
        var chats = AnonymizeChats(active);

        // Внешний доступ (разрез 29752e2a §2, §4): живые строки площадок дорожки main и
        // вычитание их запросов из «Прочих» (счётчик хода видит только ходы через шлюз).
        var external = MapExternal(LocalModelStatsPoller.MainTrackName);
        var externalRequests = external?.Keys.Sum(k => k.Requests) ?? 0;

        // othersCount — прогоны на стенде, которые счётчик не видит как чаты (он видит
        // только ходы, прошедшие через шлюз): max(0, running + waiting − живых чатов − внешних).
        var othersCount = Math.Max(0, (current.Running ?? 0) + (current.Waiting ?? 0) - active.Count - externalRequests);

        var provider = MainLocalProvider();
        var labels = provider?.Stats;

        // Живая идентичность (S2): /v1/models без сравнения с каталогом. null — без пробы
        // (сервис нет или провайдер без AnthropicBaseUrl). drift — только при измеренном живом id.
        var (identity, drift) = await ProbeIdentityAsync(provider?.AnthropicBaseUrl,
            (provider?.Models.Select(m => (m.Id, (int?)m.ContextWindow)).ToList()) ?? [], ct);

        return Ok(new LocalModelStatsResponse
        {
            Configured = current.Configured,
            Engine = current.Engine,
            EngineLabel = Label(labels?.EngineLabel),
            Model = Label(labels?.Model) ?? Label(labels?.Title) ?? current.Model,
            TensorParallel = current.TensorParallel,
            Topology = Label(labels?.Topology),
            Status = current.Status,
            ModelLive = identity?.ModelLive,
            ContextWindowLive = identity?.ContextWindowLive,
            EngineLive = identity?.EngineLive,
            Drift = drift,
            DownSince = current.DownSince?.ToUnixTimeMilliseconds(),
            Running = current.Running,
            Waiting = current.Waiting,
            OthersCount = othersCount,
            // Стабильная база шага декода (мс): 10-й перцентиль времени шага по кольцу
            // точек за час, опубликованный с гистерезисом (ADR-029, v2.5). Не зависит от
            // окна запроса. null — данных ещё нет.
            CleanStepMs = current.CleanStepMs,
            Speed = new SpeedDto
            {
                GenPerStream = current.Kv?.GenPerStream,
                PrefillPerStream = current.Kv?.PrefillPerStream,
                SpeculativeSpeedup = current.SpeculativeSpeedup,
            },
            // «Скорость ответа» по собственному учёту шлюза (не из адаптера метрик движка):
            // агрегаты дорожки main.
            AnswerSpeed = MapAnswerSpeed(LocalModelStatsPoller.MainTrackName),
            Kv = new KvDto
            {
                UsagePerc = current.Kv?.UsagePerc,
                RamTierPerc = current.Kv?.RamTierPerc,
                PrefixHitPerc = current.Kv?.PrefixHitPerc,
                RamTierHitPerc = current.Kv?.RamTierHitPerc,
                Preemptions15m = current.Kv?.Preemptions,
            },
            Gpus = gpus,
            History = history,
            Chats = chats,
            External = external,
            Unsupported = current.Unsupported,
            // Строка-ссылка «Видеокарты»: ручка уже admin-only, отдельного опроса нет.
            Hardware = _hardware?.Brief(),
        });
    }

    // GET /api/local-model/engines — список движков для переключателя вкладок («Flash-Next / Gemma 4»)
    // (макет §2). ТОЛЬКО admin (роль на действии, как у /stats); не-админу — 404, как у hardware.
    // Список НИКОГДА не пуст: "main" присутствует всегда, известные из конфига движки добавляются
    // к нему; без дорожки статистики — с configured:false. Пустой список фронт читает как «ещё не
    // загружен» и держит сохранённый выбор вечно (R-F1, задача e4103736), поэтому «ничего не
    // настроено» обязано отдавать {main, configured:false}, а не [].
    // Title — короткое название модели из конфига: у "main" — Stats:Title локального провайдера,
    // у именованного движка — LocalEngines:<имя>:Title. Не задано — «Основная» / ключ с заглавной буквы.
    [Authorize(Roles = "admin")]
    [HttpGet("engines")]
    public IActionResult Engines()
    {
        var list = new List<EngineEntryDto>
        {
            new() { Name = LocalModelStatsPoller.MainTrackName, Title = Label(MainLocalProvider()?.Stats?.Title) ?? "Основная", Configured = _reader?.Current.Configured == true },
        };
        if (_namedEngines is { } known)
            foreach (var e in known.Engines)
            {
                // main однозначен: движок LocalEngines с именем основной дорожки не получает
                // дорожку (правило поллера) и не дублируется в списке.
                if (string.Equals(e.Name, LocalModelStatsPoller.MainTrackName, StringComparison.Ordinal)) continue;
                list.Add(new()
                {
                    Name = e.Name,
                    Title = Label(e.Spec.Title) ?? TitleOf(e.Name),
                    // configured — есть дорожка статистики (её снимок настроен); без MetricsUrl
                    // движок известен, но не настроен: сегмента переключателя у него нет.
                    Configured = _tracks?.CurrentOf(e.Name)?.Configured == true,
                });
            }
        return Ok(list);
    }

    // Подпись сегмента из ключа словаря, если Title не задан: заглавная первая буква ("gemma" → "Gemma").
    private static string TitleOf(string name) =>
        name.Length == 0 ? name : char.ToUpperInvariant(name[0]) + name[1..];

    // Основной локальный провайдер панели — первый IsLocal СО секцией Stats: реестр идёт в алфавите
    // ключей (так их отдаёт IConfiguration), и локальный провайдер без Stats (например, чатовый на Video) не должен прятать панель.
    private LlmProviderConfig? MainLocalProvider() =>
        _providers?.All.Where(p => p.IsLocal).OrderBy(p => p.Stats is null).FirstOrDefault();

    // Анонимизация чатов стенда (общая для main и именованных): свой чат (OwnerId == текущий
    // пользователь) — название/id/проект отдаются; чужой — «Чат другого пользователя»,
    // id/проект null. Сам OwnerId наружу не уходит (в DTO такого поля нет).
    private ChatDto[] AnonymizeChats(IReadOnlyList<TurnChatLive> active) =>
        [.. active.Select(c =>
        {
            var own = c.OwnerId == UserId;
            return new ChatDto
            {
                Own = own,
                SessionId = own ? c.SessionId : null,
                ProjectId = own ? c.ProjectId : null,
                Title = own ? c.Title : "Чат другого пользователя",
                Phase = c.Phase,
                GenTps = c.GenTps,
            };
        })];

    // Подпись из конфига: пустая или из пробелов — как не заданная.
    private static string? Label(string? value) =>
        string.IsNullOrWhiteSpace(value) ? null : value.Trim();

    // Живая идентичность движка (S2): проба по базе стенда (не по экземпляру контроллера),
    // drift вычисляется по факту расхождения живого id со включёнными id каталога и живого
    // окна с ContextWindow каталога — НЕ с человекочитаемым Stats:Model/EngineLabel.
    // catalog — (id, contextWindow) или пустой список. Drift отдаётся только при измеренном id.
    private async Task<(EngineIdentity? Identity, DriftDto? Drift)> ProbeIdentityAsync(
        string? baseUrl, IReadOnlyList<(string Id, int? Context)> catalog, CancellationToken ct)
    {
        if (_identity is null || string.IsNullOrWhiteSpace(baseUrl))
            return (null, null);
        var live = await _identity.ProbeAsync(baseUrl, ct);
        if (live.ModelLive is null)
            return (live, null);
        var matched = catalog.FirstOrDefault(c =>
            !string.IsNullOrWhiteSpace(c.Id) && string.Equals(c.Id, live.ModelLive, StringComparison.OrdinalIgnoreCase));
        var modelDrift = catalog.Count == 0
            || !catalog.Any(c => !string.IsNullOrWhiteSpace(c.Id) && string.Equals(c.Id, live.ModelLive, StringComparison.OrdinalIgnoreCase));
        int? catalogWindow = matched.Context ?? catalog.FirstOrDefault(c => c.Context is > 0).Context;
        var windowDrift = live.ContextWindowLive is { } w
            && catalogWindow is { } cw && w != cw;
        return (live, new DriftDto { Model = modelDrift, ContextWindow = windowDrift });
    }

    // Блок «Скорость ответа» (фича «Скорость ответа», контракт — docs/features/llm-answer-speed-spec.md):
    // агрегаты сборщика по ДОРОЖКЕ этого стенда (main — основной, именованный — своё имя).
    // Нет сборщика в DI — null, и поля нет в ответе (WhenWritingNull). Нет запросов в окне —
    // окна с null-метриками и requests 0: «нет данных» отличается от «ноль скорости».
    private AnswerSpeedDto? MapAnswerSpeed(string track)
    {
        if (_answerSpeed is null) return null;
        var snap = _answerSpeed.SnapshotOf(track);
        return new AnswerSpeedDto
        {
            MinTokensForMedian = snap.MinTokensForMedian,
            Windows = [.. snap.Windows.Select(w => new AnswerSpeedWindowDto
            {
                Window = w.Window,
                EndToEndTps = w.EndToEndTps,
                MedianTps = w.MedianTps,
                MedianTtftSec = w.MedianTtftSec,
                P90TtftSec = w.P90TtftSec,
                Requests = w.Requests,
            })],
        };
    }

    // GET /api/local-model/stats?engine=<имя> — стенд именованного движка (B3c): тот же
    // LocalModelStatsResponse плюс блок «Дежурство» (duty). Без engine или с engine=main —
    // основной стенд выше, его ответ побайтно не меняется.
    // Нет дорожки (неизвестный движок или движок без MetricsUrl) →
    // {configured:false, status:notConnected} (200, не 500), без блока duty.
    // Отличия от основного стенда: gpus — карта Video, общая с ComfyUI, из Core-шва IComfyStats
    // (узел /ccs/stats), а не сэмплера хоста (разрез v2 §3); Llm ↛ Images — склейка здесь;
    // chats — живые чаты ЭТОЙ дорожки (ActiveChats(имя)), вызовы мест — отдельно в duty.callsNow; hardware нет (сводка «Видеокарты» относится к хосту, не к машине Video).
    private async Task<IActionResult> NamedStatsAsync(string name, TimeSpan windowSpan, long? since, CancellationToken ct)
    {
        var current = _tracks?.CurrentOf(name);
        if (current is null)
            return Ok(new LocalModelStatsResponse
            {
                Configured = false,
                Status = "notConnected",
                Speed = new SpeedDto(),
                Kv = new KvDto(),
                Gpus = null,
                History = [],
                Chats = [],
                Unsupported = [],
            });

        // Карта Video — общая с ComfyUI: только из снимка узла IComfyStats. Images выключена
        // (GetService → null) или узел молчит (пустой список) → null («нет данных о карте»).
        var comfy = HttpContext.RequestServices.GetService<IComfyStats>();
        var media = comfy is null ? null : await comfy.GetMediaAsync(ct);
        GpuDto[]? gpus = null;
        if (media is not null && media.Gpus.Count > 0)
            gpus = [.. media.Gpus.Select(MapComfyGpu)];

        var history = _tracks!.HistoryOf(name, windowSpan, since).Select(p => MapHistoryPoint(current, p)).ToArray();

        var active = _meter?.ActiveChats(name) ?? [];
        var duty = await BuildDutyAsync(name, comfy, ct);
        var spec = _namedEngines?.Get(name)?.Spec;

        // Внешний доступ (разрез 29752e2a §2, §4): живые строки площадок ЭТОЙ дорожки и
        // вычитание их запросов из «Прочих» — наравне с чатами и вызовами мест.
        var external = MapExternal(name);
        var externalRequests = external?.Keys.Sum(k => k.Requests) ?? 0;

        // Живая идентичность (S2) для дорожки именованного движка: база — BaseUrlOf (у spec нет поля
        // BaseUrl — его не выдумываем). Каталог — id/окно из конфига движка.
        var (namedIdentity, namedDrift) = await ProbeIdentityAsync(
            _namedEngines?.BaseUrlOf(name),
            (spec?.Model is { } liveModelName && liveModelName.Length > 0)
                ? [(liveModelName, spec?.NumCtx)]
                : [],
            ct);

        return Ok(new LocalModelStatsResponse
        {
            Configured = current.Configured,
            Engine = current.Engine,
            EngineLabel = Label(spec?.EngineLabel),
            Model = Label(spec?.ModelLabel) ?? Label(spec?.Title) ?? current.Model,
            TensorParallel = current.TensorParallel,
            Status = current.Status,
            ModelLive = namedIdentity?.ModelLive,
            ContextWindowLive = namedIdentity?.ContextWindowLive,
            EngineLive = namedIdentity?.EngineLive,
            Drift = namedDrift,
            DownSince = current.DownSince?.ToUnixTimeMilliseconds(),
            Running = current.Running,
            Waiting = current.Waiting,
            // «Прочие» — то, что движок сообщает сверх своих чатов, вызовов мест (duty.callsNow)
            // и внешних запросов фасада (разрез 29752e2a §2).
            OthersCount = Math.Max(0, (current.Running ?? 0) + (current.Waiting ?? 0) - active.Count - (duty.CallsNow?.Length ?? 0) - externalRequests),
            CleanStepMs = current.CleanStepMs,
            Speed = new SpeedDto
            {
                GenPerStream = current.Kv?.GenPerStream,
                PrefillPerStream = current.Kv?.PrefillPerStream,
                SpeculativeSpeedup = current.SpeculativeSpeedup,
            },
            // Тот же блок для именованного стенда — по его дорожке (имя движка).
            AnswerSpeed = MapAnswerSpeed(name),
            Kv = new KvDto
            {
                UsagePerc = current.Kv?.UsagePerc,
                RamTierPerc = current.Kv?.RamTierPerc,
                PrefixHitPerc = current.Kv?.PrefixHitPerc,
                RamTierHitPerc = current.Kv?.RamTierHitPerc,
                Preemptions15m = current.Kv?.Preemptions,
            },
            Gpus = gpus,
            History = history,
            Chats = AnonymizeChats(active),
            External = external,
            Unsupported = current.Unsupported,
            Hardware = null,
            Duty = duty,
        });
    }

    // Блок внешнего доступа (фича «Ферма → LLM», разрез 29752e2a §2, §4): живые строки
    // площадок дорожки из счётчика фасада. null — счётчика нет в DI или дорожка не привязана
    // к внешнему движку (IsAttributed: фасад выключен / нет StatsEngine / дорожки нет в
    // каталоге) — поля в ответе нет (WhenWritingNull). Пустой Keys — привязано, сейчас никого.
    // Наружу идут только имя площадки и число запросов: ни id, ни префикса, ни хеша (§5).
    private ExternalLoadDto? MapExternal(string track)
    {
        if (_external is null || !_external.IsAttributed(track)) return null;
        return new ExternalLoadDto
        {
            Keys = [.. _external.Active(track).Select(k => new ExternalKeyLoadDto
            {
                Name = k.Name,
                Requests = k.Requests,
            })],
        };
    }

    // Блок «Дежурство» (разрез v2 §5): клиент арбитра (состояние, причины, аренды) + журнал
    // вызовов мест (ответы за час, «кто сейчас») + типичная цепочка движка. Все источники
    // null-безопасны: без клиента или без StateUrl — arbiter:null («арбитр не подключён»).
    private async Task<DutyDto> BuildDutyAsync(string name, IComfyStats? comfy, CancellationToken ct)
    {
        var snap = _arbiter is null ? null : await _arbiter.GetAsync(name, ct);
        return new DutyDto
        {
            Arbiter = MapArbiter(snap, comfy),
            Chain = [.. ChainFor(name)],
            AnswersLastHour = _callLedger is null ? null : MapAnswers(_callLedger.AnswersLastHour(name)),
            CallsNow = _callLedger is null ? null : [.. _callLedger.CallsNow(name).Select(MapCallNow)],
        };
    }

    // Типичная цепочка движка (не гарантированный путь, разрез v1 §2): собственное звено →
    // страховка (если у движка задан FallbackRoute) → облако. Имя "engine" общее для всех
    // LocalEngines:* — фронт не знает имени движка (контракт LocalModelChainLink).
    private List<string> ChainFor(string name)
    {
        var chain = new List<string> { "engine" };
        if (!string.IsNullOrWhiteSpace(_namedEngines?.Get(name)?.Spec.FallbackRoute))
            chain.Add("insurance");
        chain.Add("claude");
        return chain;
    }

    // Снимок арбитра → DTO. Часы уже пересчитаны клиентом на нашу ось (B3a); id аренд наружу
    // не отдаются (их создал аноним): только текст и остаток.
    private static ArbiterDto? MapArbiter(EngineArbiterSnapshot? s, IComfyStats? comfy) => s is null
        ? null
        : new ArbiterDto
        {
            Reachable = s.Reachable,
            LastSeenAt = s.SeenAt?.ToUnixTimeMilliseconds(),
            State = s.State,
            Mode = s.Mode,
            QuietLeftS = s.QuietLeftS,
            SinceAt = s.SinceAt?.ToUnixTimeMilliseconds(),
            Yields = s.Yields,
            Returns = s.Returns,
            LastYieldS = s.LastYieldS,
            LastReturnS = s.LastReturnS,
            Reasons = s.Reasons is null ? null : [.. s.Reasons.Select(r => MapReason(r, comfy))],
            Leases = s.Leases is null ? null : [.. s.Leases.Select(l => new LeaseDto { Reason = l.Reason ?? "", LeftS = l.LeftS })],
        };

    // Строка причины «вид:<текст>» → kind + raw без префикса вида: «comfy» — префикс prompt_id,
    // «lease» — текст анонима (обрезан клиентом до 64), «gpu» — «pid:командная строка»; строка
    // без префикса — неизвестный вид: kind пустой, raw целиком (фронт показывает её как текст).
    // Вид задания «comfy» — по шву IComfyStats (таблица соответствия одна, на бэкенде);
    // known=true только когда prompt_id найден в реестре ЭТОГО инстанса; шов не различает
    // «нет в реестре» и «неоднозначно» — неизвестное остаётся null.
    private static ReasonDto MapReason(string s, IComfyStats? comfy)
    {
        var i = s.IndexOf(':');
        var kind = i < 0 ? "" : s[..i];
        var raw = i < 0 ? s : s[(i + 1)..];
        string? jobKind = null;
        bool? known = null;
        if (kind == "comfy")
        {
            jobKind = comfy?.DescribePromptKind(raw);
            // true — найден в реестре этого инстанса; null — неизвестно (шва нет, нет в реестре
            // или неоднозначно — шов их не различает). false здесь не ставим: «нет в реестре»
            // не равно «не с этого сервера».
            known = jobKind is not null ? true : null;
        }
        return new ReasonDto { Kind = kind, Raw = raw, JobKind = jobKind, Known = known };
    }

    private static AnswersDto MapAnswers(EngineAnswerCounts a) => new()
    {
        Engine = a.Engine,
        Insurance = a.Insurance,
        Claude = a.Claude,
        Missed = a.Missed,
        SinceAt = a.SinceAt.ToUnixTimeMilliseconds(),
    };

    // Открытый вызов места → строка «кто сейчас»: название места, текущее звено (null — «ждёт
    // в очереди»: вызов уже в журнале, но в цепочку ещё не вошёл — контракт фронта Ф0, Б5 заводит
    // записи без звена до первого Step), длительность с начала вызова. Ни OwnerId, ни промпта.
    private static CallNowDto MapCallNow(EngineCallNow c) => new()
    {
        Place = c.Place,
        Link = c.Link switch
        {
            EngineCallLink.Engine => "engine",
            EngineCallLink.Insurance => "insurance",
            EngineCallLink.Claude => "claude",
            _ => null,
        },
        DurationS = c.Duration.TotalSeconds,
    };

    // GET /api/local-model/hardware?node=<key>&window=1m|5m|15m|1h
    // Вкладка «Железо»: температуры карт (в т.ч. памяти GDDR6X), процессора, платы, дисков + ряды
    // истории за окно. ТОЛЬКО admin (роль на действии, как у /stats; не-админ → 403, узел при этом не выдаётся).
    // Без node — узел worker (прежний контракт); неизвестный node или worker нет в реестре → 404.
    // Неизвестное window → 400. hardware нет в контейнере (ветка эпохи отключаемой llm, ADR-014 §5) → 200 пустой отчёт (не 500).
    [Authorize(Roles = "admin")]
    [HttpGet("hardware")]
    public IActionResult Hardware([FromQuery] string? window, [FromQuery] string? node)
    {
        if (!TryParseWindow(window, out var windowSpan))
            return BadRequest(new { error = $"Неизвестное окно «{window}» (допустимо 1m, 5m, 15m, 1h)" });

        if (_hardware is null)
            return Ok(new HardwareReport(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), "ok", null, "ok",
                [], [], [], [], (long)HardwareReportService.StepFor(windowSpan).TotalMilliseconds));

        var report = string.IsNullOrEmpty(node) ? _hardware.Build(windowSpan) : _hardware.Build(node, windowSpan);
        return report is null ? NotFound(new { error = "Узел не найден" }) : Ok(report);
    }

    // GET /api/local-model/hardware/farm — сводка узлов фермы (карточка «Ферма»). ТОЛЬКО admin.
    // hardware нет в контейнере → 200 с пустым farmNodes (не 500). Gateway — флаг режима
    // поставщика: в gateway вкладка «Стенды» показывает «стенд на стороне поставщика» (ADR-044 §7).
    [Authorize(Roles = "admin")]
    [HttpGet("hardware/farm")]
    public IActionResult HardwareFarm() =>
        Ok((_hardware?.Farm() ?? new HardwareFarmReport(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), "ok", []))
            with { Gateway = GatewayMode });

    // GET /api/local-model/transcription — снимок состояния конвейера транскрибации (вкладка «Встречи», Б1).
    // ТОЛЬКО admin (как hardware/farm). Состояние читается из файлов конвейера при каждом запросе:
    // фоновых опросов и хранилища нет. Файлов нет / не читаются / битый JSON → 200 с пустыми блоками
    // и уровнем «unknown» («не проверялось»), не 500. Нет и сервиса (ветка эпохи отключаемой llm,
    // ADR-014 §5) → тот же пустой снимок.
    [Authorize(Roles = "admin")]
    [HttpGet("transcription")]
    public IActionResult Transcription() =>
        Ok(_transcription?.Read() ?? TranscriptionSnapshot.Unknown(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));

    // GET /api/local-model/stats/media?since=<unix ms>
    // Вкладка «Медиа»: статус ComfyUI + слоты + running/queue/lastHour.
    // Админ (scope "all") — всё, как раньше; не-админ (scope "self") — только свои строки
    // (OwnerId == sub, не Foreign), gpus null, счётчик queueAhead «перед вами N».
    // Рубильник LocalModelStats:MediaForUsers=false → не-админ получает 404 (как будто функции нет).
    // IComfyStats — ОПЦИОНАЛЬНАЯ зависимость: подсистема images отключаема, а обязательный
    // параметр от неё вне её самой — дефект по ADR-014. Без неё → 200 {configured:false},
    // а не 500. since — unix-мс, фильтрует lastHour (только завершённые новее момента).
    [Authorize]
    [HttpGet("stats/media")]
    public async Task<IActionResult> Media([FromQuery] long? since, CancellationToken ct)
    {
        var comfy = HttpContext.RequestServices.GetService<IComfyStats>();

        // Подсистема images выключена (IComfyStats null) или снимок null → {configured:false}, 200.
        // Gateway при этом отдаётся и здесь: на площадке ComfyUI нет вовсе, а шлюз работает —
        // вкладка «Медиа» обязана показать «стенд на стороне поставщика», не «не подключено».
        var snap = comfy is null ? null : await comfy.GetMediaAsync(ct);
        if (snap is null)
            return Ok(new LocalModelMediaResponse { Configured = false, Scope = IsAdmin ? "all" : "self", Gateway = GatewayMode });

        var myId = UserId;
        var isAdmin = IsAdmin;
        // Рубильник: не-админ без MediaForUsers → 404, как будто функции нет (админ не меняется).
        // fail-closed (ADR-030): не-админ без непустого sub → 404 тоже (та же общая проверка,
        // что и в /history*, через MediaSelfScope).
        if (!isAdmin && (!_mediaOptions.Value.MediaForUsers || !MediaSelfScope.HasOwner(User)))
            return NotFound();

        // fail-closed (ADR-030): не-админ с пустым/пробельным myId — своих строк нет: чужие
        // (Foreign) несут OwnerId "", и совпали бы с пустым myId. Строже gate (IsNullOrEmpty):
        // whitespace myId (" ") проходит gate, но здесь даёт пустые running/queue/lastHour.
        // queueAhead остаётся null (своих задач в очереди нет), gpus null (не-админ).
        if (!isAdmin && string.IsNullOrWhiteSpace(myId))
        {
            return Ok(new LocalModelMediaResponse
            {
                Configured = snap.Configured,
                Scope = "self",
                Gateway = GatewayMode,
                Comfy = new MediaComfyDto
                {
                    Status = snap.Status,
                    DownSince = snap.DownSince?.ToUnixTimeMilliseconds(),
                    Version = snap.Version,
                },
                Slots = new MediaSlotsDto { Used = snap.SlotsUsed, Limit = snap.SlotsLimit },
                Gpus = null,
                LoadedModels = snap.LoadedModels.Count > 0 ? [.. snap.LoadedModels] : null,
                Running = [],
                Queue = [],
                LastHour = [],
                Unsupported = [.. snap.Unsupported],
            });
        }

        // queueAhead — по ПОЛНОЙ очереди ДО фильтра: сколько задач стоит перед первой своей
        // поставленной в очередь задачей; нет своих в очереди → null.
        int? queueAhead = null;
        var myQueuePositions = snap.Queue
            .Select((r, i) => (row: r, position: i + 1))
            .Where(x => x.row.OwnerId == myId && x.row.Foreign is null)
            .Select(x => x.position)
            .ToList();
        if (myQueuePositions.Count > 0)
            queueAhead = myQueuePositions.Min() - 1;

        // gatewayAhead (М2б): из задач, стоящих перед первой своей, — сколько поставлены
        // площадкой (ComfyJobRow.Gateway). Своих в очереди нет (queueAhead null) → 0
        int gatewayAhead = queueAhead is { } ahead && ahead > 0
            ? snap.Queue.Take(ahead).Count(r => r.Gateway)
            : 0;

        // running: админ — все; не-админ — только свои, не Foreign.
        var running = snap.Running
            .Where(r => isAdmin || (r.OwnerId == myId && r.Foreign is null))
            .Select(r => MapRunning(r, myId))
            .ToArray();

        // queue: позиция — в ПОЛНОЙ очереди (не в отфильтрованном списке); не-админ — только свои.
        var queue = snap.Queue
            .Select((r, i) => (row: r, position: i + 1))
            .Where(x => isAdmin || (x.row.OwnerId == myId && x.row.Foreign is null))
            .Select(x => MapQueue(x.row, myId, x.position))
            .ToArray();

        // since — только завершённые новее момента (аналог хвоста в «Текст»);
        // не-админ — только свои (ComfyDoneRow без Foreign: чужие имеют OwnerId "").
        var lastHour = snap.LastHour
            .Where(d => since is null || d.FinishedAt.ToUnixTimeMilliseconds() >= since)
            .Where(d => isAdmin || d.OwnerId == myId)
            .Select(d => MapDone(d, myId))
            .ToArray();

        // gpus — карты узла ComfyUI (маршрут /ccs/stats, шаг 31): для не-админа скрыты (null);
        // подпись «RTX 3090 · медиа» делает фронт. Пустой список → null (узел не сообщает).
        MediaGpuDto[]? gpus = null;
        if (isAdmin && snap.Gpus.Count > 0)
        {
            gpus = snap.Gpus.Select(g => new MediaGpuDto
            {
                Uuid = g.Uuid,
                Index = g.Index,
                Name = g.Name,
                Roles = ["media"],
                UtilPerc = g.UtilPerc,
                MemUsedMb = (long?)g.MemUsedMb,
                MemTotalMb = (long?)g.MemTotalMb,
                TempC = g.TempC,
                PowerW = g.PowerW,
                PowerLimitW = g.PowerLimitW,
            }).ToArray();
        }

        return Ok(new LocalModelMediaResponse
        {
            Configured = snap.Configured,
            Scope = isAdmin ? "all" : "self",
            Gateway = GatewayMode,
            QueueAhead = queueAhead,
            GatewayAhead = gatewayAhead,
            Comfy = new MediaComfyDto
            {
                Status = snap.Status,
                DownSince = snap.DownSince?.ToUnixTimeMilliseconds(),
                Version = snap.Version,
            },
            Slots = new MediaSlotsDto { Used = snap.SlotsUsed, Limit = snap.SlotsLimit },
            // gateway: стенд на стороне поставщика — gpu/загруженные модели свои не перечисляем
            Gpus = GatewayMode ? null : gpus,
            // «Загружено сейчас»: имена моделей с узла; null — узел не сообщает (маршрут не установлен)
            LoadedModels = GatewayMode || snap.LoadedModels.Count == 0 ? null : [.. snap.LoadedModels],
            Running = running,
            Queue = queue,
            LastHour = lastHour,
            Unsupported = [.. snap.Unsupported],
            // Только админ (scope "all"); gateway — «Железо» пустая: стенд у поставщика (ADR-044 §7).
            Hardware = isAdmin && !GatewayMode ? _hardware?.Brief() : null,
        });
    }

    // Прогон (идущий) → DTO. Own — прогон текущего пользователя: sessionId/projectId отдаются,
    // title null (в строке нет названия чата — фронт резолвит по sessionId); чужой —
    // «Чат другого пользователя», id/проект null. OwnerId наружу не уходит.
    // База шага для точки: своя для уровня параллелизма точки, если бэкенд её набрал, иначе общая.
    internal static double? CleanStepFor(LocalModelStatsCurrent current, int? running) =>
        running is { } r && current.CleanStepMsByRunning is { } by && by.TryGetValue(r, out var v) ? v : current.CleanStepMs;

    // Точка кольца → DTO — общая для обоих стендов (main и именованный): t — unix-мс (long),
    // серии кэша и скорости — приращения с прошлой точки (фронт сводит их в интервалы).
    private static HistoryPointDto MapHistoryPoint(LocalModelStatsCurrent current, LocalModelStatsPoint p) => new()
    {
        T = p.Timestamp.ToUnixTimeMilliseconds(),
        GenThroughput = p.GenThroughput,
        Waiting = p.Waiting,
        Running = p.Running,
        KvUsage = p.KvUsage,
        PrefixHits = p.PrefixHits,
        PrefixQueries = p.PrefixQueries,
        RamHits = p.RamHits,
        RamQueries = p.RamQueries,
        Preemptions = p.Preemptions,
        GenTokens = p.GenTokens,
        ItlSeconds = p.ItlSeconds,
        ItlCount = p.ItlCount,
        // База шага декода (мс) для этой точки: по числу потоков в ней (батч-движок:
        // шаг растёт с числом строк, 22.10), иначе общая база стенда (ADR-029, v2.5).
        CleanStepMs = CleanStepFor(current, p.Running),
        PrefillSeconds = p.PrefillSeconds,
        QueueSeconds = p.QueueSeconds,
        PromptTokens = p.PromptTokens,
        ExternalActive = p.ExternalActive,
    };

    private static MediaRunningDto MapRunning(ComfyJobRow r, string? myId)
    {
        var own = r.OwnerId == myId;
        return new MediaRunningDto
        {
            Kind = r.Kind,
            Op = r.Op,
            Heavy = r.Heavy,
            Own = own,
            SessionId = own ? r.SessionId : null,
            ProjectId = own ? r.ProjectId : null,
            Title = own ? null : "Чат другого пользователя",
            Foreign = r.Foreign,
            Steps = r.Steps is { } s ? new MediaStepsDto { Step = s.Step, Total = s.Total, Stage = s.Stage } : null,
            Percent = r.Percent,
            PercentExact = r.PercentExact,
            EtaSeconds = r.EtaSeconds,
            RemainingSeconds = r.RemainingSeconds,
            StartedAt = r.StartedAt?.ToUnixTimeMilliseconds(),
            // М7ф: прогон поставлен медиа-шлюзом площадки — бейдж «Площадка» у строки
            Gateway = r.Gateway,
        };
    }

    // Прогон в очереди → DTO. Position — 1-based позиция в очереди. Анонимизация как в MapRunning.
    private static MediaQueueDto MapQueue(ComfyJobRow r, string? myId, int position)
    {
        var own = r.OwnerId == myId;
        return new MediaQueueDto
        {
            Position = position,
            Kind = r.Kind,
            Op = r.Op,
            Heavy = r.Heavy,
            Own = own,
            SessionId = own ? r.SessionId : null,
            ProjectId = own ? r.ProjectId : null,
            Title = own ? null : "Чат другого пользователя",
            Foreign = r.Foreign,
            EtaSeconds = r.EtaSeconds,
            StartInSeconds = r.StartInSeconds,
            // М7ф: прогон поставлен медиа-шлюзом площадки — бейдж «Площадка» у строки
            Gateway = r.Gateway,
        };
    }

    // Завершённый за последний час прогон → DTO. Own — прогон текущего пользователя.
    private static MediaDoneDto MapDone(ComfyDoneRow d, string? myId) => new()
    {
        Kind = d.Kind,
        Op = d.Op,
        Own = d.OwnerId == myId,
        Outcome = d.Outcome,
        RunSeconds = d.RunSeconds,
        EtaSeconds = d.EtaSeconds,
        FinishedAt = d.FinishedAt.ToUnixTimeMilliseconds(),
    };

    // GpuSample (Llm) → GpuDto (wire): не отдаём внутренний тип Llm наружу.
    private static GpuDto MapGpu(GpuSample s) => new()
    {
        Index = s.Index,
        Name = s.Name,
        UtilPerc = s.Utilization,
        MemUsedMb = s.MemoryUsed,
        MemTotalMb = s.MemoryTotal,
        TempC = s.Temperature,
        PowerW = s.PowerDraw,
        PowerLimitW = s.PowerLimit,
    };

    // Карта узла ComfyUI → GpuDto (та же форма, что у карт хоста): карта Video общая с ComfyUI
    // (разрез v2 §3); подпись «общая с ComfyUI» делает фронт.
    private static GpuDto MapComfyGpu(ComfyGpuInfo g) => new()
    {
        Index = g.Index,
        Name = g.Name,
        UtilPerc = g.UtilPerc,
        MemUsedMb = (long?)g.MemUsedMb,
        MemTotalMb = (long?)g.MemTotalMb,
        TempC = g.TempC,
        PowerW = g.PowerW,
        PowerLimitW = g.PowerLimitW,
    };

    // window: null/пусто → 15m (дефолт); белый список 1m/5m/15m/1h (ровно как в сообщении 400);
    // иное → false (400).
    private static bool TryParseWindow(string? raw, out TimeSpan window)
    {
        window = TimeSpan.Zero;
        if (string.IsNullOrWhiteSpace(raw))
        {
            window = TimeSpan.FromMinutes(15);
            return true;
        }
        switch (raw.Trim())
        {
            case "1m":
                window = TimeSpan.FromMinutes(1);
                return true;
            case "5m":
                window = TimeSpan.FromMinutes(5);
                return true;
            case "15m":
                window = TimeSpan.FromMinutes(15);
                return true;
            case "1h":
                window = TimeSpan.FromHours(1);
                return true;
            default:
                return false;
        }
    }

    // ─── DTO ответа (camelCase на wire через дефолт ASP.NET Core) ─────────────────────

    // Корневой снимок панели «Текст».
    public sealed record LocalModelStatsResponse
    {
        // true — локальный провайдер с секцией Stats найден; false — notConnected.
        public bool Configured { get; init; }

        // Тип движка ("vllm" | "llama-server" | "ollama"); null — не задан.
        public string? Engine { get; init; }

        // Живая идентичность (S2): что стенд реально отдаёт в /v1/models — НЕ заявленный конфиг.
        // Null — стенд не опрошен/неоднозначно/битый ответ; поля не сериализуются.
        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public string? ModelLive { get; init; }

        // Живое окно (max_model_len / engine.max_context); null — не измерено.
        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public int? ContextWindowLive { get; init; }

        // Живая версия/формат движка — только из явно измеренного S1 поля; у замеренного Inkling
        // такого поля нет, поэтому на текущих фикстурах всегда null.
        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public string? EngineLive { get; init; }

        // Расхождение конфига и живого: Model/ContextWindow — true, если живое отличается от
        // id/окна каталога. drift отдаётся только при измеренном live-id; otherwise поля нет.
        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public DriftDto? Drift { get; init; }

        // Подпись движка: Stats:EngineLabel основного стенда или LocalEngines:{имя}:EngineLabel именованного; нет — поля нет
        // в ответе (WhenWritingNull: без подписей ответ побайтно прежний), фронт покажет Engine.
        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public string? EngineLabel { get; init; }

        // Модель стенда: Stats:Model (у именованного — LocalEngines:{имя}:ModelLabel), иначе идентификатор из каталога провайдера; null — неизвестна.
        public string? Model { get; init; }

        // Число карт тензор-параллелизма из секции Stats; null — не задано (фронт покажет число карт).
        public int? TensorParallel { get; init; }

        // Раскладка по картам из Stats:Topology (только основной стенд; у именованного — null) — фронт пишет её
        // вместо «TP=N»; нет — поля нет в ответе, как у EngineLabel.
        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public string? Topology { get; init; }

        // working | busy | down | notConnected.
        public string Status { get; init; } = "notConnected";

        // Момент ПЕРВОГО сбоя (unix-мс, long); null — движок не мёртв.
        public long? DownSince { get; init; }

        public int? Running { get; init; }
        public int? Waiting { get; init; }

        // Прогоны на стенде, не видные как чаты счётчика хода; null — движок не подключён.
        public int? OthersCount { get; init; }

        public SpeedDto Speed { get; init; } = new();

        // Стабильная база шага декода (мс): 10-й перцентиль времени шага (ΔitlSeconds/ΔitlCount)
        // по кольцу точек за час, опубликованный с гистерезисом (ADR-029, v2.5). Одно число на
        // все окна (1 мин / 5 мин / 15 мин / 1 ч) — база не выбирается из окна запроса.
        // null — данных ещё нет (клиент показывает долю «генерирует» без разделения).
        public double? CleanStepMs { get; init; }

        // Блок «Скорость ответа» (фича «Скорость ответа»): окна 5m и 1h по собственному учёту
        // шлюза по этому стенду. Нет сборщика в DI — поля нет вовсе (WhenWritingNull, как у Duty).
        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public AnswerSpeedDto? AnswerSpeed { get; init; }

        public KvDto Kv { get; init; } = new();

        // Видеокарты; null — нет nvidia-smi (блок не показывать).
        public GpuDto[]? Gpus { get; init; }

        // Точки кольца: t, genThroughput, waiting, running.
        public HistoryPointDto[] History { get; init; } = [];

        // Живые чаты дорожки стенда (main — ходы основного провайдера; именованная — ходы провайдеров с её StatsEngine).
        public ChatDto[] Chats { get; init; } = [];

        // Внешний доступ (фича «Ферма → LLM», разрез 29752e2a §4): живые строки площадок
        // дорожки. null — к дорожке не привязан внешний движок, фасад выключен или счётчика
        // нет в DI — поля в ответе нет вовсе (WhenWritingNull: ответ побайтно прежний).
        // Пустой массив Keys — привязано, сейчас никого.
        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public ExternalLoadDto? External { get; init; }

        // Метрики, которых движок не сообщил (отсутствуют в /metrics). Единый словарь сокрытия
        // блоков — ИМЕНА ПОЛЕЙ снимка EngineSnapshot (KvUsagePerc, RamTierPerc, Preemptions,
        // QueueTimeSum, …): по ним фронт прячет блоки «Кэш», «Вытеснения», «Куда уходит время
        // агентов» целиком. Ровно эти имена отдают все источники: основной стенд (vLLM) —
        // канонические имена из VllmMetricsSource.MetricFields (с S3 сырые «vllm:*» не отдаёт),
        // именованные движки (llama-server) — LlamaServerMetricsSource.UnsupportedBlocks,
        // заглушка — NullEngineMetricsSource.UnsupportedBlocks.
        public IReadOnlyList<string> Unsupported { get; init; } = [];

        // Сводка «Железо» для строки-ссылки и точки на вкладке; только админ (у не-админа поля нет).
        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public HardwareBrief? Hardware { get; init; }

        // Блок «Дежурство» — только у стенда именованного движка (B3c). У основного стенда поля
        // нет вовсе (ответ побайтно прежний): WhenWritingNull, как у Hardware.
        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public DutyDto? Duty { get; init; }
    }

    // drift: расхождение живого с заявленным конфигом (S2). Model — живой id не совпал ни с
    // одним id каталога; ContextWindow — живое окно не равно окну каталога модели.
    public sealed record DriftDto
    {
        public bool Model { get; init; }
        public bool ContextWindow { get; init; }
    }

    // Скорость на поток: ток/с, Δсчётчика/Δсуммы времени. GenPerStream/PrefillPerStream —
    // за окно ~60 с (как чувствует отдельный чат). Среднее/пик за окно графика — у графика,
    // не в DTO (дубль убран: пик был из чужой величины — genThroughput суммарно, а среднее — на поток).
    public sealed record SpeedDto
    {
        public double? GenPerStream { get; init; }
        public double? PrefillPerStream { get; init; }
        // «Ускорение угадыванием» (ADR-029, v2.3): Δgeneration_tokens/Δinter_token_latency_count за окно
        // ~60 с — во сколько раз спекулятивный декод ускоряет генерацию против выдачи по одному токену.
        public double? SpeculativeSpeedup { get; init; }
    }

    // «Скорость ответа» (фича «Скорость ответа», контракт — docs/features/llm-answer-speed-spec.md):
    // сквозное определение, как публикуют Artificial Analysis и OpenRouter: Σ выходных токенов ÷
    // Σ ПОЛНОГО времени запросов (от отправки до последнего токена). Отдельно — время до первого
    // токена. Метрики nullable: нет данных — null, не 0.
    public sealed record AnswerSpeedDto
    {
        // Окна: 5m и 1h, в этом порядке.
        public required IReadOnlyList<AnswerSpeedWindowDto> Windows { get; init; }

        // Порог выходных токенов, которым пользовалась медиана скорости (короткие ответы её
        // занижают). Фронт подписывает им число в подсказке.
        public int MinTokensForMedian { get; init; }
    }

    public sealed record AnswerSpeedWindowDto
    {
        // Имя окна: "5m" | "1h".
        public required string Window { get; init; }

        // Сквозная скорость, ток/с.
        public double? EndToEndTps { get; init; }

        // Медиана tokens/duration по запросам от MinTokensForMedian.
        public double? MedianTps { get; init; }

        // Время до первого токена, с.
        public double? MedianTtftSec { get; init; }
        public double? P90TtftSec { get; init; }

        // Число запросов, завершённых в окне.
        public int Requests { get; init; }
    }

    // Блок KV-кэша: доли 0..1 и вытеснения за 15 мин.
    public sealed record KvDto
    {
        public double? UsagePerc { get; init; }
        public double? RamTierPerc { get; init; }
        public double? PrefixHitPerc { get; init; }
        public double? RamTierHitPerc { get; init; }
        public long? Preemptions15m { get; init; }
    }

    // Одна видеокарта хоста (nvidia-smi); числовые поля nullable — [N/A] → null.
    public sealed record GpuDto
    {
        public int Index { get; init; }
        public string Name { get; init; } = "";
        public int? UtilPerc { get; init; }
        public long? MemUsedMb { get; init; }
        public long? MemTotalMb { get; init; }
        public int? TempC { get; init; }
        public double? PowerW { get; init; }
        public double? PowerLimitW { get; init; }
    }

    // Точка кольца истории. T — unix-мс (long): фронт ждёт число (api.ts: t: number).
    // Серии кэша (v2.1): kvUsage — доля 0..1 (максимум по опросам с прошлой точки);
    // prefixHits/prefixQueries/ramHits/ramQueries/preemptions — приращения счётчиков
    // с прошлой точки (фронт сводит в интервалы и считает долю из сумм). null — нет данных.
    // Скорость на поток (вторая линия графика): genTokens/itlSeconds — приращения счётчиков
    // с прошлой точки; фронт сводит в интервалы и делит ΣgenTokens/ΣitlSeconds (ток/с).
    // itlCount — приращение числа шагов декодирования: фронт считает из него время шага,
    // токенов за шаг и агентов в генерации (график «Шаг модели»).
    public sealed record HistoryPointDto
    {
        public long T { get; init; }
        public double? GenThroughput { get; init; }
        public int? Waiting { get; init; }
        public int? Running { get; init; }
        public double? KvUsage { get; init; }
        public long? PrefixHits { get; init; }
        public long? PrefixQueries { get; init; }
        public long? RamHits { get; init; }
        public long? RamQueries { get; init; }
        public long? Preemptions { get; init; }
        public long? GenTokens { get; init; }
        public double? ItlSeconds { get; init; }
        public long? ItlCount { get; init; }
        // База шага декода (мс) — глобальная величина, одинаковая во всех точках
        // (ADR-029, v2.5): клиенту не нужно выбирать базу из интервалов своего окна.
        public double? CleanStepMs { get; init; }
        // Полоса «Куда уходит время агентов» (ADR-029, v2.3): prefill/очередь (сек) и
        // прочитанный промпт (токены) — приращения с прошлой точки; null — нет данных/рестарт.
        public double? PrefillSeconds { get; init; }
        public double? QueueSeconds { get; init; }
        public long? PromptTokens { get; init; }
        // Пик одновременных внешних запросов с прошлой точки (разрез 29752e2a §3):
        // 0 — наблюдали, запросов не было; null — нет данных (нет привязки, фасад выключен
        // или счётчик в дорожку не передавался) — поля в ответе нет (WhenWritingNull:
        // старый бэкенд и «нет данных» для фронта неразличимы, и это осознанно).
        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public int? ExternalActive { get; init; }
    }

    // Блок внешнего доступа (разрез 29752e2a §4): живые строки площадок дорожки.
    // Пустой Keys — дорожка привязана к внешнему движку, но сейчас никого на ней нет.
    public sealed record ExternalLoadDto
    {
        public ExternalKeyLoadDto[] Keys { get; init; } = [];
    }

    // Строка площадки: только имя, которое админ сам дал ключу, и число его запросов.
    // Ни id, ни префикса, ни хеша, ни модели запроса, ни тел (разрез 29752e2a §5).
    public sealed record ExternalKeyLoadDto
    {
        public string Name { get; init; } = "";
        public int Requests { get; init; }
    }

    // Чат на стенде: живой ход на локальном движке. Own — чат текущего пользователя
    // (id/проект/название отдаются); чужой — только «Чат другого пользователя» (id/проект
    // null, ownerId наружу не уходит). Phase — required string (фронт: phase: string);
    // без данных → "unknown".
    public sealed record ChatDto
    {
        public bool Own { get; init; }
        public string? SessionId { get; init; }
        public string? ProjectId { get; init; }
        public string? Title { get; init; }
        public string Phase { get; init; } = "unknown";
        public double? GenTps { get; init; }
    }

    // ─── DTO ответа «Медиа» (вкладка «Медиа», GET /api/local-model/stats/media) ──────

    // Корневой снимок панели «Медиа»: статус ComfyUI + слоты + running/queue/lastHour.
    // Gpus/LoadedModels — данные узла ComfyUI (маршрут /ccs/stats, шаг 31), не хоста.
    public sealed record LocalModelMediaResponse
    {
        // true — подсистема images/ComfyUI настроена; false — стенд выключен (status:disabled).
        public bool Configured { get; init; }

        // Режим поставщика картинок — gateway (ADR-044 §7): медиа считает стенд поставщика,
        // gpus/loadedModels/hardware свои не перечисляются. Фронт по нему показывает
        // «стенд на стороне поставщика», а не «нет данных».
        public bool Gateway { get; init; }

        // Охват (ADR-030, 2026-10-18): "all" — админ (все строки), "self" — не-админ (только свои).
        public string Scope { get; init; } = "all";

        // «Перед вами N»: сколько задач в ПОЛНОЙ очереди стоит перед первой своей поставленной
        // в очередь задачей (позиция — до фильтра); нет своих в очереди → null.
        public int? QueueAhead { get; init; }

        // «Площадка впереди» (М2б): сколько из задач, стоящих перед первой своей, поставлены
        // медиа-шлюзом. Число, без деталей; своих в очереди нет → 0.
        public int GatewayAhead { get; init; }

        public MediaComfyDto Comfy { get; init; } = new();

        public MediaSlotsDto Slots { get; init; } = new();

        // Видеокарта медиа (узел ComfyUI, роль media); null — узел не сообщает (маршрут не установлен).
        public MediaGpuDto[]? Gpus { get; init; }

        // «Загружено сейчас»: имена моделей в памяти узла; null — узел не сообщает.
        public string[]? LoadedModels { get; init; }

        public MediaRunningDto[] Running { get; init; } = [];

        public MediaQueueDto[] Queue { get; init; } = [];

        public MediaDoneDto[] LastHour { get; init; } = [];

        public IReadOnlyList<string> Unsupported { get; init; } = [];

        // Сводка «Железо»: только админ (scope "all"); у не-админа поля нет в ответе.
        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public HardwareBrief? Hardware { get; init; }
    }

    // Блок ComfyUI: статус (working|busy|down|disabled), момент первого сбоя, версия.
    public sealed record MediaComfyDto
    {
        public string Status { get; init; } = "disabled";
        public long? DownSince { get; init; }
        public string? Version { get; init; }
    }

    // Слоты очереди ComfyUI: занято/лимит («N из 4 мест»).
    public sealed record MediaSlotsDto
    {
        public int Used { get; init; }
        public int Limit { get; init; }
    }

    // Видеокарта медиа (ComfyUI): uuid, индекс, имя, роли, утилизация, память, температура, мощность.
    public sealed record MediaGpuDto
    {
        public string Uuid { get; init; } = "";
        public int Index { get; init; }
        public string Name { get; init; } = "";
        public string[] Roles { get; init; } = [];
        public int? UtilPerc { get; init; }
        public long? MemUsedMb { get; init; }
        public long? MemTotalMb { get; init; }
        public int? TempC { get; init; }
        public double? PowerW { get; init; }
        public double? PowerLimitW { get; init; }
        public long? MediaMemMb { get; init; }
    }

    // Прогресс семплера: текущий шаг, всего шагов, текущая стадия.
    public sealed record MediaStepsDto
    {
        public int Step { get; init; }
        public int Total { get; init; }
        public int? Stage { get; init; }
    }

    // Идущий прогон ComfyUI. Own — прогон текущего пользователя (sessionId/projectId отдаются,
    // title null — фронт резолвит по sessionId); чужой — «Чат другого пользователя», id/проект null.
    // OwnerId наружу не уходит. Foreign — чужой источник (instance|transcription|external).
    public sealed record MediaRunningDto
    {
        public string Kind { get; init; } = "";
        public string Op { get; init; } = "";
        public bool Heavy { get; init; }
        public bool Own { get; init; }
        public string? SessionId { get; init; }
        public string? ProjectId { get; init; }
        public string? Title { get; init; }
        public string? Foreign { get; init; }
        public MediaStepsDto? Steps { get; init; }
        public int? Percent { get; init; }
        public bool PercentExact { get; init; }
        public int? EtaSeconds { get; init; }
        public int? RemainingSeconds { get; init; }
        // unix-мс (long) момента начала; null — ещё не стартовал.
        public long? StartedAt { get; init; }
        // М7ф: прогон поставлен медиа-шлюзом площадки (ComfyJobRow.Gateway) — только
        // булево, без ключа и имени установки; фронт рисует бейдж «Площадка»
        public bool Gateway { get; init; }
    }

    // Прогон в очереди ComfyUI. Position — 1-based позиция. Анонимизация как в MediaRunningDto.
    public sealed record MediaQueueDto
    {
        public int Position { get; init; }
        public string Kind { get; init; } = "";
        public string Op { get; init; } = "";
        public bool Heavy { get; init; }
        public bool Own { get; init; }
        public string? SessionId { get; init; }
        public string? ProjectId { get; init; }
        public string? Title { get; init; }
        public string? Foreign { get; init; }
        public int? EtaSeconds { get; init; }
        public int? StartInSeconds { get; init; }
        // М7ф: прогон поставлен медиа-шлюзом площадки (ComfyJobRow.Gateway) — только
        // булево, без ключа и имени установки; фронт рисует бейдж «Площадка»
        public bool Gateway { get; init; }
    }

    // Завершённый за последний час прогон. Outcome — completed|failed|cancelled.
    public sealed record MediaDoneDto
    {
        public string Kind { get; init; } = "";
        public string Op { get; init; } = "";
        public bool Own { get; init; }
        public string Outcome { get; init; } = "";
        public int? RunSeconds { get; init; }
        public int? EtaSeconds { get; init; }
        // unix-мс (long) момента завершения.
        public long FinishedAt { get; init; }
    }

    // ─── DTO второго стенда (B3c): GET /api/local-model/engines и блок duty ───────────

    // Одна строка списка движков для переключателя вкладок (макет §2).
    public sealed record EngineEntryDto
    {
        // Ключ словаря: "main" или имя движка LocalEngines. URL из него не строится никогда.
        public string Name { get; init; } = "";

        // Подпись сегмента переключателя — короткое название модели из конфига («Flash-Next», «Gemma 4»).
        public string Title { get; init; } = "";

        // false — движок известен, но не настроен (нет дорожки статистики): сегмента у него нет.
        public bool Configured { get; init; }
    }

    // Блок «Дежурство» (только у стенда именованного движка). Контракт фронта — LocalModelDuty.
    public sealed record DutyDto
    {
        // null — у движка нет StateUrl: «Дежурство» показывает «арбитр не подключён».
        public ArbiterDto? Arbiter { get; init; }

        // Типичная цепочка: "engine" → "insurance" (если у движка FallbackRoute) → "claude".
        public string[] Chain { get; init; } = [];

        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public AnswersDto? AnswersLastHour { get; init; }

        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public CallNowDto[]? CallsNow { get; init; }
    }

    // Ответ арбитра о дежурстве — из недоверенного /state, разобранный клиентом (B3a: потолки,
    // неизвестное → unknown/null, часы пересчитаны на нашу ось). При reachable:false — поля
    // последнего удачного снимка; до первого успеха — null.
    public sealed record ArbiterDto
    {
        public bool Reachable { get; init; }

        // unix-мс последнего удачного ответа арбитра; null — удачного не было.
        public long? LastSeenAt { get; init; }

        // ready | yielded | starting | waiting-vram | unknown (всё неизвестное — unknown).
        public string? State { get; init; }

        // exclusive | shared; всё прочее — null.
        public string? Mode { get; init; }

        // Секунды до возврата модели; null — пока есть причины или модель уже активна.
        public double? QuietLeftS { get; init; }

        // unix-мс начала периода счётчиков на нашей оси (perесчёт по ts арбитра — B3a).
        public long? SinceAt { get; init; }

        public int? Yields { get; init; }
        public int? Returns { get; init; }
        public double? LastYieldS { get; init; }
        public double? LastReturnS { get; init; }

        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public ReasonDto[]? Reasons { get; init; }

        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public LeaseDto[]? Leases { get; init; }
    }

    // Причина уступки: kind — вид строки ("comfy" | "lease" | "gpu"; без префикса — ""),
    // raw — текст без префикса вида ("gpu" — «pid:командная строка», «comfy» — префикс prompt_id,
    // «lease» — текст причины). Клиент режет строку целиком на входе: «lease:» — до 64,
    // прочие — общим потолком 80.
    public sealed record ReasonDto
    {
        public string Kind { get; init; } = "";
        public string Raw { get; init; } = "";

        // Только для "comfy": вид задания image|video|audio|lora (таблица соответствия одна,
        // на бэкенде, разрез v1 §1); null — не опознан.
        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public string? JobKind { get; init; }

        // Только для "comfy": true — prompt_id в реестре ЭТОГО инстанса ComfyUI (ComfyUI общий
        // у прода и дева). null — неизвестно (шов не различает «нет» и «неоднозначно»).
        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public bool? Known { get; init; }
    }

    // Активная аренда карты: id наружу не отдаётся (его создал анонимный POST /lease).
    public sealed record LeaseDto
    {
        public string Reason { get; init; } = "";
        public double? LeftS { get; init; }
    }

    // Ответы мест за последний час (журнал EngineCallLedger, разрез v2 §4): корзины — звено,
    // которое ответило; missed — цепочка вернула пусто. Нули — не «нет данных»: нет данных —
    // весь блок отсутствует.
    public sealed record AnswersDto
    {
        public int Engine { get; init; }
        public int Insurance { get; init; }
        public int Claude { get; init; }
        public int Missed { get; init; }

        // unix-мс начала окна = max(now − 1 ч, старт процесса): честный знаменатель доли.
        public long SinceAt { get; init; }
    }

    // Вызов места прямо сейчас («кто сейчас на модели» у именованного движка): место —
    // системное действие, без владельца и промпта (строка не кликабельна).
    public sealed record CallNowDto
    {
        // Название места из каталога.
        public string Place { get; init; } = "";

        // Текущее звено: engine | insurance | claude. null — «ждёт в очереди»: вызов уже в
        // журнале, но в цепочку ещё не вошёл (проба готовности или слот допуска). Контракт
        // зафиксирован фронтом (Ф0): именно null, не отсутствие поля и не строка.
        public string? Link { get; init; }

        // Секунды с начала вызова.
        public double? DurationS { get; init; }
    }
}
