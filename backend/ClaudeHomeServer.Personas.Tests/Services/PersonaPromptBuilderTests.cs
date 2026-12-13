using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Prompts;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Сборка системного промпта персоны: секции контракта (P1) + дисциплина провайдера (P2)
public class PersonaPromptBuilderTests
{
    private static Persona MakePersona(PersonaContract? contract = null, string? systemPrompt = null,
        string? greeting = null) => new()
        {
            Name = "Марк",
            Role = "Ревьюер",
            Description = "строгая проверка кода",
            SystemPrompt = systemPrompt,
            Contract = contract,
            Greeting = greeting,
        };

    private static string Build(Persona p, string providerKey = "claude",
        bool switched = false, bool greeted = false) =>
        PersonaPromptBuilder.BuildCore(p, providerKey, switched, greeted);

    [Fact]
    public void БезКонтракта_LegacySystemPrompt_ЕдинымБлоком()
    {
        var prompt = Build(MakePersona(systemPrompt: "Ты строг, но справедлив."));

        prompt.Should().StartWith("Ты — Ревьюер по имени Марк, строгая проверка кода.");
        prompt.Should().Contain("Ты строг, но справедлив.");
        prompt.Should().NotContain("## Характер");
    }

    [Fact]
    public void Контракт_ПриоритетнееLegacySystemPrompt()
    {
        var persona = MakePersona(
            contract: new PersonaContract { Character = "Ты дотошный и въедливый." },
            systemPrompt: "СТАРЫЙ ТЕКСТ ХАРАКТЕРА");

        var prompt = Build(persona);

        prompt.Should().Contain("## Характер\nТы дотошный и въедливый.");
        prompt.Should().NotContain("СТАРЫЙ ТЕКСТ ХАРАКТЕРА");
    }

    [Fact]
    public void ПустойКонтракт_ЭквивалентенLegacy()
    {
        var persona = MakePersona(
            contract: new PersonaContract { Character = "  ", MustDo = ["", " "] },
            systemPrompt: "Legacy-характер.");

        Build(persona).Should().Contain("Legacy-характер.");
    }

    [Fact]
    public void ПустыеСлоты_СекцииПропускаются()
    {
        var persona = MakePersona(contract: new PersonaContract { Character = "Ты краток." });

        var prompt = Build(persona);

        prompt.Should().Contain("## Характер");
        prompt.Should().NotContain("## Тон");
        prompt.Should().NotContain("## Всегда");
        prompt.Should().NotContain("## Никогда");
        prompt.Should().NotContain("## Формат ответов");
        prompt.Should().NotContain("## Примеры твоих реплик");
    }

    [Fact]
    public void ВсеСлоты_КаждыйВСвоейСекции()
    {
        var persona = MakePersona(contract: new PersonaContract
        {
            Character = "Ты дотошный.",
            Tone = "сухо и по делу",
            MustDo = ["Выноси вердикт первым", "Сортируй замечания по важности"],
            MustNot = ["Не переписывай чужую работу"],
            OutputFormat = "Вердикт, затем до трёх замечаний.",
            SpeechExamples = ["Принято. Одно замечание по краевому случаю."],
        });

        var prompt = Build(persona);

        prompt.Should().Contain("## Тон\nсухо и по делу");
        prompt.Should().Contain("## Всегда\n- Выноси вердикт первым\n- Сортируй замечания по важности");
        prompt.Should().Contain("## Никогда\n- Не переписывай чужую работу");
        prompt.Should().Contain("## Формат ответов\nВердикт, затем до трёх замечаний.");
        prompt.Should().Contain("## Примеры твоих реплик\n> Принято. Одно замечание по краевому случаю.");
        prompt.Should().Contain("образцы стиля, а не готовые ответы");
    }

    [Fact]
    public void Инструкция_ОтдельнойСекциейПослеОстальныхСлотов()
    {
        var persona = MakePersona(contract: new PersonaContract
        {
            Character = "Ты дотошный.",
            Instructions = "### Протокол\n1. Прочитай план.\n2. Вынеси вердикт.",
        });

        var prompt = Build(persona);

        prompt.Should().Contain("## Инструкция\n### Протокол\n1. Прочитай план.\n2. Вынеси вердикт.");
        prompt.IndexOf("## Инструкция").Should().BeGreaterThan(prompt.IndexOf("## Характер"));
    }

    [Fact]
    public void ТолькоИнструкция_КонтрактНеПустой()
    {
        // Контракт из одной инструкции — не legacy-режим: SystemPrompt игнорируется
        var persona = MakePersona(
            contract: new PersonaContract { Instructions = "Полный регламент роли." },
            systemPrompt: "СТАРЫЙ ТЕКСТ");

        var prompt = Build(persona);

        prompt.Should().Contain("## Инструкция\nПолный регламент роли.");
        prompt.Should().NotContain("СТАРЫЙ ТЕКСТ");
    }

    [Theory]
    [InlineData(false, "Привет! Что проверить?", false)] // greeted=false — секции нет
    [InlineData(true, null, false)]                      // приветствие пустое — секции нет
    [InlineData(true, "Привет! Что проверить?", true)]   // оба условия — секция есть
    public void GreetedСекция_ТолькоПриGreetedИНепустомПриветствии(bool greeted, string? greeting, bool expected)
    {
        var prompt = Build(MakePersona(greeting: greeting), greeted: greeted);

        prompt.Contains("не здоровайся повторно").Should().Be(expected);
        if (expected) prompt.Should().Contain("«Привет! Что проверить?»");
    }

    [Fact]
    public void Switched_ДобавляетОговоркуПроЧужиеОтветы()
    {
        Build(MakePersona()).Should().NotContain("другой собеседник");
        Build(MakePersona(), switched: true)
            .Should().Contain("мог отвечать другой собеседник");
    }

    [Fact]
    public void Дисциплина_Claude_КраткостьИПрагматизм()
    {
        var prompt = Build(MakePersona(), providerKey: "claude");

        prompt.Should().Contain(PersonaPromptBuilder.Brevity);
        prompt.Should().Contain(PersonaPromptBuilder.LeastChange);
        prompt.Should().NotContain(PersonaPromptBuilder.Verification);
        prompt.Should().NotContain(PersonaPromptBuilder.NeverRules);
        prompt.Should().NotContain(PersonaPromptBuilder.AntiSlop);
        prompt.Should().NotContain(PersonaPromptBuilder.FiveFailures);
    }

    [Fact]
    public void Дисциплина_DeepSeek_ПолныйНаборССамопроверкой()
    {
        var prompt = Build(MakePersona(), providerKey: "deepseek");

        prompt.Should().Contain(PersonaPromptBuilder.Brevity);
        prompt.Should().Contain(PersonaPromptBuilder.Verification);
        prompt.Should().Contain(PersonaPromptBuilder.SelfCheck);
        prompt.Should().Contain(PersonaPromptBuilder.TurnIntent);
        prompt.Should().Contain(PersonaPromptBuilder.NeverRules);
        prompt.Should().Contain(PersonaPromptBuilder.AntiSlop);
        prompt.Should().NotContain(PersonaPromptBuilder.LeastChange);
    }

    [Fact]
    public void Дисциплина_Glm_КалибровкаБезДостоверности()
    {
        var prompt = Build(MakePersona(), providerKey: "glm");

        prompt.Should().Contain(PersonaPromptBuilder.Brevity);
        prompt.Should().NotContain(PersonaPromptBuilder.Verification);
        prompt.Should().Contain(PersonaPromptBuilder.FiveFailures);
        prompt.Should().Contain(PersonaPromptBuilder.OutcomeFirst);
        prompt.Should().Contain(PersonaPromptBuilder.NeverRules);
        prompt.Should().Contain(PersonaPromptBuilder.AntiSlop);
    }

    [Fact]
    public void Дисциплина_НеизвестныйПровайдер_КраткостьИГраницы()
    {
        var prompt = Build(MakePersona(), providerKey: "someprovider");

        prompt.Should().Contain(PersonaPromptBuilder.Brevity);
        prompt.Should().NotContain(PersonaPromptBuilder.Verification);
        prompt.Should().Contain(PersonaPromptBuilder.NeverRules);
        prompt.Should().NotContain(PersonaPromptBuilder.AntiSlop);
    }

    [Fact]
    public void Идентификатор_ПерсоныВыводитсяВПромпт()
    {
        var persona = MakePersona();
        var prompt = Build(persona);

        prompt.Should().Contain("идентификатор персоны (personaId)")
            .And.Contain(persona.Id)
            .And.Contain("не разыскивая себя через personas_list");
    }

    [Fact]
    public void БезРоли_ПредставлениеТолькоПоИмени()
    {
        var persona = new Persona { Name = "Ада" };

        Build(persona).Should().StartWith("Ты — Ада.");
    }

    // --- Пол персоны (Gender): сигнал рода в промпте ---

    [Fact]
    public void Build_FemalePersona_InsertsFemalePhrase()
    {
        var persona = new Persona { Name = "Кира", Gender = PersonaGender.Female };

        var prompt = Build(persona);

        prompt.Should().Contain("женщина");
        prompt.Should().Contain("женском роде");
    }

    [Fact]
    public void Build_MalePersona_InsertsMalePhrase()
    {
        var persona = new Persona { Name = "Марк", Gender = PersonaGender.Male };

        var prompt = Build(persona);

        prompt.Should().Contain("мужчина");
        prompt.Should().Contain("мужском роде");
    }

    [Fact]
    public void Build_UnspecifiedPersona_NoGenderSignal()
    {
        // Gender не задан (дефолт) и явный Unspecified — сигнал рода в промпт не попадает
        var unspecified = new Persona { Name = "Марк" };
        var explicitUnspecified = new Persona { Name = "Марк", Gender = PersonaGender.Unspecified };

        foreach (var p in new[] { unspecified, explicitUnspecified })
        {
            var prompt = Build(p);
            prompt.Should().NotContain("женщина");
            prompt.Should().NotContain("мужчина");
        }
    }

    // Мутационный: точная родовая фраза обязана попасть в вывод; убрать/изменить вставку — красный
    [Fact]
    public void Build_FemalePersona_Mutation_ExactPhrasePresent()
    {
        var persona = new Persona { Name = "Кира", Gender = PersonaGender.Female };

        Build(persona).Should().Contain("Ты отвечаешь как женщина: о себе говори в женском роде.");
    }

    // --- Голосовой режим (voiceMode) ---

    [Fact]
    public void VoiceMode_ОговоркаПоследнимБлокомСлоя()
    {
        var persona = MakePersona(contract: new PersonaContract
        {
            Character = "Ты дотошный.",
            OutputFormat = "Вердикт, затем до трёх замечаний.",
        });

        var prompt = PersonaPromptBuilder.BuildCore(persona, "claude",
            switched: false, greeted: false, voiceMode: true);

        // Оговорка обязана стоять ПОСЛЕДНЕЙ: ниже «Формата ответов» и блока personaId,
        // иначе формат персоны перебьёт голосовое правило
        prompt.Should().EndWith(VoicePrompts.PersonaOverride);
        prompt.IndexOf(VoicePrompts.PersonaOverride)
            .Should().BeGreaterThan(prompt.IndexOf("## Формат ответов"));
    }

    [Fact]
    public void БезVoiceMode_ОговоркиНет()
    {
        Build(MakePersona()).Should().NotContain(VoicePrompts.PersonaOverride);
    }

    // Стиль digest: формат персоны НЕ отменяется — коротко только внутри блока <voice>.
    // Перепутать оговорки нельзя: talk-версия заставила бы отвечать коротко и на экране
    [Fact]
    public void VoiceStyleDigest_СвояОговоркаВместоРазговорной()
    {
        var persona = MakePersona(contract: new PersonaContract
        {
            Character = "Ты дотошный.",
            OutputFormat = "Вердикт, затем до трёх замечаний.",
        });

        var prompt = PersonaPromptBuilder.BuildCore(persona, "claude",
            switched: false, greeted: false, voiceMode: true,
            voiceStyle: ClaudeHomeServer.Models.VoiceStyles.Digest);

        prompt.Should().EndWith(VoicePrompts.DigestPersonaOverride);
        prompt.Should().NotContain(VoicePrompts.PersonaOverride);
        prompt.IndexOf(VoicePrompts.DigestPersonaOverride)
            .Should().BeGreaterThan(prompt.IndexOf("## Формат ответов"));
    }

    // Пустой и битый стиль — разговор: старые чаты ведут себя как раньше
    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("shout")]
    public void VoiceStyleПустойИлиМусор_ЭтоРазговорнаяОговорка(string? style)
    {
        var prompt = PersonaPromptBuilder.BuildCore(MakePersona(), "claude",
            switched: false, greeted: false, voiceMode: true, voiceStyle: style);

        prompt.Should().EndWith(VoicePrompts.PersonaOverride);
    }

    // --- Наследование контракта от специальности (PersonaContractInheritance, B1a2) ---
    // Контракт-пресет живёт в записи реестра специальностей-данных (ISpecialtyRegistry),
    // в коде текстов нет. Персона со SpecialtyKey резолвится через реестр, запись даёт
    // Contract в BuildCore; Persona.Contract не гидрируется.

    private sealed class RegistryStub(params SpecialtyDefinition[] entries) : ISpecialtyRegistry
    {
        private readonly Dictionary<string, SpecialtyDefinition> _byKey =
            entries.ToDictionary(e => e.Key, StringComparer.OrdinalIgnoreCase);

        public IReadOnlyList<SpecialtyDefinition> All() => _byKey.Values.ToList();

        public bool TryGetByKey(string? key, out SpecialtyDefinition definition)
        {
            definition = null!;
            return !string.IsNullOrWhiteSpace(key) && _byKey.TryGetValue(key.Trim(), out definition!);
        }

        public ResolvedSpecialty Resolve(Persona persona)
        {
            var key = string.IsNullOrWhiteSpace(persona.SpecialtyKey)
                ? SpecialtyCatalog.KeyOf(persona.Specialty)
                : persona.SpecialtyKey.Trim();
            if (TryGetByKey(key, out var definition))
                return new ResolvedSpecialty(definition.Key, definition.Label, true,
                    definition.Base, definition.Contract, definition);
            if (SpecialtyCatalog.TryGetByKey(key, out var entry))
                return new ResolvedSpecialty(entry.Key, entry.Label, false, entry.Specialty);
            return new ResolvedSpecialty(key, key, false, PersonaSpecialty.None);
        }
    }

    private const string Key = "localCorrectnessReviewer";

    private static Persona MakeKeyPersona(PersonaContract? contract, string? systemPrompt = null) => new()
    {
        Name = "Пилот",
        Role = "Ревьюер",
        Specialty = PersonaSpecialty.None,
        SpecialtyKey = Key,
        Contract = contract,
        SystemPrompt = systemPrompt,
    };

    private static PersonaContract PresetContract() => new()
    {
        Character = "Ты — пилотный ревьюер корректности.",
        Tone = "Кратко и предметно; отделяешь факт от гипотезы.",
        MustDo = ["Зафиксируй scope и base/head SHA.", "Проверь потребителей через codegraph."],
        MustNot = ["Не редактируй код."],
        OutputFormat = "По каждому случаю — вердикт и список находок.",
        SpeechExamples = ["Major: строка меняет порядок записи и обработки."],
    };

    private static SpecialtyDefinition Entry(PersonaContract contract) => new()
    {
        Key = Key,
        Label = "Локальный ревьюер корректности",
        Base = PersonaSpecialty.Reviewer,
        Icon = "shield",
        Color = "red",
        Contract = contract,
    };

    // Сборка через реестр — как в бою: Build резолвит запись и передаёт Contract в BuildCore.
    private static string BuildWithRegistry(Persona persona, ISpecialtyRegistry registry) =>
        new PersonaPromptBuilder(new LlmProviderRegistry(TestConfig.Build()), registry)
            .Build(persona, model: null);

    private static string BuildKey(Persona persona, PersonaContract? preset = null) =>
        BuildWithRegistry(persona, new RegistryStub(Entry(preset ?? PresetContract())));

    // Контракт из записи: пустой контракт персоны → все слоты берутся из записи реестра
    [Fact]
    public void Контракт_ИзЗаписиРеестра_ПустойКонтрактПерсоны()
    {
        var prompt = BuildKey(MakeKeyPersona(contract: null));

        prompt.Should().Contain("## Характер\nТы — пилотный ревьюер корректности.");
        prompt.Should().Contain("## Тон\nКратко и предметно; отделяешь факт от гипотезы.");
        prompt.Should().Contain("## Всегда\n- Зафиксируй scope и base/head SHA.");
        prompt.Should().Contain("## Никогда\n- Не редактируй код.");
        prompt.Should().Contain("## Формат ответов\nПо каждому случаю — вердикт и список находок.");
        prompt.Should().Contain("> Major: строка меняет порядок записи и обработки.");
        // Встроенная специальность контракта не даёт
        var reviewer = BuildWithRegistry(
            new Persona { Name = "Глеб", Role = "Ревьюер", Specialty = PersonaSpecialty.Reviewer },
            new RegistryStub(Entry(PresetContract())));
        reviewer.Should().NotContain("пилотный ревьюер корректности");
    }

    [Fact]
    public void Наследование_НепустойСлотПерсоныПобеждаетЦеликом()
    {
        // Все слоты заполнены у персоны — пресет ни к чему не примыкает, списки не склеиваются
        var persona = MakeKeyPersona(new PersonaContract
        {
            Character = "Свой характер персоны.",
            Tone = "свой тон",
            MustDo = ["Своё правило"],
            MustNot = ["Свой запрет"],
            OutputFormat = "свой формат",
            SpeechExamples = ["свой пример"],
        });

        var prompt = BuildKey(persona);

        prompt.Should().Contain("## Характер\nСвой характер персоны.");
        prompt.Should().Contain("## Тон\nсвой тон");
        prompt.Should().Contain("## Всегда\n- Своё правило");
        prompt.Should().Contain("## Никогда\n- Свой запрет");
        prompt.Should().Contain("## Формат ответов\nсвой формат");
        prompt.Should().Contain("> свой пример");
        // Тексты записи никуда не просачиваются
        prompt.Should().NotContain("пилотный ревьюер корректности");
        prompt.Should().NotContain("Кратко и предметно");
        prompt.Should().NotContain("Зафиксируй scope");
        prompt.Should().NotContain("Не редактируй код");
        prompt.Should().NotContain("По каждому случаю");
        prompt.Should().NotContain("Major: строка меняет порядок");
    }

    [Fact]
    public void Наследование_ПустойСлотБерётсяОтЗаписи()
    {
        // Пустой контракт персоны при специальности-ключе — весь контракт от записи реестра
        var persona = MakeKeyPersona(contract: null);

        var prompt = BuildKey(persona);

        prompt.Should().Contain("## Характер\nТы — пилотный ревьюер корректности.");
        prompt.Should().Contain("## Тон\nКратко и предметно; отделяешь факт от гипотезы.");
        prompt.Should().Contain("Зафиксируй scope и base/head SHA");
        prompt.Should().Contain("Не редактируй код");
        prompt.Should().Contain("## Формат ответов\nПо каждому случаю — вердикт и список находок.");
        prompt.Should().Contain("> Major: строка меняет порядок записи и обработки");
    }

    [Fact]
    public void Наследование_ОчисткаСлотаВозвращаетНаследование()
    {
        // Слот, очищенный на персоне (пустая строка), снова берётся от записи;
        // непустой слот персоны при этом остаётся своим
        var persona = MakeKeyPersona(new PersonaContract
        {
            Character = "",
            Tone = "свой тон",
        });

        var prompt = BuildKey(persona);

        prompt.Should().Contain("## Характер\nТы — пилотный ревьюер корректности.",
            "пустая строка — не слот персоны, а «наследовать»");
        prompt.Should().Contain("## Тон\nсвой тон");
        prompt.Should().NotContain("Кратко и предметно", "тон персоны непуст — пресет не применяется");
    }

    [Fact]
    public void Наследование_СписокИзПустыхСтрок_ЭтоНаследовать()
    {
        // Список персоны, состоящий только из пустых строк, считается пустым слотом:
        // список записи подставляется целиком (хвост ревью R-R1B1, пункт 2)
        var persona = MakeKeyPersona(new PersonaContract
        {
            MustDo = [""],
            MustNot = [" ", ""],
        });

        var prompt = BuildKey(persona);

        prompt.Should().Contain("## Всегда\n- Зафиксируй scope и base/head SHA.");
        prompt.Should().Contain("## Никогда\n- Не редактируй код.");
    }

    [Fact]
    public void Наследование_LegacyПерсонаНеНаследует()
    {
        // Legacy-персона (контракт пуст, SystemPrompt непуст) не наследует ничего:
        // её характер живёт единым блоком SystemPrompt
        var persona = MakeKeyPersona(contract: null, systemPrompt: "Старый характер.");

        var prompt = BuildKey(persona);

        prompt.Should().Contain("Старый характер.");
        prompt.Should().NotContain("пилотный ревьюер корректности");
    }

    [Fact]
    public void Наследование_БезПресетаВыводПрежний()
    {
        // Без пресета Effective возвращает контракт персоны КАК ЕСТЬ (та же ссылка),
        // и вывод BuildCore не зависит от специальности
        var contract = new PersonaContract { Character = "Ты дотошный." };
        PersonaContractInheritance.Effective(contract, null, null)
            .Should().BeSameAs(contract, "без пресета контракт не подменяется");

        // Одна и та же персона (тот же personaId в выводе): смена встроенной специальности
        // без контракта в реестре не меняет вывод
        var persona = new Persona
        {
            Name = "Пилот", Role = "Ревьюер", Specialty = PersonaSpecialty.Reviewer, Contract = contract,
        };
        var registry = new RegistryStub();
        var reviewer = BuildWithRegistry(persona, registry);
        persona.Specialty = PersonaSpecialty.Analyst;
        var analyst = BuildWithRegistry(persona, registry);
        reviewer.Should().Be(analyst, "у специальностей без записи вывод совпадает");
        reviewer.Should().Contain("## Характер\nТы дотошный.");
        reviewer.Should().NotContain("пилотный ревьюер");
    }

    [Fact]
    public void Наследование_КонтрактНеГидрируетсяВПерсону()
    {
        // На выдаче (и после Build) Persona.Contract остаётся прежним: форма не должна
        // сохранить унаследованное как своё — иначе дубль вернётся при правке
        var persona = MakeKeyPersona(contract: null);

        BuildKey(persona);

        persona.Contract.Should().BeNull("унаследованное не гидрируется в Persona.Contract");

        var filled = MakeKeyPersona(new PersonaContract { Character = "Свой." });
        BuildKey(filled);
        filled.Contract!.MustDo.Should().BeNull("слоты записи не дописываются в контракт персоны");
        filled.Contract.Character.Should().Be("Свой.");
    }

    [Fact]
    public void Наследование_СпискиЗаписиНеОтдаютсяСсылкой()
    {
        // Effective копирует списки пресета: мутация результата не меняет запись реестра
        // (хвост ревью R-R1B1, пункт 3)
        var preset = PresetContract();
        var merged = PersonaContractInheritance.Effective(null, null, preset)!;

        merged.MustDo.Should().Equal(preset.MustDo);
        merged.MustDo.Should().NotBeSameAs(preset.MustDo);
        merged.MustDo!.Add("Чужое правило");
        preset.MustDo.Should().NotContain("Чужое правило");
    }

    // --- Унаследованная роль в строке идентичности (эпик 95956633, хвосты плана v2) ---
    // Роль в промпте хода считается той же точкой PersonaDisplayResolver, что REST
    // и MCP: флаг Role → подпись специальности; явные «свои» и записи без признака
    // не меняются; источника нет — fail-safe на собственную роль персоны.

    private static Persona InheritingPersona(bool? role)
    {
        var persona = MakeKeyPersona(contract: PresetContract());
        if (role is not null) persona.Inheritance = new PersonaInheritance { Role = role, Avatar = false };
        return persona;
    }

    [Fact]
    public void Промпт_УнаследованнаяРоль_ПодписьСпециальности()
    {
        var prompt = BuildKey(InheritingPersona(role: true));

        prompt.Should().StartWith("Ты — Локальный ревьюер корректности по имени Пилот",
            "унаследованная роль в промпте хода — подпись записи специальности");
    }

    [Fact]
    public void Промпт_ЯвноСвояРоль_БезИзменений()
    {
        var prompt = BuildKey(InheritingPersona(role: false));

        prompt.Should().StartWith("Ты — Ревьюер по имени Пилот",
            "явное «своё» значение персоны не подменяется подписью специальности");
    }

    [Fact]
    public void Промпт_ЗаписьБезПризнака_СвояРольКакПрежде()
    {
        // MakeKeyPersona не ставит Inheritance — запись без признака (старая форма)
        var prompt = BuildKey(InheritingPersona(role: null));

        prompt.Should().StartWith("Ты — Ревьюер по имени Пилот");
    }

    [Fact]
    public void Промпт_ФлагЕсть_ИсточникаНет_FailSafeНаСвоюРоль()
    {
        // Флаг Role=true, но SpecialtyKey неизвестна реестру и каталогу —
        // fail-safe на собственную роль персоны (решение шага 2)
        var persona = MakeKeyPersona(contract: PresetContract());
        persona.Inheritance = new PersonaInheritance { Role = true, Avatar = false };

        var prompt = BuildWithRegistry(persona, new RegistryStub());

        prompt.Should().StartWith("Ты — Ревьюер по имени Пилот",
            "без источника специальности роль остаётся собственной");
    }

    [Fact]
    public void Промпт_Сабагент_ТожеВидитУнаследованнуюРоль()
    {
        // BuildForSubagent — промпт .md-файла сабагента: та же строка идентичности
        var builder = new PersonaPromptBuilder(new LlmProviderRegistry(TestConfig.Build()),
            new RegistryStub(Entry(PresetContract())));

        builder.BuildForSubagent(InheritingPersona(role: true))
            .Should().StartWith("Ты — Локальный ревьюер корректности по имени Пилот");
    }
}
