namespace ClaudeHomeServer.Services.Execution;

// Маркер ИЗОЛИРОВАННОЙ среды исполнения (фича «Сменные харнессы CCS», H2E/D-H2E, эпик c4946503).
// Гейт запуска пилота (HarnessLaunchPolicy.RefuseLaunch, нога «изоляция») читает по нему ТИП
// среды, а не non-nullness лаунчера: LauncherFactory.ForOwner/ForProject не возвращают null
// (для не-Container-владельца — LocalProcessRunner.Instance), и старое `launcher is not null`
// было бы всегда true по построению — ветка «Изоляция запуска невозможна» недостижима
// (вердикт C-H2E, блокер 1).
//
// Маркер реализует ТОЛЬКО контейнерная песочница (DockerProcessRunner): процесс живёт внутри
// контейнера (ProcessSpec, IPathMapper, чистое окружение, токен хода /gw — без ключей провайдера).
// LocalProcessRunner (хост сервера) и RemoteProcessRunner (устройство пользователя) изолированными
// средами НЕ являются: пилоту не-изолированного владельца отказ до запуска — запасного старта
// на хосте нет (эталон claude-code гейтом не покрыт и на хосте работает как раньше).
// Тестовые двойники, не объявившие маркер, по умолчанию не-изолированы (fail-closed).
public interface IIsolatedProcessLauncher
{
}