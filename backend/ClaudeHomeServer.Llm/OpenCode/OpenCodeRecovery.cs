using System.Net;
using System.Text.Json;
using ClaudeHomeServer.Protocol;

namespace ClaudeHomeServer.Services.Llm.OpenCode;

// Исход восстановления после разрыва потока событий:
//  Ok          — провалены durable-события и перелистаны pending-карточки;
//  SessionGone — сервер ответил 404 (сессии нет): НЕ создаём её, вызывающий отвечает честной
//                остановкой (инвариант c2: 404/чужой ID не создаёт сессию);
//  Unknown     — журнал/pending недоступны (5xx/обрыв): неопределённость явная, повторного
//                чтения в этом цикле нет — следующий разрыв повторит попытку.
public enum OpenCodeRecoveryOutcome { Ok, SessionGone, Unknown }

// =================================================================================================
// Восстановление пропущенного при разрыве SSE-потока (шаг H4B, эпик c4946503, задача 98e7b5b5).
//
// /api/event тега VOLATILE по договору: события на время обрыва теряются и НЕ переигрываются.
// Единственный владелец восстановления — этот класс (OpenCodeEvents только делегирует ему
// разрыв и применяет кадры сквозь свои фильтры):
//
//  1. Durable-провал закрывается журналом сессии: GET /api/experimental/session/{sid}/log
//     ?after={lastAppliedSeq} (openapi.json, session.log; follow=false — поток заканчивается
//     маркером log.synced на снятом watermark). Кадры журнала — ТОТ ЖЕ envelope, что и SSE
//     ({id, created, type, durable{aggregateID, seq, version}, data}, schema/event.ts durable())
//     — проходят через ApplyRawFrameAsync: фильтр ВЕКОСТИ (seq строго свежее) сам отбрасывает
//     повторное применение, порядок чтения журнала — порядок применения. Восстановление
//     ридер зовёт ПОСЛЕ установления нового SSE-соединения и ДО первого чтения потока
//     (блокер C-H4B-4, «подписка до чтения»): журнал, снятый после подключения, накрывает
//     весь провал разрыва, а хвост после watermark приходит живым потоком — окно
//     (watermark, переподключение) закрыто. Провал завершается до первых live-кадров,
//     поэтому фильтр возраста отбрасывает только их повторы, а не отставшие блоки.
//  2. ЭФЕМЕРНЫЕ карточки (permission.asked, form.created — schema/permission.ts:45,
//     schema/form.ts:173) в журнале НЕ живут: их источник правды после разрыва — pending-
//     списки (GET /permission, GET /form). Перелистывает только этот класс и только те,
//     чего нет в ledger адаптера (карточка, дошедшая до ленты, не повторяется).
//  3. 404 на любом шаге — SessionGone: сессия на сервере утрачена. Восстановление её НЕ
//     создаёт (идемпотентное создание — только при штатном старте OpenCodeSession, своим id);
//     активный ход рвётся честной ошибкой (OpenCodeEvents.OnSessionLostAsync), без
//     ResultMessage(success).
//  4. Чужие sessionID в данных (ServerRace-гонка двух сессий) не применяются: область
//     сверяется по payload, как в фильтре H4A.
//
// Один владелец = один поток чтения: второй вызов ReplayGapAsync во время первого не стартует
// (WaitAsync(0)) — параллельные «догонялки» одного и того же журнала не плодят дублей.
// =================================================================================================

public sealed class OpenCodeRecovery
{
    // Потолок чтения журнала провала: хвост durable-журнара короток (события ходов), а висеть
    // ридером на чужом стриме нельзя — переподключение SSE важнее полноты одного цикла.
    private static readonly TimeSpan LogReadLimit = TimeSpan.FromSeconds(30);

    private readonly OpenCodeProcess _process;
    private readonly OpenCodeControl _control;
    private readonly OpenCodeEvents _events;
    private readonly Func<ServerMessage, Task> _onMessage;
    private readonly SemaphoreSlim _singleOwner = new(1, 1);

    public OpenCodeRecovery(OpenCodeProcess process, OpenCodeControl control, OpenCodeEvents events,
        Func<ServerMessage, Task> onMessage)
    {
        _process = process;
        _control = control;
        _events = events;
        _onMessage = onMessage;
    }

    public string SessionId => _events.SessionId;

    public async Task<OpenCodeRecoveryOutcome> ReplayGapAsync(CancellationToken ct = default)
    {
        // Один владелец: пока первое восстановление не закончилось, второе не стартует.
        if (!await _singleOwner.WaitAsync(TimeSpan.Zero, ct).ConfigureAwait(false))
            return OpenCodeRecoveryOutcome.Ok;
        try
        {
            var replay = await ReplayDurableLogAsync(ct).ConfigureAwait(false);
            if (replay != OpenCodeRecoveryOutcome.Ok) return replay;
            return await RelistPendingAsync(ct).ConfigureAwait(false);
        }
        finally
        {
            _singleOwner.Release();
        }
    }

    // ─── 1. Durable-журнал: провал между lastAppliedSeq и текущим хвостом ──────────────────

    private async Task<OpenCodeRecoveryOutcome> ReplayDurableLogAsync(CancellationToken ct)
    {
        var after = Math.Max(0, _events.CurrentDurableSeq);
        var path = OpenCodeContract.SessionLogPath(_events.SessionId, after);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(LogReadLimit);
        HttpResponseMessage response;
        try
        {
            // ResponseHeadersRead — стрим не буферизуется (урок H4A: умолчание ResponseContentRead
            // ждёт конца тела, а log-поток заканчивается маркером log.synced).
            response = await _process.SendAsync(HttpMethod.Get, path, null, timeout.Token,
                    HttpCompletionOption.ResponseHeadersRead)
                .ConfigureAwait(false);
        }
        catch (Exception) { return OpenCodeRecoveryOutcome.Unknown; }

        if (response.StatusCode == HttpStatusCode.NotFound)
        {
            response.Dispose();
            return OpenCodeRecoveryOutcome.SessionGone;
        }
        if (!response.IsSuccessStatusCode)
        {
            response.Dispose();
            return OpenCodeRecoveryOutcome.Unknown;
        }

        try
        {
            await using var stream = await response.Content.ReadAsStreamAsync(timeout.Token).ConfigureAwait(false);
            using var reader = new StreamReader(stream);
            string? frameType = null;
            var dataLines = new List<string>();
            string? line;
            while ((line = await reader.ReadLineAsync(timeout.Token).ConfigureAwait(false)) is not null)
            {
                if (timeout.IsCancellationRequested) return OpenCodeRecoveryOutcome.Unknown;
                if (line.Length == 0)
                {
                    if (dataLines.Count > 0)
                    {
                        var json = string.Join("\n", dataLines);
                        if (IsLogSyncedMarker(json)) return OpenCodeRecoveryOutcome.Ok; // watermark достигнут
                        await ApplyFrameAsync(frameType, json).ConfigureAwait(false);
                    }
                    frameType = null;
                    dataLines.Clear();
                    continue;
                }
                if (line[0] == ':') continue; // комментарий/keepalive
                var colon = line.IndexOf(':');
                var field = colon >= 0 ? line[..colon] : line;
                var value = colon >= 0 ? line[(colon + 1)..].TrimStart(' ') : string.Empty;
                if (field == "event") frameType = value;
                else if (field == "data") dataLines.Add(value);
            }
            // Поток закрылся без маркера: применённые кадры валидны (фильтры их отфильтровали бы),
            // хвост дошлёт следующий цикл — неопределённости нет, провал не заявляем.
            return OpenCodeRecoveryOutcome.Ok;
        }
        catch (OperationCanceledException) { return OpenCodeRecoveryOutcome.Unknown; }
        catch (Exception) { return OpenCodeRecoveryOutcome.Unknown; }
        finally
        {
            response.Dispose();
        }
    }

    // Маркер log.synced (EventLog.Synced): {type:"log.synced", aggregateID, seq} — плоский,
    // без data-конверта; читается до применения кадра.
    private static bool IsLogSyncedMarker(string dataJson)
    {
        try
        {
            using var doc = JsonDocument.Parse(dataJson);
            return doc.RootElement.ValueKind == JsonValueKind.Object
                && doc.RootElement.TryGetProperty("type", out var t)
                && t.ValueKind == JsonValueKind.String
                && string.Equals(t.GetString(), OpenCodeContract.EvLogSynced, StringComparison.Ordinal);
        }
        catch (JsonException) { return false; }
    }

    private async Task ApplyFrameAsync(string? frameType, string dataJson)
    {
        try
        {
            await _events.ApplyRawFrameAsync(frameType, dataJson).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            // Кадр-мусор не роняет восстановление: фильтры адаптера его отсеют сами.
            Console.Error.WriteLine($"[OpenCodeRecovery] Кадр журнала не применён: {ex.Message}");
        }
    }

    // ─── 2. ЭФЕМЕРНЫЕ карточки: перелист pending-списков (их в журнале нет) ────────────────

    private async Task<OpenCodeRecoveryOutcome> RelistPendingAsync(CancellationToken ct)
    {
        // Права: pending-запросы, дошедшие до ленты ранее, в ledger уже есть — не дублируем.
        JsonDocument? permissions;
        try
        {
            permissions = await _control.ListPendingPermissionsAsync(ct).ConfigureAwait(false);
        }
        catch (OpenCodeSessionGoneException) { return OpenCodeRecoveryOutcome.SessionGone; }
        if (permissions is null) return OpenCodeRecoveryOutcome.Unknown;
        using (permissions)
        {
            foreach (var item in DataItems(permissions))
            {
                var id = Str(item, "id");
                var sid = Str(item, "sessionID");
                // Область: чужая сессия (ServerRace) не применяется.
                if (id is null || sid is null
                    || !string.Equals(sid, SessionId, StringComparison.Ordinal)) continue;
                if (_events.IsPendingPermission(id)) continue;
                _events.TrackPendingPermission(id);
                await _onMessage(new PermissionRequestMessage(
                    id, Str(item, "action") ?? "tool", OpenCodeEvents.BuildPermissionInput(item)))
                    .ConfigureAwait(false);
            }
        }

        // Формы (вопросы): тот же перелист по pending-списку.
        JsonDocument? forms;
        try
        {
            forms = await _control.ListPendingFormsAsync(ct).ConfigureAwait(false);
        }
        catch (OpenCodeSessionGoneException) { return OpenCodeRecoveryOutcome.SessionGone; }
        if (forms is null) return OpenCodeRecoveryOutcome.Unknown;
        using (forms)
        {
            foreach (var item in DataItems(forms))
            {
                var id = Str(item, "id");
                var sid = Str(item, "sessionID");
                if (id is null || sid is null
                    || !string.Equals(sid, SessionId, StringComparison.Ordinal)) continue;
                if (_events.IsPendingForm(id)) continue;
                _events.TrackPendingForm(id);
                await _onMessage(new AskQuestionMessage(id, OpenCodeEvents.BuildFormInput(item)))
                    .ConfigureAwait(false);
            }
        }
        return OpenCodeRecoveryOutcome.Ok;
    }

    private static IEnumerable<JsonElement> DataItems(JsonDocument doc)
    {
        if (doc.RootElement.ValueKind != JsonValueKind.Object) return [];
        if (!doc.RootElement.TryGetProperty("data", out var data)
            || data.ValueKind != JsonValueKind.Array) return [];
        return data.EnumerateArray().Where(e => e.ValueKind == JsonValueKind.Object).ToList();
    }

    private static string? Str(JsonElement parent, string name) =>
        parent.ValueKind == JsonValueKind.Object
        && parent.TryGetProperty(name, out var child)
        && child.ValueKind == JsonValueKind.String ? child.GetString() : null;
}