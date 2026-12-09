namespace ClaudeHomeServer.Services.Backup;

// Настройки бэкапа — секция «Backup» в appsettings.Local.json. Правятся руками, через UI
// не редактируются: пути машинно-специфичны (у каждого своя облачная папка и свой диск под
// секреты), а хранить их в data/app-settings.json было бы вредно — восстановление уносит
// data целиком и откатило бы вместе с ней настройки собственного бэкапа.
//
// "Backup": {
//   "Enabled": true,
//   "Path": "D:/OneDrive/CCS-backups",     // пусто = {data}/backups
//   "IntervalHours": 24,
//   "SecretsPath": "E:/ccs-secrets",       // пусто = {папка exe}/backups-secrets
//   "Window": "02:00-06:00",               // пусто = в любое время; иначе старт только в окне
//   "TimeZone": "Europe/Moscow"            // пояс окна (IANA); пусто = Europe/Moscow
// }
public class BackupOptions
{
    public bool Enabled { get; init; }
    public string Path { get; init; } = "";
    public int IntervalHours { get; init; } = 24;
    public string SecretsPath { get; init; } = "";
    // Окно старта планового бэкапа в поясе TimeZone; null — без окна (как до 09.12.2026).
    // Полный бэкап — десятки ГБ и 40–60 мин диска: днём он мешает и держит мьютекс, на котором
    // спотыкается выкатка («Бэкап уже выполняется»), а без окна он сползает на час старта сервера.
    public BackupWindow? Window { get; init; }
    public TimeZoneInfo TimeZone { get; init; } = DefaultTimeZone();

    public static BackupOptions From(IConfiguration config)
    {
        var hours = config.GetValue<int?>("Backup:IntervalHours") ?? 24;
        return new BackupOptions
        {
            Enabled = config.GetValue<bool?>("Backup:Enabled") ?? false,
            Path = config["Backup:Path"] ?? "",
            IntervalHours = hours is > 0 and <= 720 ? hours : 24,
            SecretsPath = config["Backup:SecretsPath"] ?? "",
            // Опечатка в окне не должна молча выключить бэкап: негодное окно = без окна
            Window = BackupWindow.TryParse(config["Backup:Window"]),
            TimeZone = ResolveTimeZone(config["Backup:TimeZone"]),
        };
    }

    // Пора ли снимать плановый бэкап. now — местное время процесса (им же пишется
    // LastSuccessAt), nowUtc — для окна в его поясе.
    public bool IsDue(DateTime? lastSuccessAt, DateTime now, DateTimeOffset nowUtc)
    {
        if (!Enabled) return false;
        if (Window is { } window)
        {
            var inZone = TimeZoneInfo.ConvertTime(nowUtc, TimeZone).TimeOfDay;
            if (!window.Contains(inZone)) return false;
            if (lastSuccessAt is null) return true;
            // Интервал мягче на длину окна: иначе бэкап, кончившийся в 03:00, следующей ночью
            // «созрел» бы только к 03:00 и сползал бы каждые сутки, пока не выпал из окна.
            var need = TimeSpan.FromHours(IntervalHours) - window.Length;
            return now - lastSuccessAt.Value >= (need > TimeSpan.Zero ? need : TimeSpan.Zero);
        }
        if (lastSuccessAt is null) return true;
        return now - lastSuccessAt.Value >= TimeSpan.FromHours(IntervalHours);
    }

    private static TimeZoneInfo DefaultTimeZone() => ResolveTimeZone(null);

    private static TimeZoneInfo ResolveTimeZone(string? id)
    {
        foreach (var candidate in new[] { id, "Europe/Moscow", "Russian Standard Time" })
        {
            if (string.IsNullOrWhiteSpace(candidate)) continue;
            try { return TimeZoneInfo.FindSystemTimeZoneById(candidate); }
            catch (Exception ex) when (ex is TimeZoneNotFoundException or InvalidTimeZoneException) { }
        }
        // Без базы поясов — фиксированное МСК (UTC+3, без перехода на летнее время с 2014)
        return TimeZoneInfo.CreateCustomTimeZone("MSK", TimeSpan.FromHours(3), "MSK", "MSK");
    }
}

// Окно «ЧЧ:ММ-ЧЧ:ММ»; конец не входит. Через полночь («23:00-05:00») — допустимо.
public sealed record BackupWindow(TimeSpan Start, TimeSpan End)
{
    public TimeSpan Length => End > Start ? End - Start : End + TimeSpan.FromDays(1) - Start;

    public bool Contains(TimeSpan timeOfDay) =>
        Start < End ? timeOfDay >= Start && timeOfDay < End : timeOfDay >= Start || timeOfDay < End;

    public static BackupWindow? TryParse(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        var parts = value.Split('-', StringSplitOptions.TrimEntries);
        if (parts.Length != 2
            || !TimeSpan.TryParseExact(parts[0], @"hh\:mm", null, out var start)
            || !TimeSpan.TryParseExact(parts[1], @"hh\:mm", null, out var end)
            || start == end || start >= TimeSpan.FromDays(1) || end >= TimeSpan.FromDays(1))
            return null;
        // Тик службы — час: окно короче часа плановый тик может проскочить целиком
        var window = new BackupWindow(start, end);
        return window.Length >= TimeSpan.FromHours(1) ? window : null;
    }
}
