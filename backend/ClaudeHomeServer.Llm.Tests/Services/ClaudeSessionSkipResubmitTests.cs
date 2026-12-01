using ClaudeHomeServer.Services.Llm.Claude;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// Ре-аттемпт хода фолбэком не должен перепосылать текст в stdin: первый submit новым процессом
// уже durable в .jsonl транскрипта (CLI пишет синхронно с приёмом), и повторный submit создал бы
// второй user-turn того же текста — дубль, видимый модели (инцидент 2026-08-10). Решение вынесено
// в чистую функцию ShouldSkipResubmit — здесь проверяются все её ветки.
public class ClaudeSessionSkipResubmitTests
{
    private const string Text = "Персона-исполнитель завершила делегированную задачу";

    // Основной кейс инцидента: прошлый submit новым процессом (durable), процесс умер без result →
    // ре-аттемпт тем же текстом skip'ает повторный submit (CLI доиграет висящий через --resume).
    [Fact]
    public void Skip_РеаттемптНезавершённогоХода_True()
        => ClaudeSession.ShouldSkipResubmit(Text, Text, lastTurnResolved: false, lastSubmitWasNewProcess: true)
            .Should().BeTrue();

    // Другой текст — новый ход, submit нужен.
    [Fact]
    public void Skip_ДругойТекст_False()
        => ClaudeSession.ShouldSkipResubmit("иная просьба", Text, lastTurnResolved: false, lastSubmitWasNewProcess: true)
            .Should().BeFalse();

    // Предыдущий ход завершён result'ом (success/error) — тот же текст это уже новый ход, а не
    // висящий: submit нужен, иначе зависание (CLI ждёт input после assistant-ответа).
    [Fact]
    public void Skip_ПредыдущийЗавершён_False()
        => ClaudeSession.ShouldSkipResubmit(Text, Text, lastTurnResolved: true, lastSubmitWasNewProcess: true)
            .Should().BeFalse();

    // Same-process submit (TrySubmitTurn) НЕ durable-гарантирован: его DiedEmpty-ретрай новым
    // процессом не должен skip'ать — иначе при отсутствии durable-записи ход зависнет.
    [Fact]
    public void Skip_SameProcessSubmit_False()
        => ClaudeSession.ShouldSkipResubmit(Text, Text, lastTurnResolved: false, lastSubmitWasNewProcess: false)
            .Should().BeFalse();

    // Первый ход сессии — предыдущего submit'а не было (lastText=null, resolved=true по умолчанию).
    [Fact]
    public void Skip_ПервыйХод_False()
        => ClaudeSession.ShouldSkipResubmit(Text, null, lastTurnResolved: true, lastSubmitWasNewProcess: false)
            .Should().BeFalse();

    // --- P4 · Сквозной регресс инварианта «нет второго submit» ---
    // Сценарий живого хвоста: submit новым процессом (durable), процесс умер без result,
    // доживший агент дописал tool_result (type=user, content-массив). Ре-аттемпт обязан
    // остаться одним: durable-доказательство — прежний строковый текст, а tool_result его
    // не отменяет. Формы — образец боевых JSONL-форм, не реальные транскрипты.

    private static string UserTextLine(string text)
        => $$$"""{"type":"user","message":{"role":"user","content":"{{{text}}}"}}""";

    private const string ToolResultLine =
        """{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}""";

    [Fact]
    public void Skip_ПослеСабмитаИТулРезульт_ОдинСабмит()
    {
        // Тот же хвост, что видится при ре-аттемте: текст сабмита, затем служебный tool_result.
        var path = Path.Combine(Path.GetTempPath(), "ccs-skip-resubmit-tests", $"{Guid.NewGuid():N}.jsonl");
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        try
        {
            File.WriteAllLines(path, new[] { UserTextLine(Text), ToolResultLine });
            // Шаг durable-проверки в ClaudeSession.ReadLastTranscriptUserText: сравнение
            // LastUserText с текстом ре-аттемта. Ровно один submit: вердикт skip не меняется.
            var lastUserText = TranscriptProbe.LastUserText(path);
            ClaudeSession.ShouldSkipResubmit(Text, lastUserText, lastTurnResolved: false, lastSubmitWasNewProcess: true)
                .Should().BeTrue("tool_result после сабмита не должен превращаться в повторный submit");
            // Контроль самого доказательства: это именно текст сабмита, а не null от массива.
            lastUserText.Should().Be(Text);
        }
        finally
        {
            try { File.Delete(path); } catch { /* временный файл — не критично */ }
        }
    }
}
