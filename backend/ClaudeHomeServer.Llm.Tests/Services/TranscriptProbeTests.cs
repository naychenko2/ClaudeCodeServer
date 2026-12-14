using ClaudeHomeServer.Services.Llm.Claude;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Проверка durability сабмита по транскрипту (инцидент 16.08.2026): skip-реаттемпт хода
// допустим, только если текст действительно durable в .jsonl — убитый до чтения stdin
// процесс его туда не пишет. LastUserText возвращает последний пользовательский текст —
// строковый content user-записи; служебные tool_result-массивы (отдача инструмента
// дожившим агентом) он пропускает, настоящий пользовательский content-массив даёт null;
// читает блоками от конца до первого подходящего текста или начала файла. Здесь все ветки
// разбора.
public class TranscriptProbeTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "ccs-transcript-probe-tests");

    public TranscriptProbeTests() => Directory.CreateDirectory(_root);

    public void Dispose()
    {
        try { Directory.Delete(_root, recursive: true); } catch { /* временная папка — не критично */ }
    }

    private string WriteTranscript(params string[] lines)
    {
        var path = Path.Combine(_root, $"{Guid.NewGuid():N}.jsonl");
        File.WriteAllLines(path, lines);
        return path;
    }

    private const string AssistantLine =
        """{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"ответ"}]}}""";

    private static string UserLine(string text)
        => $$$"""{"type":"user","message":{"role":"user","content":"{{{text}}}"}}""";

    // Последний user-текст возвращается как есть — совпадение со стартовым текстом хода.
    [Fact]
    public void ПоследнийUserТекст_Возвращается()
    {
        var path = WriteTranscript(AssistantLine, UserLine("Проверь"));
        TranscriptProbe.LastUserText(path).Should().Be("Проверь");
    }

    // Служебные вставки CLI (isMeta — «Continue from where you left off.») — не стартовые
    // тексты ходов: сквозь них виден настоящий последний пользовательский текст.
    [Fact]
    public void МетаUser_Пропускается()
    {
        var meta = """{"type":"user","isMeta":true,"message":{"role":"user","content":"Continue from where you left off."}}""";
        var path = WriteTranscript(UserLine("Ну как"), meta);
        TranscriptProbe.LastUserText(path).Should().Be("Ну как");
    }

    // task-notification CLI вставляет как user-сообщение ПОСЛЕ нашего сабмита (агент фоновых
    // задач дожил) — служебная вставка не отменяет durability: текст хода всё ещё последний.
    [Fact]
    public void ТаскНотификация_ПослеТекста_Пропускается()
    {
        var notif = """{"type":"user","origin":{"kind":"task-notification"},"message":{"role":"user","content":"<task-notification>\n<task-id>x</task-id>\n</task-notification>"}}""";
        var path = WriteTranscript(UserLine("Проверь"), notif);
        TranscriptProbe.LastUserText(path).Should().Be("Проверь");
    }

    // Вложение (content-массив) не сравнить со строкой хода — null (не durable).
    [Fact]
    public void ВложениеМассивом_Null()
    {
        var attach = """{"type":"user","message":{"role":"user","content":[{"type":"image","source":{"type":"base64"}}]}}""";
        var path = WriteTranscript(UserLine("Проверь"), attach);
        TranscriptProbe.LastUserText(path).Should().BeNull();
    }

    // P4 · Инвариант «нет второго submit»: tool_result дожившего агента после сабмита
    // (type=user, content-массив из одних tool_result) — не пользовательский ход и не
    // отменяет durability прежнего текста: ре-аттемпт видит текст хода и skip'ает повтор.
    [Fact]
    public void ТулРезультПослеСабмита_ТекстВозвращается()
    {
        var path = WriteTranscript(UserLine("Проверь"), DeployToolUseLine("Read"), ToolResultLine("t1"));
        TranscriptProbe.LastUserText(path).Should().Be("Проверь");
    }

    // P4 · Смешанный content-массив (пользовательский блок + tool_result) — не отдача
    // инструмента: сравнить со строкой хода нельзя → null, дальше не ищем.
    [Fact]
    public void СмешанныйМассивСТулРезульт_Null()
    {
        var mixed = """{"type":"user","message":{"role":"user","content":[{"type":"text","text":"новая просьба"},{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}""";
        var path = WriteTranscript(UserLine("Проверь"), mixed);
        TranscriptProbe.LastUserText(path).Should().BeNull();
    }

    // P4 · В файле нет пользовательского текста вовсе (assistant и отдачи инструментов) — null.
    [Fact]
    public void НетПользовательскогоТекста_Null()
    {
        var path = WriteTranscript(DeployToolUseLine("Read"), ToolResultLine("t1"), ToolResultLine("t2"));
        TranscriptProbe.LastUserText(path).Should().BeNull();
    }

    // Только assistant-сообщения — user-текста нет.
    [Fact]
    public void БезUserСообщений_Null()
        => TranscriptProbe.LastUserText(WriteTranscript(AssistantLine)).Should().BeNull();

    // Файла нет / путь null — null (вызывающий не skip'ает сабмит).
    [Fact]
    public void ФайлаНет_Null()
    {
        TranscriptProbe.LastUserText(null).Should().BeNull();
        TranscriptProbe.LastUserText(Path.Combine(_root, "missing.jsonl")).Should().BeNull();
    }

    // Обрезанная последняя строка (CLI дописывает файл прямо сейчас) — читается предыдущая
    // целая: JsonException на битой строке не валит разбор.
    [Fact]
    public void ОбрезанныйХвост_БитаяСтрокаПропускается()
    {
        var path = Path.Combine(_root, $"{Guid.NewGuid():N}.jsonl");
        File.WriteAllText(path, AssistantLine + "\n" + UserLine("Ну как") + "\n" + """{"type":"user","message":{"role":"us""");
        TranscriptProbe.LastUserText(path).Should().Be("Ну как");
    }

    // P4 · Потолка последних 256 КиБ нет: его отсутствие — не доказательство отсутствия.
    // Текст раньше последних 256 КиБ находится: проход идёт блоками до начала файла.
    [Fact]
    public void ТекстРаньшеПоследних256КиБ_Находится()
    {
        var filler = string.Concat(Enumerable.Repeat("x", 200));
        var lines = new List<string> { UserLine("Проверь") };
        for (var i = 0; i < 2000; i++)
            lines.Add($$$"""{"type":"assistant","message":{"role":"assistant","content":"{{{filler}}}"}}""");
        var path = WriteTranscript(lines.ToArray());
        new FileInfo(path).Length.Should().BeGreaterThan(300 * 1024, "текст обязан лежать дальше 256 КиБ от конца");
        TranscriptProbe.LastUserText(path).Should().Be("Проверь");
    }

    // P4 · Строка через границу блока (64 КиБ) склеивается и распознаётся: пользовательский
    // текст длиннее блока — его хвост в ближних блоках, начало дальше 256 КиБ от конца.
    [Fact]
    public void СтрокаЧерезГраницуБлока_Склеивается()
    {
        var filler = string.Concat(Enumerable.Repeat("x", 200));
        var lines = new List<string>();
        for (var i = 0; i < 320; i++)
            lines.Add($$$"""{"type":"assistant","message":{"role":"assistant","content":"{{{filler}}}"}}""");
        var longText = string.Concat(Enumerable.Repeat("p", 300_000));
        lines.Add(UserLine(longText));
        var path = WriteTranscript(lines.ToArray());
        var bytes = File.ReadAllBytes(path);
        var len = bytes.LongLength;
        var boundary = len - 64 * 1024;
        var lastNl = Array.FindLastIndex(bytes, b => b == (byte)'\n'); // завершающий перевод строки
        var prevNl = -1; // предыдущий перевод строки — начало последней содержательной строки
        for (var i = lastNl - 1; i >= 0; i--)
            if (bytes[i] == (byte)'\n') { prevNl = i; break; }
        var lineStart = prevNl + 1;
        (lineStart < boundary && boundary < len - 1).Should().BeTrue(
            $"граница блока ({boundary}) обязана попадать внутрь последней строки [{lineStart}, {len})");
        (lineStart < len - 256 * 1024).Should().BeTrue("начало строки обязано быть дальше 256 КиБ от конца");
        TranscriptProbe.LastUserText(path).Should().Be(longText);
    }

    // P4 · Конкурентность: CLI дописывает tool_result во время чтения. Состояние разбора
    // per-call: дописка не рвёт начатый проход, незавершённая хвостовая строка в этом
    // вызове не читается, ошибок ФС наружу не выходит; следующий вызов видит дописанное.
    [Fact]
    public async Task АппендТулРезультВоВремяЧтения_БезИсключения()
    {
        var path = Path.Combine(_root, $"{Guid.NewGuid():N}.jsonl");
        var filler = string.Concat(Enumerable.Repeat("x", 200));
        var lines = new List<string> { UserLine("Проверь") };
        for (var i = 0; i < 2000; i++)
            lines.Add($$$"""{"type":"assistant","message":{"role":"assistant","content":"{{{filler}}}"}}""");
        File.WriteAllLines(path, lines); // хвост после текста — больше 256 КиБ: дописка попадает в середину прохода
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var reader = Task.Run(() => { started.SetResult(); return TranscriptProbe.LastUserText(path); });
        var appends = Task.Run(async () =>
        {
            await started.Task; // дописываем, когда чтение уже идёт
            File.AppendAllText(path, ToolResultLine("t1") + "\n");
            File.AppendAllText(path, """{"type":"user","message":{"role":"us"""); // строка пишется прямо сейчас
        });
        var text = await reader;
        await appends;
        text.Should().Be("Проверь", "одновременная дописка не должна рвать начатый проход");
        // Следующий вызов видит дописанный tool_result: текст хода остаётся последним
        // пользовательским текстом (завершённая строка), незавершённая — по-прежнему не читается.
        TranscriptProbe.LastUserText(path).Should().Be("Проверь");
    }

    // --- LastRecordUuid: точный якорь границы хода для ветвления чата (§4) ---

    private static string UuidLine(string uuid, string parentUuid = "") =>
        $$$"""{"type":"assistant","parentUuid":"{{{parentUuid}}}","uuid":"{{{uuid}}}","message":{"role":"assistant","content":"ответ"}}""";

    // Якорь хода = uuid ПОСЛЕДНЕЙ записи файла, независимо от её типа.
    [Fact]
    public void ПоследнийUuid_Возвращается()
    {
        var path = WriteTranscript(UuidLine("a1"), UserLine("Проверь"), UuidLine("a2", parentUuid: "a1"));
        TranscriptProbe.LastRecordUuid(path).Should().Be("a2");
    }

    // Записи без собственного uuid (служебные строки CLI) пропускаются — берём ближайшую,
    // у которой он есть: якорь обязан указывать на реальную запись файла.
    [Fact]
    public void ЗаписьБезUuid_Пропускается()
    {
        var path = WriteTranscript(UuidLine("a1"), AssistantLine);
        TranscriptProbe.LastRecordUuid(path).Should().Be("a1");
    }

    // Недописанный хвост (kill посреди записи) — битая строка отбрасывается, якорь берётся
    // с последней целой: иначе ветка получила бы якорь, которого в файле нет.
    [Fact]
    public void НедописаннаяПоследняяСтрока_Пропускается()
    {
        var path = Path.Combine(_root, $"{Guid.NewGuid():N}.jsonl");
        File.WriteAllText(path, UuidLine("a1") + "\n" + """{"type":"assistant","uuid":"a""");
        TranscriptProbe.LastRecordUuid(path).Should().Be("a1");
    }

    // Ни одного uuid в файле — null, а не исключение: вызывающий остаётся на текстовом пути.
    [Fact]
    public void БезUuidВовсе_Null()
    {
        var path = WriteTranscript(AssistantLine, UserLine("Проверь"));
        TranscriptProbe.LastRecordUuid(path).Should().BeNull();
    }

    // Несуществующий файл и null-путь — тоже null (fail-open в сторону старого поведения).
    [Fact]
    public void ФайлаНет_UuidNull()
    {
        TranscriptProbe.LastRecordUuid(null).Should().BeNull();
        TranscriptProbe.LastRecordUuid(Path.Combine(_root, "нет-такого.jsonl")).Should().BeNull();
    }

    // Длинный транскрипт: читается только хвост — якорь всё равно находится.
    [Fact]
    public void БольшойФайл_UuidИзХвоста()
    {
        var filler = string.Concat(Enumerable.Repeat("x", 200));
        var lines = new List<string>();
        for (var i = 0; i < 500; i++)
            lines.Add($$$"""{"type":"assistant","uuid":"old-{{{i}}}","message":{"role":"assistant","content":"{{{filler}}}"}}""");
        lines.Add(UuidLine("tail-uuid"));
        var path = WriteTranscript(lines.ToArray());
        TranscriptProbe.LastRecordUuid(path, tailBytes: 64 * 1024).Should().Be("tail-uuid");
    }

    // --- LastToolUseIsDeployOrRollback: петля выкатки (ADR-033 «Исключения v1») ---
    // Ход оборван посреди deploy_start/deploy_rollback: последний tool_use без tool_result.
    // Имена инструментов — как их матчит реализация (deploy_start/deploy_rollback).

    // tool_use deploy_start/deploy_rollback/… в content-массиве assistant-сообщения.
    private static string DeployToolUseLine(string name, string id = "t1")
        => $$$"""{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"{{{id}}}","name":"{{{name}}}","input":{}}]}}""";

    // tool_result в user-сообщении — завершает вызов инструмента (выкатка дошла до конца).
    private static string ToolResultLine(string toolUseId = "t1")
        => $$$"""{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"{{{toolUseId}}}","content":"ok"}]}}""";

    // Последний tool_use — deploy_start без tool_result: ход оборван посреди выкатки.
    [Fact]
    public void DeployStartБезResult_True()
    {
        var path = WriteTranscript(DeployToolUseLine("deploy_start"));
        TranscriptProbe.LastToolUseIsDeployOrRollback(path).Should().BeTrue();
    }

    // Последний tool_use — deploy_rollback без tool_result: тоже оборванная выкатка.
    [Fact]
    public void DeployRollbackБезResult_True()
    {
        var path = WriteTranscript(DeployToolUseLine("deploy_rollback"));
        TranscriptProbe.LastToolUseIsDeployOrRollback(path).Should().BeTrue();
    }

    // Последний tool_use — другой инструмент (Read): петли выкатки нет.
    [Fact]
    public void ДругойИнструмент_False()
    {
        var path = WriteTranscript(DeployToolUseLine("Read"));
        TranscriptProbe.LastToolUseIsDeployOrRollback(path).Should().BeFalse();
    }

    // deploy_start с tool_result после него (и user-message): выкатка дошла до конца.
    [Fact]
    public void DeployStartСResult_False()
    {
        var path = WriteTranscript(
            DeployToolUseLine("deploy_start"),
            ToolResultLine("t1"),
            UserLine("продолжай"));
        TranscriptProbe.LastToolUseIsDeployOrRollback(path).Should().BeFalse();
    }

    // Пустой транскрипт: deploy-записей нет.
    [Fact]
    public void ПустойТранскрипт_False()
    {
        var path = WriteTranscript();
        TranscriptProbe.LastToolUseIsDeployOrRollback(path).Should().BeFalse();
    }

    // --- FindSteerProofIds: batch-проба набора steer-id одним обратным проходом (P1 · durable-формы) ---
    // Точные доказательства: (1) user.uuid=id; (2) attachment queued_command source_uuid=id;
    // (3) queue-operation remove reason=absorbed_mid_turn commandUuid=id.
    // enqueue, remove с другой причиной, assistant, api-request-blob и подстрока без точной
    // структуры — не доказательства. Формы ниже — образец боевых JSONL-форм, не реальные транскрипты.

    private static string UserUuidLine(string uuid)
        => $$$"""{"type":"user","uuid":"{{{uuid}}}","message":{"role":"user","content":"уточнение"}}""";

    private static string QueuedAttachLine(string sourceUuid, string prompt = "уточнение")
        => $$$"""{"type":"attachment","attachment":{"type":"queued_command","prompt":"{{{prompt}}}","source_uuid":"{{{sourceUuid}}}"}}""";

    private static string AbsorbedRemoveLine(string commandUuid)
        => $$$"""{"type":"queue-operation","operation":"remove","reason":"absorbed_mid_turn","commandUuid":"{{{commandUuid}}}"}""";

    private static string EnqueueLine(string commandUuid)
        => $$$"""{"type":"queue-operation","operation":"enqueue","commandUuid":"{{{commandUuid}}}"}""";

    private static string RemoveLine(string commandUuid, string reason)
        => $$$"""{"type":"queue-operation","operation":"remove","reason":"{{{reason}}}","commandUuid":"{{{commandUuid}}}"}""";

    private static string AssistantUuidLine(string uuid)
        => $$$"""{"type":"assistant","uuid":"{{{uuid}}}","message":{"role":"assistant","content":"ответ"}}""";

    private static string ApiRequestBlobLine(string uuid)
        => $$$"""{"type":"api-request-blob","uuid":"{{{uuid}}}","blob":"..."}""";

    private static HashSet<string> Prove(string path, params string[] ids)
        => TranscriptProbe.FindSteerProofIds(path, ids);

    //batch: все три точные формы доказываются за один проход.
    [Fact]
    public void Batch_ТриТочныеФормы_Доказываются()
    {
        var path = WriteTranscript(
            AssistantUuidLine("noise"),
            UserUuidLine("u1"),
            QueuedAttachLine("q1"),
            AbsorbedRemoveLine("r1"));
        Prove(path, "u1", "q1", "r1").Should().BeEquivalentTo("u1", "q1", "r1");
    }

    // --- FindSteerConsumedIds: проба «потреблённых» форм для раннего вердикта на primary
    // result (инцидент 14.12.2026, чат c5b96e2a). Считаются ТОЛЬКО (1) user.uuid и
    // (3) remove absorbed_mid_turn — строку впитал идущий ход, исполнения ждёт нечем.
    // queued-форма (2) НЕ считается: строка только в очереди CLI, исполнение впереди
    // (ход-продолжение) — ранний вердикт по ней потерял бы продолжение. Полная проба
    // (FindSteerProofIds, вердикт окна/tail) формы не теряет.

    [Fact]
    public void Consumed_UserИAbsorbed_Доказываются_QueuedНет()
    {
        var path = WriteTranscript(
            AssistantUuidLine("noise"),
            UserUuidLine("u1"),
            QueuedAttachLine("q1"),
            AbsorbedRemoveLine("r1"));
        // queued-форма не потреблена: строка только в очереди CLI, исполнение впереди
        TranscriptProbe.FindSteerConsumedIds(path, ["u1", "q1", "r1"])
            .Should().BeEquivalentTo("u1", "r1");
        Prove(path, "u1", "q1", "r1").Should().BeEquivalentTo("u1", "q1", "r1");
    }

    [Fact]
    public void Consumed_EnqueueИЧужаяПричинаRemove_НеДоказательство()
    {
        var path = WriteTranscript(EnqueueLine("r1"), RemoveLine("r1", "superseded"));
        TranscriptProbe.FindSteerConsumedIds(path, ["r1"]).Should().BeEmpty();
    }

    [Fact]
    public void Consumed_ФайлаНет_ПустоеМножество()
    {
        TranscriptProbe.FindSteerConsumedIds(null, new[] { "u1" }).Should().BeEmpty();
        TranscriptProbe.FindSteerConsumedIds(
            Path.Combine(_root, "нет-такого.jsonl"), new[] { "u1" }).Should().BeEmpty();
    }

    //batch: enqueue — не доставка (строка поставили в очередь, до модели она не дошла).
    [Fact]
    public void Batch_Enqueue_НеДоказательство()
        => Prove(WriteTranscript(EnqueueLine("r1")), "r1").Should().BeEmpty();

    //batch: remove с другой причиной — не доставка (только absorbed_mid_turn).
    [Fact]
    public void Batch_RemoveСДругойПричиной_НеДоказательство()
    {
        var path = WriteTranscript(RemoveLine("r1", "expired"), RemoveLine("r1", ""));
        Prove(path, "r1").Should().BeEmpty();
    }

    //batch: assistant-запись с этим uuid — не доказательство (форма не user).
    [Fact]
    public void Batch_Assistant_НеДоказательство()
        => Prove(WriteTranscript(AssistantUuidLine("u1")), "u1").Should().BeEmpty();

    //batch: api-request-blob с этим uuid — не доказательство.
    [Fact]
    public void Batch_ApiRequestBlob_НеДоказательство()
        => Prove(WriteTranscript(ApiRequestBlobLine("u1")), "u1").Should().BeEmpty();

    //batch: подстрока без точной структуры — не доказательство: uuid в чужом поле
    // (queued_command в prompt, id в value) не делает строку доказательством.
    [Fact]
    public void Batch_ПодСтрокаБезСтруктуры_НеДоказательство()
    {
        var inPrompt = """{"type":"attachment","attachment":{"type":"queued_command","prompt":"упомянут id-1 в тексте"}}""";
        var inValue = """{"type":"event","value":{"ref":"id-1"}}""";
        Prove(WriteTranscript(inPrompt, inValue), "id-1").Should().BeEmpty();
    }

    //batch: нет файла / null-путь / пустой набор id — пустое множество, без исключения.
    [Fact]
    public void Batch_ФайлаНет_ПустоеМножество()
    {
        TranscriptProbe.FindSteerProofIds(null, new[] { "u1" }).Should().BeEmpty();
        Prove(Path.Combine(_root, "нет-такого.jsonl"), "u1").Should().BeEmpty();
        Prove(WriteTranscript(UserUuidLine("u1"))).Should().BeEmpty();
    }

    //batch: нет потолка 256 КиБ — id раньше последних 256 КиБ находится: проход идёт блоками
    // до начала файла, пока не доказаны все id.
    [Fact]
    public void Batch_IdРаньшеПоследних256КиБ_Находится()
    {
        var filler = string.Concat(Enumerable.Repeat("x", 200));
        var lines = new List<string> { UserUuidLine("old-1") };
        for (var i = 0; i < 2000; i++)
            lines.Add($$$"""{"type":"assistant","uuid":"fill-{{{i}}}","message":{"role":"assistant","content":"{{{filler}}}"}}""");
        var path = WriteTranscript(lines.ToArray());
        new FileInfo(path).Length.Should().BeGreaterThan(300 * 1024, "id обязан лежать дальше 256 КиБ от конца");
        Prove(path, "old-1").Should().BeEquivalentTo("old-1");
    }

    //batch: строка через границу блока (64 КиБ) склеивается и распознаётся: хвост строки
    // в ближних блоках, начало — дальше 256 КиБ от конца. Строка длиннее 256 КиБ: иначе
    // ни граница блока в неё не попадёт, ни потолок старого хвоста её не пропустит.
    [Fact]
    public void Batch_СтрокаЧерезГраницуБлока_Склеивается()
    {
        var filler = string.Concat(Enumerable.Repeat("x", 200));
        var lines = new List<string>();
        for (var i = 0; i < 320; i++)
            lines.Add($$$"""{"type":"assistant","uuid":"fill-{{{i}}}","message":{"role":"assistant","content":"{{{filler}}}"}}""");
        lines.Add(QueuedAttachLine("q-boundary", string.Concat(Enumerable.Repeat("p", 300_000))));
        var path = WriteTranscript(lines.ToArray());
        var bytes = File.ReadAllBytes(path);
        var len = bytes.LongLength;
        var boundary = len - 64 * 1024;
        var lastNl = Array.FindLastIndex(bytes, b => b == (byte)'\n'); // завершающий перевод строки
        var prevNl = -1; // предыдущий перевод строки — начало последней содержательной строки
        for (var i = lastNl - 1; i >= 0; i--)
            if (bytes[i] == (byte)'\n') { prevNl = i; break; }
        var lineStart = prevNl + 1;
        (lineStart < boundary && boundary < len - 1).Should().BeTrue(
            $"граница блока ({boundary}) обязана попадать внутрь последней строки [{lineStart}, {len})");
        (lineStart < len - 256 * 1024).Should().BeTrue("начало строки обязано быть дальше 256 КиБ от конца");
        Prove(path, "q-boundary").Should().BeEquivalentTo("q-boundary");
    }

    //batch: битый хвост (незавершённая последняя строка — CLI дописывает прямо сейчас) не
    // принимается за целую: её id недоказан; целые строки перед ней — доказаны.
    [Fact]
    public void Batch_БитыйХвост_НеДоказывает()
    {
        var path = Path.Combine(_root, $"{Guid.NewGuid():N}.jsonl");
        File.WriteAllText(path, UserUuidLine("u1") + "\n" + """{"type":"user","uuid":"half-1","message":{"role":"us""");
        Prove(path, "u1", "half-1").Should().BeEquivalentTo("u1");
    }

    //batch: битая строка в середине файла пропускается, поиск продолжается до id дальше.
    // Битая строка содержит запрошенный id (усечённая запись) — до парсинга доходит, и всё
    // равно не становится доказательством и не останавливает проход.
    [Fact]
    public void Batch_БитаяСтрокаВсередине_ПоискПродолжается()
    {
        var path = Path.Combine(_root, $"{Guid.NewGuid():N}.jsonl");
        File.WriteAllText(path, QueuedAttachLine("q1") + "\n" + """{"type":"user","uuid":"q1""" + "\n" + UserUuidLine("u2") + "\n");
        Prove(path, "q1", "u2").Should().BeEquivalentTo("q1", "u2");
    }

    //batch: два одновременных прохода по одному path не смешивают результаты — буферы и
    // набор найденного локальны вызову. Заодно: строка, дописанная во время прохода, вправе
    // не попасть в начатый вызов (её увидит следующий).
    [Fact]
    public async Task Batch_ОдновременныеЧтения_НеСмешиваютРезультаты()
    {
        var path = Path.Combine(_root, $"{Guid.NewGuid():N}.jsonl");
        File.AppendAllText(path, UserUuidLine("u1") + "\n");
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var t1 = Task.Run(() => { var r = Prove(path, "u1"); gate.TrySetResult(); return r; });
        var t2 = Task.Run(() => { gate.Task.Wait(TimeSpan.FromSeconds(10)); return Prove(path, "late-1"); });
        (await t1).Should().BeEquivalentTo("u1");
        // дописываем доказательство после начала второго чтения — оно может в него не попасть
        File.AppendAllText(path, UserUuidLine("late-1") + "\n");
        (await t2).Should().NotContain("u1");
        Prove(path, "late-1").Should().BeEquivalentTo("late-1"); // следующий вызов его видит
    }

    // --- Совместимость ContainsUserUuid: та же семантика через общий обратный проход ---

    //ContainsUserUuid: прежняя user-форма по-прежнему доказывается.
    [Fact]
    public void ContainsUserUuid_ТочнаяUserФорма_True()
        => TranscriptProbe.ContainsUserUuid(WriteTranscript(UserUuidLine("u1")), "u1").Should().BeTrue();

    //ContainsUserUuid: чужой uuid и ложные формы (enqueue, assistant, подстрока) — false.
    [Fact]
    public void ContainsUserUuid_ЛожныеФормы_False()
    {
        var path = WriteTranscript(EnqueueLine("x1"), AssistantUuidLine("x2"), """{"type":"event","value":{"ref":"x3"}}""");
        TranscriptProbe.ContainsUserUuid(path, "x1").Should().BeFalse();
        TranscriptProbe.ContainsUserUuid(path, "x2").Should().BeFalse();
        TranscriptProbe.ContainsUserUuid(path, "x3").Should().BeFalse();
        TranscriptProbe.ContainsUserUuid(path, "нет-такого").Should().BeFalse();
    }

    //ContainsUserUuid: окно tailBytes сохранено — id раньше окна не доказывается (в отличие от
    // batch-пробы без потолка).
    [Fact]
    public void ContainsUserUuid_ЗаОкном_False()
    {
        var filler = string.Concat(Enumerable.Repeat("x", 200));
        var lines = new List<string> { UserUuidLine("old-1") };
        for (var i = 0; i < 2000; i++)
            lines.Add($$$"""{"type":"assistant","uuid":"fill-{{{i}}}","message":{"role":"assistant","content":"{{{filler}}}"}}""");
        var path = WriteTranscript(lines.ToArray());
        TranscriptProbe.ContainsUserUuid(path, "old-1", tailBytes: 64 * 1024).Should().BeFalse();
    }
}
