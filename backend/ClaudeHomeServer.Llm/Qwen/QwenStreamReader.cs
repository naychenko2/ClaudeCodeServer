using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;

namespace ClaudeHomeServer.Services.Llm.Qwen;

// =================================================================================================
// Ридер потока событий Qwen Code (фича «Сменные харнессы CCS», шаг H3A; эпик c4946503).
//
// Проводной протокол — NDJSON, формат тега @qwen-code/qwen-code v0.29.10 (сверено по
// исходникам тега: packages/harness/core/src/protocol/wire/messages.ts — типы SDKMessage,
// packages/harness/cli/src/headless/streamJsonOutput.ts — проекция вывода, headless.md — флаги):
//
//   system/init            — снимок сессии (session_id, model, cwd, tools, mcp_servers, …)
//   stream_event           — частичные кадры Anthropic-потока (message_start, content_block_*,
//                            message_delta, message_stop) при --include-partial-messages
//                            (см. также проекцию вывода streamJsonOutput.ts тега)
//   assistant              — полный блок ответа модели (text/thinking/redacted_thinking/tool_use)
//   user                   — tool_result-блоки либо эхо входной строки (isReplay)
//   result                 — терминал хода (subtype success | error_*, usage, errors, denials)
//   system/api_retry, system/permission_denied, system/compact_boundary, system/status, …
//
// Сырые кадры из реализации НЕ выходят (контракт H2C, ILlmSessionAdapter.cs:50-53): ридер
// переводит строки в типизированные QwenFrame, диспетчер QwenSession транслирует их в штатные
// ServerMessage через LlmSessionContext.OnMessage. internal — как и весь протокол движка.
//
// Инвариант «один текст на дельту и полный блок»: text-блоки полного assistant-кадра ридер
// помечает как уже доставленные дельтами — дублей не возникает (семантика ClaudeSession:
// HandleStreamEventAsync льёт дельты, HandleAssistantToolsAsync НЕ повторяет текст).
// =================================================================================================

// Типизированный кадр выходного потока qwen-code. Дискриминатор — тип записи (QwenFrame.Init и
// т.д.); сырой JSON в кадровую систему не тащится, кроме SystemNotice (редкие system-подтипы,
// которым в H3A нет штатного ServerMessage-соответствия — диспетчер их логирует).
internal abstract record QwenFrame
{
    // system/init: снимок сессии движка. SessionId — родной ID (в стор его закрепит H2D,
    // сюда приходит готовым из привязки; адаптер только читает/дописывает in-memory).
    internal sealed record Init(
        string SessionId,
        string? Model,
        string? Cwd,
        string? PermissionMode,
        IReadOnlyList<string> Tools,
        IReadOnlyList<(string Name, string Status)> McpServers,
        string? ProtocolVersion) : QwenFrame;

    // Дельты частичного потока (stream_event/content_block_delta). ParentToolUseId —
    // сообщения сабагента: в основную ленту не идут (так же, как у эталона ClaudeSession:
    // HandleStreamEventAsync выходит по parent_tool_use_id).
    internal sealed record TextDelta(string Text, string? ParentToolUseId) : QwenFrame;
    internal sealed record ThinkingDelta(string Text, string? ParentToolUseId) : QwenFrame;

    // Дельта входного JSON вызова инструмента: индекс блока в потоке → ID инструмента и
    // НАКОПЛЕННЫЙ partial_json (та же семантика, что у _toolStream в ClaudeSession:
    // карточка показывается по id, фронт дорисовывает вход по мере накопления).
    internal sealed record ToolInputDelta(int BlockIndex, string ToolUseId, string PartialJson) : QwenFrame;

    // Начало блока tool_use (stream_event/content_block_start): карточка инструмента сразу,
    // не дожидаясь полного assistant-кадра.
    internal sealed record ToolUseStart(int BlockIndex, string Id, string Name, string? ParentToolUseId) : QwenFrame;

    // Конец блока (освобождение slot'а индекс→id в ридере).
    internal sealed record BlockStop(int BlockIndex) : QwenFrame;

    // Usage-кадры: message_start/message_delta частичного потока и usage полного
    // assistant-кадра. Source — откуда (диагностика/трекинг контекста), ParentToolUseId —
    // контекст сабагента НЕ смешивается с основным (как TrackContextTokens у эталона).
    internal sealed record UsageFrame(
        string Source,
        int? InputTokens,
        int? OutputTokens,
        int? CacheReadTokens,
        int? CacheCreationTokens,
        string? Model,
        string? ParentToolUseId) : QwenFrame;

    // Полный блок assistant: content-блоки (text уже доставлен дельтами — диспетчер их
    // пропускает; tool_use — карточка с ПОЛНЫМ входом; redacted_thinking — плашка),
    // stop_reason (max_tokens → усечено), usage сообщения.
    internal sealed record Assistant(
        IReadOnlyList<AssistantBlock> Blocks,
        string? StopReason,
        string? ParentToolUseId,
        UsageFrame? MessageUsage,
        string? Model) : QwenFrame;

    // Результат(ы) инструмента из user-кадра (блоки tool_result). Пачка — в одной user-строке
    // может прийти несколько результатов (параллельные вызовы).
    internal sealed record ToolResults(IReadOnlyList<ToolResultItem> Items) : QwenFrame;
    internal sealed record ToolResultItem(string ToolUseId, string Content, bool IsError);

    // Эхо входной строки (--replay-user-messages, isReplay + uuid): «CLI взялся за строку».
    // Корреляция result с ходом — H3B (у эталона это PendingEchoUuid/SkipResults); в H3A
    // кадр только логируется, терминал хода не двигает.
    internal sealed record Replay(string Uuid) : QwenFrame;

    // Терминал хода (result): subtype (success | error_during_execution | error_max_turns |
    // error_max_budget_usd | error_max_structured_output_retries), is_error, длительности,
    // ходы, usage, стоимость, отказы, текст результата или список ошибок.
    internal sealed record Result(
        string Subtype,
        bool IsError,
        long DurationMs,
        long? DurationApiMs,
        int NumTurns,
        string? ResultText,
        IReadOnlyList<string> Errors,
        Protocol.UsageInfo? Usage,
        double? TotalCostUsd,
        string? StopReason,
        IReadOnlyList<string> PermissionDenials) : QwenFrame;

    // Ошибка запроса с повтором (system/api_retry): попытка, потолок, задержка, статус, текст.
    internal sealed record ApiRetry(int Attempt, int MaxRetries, long RetryDelayMs, int? ErrorStatus, string? Error) : QwenFrame;

    // Отказ в праве (system/permission_denied): инструмент и id вызова. В текущей конфигурации
    // запуска это ВНУТРЕННЕЕ решение движка (правила/режим/гарды — ExternalUse-запрос человеку
    // не шлётся): кадр информационный, модель продолжает ход, терминалом не является.
    internal sealed record PermissionDeniedFrame(string ToolName, string ToolUseId, string Message) : QwenFrame;

    // ─── Control-протокол (H3B; wire: utils/controlProtocol.ts тега v0.29.10) ─────────────────
    // Запрос CLI хосту (stdout): {type:"control_request", request_id, request:{subtype,…}}.
    // В headless-конфигурации CCS единственный возможный subtype — can_use_tool
    // (controlStream.ts: канал stdio-прав; с --input-format stream-json несовместим —
    // headlessSession.ts:274-282, поэтому в текущей конфигурации кадры не приходят:
    // механизм отложен, а не запрещён). InputJson — сырой JSON входа инструмента (строкой:
    // владение JsonElement-клоном ридер не тащит — принцип файла).
    internal sealed record ControlRequest(
        string RequestId,
        string? Subtype,
        string ToolName,
        string ToolUseId,
        string? InputJson,
        string? AgentId,
        string? PermissionKind) : QwenFrame;

    // Отзыв запроса (stdout или stdin): CLI снял ожидание (abort хода/сессии).
    internal sealed record ControlCancel(string RequestId) : QwenFrame;

    // Пульс живости (keep_alive): не событие, молча пропускается диспетчером.
    internal sealed record KeepAlive : QwenFrame;

    // Сжатие контекста: system/compact_boundary (wire: compact_metadata{trigger,pre_tokens,
    // preserved_segment}) и system/status (прогресс компакции). Поля разобраны в ридере —
    // диспетчеру не нужен сырой корень (владение JsonElement-клоном было бы мусором).
    internal sealed record CompactBoundary(string Trigger, int? PreTokens, int? PostTokens) : QwenFrame;
    internal sealed record CompactStatus(string? Status, string? CompactResult, string? CompactError) : QwenFrame;

    // Прочие system-подтипы (task_started/progress/notification, background_tasks_changed,
    // hook_*, session_state_changed, session_title_changed, artifacts_update,
    // elicitation_complete, local_command_output…): subtype для лога — операций H3A к ним нет.
    internal sealed record SystemNotice(string Subtype) : QwenFrame;

    // Целая JSON-строка, но дискриминатор незнаком (prompt_suggestion, cloud_agent_event,
    // command_lifecycle…): в ленту не идёт, терминалом не является.
    internal sealed record Unknown(string Type) : QwenFrame;

    // Битый кадр: строка не разбирается (не JSON / не объект / без type). В ленту не идёт и
    // ход НЕ завершает (инвариант c2: повреждённый кадр не даёт ложного успеха) — только лог.
    // Preview — обрезок строки для диагностики (полные тела в лог не тащим).
    internal sealed record Corrupted(string Reason, string Preview) : QwenFrame;

    // Конец потока stdout (EOF). Сам по себе НЕ терминал хода: дочерние процессы могут держать
    // pipe (семантика эталона, P27) — смерть процесса решает обработчик Exited.
    internal sealed record Eof : QwenFrame;

    // Смерть процесса с кодом выхода (синтезирует сессию по событию Exited/EOF+HasExited).
    // Обрыв без result — ошибка хода (инвариант: «обрыв без результата — ошибка»).
    internal sealed record Exit(int? ExitCode) : QwenFrame;
}

// Блок полного assistant-кадра: Kind ∈ text|thinking|redacted_thinking|tool_use|<иной>.
internal sealed record AssistantBlock(string Kind, string? Id, string? Name, string? InputJson, string? Text);

// Ридер NDJSON-потока одного прогона qwen CLI. Экземпляр — на ПОПЫТКУ (перезапуск процесса =
// новый ридер): состояние индекс→id блоков принадлежит attempt'у, старый поток после
// перезапуска свой стейт не наследует. Кадры с одной строки (пачка tool_result) идут в
// порядке блоков — сериализация кадров в рамках попытки обеспечена одиночным циклом чтения.
internal sealed class QwenStreamReader
{
    // Поток индексов content-блоков текущего хода: индекс → (id инструмента, накопленный
    // partial_json). Только tool_use-блоки несут id; text/thinking — slot без id (для
    // полноты card_stop-очистки). Поток один на попытку — лок не нужен (одиночный цикл).
    // Изоляция сабагента (D-H3A BLOCKER 4): слоты достаются ТОЛЬКО основному агенту — кадры
    // с parent_tool_use_id отсекаются на входе ParseStreamEvent/ParseUser, чужой
    // content_block_start не перезапишет слот основного блока.
    private readonly Dictionary<int, (string Id, StringBuilder Sb)> _blocks = [];

    // Максимальная длина превью битого кадра в логе (хвост строки не должен раздувать лог).
    private const int CorruptedPreviewMax = 200;

    // Строка → кадры. Пустые/пробельные строки — пропуск (не кадр). Битая строка — Corrupted
    // (НЕ исключение: один плохой кадр не убивает весь ход — семантика эталона ProcessLineAsync,
    // где JsonException глотается молча; здесь отличие: битый кадр ВИДИМ в логе как Corrupted).
    public IEnumerable<QwenFrame> ParseLine(string line)
    {
        if (string.IsNullOrWhiteSpace(line)) return [];

        JsonDocument doc;
        try { doc = JsonDocument.Parse(line); }
        catch (JsonException) { return [new QwenFrame.Corrupted("parse", Truncate(line.Trim()))]; }

        using (doc)
        {
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
                return [new QwenFrame.Corrupted("not-object", Truncate(line.Trim()))];
            if (!root.TryGetProperty("type", out var typeProp) || typeProp.ValueKind != JsonValueKind.String)
                return [new QwenFrame.Corrupted("no-type", Truncate(line.Trim()))];

            // Все значения извлекаются В ТИПИЗИРОВАННЫЕ кадры внутри разбора: корень ни один
            // кадр не уносит, документ диспоузится вместе с using-блоком.
            return ParseRoot(root);
        }
    }

    // Чтение потока до конца: по строке — ParseLine; в конце — Eof (закрытие stdout).
    // Отмена — выход без Eof (поток попытки убит сессией).
    public async IAsyncEnumerable<QwenFrame> ReadFramesAsync(
        TextReader reader, [EnumeratorCancellation] CancellationToken cancellationToken)
    {
        while (true)
        {
            cancellationToken.ThrowIfCancellationRequested();
            string? line;
            try { line = await reader.ReadLineAsync(cancellationToken); }
            catch (OperationCanceledException) { yield break; }
            catch (IOException) { yield break; } // обрыв pipe — закрывает событие Exited
            if (line is null) break;
            foreach (var frame in ParseLine(line)) yield return frame;
        }
        yield return new QwenFrame.Eof();
    }

    private static string Truncate(string line) =>
        line.Length <= CorruptedPreviewMax ? line : line[^CorruptedPreviewMax..];

    private List<QwenFrame> ParseRoot(JsonElement root)
    {
        var type = root.GetProperty("type").GetString()!;
        switch (type)
        {
            case "system":
                return ParseSystem(root);
            case "stream_event":
                return ParseStreamEvent(root);
            case "assistant":
                return ParseAssistant(root);
            case "user":
                return ParseUser(root);
            case "result":
                return [ParseResult(root)];
            case "control_request":
                return ParseControlRequest(root);
            case "control_cancel_request":
            case "control_cancel":
                // Отзыв запроса прав (controlProtocol.ts: isControlCancelRequest — оба написания).
                return [new QwenFrame.ControlCancel(Str(root, "request_id") ?? "")];
            case "keep_alive":
                return [new QwenFrame.KeepAlive()];
            case "prompt_suggestion":
            case "cloud_agent_event":
            case "command_lifecycle":
            case "feedback":
                // Знакомые, но не используемые в H3A типы (подсказка следующей реплики,
                // события облачного агента, жизненный цикл stdin-команды, фидбэк) —
                // в ленту не идут, терминалом не являются.
                return [new QwenFrame.Unknown(type)];
            default:
                return [new QwenFrame.Unknown(type)];
        }
    }

    private List<QwenFrame> ParseSystem(JsonElement root)
    {
        var subtype = root.TryGetProperty("subtype", out var st) && st.ValueKind == JsonValueKind.String
            ? st.GetString() : null;
        switch (subtype)
        {
            case "init":
                return [ParseInit(root)];
            case "api_retry":
            {
                var attempt = root.TryGetProperty("attempt", out var a) && a.TryGetInt32(out var av) ? av : 0;
                var max = root.TryGetProperty("max_retries", out var m) && m.TryGetInt32(out var mv) ? mv : 0;
                var delay = root.TryGetProperty("retry_delay_ms", out var d) && d.TryGetInt64(out var dv) ? dv : 0L;
                int? status = root.TryGetProperty("error_status", out var es) && es.TryGetInt32(out var esv) ? esv : null;
                // error — объект SDKAssistantMessageError; текст берём из message/type (защитно).
                string? errText = null;
                if (root.TryGetProperty("error", out var errEl) && errEl.ValueKind == JsonValueKind.Object)
                {
                    if (errEl.TryGetProperty("message", out var em) && em.ValueKind == JsonValueKind.String)
                        errText = em.GetString();
                    else if (errEl.TryGetProperty("type", out var et) && et.ValueKind == JsonValueKind.String)
                        errText = et.GetString();
                }
                else if (errEl.ValueKind == JsonValueKind.String)
                    errText = errEl.GetString();
                return [new QwenFrame.ApiRetry(attempt, max, delay, status, errText)];
            }
            case "permission_denied":
            {
                var tool = Str(root, "tool_name") ?? "?";
                var useId = Str(root, "tool_use_id") ?? "";
                var msg = Str(root, "message") ?? "";
                return [new QwenFrame.PermissionDeniedFrame(tool, useId, msg)];
            }
            case "compact_boundary":
                // compact_metadata: trigger, pre_tokens (post_tokens — вне тега, но читаем,
                // если появится: отсутствие поля — null, не ноль).
                return [ParseCompactBoundary(root)];
            case "status":
                return [ParseCompactStatus(root)];
            default:
                // task_started/progress/notification, background_tasks_changed, hook_*,
                // session_state_changed, session_title_changed, artifacts_update,
                // elicitation_complete, local_command_output, … — диспетчеру только логирует.
                // Subtype при отсутствии — "?", чтобы лог не терял строку.
                return [new QwenFrame.SystemNotice(subtype ?? "?")];
        }
    }

    private static QwenFrame.Init ParseInit(JsonElement root)
    {
        var sessionId = Str(root, "session_id") ?? "";
        var tools = new List<string>();
        if (root.TryGetProperty("tools", out var tl) && tl.ValueKind == JsonValueKind.Array)
            foreach (var t in tl.EnumerateArray())
            {
                var s = t.GetString();
                if (!string.IsNullOrEmpty(s)) tools.Add(s);
            }
        var mcp = new List<(string, string)>();
        if (root.TryGetProperty("mcp_servers", out var ms) && ms.ValueKind == JsonValueKind.Array)
            foreach (var s in ms.EnumerateArray())
            {
                var name = s.TryGetProperty("name", out var n) ? n.GetString() ?? "" : "";
                var status = s.TryGetProperty("status", out var st) ? st.GetString() ?? "" : "";
                if (name.Length > 0) mcp.Add((name, status));
            }
        return new QwenFrame.Init(
            sessionId,
            Str(root, "model"),
            Str(root, "cwd"),
            Str(root, "permissionMode"),
            tools,
            mcp,
            Str(root, "protocol_version"));
    }

    // system/compact_boundary: compact_metadata{trigger,pre_tokens} (wire:
    // SDKCompactBoundaryMessage). Отсутствующее поле — null, не ноль; trigger по умолчанию
    // "auto" (семантика эталона ClaudeSession.cs:7411-7413).
    private static QwenFrame.CompactBoundary ParseCompactBoundary(JsonElement root)
    {
        var trigger = "auto";
        int? pre = null, post = null;
        if (root.TryGetProperty("compact_metadata", out var meta) && meta.ValueKind == JsonValueKind.Object)
        {
            trigger = Str(meta, "trigger") ?? "auto";
            pre = meta.TryGetProperty("pre_tokens", out var pt) && pt.TryGetInt32(out var ptv) ? ptv : null;
            post = meta.TryGetProperty("post_tokens", out var pot) && pot.TryGetInt32(out var potv) ? potv : null;
        }
        return new QwenFrame.CompactBoundary(trigger, pre, post);
    }

    // system/status — прогресс компакции: status, compact_result, compact_error.
    private static QwenFrame.CompactStatus ParseCompactStatus(JsonElement root) =>
        new(Str(root, "status"), Str(root, "compact_result"), Str(root, "compact_error"));

    private List<QwenFrame> ParseStreamEvent(JsonElement root)
    {
        // Стрим-события сабагента (parent_tool_use_id на уровне строки) в основной прогон НЕ
        // подмешиваются (D-H3A BLOCKER 4; эталон HandleStreamEventAsync, ClaudeSession.cs:8354-
        // 8355 — полный возврат по parent_tool_use_id): у сабагентов свой контекст, и их
        // индексные блоки не наши — content_block_start с тем же индексом ПЕРЕЗАПИСАЛ бы слот
        // основного агента, а его input_json_delta пустил бы вход основной карточки под чужим
        // id. Карточки инструментов сабагента приходят полными assistant-кадрами (ParseAssistant
        // несёт parent — диспетчер вкладывает их в ленту вложенно).
        var parent = Str(root, "parent_tool_use_id");
        if (parent is not null) return [];
        if (!root.TryGetProperty("event", out var evt) || evt.ValueKind != JsonValueKind.Object)
            return [];
        if (!evt.TryGetProperty("type", out var et)) return [];
        var eventType = et.GetString();
        var index = evt.TryGetProperty("index", out var ix) && ix.TryGetInt32(out var ixv) ? ixv : -1;

        switch (eventType)
        {
            case "message_start":
            {
                // usage вызова: message.usage.{input_tokens,output_tokens,cache_*}
                Protocol.UsageInfo? usage = null;
                string? model = null;
                if (evt.TryGetProperty("message", out var msg) && msg.ValueKind == JsonValueKind.Object)
                {
                    model = Str(msg, "model");
                    usage = ParseUsageEl(msg);
                }
                return usage is null && model is null ? [] : [new QwenFrame.UsageFrame("message_start",
                    usage?.InputTokens, usage?.OutputTokens, usage?.CacheReadTokens,
                    usage?.CacheCreationTokens, model, parent)];
            }
            case "content_block_start":
            {
                if (!evt.TryGetProperty("content_block", out var cb) || cb.ValueKind != JsonValueKind.Object)
                    return [];
                var cbType = Str(cb, "type");
                if (cbType == "tool_use")
                {
                    var id = Str(cb, "id") ?? "";
                    var name = Str(cb, "name") ?? "";
                    if (id.Length == 0) return []; // без id карточку не склеить — пропускаем
                    _blocks[index] = (id, new StringBuilder());
                    return [new QwenFrame.ToolUseStart(index, id, name, parent)];
                }
                // text/thinking/иные блоки: slot для полноты card_stop-очистки (id нет).
                _blocks[index] = ("", new StringBuilder());
                return [];
            }
            case "content_block_delta":
            {
                if (!evt.TryGetProperty("delta", out var delta) || delta.ValueKind != JsonValueKind.Object)
                    return [];
                var deltaType = Str(delta, "type");
                switch (deltaType)
                {
                    case "text_delta":
                    {
                        var text = Str(delta, "text");
                        return string.IsNullOrEmpty(text) ? [] : [new QwenFrame.TextDelta(text, parent)];
                    }
                    case "thinking_delta":
                    {
                        var thinking = Str(delta, "thinking");
                        return string.IsNullOrEmpty(thinking) ? [] : [new QwenFrame.ThinkingDelta(thinking, parent)];
                    }
                    case "input_json_delta":
                    {
                        var pj = Str(delta, "partial_json");
                        if (pj is null || !_blocks.TryGetValue(index, out var slot)) return [];
                        slot.Sb.Append(pj);
                        if (slot.Id.Length == 0) return []; // текстовый слот — вход не наш
                        return [new QwenFrame.ToolInputDelta(index, slot.Id, slot.Sb.ToString())];
                    }
                    default:
                        // signature_delta и прочие — не транслируем.
                        return [];
                }
            }
            case "content_block_stop":
                _blocks.Remove(index);
                return [new QwenFrame.BlockStop(index)];
            case "message_delta":
            {
                // Финальный usage вызова (output_tokens; иногда input/cache — парсим defensively).
                var usage = evt.TryGetProperty("usage", out var u) && u.ValueKind == JsonValueKind.Object
                    ? ParseUsageEl(evt)
                    : null;
                if (usage is null) return [];
                return [new QwenFrame.UsageFrame("message_delta", usage.InputTokens, usage.OutputTokens,
                    usage.CacheReadTokens, usage.CacheCreationTokens, null, parent)];
            }
            case "message_stop":
                return [];
            default:
                return [];
        }
    }

    private static List<QwenFrame> ParseAssistant(JsonElement root)
    {
        var parent = Str(root, "parent_tool_use_id");
        if (!root.TryGetProperty("message", out var msg) || msg.ValueKind != JsonValueKind.Object)
            return [];
        var blocks = new List<AssistantBlock>();
        if (msg.TryGetProperty("content", out var content) && content.ValueKind == JsonValueKind.Array)
        {
            foreach (var block in content.EnumerateArray())
            {
                if (block.ValueKind != JsonValueKind.Object) continue;
                var kind = Str(block, "type") ?? "";
                switch (kind)
                {
                    case "text":
                        blocks.Add(new AssistantBlock("text", null, null, null, Str(block, "text")));
                        break;
                    case "thinking":
                        blocks.Add(new AssistantBlock("thinking", null, null, null, Str(block, "thinking")));
                        break;
                    case "redacted_thinking":
                        blocks.Add(new AssistantBlock("redacted_thinking", null, null, null, null));
                        break;
                    case "tool_use":
                        blocks.Add(new AssistantBlock("tool_use",
                            Str(block, "id"), Str(block, "name"),
                            block.TryGetProperty("input", out var input) ? input.GetRawText() : null,
                            null));
                        break;
                    default:
                        blocks.Add(new AssistantBlock(kind, null, null, null, null));
                        break;
                }
            }
        }
        // usage полного блока — тот же UsageFrame, что у частичных кадров (Source="assistant").
        var u = ParseUsageEl(msg);
        var model = Str(msg, "model");
        var usageFrame = u is null ? null : new QwenFrame.UsageFrame("assistant",
            u.InputTokens, u.OutputTokens, u.CacheReadTokens, u.CacheCreationTokens, model, parent);
        return [new QwenFrame.Assistant(blocks, Str(msg, "stop_reason"), parent, usageFrame, model)];
    }

    private static List<QwenFrame> ParseUser(JsonElement root)
    {
        // Кадры сабагента (parent_tool_use_id) в основную ленту не входят (D-H3A BLOCKER 4):
        // их tool_result несёт id инструмента САБАГЕНТА — в основной ленте это результат «под
        // чужим id» без парной основной карточки. Проверяем ПЕРЕД эхо-веткой: isReplay —
        // только про свои строки хода, чужой эхо-кадр не должен гасить EchoPending.
        if (Str(root, "parent_tool_use_id") is not null) return [];
        // Эхо входной строки: --replay-user-messages, isReplay + uuid (wire: SDKUserMessageReplay).
        if (root.TryGetProperty("isReplay", out var rep) && rep.ValueKind == JsonValueKind.True)
        {
            var uuid = Str(root, "uuid") ?? "";
            return [new QwenFrame.Replay(uuid)];
        }
        if (!root.TryGetProperty("message", out var msg) || msg.ValueKind != JsonValueKind.Object)
            return [];
        if (!msg.TryGetProperty("content", out var content)) return [];
        // Строковый content — служебные user-сообщения CLI (summary после компакта,
        // task-notification): в ленту не транслируем (семантика HandleUserMessageAsync).
        if (content.ValueKind != JsonValueKind.Array) return [];

        var items = new List<QwenFrame.ToolResultItem>();
        foreach (var block in content.EnumerateArray())
        {
            if (block.ValueKind != JsonValueKind.Object) continue;
            if (Str(block, "type") != "tool_result") continue;
            var toolUseId = Str(block, "tool_use_id") ?? "";
            var isError = block.TryGetProperty("is_error", out var ie) && ie.ValueKind == JsonValueKind.True;
            // Контент результата: строка либо массив text-блоков (плоский текст через перевод строки —
            // тот же разбор, что у эталона HandleUserMessageAsync).
            var text = "";
            if (block.TryGetProperty("content", out var c))
            {
                if (c.ValueKind == JsonValueKind.String) text = c.GetString() ?? "";
                else if (c.ValueKind == JsonValueKind.Array)
                {
                    var sb = new StringBuilder();
                    foreach (var cb in c.EnumerateArray())
                        if (cb.TryGetProperty("text", out var t) && t.ValueKind == JsonValueKind.String)
                            sb.AppendLine(t.GetString());
                    text = sb.ToString().TrimEnd();
                }
            }
            items.Add(new QwenFrame.ToolResultItem(toolUseId, text, isError));
        }
        return items.Count == 0 ? [] : [new QwenFrame.ToolResults(items)];
    }

    private static QwenFrame.Result ParseResult(JsonElement root)
    {
        var subtype = Str(root, "subtype") ?? "success";
        var isError = root.TryGetProperty("is_error", out var ie) && ie.ValueKind == JsonValueKind.True;
        var durationMs = root.TryGetProperty("duration_ms", out var dm) && dm.TryGetInt64(out var dmV) ? dmV : 0L;
        long? apiMs = root.TryGetProperty("duration_api_ms", out var am) && am.TryGetInt64(out var amV) ? amV : null;
        var numTurns = root.TryGetProperty("num_turns", out var nt) && nt.TryGetInt32(out var ntV) ? ntV : 0;
        var resultText = root.TryGetProperty("result", out var rt) && rt.ValueKind == JsonValueKind.String
            ? rt.GetString() : null;
        var errors = new List<string>();
        if (root.TryGetProperty("errors", out var errs) && errs.ValueKind == JsonValueKind.Array)
            foreach (var e in errs.EnumerateArray())
            {
                var s = e.GetString();
                if (!string.IsNullOrEmpty(s)) errors.Add(s);
            }
        var denials = new List<string>();
        if (root.TryGetProperty("permission_denials", out var pd) && pd.ValueKind == JsonValueKind.Array)
            foreach (var d in pd.EnumerateArray())
                denials.Add(d.TryGetProperty("tool_name", out var tn) ? tn.GetString() ?? "?" : "?");
        double? cost = root.TryGetProperty("total_cost_usd", out var tc) && tc.ValueKind == JsonValueKind.Number
            ? tc.GetDouble() : null;
        var usage = ParseUsageEl(root);
        return new QwenFrame.Result(subtype, isError, durationMs, apiMs, numTurns, resultText, errors,
            usage, cost, Str(root, "stop_reason"), denials);
    }

    // control_request (wire-формат controlStream.ts encodeCanUseToolRequest + controlProtocol.ts
    // parseControlRequest): request_id — ключ корреляции ответа; request.{subtype|type,
    // tool_name, tool_use_id, input, agent_id?, permission_kind?}. request_id пуст — кадр
    // отбрасывается (коррелять ответ не с чем).
    private static List<QwenFrame> ParseControlRequest(JsonElement root)
    {
        var requestId = Str(root, "request_id");
        if (string.IsNullOrEmpty(requestId)) return [];
        var req = root.TryGetProperty("request", out var r) && r.ValueKind == JsonValueKind.Object ? r : root;
        var inputJson = req.TryGetProperty("input", out var input) && input.ValueKind != JsonValueKind.Undefined
            ? input.GetRawText() : null;
        return [new QwenFrame.ControlRequest(
            requestId,
            Str(req, "subtype") ?? Str(req, "type"),
            Str(req, "tool_name") ?? "",
            Str(req, "tool_use_id") ?? "",
            inputJson,
            Str(req, "agent_id"),
            Str(req, "permission_kind"))];
    }

    // Usage из произвольного элемента (message, message_delta, result): поля wire-протокола
    // Anthropic (input_tokens/output_tokens/cache_read_input_tokens/cache_creation_input_tokens).
    // Отсутствующее поле — null (не ноль): неизвестное значение не подменяется нулём
    // (инвариант H2B: «недоступное значение — null с флагом, не ноль»).
    private static Protocol.UsageInfo? ParseUsageEl(JsonElement el)
    {
        if (!el.TryGetProperty("usage", out var u) || u.ValueKind != JsonValueKind.Object) return null;
        int? Int(string name) => u.TryGetProperty(name, out var v) && v.TryGetInt32(out var iv) ? iv : (int?)null;
        var input = Int("input_tokens");
        var output = Int("output_tokens");
        var cacheRead = Int("cache_read_input_tokens");
        var cacheCreation = Int("cache_creation_input_tokens");
        if (input is null && output is null && cacheRead is null && cacheCreation is null) return null;
        return new Protocol.UsageInfo(input ?? 0, output ?? 0, cacheRead ?? 0, cacheCreation ?? 0);
    }

    private static string? Str(JsonElement el, string name) =>
        el.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
}