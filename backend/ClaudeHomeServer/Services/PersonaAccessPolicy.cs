using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services;

// Профили доступа персон (P6): превращают Persona.Access в список запрещённых
// инструментов сессии (ExtraDisallowedTools поверх конфига Claude:DisallowedTools).
// Сюда же перенесено прежнее правило «web выключен → запрет WebSearch/WebFetch».
public static class PersonaAccessPolicy
{
    // Профиль «Только чтение»: смотрит и советует, но ничего не меняет.
    // Файловые мутации + Bash целиком + мутирующие инструменты наших MCP-серверов
    // (имена сверены с mcp/*-server/index.js; ключи серверов — из BuildTurnMcpConfig).
    // memory_remember/memory_forget НЕ запрещаем: долгая память — её собственная.
    public static readonly string[] ReadOnlyDisallowed =
    [
        // Файловые мутации CLI
        // MultiEdit убран: в CLI 2.1.x такого инструмента нет, а неизвестное имя в deny-правиле
        // роняет запуск claude с кодом 1. Прямой замены у него нет — правки идут вызовами Edit,
        // который и так в списке, так что запрет на мутации файлов не ослаб.
        "Edit", "Write", "NotebookEdit",
        // Bash целиком (и фоновые процессы)
        "Bash", "KillShell",
        // MCP задач (mcp__tasks__*)
        "mcp__tasks__tasks_create", "mcp__tasks__tasks_update", "mcp__tasks__tasks_complete",
        "mcp__tasks__tasks_delete", "mcp__tasks__tasks_add_subtask", "mcp__tasks__tasks_toggle_subtask",
        // Старт фичи: создаёт чат, эпик и ход — пишущее действие, «Только чтение» его не ведёт
        "mcp__tasks__tasks_start_feature",
        // MCP заметок (mcp__notes__*)
        "mcp__notes__notes_create", "mcp__notes__notes_update", "mcp__notes__notes_delete",
        // MCP персон (mcp__personas__*)
        "mcp__personas__personas_create", "mcp__personas__personas_update",
        "mcp__personas__personas_delete", "mcp__personas__personas_generate_avatar",
        // Рабочее пространство (wsp, ADR-012 волна 3): все МУТИРУЮЩИЕ инструменты — файлы
        // (включая files_to_markdown: он сохраняет .md в проекте), git-запись, проекты и
        // теги, базы знаний, создание/переименование чатов и деструктив. Находка приёмки
        // волны 3.1: шапка тулсета и ADR утверждали этот гейт, а списка не было — профиль
        // «Только чтение» спокойно звал files_write. Чтение и ОБЩЕНИЕ (chats_send/
        // chats_report_up — как память memory_remember выше) не запрещаем.
        // Соответствие имён каталогу инструментов держит WorkspaceToolsetParityTests.
        "mcp__wsp__files_write", "mcp__wsp__files_mkdir", "mcp__wsp__files_rename",
        "mcp__wsp__files_to_markdown", "mcp__wsp__files_delete",
        "mcp__wsp__git_commit", "mcp__wsp__git_stage",
        "mcp__wsp__projects_create", "mcp__wsp__projects_update", "mcp__wsp__tags_apply",
        "mcp__wsp__tags_remove",
        "mcp__wsp__knowledge_index", "mcp__wsp__kb_add_document",
        "mcp__wsp__chats_create", "mcp__wsp__chats_update", "mcp__wsp__chats_delete",
        // C4-модель проекта: создание, правка и удаление элементов, правка связей (тулсет
        // отклоняет их и сам; соответствие ArchitectureToolset.WriteTools держит тест)
        "mcp__architecture__arch_create_element", "mcp__architecture__arch_update_element",
        "mcp__architecture__arch_delete_element", "mcp__architecture__arch_set_connection",
        // Видео-редактор: сохранение в проект, правка и сборка фильма, съёмка (тратит деньги),
        // увеличение и озвучка сцены (локальная GPU) и отмена; в автодопуске ходов, поэтому без этой строки «Только чтение» писало бы без карточки
        "mcp__video-editor__video_save_scene", "mcp__video-editor__video_film_edit",
        "mcp__video-editor__video_film_build", "mcp__video-editor__video_shoot",
        "mcp__video-editor__video_cancel", "mcp__video-editor__video_enhance", "mcp__video-editor__video_voice",
    ];

    // Может ли персона запускать произвольный код (Bash не запрещён целиком). Инструменты,
    // которые исполняют код проекта мимо Bash (run_tests), обязаны спрашивать именно это,
    // а не один ReadOnly: у Custom-персоны Bash бывает снят точечно. Шаблоны вида
    // «Bash(git:*)» — частичный запрет и запуском кода не считаются.
    public static bool AllowsBash(Persona? persona) =>
        BuildExtraDisallowed(persona)?.Contains("Bash", StringComparer.Ordinal) != true;

    // Итоговый список дополнительных запретов сессии персоны:
    // выключенный «web» + профиль доступа (ReadOnly-список или пользовательский
    // список при Custom). null — запретов нет (или персоны нет).
    // webAllowed — готовое решение по «web» от вызывающего (PersonaBindingsService.
    // EffectiveToolEnabled: Tool-привязка приоритетнее Persona.Tools); null — фолбэк
    // по Persona.Tools для путей без привязок. Запреты складываются: побеждает более строгий.
    // stageDisallowed — запреты слепка этапа (Stage.DisallowedTools, И5): итог прав = права
    // персоны ∩ права этапа, то есть запреты СКЛАДЫВАЮТСЯ; расширить права этап не может.
    // Действует и у исполнителя без персоны.
    public static IReadOnlyList<string>? BuildExtraDisallowed(Persona? persona, bool? webAllowed = null,
        IReadOnlyList<string>? stageDisallowed = null)
    {
        if (persona is null && stageDisallowed is not { Count: > 0 }) return null;

        var result = new List<string>();
        if (persona is null)
        {
            result.AddRange(stageDisallowed!);
            return Clean(result);
        }

        // Возможность «web» выключена — запрещаем встроенные веб-тулы CLI
        var webEnabled = webAllowed
            ?? persona.Tools is null || persona.Tools.Contains("web", StringComparer.OrdinalIgnoreCase);
        if (!webEnabled)
        {
            result.Add("WebSearch");
            result.Add("WebFetch");
            // Продуктовый сервер веб-поиска — второй путь в интернет, и выключенный «web»
            // обязан резать оба. Первый рубеж — объявление сервера (SessionManager.
            // BuildWebSearchContext спрашивает ту же возможность), здесь defense-in-depth:
            // запрет переживает и рассинхрон гейтов, и объявление сервера прежним ходом
            result.Add("mcp__websearch__web_search");
            result.Add("mcp__websearch__web_read");
        }

        switch (persona.Access)
        {
            case PersonaAccess.ReadOnly:
                result.AddRange(ReadOnlyDisallowed);
                break;
            case PersonaAccess.Custom when persona.DisallowedTools is { Count: > 0 }:
                result.AddRange(persona.DisallowedTools);
                break;
        }

        if (stageDisallowed is { Count: > 0 }) result.AddRange(stageDisallowed);
        return Clean(result);
    }

    private static IReadOnlyList<string>? Clean(List<string> result)
    {
        var clean = result
            .Select(t => t.Trim())
            .Where(t => t.Length > 0)
            .Distinct(StringComparer.Ordinal)
            .ToList();
        return clean.Count > 0 ? clean : null;
    }
}
