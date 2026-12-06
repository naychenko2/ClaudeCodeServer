namespace ClaudeHomeServer.Models;

// Настройки авто-возобновления ходов после рестарта сервера (ADR-033) —
// секция «TurnAutoResume» в appsettings.json. Дефолты: MaxPerBoot=40, WarmupSeconds=15,
// GapSeconds=5. Переопределяются в appsettings.Local.json.
public class TurnAutoResumeOptions
{
    public const string Section = "TurnAutoResume";

    // Потолок кандидатов на возобновление за один старт сервера. 40, а не 10 (06.12.2026):
    // возобновление возвращает ту же нагрузку, что шла до рестарта, а 10 при 20–30 живых
    // чатах дважды за день оставило половину из них стоять (ADR-033, дополнение 06.12).
    public int MaxPerBoot { get; set; } = 40;

    // Пауза прогрева (сек) после ApplicationStarted перед первой отправкой.
    public int WarmupSeconds { get; set; } = 15;

    // Пауза (сек) между сессиями при последовательной отправке.
    public int GapSeconds { get; set; } = 5;
}
