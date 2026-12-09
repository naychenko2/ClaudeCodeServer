namespace ClaudeHomeServer.Services.Team;

// Сторож режима «Командная реализация» (Э4): раз в минуту повторяет уведомление по
// открытым карточкам, на которых человек не отвечает, и рассылает пульс волн.
// Без напоминания одноразовый оклик о карточке остановки терялся — и практика
// простаивала часами (прод 15→16.08). Таймаут волны сторожу не принадлежит: его
// доставляет единый будильник фичи (TeamWaveService.AlarmTickAsync через
// IFeatureEngineWake); проверка зависших волн сторожу удалена.
// Тик и стиль — как у ChatExpiryService.
public class TeamWaveWatchdog(TeamWaveService waves, ILogger<TeamWaveWatchdog> log) : BackgroundService
{
    private static readonly TimeSpan Tick = TimeSpan.FromMinutes(1);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            try { await Task.Delay(Tick, stoppingToken); }
            catch (OperationCanceledException) { return; }

            try { await waves.CheckAwaitingEscalationsAsync(); }
            catch (Exception ex)
            {
                log.LogError(ex, "Проверка ожидающих карточек «Командной реализации» не удалась");
            }

            // Пульс волны (КР-наблюдаемость): после проверок — эскалация могла сменить
            // стадию, и пульс должен честно замолчать. Эфемерное событие в session-группу
            // штаба, историю чата не трогает.
            try { await waves.SendWavePulsesAsync(); }
            catch (Exception ex)
            {
                log.LogError(ex, "Рассылка пульса волн «Командной реализации» не удалась");
            }
        }
    }
}
