namespace ClaudeHomeServer.Tests.Services;

internal static class GlmQuotaSamples
{
    // Обезличенная строка из паспортов прода (ревью 4e42c8d5): Weekly/Monthly — буквально.
    public const string Payload = "[1310][Weekly/Monthly Limit Exhausted. Your limit will reset at <дата>]";
    public const string ProductionError = "API Error: Request rejected (429) · " + Payload;
}
