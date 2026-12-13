namespace ClaudeHomeServer.Protocol;

// Кадровый протокол split-моста (OC-ISO, разрез §4.4): кадровка как у канала исполнения —
// [канал:1][номер:8 BE][длина:4 BE][данные] (DeviceExecProtocol), сокет на сессию между
// заглушкой (наружный контейнер) и слушателем пары (доверенная сторона). Мост перевозит
// поток и не перевозит доверенных аргументов: что запускать — решает SplitLaunchPolicy
// на хосте, наружная сторона шлёт только байты stdin.

/// <summary>
/// Логический канал кадра моста. Номера зеркалят канал исполнения
/// (<see cref="DeviceExecFrameChannel"/>): мост — тот же формат кадра, другой круг доверия.
/// Значение вне перечня — битый кадр.
/// </summary>
public enum SplitBridgeChannel : byte
{
    Stdin = 0,
    Stdout = 1,
    Stderr = 2,
    Exit = 3,
    StdinEof = 4,
    Control = 9,
}

/// <summary>Кадр split-моста. Номера данных идут с 1 подряд, у каждой стороны свои.
/// Payload — срез буфера разбора, не копия (zero-copy, RP-1 п.9): действителен, пока
/// вызывающий не начнёт использовать или перезаписать буфер повторно.</summary>
public readonly record struct SplitBridgeFrame(
    SplitBridgeChannel Channel, ulong Sequence, ReadOnlyMemory<byte> Payload);

public static class SplitBridgeProtocol
{
    /// <summary>Заголовок кадра: канал (1 байт), номер (8 байт BE), длина (4 байта BE).</summary>
    public const int HeaderBytes = 1 + 8 + 4;

    /// <summary>
    /// Потолок данных одного кадра — как у канала исполнения (1 МиБ): крупный вывод режется
    /// отправителем на части, кадр сверх потолка — отказ, а не рост буфера слушателя.
    /// </summary>
    public const int MaxPayloadBytes = 1024 * 1024;

    /// <summary>Результат разбора буфера потока.</summary>
    public enum Parse
    {
        /// <summary>Кадр разобран целиком.</summary>
        Parsed,

        /// <summary>Кадр ещё не дочитан: слушателю нужны ещё байты, соединение не рвём.</summary>
        Incomplete,

        /// <summary>Битый кадр: неизвестный канал, длина сверх потолка. Соединение закрываем.</summary>
        Refused,
    }

    /// <summary>Сборка кадра. Кадр сверх потолка — ArgumentOutOfRangeException (отказ отправителя).</summary>
    public static byte[] Encode(SplitBridgeChannel channel, ulong sequence, ReadOnlySpan<byte> payload)
    {
        if (!Enum.IsDefined(channel))
            throw new ArgumentOutOfRangeException(nameof(channel), "Неизвестный канал кадра моста");
        if (payload.Length > MaxPayloadBytes)
            throw new ArgumentOutOfRangeException(nameof(payload), "Кадр моста длиннее потолка");

        var buffer = new byte[HeaderBytes + payload.Length];
        buffer[0] = (byte)channel;
        System.Buffers.Binary.BinaryPrimitives.WriteUInt64BigEndian(buffer.AsSpan(1, 8), sequence);
        System.Buffers.Binary.BinaryPrimitives.WriteUInt32BigEndian(buffer.AsSpan(9, 4), (uint)payload.Length);
        payload.CopyTo(buffer.AsSpan(HeaderBytes));
        return buffer;
    }

    /// <summary>
    /// Инкрементальный разбор из буфера потока: кадр, число потреблённых байт и вердикт.
    ///
    /// Zero-copy (RP-1 п.9): payload кадра — срез исходного буфера, а не копия; разбор
    /// кадра, который слушатель отвергнет по стороне (<see cref="IsFrameAllowed"/>), не
    /// материализует МиБ данных. Проверка стороны идёт по заголовку — до чтения payload;
    /// срез действителен, пока вызывающий не перезапишет буфер, поэтому кадр не держат
    /// дальше одной итерации разбора.
    /// </summary>
    public static Parse TryParseFrame(
        ReadOnlyMemory<byte> buffer, out SplitBridgeFrame frame, out int consumed)
    {
        frame = default;
        consumed = 0;
        if (buffer.Length < HeaderBytes) return Parse.Incomplete;

        var header = buffer.Span;
        var channel = (SplitBridgeChannel)header[0];
        if (!Enum.IsDefined(channel)) return Parse.Refused;

        var sequence = System.Buffers.Binary.BinaryPrimitives.ReadUInt64BigEndian(header.Slice(1, 8));
        var length = System.Buffers.Binary.BinaryPrimitives.ReadUInt32BigEndian(header.Slice(9, 4));
        if (length > MaxPayloadBytes) return Parse.Refused;
        if (buffer.Length < HeaderBytes + length) return Parse.Incomplete;

        frame = new SplitBridgeFrame(channel, sequence, buffer.Slice(HeaderBytes, (int)length));
        consumed = HeaderBytes + (int)length;
        return Parse.Parsed;
    }

    /// <summary>
    /// Разбор ровно одного полного кадра (одно сообщение — один кадр, как
    /// <see cref="DeviceExecFrames.TryDecode"/>). Ложь — битый кадр: неизвестный канал,
    /// длина не совпала с данными, данные сверх потолка, хвост после кадра. При лжи
    /// <paramref name="frame"/> всегда default (эталон — <see cref="DesktopProtocol.TryDecode"/>):
    /// вызывающий не читает полурассобранный кадр по отрицательному вердикту (RP-1u п.1).
    /// </summary>
    public static bool TryDecode(ReadOnlyMemory<byte> message, out SplitBridgeFrame frame)
    {
        var verdict = TryParseFrame(message, out frame, out var consumed);
        if (verdict == Parse.Parsed && consumed == message.Length) return true;
        frame = default;
        return false;
    }

    /// <summary>Операция кадра для проверки стороны: канал → имя операции <see cref="SplitBridgeOps"/>.</summary>
    public static string? OperationOf(SplitBridgeChannel channel) => channel switch
    {
        SplitBridgeChannel.Stdin => SplitBridgeOps.Stdin,
        SplitBridgeChannel.StdinEof => SplitBridgeOps.StdinEof,
        SplitBridgeChannel.Stdout => SplitBridgeOps.Stdout,
        SplitBridgeChannel.Stderr => SplitBridgeOps.Stderr,
        SplitBridgeChannel.Exit => SplitBridgeOps.Exit,
        SplitBridgeChannel.Control => SplitBridgeOps.Control,
        _ => null,
    };

    /// <summary>
    /// Можно ли принять кадр от стороны <paramref name="side"/>: канал маппится в операцию,
    /// операция — через фильтр стороны. Отказ слушатель отдаёт до разбора содержимого (У4).
    /// </summary>
    public static bool IsFrameAllowed(SplitBridgeSide side, SplitBridgeFrame frame) =>
        SplitBridgeOps.IsAllowed(side, OperationOf(frame.Channel));
}