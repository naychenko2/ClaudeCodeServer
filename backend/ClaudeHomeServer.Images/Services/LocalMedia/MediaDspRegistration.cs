using ClaudeHomeServer.Services.Media;

namespace ClaudeHomeServer.Services.Images.LocalMedia;

// Монтаж без ИИ — обрезка, склейка, фейды, нормализация и сборка фильма поверх ffmpeg на хосте.
// Это не генерация картинок: шов общий для редакторов звука (ADR-021 §2) и видео (ADR-022 §4),
// поэтому регистрируется вне гейта подсистемы images — зовёт Program.cs, а не ImagesSubsystem.
// Иначе у чистой установки площадки (Subsystems:images=false в шаблоне Selectel) редакторы
// остаются без монтажа и отвечают dsp_unavailable (ревью R-МП, Major 1).
//
// Включать саму images ради этого нельзя: вместе с ней включатся драйверы аватаров/иконок fal
// и история медиа, а плейсхолдер {FAL_API_KEY} непустой — каждый запуск получал бы 401.
public static class MediaDspRegistration
{
    public static IServiceCollection AddMediaDsp(this IServiceCollection services)
    {
        // Обработка звука без ИИ (ffmpeg на хосте) для модуля «Звук»
        services.AddSingleton<IAudioDsp, FfmpegAudioDsp>();
        // Обработка видео без ИИ для модуля «Видео» (ADR-022 §4): сборка фильма — тяжёлый запуск
        // под общим слотом BuildConcurrencyGate через системный local-запуск (scope ccs-agents.slice)
        services.AddSingleton<IVideoDsp, FfmpegVideoDsp>();
        return services;
    }
}
