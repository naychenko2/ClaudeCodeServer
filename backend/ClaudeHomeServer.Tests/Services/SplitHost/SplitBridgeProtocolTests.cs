using System.Text;
using ClaudeHomeServer.Protocol;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services.SplitHost;

/// <summary>
/// Кадровый протокол split-моста (OC-ISO, инвариант шага: из наружной стороны в мост
/// входят только кадры stdin и EOF). Двойники: функции чистые, сокет не поднимается —
/// разбор кадра и проверка стороны на байтах.
/// </summary>
public sealed class SplitBridgeProtocolTests
{
    private static byte[] Frame(SplitBridgeChannel channel, ulong sequence, string payload = "")
        => SplitBridgeProtocol.Encode(channel, sequence, Encoding.UTF8.GetBytes(payload));

    [Theory]
    [InlineData(SplitBridgeChannel.Stdin)]
    [InlineData(SplitBridgeChannel.Stdout)]
    [InlineData(SplitBridgeChannel.Stderr)]
    [InlineData(SplitBridgeChannel.Exit)]
    [InlineData(SplitBridgeChannel.StdinEof)]
    [InlineData(SplitBridgeChannel.Control)]
    public void КадрКругом_КаждыйКанал(SplitBridgeChannel channel)
    {
        var payload = Encoding.UTF8.GetBytes("поток хода");
        var bytes = SplitBridgeProtocol.Encode(channel, 42, payload);

        // Заголов ровно 13 байт: [канал:1][номер:8 BE][длина:4 BE]
        bytes.Length.Should().Be(SplitBridgeProtocol.HeaderBytes + payload.Length);
        SplitBridgeProtocol.TryDecode(bytes, out var frame).Should().BeTrue();
        frame.Channel.Should().Be(channel);
        frame.Sequence.Should().Be(42);
        frame.Payload.ToArray().Should().BeEquivalentTo(payload);
    }

    [Fact]
    public void НезнакомыйКадр_Отказ()
    {
        // Канал вне замкнутого перечня — битый кадр: и разбор сообщения, и поток
        var bytes = Frame(SplitBridgeChannel.Stdin, 1);
        bytes[0] = 7;
        SplitBridgeProtocol.TryDecode(bytes, out _).Should().BeFalse();
        SplitBridgeProtocol.TryParseFrame(bytes, out _, out var consumed).Should().Be(
            SplitBridgeProtocol.Parse.Refused);
        consumed.Should().Be(0);

        // Операция вне перечня — тот же отказ с любой стороны (kill — операция канала
        // исполнения, у моста её нет)
        SplitBridgeOps.IsAllowed(SplitBridgeSide.Inner, "переговоры").Should().BeFalse();
        SplitBridgeOps.IsAllowed(SplitBridgeSide.Outer, "kill").Should().BeFalse();
        SplitBridgeOps.IsAllowed(SplitBridgeSide.Inner, null).Should().BeFalse();
    }

    [Fact]
    public void ПотолокКадра_РовноНаГраницеПроходит_СверхОтказ()
    {
        // Ровно потолок — проходит; на байт сверх — отказ отправителя (Encode) и битый
        // кадр у слушателя (длина в заголовке сверх потолка), а не рост буфера
        var max = Encoding.UTF8.GetBytes(new string('x', SplitBridgeProtocol.MaxPayloadBytes));
        var ok = SplitBridgeProtocol.Encode(SplitBridgeChannel.Stdout, 1, max);
        SplitBridgeProtocol.TryDecode(ok, out var frame).Should().BeTrue();
        frame.Payload.Length.Should().Be(SplitBridgeProtocol.MaxPayloadBytes);

        var over = Encoding.UTF8.GetBytes(new string('x', SplitBridgeProtocol.MaxPayloadBytes + 1));
        var act = () => SplitBridgeProtocol.Encode(SplitBridgeChannel.Stdout, 1, over);
        act.Should().Throw<ArgumentOutOfRangeException>();

        var lying = new byte[SplitBridgeProtocol.HeaderBytes];
        lying[0] = (byte)SplitBridgeChannel.Stdout;
        System.Buffers.Binary.BinaryPrimitives.WriteUInt32BigEndian(
            lying.AsSpan(9, 4), (uint)(SplitBridgeProtocol.MaxPayloadBytes + 1));
        SplitBridgeProtocol.TryParseFrame(lying, out _, out var consumed)
            .Should().Be(SplitBridgeProtocol.Parse.Refused);
        consumed.Should().Be(0);
    }

    [Fact]
    public void Стрим_НеполныйКадр_ДочиткаБезОтказа()
    {
        var bytes = Frame(SplitBridgeChannel.Stdin, 1, "данные");

        // Ни заголовка целиком, ни тела: «Incomplete» — слушатель ждёт байты, соединение живёт
        SplitBridgeProtocol.TryParseFrame(bytes.AsMemory(0, 5), out _, out var consumed)
            .Should().Be(SplitBridgeProtocol.Parse.Incomplete);
        consumed.Should().Be(0);
        SplitBridgeProtocol.TryParseFrame(bytes.AsMemory(0, SplitBridgeProtocol.HeaderBytes + 2), out _, out consumed)
            .Should().Be(SplitBridgeProtocol.Parse.Incomplete);

        // Дочитали — кадр разобран, consumed равлен длине кадра
        SplitBridgeProtocol.TryParseFrame(bytes, out var frame, out consumed)
            .Should().Be(SplitBridgeProtocol.Parse.Parsed);
        consumed.Should().Be(bytes.Length);
        frame.Sequence.Should().Be(1);
    }

    [Fact]
    public void Стрим_ДваКадраПодряд_РазбираютсяПоОдному()
    {
        var first = Frame(SplitBridgeChannel.Stdin, 1, "первый");
        var second = SplitBridgeProtocol.Encode(SplitBridgeChannel.Exit, 2, new byte[4]);
        var stream = first.Concat(second).ToArray();

        SplitBridgeProtocol.TryParseFrame(stream, out var frame1, out var consumed1)
            .Should().Be(SplitBridgeProtocol.Parse.Parsed);
        consumed1.Should().Be(first.Length);
        frame1.Channel.Should().Be(SplitBridgeChannel.Stdin);

        var rest = stream.AsMemory(consumed1);
        SplitBridgeProtocol.TryParseFrame(rest, out var frame2, out var consumed2)
            .Should().Be(SplitBridgeProtocol.Parse.Parsed);
        consumed2.Should().Be(second.Length);
        frame2.Channel.Should().Be(SplitBridgeChannel.Exit);
        frame2.Sequence.Should().Be(2);
    }

    [Fact]
    public void TryDecode_КадрСХвостом_ОтказИFrameПустой()
    {
        // Два кадра одним сообщением: разбор потока их берёт по одному, но одно сообщение —
        // один кадр, и хвост делает сообщение битым. При ложном вердикте frame всегда
        // default (эталон DesktopProtocol.TryDecode, RP-1u п.1): вызывающий не читает
        // полурассобранный кадр — раньше TryDecode оставляла его заполненным
        var first = Frame(SplitBridgeChannel.Stdin, 1, "первый");
        var second = Frame(SplitBridgeChannel.Exit, 2, "второй");
        var stream = first.Concat(second).ToArray();

        SplitBridgeProtocol.TryParseFrame(stream, out var parsed, out var consumed)
            .Should().Be(SplitBridgeProtocol.Parse.Parsed);
        consumed.Should().Be(first.Length, "поток разбирается по кадрам штатно");
        parsed.Sequence.Should().Be(1);

        SplitBridgeProtocol.TryDecode(stream, out var frame).Should().BeFalse(
            "хвост после кадра: одно сообщение — один кадр");
        frame.Should().Be(default(SplitBridgeFrame),
            "при ложном вердикте frame всегда default (RP-1u п.1)");
    }

    [Fact]
    public void PayloadКадра_СрезБуфераБезМатериализации()
    {
        // RP-1 п.9: разбор zero-copy — payload кадра есть срез исходного буфера, а копия;
        // проверка стороны идёт по заголовку до чтения payload: кадр, отвергнутый для
        // наружной стороны, не стоит слушателю копирования МиБ данных
        var bytes = Frame(SplitBridgeChannel.Stdout, 1, "исходный-текст");
        SplitBridgeProtocol.TryDecode(bytes, out var frame).Should().BeTrue();

        // Правим буфер после разбора: копия держала бы старое значение, срез видит изменение
        bytes[SplitBridgeProtocol.HeaderBytes] = (byte)'X';
        frame.Payload.ToArray()[0].Should().Be((byte)'X',
            "payload — zero-copy срез буфера: разбор его не материализует");

        // Кадр отвергнутой стороны слушатель не читает: сторона решается каналом, не трогая payload
        SplitBridgeProtocol.IsFrameAllowed(SplitBridgeSide.Outer, frame).Should().BeFalse(
            "Stdout из наружной стороны — отказ по заголовку, payload не читается");
        SplitBridgeProtocol.IsFrameAllowed(SplitBridgeSide.Inner, frame).Should().BeTrue();
    }

    [Fact]
    public void КадрControlИзНаружной_Отказ()
    {
        // Команда через мост (У4): служебный кадр из наружного контейнера — отказ до
        // разбора содержимого; изнутри — проходит
        SplitBridgeProtocol.TryDecode(Frame(SplitBridgeChannel.Control, 1, "{}"), out var frame).Should().BeTrue();

        SplitBridgeProtocol.IsFrameAllowed(SplitBridgeSide.Outer, frame).Should().BeFalse(
            "наружная сторона не командует мостом: Control — только из внутренней (У4)");
        SplitBridgeProtocol.IsFrameAllowed(SplitBridgeSide.Inner, frame).Should().BeTrue();
    }

    [Fact]
    public void КадрExitИзНаружной_Отказ()
    {
        // Чужой Exit — ложное завершение хода и повод для резервного запуска (У4/У12):
        // код выхода входит в мост только из внутренней стороны
        SplitBridgeProtocol.TryDecode(Frame(SplitBridgeChannel.Exit, 1, "0"), out var frame).Should().BeTrue();

        SplitBridgeProtocol.IsFrameAllowed(SplitBridgeSide.Outer, frame).Should().BeFalse(
            "Exit — только из внутренней стороны: чужой код выхода завершил бы ход ложью");
        SplitBridgeProtocol.IsFrameAllowed(SplitBridgeSide.Inner, frame).Should().BeTrue();
    }

    [Fact]
    public void ИзНаружнойСтороныПропущеныРовноСтримИЕоф()
    {
        // Инвариант шага: из наружной стороны входят только Stdin и StdinEof; вывод
        // (stdout/stderr) наружной стороне в мост не возвращается её же кадрами
        foreach (var channel in new[] { SplitBridgeChannel.Stdin, SplitBridgeChannel.StdinEof })
        {
            SplitBridgeProtocol.TryDecode(Frame(channel, 1), out var frame).Should().BeTrue();
            SplitBridgeProtocol.IsFrameAllowed(SplitBridgeSide.Outer, frame).Should().BeTrue(
                $"данные stdin и конец ввода — единственное, что наружная сторона шлёт в мост");
        }

        foreach (var channel in new[] { SplitBridgeChannel.Stdout, SplitBridgeChannel.Stderr })
        {
            SplitBridgeProtocol.TryDecode(Frame(channel, 1), out var frame).Should().BeTrue();
            SplitBridgeProtocol.IsFrameAllowed(SplitBridgeSide.Outer, frame).Should().BeFalse(
                "вывод внутреннего Claude идёт изнутри, не из наружного контейнера");
        }
    }
}