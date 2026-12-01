using ClaudeHomeServer.Services.Composition;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Services.ChatSearch;

// Вертикаль поиска по чатам (разрез 2026-11 «быстрый поиск по чатам», шаг CS-1):
// каркас отключаемой вертикали. Источники истины не переносим: текст остаётся в
// history.json, названия/права — живые (Session/Project), SQLite держит только
// производный текстовый индекс содержимого.
//
// CS-1: сервисов у вертикали ещё нет — FTS-схема и драйвер SQLite (CS-2), индексер с
// очередью и reconcile (CS-3), контроллер с scope/cursor/видимостью (CS-4). Register
// поэтому пуст, и регистрация держит факт активности в сторе панели «Компоненты»:
// при выключении Register не вызывается, обязательных зависимостей от вертикали вне
// неё нет (шов IChatSearchSource — безусловный Main-адаптер в CoreSeamsGlue).
//
// Отключаемость по ADR-014: при `Subsystems:chat-search:Enabled=false` Register не
// вызывается. ApplicationPart модели Plugins: контроллер CS-2 в этой сборке попадает
// в MVC автоматически (скан referenced-сборок), и при выключении отвечает честным 503,
// а не случайным 404.
public sealed class ChatSearchSubsystem : IAppSubsystem
{
    public string Key => "chat-search";

    public string Title => "Поиск по чатам";

    public string Description =>
        "Локальный SQLite FTS5-индекс содержимого чатов: производный, вне бэкапа, пересобирается.";

    // CS-1: сервисов ещё нет — заполняется CS-2/CS-3 (SQLite-драйвер, индексер).
    // Пустой Register честно держит факт активности в сторе; при выключенной подсистеме
    // сюда не доходит (AddSubsystems ставит RecordDisabled до Register).
    public void Register(IServiceCollection services, IConfiguration config)
    {
    }
}
