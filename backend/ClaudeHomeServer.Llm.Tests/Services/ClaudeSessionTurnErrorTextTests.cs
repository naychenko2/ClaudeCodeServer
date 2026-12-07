using System.Diagnostics;
using System.Reflection;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Claude;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Технические тексты сбоя не должны попадать в ленту чата: наружу идёт формулировка из
// TurnFailureText, сырой текст (ответ CLI, ex.Message) — под «Подробностями» и в логе.
// Здесь — две точки ClaudeSession: ветка is_error из result CLI (white-box через
// ProcessLineAsync, как в ClaudeSessionEmptyResultSwallowTests) и текст catch'а хода.
public class ClaudeSessionTurnErrorTextTests : IDisposable
{
    private static readonly Type CliRunType =
        typeof(ClaudeSession).GetNestedType("CliRun", BindingFlags.NonPublic)!;

    private static readonly MethodInfo ProcessLineAsyncMethod =
        typeof(ClaudeSession).GetMethod("ProcessLineAsync", BindingFlags.NonPublic | BindingFlags.Instance)!;

    private readonly List<Process> _fakeProcesses = [];

    public void Dispose()
    {
        foreach (var p in _fakeProcesses) ProcessTestCleanup.SafeDispose(p); // Process.Close гонится с уборкой сессии
    }

    private object NewRun()
    {
        var run = Activator.CreateInstance(CliRunType, nonPublic: true)!;
        var process = new Process();
        _fakeProcesses.Add(process);
        CliRunType.GetProperty("Process")!.SetValue(run, process);
        CliRunType.GetProperty("Signature")!.SetValue(run, "test");
        return run;
    }

    private static (ClaudeSession Session, List<ServerMessage> Sent) NewClaudeSession(
        LlmProviderRegistry? providers = null, string? model = null)
    {
        var sent = new List<ServerMessage>();
        var context = new LlmSessionContext(
            RootPath: Path.GetTempPath(),
            OnMessage: msg => { lock (sent) sent.Add(msg); return Task.CompletedTask; },
            RawSystemPrompt: null, BuiltInSystemPrompt: ClaudeHomeServer.Services.ProjectManager.BuiltInSystemPrompt,
            PermissionRules: null,
            TasksMcp: null);
        return (new ClaudeSession(new Session { Model = model }, context, providers: providers), sent);
    }

    private static async Task DriveLine(ClaudeSession session, object run, string line)
    {
        var task = (Task)ProcessLineAsyncMethod.Invoke(session, [run, line])!;
        await task;
    }

    // Ровно текст перегрузки из прода: CLI отдаёт subtype=success + is_error=true.
    private const string OverloadedRaw =
        "API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment.";

    private static string ResultLine(string raw) =>
        """{"type":"result","subtype":"success","duration_ms":1200,"num_turns":1,"is_error":true,"result":"""
        + JsonSerializer.Serialize(raw)
        + ""","usage":{"input_tokens":2,"output_tokens":5,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}""";

    // Перегрузка провайдера: человеку — русский текст, английский ответ CLI — в Details.
    [Fact]
    public async Task Перегрузка_ЧеловеческийТекстСыройВDetails()
    {
        var (session, sent) = NewClaudeSession();
        var run = NewRun();

        await DriveLine(session, run, ResultLine(OverloadedRaw));

        ErrorMessage error;
        lock (sent) error = sent.OfType<ErrorMessage>().Should().ContainSingle().Subject;
        error.Text.Should().Be(TurnFailureText.Overloaded);
        error.Details.Should().Be(OverloadedRaw);
        error.ExpectResultFollows.Should().BeTrue("следом идёт ResultMessage того же хода");
    }

    // Отказ локального движка (текст шлюза на мёртвой локали «API Error: 502 Upstream
    // недоступен: Connection refused»): шов ClaudeSession — модель хода резолвится в
    // IsLocal-провайдер реестра, ForCliError получает providerIsLocal=true, и человек
    // читает «Локальная модель не запущена», а не «Модель перегружена» (дефект b11741fb,
    // ревью R-b11741fb: до этого теста мутация providerIsLocal=false была незаметна).
    [Fact]
    public async Task ЛокальныйПровайдер_ОтказДвижка_ТекстLocalModelDown()
    {
        const string localModelId = "qwen3.8-27b";
        var providers = new LlmProviderRegistry(Helpers.TestConfig.Build(new Dictionary<string, string?>
        {
            ["LlmProviders:local-qwen:AnthropicBaseUrl"] = "http://127.0.0.1:18020",
            ["LlmProviders:local-qwen:IsLocal"] = "true",
            ["LlmProviders:local-qwen:Models:0:Id"] = localModelId,
        }));
        var (session, sent) = NewClaudeSession(providers: providers, model: localModelId);
        var run = NewRun();
        const string raw = "API Error: 502 Upstream недоступен: Connection refused";

        await DriveLine(session, run, ResultLine(raw));

        ErrorMessage error;
        lock (sent) error = sent.OfType<ErrorMessage>().Should().ContainSingle().Subject;
        error.Text.Should().Be(TurnFailureText.LocalModelDown);
        error.Details.Should().Be(raw, "сырой текст — под подробностями, наружу честная формулировка");
    }

    // Нераспознанный текст ошибки виден как есть — иначе диагностика ослепнет.
    [Fact]
    public async Task НераспознаннаяОшибка_СыройТекстБезDetails()
    {
        var (session, sent) = NewClaudeSession();
        var run = NewRun();
        const string raw = "Credit balance is too low";

        await DriveLine(session, run, ResultLine(raw));

        ErrorMessage error;
        lock (sent) error = sent.OfType<ErrorMessage>().Should().ContainSingle().Subject;
        error.Text.Should().Be(raw);
        error.Details.Should().BeNull("дублировать тот же текст в подробностях незачем");
    }

    // Успешный result без is_error ошибку в ленту не порождает.
    [Fact]
    public async Task УспешныйResult_БезОшибкиВЛенте()
    {
        var (session, sent) = NewClaudeSession();
        var run = NewRun();

        await DriveLine(session, run,
            """{"type":"result","subtype":"success","duration_ms":1200,"num_turns":1,"usage":{"input_tokens":2,"output_tokens":5,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}""");

        lock (sent) sent.OfType<ErrorMessage>().Should().BeEmpty();
    }

    // Текст catch'а хода (QueueTurnAsync): запись в stdin закрывающегося CLI — частная
    // формулировка, любое другое исключение — общая. Сам ex.Message уходит в Details.
    [Fact]
    public void ИсключениеХода_ЗакрытиеКанала_ЧастнаяФормулировка()
        => TurnFailureText.ForException(new IOException("Идет закрытие канала."))
            .Should().Be(TurnFailureText.PipeClosing);

    [Fact]
    public void ИсключениеХода_Произвольное_ОбщаяФормулировка()
        => TurnFailureText.ForException(new InvalidOperationException("Collection was modified"))
            .Should().Be(TurnFailureText.Generic);
}
