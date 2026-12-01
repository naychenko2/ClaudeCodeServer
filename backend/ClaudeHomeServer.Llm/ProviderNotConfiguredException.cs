namespace ClaudeHomeServer.Services.Llm;

/// <summary>
/// Провайдер модели не настроен: пустой <c>LlmProviders:{Key}:ApiKey</c> даёт
/// Enabled=false, ход на этой паре невозможен. Наследует InvalidOperationException —
/// REST-путь создания чата продолжает возвращать настоящий текст (контроллер ловит
/// базовый тип), а приём хода отличает отказ «не настроен» от прочих сбоев по типу
/// (TurnIntake.EnsureProcessOrRefuseAsync: обычный InvalidOperationException хаб
/// показывает общим сбоем, и настоящий текст терялся).
/// Message — текст для человека: какому провайдеру не хватает какого ключа.
/// </summary>
public sealed class ProviderNotConfiguredException(string message) : InvalidOperationException(message)
{
}
