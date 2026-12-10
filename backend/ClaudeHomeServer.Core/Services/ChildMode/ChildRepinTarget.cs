namespace ClaudeHomeServer.Services.ChildMode;

/// <summary>Живой маршрут предмета для перезакрепления его чатов: репетитор, поставщик (ключ записи пула или провайдера), модель
/// и усилие ячейки репетитора (сырое значение шкалы, фича tier-effort; null — ячейка пуста).</summary>
public sealed record ChildRepinTarget(string PersonaId, string ProviderKey, string Model, string? Effort = null);
