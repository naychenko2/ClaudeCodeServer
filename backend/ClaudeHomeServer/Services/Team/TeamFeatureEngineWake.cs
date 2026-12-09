using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Composition;

namespace ClaudeHomeServer.Services.Team;

// ADR-043 §4 (шаг C2C3): реализация шва IFeatureEngineWake — единый будильник фичи
// (FeatureWatchService, вертикаль Tasks) на тике спрашивает движок, своя ли это фича.
// Штаб-фича: движок проверяет только таймаут активной волны (карточка «Волна не
// двигается») — через TeamWaveService.AlarmTickAsync; раздачу волны движок не делает
// (это зона StartWaveAsync и закрытия волны), остальное — NotMine, будильник идёт
// в общее напоминание.
// Ошибка шва не валит BackgroundService: исключение ловится здесь И в звонящем тике
// (FeatureWatchService) — звонящий считает ответ NotMine (ADR-043 §4, контракт шва
// FeatureOrchestrationSeams.cs:90-91).
public sealed class TeamFeatureEngineWake(
    SessionManager sessions,
    TeamWaveService waves,
    IConfiguration config,
    ILogger<TeamFeatureEngineWake> log) : IFeatureEngineWake
{
    public async Task<FeatureWakeVerdict> WakeAsync(string ownerId, string featureId,
        string keySessionId, DateTime nowUtc)
    {
        try
        {
            // Штаб фичи: чат с TeamImplement.FeatureId == featureId. Не нашли — фича не
            // движковая (обычная фича без штаба) → общее напоминание.
            var session = sessions.GetTeamImplementSessions()
                .FirstOrDefault(s => s.TeamImplement?.FeatureId == featureId);
            if (session is null) return FeatureWakeVerdict.NotMine;
            // Бюджет раздачи, гейты плана и стадию проверяет TeamWaveService.AlarmTickAsync;
            // его false — движку нечего делать → NotMine → общее напоминание.
            return await waves.AlarmTickAsync(session, nowUtc)
                ? FeatureWakeVerdict.Mine
                : FeatureWakeVerdict.NotMine;
        }
        catch (Exception ex)
        {
            // Сбой шва не валит тик сторожа: NotMine → будильник дойдёт до напоминания.
            log.LogWarning(ex, "Пробуждение движка штаб-фичи {Feature} не удалось — считаем «не моё»", featureId);
            return FeatureWakeVerdict.NotMine;
        }
    }
}
