using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Memory;

namespace ClaudeHomeServer.Services;

// One-shot ответ персоны от её лица: слой персоны (роль + характер) + recall её долгой
// памяти + выжимки Always-привязок + вопрос; модель и effort — персоны. После ответа
// консультация уходит в её память (autolearn, фон). Вынесен из PersonasController.Ask,
// чтобы персон можно было спрашивать без HTTP (persona_ask из MCP персон). Анти-рекурсия
// по построению: one-shot идёт без MCP-серверов — «спросить третью персону» изнутри нельзя.
public sealed class PersonaAskService(
    PersonaMemoryService memory,
    PersonaPromptBuilder promptBuilder,
    PersonaBindingsService bindings,
    PersonaMemoryAutolearnService autolearn,
    IOneShotRunner oneShot,
    IConfiguration config,
    ILogger<PersonaAskService> log,
    ModelAssignmentResolver? assignments = null)
{
    // localProject (B5, фича «Запрещённые провайдеры в локальных проектах»): контекст
    // вопроса пришёл из ЛОКАЛЬНОГО проекта — модель персоны с провайдером
    // HiddenInLocalProjects деградирует в дефолт CLI, вызов не достигает запрещённого
    // провайдера. Ставят вызывающие, у которых есть проектный контекст (MCP-тулсет,
    // контроллер), через ProjectCapabilities.IsDeviceBound. Дефолт false — серверный
    // проект, поведение как до фичи.
    public async Task<string> AskAsync(string ownerId, Persona persona, string question,
        string? context, CancellationToken ct, bool callerIsPrivate, bool localProject = false)
    {
        // Модель вызова резолвится ДО сборки промпта: дисциплинарная обвязка
        // (PersonaPromptBuilder.DisciplineFor) берётся по провайдеру модели, а persona.Model
        // пуст у персон, чья модель задаётся слотами/пресетами, — обвязка всегда выходила
        // claude-веткой, даже когда вызов шёл на локальной или GLM-модели (дефект ревизии 18.11).
        // Дисциплина и исполнение обязаны идти от одного значения: runModel — то, что уйдёт в раннер.
        // Персона без своей модели отвечает своим уровнем, без уровня — моделью места
        // «чат с персоной» (слоты тиров), как и её обычный чат; прежде такой one-shot
        // уходил на дефолт CLI мимо настроек. При null от резолвера остаётся fallback на persona.Model.
        // Маршрут (Model, Effort) — единая точка резолвера (фича tier-effort): усилие ячейки
        // уходит в раннер СЫРЫМ значением шкалы, подгонка под провайдера — EffortFor внутри раннера.
        var (routeModel, routeEffort) = assignments is not null
            ? assignments.PersonaRoute(persona, ownerId,
                LocalActionCatalog.DefaultTierOf(LocalActionCatalog.ChatPersona))
            : (persona.Model, persona.Effort);
        var askModel = assignments?.Resolve(LocalActionCatalog.ChatPersona, routeModel, ownerId)
            ?? persona.Model;
        var runModel = oneShot.NormalizeModel(askModel);

        var sb = new System.Text.StringBuilder();
        sb.AppendLine(promptBuilder.Build(persona, runModel, greeted: false));

        // Релевантная память — best-effort: без неё ответ всё равно валиден
        if (persona.MemoryEnabled)
        {
            try
            {
                // Шкала скоринга — взвешенная сумма (PersonaMemoryScorer), порог ~0.30
                var minScore = double.TryParse(config["Persona:RecallMinScore"],
                    System.Globalization.CultureInfo.InvariantCulture, out var ms) ? ms : 0.30;
                var recall = await memory.BuildRecallAsync(ownerId, persona.Id, question, topK: 5, minScore);
                if (!string.IsNullOrWhiteSpace(recall?.Text)) sb.AppendLine().AppendLine(recall.Text);
            }
            catch (Exception ex) { log.LogWarning(ex, "persona_ask: recall памяти {Persona}", persona.Id); }
        }

        // Выжимки Always-привязок по тексту вопроса — тоже best-effort: инструментов
        // у one-shot нет, единственный способ дать персоне её источники — серверный
        try
        {
            var extracts = await bindings.BuildAlwaysExtractsAsync(ownerId, persona, question);
            if (!string.IsNullOrWhiteSpace(extracts)) sb.AppendLine().AppendLine(extracts);
        }
        catch (Exception ex) { log.LogWarning(ex, "persona_ask: выжимки привязок {Persona}", persona.Id); }

        sb.AppendLine();
        sb.AppendLine("Тебя спрашивает ассистент пользователя из другого разговора. Этот разговор ты не видишь — " +
                      "отвечай по вопросу и переданному контексту, от своего лица и в своём характере, по существу.");
        if (!string.IsNullOrWhiteSpace(context))
            sb.AppendLine($"\nКонтекст: {context.Trim()}");
        sb.AppendLine($"\nВопрос: {question.Trim()}");

        var timeout = TimeSpan.FromMilliseconds(
            int.TryParse(config["Persona:AskTimeoutMs"], out var t) ? t : 120_000);
        // Только именованные: ownerId и effort — соседние string?, и позиционный effort
        // молча вставал на место владельца — ход уходил в локальную среду мимо песочницы
        var answer = await oneShot.RunAsync(sb.ToString(), runModel,
            timeout: timeout, ct: ct, ownerId: ownerId, effort: routeEffort,
            label: null, localProject: localProject);
        if (string.IsNullOrWhiteSpace(answer))
            throw new InvalidOperationException("Персона не ответила (пустой ответ модели)");

        // Консультация не должна быть бесследной для памяти персоны (фон, best-effort) —
        // кроме вызова из приватного чата: ответ уходит вызывателю, в общую полку не пишем
        autolearn.LearnFromConsultation(persona, question, answer, callerIsPrivate);
        return answer;
    }
}
