using ClaudeHomeServer.Services.Llm;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Единственная точка человеческих формулировок сбоя хода: сырые .NET-тексты и английские
// ответы CLI не должны доезжать до ленты чата (они уходят в Details и в лог сервера).
public class TurnFailureTextTests
{
    // Прод-инцидент: запись в stdin закрывающегося CLI (System.IO.IOException,
    // «Идет закрытие канала.») — новое сообщение пришло, пока предыдущий ход сворачивался
    [Fact]
    public void ЗакрытиеКанала_ПоРусскомуТексту_ЧастнаяФормулировка()
        => TurnFailureText.ForException(new IOException("Идет закрытие канала."))
            .Should().Be(TurnFailureText.PipeClosing);

    [Theory]
    [InlineData("The pipe is being closed.")]
    [InlineData("Broken pipe")]
    [InlineData("Pipe has been ended.")]
    public void ЗакрытиеКанала_ПоАнглийскомуТексту_ЧастнаяФормулировка(string message)
        => TurnFailureText.ForException(new IOException(message))
            .Should().Be(TurnFailureText.PipeClosing);

    // Локаль системы менять нельзя, а текст исключения от неё зависит — код ошибки Windows
    // (ERROR_NO_DATA 232) обязан опознаваться и при незнакомой формулировке
    [Fact]
    public void ЗакрытиеКанала_ПоКодуОшибки_ЧастнаяФормулировка()
    {
        var io = new IOException("konnte nicht geschrieben werden") { HResult = unchecked((int)0x800700E8) };
        TurnFailureText.ForException(io).Should().Be(TurnFailureText.PipeClosing);
    }

    // Исключение приезжает обёрнутым (await по каналу, Task.WhenAll) — разворачиваем
    [Fact]
    public void ЗакрытиеКанала_ВнутриОбёртки_ЧастнаяФормулировка()
    {
        var wrapped = new AggregateException(new InvalidOperationException("wrapper",
            new IOException("Идет закрытие канала.")));
        TurnFailureText.ForException(wrapped).Should().Be(TurnFailureText.PipeClosing);
    }

    // Прод-инцидент 16.08.2026: ObjectDisposedException приехал в ленту сырым текстом
    [Fact]
    public void ОбъектУничтожен_ОбщаяФормулировка()
        => TurnFailureText.ForException(new ObjectDisposedException("System.Threading.CancellationTokenSource"))
            .Should().Be(TurnFailureText.Generic);

    [Fact]
    public void НеопознанноеИсключение_ОбщаяФормулировка()
        => TurnFailureText.ForException(new InvalidOperationException("boom"))
            .Should().Be(TurnFailureText.Generic);

    [Fact]
    public void ФайловыйIo_БезПризнаковКанала_ОбщаяФормулировка()
        => TurnFailureText.ForException(new IOException("The process cannot access the file 'a.txt'"))
            .Should().Be(TurnFailureText.Generic);

    [Fact]
    public void ИсключенияНет_ОбщаяФормулировка()
        => TurnFailureText.ForException(null).Should().Be(TurnFailureText.Generic);

    // Тот самый текст из ленты прода — за ним следовала подмена модели
    [Fact]
    public void Перегрузка529_ТекстПерегрузки()
        => TurnFailureText.ForCliError(
                "API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment. If it persists, check https://status.claude.com")
            .Should().Be(TurnFailureText.Overloaded);

    [Theory]
    [InlineData("overloaded_error")]
    [InlineData("API Error: 500 Internal Server Error")]
    [InlineData("502 Bad Gateway")]
    [InlineData("Service Unavailable")]
    [InlineData("Gateway timeout")]
    public void ОшибкиПровайдера_ТекстПерегрузки(string raw)
        => TurnFailureText.ForCliError(raw).Should().Be(TurnFailureText.Overloaded);

    // Нераспознанное остаётся сырым: вызывающий покажет настоящий текст, а не выдуманный
    [Theory]
    [InlineData("")]
    [InlineData("   ")]
    [InlineData(null)]
    [InlineData("API Error: 400 invalid_request_error")]
    [InlineData("Prompt is too long: 1529 tokens")]
    public void Нераспознанное_Null(string? raw)
        => TurnFailureText.ForCliError(raw).Should().BeNull();

    // 5xx-код в тексте — «перегрузка» только с контекстом кода (API Error:/status/HTTP/(/Error ).
    // Без контекста («line 512», «took 503 ms», «port 500») человек не должен видеть
    // «модель перегружена» на содержательной ошибке — остаётся сырой текст (null).
    [Theory]
    [InlineData("API Error: 529 Overloaded")]
    [InlineData("status 503")]
    [InlineData("HTTP 500")]
    [InlineData("(503)")]
    [InlineData("Error 500: internal")]
    public void Перегрузка5xx_СКонтекстомКода_ФормулировкаПерегрузки(string raw)
        => TurnFailureText.ForCliError(raw).Should().Be(TurnFailureText.Overloaded);

    [Theory]
    [InlineData("line 512")]
    [InlineData("took 503 ms")]
    [InlineData("port 500")]
    public void Цитата5xxБезКонтекста_СыройТекст(string raw)
        => TurnFailureText.ForCliError(raw).Should().BeNull(
            "голое 5xx-число без контекста кода — не перегрузка, человек видит настоящий текст");

    // ===== PromptOverflow: текст для ленты при перерасходе cmdline (задача dc641949) =====

    [Fact]
    public void PromptOverflow_НеПустой_ИмеетДействия()
    {
        // Текст показывается пользователю в ленте. Должен называть проблему (размер промпта)
        // и уводить от ложного "сменить модель" — это ключевая часть лечения: раньше
        // FallbackLlmSessionAdapter.Classify отдавал Unreachable, фолбэк жёг 5 пар впустую,
        // и пользователь видел "ни одна модель не ответила" без указания на причину.
        TurnFailureText.PromptOverflow.Should().NotBeNullOrWhiteSpace();
        TurnFailureText.PromptOverflow.Should().Contain("командной строки",
            "формулировка указывает на размер cmdline — причину, а не на «сменить модель»");
        // FluentAssertions.NotContain(string, StringComparison) в этой версии недоступна —
        // проверяем через прямой Contains + BeFalse, чтобы сохранить регистронезависимость
        // (формулировка может писаться «неизвестно»/«Неизвестно», тест ловит оба).
        TurnFailureText.PromptOverflow.Contains("unknown", StringComparison.OrdinalIgnoreCase)
            .Should().BeFalse("это НЕ про перегрузку провайдера и НЕ про таймаут — формулировка "
                + "должна отличаться от Generic/Overloaded, иначе пользователь снова нажмёт «Отправить»");
        TurnFailureText.PromptOverflow.Contains("попробуйте позже", StringComparison.OrdinalIgnoreCase)
            .Should().BeFalse("тот же риск — таймаут/перегрузка лечатся подменой, тут бесполезны");
    }
    // ADR-016 3.7: --resume без транскрипта там, где идёт ход (у локального проекта — на
    // устройстве). Строка — живой вывод CLI 2.x на отсутствующий разговор: текста в result
    // нет, причина только в errors. Ход обязан упасть с понятной причиной, а не пустым
    [Fact]
    public void ResumeБезТранскрипта_ИзResultErrors_ПонятнаяПричина()
    {
        const string line = "{\"type\":\"result\",\"subtype\":\"error_during_execution\",\"is_error\":true,"
            + "\"num_turns\":0,\"session_id\":\"11111111-2222-3333-4444-555555555555\","
            + "\"errors\":[\"No conversation found with session ID: 11111111-2222-3333-4444-555555555555\"]}";
        using var doc = System.Text.Json.JsonDocument.Parse(line);

        var errors = ClaudeHomeServer.Services.Llm.Claude.ClaudeSession.ResultErrors(doc.RootElement);

        errors.Should().ContainSingle();
        TurnFailureText.ForResultErrors(errors).Should().Be(TurnFailureText.ResumeTranscriptMissing);
    }

    [Fact]
    public void ResultErrors_Нераспознанные_ПоказываютсяКакЕсть()
        => TurnFailureText.ForResultErrors(["Something else went wrong"]).Should().BeNull();

    // «Занято»: причина очереди и причина таймаута — разные тексты, и оба говорят, что делать
    [Fact]
    public void LocalEngineBusy_ТаймаутИПереполнение_РазныеТекстыСПодсказкойЧтоДелать()
    {
        var full = TurnFailureText.LocalEngineBusy(2, LocalTurnRefusal.QueueFull);
        var timeout = TurnFailureText.LocalEngineBusy(2, LocalTurnRefusal.Timeout);

        full.Should().NotBe(timeout);
        full.Should().Contain("очередь ожидания заполнена").And.Contain("повторите");
        timeout.Should().Contain("время ожидания вышло").And.Contain("Повторите");
        timeout.Should().NotContain("заполнена", "очередь могла быть пустой — врать о причине нельзя");
    }

    // Ненаведённый провайдер — текст точки отказа уже человеческий, в ленту идёт как есть
    [Fact]
    public void ПровайдерНеНастроен_ТекстКакЕсть()
        => TurnFailureText.ForException(new ProviderNotConfiguredException(
            "Провайдер «GPT» не настроен: задай LlmProviders:gpt:ApiKey в appsettings.Local.json"))
            .Should().Be("Провайдер «GPT» не настроен: задай LlmProviders:gpt:ApiKey в appsettings.Local.json");

    // ===== Локальный движок не запущен (дефект b11741fb): 502 «Upstream недоступен: Connection
    // refused» шлюза у локального провайдера не называется «Модель перегружена» =====

    // Тот самый текст прода: CLI оборачивает ответ шлюза в «API Error: 502 …». У локального
    // провайдера человек должен видеть «Локальная модель не запущена» с указанием действия
    [Theory]
    [InlineData("API Error: 502 Upstream недоступен: Connection refused")]
    [InlineData("Upstream недоступен: Connection refused (127.0.0.1:18020)")]
    [InlineData("API Error: 502 Upstream недоступен: ECONNREFUSED")]
    public void ЛокальныйПровайдер_502СоединениеОтклонено_ТекстLocalModelDown(string raw)
        => TurnFailureText.ForCliError(raw, providerIsLocal: true).Should().Be(TurnFailureText.LocalModelDown);

    // Тот же текст у ОБЛАЧНОГО провайдера — поведение прежнее (c4): 502-код в тексте → «перегрузка»
    [Fact]
    public void ОблачныйПровайдер_502СоединениеОтклонено_ТекстПерегрузки()
        => TurnFailureText.ForCliError("API Error: 502 Upstream недоступен: Connection refused",
                providerIsLocal: false)
            .Should().Be(TurnFailureText.Overloaded);

    // У локального провайдера соединение-отказ без 5xx-кода и без текста шлюза — не наш
    // маркер: остаётся сырым (нераспознанное показывается как есть, fail-closed)
    [Theory]
    [InlineData("Connection refused (127.0.0.1:18020)")]
    [InlineData("API Error: 400 invalid_request_error")]
    public void ЛокальныйПровайдер_БезМаркеровШлюза_СыройТекст(string raw)
        => TurnFailureText.ForCliError(raw, providerIsLocal: true).Should().BeNull();
}
