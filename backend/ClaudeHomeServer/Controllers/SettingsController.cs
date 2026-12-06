using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace ClaudeHomeServer.Controllers;

[ApiController]
[Authorize]
[Route("api/settings")]
public class SettingsController(AppSettingsService appSettings) : ControllerBase
{
    [HttpGet]
    public IActionResult Get() => Ok(appSettings.Get());

    // Настройки серверные и общие для всех, поэтому запись — только админам. ClaudeBilling
    // из запроса не принимается: сервер всегда сохраняет "subscription" (переключатель снят,
    // поле осталось в контракте). Чтение оставляем всем.
    [HttpPut]
    [Authorize(Roles = "admin")]
    public IActionResult Update([FromBody] AppSettings settings) => Ok(appSettings.Save(settings));
}
