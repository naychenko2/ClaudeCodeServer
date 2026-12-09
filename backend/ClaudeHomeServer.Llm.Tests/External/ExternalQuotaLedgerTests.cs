using System.Text.Json;
using ClaudeHomeServer.Services.Llm.External;
using FluentAssertions;

namespace ClaudeHomeServer.Llm.Tests.External;

// Леджер квоты внешнего фасада (карточка Ф5, разрез a705a20b §2): резерв до апстрима,
// списание факта с возвратом излишка, границы суток/месяца по Europe/Moscow под фейковым
// TimeProvider, атомарность параллельного резерва, переживание сбоя записи и отсечка
// 13 месяцев. Файлы — в temp-каталоге на тест.
public sealed class ExternalQuotaLedgerTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "ccs_quota_" + Guid.NewGuid().ToString("N"));
    private readonly ExternalQuotaLedger _ledger;

    public ExternalQuotaLedgerTests()
    {
        Directory.CreateDirectory(_dir);
        _ledger = new ExternalQuotaLedger(_dir);
    }

    public void Dispose()
    {
        _ledger.Dispose();
        try { Directory.Delete(_dir, true); } catch (IOException) { }
    }

    // Чтение файла расхода: леджер пишет camelCase, как остальные сторы data/.
    private static readonly JsonSerializerOptions ReadOpts = new() { PropertyNameCaseInsensitive = true };

    private static string UsagePath(string dir, string month) =>
        Path.Combine(dir, ExternalKeyStore.DirName, $"usage-{month}.json");

    private static string CurrentMonth() =>
        TimeZoneInfo.ConvertTime(DateTimeOffset.UtcNow, TimeZoneInfo.FindSystemTimeZoneById("Europe/Moscow"))
            .ToString("yyyy-MM");

    // ─── Резерв и списание ───────────────────────────────────────────────────────────

    [Fact]
    public void РезервВлезаетПослеСписанияФакта_ИзлишекВозвращается()
    {
        // Лимит 10: резерв 5 влезает; списание факта 3 — следующий резерв 5 снова влезает
        // (излишек резерва 2 вернулся), потрачено 3.
        var first = _ledger.TryReserve("k1", 5, dailyLimit: 10, monthlyLimit: null);
        first.Admitted.Should().BeTrue();
        _ledger.Settle(first.Reservation, 3, estimated: false);

        var second = _ledger.TryReserve("k1", 5, dailyLimit: 10, monthlyLimit: null);
        second.Admitted.Should().BeTrue("излишек резерва первого запроса возвращён");
        second.Before.DaySpent.Should().Be(3);
    }

    // Дельта R-Ф5, п.2: снятие резерва одноразово. Повторный Cancel после Settle
    // (например, catch фасада, сработавший после сбоя Settle) не должен снимать
    // резерв параллельного запроса: _reserved общий по ключу, не по резерву.
    [Fact]
    public void ПовторноеСнятиеРезерва_НеЗадеваетРезервПараллельногоЗапроса()
    {
        var a = _ledger.TryReserve("k1", 10, dailyLimit: 100, monthlyLimit: null);
        var b = _ledger.TryReserve("k1", 10, dailyLimit: 100, monthlyLimit: null);
        a.Admitted.Should().BeTrue();
        b.Admitted.Should().BeTrue();

        _ledger.Settle(a.Reservation, 5, estimated: false);
        _ledger.Cancel(a.Reservation); // повторное снятие того же резерва — no-op

        // На месте: факт A (5) и резерв B (10). Резерв 95 не влезает: 5 + 10 + 95 > 100.
        // Без одноразовости Cancel(A) снял бы резерв B: 5 + 0 + 95 ≤ 100 — влез бы.
        var probe = _ledger.TryReserve("k1", 95, dailyLimit: 100, monthlyLimit: null);
        probe.Admitted.Should().BeFalse("резерв B не снят повторным Cancel(A)");
    }

    [Fact]
    public void НеВлезаетВСуточныйЛимит_ПричинаDaily()
    {
        var first = _ledger.TryReserve("k1", 8, dailyLimit: 10, monthlyLimit: null);
        var second = _ledger.TryReserve("k1", 8, dailyLimit: 10, monthlyLimit: null);
        second.Admitted.Should().BeFalse();
        second.Reason.Should().Be(QuotaReason.Daily);
        // Отказ не трогает резерв первого запроса.
        var third = _ledger.TryReserve("k1", 2, dailyLimit: 10, monthlyLimit: null);
        third.Admitted.Should().BeTrue();
    }

    [Fact]
    public void НеВлезаетВМесячныйЛимит_ПричинаMonthly()
    {
        var first = _ledger.TryReserve("k1", 8, dailyLimit: null, monthlyLimit: 10);
        var second = _ledger.TryReserve("k1", 8, dailyLimit: null, monthlyLimit: 10);
        second.Admitted.Should().BeFalse();
        second.Reason.Should().Be(QuotaReason.Monthly);
    }

    [Fact]
    public void СписаниеТолькоПрибавляет_УстаревшийОтветНеУменьшаетПотраченное()
    {
        // Резерв 23:00 МСК 9 декабря, списание 00:30 МСК 10 декабря: сутки сменились,
        // пока запрос жил.
        var time = new FakeTimeProvider(new DateTimeOffset(2026, 12, 9, 20, 0, 0, TimeSpan.Zero));
        using var ledger = new ExternalQuotaLedger(_dir, time: time);
        var reservation = ledger.TryReserve("k1", 5, dailyLimit: 100, monthlyLimit: null);
        // Списание падает в период РЕЗЕРВА (9 декабря), новые сутки (10 декабря) не
        // уменьшаются и не растут.
        time.Now = new DateTimeOffset(2026, 12, 9, 21, 30, 0, TimeSpan.Zero);
        ledger.Settle(reservation.Reservation, 7, estimated: false);

        var fresh = ledger.TryReserve("k1", 1, dailyLimit: 100, monthlyLimit: null);
        fresh.Admitted.Should().BeTrue();
        fresh.Before.DaySpent.Should().Be(0, "списание устаревшего ответа не трогает новые сутки");
    }

    [Fact]
    public void НольНеСписываетсяНикогда()
    {
        var reservation = _ledger.TryReserve("k1", 5, dailyLimit: 100, monthlyLimit: null);
        _ledger.Settle(reservation.Reservation, 0, estimated: true);
        var next = _ledger.TryReserve("k1", 1, dailyLimit: 100, monthlyLimit: null);
        next.Before.DaySpent.Should().Be(1, "ноль поднят до единицы: обрыв не должен обходить квоту");
    }

    // ─── Границы Europe/Moscow под фейковым временем ────────────────────────────────

    [Fact]
    public void СбросСутковВПолночьМСК_Атомарен()
    {
        // 23:59:59.9 МСК 9 декабря = 20:59:59.9Z; 00:00:00.1 МСК 10 декабря = 21:00:00.1Z.
        var time = new FakeTimeProvider(new DateTimeOffset(2026, 12, 9, 20, 59, 59, TimeSpan.Zero));
        using var ledger = new ExternalQuotaLedger(_dir, time: time);
        var spent = ledger.TryReserve("k1", 10, dailyLimit: 10, monthlyLimit: null);
        spent.Admitted.Should().BeTrue();
        ledger.Settle(spent.Reservation, 10, estimated: false);

        time.Now = new DateTimeOffset(2026, 12, 9, 20, 59, 59, 900, TimeSpan.Zero); // 23:59:59.9 МСК
        var late = ledger.TryReserve("k1", 1, dailyLimit: 10, monthlyLimit: null);
        late.Admitted.Should().BeFalse("сутки 9 декабря ещё не закончились");

        time.Now = new DateTimeOffset(2026, 12, 9, 21, 0, 0, 100, TimeSpan.Zero); // 00:00:00.1 МСК
        var fresh = ledger.TryReserve("k1", 10, dailyLimit: 10, monthlyLimit: null);
        fresh.Admitted.Should().BeTrue("сутки сменились: spent обнулился");
        fresh.Before.DaySpent.Should().Be(0);
    }

    [Fact]
    public void СбросМесяцаПервогоЧисла()
    {
        var time = new FakeTimeProvider(new DateTimeOffset(2026, 12, 31, 20, 59, 59, TimeSpan.Zero));
        using var ledger = new ExternalQuotaLedger(_dir, time: time);
        var spent = ledger.TryReserve("k1", 10, dailyLimit: null, monthlyLimit: 10);
        spent.Admitted.Should().BeTrue();
        ledger.Settle(spent.Reservation, 10, estimated: false);

        time.Now = new DateTimeOffset(2026, 12, 31, 21, 0, 0, TimeSpan.Zero); // 1 января 00:00 МСК
        var fresh = ledger.TryReserve("k1", 10, dailyLimit: null, monthlyLimit: 10);
        fresh.Admitted.Should().BeTrue("месяц сменился");
        fresh.Before.MonthSpent.Should().Be(0);
    }

    // ─── Конкурентность ──────────────────────────────────────────────────────────────

    [Fact]
    public void ПараллельныйРезервНеПеребегаетЛимит()
    {
        // 50 одновременных резервов по 1 токену при лимите 10: ровно 10 допущено.
        var checks = new QuotaCheck[50];
        Parallel.For(0, 50, i =>
            checks[i] = _ledger.TryReserve("k1", 1, dailyLimit: 10, monthlyLimit: null));
        checks.Count(c => c.Admitted).Should().Be(10);
    }

    // ─── Диск ────────────────────────────────────────────────────────────────────────

    [Fact]
    public void СбойЗаписиНеТеряетСчётчикVPamятиИПовторяется()
    {
        if (!OperatingSystem.IsLinux()) return; // chmod-инъекция — только POSIX
        var reservation = _ledger.TryReserve("k1", 5, dailyLimit: 100, monthlyLimit: null);
        _ledger.Settle(reservation.Reservation, 4, estimated: false);

        // Каталог расхода делаем read-only: запись сорвётся, счётчик в памяти останется.
        var usageDir = Path.Combine(_dir, ExternalKeyStore.DirName);
        Directory.CreateDirectory(usageDir);
        File.SetUnixFileMode(usageDir, UnixFileMode.UserRead | UnixFileMode.UserExecute);
        try
        {
            _ledger.Flush(); // не бросает: сбой гасится и логируется
            var next = _ledger.TryReserve("k1", 1, dailyLimit: 100, monthlyLimit: null);
            next.Before.DaySpent.Should().Be(4, "сбой записи не теряет счётчик в памяти");
        }
        finally
        {
            File.SetUnixFileMode(usageDir,
                UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        }

        _ledger.Flush(); // повтор на следующем такте — файл появился
        var text = File.ReadAllText(UsagePath(_dir, CurrentMonth()));
        // Файл пишется camelCase (опции леджера) — читаем регистронезависимо, как стор.
        var file = JsonSerializer.Deserialize<ExternalUsageFile>(text, ReadOpts);
        file!.Keys.Should().ContainKey("k1", "содержимое файла: {0}", text);
        file.Keys["k1"].MonthTokens.Should().Be(4);
    }

    [Fact]
    public async Task СписаниеВОкнеFlush_ДоезжаетДоСледующегоFlush()
    {
        // Гонка из ревью R-Ф5: окно между сериализацией месяца под замком и
        // _dirty.Remove после Save. Settle, пришедший в это окно, обязан оставить
        // месяц в _dirty — иначе свежие данные вне файла доедут только при
        // следующем Settle того же месяца. Окно расширяется огромным словарём Days:
        // запись 100k записей занимает десятки миллисекунд, три щупа с интервалом
        // 15 мс попадают в него с запасом. С исправлением тест зелёный при любом
        // раскладе щупов (раньше сериализации — данные в снапшоте; позже — месяц
        // остаётся dirty); без проверки Dirty после Save он краснеет: щупы,
        // пришедшие в окно записи, выметаются из _dirty и на диск не доезжают.
        var time = new FakeTimeProvider(new DateTimeOffset(2026, 1, 15, 12, 0, 0, TimeSpan.Zero));
        using var ledger = new ExternalQuotaLedger(_dir, time: time);
        for (var i = 0; i < 100_000; i++)
            ledger.Settle(new QuotaReservation("k1", 1, $"d{i}", "2026-01"), 1, estimated: false);

        var flush = Task.Run(ledger.Flush);
        for (var i = 0; i < 3; i++)
        {
            await Task.Delay(15);
            ledger.Settle(new QuotaReservation("k1", 1, $"probe{i}", "2026-01"), 1, estimated: false);
        }
        await flush;
        ledger.Flush(); // повторный такт: с гонкой месяц уже не в _dirty — Flush — no-op

        var file = JsonSerializer.Deserialize<ExternalUsageFile>(
            File.ReadAllText(UsagePath(_dir, "2026-01")), ReadOpts);
        file!.Keys["k1"].Days.Should().ContainKey("probe0",
            "списание, пришедшее в окно записи, доезжает до диска не позже следующего Flush");
        file.Keys["k1"].Days.Should().ContainKey("probe1");
        file.Keys["k1"].Days.Should().ContainKey("probe2");
    }

    [Fact]
    public void ХранимТринадцатьМесяцев_СтарыеФайлыУдаляются()
    {
        var old = CurrentMonthShifted(-14);
        var usageDir = Path.Combine(_dir, ExternalKeyStore.DirName);
        Directory.CreateDirectory(usageDir);
        File.WriteAllText(UsagePath(_dir, old), """{"keys":{}}""");

        var reservation = _ledger.TryReserve("k1", 1, dailyLimit: 100, monthlyLimit: null);
        _ledger.Settle(reservation.Reservation, 1, estimated: false);
        _ledger.Flush();

        File.Exists(UsagePath(_dir, old)).Should().BeFalse("файл старше 13 месяцев удалён");
        File.Exists(UsagePath(_dir, CurrentMonth())).Should().BeTrue();
    }

    private static string CurrentMonthShifted(int delta)
    {
        var moscow = TimeZoneInfo.ConvertTime(DateTimeOffset.UtcNow,
            TimeZoneInfo.FindSystemTimeZoneById("Europe/Moscow"));
        var total = moscow.Year * 12 + moscow.Month - 1 + delta;
        return $"{total / 12:0000}-{total % 12 + 1:00}";
    }

    // Фейковое время леджера: GetUtcNow под тестом, фон (Task.Delay) — реальный.
    private sealed class FakeTimeProvider(DateTimeOffset now) : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = now;
        public override DateTimeOffset GetUtcNow() => Now;
    }
}