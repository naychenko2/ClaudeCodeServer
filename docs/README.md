# Документация проекта

Карта корпуса: что лежит в каждом разделе и куда класть новое. Вход в проект —
[README.md](../README.md) (что это и как запустить) и [CLAUDE.md](../CLAUDE.md)
(карта кода, инварианты, соглашения); отсюда начинаются детали.

Разделы отвечают на разные вопросы, поэтому папка выбирается по **роли документа**,
а не по теме: одна и та же подсистема может иметь и справочник в `architecture/`,
и инструкцию по эксплуатации в `operations/`.

## Разделы

| Раздел | Отвечает на вопрос | Что внутри |
|---|---|---|
| `architecture/` | как устроено | справочники подсистем — обязательное чтение перед правками кода |
| `observability/` | что видно в проде | телеметрия: обзор, аудит поверхностей, дашборды, развёртывание SigNoz |
| `modules/` | как подключаются внешние модули | контракт «ядро ↔ модуль» и ТЗ на его части |
| `operations/` | как запускать и обслуживать | контейнер, удалённый доступ |
| `design/` | как это выглядит | конвенция дизайна, аудит соответствия макетам, кликабельные прототипы |
| `adr/` | почему решили так | architecture decision records |
| `research/` | что выяснили | исследования и срезы во времени — **не поддерживаются** после написания |
| `omo/` | чужие материалы | переводы промптов oh-my-openagent + правовая рамка |
| `assets/` | картинки и файлы | скриншоты README, тема OnlyOffice |

Ссылки на конкретные документы — ниже: панель «Документация» открывает по ссылке файл,
а папку показать не может, поэтому в таблице они и не ссылки.

## Что где лежит

**architecture/** — [api.md](architecture/api.md) (справочник REST),
[conventions.md](architecture/conventions.md) (соглашения разработки: тесты и CI на Linux,
хранилища, транскрипты, чеклист бэкапа),
[features.md](architecture/features.md) (детали реализованных фич),
[sandbox.md](architecture/sandbox.md) (среда исполнения local/container),
[llm-providers.md](architecture/llm-providers.md),
[mcp-servers.md](architecture/mcp-servers.md),
[knowledge.md](architecture/knowledge.md) (заметки и Dify),
[file-watching.md](architecture/file-watching.md) (наблюдение за деревом файлов),
[device-agent-local-api.md](architecture/device-agent-local-api.md) (localhost-API агента устройства и модель угроз),
[device-agent-distribution.md](architecture/device-agent-distribution.md) (раздача,
самообновление и супервизор агента устройства),
[personas.md](architecture/personas.md),
[onboarding-intro.md](architecture/onboarding-intro.md) (знакомство: личное и проектное v2),
[team-implement-mode.md](architecture/team-implement-mode.md) (режим чата-штаба),
[spend-analytics-api.md](architecture/spend-analytics-api.md).

**features/** — [spheres.md](features/spheres.md) (сферы: зоны персоны, две полки памяти, граница MVP),
[local-model-stats.md](features/local-model-stats.md) (статистика локальных моделей: панель «Локальные модели», кольцо Ctx, строка ожидания GPU в карточках, включение на деве),
[local-model-external-access.md](features/local-model-external-access.md) (внешний доступ к локальной модели: фасад `/ext/llm` — Anthropic и OpenAI под ключом площадки `ccsk_…`, квоты и расход, отказы, ops-чек-лист Caddy),
[audio-editor.md](features/audio-editor.md) (редактор звука: режимы
Голос / Музыка / Обработка, поставщики, нити и версии, «Голоса», склейка и монтаж, агент),
[video-editor.md](features/video-editor.md) (редактор видео: сцены, фильм, сборка, агент `video_*`),
[decision-history-import-texts.md](features/decision-history-import-texts.md)
(тексты README ветки `ccs/dossiers/v1` и подписей импорта в панели «История решений»),
[desktop-agent.md](features/desktop-agent.md) и
[desktop-agent-client.md](features/desktop-agent-client.md) (исторические: руки ADR-008, удалены
2026-09-30),
[image-generation.md](features/image-generation.md) (выбор генератора картинок:
иконка проекта, аватар персоны), [image-editor.md](features/image-editor.md) (редактор
картинок v2: поставщики, чат картинки, агент, правки без ИИ),
[midi-editor.md](features/midi-editor.md) (просмотрщик нот: нотная лента, проигрывание через
Tone.js, где встроен, инварианты ленивой загрузки), [model-presets-and-tiers.md](features/model-presets-and-tiers.md),
[model-providers-rework.md](features/model-providers-rework.md),
[model-route-format-validation.md](features/model-route-format-validation.md),
[project-backgrounds.md](features/project-backgrounds.md),
[project-icon-glyphs.md](features/project-icon-glyphs.md) (значок проекта вместо картинки:
тексты интерфейса и «Что нового»),
[project-onboarding-v2.md](features/project-onboarding-v2.md) (знакомство с проектом v2:
статус и источники правды),
[video-panel.md](features/video-panel.md) (видео: эфиры телеканалов и лента
подписок YouTube — почему СМОТРИМ, а не Rutube, и почему плеер всегда анонимен),
[voice-barge-in.md](features/voice-barge-in.md) (перебивание голосом в разговоре:
устройство, ограничения, критерии снятия флага),
[architecture-section.md](features/architecture-section.md) (раздел «Архитектура»: C4-модель
проекта файлом под git, мост с Viaduct, сборка из кода, тулсет `arch_*`, ограничения),
[features-overview.md](features/features-overview.md) (обзор фич: страница фичи и её
вкладки, панель фичи в чате, состояния, честный прогресс, журнал событий, статистика
и деление расхода общего чата),
[plugins.md](features/plugins.md) (плагины: зачем фича, что видит человек, «Что нового»
и границы; за двумя флагами `plugins-mvp` и `plugins-build-yourself`),
[task-acceptance-criteria.md](features/task-acceptance-criteria.md) (критерии приёмки и свидетельства у задачи: гейт закрытия, кто меняет критерии, причина возврата, оговорка «не граница безопасности»).

**observability/** — [overview.md](observability/overview.md) — главный документ раздела;
[audit.md](observability/audit.md), [dashboards.md](observability/dashboards.md),
[incident-queries.md](observability/incident-queries.md) (раздел «Инциденты»: форма
запросов к SigNoz, состав досье и ограничения связки) и
[signoz-setup.md](observability/signoz-setup.md) подчинены ему.

**modules/** — [integration-contract.md](modules/integration-contract.md) — источник правды;
ТЗ ([core-requirements.md](modules/core-requirements.md), [design-kit.md](modules/design-kit.md),
[llm-channel.md](modules/llm-channel.md)) ссылаются на него.

**operations/** — [docker.md](operations/docker.md) (сборка и запуск в контейнере),
[remote-access.md](operations/remote-access.md) (Tailscale + HTTPS),
[viaduct-module.md](operations/viaduct-module.md) (сборка, раздача и выкатка редактора Viaduct),
[release-linux.md](operations/release-linux.md) (ручная выкатка на Linux-прод + `watch_start`),
[deploy-linux.md](operations/deploy-linux.md) (включение контура выкатки из чата на Linux: секция `Deploy` в `appsettings.Local.json`, порядок «сначала ручная, потом `Enabled=true`»),
[testing.md](operations/testing.md) (наборы Fast/Host/Slow, шарды по классу в CI и `run_tests`, сторожа, пул общих хостов, коллекции xunit, известные пределы),
[qa-stand.md](operations/qa-stand.md) (QA-прогон фичи на стенде из worktree: хелперы, шаблон, `run_tests` с `target=frontend/e2e/qa`).

**design/** — [guidelines.md](design/guidelines.md) (обязательна для правок UI),
[target-devices.md](design/target-devices.md) (приоритетные устройства и их ширины
в CSS-пикселях), [audit.md](design/audit.md) (сверка реализации с макетами),
`mockups/` — кликабельные прототипы в HTML.

**adr/** —
[ADR-001](adr/ADR-001-task-and-chat-origin.md) (происхождение задач и чатов),
[ADR-002](adr/ADR-002-code-graph-god-nodes-in-prompt.md) (god-nodes Code Graph в промпт хода),
[ADR-003](adr/ADR-003-code-graph-in-worktrees.md) (Code Graph в чатах с worktree),
[ADR-004](adr/ADR-004-change-dossiers.md) (паспорта изменений),
[ADR-005](adr/ADR-005-link-reader-server.md) (серверная часть режима чтения ссылок),
[ADR-006](adr/ADR-006-reader-embed-check.md) (проверка встраиваемости для «Чтения»),
[ADR-007](adr/ADR-007-model-preset-chains.md) (пресет как именованная цепочка моделей),
[ADR-008](adr/ADR-008-project-background-generation.md) (фон проекта: контракт генерации
без разметки, серверная сборка тайла и форма хранения),
[ADR-008-desktop-agent](adr/ADR-008-desktop-agent.md) (десктопный агент, заменён ADR-016 §7,
код удалён 2026-09-30 — номер совпал с фоном проекта, это разные решения),
[ADR-009](adr/ADR-009-project-icon-glyph.md) (значок проекта: контракт ответа модели,
белый список lucide и форма хранения),
[ADR-009-local-action-route-format](adr/ADR-009-local-action-route-format.md) (контракт формата
маршрута локального действия в `local-actions.json` — номер совпал со значком проекта, это
разные решения),
[ADR-010](adr/ADR-010-deploy-from-chat.md) (пересборка и переопубликация прода из чата: сервер
себя не деплоит, заявка в журнал и внешний агент выкатки),
[ADR-011](adr/ADR-011-lsp-and-codegraph-roles.md) (роли LSP и CodeGraph в навигации по коду:
уровень символа против уровня типов, свой языковой сервер не делаем),
[ADR-012-mcp-over-http](adr/ADR-012-mcp-over-http-transport.md) (продуктовые MCP-серверы
переехали со stdio на HTTP внутри Kestrel: ноль node-процессов на ход),
[ADR-012-specialty-settings](adr/ADR-012-specialty-settings-single-layer.md) (настройки
специальностей — один глобальный слой с admin-only записью; номер совпал с транспортом MCP,
это разные решения),
[ADR-013](adr/ADR-013-turn-event-bus.md) (шина событий хода: связь вертикалей событием
вместо прямой зависимости),
[ADR-013](adr/ADR-013-server-chat-watchdogs.md) (серверные сторожа чатов: долгое ожидание
живёт в бэкенде и будит чат, а не умирает вместе с процессом CLI — номер совпал с шиной
событий хода, это разные решения),
[ADR-014](adr/ADR-014-internal-subsystems.md) (внутренние подсистемы: контракт `IAppSubsystem`,
пилот Video, правило зависимостей между вертикалями),
[ADR-015](adr/ADR-015-cli-profile-sync-zones.md) (зоны профилей CLI и правила синхронизации:
кто источник истины для каждой зоны, удаление только по манифесту доставки),
[ADR-016](adr/ADR-016-viaduct-architecture-section.md) (раздел «Архитектура» на встроенном
Viaduct Community без форка; лицензионные рамки BUSL-1.1 — только для своих);
[ADR-016](adr/ADR-016-local-projects.md) (локальные проекты: харнес на устройстве, секреты
только на сервере, набор функций по матрице возможностей проекта);
[ADR-017](adr/ADR-017-image-editor.md) (редактор картинок в проекте: контракт правки
`IImageEditor`, котировка вместо тихого фолбэка, сохранение новым файлом, персонажи — черновик),
[ADR-018](adr/ADR-018-image-editor-v2.md) (редактор v2: чат картинки вместо «Обсудить», генерация
агентом через MCP-сервер `image-editor`, «Сохранить как…», правки без ИИ на ImageSharp — черновик),
[ADR-019](adr/ADR-019-image-editor-v3-in-chat.md) (редактор v3: работа с картинкой в основном чате
проекта — нити и фокус в хранилище модуля, швы ядра `IChatFeed`, `module_record` и события
жизненного цикла чата, чаты v2 уходят в архив, реестр полос над композером),
[ADR-020](adr/ADR-020-local-media-audio.md) (аудио в local-media: музыка нативными нодами ComfyUI,
голос, стемы и реставрация — venv-воркерами через узел `CcsAudioWorker` в общей очереди GPU1),
[ADR-021](adr/ADR-021-audio-editor-and-generation-panel.md) (модуль «Звук» отдельной сборкой и
MF-remote, нейтральные Core-швы `Services.Higgsfield` / `Services.Media`, общий каркас панели
генерации и перенос настроек картинок в неё, тулсет `audio_*`, этапы — черновик; полосы и панели заменены ADR-023),
[ADR-022](adr/ADR-022-video-editor.md) (модуль «Видео»: сцены между двумя кадрами и фильм, `local` / fal / Higgsfield),
[ADR-023](adr/ADR-023-turn-context.md) (контекст хода: строка над полем ввода и панель «Контекст» вместо полос и режимов поля, стор `Services.ChatContext`, правило ✦ и «основной объект один»; контракты — [ADR-023-contracts.md](adr/ADR-023-contracts.md)),
[ADR-024](adr/ADR-024-spheres.md) (сферы: зона персоны `PersonaZone` и две полки памяти над проектами, fail-closed, членство меняет только человек; описание — [features/spheres.md](features/spheres.md)),
[ADR-027](adr/ADR-027-character-smart-photos.md) (умный подбор фото персонажа под сюжет: метки ракурса и эмоции в манифесте, места разметки с картинками на вход, маршрут `face-pose`, шов `IImageLabeler`, фолбэк к прежнему порядку байт в байт; за флагом `character-smart-photos`),
[ADR-028](adr/ADR-028-multi-character-faces.md) (подстановка персонажей на лица картинки, этапы 1–3: одна детекция и цепочка проходов в задаче, одна версия на запрос, частичный результат, MCP `faces`; за флагом `character-face-swap`),
[ADR-029](adr/ADR-029-local-model-stats.md) (статистика локальных моделей: учёт за ход в шлюзе `/gw`, очередь текста без номера, реестр prompt_id ComfyUI как единственная точка атрибуции, чужим — только агрегаты; описание — [features/local-model-stats.md](features/local-model-stats.md)),
[ADR-031](adr/ADR-031-feature-as-dimension.md) (фича как сквозное измерение чатов: членство «чат → фича» вычисляется индексом `features/index`, `Session` не расширяется, ключевой чат — цепочкой, «одна строка — одна группа»; за флагом `features-overview`),
[ADR-033](adr/ADR-033-turn-auto-resume.md) (авто-возобновление ходов после рестарта сервера: фоновый `TurnAutoResumeService` с прогревом, снимок кандидатов из `Working` в `LoadSessions`, сторож crash-loop, фронт-ветка `server_restart` в `ChatItemView`; за флагом `turn-auto-resume`),
[ADR-041](adr/ADR-041-child-mode.md) (детский режим: ребёнок = `user` с профилем `ChildMode`, allow-list с отказом по умолчанию по эндпоинтам, хабу и MCP, лимиты и бюджет на запуске хода, «Уроки» только по API-ключу; таблицы путей И1/И2 и контракт `/api/child/*`),
[ADR-042](adr/ADR-042-local-model-light-profile-always.md) (на локальной модели облегчённый контекст включается всегда, флаг персоны на ней не действует; потери профиля и их компенсации),
[ADR-043](adr/ADR-043-feature-team-unified-loop.md) (единый контур фичи и штаба: штаб — исполнительный движок фичи, стадия и волна вычисляются из задач, директива оркестратора на одном предикате с гейтом, один будильник на фичу с бюджетом; таблицы путей I2/I3 и разрез по волнам),
[model-resolution-and-fallback.md](adr/model-resolution-and-fallback.md) — приложение к ADR-007
(резолв модели и фолбэк хода по цепочке),
[specialties-personalization-review.md](adr/specialties-personalization-review.md) — приложение
к ADR-012 о специальностях (раздел «Специальности» — только настройки роли).

**research/** — материалы с датой: [feature-parity.md](research/feature-parity.md),
[messenger-integration.md](research/messenger-integration.md) (не реализовано),
[roadmap-team-zone.md](research/roadmap-team-zone.md),
[uia-snapshot-spike.md](research/uia-snapshot-spike.md) и
[browser-channel-spike.md](research/browser-channel-spike.md) с
[browser-channel.md](research/browser-channel.md) (замеры под ADR-008),
[voice-mode-benchmark.md](research/voice-mode-benchmark.md) (режим диалога против ChatGPT
и Claude: разрывы и план P0/P1/P2),
[speechkit-pricing.md](research/speechkit-pricing.md) (биллинг Yandex SpeechKit: цены STT/TTS,
правила округления, расчёт голосового режима, v1 против v3),
[llm-execution-cycle-verdict.md](research/llm-execution-cycle-verdict.md) (вердикт по циклу
`Llm ⇄ Execution` волны 4B: куда принадлежат `WorkflowAgentParser` и `ClaudeCliLocator`),
[local-vllm-provider.md](research/local-vllm-provider.md) (локальная Qwen3.8-27B как
CLI-провайдер: проверенная конфигурация стенда с замерами, грабли подключения —
прокси съедает loopback, `--effort high` не принимается, провал кэша промпта
на `mamba-cache-mode align`),
[local-vllm-2gpu-2026-09-10.md](research/local-vllm-2gpu-2026-09-10.md) (тот же стенд
на двух картах в tensor parallel: окно 262 144, замеры скорости через обвязку продукта,
зависимость декода от языка и от занятого контекста, потолок параллелизма),
[services-root-inventory-2026-09.md](research/services-root-inventory-2026-09.md)
(инвентарь корня `Services` и вердикт архитектора перед волной 4),
[session-core-split-2026-09.md](research/session-core-split-2026-09.md)
(разведка разреза `SessionManager` и план выноса штаба вертикалью),
[session-manager-split-2026-11.md](research/session-manager-split-2026-11.md)
(карта ролей `SessionManager` перед S3: методы и зависимости по 23 классам, три ленивых
шва, инварианты по шагам, порядок S3-1…S3-8),
[team-di-migration-2026-09.md](research/team-di-migration-2026-09.md)
(что реально снимается при переводе штаба на DI: 17 обёрток против 10 фасадных,
почему Team не выносится отдельным `.csproj`),
[viaduct-embed-plan.md](research/viaduct-embed-plan.md)
(разведка Viaduct Community и план встраивания разделом «Архитектура»: формат стора,
вердикт по шиму localStorage в sandbox-iframe, серия задач 2–9). Читать как «так было тогда».
[local-projects-spike-2026-09.md](research/local-projects-spike-2026-09.md) (спайк
ADR-016: CLI на устройстве через LLM-шлюз и сайдкар без секретов на клиенте, условия
Anthropic для OAuth подписки через прокси),
[local-projects-plan-2026-09.md](research/local-projects-plan-2026-09.md) (план этапов 1–5
ADR-016: задачи с владением файлами, сторожа, развилка по фоновой автоматике офлайн),
[browser-hands-spike-2026-09.md](research/browser-hands-spike-2026-09.md) (браузерная рука
локальных проектов: изолированный профиль по CDP-pipe против настоящего Chrome, размеры,
холодный старт, инварианты ADR-016; пункты для Windows — чек-листом),
[chat-branching-2026-09.md](research/chat-branching-2026-09.md) (архитектурный разрез
«Ветвления чата»: ветка как обычный чат с префиксом транскрипта, почему обход по
`parentUuid` ломает контекст и почему граница ищется текстовым якорем — с замерами
сопоставимости истории и транскрипта на данных прода),
[kids-mode-wave1-cut-2026-11.md](research/kids-mode-wave1-cut-2026-11.md) (разрез волны 1
«Детского режима»: блоки Б1–Б8 и обоснования по коду под ADR-041),
[kids-mode-tutors-cut-2026-11.md](research/kids-mode-tutors-cut-2026-11.md) (разрез «Предметы
и репетиторы»: предметы в профиле ребёнка, репетитор-персона, маршрут к любому поставщику,
инварианты И2′ и И5 под редакцию 2 ADR-041),
[kids-mode-tutor-knowledge-cut-2026-11.md](research/kids-mode-tutor-knowledge-cut-2026-11.md)
(разрез «Знания репетитора»: тулсет `tutor` на чтение, файлы предмета вне дерева ребёнка,
вырезка результатов инструментов, «Обязательно / Никогда», инвариант И6 под редакцию 3
ADR-041),
[wiki-topic-t0-2026-11.md](research/wiki-topic-t0-2026-11.md) (замер «По теме» LLM-wiki:
`MinScore` по точности, `MaxDfShare`, K1 корпуса — обоснование констант ADR-039, решение 13).
Читать как «так было тогда».

**omo/** — [adoption.md](omo/adoption.md) (правовая рамка), `translations/` — переводы
промптов, из которых генерируются `Services/Prompts/OmoPrompts*.cs`.

## Куда класть новое

- Описание подсистемы, которое надо прочитать перед правкой её кода → `architecture/`,
  плюс короткая выжимка со ссылкой в `CLAUDE.md`.
- Инструкция «как развернуть/настроить/починить» → `operations/`.
- Разбор вариантов, прототип, оценка чужого API → `research/` или `design/mockups/`.
- Принятое архитектурное решение с альтернативами и последствиями → `adr/`,
  имя `ADR-NNN-краткая-суть.md` латиницей.
- Картинка для документа → `assets/`; относительные ссылки на неё панель «Документация»
  и GitHub резолвят одинаково.

Правило про объём — в [CLAUDE.md](../CLAUDE.md): крупное описание живёт отдельным файлом
здесь, а в `CLAUDE.md` попадает выжимка со ссылкой.
