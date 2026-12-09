namespace ClaudeHomeServer.Services.MediaGateway;

// Медиа-шлюз (РР Selectel) — секция «MediaGateway». Тот же приём, что у PowerControlOptions:
// по умолчанию фича выключена, включается в appsettings.Local.json на машине стенда.
// Единственная точка чтения опций: ни инлайновых config.GetValue по всей вертикали.
//
// "MediaGateway": {
//   "Enabled": true
// }
public class MediaGatewayOptions
{
    public const string Section = "MediaGateway";

    // Главный рубильник. Выключено — схема MediaGatewayKey не аутентифицирует ничего,
    // и ключ инсталляции не открывает ни одной ручки шлюза; ручки отвечают 404,
    // как будто их нет (ADR-044 §1).
    public bool Enabled { get; set; }

    // Потолок задач в очереди на инсталляцию (ADR-044 §6): площадка делит GPU с нашими
    // пользователями, вытеснить их очередями RR не должно. Общий потолок очереди ComfyUI
    // (MaxComfyQueue) живёт в LocalMediaOptions и контролируется швом при постановке.
    public int MaxQueuedPerInstall { get; set; } = 2;
}