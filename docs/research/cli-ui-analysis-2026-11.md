# UI терминальных клиентов: сравнительный анализ для AI Home CLI

Дата среза: **26 ноября 2026 года**. Проверка внешних источников: **26 ноября 2026 года**.

Привязка: `featureId=1c5a2169-4b83-40d9-8d82-cc6cd5e0675a`, `stepRef=CLI-UI-1`.

Это исследовательский шаг. Здесь нет макетов, кода и обещаний реализации. База для раздела о текущем `aih`: коммит `0d980a159`.

## Метод и границы

Изучены официальная документация и исходный код пяти CLI-ассистентов: Claude Code, aider, Gemini CLI, OpenCode и Crush. Для переноса приёмов добавлены k9s, lazygit, htop, btop, GitHub CLI, WeeChat, Mutt, а также Bubble Tea и Lip Gloss как UI-инструментарий Charm.

Использованы только первичные источники: документация производителя, man-страница из репозитория или актуальный исходный код. Ссылки на ветки `main`/`master` описывают состояние на дату среза, а не любую установленную версию. Живое поведение всех версий и терминалов в этом шаге не тестировалось.

Обозначения:

- **не подтверждено**: в прочитанной официальной документации сведений нет; это не доказывает отсутствие функции;
- **н/п**: критерий неприменим к этому классу программы, например очередь LLM-сообщений у монитора процессов;
- **40 колонок**: отдельно отмечено, есть ли гарантия именно для этой ширины. Адаптивная раскладка без такого порога не засчитывается как подтверждённая поддержка 40 колонок;
- **pipe/не-TTY**: различены одноразовый машинный режим и возможность открыть интерактивный UI при перенаправленном вводе.

## Главный вывод

Лучшие клиенты не выбирают между «примитивным REPL» и «большим TUI». Они разводят три сценария:

1. **Построчный интерактивный режим** сохраняет естественный scrollback, поиск и выделение терминала.
2. **Полноэкранный режим** нужен для неподвижного composer, независимой прокрутки, панелей и перерисовки уже напечатанного.
3. **Неинтерактивный режим** возвращает чистый текст или JSON и не пытается рисовать UI в pipe.

Claude Code имеет классический и fullscreen-рендереры, причём режим экранного диктора принудительно остаётся плоским [CC-FULL] [CC-AX]. OpenCode рядом с полноэкранным TUI предлагает `mini` и отдельный `opencode run` [OC-CLI] [OC-CONF]. Это наиболее подходящая модель и для `aih`: **улучшать нынешний inline REPL, добавить отдельный headless-сценарий, а fullscreen проектировать как опцию, не как новый неизбежный минимум**.

## 1. Сводное сравнение

Сетка одинаковая во всех таблицах. Она разбита на три таблицы только ради читаемости.

### 1.1. CLI-ассистенты

| Критерий | Claude Code | aider | Gemini CLI | OpenCode | Crush |
|---|---|---|---|---|---|
| Приветственный экран | Первый запуск ведёт через вход; в интерфейсе есть onboarding, `/status`, настройка темы и статус-строки [CC-AUTH] [CC-CMD]. | На старте печатает версию, модели, сведения о git repo и repo-map; это короткий информационный баннер, не отдельный home screen [AI-DOCS] [AI-REPO]. | Баннер и контекстную сводку можно скрыть через `ui.hideBanner` и `ui.hideContextSummary`; есть настраиваемые подсказки [GM-CONF]. | Полноэкранный home screen; после обновления один раз показывает highlights, повторно доступны через `/highlights`; у `mini` свой отключаемый splash [OC-TUI] [OC-CONF]. | Первый сценарий в документации начинается с model picker и входа; splash как отдельный пользовательский экран в прочитанных docs не описан [CR-README]. |
| Приглашение и статус | `/status` показывает версию, модель, аккаунт и связь. Нижняя status line настраивается скриптом и получает JSON о модели, cwd, git, стоимости и контексте [CC-CMD] [CC-STAT]. | Приглашение отражает chat mode (`code`, `ask`, `architect`); `/tokens`, `/settings`, `/map` выдают состояние по запросу [AI-MODES] [AI-CMD]. | Footer настраивается по элементам: cwd, sandbox, модель и контекст; заголовок окна может показывать Ready / Action Required / Working [GM-CONF]. | В TUI есть status, sidebar, вкладки, footer; в `mini` footer отдельно показывает activity, model, usage и context [OC-KEY] [OC-CONF]. | Есть progress indicators, переключение details/tasks/sidebar, busy и attached clients в session manager; точный состав footer в docs не нормирован [CR-CONF] [CR-KEYS] [CR-README]. |
| Потоковая выдача и её обрыв | `Esc` останавливает ответ или tool call, сохраняя сделанное; `Ctrl+C` прерывает операцию, а в покое очищает ввод. `Ctrl+O` открывает подробный transcript [CC-INT]. | Поток включён по умолчанию, `--no-stream` отключает его. `Ctrl+C` безопасно обрывает ответ, частичный ответ остаётся в разговоре [AI-OPT] [AI-CMD]. | Есть streaming, сворачивание блоков, Markdown toggle и прокрутка. `Ctrl+C` отменяет запрос, а при пустом вводе выходит [GM-KEY]. | Во время работы Enter направляет активную сессию, `Esc` прерывает её; transcript умеет прокрутку и настройку detail/grouping/thinking [OC-TUI] [OC-KEY] [OC-CONF]. | Потоковая модель подтверждена реализацией; текущая key map назначает `Esc`/`Alt+Esc` на cancel, `Ctrl+C` на quit [CR-KEYS] [CR-UI]. |
| Разрешения и подтверждения | Варианты включают одноразовое Yes, сохраняемое правило, иногда смену режима и No; к отказу можно добавить комментарий. `Shift+Tab` меняет permission mode [CC-PERM] [CC-INT]. | Есть подтверждения и глобальный `--yes-always`; автокоммиты управляются отдельно. Это менее детальный диалог, чем у Claude Code/Gemini/OpenCode [AI-OPT] [AI-SCRIPT]. | Allow once и варианты always; режимы default, auto_edit, plan и явно включаемый YOLO. `Shift+Tab` циклит безопасные режимы [GM-CONF] [GM-KEY]. | Правила `allow`/`deny`/`ask`; ответ клиента: once, always, reject. Always сохраняет project-scoped pattern, configured deny остаётся сильнее [OC-PERM]. | По умолчанию tool calls требуют approval. `permissions allow` убирает prompt, `deny` скрывает инструмент; `-y` и `-yy` различают пропуск prompt и снятие защиты опасных команд [CR-CONF] [CR-ROOT]. |
| Очередь сообщений и прерывание | Сообщения можно ставить в очередь во время работы, отправлять немедленно отдельной клавишей и забирать обратно стрелкой Up для редактирования [CC-INT]. | Отдельная очередь сообщений в прочитанных docs не описана; `Ctrl+C` оставляет частичный ответ в истории [AI-CMD]. | `Tab` ставит prompt в очередь после текущей задачи; `Ctrl+C` отменяет запрос. Есть явный `input.queueMessage` [GM-KEY]. | Enter во время работы делает steer, `<leader>Enter` ставит в очередь; есть `session.queued_prompts`, undo/delete queued prompt и interrupt [OC-TUI] [OC-KEY]. | В коде есть queued prompts и их UI state; пользовательское управление очередью в прочитанной документации не описано, поэтому переносить жесты по аналогии нельзя [CR-UI] [CR-RUN]. |
| Подсказки и автодополнение | `/` фильтрует команды, `@` ищет файлы, Tab принимает предложение, `?` на пустом вводе открывает клавиши. Mid-prompt completion в fullscreen и classic работает по-разному [CC-INT]. | Slash-команды, история по Up и Ctrl+R, prompt-toolkit с emacs/vi; есть command/file completion [AI-CMD] [AI-CTAGS]. | Suggestions поддерживают Tab/Enter, стрелки и inline expand/collapse; `?` открывает shortcuts, Ctrl+R ищет историю [GM-KEY]. | `/` фильтрует команды, `@` ищет файлы и диапазоны строк, Ctrl+P открывает command palette; есть which-key panel [OC-TUI] [OC-KEY]. | `/` вызывает команды, `@` файлы, Ctrl+P палитру; есть live theme preview и editor history [CR-KEYS] [CR-README]. |
| Клавиши и режимы | Полный readline-like editor, multiline, внешний редактор, Vim mode, permission modes. `/compact` сжимает **контекст**, а визуальную плотность меняет `/focus` только в fullscreen [CC-INT] [CC-CMD]. | Emacs и Vi, multiline, внешний редактор; chat modes code/ask/architect меняют поведение агента, не раскладку [AI-CMD] [AI-MODES]. | Полный editor, Vim, scroll, copy/mouse mode, full/minimal UI по double Tab; `Shift+Tab` меняет approval mode [GM-KEY]. | Настраиваемые keybinds и leader key, tabs, diff viewer, full/minimal интерфейсы, transcript verbosity [OC-KEY] [OC-CONF]. | Настраиваемые task/details/sidebar, model/session pickers, compact mode и unified/split diff [CR-KEYS] [CR-CONF]. |
| Панели и сплиты | Classic остаётся в scrollback. Fullscreen добавляет transcript, закреплённый ввод, прокрутку, поиск, мышь и боковые панели, включая diff [CC-FULL]. | Панели и split layout в прочитанной документации не описаны; основной интерфейс построчный [AI-CMD]. | Основной UI с footer и dialogs; alternate buffer опционален, есть встроенный shell и debug console [GM-CONF] [GM-KEY]. | Полноценные session sidebar, terminal pane, tabs, split/unified diff; sidebar auto показывается только при достаточном месте [OC-KEY] [OC-CONF]. | Sidebar, task pills, details и split diff подтверждены key map и конфигурацией [CR-KEYS] [CR-CONF]. |
| Цвет и темы, включая светлую | Auto, light/dark, daltonized, ANSI и custom token themes; авто следует фону терминала [CC-TERM]. | `--dark-mode`, `--light-mode`, `--code-theme`, отдельные цвета ввода, ответа, ошибок и completion menu [AI-OPT]. | Набор dark и light тем, custom themes и `ui.autoThemeSwitching` по фону терминала [GM-THEME] [GM-CONF]. | `system`, `dark`, `light`, много встроенных тем и token tree с отдельными режимами; без truecolor палитра аппроксимируется [OC-THEME] [OC-CLI]. | Встроенные темы, live preview, редактирование; в списке есть `rose-pine-dawn`, но отдельной системной light/dark логики в docs не заявлено [CR-README] [CR-CONF]. |
| Узкий терминал, 40 колонок | `maxProseWidth` допускает минимум 40; changelog отдельно называет адаптацию `/model` и `/effort` примерно к 40. Это не гарантия всего UI на 40 колонках [CC-SET] [CC-CHANGELOG]. | Поведение на 40 колонках не подтверждено. | Поведение на 40 колонках не подтверждено. | Sidebar auto и diff `view:auto` выбирают раскладку по доступной ширине; отдельная гарантия 40 колонок не заявлена [OC-CONF]. | Compact mode подтверждён, гарантия 40 колонок не найдена [CR-CONF]. |
| Pipe и не-TTY | `claude -p` возвращает text/json/stream-json; есть входной stream-json и отдельная обработка permission prompts для unattended runs [CC-CLI]. | `--message`/`--message-file` выполняют одну инструкцию и выходят; для скриптов документируют `--no-stream`, `--no-pretty`, `--yes` [AI-SCRIPT]. | Headless включается по `-p` или в не-TTY; text, JSON и JSONL events, определены exit codes [GM-HEAD]. | `opencode run` печатает ответ без TUI; `opencode mini` остаётся интерактивным, а не headless [OC-CLI]. | `crush run` принимает prompt или stdin; обычный `crush` без терминала просит использовать `crush run` [CR-ROOT] [CR-RUN]. |
| Доступность: NO_COLOR и экранный диктор | `NO_COLOR=1` должен быть в shell при запуске. Screen reader mode убирает рамки, анимации и redraw, даёт подписи, линейный scrollback, numbered menus и bell [CC-SET] [CC-AX]. | `NO_COLOR` и `--no-pretty` подтверждены; специального screen-reader режима в docs не найдено [AI-DOCS] [AI-OPT]. | `NO_COLOR` и `ui.accessibility.screenReader`/`--screen-reader` подтверждены; screen reader отключает alternate screen [GM-CONF] [GM-SET]. | Специальный screen-reader режим и `NO_COLOR` в прочитанных docs не подтверждены. Частичная деградация: `mini.mono`, отключение animations и run без TUI [OC-CONF] [OC-CLI]. | Документированный `NO_COLOR` и screen-reader режим не подтверждены. Можно отключить mouse capture и background colors, но это не полноценный accessible mode [CR-CONF]. |

### 1.2. Полноэкранные рабочие среды

| Критерий | k9s | lazygit | htop | btop |
|---|---|---|---|---|
| Приветственный экран | Отдельного welcome нет; header, logo и crumbs можно скрыть, сразу виден рабочий resource view [K9-CONF]. | Сразу рабочие панели; random tip, command log и нижняя строка клавиш настраиваются [LG-CONF]. | Сразу процессы и meters; function bar и meters можно отключить [HT-MAN]. | Сразу monitoring boxes и menu system; welcome не нужен по модели задачи [BT-README]. |
| Приглашение и статус | Command mode для ресурсов, header/crumbs показывают контекст; readOnly явно ограничивает модификации [K9-HOT] [K9-CONF]. | Bottom line показывает доступные клавиши и loader; panel jumps и list footer помогают ориентироваться [LG-CONF]. | Meters, заголовки колонок и function bar; F2 настраивает состав [HT-MAN]. | Boxes, selected process details, banners pause/follow; настройки доступны из UI [BT-README]. |
| Потоковая выдача и её обрыв | Live refresh и logs; wrap, fullscreen log view и tail настраиваются [K9-CONF]. | Периодическое обновление git state и background operations; это не поток текста [LG-CONF]. | Кадры обновляются периодически; `Z` приостанавливает updates, `--max-iterations` завершает после N кадров [HT-MAN]. | Live stats, process list pause/follow; это обновление кадров, не текстовый поток [BT-README]. |
| Разрешения и подтверждения | `readOnly` отключает modification commands; это хороший явный режим безопасности [K9-CONF]. | Предупреждения для amend/discard/stash и других операций включены по умолчанию, каждое можно отключить отдельно [LG-CONF]. | `--readonly` отключает изменяющие операции; kill выполняется через выбор сигнала [HT-MAN]. | Подтверждения конкретных destructive действий в прочитанном README не систематизированы; не переносим предположения. |
| Очередь сообщений и прерывание | Очередь LLM н/п; `noExitOnCtrlC` позволяет оставить выход только через `:quit` [K9-CONF]. | Очередь LLM н/п; Esc cancel, q/Ctrl+C quit [LG-KEY]. | Очередь LLM н/п; q/F10 quit [HT-MAN]. | Очередь LLM н/п; интерактивный монитор не имеет сопоставимой очереди. |
| Подсказки и автодополнение | `?` включает help, куда попадают и пользовательские hotkeys [K9-HOT]. | `?` открывает keybindings menu; `/` ищет или фильтрует текущий view [LG-KEY]. | F1/h/? help, F3 incremental search, F4 filter [HT-MAN]. | Help menu и UI menu для настроек; filtering и навигация описаны в README [BT-README]. |
| Клавиши и режимы | Hotkeys навигации задаются YAML и автоматически перечитываются [K9-HOT]. | Богатые context-specific bindings, normal/half/fullscreen по `+`/`_`, разные diff modes [LG-KEY]. | Function keys, поиск, фильтр, tree, sort, tabs, tag multiple; `Ctrl+L` redraw [HT-MAN]. | Mouse + keyboard, selectable symbols, custom presets, меню настроек [BT-README]. |
| Панели и сплиты | Рабочие views, header/crumbs и fullscreen logs; состав управляется конфигурацией [K9-CONF]. | Side panels с tabs, focused expansion, main split horizontal/vertical/flexible, screen modes [LG-CONF]. | Meters + process list + tabs; горизонтальная прокрутка вместо обязательного переноса всех колонок [HT-MAN]. | Monitoring boxes, details и presets [BT-README]. |
| Цвет и темы, включая светлую | YAML skins глобально, per context и через env; поддержан transparent/default background [K9-SKIN]. | `colorScheme:auto/dark/light`, отдельные darkTheme/lightTheme и границы focus [LG-CONF]. | Несколько color schemes в Setup; `-C/--no-color` включает monochrome [HT-MAN]. | Темы `.theme`, truecolor, 256-color conversion и 16-color TTY mode [BT-README]. |
| Узкий терминал, 40 колонок | Можно убрать header/logo/crumbs/icons; гарантия 40 колонок не заявлена [K9-CONF]. | `sidePanelWidth`, flexible split, portrait auto с порогом 84 и перенос diff; гарантии 40 нет [LG-CONF]. | Можно скрыть meters/function bar, использовать ASCII и горизонтальный scroll; гарантии 40 нет [HT-MAN]. | Presets и TTY symbols помогают деградации; гарантия 40 колонок не заявлена [BT-README]. |
| Pipe и не-TTY | Общего машинного batch-режима в прочитанных docs нет; UI рассчитан на интерактивный терминал. | Основной UI интерактивный; конфигурация custom commands не является общим machine-output контрактом [LG-CONF]. | Остаётся ncurses UI даже с `--max-iterations`; `--help`/`--version` одноразовы, но общего structured stdout нет [HT-MAN]. | README описывает интерактивный monitor; обычный batch-output режим не документирован [BT-README]. |
| Доступность: NO_COLOR и экранный диктор | `noIcons` снижает зависимость от glyphs; глобальный NO_COLOR и screen-reader mode не подтверждены [K9-CONF]. | Можно убрать Nerd Fonts и настроить цвета; dedicated screen-reader mode не подтверждён [LG-CONF]. | `--no-color`, `--no-unicode`, `--no-mouse`; screen-reader mode не заявлен [HT-MAN]. | TTY/16 colors и замена спецсимволов помогают в ограниченных терминалах; screen-reader mode не заявлен [BT-README]. |

### 1.3. Интерактивные команды, чат и почта

| Критерий | GitHub CLI (`gh`) | WeeChat | Mutt | Bubble Tea / Lip Gloss |
|---|---|---|---|---|
| Приветственный экран | Нет общего home screen: каждая команда запускает свой сценарий и prompts [GH-ENV]. | Сразу виден chat buffer с bars: buflist, title, status, input, nicklist [WC-USER]. | Сразу рабочий index сообщений, отдельный welcome не требуется [MT-MAN]. | Это библиотеки, welcome определяет приложение. |
| Приглашение и статус | Интерактивные prompts, spinner; spinner можно заменить текстовым progress [GH-ENV]. | Отдельные status и input bars, title над chat, список buffers и users [WC-USER]. | `status_format` задаёт status bar, `index_format` список сообщений [MT-MAN]. | Bubble Tea управляет terminal I/O и кадром, Lip Gloss декларативно задаёт блоки, размеры, alignment и стили [BT-TEA] [LGLOSS]. |
| Потоковая выдача и её обрыв | Зависит от подкоманды; есть pager и контроль terminal-style output [GH-ENV]. | Поступающие строки живут в buffers, пользователь прокручивает их независимо от input [WC-USER]. | Поток LLM н/п; интерфейс строится вокруг index и просмотра сообщения [MT-MAN]. | Runtime обрабатывает сообщения и обновления view; это основа для live UI, не готовый чат [BT-TEA]. |
| Разрешения и подтверждения | `GH_PROMPT_DISABLED` отключает prompts; в интерактивном сценарии prompts являются основным способом выбора [GH-ENV]. | Нет единой модели tool permissions, как у AI CLI. | Подтверждения относятся к почтовым операциям, к tool permissions не переносятся. | Permission policy остаётся ответственностью приложения. |
| Очередь сообщений и прерывание | Не общая очередь разговора; команды автоматизируются как обычные CLI. | Buffers накапливают сообщения разных чатов, но это не очередь prompts к LLM [WC-USER]. | Очередь LLM н/п. | Очередь событий внутри приложения не равна пользовательской очереди сообщений. |
| Подсказки и автодополнение | Интерактивный prompter; accessible prompter предназначен для speech synthesis и braille readers [GH-ENV]. | `/help`, `/key`, команды `/bar`, `/buffer`, `/window`, `/layout`; клавиши переназначаются [WC-USER]. | Interactive help и key mapping; форматы строк задают видимый контекст [MT-MAN]. | Компоненты completion/help не входят в сам Lip Gloss; их собирает приложение. |
| Клавиши и режимы | Prompt mode можно отключить, terminal output можно принудительно включить через `GH_FORCE_TTY` [GH-ENV]. | Alt+Left/Right переключает buffers, Alt+z делает zoom окна, splits управляются командами [WC-USER]. | Key bindings и help являются центральной модальностью интерфейса [MT-MAN]. | Поддерживаются renderer options и управление входом; конкретные keybinds задаёт продукт [BT-OPT]. |
| Панели и сплиты | Нет постоянных панелей; вывод одной команды может направляться через pager [GH-ENV]. | `/window splith`, `/window splitv`, `/window merge`; bars бывают корневыми или привязанными к window [WC-USER]. | Status/help bars и последовательные экраны, но не многопанельная IDE [MT-MAN]. | Lip Gloss поддерживает horizontal/vertical join, compositor, width/height и measuring [LGLOSS]. |
| Цвет и темы, включая светлую | `NO_COLOR`, `CLICOLOR`, `GH_ACCESSIBLE_COLORS`; Markdown style управляется `GLAMOUR_STYLE` [GH-ENV]. | Цвета и атрибуты bars/chat настраиваются по элементам [WC-USER]. | `color` и `mono` разводят цветной и монохромный терминал [MT-MAN]. | ANSI 16/256, truecolor и 1-bit ASCII; автоматический downsample до доступного профиля [LGLOSS]. |
| Узкий терминал, 40 колонок | `GH_FORCE_TTY=<число>` задаёт viewport width, `GH_MDWIDTH` ограничивает Markdown wrap; это удобный способ тестировать 40, но не гарантия каждого экрана [GH-ENV]. | Bars можно перенастроить, окно можно zoom-ировать; гарантия 40 не заявлена [WC-USER]. | Форматы и mono настраиваются; гарантия 40 не заявлена [MT-MAN]. | `Wrap(..., 40, ...)`, `Width`, `MaxWidth` и измерение позволяют построить 40-col layout, но не делают это автоматически [LGLOSS]. |
| Pipe и не-TTY | Основной сценарий дружествен к shell: prompts отключаются, terminal output и цвет управляются env [GH-ENV]. | Есть `weechat-headless`, но это вариант без curses UI, не автоматически plain-text screen-reader режим [WC-USER]. | Batch mode читает тело письма из stdin; есть ограничения на signing/encryption и signature [MT-MAN]. | `WithoutRenderer` отключает TUI-рендеринг; цветовой профиль можно ограничить вплоть до Ascii/NoTTY [BT-OPT]. |
| Доступность: NO_COLOR и экранный диктор | Самый полный набор: `NO_COLOR`, accessible prompter/colors и `GH_SPINNER_DISABLED` [GH-ENV]. | Dedicated screen-reader mode и NO_COLOR в прочитанных docs не подтверждены; headless сам по себе доступность не доказывает. | `mono` поддерживает бесцветный терминал; специальный screen-reader mode не подтверждён [MT-MAN]. | Lip Gloss умеет ASCII profile и downsample; настоящая доступность всё равно требует линейного вывода и дисциплины redraw приложения [LGLOSS]. |

## 2. Что переносим в `aih`

Вердикт относится к направлению для следующего дизайн-шага, а не к объёму одной будущей задачи.

| Приём и образец | Вердикт | Почему для AI Home |
|---|---|---|
| Контекстная status line: проект, чат, модель/режим, связь, состояние хода [CC-STAT] [GM-CONF] | **берём** | Сейчас человек видит временные фразы, но не устойчивый ответ «где я и что сейчас происходит». |
| Очередь с содержимым, возврат queued prompt в composer [CC-INT] [OC-KEY] | **берём** | `aih` уже получает полный `pending_messages`; не хватает действий над очередью, а не нового транспорта. |
| Безопасный permission dialog с once/always/reject и комментарием [CC-PERM] [OC-PERM] | **переделать** | Нужны явные области always и безопасный default deny; нельзя копировать неограниченное «разрешить всё». |
| Прогрессивная детализация: compact по умолчанию, полный transcript по требованию [CC-CMD] [GM-KEY] [OC-CONF] | **берём** | Человеку обычно нужен ход работы и ошибка, а полный tool output должен открываться намеренно. |
| `?` как контекстная справка по клавишам [CC-INT] [K9-HOT] [LG-KEY] | **берём** | Убирает необходимость помнить редкие сочетания и показывает только доступные в текущем режиме действия. |
| Command palette на каждое действие [OC-TUI] [CR-README] | **переделать** | Для нынешнего небольшого реестра достаточно развитого `/` и `?`; отдельная палитра добавит второй конкурирующий вход. |
| Inline REPL и fullscreen как два рендерера [CC-FULL] [OC-CLI] | **берём** | Сохраняет привычный scrollback по умолчанию и оставляет путь к сложным экранам без потери простого сценария. |
| Отдельный one-shot text/JSON для pipe [CC-CLI] [GM-HEAD] [OC-CLI] [CR-ROOT] | **берём** | Текущий отказ на не-TTY делает клиент непригодным для скриптов, хотя UI терминала тут и не нужен. |
| Плоский screen-reader режим, reduced motion и terminal bell [CC-AX] [GH-ENV] | **берём** | Доступность должна менять модель вывода, а не только убирать цвет или заменять иконки. |
| `NO_COLOR` плюс semantic light/dark/ANSI/mono темы [CC-TERM] [GM-THEME] [LG-CONF] [NOCOLOR] | **переделать** | Сначала нужны немногие смысловые роли и проверка контраста; свободные пользовательские hex-токены пока лишние. |
| Адаптация к 40 колонкам: одна колонка, сокращённые подписи, unified diff [OC-CONF] [LG-CONF] [CC-SET] | **берём** | Это устойчивость интерфейса в узком pane, а не попытка уместить туда desktop-композицию. |
| Multiline, история, stash и внешний редактор [CC-INT] [AI-CMD] [GM-KEY] | **берём** | Длинный технический prompt не должен быть тестом на владение одной строкой readline. |
| `@` file completion и диапазоны строк [CC-INT] [OC-TUI] | **переделать** | Полезно только вместе с поддержкой файлов/вложений; пока сам completion создаст обещание, которое MVP не выполняет. |
| Автоперенос и live reflow уже напечатанного Markdown [CC-FULL] [LGLOSS] | **переделать** | В inline режиме форматируем только новые данные; перерисовку прошлого оставляем fullscreen. |
| Auto-follow с «N new messages» и jump to bottom [CC-FULL] | **переделать** | Пригодится внутри fullscreen transcript, а в обычном терминале этим уже управляет его scrollback. |
| Sidebar, tabs и split panes как постоянный каркас [OC-KEY] [WC-USER] | **нет** | Для текущего одиночного чата они съедят ширину и усложнят фокус раньше, чем появится реальная многопоточность. |
| Alternate screen по умолчанию [CC-FULL] | **нет** | Он ломает привычный поиск, выделение и scrollback; выигрыш должен быть опциональным и заметным. |
| Захват мыши по умолчанию [CC-FULL] [LG-CONF] [CR-CONF] | **нет** | Клавиатурный сценарий сохраняет native selection/copy; мышь можно рассмотреть только вместе с fullscreen и выключателем. |
| Декоративный dashboard, логотип и анимированные спиннеры [K9-CONF] [BT-README] | **нет** | Полезен короткий контекст запуска, а не постоянный баннер и движение ради ощущения активности. |
| YOLO/autoaccept как заметный основной режим [GM-CONF] [OC-CONF] [CR-ROOT] | **нет** | Это политика исполнения с отдельной ценой риска, а не удобный UI-переключатель для первого экрана. |
| Watch-files как скрытый способ запускать ходы из комментариев [AI-WATCH] | **нет** | Для серверного чата с общей очередью неожиданный внешний триггер хуже явной отправки из CLI. |
| Rewind/undo одной кнопкой [CC-INT] [OC-TUI] [LG-KEY] | **переделать** | UI нельзя проектировать раньше серверной семантики: у сообщения, очереди и уже выполненных tool actions разная обратимость. |
| Live theme editor и богатый каталог тем [GM-THEME] [OC-THEME] [CR-README] | **нет** | Сначала нужен небольшой доступный базовый набор; редактор тем не решает текущие проблемы сценария. |

## 3. Цена для нынешнего REPL

### 3.1. Что уже есть

| Место | Текущее поведение | Следствие для дизайна |
|---|---|---|
| `cli/src/terminal/repl.ts:297-518` | `ReplTerminal` владеет raw stdin, посимвольным однострочным буфером, стрелками, Tab/Esc и зоной подсказок. Во время stream зона ввода скрыта. | Новые клавиши и multiline трогают единый state machine ввода; второй readline или отдельный input для dialogs добавлять нельзя. |
| `cli/src/terminal/renderer.ts:49-233` | Единственный писатель stdout/stderr. Печатает строки и deltas, стирает/возвращает input zone, держит одну status line через `CSI 1A` + `CSI 2K`. Alternate screen нет. | Inline status и dialogs развиваются здесь. Независимые viewport и pinned composer в такую модель не помещаются. |
| `cli/src/terminal/renderer.ts:9-22` | Весь входящий текст очищается от OSC/DCS/CSI и управляющих байтов. Собственные escape делает только renderer. | Цвет и ссылки надо добавлять после санитизации своими токенами; нельзя пропускать ANSI от сервера или модели. |
| `cli/src/terminal/renderer.ts:218-220` | `decorate` добавляет только текстовые префиксы `! `, `✓ `, `> `; цвета нет. | Сейчас светлая/тёмная тема фактически одна. `NO_COLOR` станет обязателен, когда появится собственный ANSI color. |
| `cli/src/terminal/permissions.ts:63-196` | FIFO permission queue, dedup по requestId, `y` once, `n`/Enter deny, показ sanitized tool input до 4096 байт, снятие ответом другого клиента. | База для хорошего диалога уже есть. Главная работа: представление, варианты ответа и протокол областей always, а не новая очередь. |
| `cli/src/session/controller.ts:610-655` | `SendMessage` различает started/queued/queued-preempted, не повторяет неизвестный исход автоматически. | UI обязан сохранять эту честность: «в очереди» нельзя показывать как «выполняется», retry нельзя делать молча. |
| `cli/src/session/controller.ts:1039-1055,1148-1167` | Полный snapshot очереди печатается содержимым; `composer_restore` предзаполняет только пустой буфер и не затирает черновик. | Редактирование очереди и restore строятся на существующих событиях; приоритет локального черновика должен остаться инвариантом. |
| `cli/src/session/controller.ts:1088-1278` | Контроллер уже получает status, session_started, text/thinking/tool events, permission, result/error/exited. | Для compact/full transcript не нужен второй источник данных. Нужна модель представления этих событий. |
| `cli/src/index.ts:95-107` | Живой REPL заранее требует stdin и stdout TTY; headless prompt отсутствует. | Headless это отдельный входной путь и output contract, а не ослабление проверки в интерактивном REPL. |
| `cli/src/terminal/commands.ts:112-139` | `/help` и autocomplete читают один registry; ширина usage считается через `.length`. | Единый источник команд уже удачен. Для 40 колонок нужны приоритеты содержимого и расчёт terminal cell width, а не только длина JS-строки. |
| `cli/package.json` | Runtime-зависимость одна: SignalR. UI-фреймворка нет. | Любой fullscreen это новый rendering stack и новая тестовая матрица, а не включение существующей опции. |

### 3.2. Цена каждого направления

| Направление | Можно остаться в inline REPL? | Техническая цена |
|---|---|---|
| Устойчивая контекстная status line | **да** | Расширить состояние renderer, определить приоритет сегментов, обработать resize и сокращение. Статус не должен закрывать открытую строку stream, как происходит сейчас. |
| Цвет, светлая/тёмная тема, NO_COLOR | **да** | Ввести semantic styles в `TerminalRenderer`, самому генерировать ANSI после sanitize, отключать цвет на не-TTY и по NO_COLOR. Проверить Windows/Unix и ANSI fallback. |
| Ширина 40 колонок | **да** | Добавить измерение ширины Unicode/emoji, wrap/truncate, пересчёт курсора по visual rows, SIGWINCH/resize tests. Для diff выбрать unified вместо split. |
| Нумерованные permission choices и комментарий | **да** | Расширить единый input state machine, сохранить FIFO/dedup и default deny. Для always нужен серверный контракт области и pattern, иначе это лишь локальная видимость. |
| Стрелочный permission picker с рамкой и вкладками | **не обязательно, но лучше в TUI** | Inline потребует аккуратного erase/redraw поверх stream. В screen-reader режиме всё равно понадобится отдельная numbered форма. |
| Compact/full tool transcript | **частично** | Новые события можно сворачивать и печатать итог построчно. Раскрыть **уже напечатанный** результат на месте без следов в scrollback нельзя: для этого нужен контролируемый viewport. |
| Видимая и редактируемая очередь | **да** | Нужны команды/селектор и серверные операции remove/reorder/take-back. Локальное удаление строки из экрана без серверной операции недопустимо. |
| Multiline, история, stash, внешний редактор | **да** | Существенно расширить `CompletionEditor`: visual cursor, kill/yank, undo, newline, восстановление режима. Внешний редактор требует корректно отпускать и возвращать raw mode. |
| Постоянный composer во время streaming | **практически нет** | Сейчас поток идёт прямо в stdout, а composer скрывается. Закрепить его снизу и независимо писать ответ выше потребует scroll region или полного кадра; устойчивый путь это fullscreen renderer. |
| Прокрутка transcript с паузой auto-follow | **нет, кроме native scrollback** | В inline им управляет терминал. Своя прокрутка, счётчик новых сообщений и jump-to-bottom означают собственную модель видимых строк и кадра. |
| Sidebar, tabs, splits, mouse | **нет** | Нужны layout tree, focus model, cell-based rendering, mouse protocol, resize и восстановление терминала после сбоев. |
| Поиск по собственному transcript | **нет** | В inline поиск уже даёт терминал. Внутренний `/` search появляется вместе с alternate screen и собственной историей видимых сообщений. |
| Плоский accessible mode | **да, обязательно** | Отдельная политика вывода: подписи сообщений, отсутствие in-place redraw/spinner, numbered menus, статический прогресс и bell. Его нельзя реализовать поверхом над непредсказуемыми ANSI-перерисовками. |
| Headless text/JSON | **да, как отдельный режим** | Новый argv и runner поверх API/SignalR, детерминированные stdout/stderr и exit codes. Для permission нужен явный unattended contract: deny, policy или отдельный approval tool; рисовать prompt в pipe нельзя. |
| Optional fullscreen | **это и есть переход** | Новый renderer поверх контроллера, alternate screen enter/exit, cleanup на всех ошибках, виртуализация длинной истории, resize, focus/scroll/copy, тесты PTY и fallback в inline. |

### 3.3. Где действительно начинается полноэкранный TUI

Граница не в рамках, цвете или spinner. Полноэкранный режим оправдан, когда нужно хотя бы одно из следующего:

1. неподвижный composer, пока ответ независимо обновляется над ним;
2. собственный viewport с прокруткой, auto-follow и поиском;
3. боковые панели, tabs, split diff или несколько чатов одновременно;
4. изменение уже выведенного текста без добавления новой записи в scrollback;
5. mouse selection и кликабельные элементы внутри собственной раскладки.

Цена перехода не только в отрисовке. Alternate screen забирает native scrollback: Claude Code компенсирует это собственным transcript, поиском, записью обратно в scrollback, выделением мышью и клавиатурой [CC-FULL]. Для экранного диктора тот же продукт отключает fullscreen и оставляет линейный текст [CC-AX]. Значит fullscreen нельзя считать заменой нынешнего renderer; понадобятся оба.

### 3.4. Рекомендуемое архитектурное направление

Не связывать сценарную логику с одним способом рисования:

- **inline renderer**: развитие текущего `TerminalRenderer`, естественный scrollback, компактные события, numbered prompts, темы и 40-col fallback;
- **accessible output**: плоский вариант inline с собственными ограничениями на redraw и анимацию;
- **fullscreen renderer**: отдельный opt-in этап для pinned composer, transcript и панелей;
- **headless output**: отдельный text/JSON contract без интерактивного renderer.

Общим остаётся `ChatSessionController` и его серверные факты. Не общими должны быть предположения о курсоре, размерах кадра и способе взаимодействия.

## 4. Кандидаты для макетов следующего шага

Ниже восемь приёмов. Для каждого нужно показать состояния, а не только идеальный кадр.

| № | Приём | Что показать в макете | Ожидаемая польза |
|---|---|---|---|
| 1 | **Адаптивная строка контекста и хода** | Проект/чат/персона, модель, связь, working/waiting/queued, подсказка следующего действия; варианты 120, 80 и 40 колонок. | Человек без `/status` понимает, где находится, жив ли канал и можно ли печатать или прерывать. |
| 2 | **Честная очередь и сохранный черновик** | Два queued messages, steer/queue, возврат одного в composer, занятый локальный черновик при `composer_restore`, пустая очередь. | Можно уточнить следующий запрос, не потерять набранное и не принять queued за выполняющийся. |
| 3 | **Permission card с безопасным default** | Точный инструмент и аргументы, обрезка длинного input, once/always/reject, область always, comment, ответ из другого клиента; numbered fallback. | Решение принимается по содержимому действия, а не по тревожной абстрактной надписи; Enter не разрешает случайно. |
| 4 | **Compact transcript с раскрытием деталей** | Обычный ответ, последовательность tool calls, ошибка, reconnect с возможным пропуском, полный transcript; `/compact` не смешивать с UI density. | В ленте остаётся смысл работы, а диагностика доступна тогда, когда она нужна. |
| 5 | **Единая система подсказок** | `/` filtering, выбранный item не только цветом, `?` help для idle/stream/permission, поведение Tab/Enter/Esc, пустой результат. | Снижает цену изучения клавиш и исключает расхождение справки с реальными командами. |
| 6 | **Полноценный composer** | Multiline, history, undo, stash/restore, внешний редактор, вставка длинного текста, ввод во время ответа. | Длинный запрос можно спокойно редактировать и не бояться потерять его при переключении режима. |
| 7 | **Визуальная и доступная деградация** | Светлая и тёмная темы, ANSI/mono, NO_COLOR, reduced motion, 40 колонок, плоский screen-reader transcript и terminal bell. | Интерфейс остаётся читаемым в разных терминалах и не делает цвет или анимацию единственным носителем состояния. |
| 8 | **Три явных режима продукта** | Один и тот же чат в inline и optional fullscreen плюс one-shot text/JSON в pipe; ошибка permission в unattended режиме. | Человек выбирает режим под задачу, а CI не получает escape-последовательности и ложные интерактивные ожидания. |

Для макетов приоритетны №1–5 и №7: они дают заметную пользу без перехода всего продукта на fullscreen. №6 требует тщательной клавишной спецификации. №8 нужен как рамка, чтобы дизайн первых семи не закрыл дорогу остальным режимам.

## 5. Источники и дата актуальности

Все перечисленные страницы и файлы открыты и сверены **26.11.2026**. Для репозиториев использованы файлы актуальных на этот момент веток `main`/`master`; номера версий не приписывались, если сама страница их не фиксировала.

| Продукт | Первичные источники |
|---|---|
| Claude Code | [CC-INT], [CC-FULL], [CC-AX], [CC-CLI], [CC-TERM], [CC-STAT], [CC-PERM], [CC-CMD], [CC-SET], [CC-AUTH] |
| aider | [AI-DOCS], [AI-OPT], [AI-CMD], [AI-SCRIPT], [AI-WATCH], [AI-MODES], [AI-REPO], [AI-CTAGS] |
| Gemini CLI | [GM-KEY], [GM-CONF], [GM-HEAD], [GM-THEME], [GM-SET] |
| OpenCode | [OC-TUI], [OC-KEY], [OC-PERM], [OC-CLI], [OC-CONF], [OC-THEME] |
| Crush | [CR-README], [CR-CONF], [CR-KEYS], [CR-ROOT], [CR-UI], [CR-RUN] |
| k9s | [K9-CONF], [K9-HOT], [K9-SKIN] |
| lazygit | [LG-CONF], [LG-KEY] |
| htop | [HT-MAN] |
| btop | [BT-README] |
| GitHub CLI | [GH-ENV] |
| WeeChat | [WC-USER] |
| Mutt | [MT-MAN] |
| Charm / доступность | [BT-TEA], [BT-OPT], [LGLOSS], [NOCOLOR] |

[CC-INT]: https://code.claude.com/docs/en/interactive-mode
[CC-FULL]: https://code.claude.com/docs/en/fullscreen
[CC-AX]: https://code.claude.com/docs/en/accessibility
[CC-CLI]: https://code.claude.com/docs/en/cli
[CC-TERM]: https://code.claude.com/docs/en/terminal-config
[CC-STAT]: https://code.claude.com/docs/en/statusline
[CC-PERM]: https://code.claude.com/docs/en/permissions
[CC-CMD]: https://code.claude.com/docs/en/commands
[CC-SET]: https://code.claude.com/docs/en/settings-reference
[CC-AUTH]: https://code.claude.com/docs/en/authentication
[CC-CHANGELOG]: https://code.claude.com/docs/en/changelog
[AI-DOCS]: https://aider.chat/docs/
[AI-OPT]: https://aider.chat/docs/config/options.html
[AI-CMD]: https://aider.chat/docs/usage/commands.html
[AI-SCRIPT]: https://aider.chat/docs/scripting.html
[AI-WATCH]: https://aider.chat/docs/usage/watch.html
[AI-MODES]: https://aider.chat/docs/usage/modes.html
[AI-REPO]: https://aider.chat/docs/repomap.html
[AI-CTAGS]: https://aider.chat/docs/ctags.html
[GM-KEY]: https://github.com/google-gemini/gemini-cli/blob/main/docs/reference/keyboard-shortcuts.md
[GM-CONF]: https://github.com/google-gemini/gemini-cli/blob/main/docs/reference/configuration.md
[GM-HEAD]: https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/headless.md
[GM-THEME]: https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/themes.md
[GM-SET]: https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/settings.md
[OC-TUI]: https://opencode.ai/docs/tui/
[OC-KEY]: https://opencode.ai/docs/keybinds/
[OC-PERM]: https://opencode.ai/docs/permissions/
[OC-CLI]: https://opencode.ai/docs/cli/
[OC-CONF]: https://opencode.ai/docs/cli/config/
[OC-THEME]: https://opencode.ai/docs/themes/
[CR-README]: https://github.com/charmbracelet/crush/blob/main/README.md
[CR-CONF]: https://github.com/charmbracelet/crush/blob/main/docs/config/README.md
[CR-KEYS]: https://github.com/charmbracelet/crush/blob/main/internal/ui/model/keys.go
[CR-ROOT]: https://github.com/charmbracelet/crush/blob/main/internal/cmd/root.go
[CR-UI]: https://github.com/charmbracelet/crush/blob/main/internal/ui/model/ui.go
[CR-RUN]: https://github.com/charmbracelet/crush/blob/main/internal/cmd/run.go
[K9-CONF]: https://k9scli.io/topics/config/
[K9-HOT]: https://k9scli.io/topics/hotkeys/
[K9-SKIN]: https://k9scli.io/topics/skins/
[LG-CONF]: https://github.com/jesseduffield/lazygit/blob/master/docs/Config.md
[LG-KEY]: https://github.com/jesseduffield/lazygit/blob/master/docs/keybindings/Keybindings_en.md
[HT-MAN]: https://github.com/htop-dev/htop/blob/main/htop.1.in
[BT-README]: https://github.com/aristocratos/btop/blob/main/README.md
[GH-ENV]: https://cli.github.com/manual/gh_help_environment
[WC-USER]: https://weechat.org/files/doc/weechat/stable/weechat_user.en.html
[MT-MAN]: http://mutt.org/doc/manual/
[BT-TEA]: https://github.com/charmbracelet/bubbletea
[BT-OPT]: https://github.com/charmbracelet/bubbletea/blob/main/options.go
[LGLOSS]: https://github.com/charmbracelet/lipgloss/blob/main/README.md
[NOCOLOR]: https://no-color.org/
