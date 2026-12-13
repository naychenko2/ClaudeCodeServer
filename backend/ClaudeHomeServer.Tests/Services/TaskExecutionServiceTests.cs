using ClaudeHomeServer.Filters;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Knowledge;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Skills;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;

namespace ClaudeHomeServer.Tests.Services;

// Тесты чистой логики Claude-исполнителя: маппинг result → итог задачи и уведомления.
// Полный пайплайн (запуск сессии) требует claude.exe и здесь не гоняется.
public class TaskExecutionServiceTests
{
    private static ResultMessage Result(string subtype) =>
        new(subtype, DurationMs: 100, NumTurns: 1, Usage: null, TotalCostUsd: null);

    // ─── result → success/error ──────────────────────────────────────────────

    [Theory]
    [InlineData("success", true)]
    [InlineData("error", false)]
    [InlineData("error_max_turns", true)] // не "error" буквально — считается успехом хода
    public void IsSuccess_ПоSubtype(string subtype, bool expected)
    {
        TaskExecutionService.IsSuccess(Result(subtype)).Should().Be(expected);
    }

    // ─── Гейты запуска эпика фичи (шаг 1.4) ──────────────────────────────────
    // Эпик — контейнер фичи, а не работа: исполнителем не запускается. Два гейта:
    // Role=feature без FeatureId — противоречие данных; Role=feature — эпик, вести
    // фичу задачами шага/ревью/проверки. Оба возвращают текст отказа, null — не эпик.

    [Fact]
    public void FeatureEpicLaunchRefusal_РольFeatureБезFeatureId_ПротиворечиеДанных()
    {
        var task = new TaskItem { Title = "эпик", Role = TaskRoles.Feature, FeatureId = null };

        TaskExecutionService.FeatureEpicLaunchRefusal(task)
            .Should().Be("Эпик фичи без привязки к фиче: у задачи роль feature, но FeatureId пуст.");
    }

    [Fact]
    public void FeatureEpicLaunchRefusal_РольFeatureСFeatureId_ЭпикНеЗапускается()
    {
        var task = new TaskItem { Title = "эпик", Role = TaskRoles.Feature, FeatureId = "epic-1" };

        TaskExecutionService.FeatureEpicLaunchRefusal(task)
            .Should().Be("Эпик фичи не запускается исполнителем; чтобы вести задачи фичи, " +
                       "заведите задачу шага/ревью/проверки через tasks_create.");
    }

    [Fact]
    public void FeatureEpicLaunchRefusal_НеЭпик_ЗапускНеОтказывается()
    {
        // Задача фичи (шаг) — исполнителем запускается; гейт на неё не срабатывает
        var step = new TaskItem { Title = "шаг", Role = TaskRoles.Step, FeatureId = "epic-1" };
        TaskExecutionService.FeatureEpicLaunchRefusal(step).Should().BeNull();
        // Задача вообще без роли фичи
        TaskExecutionService.FeatureEpicLaunchRefusal(new TaskItem { Title = "обычная" }).Should().BeNull();
    }

    // ─── Модель исполнителя: задача → персона → место ────────────────────────

    [Fact]
    public void ResolveExecutorModel_УровеньЗадачи_СильнееМоделиПерсоны()
    {
        var task = new TaskItem { Title = "t", ModelTier = ModelTier.Strong };
        var persona = new Persona { Model = "glm-5.2", ModelTier = ModelTier.Weak };

        // Маркер, а не конкретная модель: разворачивает его ModelAssignmentResolver
        TaskExecutionService.ResolveExecutorModel(task, persona).Should().Be("tier:strong");
    }

    [Fact]
    public void ResolveExecutorModel_БезУровняЗадачи_МодельПерсоны()
    {
        var task = new TaskItem { Title = "t" };
        var persona = new Persona { Model = "glm-5.2", ModelTier = ModelTier.Weak };

        TaskExecutionService.ResolveExecutorModel(task, persona).Should().Be("glm-5.2");
    }

    [Fact]
    public void ResolveExecutorModel_БезМоделиПерсоны_ЕёУровень()
    {
        var task = new TaskItem { Title = "t" };
        var persona = new Persona { ModelTier = ModelTier.Weak };

        TaskExecutionService.ResolveExecutorModel(task, persona).Should().Be("tier:weak");
    }

    [Fact]
    public void ResolveExecutorModel_НичегоНеЗадано_ПрежнееПоведение()
    {
        // Пусто → сессия резолвит место tasks-executor, как и до появления уровней
        TaskExecutionService.ResolveExecutorModel(new TaskItem { Title = "t" }, persona: null)
            .Should().BeNull();
        TaskExecutionService.ResolveExecutorModel(new TaskItem { Title = "t" }, new Persona())
            .Should().BeNull();
    }

    // Примечание: специальность персоны в резолве исполнителя теперь идёт через матрицы
    // (ADR-007 §2) и тестируется на уровне ModelAssignmentResolver.ExecutorModel/PersonaModel
    // — см. LocalActionRoutingTests (порядок «персона → специальность → владелец», DefaultTier).

    // ─── Отслеживание сессии ─────────────────────────────────────────────────

    [Fact]
    public void IsAwaitingResult_ЗапущенаИБезИтога_True()
    {
        var task = new TaskItem { Title = "t", ClaudeStartedAt = DateTime.UtcNow };
        TaskExecutionService.IsAwaitingResult(task).Should().BeTrue();
    }

    [Fact]
    public void IsAwaitingResult_НеЗапускалась_False()
    {
        TaskExecutionService.IsAwaitingResult(new TaskItem { Title = "t" }).Should().BeFalse();
    }

    [Fact]
    public void IsAwaitingResult_ИтогУжеЕсть_False()
    {
        var task = new TaskItem
        {
            Title = "t",
            ClaudeStartedAt = DateTime.UtcNow,
            ClaudeResult = "success",
        };
        TaskExecutionService.IsAwaitingResult(task).Should().BeFalse();
    }

    // ─── Уведомления ─────────────────────────────────────────────────────────

    [Fact]
    public void BuildResultNotification_УспехИЗадачаDone_ЧистыйЗаголовок()
    {
        var task = new TaskItem { Title = "Задача", Status = TaskItemStatus.Done };

        var n = TaskExecutionService.BuildResultNotification(task, ok: true);

        // Title чистый (без вклейки исполнителя — персона идёт структурно через PersonaId)
        n.Title.Should().Be("Завершил работу над задачей");
        n.Body.Should().Be("Задача");
        n.Kind.Should().Be("success");
        n.PersonaId.Should().BeNull();
        n.Url.Should().Be(TaskUrl.Of(task));
    }

    [Fact]
    public void BuildResultNotification_УспехНоЗадачаНеDone_ПроситПроверить()
    {
        // Claude завершил ход, но не вызвал tasks_complete — нужен взгляд пользователя
        var task = new TaskItem { Title = "Задача", Status = TaskItemStatus.InProgress };

        var n = TaskExecutionService.BuildResultNotification(task, ok: true);

        n.Body.Should().Be("Задача — проверь результат в чате");
    }

    [Fact]
    public void BuildResultNotification_Ошибка_ЗаголовокПроНеудачу()
    {
        var task = new TaskItem { Title = "Задача", Status = TaskItemStatus.InProgress };

        var n = TaskExecutionService.BuildResultNotification(task, ok: false);

        n.Title.Should().Be("Не смог выполнить задачу");
        n.Kind.Should().Be("claude");
    }

    [Fact]
    public void BuildDelegatorNotification_Успех_ВедётВИсходныйЧат()
    {
        // Единственное уведомление о завершении делегированной задачи — ссылка ведёт туда,
        // где следом появится доклад-реплика исполнителя
        var task = new TaskItem { Title = "Задача", Status = TaskItemStatus.Done, ProjectId = "p1" };
        var delegator = new Persona { Name = "Тимлид" };
        var source = new Session { Id = "s1", ProjectId = "p1" };

        var n = TaskExecutionService.BuildDelegatorNotification(task, ok: true, delegator, source);

        n.Title.Should().Be("Делегированная задача выполнена");
        n.Url.Should().Be("/project/p1/chat/s1");
        n.Tag.Should().Be("Постановщик");
    }

    [Fact]
    public void BuildDelegatorNotification_Провал_ВедётНаКарточкуЗадачи()
    {
        // При провале доклада в исходном чате не будет — вести туда некуда, разбираются
        // в карточке задачи (оттуда виден чат исполнителя)
        var task = new TaskItem { Title = "Задача", Status = TaskItemStatus.InProgress, ProjectId = "p1" };
        var delegator = new Persona { Name = "Тимлид" };
        var source = new Session { Id = "s1", ProjectId = "p1" };

        var n = TaskExecutionService.BuildDelegatorNotification(task, ok: false, delegator, source);

        n.Title.Should().Be("Делегированная задача не выполнена");
        n.Url.Should().Be(TaskUrl.Of(task));
    }

    [Fact]
    public void BuildWaitingNotification_permission_request_ЖдётОтвета()
    {
        var task = new TaskItem { Title = "Задача", ProjectId = "p1" };

        var n = TaskExecutionService.BuildWaitingNotification(task);

        n.Title.Should().Be("Ждёт ответа по задаче");
        n.Body.Should().Be("Задача");
        n.Kind.Should().Be("claude");
        n.ProjectId.Should().Be("p1");
        n.Url.Should().Be($"/project/p1/task/{task.Id}");
    }

    // ─── Промпт постановки ───────────────────────────────────────────────────

    [Fact]
    public void BuildPrompt_СодержитКонтекстЗадачиИПравила()
    {
        var task = new TaskItem
        {
            Title = "Починить сборку",
            Description = "Падает на CI",
            LinkedFiles = ["src/Program.cs"],
            Subtasks = [new TaskSubtask { Title = "Найти причину" }],
        };

        var prompt = TaskExecutionService.BuildPrompt(task);

        prompt.Should().Contain(task.Id);
        prompt.Should().Contain("# Починить сборку");
        prompt.Should().Contain("Падает на CI");
        prompt.Should().Contain("Найти причину").And.Contain(task.Subtasks[0].Id);
        prompt.Should().Contain("src/Program.cs");
        prompt.Should().Contain("tasks_complete");
        prompt.Should().Contain("tasks_toggle_subtask");
    }

    [Fact]
    public void BuildPrompt_CrlfИзТекстаЗадачи_СхлопываетсяВLfНаЛюбойОс()
    {
        // CRLF из описания задачи — пользовательский текст, не Environment.NewLine:
        // на Linux замена по NewLine его не трогала
        var task = new TaskItem { Title = "t", Description = "первая\r\nвторая" };

        var plain = TaskExecutionService.BuildPrompt(task);
        var withPersona = TaskExecutionService.BuildPrompt(task, new Persona());

        plain.Should().NotContain("\r").And.Contain("первая\nвторая");
        withPersona.Should().NotContain("\r").And.Contain("первая\nвторая");
    }

    [Fact]
    public void BuildPrompt_БезПерсоны_ПрежнийФормат()
    {
        var prompt = TaskExecutionService.BuildPrompt(new TaskItem { Title = "t" });

        // Обратная совместимость: без персоны — прежний формат с блоком «Правила», без секций
        prompt.Should().Contain("Правила:");
        prompt.Should().NotContain("## ЗАДАЧА");
    }

    [Fact]
    public void BuildPrompt_СПерсоной_СекцииКонтракта()
    {
        var task = new TaskItem
        {
            Title = "Починить сборку",
            Description = "Падает на CI",
            LinkedFiles = ["src/Program.cs"],
            Subtasks = [new TaskSubtask { Title = "Найти причину" }],
        };
        var persona = new Persona { Name = "Вера", Role = "Планировщик" };

        var prompt = TaskExecutionService.BuildPrompt(task, persona);

        // Секции контракта в порядке следования. ОЖИДАЕМЫЙ РЕЗУЛЬТАТ, ИНСТРУМЕНТЫ,
        // ОБЯЗАТЕЛЬНО и НЕЛЬЗЯ слиты в ПРАВИЛА (оптимизация промпта); КОНТЕКСТ —
        // последняя, блок заметок дописывается после и попадает в неё
        string[] sections = ["## ЗАДАЧА", "## ПРАВИЛА", "## ДЕЛЕГИРОВАНИЕ", "## КОНТЕКСТ"];
        var positions = sections.Select(s => prompt.IndexOf(s, StringComparison.Ordinal)).ToList();
        positions.Should().OnlyContain(p => p >= 0);
        positions.Should().BeInAscendingOrder();

        prompt.Should().Contain(task.Id);
        prompt.Should().Contain("Падает на CI");
        prompt.Should().Contain("Найти причину").And.Contain(task.Subtasks[0].Id);
        prompt.Should().Contain("src/Program.cs");
        prompt.Should().Contain("tasks_complete").And.Contain("tasks_toggle_subtask");
    }

    // Защищённое содержание: слияние ОБЯЗАТЕЛЬНО+НЕЛЬЗЯ убрало заголовки, но НЕ правила.
    // Верификационная дисциплина и границы задачи обязаны остаться дословно — на них
    // держится качество исполнения, ради экономии их резать нельзя.
    [Fact]
    public void BuildPrompt_СПерсоной_ВерификационнаяДисциплинаСохранена()
    {
        var prompt = TaskExecutionService.BuildPrompt(
            new TaskItem { Title = "t" }, new Persona { Name = "Вера" });

        prompt.Should().Contain("НЕТ СВИДЕТЕЛЬСТВ = НЕ ГОТОВО");
        prompt.Should().Contain("не доверяй его отчёту на слово");
        prompt.Should().Contain("ОСТАНОВИСЬ после первой успешной верификации");
        prompt.Should().Contain("Не выходи за рамки задачи");
        prompt.Should().Contain("«почти готово» — это не готово");
        // При невозможности выполнить задача не закрывается — теперь это часть правила
        // эскалации (см. BuildPrompt_ЗастрялИсполнитель_ЕстьКудаЭскалировать)
        prompt.Should().Contain("Задачу не завершай");
    }

    // Блоки ПРАВИЛА и ДЕЛЕГИРОВАНИЕ вынесены в файл (SystemPrompts/task-executor-rules.md),
    // чтобы правка текста не требовала пересборки и выкатки. Идентичность файла и встроенного
    // фолбэка НЕ проверяем намеренно: файл по замыслу правится отдельно от кода, и такой
    // сторож запрещал бы ровно то, ради чего вынос делался. Защищаем другое — что ОБА
    // источника несут дисциплину, без которой постановка теряет смысл.
    [Fact]
    public void RulesTemplate_ФайлДефолта_НесётЗащищённуюДисциплину()
    {
        // Серверный дефолт рядом с exe — тот самый файл, что уезжает в publish
        var template = TaskExecutionService.ReadRulesTemplate(projectRoot: null);
        template.Should().NotBeNullOrWhiteSpace(
            "шаблон обязан копироваться в output (csproj: SystemPrompts\\task-executor-rules.md)");

        template.Should().Contain("## ПРАВИЛА").And.Contain("## ДЕЛЕГИРОВАНИЕ");
        template.Should().Contain("НЕТ СВИДЕТЕЛЬСТВ = НЕ ГОТОВО");
        template.Should().Contain("chats_report_up");
        template.Should().Contain("tasks_complete");
        // Язык отчёта. Пять проверочных прогонов локальной модели показали: правило,
        // стоящее только в карте проекта, на язык рассуждений не влияет (русским был
        // 1 прогон из 5), а требование из блока ПРАВИЛА исполняется — это единственный
        // канал, доказавший влияние на поведение исполнителя.
        template.Should().Contain("ПО-РУССКИ");
        // Мутационная проверка и локальный коммит объявлены ЧАСТЬЮ верификации, а не
        // работой сверх постановки: без этой оговорки их глушит стоп-сигнал строкой выше
        // («ОСТАНОВИСЬ после первой успешной верификации») — проверено 4 прогонами.
        template.Should().Contain("мутацией");
        template.Should().Contain("worktree");
        // Плейсхолдеры обязаны остаться: без них уровни моделей и путь к справочнику
        // молча исчезнут из постановки, а подстановка сработает вхолостую
        template.Should().Contain("{{TIER_LEVELS}}").And.Contain("{{CATEGORY_PROFILES}}");
    }

    // Запрет фоновых сборок и тестов: фоновая команда переживает закрытие задачи, а её
    // «убито по таймауту» будит завершённого исполнителя новым ходом. Правило обязано быть
    // в шаблоне и в обоих встроенных фолбэках (с персоной и без), причём одной строкой.
    [Fact]
    public void ЗапретФоновыхСборок_ЕстьВШаблонеИВОбоихФолбэках()
    {
        const string rule = "- Сборки и тесты — только через `mcp__dev__build` / `mcp__tests__run_tests`; " +
            "`run_in_background`, Monitor и фоновые " +
            "агенты не использовать; задачу не закрывай, пока не завершилось всё запущенное.";

        TaskExecutionService.ReadRulesTemplate(projectRoot: null).Should().Contain(rule);
        TaskExecutionService.BuildPrompt(new TaskItem { Title = "t" }, new Persona { Name = "Вера" })
            .Should().Contain(rule);
        TaskExecutionService.BuildPrompt(new TaskItem { Title = "t" }).Should().Contain(rule);
    }

    // AG-5 (разрез 92e77822 §4) + R1-6 (разрез b5598943 §7): правило межагентной доставки обязано
    // доезжать до исполнителя теми же двумя путями, что и остальная дисциплина: серверным
    // файлом-шаблоном (рабочая ветка постановки) и встроенным фолбэком (когда файла нет).
    // По личным памятям персон текст не разносится — это была бы вторая точка правды.
    // Содержание — фактическое поведение линии: при включённом флаге mid-turn-steering цели
    // steer дополняет и обычный auto-ход исполнителя (per-turn маркер + fenced-адаптер,
    // TurnIntake), при недопуске — очередь. Временная формулировка R1-1 («только в
    // awaited-ход… всегда queued») в источниках линии не остаётся.
    // Предел «одно уточнение за ход» (ревью 3715a708) живёт в той же строке: на него
    // указывают docs/architecture/features.md и mcp-servers.md, и он обязан жить в коде, а не
    // только в документах: документ не имеет права ссылаться на дисциплину, которой в продукте
    // нет. Серверного rate-limit по-прежнему нет — это дисциплина правила.
    [Fact]
    public void TaskExecutorRules_AutoSteer_SingleClarification()
    {
        // B5: формулировка ужата под порог бенча промптов (PromptBenchTests); ревью 211ccea8
        // вернуло «при недопуске — queued» и «preempt — только чтобы остановить», подстрока
        // обновлена осознанно вместе с шаблоном.
        const string rule = "Срочную поправку работающему исполнителю — chats_send с " +
            "deliver=\"steer\": не более одного уточнения в его текущий ход; " +
            "при флаге mid-turn-steering дополнит любой идущий ход, " +
            "при недопуске — queued: принято, не ретраить. Доклады — через " +
            "deliver=\"queue\"; preempt — только чтобы остановить.";

        TaskExecutionService.ReadRulesTemplate(projectRoot: null).Should().Contain(rule,
            "шаблон правил — рабочая ветка постановки");
        // Без rulesTemplate — встроенный фолбэк: он обязан оставаться дословной копией шаблона
        TaskExecutionService.BuildPrompt(new TaskItem { Title = "t" }, new Persona { Name = "Вера" })
            .Should().Contain(rule);

        // Предел отделённо: снятие его из строки правила краснит сторож даже при том, что
        // остальная часть строки цела (именно это и потерял коммит b64f8048c)
        const string limit = "не более одного уточнения в его текущий ход";
        TaskExecutionService.ReadRulesTemplate(projectRoot: null).Should().Contain(limit,
            "docs/architecture/features.md и mcp-servers.md называют этот предел дисциплиной правил");
        TaskExecutionService.BuildPrompt(new TaskItem { Title = "t" }, new Persona { Name = "Вера" })
            .Should().Contain(limit);

        // Временная формулировка R1-1 не должна возвращаться ни в одну из веток: она обещает
        // ограничение («всегда queued»), которого линия уже не ставит — при флаге цели
        // auto-ход исполнителя поддержан
        TaskExecutionService.ReadRulesTemplate(projectRoot: null)
            .Should().NotContain("auto-ход от tasks_run_executor — всегда queued",
                "временная формулировка R1-1 в источниках не остаётся: auto-ход исполнителя "
                + "при включённом флаге цели больше не всегда очередь");
        TaskExecutionService.BuildPrompt(new TaskItem { Title = "t" }, new Persona { Name = "Вера" })
            .Should().NotContain("auto-ход от tasks_run_executor — всегда queued");
    }

    // S2 фичи «Финальный прогон без дубля CI»: рабочая ветка постановки — шаблон правил,
    // значит правило финала доезжает именно через него: один полный зелёный CI на точном
    // кандидате (полные head/base — их отсутствие в файле делает тест красным, мутация c3)
    // либо полный локальный; пустой вывод селектора ничего не отменяет; lint:design/Playwright —
    // отдельно на том же SHA. Та же формулировка, что в SubtaskDescription (сторож
    // SubtaskDescription_НесётПравилоФинала… в Team.Tests) и в docs/operations/testing.md.
    [Fact]
    public void RulesTemplate_НесётПравилоФинала_ТочныйКандидатИлиПолныйЛокальный()
    {
        var template = TaskExecutionService.ReadRulesTemplate(projectRoot: null);

        template.Should().Contain("headRefOid").And.Contain("baseRefOid",
            "reuse привязан к точному кандидату: полные head/base, а не к ветке или номеру PR");
        template.Should().Contain("9603c039f622dc046d8245815cb766aad7c62961",
            "полный base примера-кандидата");
        template.Should().Contain("5b1dd77956bdc22c627f6953f358c91404979532",
            "полный head примера-кандидата");
        template.Should().Contain("обнуляют",
            "новый коммит/amend/merge master/смена base обнуляют reuse");
        template.Should().Contain("полный локальный",
            "без подтверждённого CI действует прежний полный локальный финал");
        template.Should().Contain("ничего не отменяет",
            "пустой вывод селектора — не вердикт «тесты не нужны»");
        template.Should().Contain("lint:design").And.Contain("Playwright",
            "браузерный контур сохраняется отдельно, CI его не делает");
    }

    // Механика подстановки: значения встают на место плейсхолдеров, а пустые убирают СТРОКУ
    // целиком — иначе в постановке остаётся пустая строка там, где у владельца нет алиасов
    // тиров или справочник категорий недоступен.
    [Theory]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(false, true)]
    [InlineData(true, true)]
    public void BuildPrompt_ПодстановкаПлейсхолдеров(bool withAliases, bool withProfiles)
    {
        const string template = "## ПРАВИЛА\n- правило\n\n## ДЕЛЕГИРОВАНИЕ\n- канал\n{{TIER_LEVELS}}\n{{CATEGORY_PROFILES}}\n";
        var aliases = withAliases ? new ModelTierAliases("opus", "sonnet", "haiku") : ModelTierAliases.None;
        var profiles = withProfiles
            ? Path.Combine(Path.GetTempPath(), "cwd", ".claude", "delegation-categories.md")
            : null;

        var prompt = TaskExecutionService.BuildPrompt(
            new TaskItem { Title = "t" }, new Persona { Name = "Вера" }, aliases, profiles, template);

        prompt.Should().NotContain("{{").And.NotContain("}}");
        prompt.Should().Contain("- правило").And.Contain("- канал");
        if (withAliases) prompt.Should().Contain("сильная `opus`/`strong`");
        if (withProfiles) prompt.Should().Contain("delegation-categories.md");
        // Секция КОНТЕКСТ отделена ровно одной пустой строкой в любом сочетании
        prompt.Should().Contain("\n\n## КОНТЕКСТ").And.NotContain("\n\n\n## КОНТЕКСТ");
    }

    // Проектный override перебивает серверный дефолт: правка правил в репозитории задачи
    // видна сразу, без выкатки сервера.
    [Fact]
    public void ReadRulesTemplate_ФайлПроекта_СильнееСерверногоДефолта()
    {
        var projectRoot = Path.Combine(Path.GetTempPath(), $"rules-{Guid.NewGuid():N}");
        Directory.CreateDirectory(Path.Combine(projectRoot, "docs"));
        try
        {
            var expected = "## ПРАВИЛА\n- правило проекта\n";
            File.WriteAllText(
                Path.Combine(projectRoot, "docs", TaskExecutionService.RulesTemplateFileName), expected);

            TaskExecutionService.ReadRulesTemplate(projectRoot).Should().Be(expected);
            // Без проектного файла — серверный дефолт, а не пустота
            TaskExecutionService.ReadRulesTemplate(projectRoot: null)
                .Should().NotBeNullOrWhiteSpace().And.NotBe(expected);
        }
        finally { Directory.Delete(projectRoot, recursive: true); }
    }

    // Эскалация застрявшего исполнителя. Канал chats_report_up в продукте есть, но в
    // постановке о нём не говорилось — исполнитель о нём не знал и заканчивал ход молча,
    // оставляя задачу в inProgress. Правило обязано пережить следующие оптимизации промпта.
    [Theory]
    [InlineData(true)]   // с персоной — 6-секционный контракт
    [InlineData(false)]  // без персоны — короткий формат
    public void BuildPrompt_ЗастрялИсполнитель_ЕстьКудаЭскалировать(bool withPersona)
    {
        var prompt = TaskExecutionService.BuildPrompt(
            new TaskItem { Title = "t" }, withPersona ? new Persona { Name = "Вера" } : null);

        prompt.Should().Contain("chats_report_up", "канал доклада наверх должен быть назван");
        prompt.Should().Contain("blocker", "признак «работа встала» будит постановщика сразу");
        prompt.Should().Contain("Застрял", "у застревания должен быть явный выход, кроме молчания");
        prompt.Should().Contain("не завершай", "эскалация не подменяет завершение задачи");
    }

    // Контракт исполнителя (Ш3): шаг с собственным деревом получает правило порядка
    // «закоммить → pregate → tasks_complete» — без него ревьюер не увидит вердикта предгейта.
    // Задача без своего дерева правила не получает: предгейт к ней не применяется.
    [Theory]
    [InlineData(true)]   // с персоной — 6-секционный контракт
    [InlineData(false)]  // без персоны — короткий формат
    public void BuildPrompt_ШагСДеревом_ЕстьПорядокПредгейта(bool withPersona)
    {
        var step = new TaskItem { Title = "t", Role = TaskRoles.Step, WorktreePath = Path.Combine(Path.GetTempPath(), "tree") };

        var prompt = TaskExecutionService.BuildPrompt(step, withPersona ? new Persona { Name = "Вера" } : null);

        prompt.Should().Contain("pregate", "правило порядка «закоммить → pregate → tasks_complete»");
        prompt.Should().Contain("tasks_complete");
        prompt.Should().Contain("закоммить");

        var plain = TaskExecutionService.BuildPrompt(
            new TaskItem { Title = "t", Role = TaskRoles.Step }, withPersona ? new Persona { Name = "Вера" } : null);
        plain.Should().NotContain("pregate", "у задачи без своего дерева предгейт не применяется");
    }

    // Рабочая ветка постановки — шаблон правил (SystemPrompts/task-executor-rules.md): серверный
    // дефолт есть всегда, значит почти каждый шаг идёт именно туда. Правило предгейта обязано
    // доезжать и в ней — иначе шаг не получит контракт «закоммить → pregate → tasks_complete».
    [Fact]
    public void BuildPrompt_СШаблономПравил_ЕстьПорядокПредгейта()
    {
        var step = new TaskItem { Title = "t", Role = TaskRoles.Step, WorktreePath = Path.Combine(Path.GetTempPath(), "tree") };

        var prompt = TaskExecutionService.BuildPrompt(step, new Persona { Name = "Вера" },
            rulesTemplate: "## ПРАВИЛА\n- правило проекта\n");

        prompt.Should().Contain("## ПРЕДГЕЙТ", "правило предгейта обязано быть и в ветке с шаблоном правил");
        prompt.Should().Contain("pregate").And.Contain("tasks_complete").And.Contain("закоммить");
    }

    [Fact]
    public void BuildPrompt_СПерсоной_ДелегированиеБезПолныхПрофилей()
    {
        // Путь к справочнику — абсолютный: Read относительный не принимает
        var profiles = Path.Combine(Path.GetTempPath(), "cwd", ".claude", "delegation-categories.md");
        var prompt = TaskExecutionService.BuildPrompt(
            new TaskItem { Title = "t" }, new Persona { Name = "Вера" },
            categoryProfilesPath: profiles);

        // Таблица категорий больше НЕ дублируется в промпте: она есть в шапке файла-
        // справочника, ссылка на который стоит рядом. Экономия ~1.5 КБ на каждой постановке
        prompt.Should().NotContain("ultrabrain").And.NotContain("visual-engineering");
        // Полные профили тем более не вставляются
        prompt.Should().NotContain("Ворота выбора");
        prompt.Should().Contain(profiles);
        // Правило выбора канала остаётся — без него исполнитель не знает, чем делегировать
        prompt.Should().Contain("tasks_run_executor").And.Contain("Task(персона");
        // Разгрузка постановки: раньше секция делегирования одна весила ~30 КБ
        prompt.Length.Should().BeLessThan(8000);
    }

    [Fact]
    public void BuildPrompt_СправочникНеОбеспечен_СсылкиНет()
    {
        // Файла на диске нет (чужой файл, нерезолвимая папка) — гнать исполнителя
        // в несуществующий путь незачем: блок ссылки просто не выводим
        var prompt = TaskExecutionService.BuildPrompt(
            new TaskItem { Title = "t" }, new Persona { Name = "Вера" });

        prompt.Should().NotContain(PersonaAgentFileSync.CategoryProfilesFileName);
        prompt.Should().Contain("## ДЕЛЕГИРОВАНИЕ", "выбор канала остаётся и без справочника");
    }

    // ─── Путь справочника в среде исполнения владельца ────────────────────────

    [Fact]
    public void ToRuntimeOrNull_ВладелецВПесочнице_ПутьПереводитсяВКонтейнерный()
    {
        // Читать файл будет процесс в cc-sandbox: там рабочая папка смонтирована
        // под /projects, и хостовый адрес не существует
        var (paths, projectsRoot) = PathsForOwner(ExecutionEnvironments.Container);
        var host = Path.Combine(projectsRoot, "anna", "app", ".claude",
            PersonaAgentFileSync.CategoryProfilesFileName);

        var runtime = TaskExecutionService.ToRuntimeOrNull(paths, host);

        runtime.Should().Be("/projects/anna/app/.claude/" + PersonaAgentFileSync.CategoryProfilesFileName);
        var prompt = TaskExecutionService.BuildPrompt(new TaskItem { Title = "t" },
            new Persona { Name = "Вера" }, categoryProfilesPath: runtime);
        prompt.Should().Contain(runtime).And.NotContain(host);
    }

    [Fact]
    public void ToRuntimeOrNull_ЛокальныйВладелец_ПутьНеМеняется()
    {
        var (paths, _) = PathsForOwner(ExecutionEnvironments.Local);
        var host = Path.Combine(Path.GetTempPath(), "proj", ".claude",
            PersonaAgentFileSync.CategoryProfilesFileName);

        TaskExecutionService.ToRuntimeOrNull(paths, host).Should().Be(host);
    }

    [Fact]
    public void ToRuntimeOrNull_ПутьВнеМонтированийПесочницы_СсылкиВПостановкеНет()
    {
        var (paths, _) = PathsForOwner(ExecutionEnvironments.Container);
        var outside = Path.Combine(Path.GetTempPath(), "elsewhere_" + Guid.NewGuid().ToString("N"),
            ".claude", PersonaAgentFileSync.CategoryProfilesFileName);

        var runtime = TaskExecutionService.ToRuntimeOrNull(paths, outside);

        runtime.Should().BeNull("перевод невозможен — хостовый путь подставлять нельзя");
        var prompt = TaskExecutionService.BuildPrompt(new TaskItem { Title = "t" },
            new Persona { Name = "Вера" }, categoryProfilesPath: runtime);
        prompt.Should().NotContain(PersonaAgentFileSync.CategoryProfilesFileName);
        prompt.Should().Contain("## ДЕЛЕГИРОВАНИЕ", "выбор канала не зависит от справочника");
    }

    // Маппер путей владельца ровно той цепочкой, что в проде: ILauncherFactory.ForOwner().Paths
    private static (IPathMapper Paths, string ProjectsRoot) PathsForOwner(string environment)
    {
        var tmp = Path.Combine(Path.GetTempPath(), "tes_paths_" + Guid.NewGuid().ToString("N"));
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(tmp, "data", "projects.json"),
            ["Sandbox:ProjectsRoot"] = Path.Combine(tmp, "ClaudeSandbox"),
        }).Build();
        var users = new UserStore(config, new FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        var user = users.Add("owner_" + Guid.NewGuid().ToString("N")[..8], "pwd", "user", environment);
        var sandbox = new SandboxManager(config, NullLogger<SandboxManager>.Instance);
        var paths = new LauncherFactory(users, sandbox).ForOwner(user.Id).Paths;
        return (paths, Path.Combine(tmp, "ClaudeSandbox"));
    }

    [Fact]
    public void BuildPrompt_БезАлиасовТиров_ТаблицаУровнейНеВыводится()
    {
        // Слоты владельца — модели стороннего провайдера: алиас не определён, врать нечем
        var prompt = TaskExecutionService.BuildPrompt(
            new TaskItem { Title = "t" }, new Persona { Name = "Вера" }, ModelTierAliases.None);

        prompt.Should().NotContain("`strong`").And.NotContain("`weak`");
        // Канал делегирования остаётся — он от алиасов не зависит
        prompt.Should().Contain("tasks_create(personaId, modelTier)");
    }

    [Fact]
    public void BuildPrompt_САлиасамиТиров_ПодставляетИхВСтрокуУровней()
    {
        var prompt = TaskExecutionService.BuildPrompt(
            new TaskItem { Title = "t" }, new Persona { Name = "Вера" },
            new ModelTierAliases("opus", "sonnet", null));

        // Таблица уровней свёрнута в строку (оптимизация промпта), содержание то же:
        // алиас владельца + имя тира для modelTier
        prompt.Should().Contain("сильная `opus`/`strong`");
        prompt.Should().Contain("средняя `sonnet`/`medium`");
        prompt.Should().NotContain("`weak`", "у слабого слота алиас не определился");
    }

    // ─── Измерение промпта ────────────────────────────────────────────────────

    [Fact]
    public void MeasurePrompt_СПерсоной_ВозвращаетРазбивкуПоСекциям()
    {
        var task = new TaskItem
        {
            Title = "Оптимизация",
            Description = "Ужать промпты",
            Subtasks = [new TaskSubtask { Title = "Замерить" }],
        };
        var persona = new Persona { Name = "Вера", Role = "QA" };
        var aliases = new ModelTierAliases("opus", "sonnet", "haiku");
        var prompt = TaskExecutionService.BuildPrompt(task, persona, aliases);
        var notes = "## Возможно релевантные заметки\n### Заметка\nсниппет";

        var m = TaskExecutionService.MeasurePrompt(prompt, notes);

        m.TotalChars.Should().BeGreaterThan(0);
        m.TotalTokensEst.Should().BeGreaterThan(0);
        m.NotesContextChars.Should().Be(notes.Length);
        m.NotesContextChars.Should().BeGreaterThan(0);
        m.DelegationChars.Should().BeGreaterThan(0, "секция делегирования должна присутствовать");
        m.OmOChars.Should().Be(0, "таблица категорий вынесена в файл-справочник, в промпт не идёт");
        m.MandatoryChars.Should().BeGreaterThan(0, "секция ПРАВИЛА должна считаться");
        m.TaskSectionChars.Should().BeGreaterThan(0);
        m.ExpectedResultChars.Should().Be(0,
            "ОЖИДАЕМЫЙ РЕЗУЛЬТАТ слит в ПРАВИЛА; ключ остаётся для чтения прежних замеров");
    }

    // Дефект замера: раньше OmOChars подставлялся длиной константы БЕЗУСЛОВНО и врал там,
    // где блока категорий в промпте нет вовсе (постановка без персоны)
    [Fact]
    public void MeasurePrompt_БезБлокаКатегорий_OmOНоль()
    {
        var prompt = TaskExecutionService.BuildPrompt(new TaskItem { Title = "t" });

        TaskExecutionService.MeasurePrompt(prompt, "").OmOChars.Should().Be(0);
    }

    [Fact]
    public void MeasurePrompt_БезПерсоны_КороткийФормат()
    {
        var task = new TaskItem { Title = "t", Description = "desc" };
        var prompt = TaskExecutionService.BuildPrompt(task);

        var m = TaskExecutionService.MeasurePrompt(prompt, notesBlock: "");

        m.TotalChars.Should().BeGreaterThan(0);
        m.DelegationChars.Should().Be(0, "без персоны делегирование не выводится");
        m.TaskSectionChars.Should().BeGreaterThan(0);
        m.NotesContextChars.Should().Be(0);
    }

    [Fact]
    public void MeasurePrompt_ПустойПромпт_НулёвыеЗначения()
    {
        var m = TaskExecutionService.MeasurePrompt("", "");

        m.TotalChars.Should().Be(0);
        m.TotalTokensEst.Should().Be(0);
        m.NotesContextChars.Should().Be(0);
    }

    // ─── Уведомления от лица персоны ─────────────────────────────────────────
    // Персона теперь передаётся структурно (PersonaId), а не вклеивается в заголовок:
    // имя/роль/аватар денормализует NotificationService и показывает мета-строкой.

    [Fact]
    public void BuildResultNotification_СПерсоной_ПробрасываетPersonaId()
    {
        var task = new TaskItem { Title = "Задача", Status = TaskItemStatus.Done };
        var persona = new Persona { Name = "Вера", Role = "Планировщик" };

        var n = TaskExecutionService.BuildResultNotification(task, ok: true, persona);

        n.Title.Should().Be("Завершил работу над задачей");   // без имени в тексте
        n.PersonaId.Should().Be(persona.Id);
    }

    [Fact]
    public void BuildWaitingNotification_СПерсоной_ПробрасываетPersonaId()
    {
        var task = new TaskItem { Title = "Задача" };
        var persona = new Persona { Name = "Вера" };

        var n = TaskExecutionService.BuildWaitingNotification(task, persona);

        n.Title.Should().Be("Ждёт ответа по задаче");
        n.PersonaId.Should().Be(persona.Id);
    }

    // ─── Модель Z: доклад делегированной задачи в чат ────────────────────────

    [Fact]
    public void BuildDelegationReportText_СИтогом_МаркерПлюсResultMarkdown()
    {
        var task = new TaskItem { Title = "Починить сборку", ResultMarkdown = "Собрал, тесты зелёные." };

        var text = TaskExecutionService.BuildDelegationReportText(task);

        text.Should().StartWith(TaskExecutionService.DelegationReportMarker + "Починить сборку");
        text.Should().Contain("Собрал, тесты зелёные.");
    }

    [Fact]
    public void BuildDelegationReportText_СКритериями_СодержитТаблицуКритерийСвидетельство()
    {
        var task = new TaskItem { Title = "Шаг", ResultMarkdown = "Готово." };
        task.Acceptance.AddRange([new("c1", "кнопка ≥ 40 на 360"), new("c2", "ui_probe без находок")]);
        task.Evidence.Add(new("c1", "ui_probe 360", "высота 44, ширина 48"));

        var text = TaskExecutionService.BuildDelegationReportText(task);

        text.Should().Contain("| Критерий | Свидетельство |");
        text.Should().Contain("| c1. кнопка ≥ 40 на 360 | ui_probe 360 — высота 44, ширина 48 |");
        text.Should().Contain("| c2. ui_probe без находок | _нет свидетельства_ |");
    }

    [Fact]
    public void BuildDelegationReportText_БезКритериев_БезТаблицы()
    {
        var text = TaskExecutionService.BuildDelegationReportText(new TaskItem { Title = "Т", ResultMarkdown = "Ок" });

        text.Should().NotContain("Критерий");
    }

    // B3: пустой итог объясняется человеку, а не скобочной пометкой
    [Fact]
    public void BuildDelegationReportText_БезИтога_ЧеловеческийТекст()
    {
        var task = new TaskItem { Title = "Задача без итога", ResultMarkdown = "   " };

        var text = TaskExecutionService.BuildDelegationReportText(task);

        text.Should().Contain(TaskExecutionService.DelegationReportNoResult);
        text.Should().NotContain("(итог не указан)");
    }

    // B2: хвост обрезки — подпись для человека («открыть задачу» есть действием
    // на карточке), а не инструкция модели дёрнуть tasks_get по id. Лимит и резка по границе
    // строки те же: тело реплики оплачивается на каждом следующем ходу чата постановщика.
    [Fact]
    public void BuildDelegationReportText_ДлинныйИтог_ЧеловеческийХвостБезId()
    {
        var task = new TaskItem
        {
            Title = "Крупная задача",
            ResultMarkdown = string.Join("\n", Enumerable.Range(1, 60)
                .Select(i => $"- пункт отчёта номер {i} с некоторым пояснением")),
        };

        var text = TaskExecutionService.BuildDelegationReportText(task);

        text.Should().Contain("пункт отчёта номер 1", "начало итога остаётся видимым");
        text.Should().NotContain("пункт отчёта номер 60", "хвост длинного итога в ленту не идёт");
        text.Should().EndWith(TaskExecutionService.DelegationReportTruncatedTail);
        text.Should().NotContain("tasks_get", "инструкции для модели в тексте для человека не место");
        text.Should().NotContain(task.Id, "id задачи едет структурным полем сообщения, а не текстом");
        text.Length.Should().BeLessThan(task.ResultMarkdown!.Length);
    }

    [Fact]
    public void BuildDelegationReportText_КороткийИтог_НеРежется()
    {
        // Резать короткий итог смысла нет: экономии ноль, а читаемость страдает
        var task = new TaskItem { Title = "Мелочь", ResultMarkdown = "Готово, тесты зелёные." };

        TaskExecutionService.BuildDelegationReportText(task)
            .Should().EndWith("Готово, тесты зелёные.");
    }

    [Fact]
    public void BuildDelegatorReactionPrompt_СодержитИсполнителяИЗадачуБезДубляТела()
    {
        // MINOR 1: полный resultMarkdown в промпт реакции не дублируем — его уже видно
        // выше в ленте гостевой репликой B (ШАГ 1); здесь только выжимка (id/название)
        var task = new TaskItem { Title = "Починить сборку", ResultMarkdown = "Готово, собрал и прогнал тесты." };
        var executor = new Persona { Name = "Вера", Role = "Тестировщик" };

        var prompt = TaskExecutionService.BuildDelegatorReactionPrompt(task, executor);

        prompt.Should().Contain("Тестировщик (Вера)");
        prompt.Should().Contain("Починить сборку");
        prompt.Should().Contain(task.Id);
        prompt.Should().Contain("Реши, что дальше");
        prompt.Should().NotContain("Готово, собрал и прогнал тесты.");
    }

    [Fact]
    public void BuildDelegatorReactionPrompt_БезПерсоныИсполнителя_НеПадаетИНейтральнаяПодпись()
    {
        // Исполнитель — Claude без персоны (assignee=Claude, PersonaId=null), постановщик есть:
        // ШАГ 2 идёт, в промпте раньше PersonaLabel(null) ронял бы NRE. Теперь — нейтральная
        // подпись; задача/реакция присутствуют, падения нет.
        var task = new TaskItem { Title = "Починить сборку" };

        var prompt = TaskExecutionService.BuildDelegatorReactionPrompt(task, executor: null);

        prompt.Should().Contain("Исполнитель-Claude (без персоны)");
        prompt.Should().Contain("Починить сборку");
        prompt.Should().Contain(task.Id);
        prompt.Should().Contain("Реши, что дальше");
    }

    // B4: постановщик не пересказывает отчёт, а решает «что дальше» — и если
    // решать нечего, отвечает ровно маркером молчания (ход не оставляет реплики в ленте)
    [Fact]
    public void BuildDelegatorReactionPrompt_ПроситРешениеИМаркерМолчания()
    {
        var task = new TaskItem { Title = "Починить сборку", ResultMarkdown = "Готово, собрал и прогнал тесты." };
        var executor = new Persona { Name = "Вера", Role = "Тестировщик" };

        var prompt = TaskExecutionService.BuildDelegatorReactionPrompt(task, executor);

        prompt.Should().Contain("Тестировщик (Вера)");
        prompt.Should().Contain(task.Id);
        prompt.Should().Contain("Реши, что дальше", "просим решение, а не реакцию на отчёт");
        prompt.Should().NotContain("Отреагируй", "пересказ отчёта был вторым сообщением об одном факте");
        prompt.Should().NotContain("Готово, собрал и прогнал тесты.");
    }

    // Маркер в промпте — та же константа, что гасит ход, и без обратных кавычек: в код-блоке
    // (в т.ч. инлайн-`…`) он не считается активным ни стрижкой, ни HasNoReplyMarker
    [Fact]
    public void BuildDelegatorReactionPrompt_МаркерМолчанияАктивен()
    {
        var task = new TaskItem { Title = "Починить сборку" };

        var prompt = TaskExecutionService.BuildDelegatorReactionPrompt(task, executor: null);

        prompt.Should().Contain(SessionManager.NoReplyMarker);
        prompt.Should().NotContain("`" + SessionManager.NoReplyMarker + "`");
        SessionManager.HasNoReplyMarker(prompt).Should().BeTrue(
            "маркер в промпте должен распознаваться теми же правилами, что и в ответе модели");
    }

    // ─── MAJOR 1: гейт запуска исполнителя — на бэкенде, а не в составе инструментов ──
    // Раньше он жил в env TASKS_EXECUTE, то есть в СОСТАВЕ tools/list, а состав входит в
    // сигнатуру запуска CLI: чередование обычного и делегированного хода убивало процесс со
    // всеми MCP-серверами. Теперь состав постоянен, а решение принимает DenyOnDelegatedTurn.

    [Theory]
    // (глубина, подавление, учитывать подавление) → запретить?
    [InlineData(0, false, true, false)]   // обычный ход пользователя — можно
    [InlineData(1, false, true, true)]    // делегированный ход (chats_send) — нельзя
    [InlineData(2, false, true, true)]    // глубже по цепочке — тем более нельзя
    [InlineData(0, true, true, true)]     // реакция на доклад — нельзя там, где действие учитывает подавление
    [InlineData(0, true, false, false)]   // действие без учёта подавления (запуск задач) — можно
    public void ЗапретДействияНаХоду(int depth, bool suppressed, bool alsoWhenSuppressed, bool expected)
    {
        var turn = new TurnDelegationState(depth, suppressed);

        DenyOnDelegatedTurnAttribute.ShouldDeny(turn, alsoWhenSuppressed).Should().Be(expected);
    }

    // ─── MAJOR 2: регулярная задача без SourceSessionId — доклад не заводит чат ─

    [Fact]
    public void ShouldReportToDelegator_БезSourceSessionId_Неприменимо()
    {
        // 2-й+ экземпляр регулярной делегированной задачи: CreatedByPersonaId перенесён
        // SpawnNextOccurrence, а SourceSessionId — нет (сессия начинается заново). Без него
        // ReportToDelegatorAsync должен выйти сразу же, не создавая fallback-чат на повтор.
        var executor = new Persona { Name = "Вера" };
        var task = new TaskItem
        {
            Title = "Ежедневная сводка",
            Status = TaskItemStatus.Done,
            CreatedByPersonaId = Guid.NewGuid().ToString(),
            PersonaId = executor.Id,
            SourceSessionId = null,
        };

        TaskExecutionService.ShouldReportToDelegator(task, executor).Should().BeFalse();
    }

    [Fact]
    public void ShouldReportToDelegator_СSourceSessionIdИЧужимИсполнителем_Применимо()
    {
        var executor = new Persona { Name = "Вера" };
        var task = new TaskItem
        {
            Title = "Ежедневная сводка",
            Status = TaskItemStatus.Done,
            CreatedByPersonaId = Guid.NewGuid().ToString(),
            PersonaId = executor.Id,
            SourceSessionId = Guid.NewGuid().ToString(),
        };

        TaskExecutionService.ShouldReportToDelegator(task, executor).Should().BeTrue();
    }

    [Fact]
    public void ShouldReportToDelegator_ИсполнительСамСебеПостановщик_Неприменимо()
    {
        // Дубль тоста «Завершил работу» — докладывать самому себе незачем
        var executor = new Persona { Name = "Вера" };
        var task = new TaskItem
        {
            Title = "t",
            CreatedByPersonaId = executor.Id,
            SourceSessionId = Guid.NewGuid().ToString(),
        };

        TaskExecutionService.ShouldReportToDelegator(task, executor).Should().BeFalse();
    }

    [Fact]
    public void ShouldReportToDelegator_ЗадачуПоставилЧеловек_ТеперьПрименимо()
    {
        // Раньше без постановщика-персоны доклад не отправлялся вовсе, и задача, поставленная
        // человеком, тихо завершалась без следа в родительском чате. Лицо для карточки есть
        // всегда: персона исполнителя либо нейтральная карточка с именем его чата.
        var executor = new Persona { Name = "Вера" };
        var task = new TaskItem
        {
            Title = "t",
            CreatedByPersonaId = null,
            SourceSessionId = Guid.NewGuid().ToString(),
        };

        TaskExecutionService.ShouldReportToDelegator(task, executor).Should().BeTrue();
    }

    [Fact]
    public void ShouldReportToDelegator_ИсполнительНеПерсона_Применимо()
    {
        // Обычный Claude-исполнитель: карточка пойдёт с именем его чата
        var task = new TaskItem
        {
            Title = "t",
            CreatedByPersonaId = Guid.NewGuid().ToString(),
            SourceSessionId = Guid.NewGuid().ToString(),
        };

        TaskExecutionService.ShouldReportToDelegator(task, executor: null).Should().BeTrue();
    }

    // ─── Адресат доклада: ручная группировка чатов побеждает связь по задаче ────

    [Fact]
    public void ResolveReportTarget_БезЧатаИсполнителя_ПадаетНаSourceSessionId()
    {
        // Задача закрыта без запуска исполнителя — эффективного родителя взять неоткуда
        var source = Guid.NewGuid().ToString();

        TaskExecutionService.ResolveReportTarget(null, source, null, out var fromFallback)
            .Should().Be(source);
        fromFallback.Should().BeFalse("нет чата-исполнителя — это нормальный путь, а не аномалия");
    }

    [Fact]
    public void ResolveReportTarget_РучнойРодитель_ПеребиваетSourceSessionId()
    {
        // Пользователь перетащил чат-исполнитель к другому родителю — доклад идёт туда,
        // а не в чат, из которого задача была создана
        var source = Guid.NewGuid().ToString();
        var manual = Guid.NewGuid().ToString();
        var executorSession = new Session { TaskId = "t-1", ParentOverrideId = manual };

        TaskExecutionService.ResolveReportTarget(executorSession, source, null, out var fromFallback)
            .Should().Be(manual);
        fromFallback.Should().BeFalse("явная ручная группировка — не fallback");
    }

    [Fact]
    public void ResolveReportTarget_ЧатВынесенВКорень_ДокладыватьНекуда()
    {
        // «Вынес из группы» значит «не докладывай туда» — доклад гасится целиком
        var executorSession = new Session { TaskId = "t-1", ParentDetached = true };

        TaskExecutionService.ResolveReportTarget(executorSession, Guid.NewGuid().ToString(),
                null, out var fromFallback)
            .Should().BeNull();
        fromFallback.Should().BeFalse("ParentDetached=true — гашение по решению пользователя, не аномалия");
    }

    // Новая ветка: ParentOverrideId=null && !ParentDetached, но резолвер по задаче не дал id.
    // Раньше это маскировалось под «вынесен в корень» (ParentSessionId==null), и доклад
    // терялся с Information-логом — что сутки прятало поломку DI-резолвера 2026-09-13/14.
    // Теперь: возвращаем SourceSessionId (аномалия не должна терять доклад) и взводим
    // fromFallback, чтобы вызывающий код залогировал Warning.
    [Fact]
    public void ResolveReportTarget_РезолверНеДалОтвета_FallbackНаSource()
    {
        var source = Guid.NewGuid().ToString();
        // TaskId задан, ParentOverrideId/ParentDetached пусты — ParentSessionId уйдёт в
        // TaskSourceSessionResolver(TaskId). Без установленного резолвера он вернёт null:
        // это и есть «резолвер не дал ответа».
        var executorSession = new Session { TaskId = "t-orphan" };

        TaskExecutionService.ResolveReportTarget(executorSession, source, null, out var fromFallback)
            .Should().Be(source);
        fromFallback.Should().BeTrue("аномалия — резолвер по задаче не вернул id, это не detached");
    }

    // Без TaskId ParentSessionId всегда null без вызова резолвера — НЕ аномалия, а просто
    // корневой чат без задачи. Гасим как detached (доклад не привязан к чату), но fromFallback
    // НЕ взводим — это не «резолвер не дал ответа», это «у чата нет задачи вовсе».
    [Fact]
    public void ResolveReportTarget_КорневойЧатБезЗадачи_ГасимКакDetached()
    {
        var source = Guid.NewGuid().ToString();
        var executorSession = new Session();  // ни TaskId, ни ParentOverrideId, ни ParentDetached

        TaskExecutionService.ResolveReportTarget(executorSession, source, null, out var fromFallback)
            .Should().BeNull("корневой чат без задачи — докладывать некуда, гасим как detached");
        fromFallback.Should().BeFalse("нет TaskId — это не аномалия резолвера, а просто корневой чат");
    }

    // ─── MINOR 2: групповой чат — реакция только от лица постановщика ───────────

    [Fact]
    public void CanSendDelegatorReaction_НеГрупповойЧат_Можно()
    {
        TaskExecutionService.CanSendDelegatorReaction(null, "a").Should().BeTrue();
        TaskExecutionService.CanSendDelegatorReaction(["a"], "a").Should().BeTrue();
    }

    [Fact]
    public void CanSendDelegatorReaction_ГрупповойЧатСПостановщикомСредиУчастников_Можно()
    {
        TaskExecutionService.CanSendDelegatorReaction(["a", "b", "c"], "b").Should().BeTrue();
    }

    [Fact]
    public void CanSendDelegatorReaction_ГрупповойЧатБезПостановщика_Нельзя()
    {
        // Переключить спикера не на кого — реагировать в группе некому,
        // ограничиваемся гостевой репликой B + L0-тостом
        TaskExecutionService.CanSendDelegatorReaction(["b", "c"], "a").Should().BeFalse();
    }

    // ─── ШАГ 2 без постановщика-персоны: авто-ход не запускаем ──────────────────
    // Задачу мог поставить человек из обычного чата (без персоны). ШАГ 1 (гостевая реплика)
    // при этом идёт — но платный авто-ход постановщика запускать не от чьего лица нельзя:
    // иначе рабочий чат оживал бы сам на каждое завершение задачи.

    [Fact]
    public void ShouldSendDelegatorReaction_БезПостановщика_False()
    {
        // CreatedByPersonaId=null → delegator null → ШАГ 2 не пускаем
        TaskExecutionService.ShouldSendDelegatorReaction(delegator: null).Should().BeFalse();
    }

    [Fact]
    public void ShouldSendDelegatorReaction_СПостановщиком_True()
    {
        var delegator = new Persona { Name = "Артём" };
        TaskExecutionService.ShouldSendDelegatorReaction(delegator).Should().BeTrue();
    }

    // ─── tier-effort: усилие ячейки персоны-исполнителя доезжает до Session.Effort ───
    // R2-Ш3 (обязательное до мержа, п.2): ExecutorRoute → CreateAsync(effort) → Session.Effort
    // (TaskExecutionService.cs:405→411). Фикстура — как у TaskExecutionServiceJoinTests:
    // настоящий SessionManager; ход CLI в тестовом окружении не поднимается, но сессия
    // исполнителя создаётся ДО старта хода, и Effort в ней — факт записи.

    [Fact]
    public async Task ExecuteAsync_ЯчейкаУсилияИсполнителя_ПишетсяВСессиюЗадачи()
    {
        var dir = Path.Combine(Path.GetTempPath(), "task_exec_effort_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        TaskManager? tasks = null;
        try
        {
            var config = new ConfigurationBuilder()
                .AddInMemoryCollection(new Dictionary<string, string?>
                {
                    ["DataPath"] = Path.Combine(dir, "projects.json"),
                    ["DefaultProjectsPath"] = Path.Combine(dir, "homes"),
                })
                .Build();

            var userStore = new UserStore(config, new FakeHostEnvironment(), NullLogger<UserStore>.Instance);
            var appSettings = new AppSettingsService(config);
            var projectManager = new ProjectManager(config, userStore, appSettings);
            var personas = new PersonaManager(config);
            tasks = new TaskManager(config, personas: personas);
            var broadcaster = new TestSessionBroadcaster();

            var pushStore = new PushSubscriptionStore(config);
            var jwt = new JwtService(config, userStore, NullLogger<JwtService>.Instance);
            var push = new PushService(config, pushStore, jwt, NullLogger<PushService>.Instance);
            var notifStore = new NotificationStore(config, NullLogger<NotificationStore>.Instance);
            var notif = new NotificationService(notifStore, broadcaster, push, personas, projectManager,
                NullLogger<NotificationService>.Instance);

            var wkStore = new WorkspaceKnowledgeStore(config);
            var knowledge = new KnowledgeService(new Mock<IHttpClientFactory>().Object,
                Microsoft.Extensions.Options.Options.Create(new DifyOptions()), wkStore);
            var notesSvc = new NotesService(projectManager, config, NullLogger<NotesService>.Instance);
            var notesKb = new NotesKnowledgeService(knowledge, notesSvc, userStore, config,
                NullLogger<NotesKnowledgeService>.Instance);

            var sessions = TaskExecutionSessionManagerFactory.Create(config, projectManager, userStore,
                appSettings, personas, knowledge, notesKb, broadcaster);
            // Резолвер как в DI: ячейки исполнителя читаются из матрицы персоны
            var assignments = new ModelAssignmentResolver(appSettings,
                userTiers: new UserModelTierResolver(userStore, appSettings));
            var sut = new TaskExecutionService(tasks, sessions, personas, broadcaster, push, notif,
                NullLogger<TaskExecutionService>.Instance, config, assignments: assignments);

            var user = userStore.Add("effort-owner", "password123", "user");
            var projectDir = Directory.CreateDirectory(Path.Combine(dir, "proj")).FullName;
            var project = projectManager.Create("EFF", projectDir, user.Id, user.Username);
            var persona = personas.Create(user.Id, "Исполнитель", null, null, null,
                model: null, effort: null, scope: PersonaScope.Project, projectId: project.Id,
                color: null, greeting: null, memoryEnabled: false,
                tierStrong: "glm-5.2", effortStrong: "high");
            var task = tasks.Create(project.Id, user.Id,
                new CreateTaskRequest("Усилие исполнителя", PersonaId: persona.Id));

            await sut.ExecuteAsync(task, auto: false);

            var session = sessions.GetById(tasks.GetById(task.Id)!.LinkedSessionId!)!;
            session.Effort.Should().Be("high",
                "усилие выигравшей ячейки персоны-исполнителя — сырое значение шкалы в Session.Effort");
            session.Model.Should().Be("glm-5.2");
        }
        finally
        {
            // Реестр гасится ДО удаления каталога (образец — SessionManagerTestBase.Dispose)
            tasks?.Dispose();
            Helpers.TestFs.DeleteDirectoryResilient(dir);
        }
    }

    // Ячейка effort этапа-слепка (Шаг «усилие в матрицу этапа»): ExecutorRoute читает
    // только task.Stage (И4) — xhigh из слепка доезжает до Session.Effort исполнителя
    // на модели local-qwen, выбор модели при этом не меняется.
    [Fact]
    public async Task ExecuteAsync_EffortЭтапаВСлепке_ПишетсяВСессиюЗадачи()
    {
        var dir = Path.Combine(Path.GetTempPath(), "task_exec_stage_effort_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        TaskManager? tasks = null;
        try
        {
            var config = new ConfigurationBuilder()
                .AddInMemoryCollection(new Dictionary<string, string?>
                {
                    ["DataPath"] = Path.Combine(dir, "projects.json"),
                    ["DefaultProjectsPath"] = Path.Combine(dir, "homes"),
                    // Изолированный провайдер local-qwen — модель для слепка этапа
                    ["LlmProviders:local-qwen:DisplayName"] = "Локальная Qwen3.8-27B",
                    ["LlmProviders:local-qwen:AnthropicBaseUrl"] = "http://127.0.0.1:8080",
                    ["LlmProviders:local-qwen:IsLocal"] = "true",
                    ["LlmProviders:local-qwen:Models:0:Id"] = "qwen38-27b",
                })
                .Build();

            var userStore = new UserStore(config, new FakeHostEnvironment(), NullLogger<UserStore>.Instance);
            var appSettings = new AppSettingsService(config);
            var projectManager = new ProjectManager(config, userStore, appSettings);
            var personas = new PersonaManager(config);
            tasks = new TaskManager(config, personas: personas);
            var broadcaster = new TestSessionBroadcaster();

            var pushStore = new PushSubscriptionStore(config);
            var jwt = new JwtService(config, userStore, NullLogger<JwtService>.Instance);
            var push = new PushService(config, pushStore, jwt, NullLogger<PushService>.Instance);
            var notifStore = new NotificationStore(config, NullLogger<NotificationStore>.Instance);
            var notif = new NotificationService(notifStore, broadcaster, push, personas, projectManager,
                NullLogger<NotificationService>.Instance);

            var wkStore = new WorkspaceKnowledgeStore(config);
            var knowledge = new KnowledgeService(new Mock<IHttpClientFactory>().Object,
                Microsoft.Extensions.Options.Options.Create(new DifyOptions()), wkStore);
            var notesSvc = new NotesService(projectManager, config, NullLogger<NotesService>.Instance);
            var notesKb = new NotesKnowledgeService(knowledge, notesSvc, userStore, config,
                NullLogger<NotesKnowledgeService>.Instance);

            var sessions = TaskExecutionSessionManagerFactory.Create(config, projectManager, userStore,
                appSettings, personas, knowledge, notesKb, broadcaster);
            var assignments = new ModelAssignmentResolver(appSettings,
                userTiers: new UserModelTierResolver(userStore, appSettings));
            var sut = new TaskExecutionService(tasks, sessions, personas, broadcaster, push, notif,
                NullLogger<TaskExecutionService>.Instance, config, assignments: assignments);

            var user = userStore.Add("stage-effort-owner", "password123", "user");
            var projectDir = Directory.CreateDirectory(Path.Combine(dir, "proj")).FullName;
            var project = projectManager.Create("SEF", projectDir, user.Id, user.Username);
            // Персона без effort-ячеек: модель даёт её ячейка (local-qwen), усилие — только этап
            var persona = personas.Create(user.Id, "Исполнитель", null, null, null,
                model: null, effort: null, scope: PersonaScope.Project, projectId: project.Id,
                color: null, greeting: null, memoryEnabled: false,
                tierStrong: "qwen38-27b", effortStrong: null);
            var task = tasks.Create(project.Id, user.Id,
                new CreateTaskRequest("Усилие этапа", PersonaId: persona.Id));
            // Слепок этапа с xhigh — так его пишет TaskManager.Create из шаблона (BuildStageSnapshot)
            task.Stage = new StageSnapshot { EffortStrong = "xhigh" };

            await sut.ExecuteAsync(task, auto: false);

            var session = sessions.GetById(tasks.GetById(task.Id)!.LinkedSessionId!)!;
            session.Effort.Should().Be("xhigh",
                "ячейка effort слепка этапа — сырое значение шкалы в Session.Effort");
            session.Model.Should().Be("qwen38-27b",
                "настройка effort этапа не меняет выбор модели");
        }
        finally
        {
            tasks?.Dispose();
            Helpers.TestFs.DeleteDirectoryResilient(dir);
        }
    }

}
