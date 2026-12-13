using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services;

// Шов specialtyAvatar для ЕДИНОЙ точки расчёта отображаемых значений
// PersonaDisplayResolver (дефект fd0a06fb, эпик 95956633): подключает хранилище
// картинок специальностей (SpecialtyAvatarStore, вертикаль images) к резолверу,
// чтобы унаследованная картинка специальности попадала в отображаемый аватар
// персоны во всех каналах — REST, Kestrel-MCP и атрибуция уведомлений
// (NotificationService.Enrich).
//
// Втором расчётом здесь НЕ является: правило «наследует ли аватар» и фолбэк
// «без картинки» живут в резолвере (Core), шов только переводит состояние стора
// в форму PersonaAvatar. Нет состояния (или вертикаль выключена — стора нет) —
// null: резолвер применит штатный фолбэк (круг инициалов в цвете специальности).
//
// Контракт ImageFile — родной для специальностей: файл лежит в
// {data}/specialty-avatars/{key}/, ручка чтения — GET /api/specialties/{key}/avatar
// (cache-busting ?v=<file>). Ручка аватара персоны (GET /api/personas/{id}/avatar)
// хранилище специальностей не смотрит — решение разреза 7c75c982
// (PersonasController.Avatar); потребитель по kind решает, какой запрос слать.
public static class SpecialtyAvatarSeam
{
    // Делегат specialtyAvatar для резолвера из стора. null (вертикаль выключена —
    // стора в контейнере нет) — шов не подключён, резолвер работает как прежде
    // (прецедент опциональных зависимостей вертикалей: ImageGenerationService в
    // PersonasController, S2b-1; дефолтное значение параметра DI подставляет сам).
    public static Func<string, PersonaAvatar?>? FromStore(Images.SpecialtyAvatarStore? store)
    {
        if (store is null) return null;
        return key =>
        {
            var state = store.Get(key);
            return state is null || string.IsNullOrEmpty(state.ImageFile)
                ? null
                : new PersonaAvatar { Kind = PersonaAvatarKind.Image, ImageFile = state.ImageFile };
        };
    }
}