using System.Text.RegularExpressions;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Deploy;

// Сторож compose-файлов площадки Selectel (deploy/selectel/*-compose.yml: Dify, OnlyOffice,
// FreeLLMAPI) — доработка Р17 по ревью 69bb94fc. Инварианты из шапок самих файлов:
//   - порты публикуются только на 127.0.0.1: опубликованный Docker'ом порт идёт мимо ufw,
//     и «0.0.0.0:5432» открыл бы базу в интернет; network_mode: host — тот же обход;
//   - образы только с тегом версии, не latest: плавающий тег меняет версию при pull молча;
//   - секреты только обязательными ${VAR:?}: пустой INIT_PASSWORD Dify 1.20 считает
//     «проверка не нужна» и отдаёт /install любому процессу хоста. Значение по умолчанию
//     (${VAR:-…}) допустимо лишь у путей данных *_DATA_DIR.
// Без хоста — Fast. Мутации: вписать в dify-compose.yml порт "0.0.0.0:5432:5432", образ
// postgres:latest, вернуть ${INIT_PASSWORD:-} — каждая краснит свой тест.
public class SelectelComposeGuardTests
{
    private static IReadOnlyList<string> ComposeFiles()
    {
        var dir = Path.GetDirectoryName(TestRepoFiles.RepoFile("deploy/selectel/README.md"))!;
        var files = Directory.GetFiles(dir, "*-compose.yml").OrderBy(f => f, StringComparer.Ordinal).ToList();
        // Без файлов сторож прошёл бы вакуумно: состав площадки известен.
        files.Select(Path.GetFileName).Should().Contain(new[]
        {
            "dify-compose.yml", "onlyoffice-compose.yml", "freellmapi-compose.yml",
        });
        return files;
    }

    // Текст без строк-комментариев: в шапках упоминаются и 0.0.0.0, и ${VAR:?}.
    private static string Directives(string file) => string.Join('\n',
        File.ReadAllLines(file).Where(l => !l.TrimStart().StartsWith('#'))) + "\n";

    [Fact]
    public void Порты_ТолькоНаLoopback()
    {
        foreach (var file in ComposeFiles())
        {
            var text = Directives(file);
            var name = Path.GetFileName(file);

            Regex.IsMatch(text, @"(?m)^\s*network_mode:\s*""?host").Should()
                .BeFalse($"{name}: network_mode host публикует все порты контейнера мимо ufw");

            // Каждый элемент каждого блока ports; длинный синтаксис (target/published)
            // не начинается с 127.0.0.1 и краснит — в безопасную сторону.
            var entries = Regex.Matches(text, @"(?m)^[ \t]*ports:[ \t]*\n((?:[ \t]*-[ \t]*.+\n)+)")
                .SelectMany(m => Regex.Matches(m.Groups[1].Value, @"(?m)^[ \t]*-[ \t]*""?([^""\s]+)")
                    .Select(e => e.Groups[1].Value))
                .ToList();
            entries.Should().NotBeEmpty($"{name}: у сервиса площадки один опубликованный порт на loopback");
            entries.Should().OnlyContain(p => p.StartsWith("127.0.0.1:"),
                $"{name}: порт публикуется только на 127.0.0.1, наружу — только через Caddy или SSH-туннель");
        }
    }

    [Fact]
    public void Образы_СТегомВерсииНеLatest()
    {
        foreach (var file in ComposeFiles())
        {
            var name = Path.GetFileName(file);
            var images = Regex.Matches(Directives(file), @"(?m)^\s*image:\s*""?([^""\s]+)")
                .Select(m => m.Groups[1].Value).ToList();
            images.Should().NotBeEmpty($"{name}: без образов сторож прошёл бы вакуумно");

            foreach (var image in images)
            {
                var reference = image.Split('@')[0];
                var lastSegment = reference[(reference.LastIndexOf('/') + 1)..];
                var colon = lastSegment.IndexOf(':');
                colon.Should().BePositive($"{name}: образ «{image}» без тега — при pull приедет latest");
                var tag = lastSegment[(colon + 1)..];
                tag.Should().NotBe("latest", $"{name}: образ «{image}» на плавающем теге");
                tag.Should().MatchRegex(@"\d", $"{name}: тег «{tag}» образа «{image}» — не версия");
            }
        }
    }

    [Fact]
    public void Переменные_ОбязательныеКромеПутейДанных()
    {
        foreach (var file in ComposeFiles())
        {
            var name = Path.GetFileName(file);
            // $${…} — экранированный доллар (переменные nginx/shell внутри контейнера), не подстановка compose.
            var refs = Regex.Matches(Directives(file), @"(?<!\$)\$\{([A-Za-z_][A-Za-z0-9_]*)(:?[-?+])?")
                .Select(m => (Var: m.Groups[1].Value, Op: m.Groups[2].Value))
                .ToList();
            refs.Should().NotBeEmpty($"{name}: у сервиса площадки есть хотя бы один секрет из .env");

            foreach (var (variable, op) in refs.Where(r => r.Op.EndsWith('-')).Distinct())
                variable.Should().EndWith("_DATA_DIR",
                    $"{name}: значение по умолчанию (${{{variable}{op}…}}) допустимо только у путей данных — секрет обязан быть ${{VAR:?}}");

            // Хотя бы одно вхождение ${VAR:?} на переменную: compose отвергает весь файл,
            // поэтому остальные ссылки на неё могут быть голыми ${VAR}.
            foreach (var variable in refs.Select(r => r.Var).Distinct().Where(v => !v.EndsWith("_DATA_DIR", StringComparison.Ordinal)))
                refs.Should().Contain(r => r.Var == variable && r.Op == ":?",
                    $"{name}: без ${{{variable}:?}} compose стартует с пустым {variable}");
        }
    }
}
