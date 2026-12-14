using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using ClaudeHomeServer.Protocol;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services.SplitHost;

/// <summary>
/// Скрипты пары split-host (OC-ISO, OC-2A0): петлевой туннель до /gw пересылает тело БАЙТ В БАЙТ
/// (У11: изменяющая прокладка на пути модели невозможна) и не ходит никуда, кроме петли; заглушка
/// claude шлёт в сокет только stdin/EOF и возвращает stdout/stderr/exit. Запускаются настоящим
/// node — метка Node уводит класс из CI (там нет node), остаётся локальным прогоном.
/// </summary>
[Trait("Category", "Node")]
public sealed class SplitTunnelTests
{
    private static readonly Lazy<bool> NodePresent = new(ProbeNode);

    [SkippableFact]
    public async Task ТелоЗапросаНеМеняется()
    {
        Skip.IfNot(NodePresent.Value, "в PATH нет node");
        var tunnel = ScriptPath("split-tunnel.mjs");

        var target = new TcpListener(IPAddress.Loopback, 0);
        target.Start();
        var targetPort = ((IPEndPoint)target.LocalEndpoint).Port;
        var listenPort = FreePort();

        int[] lengths = [16, 200, 5000];
        var payloads = lengths.Select(n => Enumerable.Range(0, n).Select(i => (byte)((i * 31 + n) % 251)).ToArray()).ToArray();

        // Цель: на каждое подключение читает ровно длину тела, отдаёт его же назад и закрывает.
        var echo = Task.Run(async () =>
        {
            foreach (var payload in payloads)
            {
                using var client = await target.AcceptTcpClientAsync();
                var stream = client.GetStream();
                var received = new byte[payload.Length];
                await stream.ReadExactlyAsync(received);
                await stream.WriteAsync(received);
                await stream.FlushAsync();
            }
        });

        using var node = StartNode(tunnel, listenPort.ToString(), "127.0.0.1", targetPort.ToString());
        try
        {
            (await node.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(5)))
                .Should().StartWith("ready", "туннель сообщает о готовности порта");

            foreach (var payload in payloads)
            {
                using var client = new TcpClient();
                await client.ConnectAsync(IPAddress.Loopback, listenPort);
                var stream = client.GetStream();
                await stream.WriteAsync(payload);
                await stream.FlushAsync();

                var echoed = new byte[payload.Length];
                await stream.ReadExactlyAsync(echoed).AsTask().WaitAsync(TimeSpan.FromSeconds(5));
                Convert.ToHexString(SHA256.HashData(echoed)).Should().Be(
                    Convert.ToHexString(SHA256.HashData(payload)),
                    "тело, вошедшее в туннель, равно вышедшему (У11)");
            }

            await echo.WaitAsync(TimeSpan.FromSeconds(5));
        }
        finally
        {
            Kill(node);
            target.Stop();
        }
    }

    [SkippableFact]
    public async Task ТуннельТолькоПетля_Отказ()
    {
        Skip.IfNot(NodePresent.Value, "в PATH нет node");
        var tunnel = ScriptPath("split-tunnel.mjs");

        using var node = StartNode(tunnel, FreePort().ToString(), "8.8.8.8", "443");
        await node.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
        node.ExitCode.Should().Be(2, "цель не петля — отказ до открытия порта");
        var stderr = await node.StandardError.ReadToEndAsync();
        stderr.Should().Contain("петлев");
    }

    [Fact]
    public void Туннель_НетРазбораТелаИТокена()
    {
        // Туннель не разбирает тело и не читает подпись: в файле нет ни JSON, ни слов о ключах.
        var text = File.ReadAllText(ScriptPath("split-tunnel.mjs"));
        Regex.Matches(text, "JSON\\.|token|api-key|authorization", RegexOptions.IgnoreCase)
            .Should().BeEmpty("туннель байтовый: тело и подпись не разбираются (У11)");
    }

    [SkippableFact]
    public async Task Заглушка_ПересылаетТолькоСтдин()
    {
        Skip.IfNot(NodePresent.Value, "в PATH нет node");
        var stub = ScriptPath("split-claude-stub.mjs");
        var nonce = new string('a', 32);

        var dir = Path.Combine(Path.GetTempPath(), "ccs-split-stub-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var socketPath = Path.Combine(dir, "bridge.sock");
        try
        {
            using var listener = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
            listener.Bind(new UnixDomainSocketEndPoint(socketPath));
            listener.Listen(1);

            using var node = StartNode(stub, "--socket", socketPath, "--nonce", nonce);
            using var connection = await listener.AcceptAsync().WaitAsync(TimeSpan.FromSeconds(5));
            using var stream = new NetworkStream(connection, ownsSocket: false);

            var handshake = await ReadLineAsync(stream).WaitAsync(TimeSpan.FromSeconds(5));
            handshake.Should().Be($"CCS-SPLIT/1 {nonce}", "заглушка представляется одноразовым nonce");

            // stdin CLI → кадр Stdin, закрытие stdin → кадр StdinEof: наружу уходит только ввод.
            await node.StandardInput.WriteAsync("hello");
            await node.StandardInput.FlushAsync();
            node.StandardInput.Close();

            var reader = new StreamFrameReader(stream);
            var stdin = await reader.ReadAsync(TimeSpan.FromSeconds(5));
            stdin.Channel.Should().Be(SplitBridgeChannel.Stdin);
            Encoding.UTF8.GetString(stdin.Payload.ToArray()).Should().Be("hello");

            var eof = await reader.ReadAsync(TimeSpan.FromSeconds(5));
            eof.Channel.Should().Be(SplitBridgeChannel.StdinEof);

            // Обратно заглушка пишет вывод и завершается кодом из кадра exit.
            var stdout = SplitBridgeProtocol.Encode(SplitBridgeChannel.Stdout, 1, Encoding.UTF8.GetBytes("world"));
            var exit = SplitBridgeProtocol.Encode(SplitBridgeChannel.Exit, 1, Encoding.UTF8.GetBytes("{\"code\":7}"));
            await stream.WriteAsync(stdout);
            await stream.WriteAsync(exit);
            await stream.FlushAsync();
            // Слушатель пары закрывает свой конец сокета после кадра exit — заглушка по нему выходит.
            connection.Shutdown(SocketShutdown.Both);
            connection.Close();

            var text = await node.StandardOutput.ReadToEndAsync().WaitAsync(TimeSpan.FromSeconds(5));
            await node.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
            text.Should().Be("world");
            node.ExitCode.Should().Be(7);
        }
        finally
        {
            try { Directory.Delete(dir, recursive: true); } catch { /* временный каталог */ }
        }
    }

    private static Process StartNode(string script, params string[] args)
    {
        var psi = new ProcessStartInfo("node")
        {
            UseShellExecute = false,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
        };
        psi.ArgumentList.Add(script);
        foreach (var arg in args) psi.ArgumentList.Add(arg);
        return Process.Start(psi) ?? throw new InvalidOperationException("node не запустился");
    }

    private static void Kill(Process process)
    {
        try
        {
            if (!process.HasExited) process.Kill(entireProcessTree: true);
        }
        catch
        {
            // процесс уже вышел
        }
    }

    // Скрипт ищется рядом со сборкой (CopyToOutputDirectory), затем — в дереве репозитория.
    private static string ScriptPath(string name)
    {
        var local = Path.Combine(AppContext.BaseDirectory, name);
        if (File.Exists(local)) return local;
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            var candidate = Path.Combine(
                dir.FullName, "backend", "ClaudeHomeServer.Execution", "Services", "Execution", name);
            if (File.Exists(candidate)) return candidate;
            dir = dir.Parent;
        }
        throw new FileNotFoundException($"Скрипт пары {name} не найден");
    }

    private static int FreePort()
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        listener.Stop();
        return port;
    }

    private static bool ProbeNode()
    {
        try
        {
            using var process = Process.Start(new ProcessStartInfo("node")
            {
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true,
                ArgumentList = { "--version" },
            });
            if (process is null) return false;
            return process.WaitForExit(5000) && process.ExitCode == 0;
        }
        catch
        {
            return false;
        }
    }

    private static async Task<string> ReadLineAsync(Stream stream)
    {
        var buffer = new List<byte>();
        var one = new byte[1];
        while (buffer.Count < 128)
        {
            var read = await stream.ReadAsync(one);
            if (read == 0) break;
            if (one[0] == (byte)'\n') break;
            buffer.Add(one[0]);
        }
        return Encoding.ASCII.GetString(buffer.ToArray());
    }

    private sealed class StreamFrameReader(Stream stream)
    {
        private readonly List<byte> _pending = [];

        public async Task<SplitBridgeFrame> ReadAsync(TimeSpan timeout)
        {
            using var cts = new CancellationTokenSource(timeout);
            var chunk = new byte[4096];
            while (true)
            {
                var verdict = SplitBridgeProtocol.TryParseFrame(_pending.ToArray(), out var frame, out var consumed);
                if (verdict == SplitBridgeProtocol.Parse.Parsed)
                {
                    _pending.RemoveRange(0, consumed);
                    return frame;
                }
                if (verdict == SplitBridgeProtocol.Parse.Refused)
                    throw new InvalidOperationException("битый кадр заглушки");
                var read = await stream.ReadAsync(chunk, cts.Token);
                if (read == 0) throw new IOException("сокет закрыт до кадра");
                _pending.AddRange(chunk.AsSpan(0, read).ToArray());
            }
        }
    }
}
