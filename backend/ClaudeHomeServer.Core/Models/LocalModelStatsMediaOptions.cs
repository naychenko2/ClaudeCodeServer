namespace ClaudeHomeServer.Models;

// Рубильник «медиа-панель для обычных пользователей» (ADR-030, изменение правила приватности
// 2026-10-18): секция LocalModelStats, ключ MediaForUsers, по умолчанию true.
// false — не-админ получает 404 на /stats/media и /history, как будто функции нет (админ не
// меняется). Читается ОДНОЙ точкой: связывание секции в Program.cs, не инлайн config.GetValue
// в контроллерах.
public class LocalModelStatsMediaOptions
{
    public const string Section = "LocalModelStats";

    // true (по умолчанию) — не-админ видит вкладку «Медиа» со своими генерациями;
    // false — не-админ получает 404, как будто функции нет.
    public bool MediaForUsers { get; set; } = true;

    // true (по умолчанию) — админ видит чужой контент, как раньше; false (площадка, ADR-043 §7) —
    // админ видит строки чужих владельцев (кто, когда, что, исход), но без промпта, превью и
    // файла: история маскирует промпт/параметры чужих строк, /file чужой записи → 404.
    // Пользовательский флаг local-model-stats здесь не годится — админ включит его себе сам.
    public bool AdminForeignContent { get; set; } = true;
}
