namespace ClaudeHomeServer.Services;

// Узкий шов «чат привязан к фиче?» (S2d-7b-2). Нужен SessionManager.SetChatVisibility: чат,
// уже входящий в фичу (ключевой, шага, исполнитель — единое правило FeatureChatMembership),
// приватным не делается. Знание о привязках живёт в вертикали Tasks, прямой зависимости
// ядро → Tasks нет: SessionManager берёт реализацию лениво из IServiceProvider (не из
// конструктора), поэтому цикла DI нет.
public interface IFeatureChatLinks
{
    // true — чат входит хотя бы в одну фичу владельца ownerId.
    bool IsBoundToFeature(string ownerId, string chatId);

    // Б1 «Имя ключевого чата = название фичи»: фича, для которой чат — ключевой по правилу
    // отображения имени (явный чат старта при подтверждённой паре, иначе единственное живое
    // звено цепочки), и чат однозначен (состоит ровно в одной фиче). null — ключевой привязки
    // для имени нет: обычный/исполнительский/общий неоднозначный чат, чат удалён или чужой.
    // Старые входы переименования чата по этому ответу отказывают (FeatureChatRenameRequired).
    string? KeyFeatureIdOf(string ownerId, string chatId);

    // Ф3 (гейт координатора фичи): чат — ключевой чат фичи для ПРАВИЛ, а не для имени.
    // true, если чат — первое живое звено цепочки FeatureKeyChain хотя бы одного эпика
    // владельца (Role=feature) со статусом не Done: то же правило, по которому идут доклады
    // (TaskExecutionService.ResolveFeatureKeyChat), а не KeyChatOf для имени (Б1).
    // Гейт «координатор не пишет код» действует только при этом признаке И персоне чата.
    bool IsFeatureCoordinatorChat(string ownerId, string chatId);
}

// Отказ старого входа переименования чата (Б1): имя ключевого чата задаёт название фичи.
// Session.Name у такого чата не переписывается — переименование идёт одной подтверждённой
// командой (chatId, featureId, expectedTitle, title) и меняет ровно одну запись эпика.
// Наследник InvalidOperationException: существующие catch-и дверей (400/Deny) его ловят,
// а REST-контроллеры переводят в 409 с машинным кодом.
public sealed class FeatureChatRenameRequiredException() : InvalidOperationException(Text)
{
    public const string Code = "feature_chat_rename_required";

    public const string Text =
        "Это ключевой чат фичи: его имя — название фичи. Переименование меняет название фичи " +
        "и выполняется подтверждённой командой переименования из чата.";
}
