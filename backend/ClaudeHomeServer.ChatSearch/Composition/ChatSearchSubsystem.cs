using ClaudeHomeServer.Services.Composition;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Services.ChatSearch;

// Вертикаль поиска по чатам (разрез 2026-11 «быстрый поиск по чатам», шаг CS-1):
// каркас отключаемой вертикали. Источники истины не переносим: текст остаётся в
// history.json, названия/права — живые (Session/Project), SQLite держит только
// производный текстовый индекс содержимого.
//
// CS-2: FTS-схема и драйвер SQLite; CS-3: индексер с очередью и reconcile; CS-4: REST
// (ChatSearchService + ChatSearchController). Обязательных зависимостей от вертикали вне
// неё по-прежнему нет: при выключении Register не вызывается, шов IChatSearchSource —
// безусловный Main-адаптер в CoreSeamsGlue, sink IChatSearchChangeSink не резолвится
// (ChatHistoryService работает без него), а контроллер отвечает гейтом 503.
//
// Отключаемость по ADR-014: при `Subsystems:chat-search:Enabled=false` Register не
// вызывается. ApplicationPart модели Plugins: контроллер CS-4 в этой сборке попадает
// в MVC автоматически (скан referenced-сборок), и при выключении отвечает честным 503,
// а не случайным 404.
public sealed class ChatSearchSubsystem : IAppSubsystem
{
    public string Key => "chat-search";

    public string Title => "Поиск по чатам";

    public string Description =>
        "Локальный SQLite FTS5-индекс содержимого чатов: производный, вне бэкапа, пересобирается.";

    // CS-3: индексер и его индекс-драйвер. Единственный экземпляр на процесс (singleton):
    // sink'ом он зарегистрирован как IChatSearchChangeSink — ChatHistoryService берёт его
    // опциональной зависимостью (при выключенной подсистеме Register не вызывается, sink'а
    // нет, запись идёт как раньше); hosted-циклом — через AddGatedHostedFrom (тот же
    // экземпляр, что в DI: подписки на шину встают на него; гейт Testing не тащит
    // фоновый цикл в тесты).
    public void Register(IServiceCollection services, IConfiguration config)
    {
        services.AddSingleton<ChatSearchIndex>();
        services.AddSingleton<ChatSearchIndexer>();
        services.AddSingleton<IChatSearchChangeSink>(sp => sp.GetRequiredService<ChatSearchIndexer>());
        // CS-4: REST-поиск (scope, живая видимость, cursor). Контроллер берёт его
        // опциональной зависимостью: при выключенной подсистеме Register не зовётся,
        // сервиса в DI нет, и гейт отвечает 503 search_unavailable.
        services.AddSingleton<ChatSearchService>();
        services.AddGatedHostedFrom<ChatSearchIndexer>(
            config, sp => sp.GetRequiredService<ChatSearchIndexer>(), Key);
    }
}
