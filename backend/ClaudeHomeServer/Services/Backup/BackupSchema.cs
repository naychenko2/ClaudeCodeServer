namespace ClaudeHomeServer.Services.Backup;

// Версия формата данных на диске (все сторы data/ разом, одним числом).
public static class BackupSchema
{
    /// <summary>
    /// ИНКРЕМЕНТИРОВАТЬ РУКАМИ при ломающем изменении формата сторов: удалении/переименовании
    /// поля, удалении значения enum, смене структуры файла. Добавление нового поля с дефолтом
    /// ломающим НЕ является (старый архив читается новым кодом штатно).
    ///
    /// Зачем: восстановление архива, снятого более новой версией приложения, обязано падать
    /// с внятной ошибкой. Иначе незнакомое значение enum роняет десериализацию, а
    /// JsonFileStore.Load на этом переименовывает файл в .corrupt-*.bak и отдаёт пустой
    /// стор — сервер бодро стартует без персон, и узнаёшь об этом через день.
    /// </summary>
    // 3 — из users.json убрано поле NtHash (NT-хэш пароля больше не хранится)
    // 4 — новые значения PersonaSpecialty (BackendExecutor, FrontendExecutor): старый код
    //     не знает их и уронил бы десериализацию personas.json при восстановлении
    // 5 — SpecialtySettingsStore.FormatVersion 1→2 (пресет-цепочки Steps, матрицы уровней у
    //     специальности/персоны): старый код не знает полей и обнулил бы стор при восстановлении
    // 6 — из Project удалено поле McpServersOff (deny-модель MCP умерла вместе с флагом
    //     mcp-allowlist): старый код при сериализации писал бы его обратно, а проверка
    //     целостности формата держится на этом инкременте
    // 7 — новое значение PersonaSpecialty (DevopsExecutor): старый код не знает его и
    //     уронил бы десериализацию personas.json при восстановлении (тот же кейс, что 3→4
    //     для BackendExecutor/FrontendExecutor)
    // 8 — из ProjectIcon удалены ImageFile/OriginalFile/Crop и значение enum Image, добавлен
    //     Glyph (ADR-009 §6): старый код не знает поля Glyph и при первом же Save молча
    //     вытер бы значки у всех проектов; Kind=1 (бывший Image) выведен из обращения
// 9 — из SessionWorkLoop удалены ExecutionsStarted/MaxExecutions и убран enum WorkLoopRunQuota
    //     (дефект «два лимита по 20»: цикл теперь считает возвраты из ожидания, не запуски
    //     задач). System.Text.Json молча игнорирует лишние поля — старые сессии с этими
    //     полями читаются штатно, но SchemaVersion всё равно поднимаем для ArchiveSchema.
    // 10 — PersonaScope.Sphere в personas.json: старый код не знает значения enum и уронил бы
    //     десериализацию personas.json при восстановлении (тот же кейс, что инкременты 4 и 7: новые значения PersonaSpecialty)
    // (не инкремент) — удалены Session.DesktopChat и Project.DesktopAgentEnabled (руки ADR-008):
    //     аддитивные bool с дефолтом false, старый архив читается новым кодом, новый — старым.
    // 11 — ProviderPlan.NextPaymentDate и Period в provider-plans.json стали nullable (дата и
    //     период — пара оплаченного цикла; у модели оплаты «по расходу» их нет вовсе): старый
    //     код десериализует null в DateOnly и роняет чтение всего файла (JsonFileStore →
    //     .corrupt-*.bak → пустой стор планов). Добавление рядом provider-billing.json само
    //     по себе не ломающее — старый код его не читает; ломающее — именно null в несъёмном
    //     поле. Конвертера в прежнюю форму нет: при возврате к старому коду восстанавливают
    //     предволновой снимок, а новые настройки и правки планов не переносятся.
    // 12 — из SessionTeamImplement удалены легаси-поля стадии/волн (Stage, StageBeforeDecision,
    //     WaveNumber, ClosedWave, PlannedWaves, WaveStartedAt, WaveActivityAt; C1c, ADR-043):
    //     стадия вычисляется TeamStageReader из фазы и сырых фактов, хранимая отсечка одна —
    //     Phase. Старые записи sessions.json с этими полями читаются штатно (System.Text.Json
    //     лишние поля игнорирует), но удаление поля — ломающее изменение (см. шапку): архивы,
    //     снятые на 12, старый код обязан отвергать.
    // 13 — новые значения PersonaSpecialty (LocalCorrectnessReviewer, LocalContractsReviewer):
    //     старый код не знает их и уронил бы десериализацию personas.json при восстановлении
    //     (тот же кейс, что инкременты 4, 7 и 10: новые значения PersonaSpecialty)
    public const int Version = 13;
}
