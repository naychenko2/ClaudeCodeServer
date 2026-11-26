namespace ClaudeHomeServer.Models;

/// <summary>
/// Что в продукте считается «живой» сессией.
///
/// Определение одно на всех потребителей: сводка главной (<c>HomeController</c>) и гейдж
/// <c>ccs.sessions.active</c>. До этого предикат жил локальной функцией в контроллере,
/// а телеметрия считала совсем другое — размер реестра сессий, то есть все чаты, когда-либо
/// созданные и не удалённые. График «активных сессий» показывал сотни и после рестарта
/// не падал, потому что мерил не то.
/// </summary>
public static class SessionLiveness
{
    /// <summary>
    /// Сессия работает или ждёт человека. Пустой новорождённый чат тоже висит в
    /// <see cref="SessionStatus.Starting"/> (процесс claude стартует лениво, при первом
    /// сообщении) — это не активность, поэтому Starting засчитывается только когда
    /// сообщения уже были.
    /// </summary>
    public static bool IsLive(this Session s) =>
        s.Status is SessionStatus.Working or SessionStatus.Waiting
        || (s.Status is SessionStatus.Starting && s.MessageCount > 0);

    /// <summary>
    /// Есть ли в записи чата персистентные признаки содержания: хоть одно сообщение
    /// человека, директива процесса, карточка ленты или отметка «чат занят». Пустой
    /// новорождённый чат (их нет) — не «оборванный ход»: процесса никогда не было.
    /// Тот же ряд признаков, что «пусто» в <c>ChatVisibility</c>; там дополнительно
    /// живая лента <c>Accumulator</c> — при загрузке реестра сессий её ещё нет, поэтому
    /// здесь только то, что лежит на диске в самом <c>Session</c>.
    /// </summary>
    public static bool HasContentEvidence(this Session s) =>
        s.MessageClaimed == true || s.MessageCount > 0
        || s.LastMessage is not null || s.LastUserMessageAt is not null;
}
