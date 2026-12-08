using ClaudeHomeServer.Services.Llm.Claude;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Пояс чатов: значение CCS_CHAT_TZ процесса сервера уходит в TZ процесса CLI хода только
// IANA-зоной; пусто или мусор — TZ не ставим, ход живёт как раньше.
public class ClaudeSessionChatTimeZoneTests
{
    [Theory]
    [InlineData("America/New_York", "America/New_York")]
    [InlineData("  Europe/Moscow ", "Europe/Moscow")]
    [InlineData("UTC", "UTC")]
    public void IanaЗона_УходитВTZ(string configured, string expected) =>
        ClaudeSession.ChatTimeZone(configured).Should().Be(expected);

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("   ")]
    [InlineData("Mars/Olympus_Mons")]
    public void НеЗаданаИлиНеЗона_TZНеСтавим(string? configured) =>
        ClaudeSession.ChatTimeZone(configured).Should().BeNull();
}
