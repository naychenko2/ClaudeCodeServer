using System.Text.Encodings.Web;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;

namespace ClaudeHomeServer.Controllers;

// Общие опции сериализации ответов history-ручек (W3 B2, волна 3 «Быстродействие чатов»).
// Обе ручки (SessionsController.GetHistory и ChatsController.GetHistory) отдают один и тот же
// payload — List<StoredMessage> / HistoryWindow — и обязаны совпадать на прово побайтово
// (паритет веток W3 A1); опции у них одни, здесь.
//
// Контракт = копия того, что эти payload'ам отдаёт MVC сегодня (Program.cs: базовые
// JsonSerializerDefaults.Web — camelCase — плюс JsonStringEnumConverter(CamelCase)): PromptCache
// обязан отдавать PromptCacheMissReason строкой, а не числом (та же причина, что у опций
// ChatHistoryService). Отличается только энкодер: дефолтный уводит любой не-ASCII в \uXXXX,
// и кириллическая буква стоит 6 байт вместо 2 в UTF-8. Замер W3-0a на продовом снимке: ответ
// истории 68-МиБ чата — 20,8 МБ разжатых; литералы UTF-8 сокращают его примерно вдвое.
// «Unsafe» в имени энкодера — ровно про HTML-контекст, которого в JSON-ответе нет; та же
// логика, что у TaskManager.SaveOptions и ChatHistoryService (B1).
//
// Точечно, не глобально (решение владельца 01.12): глобальные MVC-опции и ETagJsonResult не
// тронуты — остальные ручки экранируют как прежде (regression-тест на features/index).
// Если глобальные опции сдвинутся — эта копия обязана проследовать за ними: паритет и
// экранирование мерятся тестами по проводу, не по описанию опций.
internal static class HistoryJsonOptions
{
    public static readonly JsonSerializerOptions Response = new(JsonSerializerDefaults.Web)
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        Converters = { new System.Text.Json.Serialization.JsonStringEnumConverter(JsonNamingPolicy.CamelCase) },
    };

    // Ответ тела (200) и его 400 — одними опциями: текст ошибки тоже русский, его
    // экранирование не должно отличаться от тела.
    public static JsonResult Ok(object value) => new(value, Response);

    public static JsonResult BadRequest(string error) =>
        new(new { error }, Response) { StatusCode = StatusCodes.Status400BadRequest };
}
