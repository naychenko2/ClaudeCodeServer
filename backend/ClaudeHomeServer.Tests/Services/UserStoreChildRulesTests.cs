using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Инварианты стора детского профиля без HTTP и хоста. Согласие ребёнка с правилами
/// (UserStore.AgreeChildRules, KM-B6b, ADR-041 ручка №7): инвариант гонки — первый вызов пишет
/// согласие (true), второй — false и не перезаписывает summary победителя; именно эту проверку
/// (UserStore.cs:679, «RulesAgreedAt is not null») HTTP-тест Agree_Parallel_OneWins не краснил
/// при её удалении. Поколение записи профиля (Г36): откат отказавшего PUT применяется только
/// к собственной записи, а двигают поколение все писатели, кроме SetChildTutorPersona.
/// </summary>
public class UserStoreChildRulesTests : IDisposable
{
    private readonly string _tempDir = Path.Combine(Path.GetTempPath(), "ccs-userstore-childrules_" + Guid.NewGuid().ToString("N"));

    public UserStoreChildRulesTests() => Directory.CreateDirectory(_tempDir);

    public void Dispose()
    {
        if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, recursive: true);
    }

    private UserStore NewStore() => new(
        new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
        }).Build(),
        new Helpers.FakeHostEnvironment(),
        NullLogger<UserStore>.Instance);

    // Ребёнок с профилем без согласия — с лимитом и тьютором: согласие их не трогает никогда.
    // Ключ тьютора — провижн-поле (Г38): SetChildProfile его из тела не пишет, поэтому ключ
    // закрепляется отдельной дверью, как это делает провижн.
    private static string SeedChild(UserStore store)
    {
        var user = store.Add("kid-store-" + Guid.NewGuid().ToString("N"), "password-1", "user");
        store.SetChildProfile(user.Id, new ChildProfile
        {
            Enabled = true,
            ProviderKey = "kids-api",
            Model = "sonnet",
            Spaces = { ["lessons"] = new SpaceLimits { DailyMinutes = 40 } },
            DailyBudgetUsd = 2m,
        }, resetRules: false).Should().BeTrue();
        store.SetChildTutorPersona(user.Id, "tutor-test", _ => false).Should().BeTrue();
        return user.Id;
    }

    [Fact]
    public async Task AgreeChildRules_ГонкаДвухВызовов_ПобедительОдин_SecondDoesNotOverwrite()
    {
        var store = NewStore();
        var id = SeedChild(store);
        var at = new DateTime(2026, 11, 17, 12, 0, 0, DateTimeKind.Utc);

        var results = await Task.WhenAll(
            Task.Run(() => store.AgreeChildRules(id, at, "первый итог")),
            Task.Run(() => store.AgreeChildRules(id, at, "второй итог")));

        results.Should().ContainSingle(r => r, "один вызов под локом выигрывает гонку")
            .And.ContainSingle(r => !r, "второй — уже согласовано");
        var stored = store.GetById(id)!.ChildMode!;
        stored.RulesAgreedAt.Should().Be(at);
        // Что именно победил — не детерминировано; детерминировано другое: в сторе итог
        // того, чей вызов вернул true, и ни одна гонка не даёт смесь двух итогов.
        stored.RulesSummary.Should().BeOneOf("первый итог", "второй итог");
    }

    [Fact]
    public void AgreeChildRules_Последовательно_ВторойFalseИНеПерезаписывает()
    {
        var store = NewStore();
        var id = SeedChild(store);
        var at = new DateTime(2026, 11, 17, 12, 0, 0, DateTimeKind.Utc);

        store.AgreeChildRules(id, at, "первые правила").Should().BeTrue();
        store.AgreeChildRules(id, at.AddMinutes(1), "вторые правила").Should().BeFalse();

        var stored = store.GetById(id)!.ChildMode!;
        stored.RulesAgreedAt.Should().Be(at, "второй вызов не двигает момент согласия");
        stored.RulesSummary.Should().Be("первые правила", "второй вызов не перезаписывает итог победителя");
    }

    [Fact]
    public void AgreeChildRules_ПишетТолькоПравила_ЛимитыИТьюторЦелы_ИНетПрофиляFalse()
    {
        var store = NewStore();
        var id = SeedChild(store);
        var at = new DateTime(2026, 11, 17, 12, 0, 0, DateTimeKind.Utc);

        store.AgreeChildRules(id, at, "договорились").Should().BeTrue();

        var stored = store.GetById(id)!.ChildMode!;
        stored.RulesAgreedAt.Should().Be(at);
        stored.RulesSummary.Should().Be("договорились");
        stored.Spaces["lessons"].DailyMinutes.Should().Be(40);
        stored.DailyBudgetUsd.Should().Be(2m);
        stored.TutorPersonaId.Should().Be("tutor-test");

        // Профиля нет — не «уже согласовано», а нечего писать: та же false,
        // вызывающий по живому состоянию отличит её от 409 (503).
        store.SetChildProfile(id, null, resetRules: false).Should().BeTrue();
        store.AgreeChildRules(id, at, "после удаления профиля").Should().BeFalse();
    }

    // Тело профиля ребёнка для сцен поколения (Г36): маршрут и лимит; тьютор и предметы — по случаю.
    private static ChildProfile Body(bool enabled = true,
        List<ChildSubject>? subjects = null) => new()
    {
        Enabled = enabled,
        ProviderKey = "kids-api",
        Model = "sonnet",
        TutorPersonaId = "tutor-test",
        Subjects = subjects ?? [],
        Spaces = { ["lessons"] = new SpaceLimits { DailyMinutes = 40 } },
        DailyBudgetUsd = 2m,
    };

    [Fact]
    public void RestoreChildProfile_ПослеЧужойЗаписи_НеПрименяется()
    {
        // Г36: откат — CAS по поколению записи. Между собственной записью и откатом прошла
        // чужая (согласие ребёнка): снимок НЕ применяется, живая запись остаётся целой.
        var store = NewStore();
        var id = SeedChild(store);
        var previous = store.GetById(id)!.ChildMode!;

        store.SetChildProfileChecked(id, Body(), resetRules: false, revokeRouteRisk: false,
            routeCheck: null, out _, out var generation, out _).Should().BeTrue("своя запись профиля");
        var at = new DateTime(2026, 11, 17, 12, 0, 0, DateTimeKind.Utc);
        store.AgreeChildRules(id, at, "чужое согласие").Should().BeTrue();

        store.RestoreChildProfile(id, previous, generation).Should().BeFalse(
            "поколение перекрыто чужой записью — откат не применяется");

        var live = store.GetById(id)!.ChildMode!;
        live.RulesSummary.Should().Be("чужое согласие", "снимок не лёг поверх живой записи");
        live.ProviderKey.Should().Be("kids-api");
    }

    [Fact]
    public void RestoreChildProfile_НеТрогаетПровижнПоле_КлючИзЖивойЗаписи()
    {
        // Г38, правило 5: откат по CAS не восстанавливает провижн-поле снимком — ключ берётся
        // из ЖИВОЙ записи, если живая его имеет. Иначе откат снял бы тьютора, закреплённого
        // в окне запроса, и оставил сироту. Мутация «откат восстанавливает снимок целиком»
        // (в том числе TutorPersonaId) — красный здесь.
        var store = NewStore();
        var id = SeedChild(store);
        var previous = store.GetById(id)!.ChildMode!; // ключ "tutor-test"
        store.SetChildProfileChecked(id, Body(), resetRules: false, revokeRouteRisk: false,
            routeCheck: null, out _, out var generation, out _).Should().BeTrue("своя запись профиля");
        // Живой ключ сменился в окне запроса: старый мёртв, новый — живой.
        store.SetChildTutorPersona(id, "tutor-new", pid => pid != "tutor-test").Should().BeTrue(
            "CAS по значению: старый ключ мёртв — закрепляем новый");

        store.RestoreChildProfile(id, previous, generation).Should().BeTrue(
            "поколение своё — откат применяется");

        var live = store.GetById(id)!.ChildMode!;
        live.TutorPersonaId.Should().Be("tutor-new", "ключ из живой записи, а не из снимка");
        live.DailyBudgetUsd.Should().Be(2m, "остальные поля — из снимка");
    }

    [Fact]
    public void Поколение_ДвигаютВсеПисателиКромеSetChildTutorPersona()
    {
        // Г36: поколение двигает каждый писатель детского профиля, доходящий до Save, — иначе
        // откат отказавшего PUT перекрыл бы чужую запись. Исключение одно — SetChildTutorPersona
        // (решение Александра 24.11 В1/В3): ключ закрепляет тот же PUT, и собственный провижн
        // иначе инвалидировал бы собственный откат.
        var store = NewStore();
        var at = new DateTime(2026, 11, 17, 12, 0, 0, DateTimeKind.Utc);
        var math = new ChildSubject { Id = "math", Label = "Математика", Glyph = "×÷", Color = "info" };

        // Сцена: своя запись профиля (поколение generation) → действие писателя → откат по нему.
        // true — писатель поколение двигал (откат не применился), false — не двигал.
        bool WriterMovedGeneration(ChildProfile before, Action<string, long> write)
        {
            var id = SeedChild(store);
            store.SetChildProfileChecked(id, before, resetRules: false, revokeRouteRisk: false,
                routeCheck: null, out _, out var generation, out _).Should().BeTrue("подготовительная запись");
            write(id, generation);
            return !store.RestoreChildProfile(id, Body(), generation);
        }

        WriterMovedGeneration(Body(), (id, _generation) => store
            .SetChildProfileChecked(id, Body(), false, false, null, out var _, out var _, out var _)
            .Should().BeTrue()).Should().BeTrue("SetChildProfileChecked");

        WriterMovedGeneration(Body(enabled: false), (id, _generation) =>
            store.EnableChildModeIfAbsentOrDisabled(id).Should().NotBeNull(
                "выключенный профиль включается — это запись")).Should().BeTrue("EnableChildModeIfAbsentOrDisabled");

        WriterMovedGeneration(Body(), (id, generation) =>
            store.RestoreChildProfile(id, Body(), generation).Should().BeTrue(
                "сам откат — тоже запись, применимая по своему поколению")).Should().BeTrue("RestoreChildProfile");

        WriterMovedGeneration(Body(), (id, _generation) =>
            store.DisableChildMode(id).Should().BeTrue()).Should().BeTrue("DisableChildMode");

        WriterMovedGeneration(Body(), (id, _generation) =>
            store.AgreeChildRules(id, at, "правила").Should().BeTrue()).Should().BeTrue("AgreeChildRules");

        WriterMovedGeneration(Body(), (id, _generation) =>
            store.SeedChildSubjectsIfEmpty(id, [math]).Should().BeTrue()).Should().BeTrue("SeedChildSubjectsIfEmpty");

        WriterMovedGeneration(Body(subjects: [math]), (id, _generation) =>
            store.MarkChildSubjectMigrated(id, "math").Should().BeTrue()).Should().BeTrue("MarkChildSubjectMigrated");

        // Единственное исключение: закрепление ключа тьютора поколение НЕ двигает.
        WriterMovedGeneration(Body(), (id, _generation) =>
            store.SetChildTutorPersona(id, "сосед-тьютор", _ => false).Should().BeTrue()).Should().BeFalse(
            "SetChildTutorPersona не двигает поколение: иначе свой провижн инвалидировал бы свой откат");
    }
}
