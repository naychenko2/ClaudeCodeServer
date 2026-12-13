using System.Diagnostics;
using System.IO;
using System.Net;
using System.Text;
using ClaudeHomeServer.Services.Images.LocalMedia;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// Доработка по ревью 2a1178ab: кеш пробы живости обновляется на ЛЮБОМ исходе. До правки
// неудачные пробы (отмена и необработанные исключения) не вызывали Remember: _probedAt
// оставался DateTime.MinValue, и КАЖДЫЙ вызов Available заводил новую пробу — при медленной
// пробе ещё и ждал FirstProbeWait. Инвариант: после пробы вердикт известен — следующий
// вызов не ждёт и не бьёт в шлюз повторно.
//
// Как сбои доходят до адаптера (замерено в .NET 10, два сценария ниже):
//   * «заголовки + тело бросает/висит» — буквальный сценарий ревью: HttpClient.SendAsync
//     (ResponseContentRead) буферизует тело ВНУТРИ send(); OCE тела ловится клиентом
//     (catch OperationCanceledException вокруг send(), MediaGatewayClient.cs:421-424),
//     IOException тела HttpClient оборачивает в HttpRequestException ("Error while copying
//     content to a stream") — оба варианта попадают в существующую ветку адаптера
//     catch (MediaGatewayException) → Remember(false), кеш она обновляла и до правки
//     (тест ОбрывПриЧтенииТела_...);
//   * исключения, которые клиент НЕ оборачивает (не HttpRequestException/OCE — например,
//     брошенные прямо на обработчике шлюза), выходят из SendJsonAsync как есть и доходят
//     до адаптера необработанными — этот путь покрывает правка доработки
//     (тест НеобработанноеIOExceptionПробы_...): без Remember(alive:false) _probedAt
//     оставался бы MinValue, и каждый Available заводил бы новую пробу.
// Ветка отмены в адаптере (кеш освежается, живость не меняется) через клиент недостижима:
// любой OCE цепочки пробы клиент упаковывает в MediaGatewayException — она остаётся
// защитой на случай, если чтение тела переедет из send() в ReadCappedAsync.
public class RemoteProbeFailureTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "ccs_media_gw_probe_fail_" + Guid.NewGuid().ToString("N"));

    public void Dispose()
    {
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
        GC.SuppressFinalize(this);
    }

    // Запросы, которые шлюз получил: у обоих фейков — общий счётчик для проверок
    private interface IRecordingGateway
    {
        List<string> Requests { get; }
    }

    // Фейковый шлюз: на /v1/health бросает необработанное исключение — тип, который клиент
    // не оборачивает (вокруг send() ловятся только HttpRequestException/OCE);
    // прочие ручки отвечают {}
    private sealed class ThrowingGateway : HttpMessageHandler, IRecordingGateway
    {
        public List<string> Requests { get; } = [];

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var path = request.RequestUri!.AbsolutePath;
            Requests.Add(path);
            if (path == "/v1/health") throw new IOException("обрыв соединения при health-пробе");
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                { Content = new StringContent("{}", Encoding.UTF8, "application/json") });
        }
    }

    // Фейковый шлюз: на /v1/health — 200 OK (заголовки отданы), а тело бросает обрыв
    // соединения при первом чтении; прочие ручки отвечают {}
    private sealed class BrokenBodyGateway : HttpMessageHandler, IRecordingGateway
    {
        public List<string> Requests { get; } = [];

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var path = request.RequestUri!.AbsolutePath;
            Requests.Add(path);
            HttpContent content = path == "/v1/health"
                ? new StreamContent(new ThrowingBodyStream())
                : new StringContent("{}", Encoding.UTF8, "application/json");
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = content });
        }
    }

    // Тело, которое бросает IOException при первом же чтении — обрыв соединения
    private sealed class ThrowingBodyStream : Stream
    {
        private readonly IOException _failure = new("обрыв соединения при чтении тела");

        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => throw _failure;
        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken)
            => Task.FromException<int>(_failure);
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }

    // Фейковый шлюз (дефект 9298cb6e): на /v1/health — 200 (заголовки отданы), а тело — поток,
    // который никогда не отдаёт данные и не закрывается; прочие ручки отвечают {}
    private sealed class HangingGateway : HttpMessageHandler, IRecordingGateway
    {
        public List<string> Requests { get; } = [];
        public TaskCompletionSource BodyCancelled { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var path = request.RequestUri!.AbsolutePath;
            Requests.Add(path);
            HttpContent content = path == "/v1/health"
                ? new StreamContent(new HangingBodyStream(BodyCancelled))
                : new StringContent("{}", Encoding.UTF8, "application/json");
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = content });
        }
    }

    // Зависшее тело: ReadAsync не возвращает данные (бесконечная задержка, завершающаяся
    // только отменой) и при отмене сигнализирует тесту и пробрасывает её — как у реального
    // шлюза, приславшего заголовки и замолчавшего
    private sealed class HangingBodyStream(TaskCompletionSource cancelled) : Stream
    {
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count)
            => throw new NotSupportedException("зависшее тело читается только асинхронно");
        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken)
            => HangAsync(cancellationToken);
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        private async Task<int> HangAsync(CancellationToken ct)
        {
            try
            {
                await Task.Delay(Timeout.InfiniteTimeSpan, ct);
                throw new IOException("недостижимо: задержка завершается только отменой");
            }
            catch (OperationCanceledException)
            {
                cancelled.TrySetResult();
                throw;
            }
        }
    }

    // Настройки поставщика в режиме gateway на отдельной папке (адаптеры не пересекаются)
    private LocalMediaProviderSettingsStore Store(string name)
    {
        var dir = Path.Combine(_dir, name);
        Directory.CreateDirectory(dir);
        var store = new LocalMediaProviderSettingsStore(dir);
        store.Save(new LocalMediaProviderSettings(LocalMediaProviderSettings.ModeGateway, "https://gw.test"));
        return store;
    }

    // Пункт 1 ревью: шлюз бросает необработанное исключение, которое клиент не упаковывает.
    // До доработки проба не обновляла кеш (_probedAt == MinValue), и каждый Available
    // заводил новую пробу — без правки тест краснеет повторным health-запросом
    [Fact]
    public void НеобработанноеIOExceptionПробы_КешОбновлён_ВторойAvailableБезОжиданияIPовторногоHealth()
    {
        var imageGateway = new ThrowingGateway();
        var imageStore = Store("image");
        var image = new RemoteImageMediaAdapter(
            new MediaGatewayClient(new FakeComfyFactory(imageGateway), imageStore),
            imageStore, log: NullLogger<RemoteImageMediaAdapter>.Instance);

        var videoGateway = new ThrowingGateway();
        var videoStore = Store("video");
        var video = new RemoteVideoMediaAdapter(
            new MediaGatewayClient(new FakeComfyFactory(videoGateway), videoStore),
            videoStore, log: NullLogger<RemoteVideoMediaAdapter>.Instance);

        var audioGateway = new ThrowingGateway();
        var audioStore = Store("audio");
        var audio = new RemoteAudioMediaAdapter(
            new MediaGatewayClient(new FakeComfyFactory(audioGateway), audioStore),
            audioStore, log: NullLogger<RemoteAudioMediaAdapter>.Instance);

        CheckFailedProbe("картинки", () => image.Available, imageGateway);
        CheckFailedProbe("видео", () => video.Available, videoGateway);
        CheckFailedProbe("звук", () => audio.Available, audioGateway);
    }

    // Буквальный сценарий ревью: шлюз отдаёт заголовки на /v1/health, а тело бросает обрыв
    // при чтении. В .NET 10 тело буферизуется внутри send(), и HttpClient упаковывает
    // IOException в HttpRequestException — клиент оборачивает его в MediaGatewayException:
    // существующая ветка адаптера, кеш обновлялась и до доработки. Тест закрепляет, что
    // после такого сбоя второй Available не бьёт в шлюз повторно
    [Fact]
    public void ОбрывПриЧтенииТела_КлиентУпаковалВUnavailable_КешОбновлён_ПовторногоHealthНет()
    {
        var imageGateway = new BrokenBodyGateway();
        var imageStore = Store("image-body");
        var image = new RemoteImageMediaAdapter(
            new MediaGatewayClient(new FakeComfyFactory(imageGateway), imageStore),
            imageStore, log: NullLogger<RemoteImageMediaAdapter>.Instance);

        var videoGateway = new BrokenBodyGateway();
        var videoStore = Store("video-body");
        var video = new RemoteVideoMediaAdapter(
            new MediaGatewayClient(new FakeComfyFactory(videoGateway), videoStore),
            videoStore, log: NullLogger<RemoteVideoMediaAdapter>.Instance);

        var audioGateway = new BrokenBodyGateway();
        var audioStore = Store("audio-body");
        var audio = new RemoteAudioMediaAdapter(
            new MediaGatewayClient(new FakeComfyFactory(audioGateway), audioStore),
            audioStore, log: NullLogger<RemoteAudioMediaAdapter>.Instance);

        CheckFailedProbe("картинки", () => image.Available, imageGateway);
        CheckFailedProbe("видео", () => video.Available, videoGateway);
        CheckFailedProbe("звук", () => audio.Available, audioGateway);
    }

    // Дефект 9298cb6e: SendJsonAsync не передавал в запрос токен с лимитом — лямбды захватывали
    // внешний ct (в пробое CancellationToken.None). Тело буферизуется внутри send(), поэтому
    // зависший шлюз (заголовки отданы, тело не идёт) держал health-пробу до HttpClient.Timeout,
    // а пока проба в полёте, _probedAt оставался MinValue и КАЖДЫЙ Available ждал FirstProbeWait.
    // После правки проба отваливается по SnapshotTimeout (10 с), кеш проставляется — второй
    // Available отвечает мгновенно и без повторного health-запроса
    [Fact]
    [Trait("Category", "Slow")]
    public async Task ЗависшееТелоПробы_ОтваливаетсяПоТаймаутуСнимка_ВторойAvailableИзКеша()
    {
        var gateway = new HangingGateway();
        var store = Store("image-hang");
        var image = new RemoteImageMediaAdapter(
            new MediaGatewayClient(new FakeComfyFactory(gateway), store),
            store, log: NullLogger<RemoteImageMediaAdapter>.Instance);

        var stopwatch = Stopwatch.StartNew();
        image.Available.Should().BeFalse("проба ещё не завершилась — шлюз завис");
        stopwatch.Elapsed.Should().BeLessThan(TimeSpan.FromSeconds(6),
            "первый вызов не ждёт дольше FirstProbeWait (5 с)");

        // Ждём вердикта пробы: после правки зависшее тело отменяется по SnapshotTimeout (10 с);
        // до правки запрос шёл без лимитного токена — отмена наступила бы лишь по
        // HttpClient.Timeout, поэтому потолок ожидания (20 с) заведомо меньше него
        var probeVerdict = gateway.BodyCancelled.Task;
        var winner = await Task.WhenAny(probeVerdict, Task.Delay(TimeSpan.FromSeconds(20)));
        winner.Should().BeSameAs(probeVerdict, "health-проба обязана отвалиться по SnapshotTimeout (10 с): "
            + "в запрос должен уходить токен с лимитом, а не внешний ct");

        stopwatch.Restart();
        image.Available.Should().BeFalse("вердикт закеширован: проба упала по таймауту");
        stopwatch.Elapsed.Should().BeLessThan(TimeSpan.FromSeconds(1),
            "второй вызов отвечает из кеша, новую пробу не заводит");

        gateway.Requests.Count(p => p == "/v1/health").Should().Be(1,
            "проба одна: повторного health-запроса нет");
    }

    // Инвариант доработки 2a1178ab на каждом адаптере: первый Available — false, не задержавшись
    // дольше FirstProbeWait; второй — false БЕЗ ожидания (<1 с) и без повторного health-запроса
    private static void CheckFailedProbe(string who, Func<bool> available, IRecordingGateway gateway)
    {
        var stopwatch = Stopwatch.StartNew();
        available().Should().BeFalse($"{who}: проба упала — шлюз недоступен");
        stopwatch.Elapsed.Should().BeLessThan(TimeSpan.FromSeconds(6),
            $"{who}: первый вызов не ждёт дольше FirstProbeWait (5 с)");

        stopwatch.Restart();
        available().Should().BeFalse($"{who}: вердикт закеширован — второй вызов отвечает из кеша");
        stopwatch.Elapsed.Should().BeLessThan(TimeSpan.FromSeconds(1),
            $"{who}: второй вызов не ждёт новую пробу");

        gateway.Requests.Count(p => p == "/v1/health").Should().Be(1,
            $"{who}: проба одна — кеш обновлён на сбое, повторного health-запроса нет (ревью 2a1178ab)");
    }
}