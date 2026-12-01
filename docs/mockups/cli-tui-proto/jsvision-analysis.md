# JSVision B — анализ контролов и выбранная палитра

- **Фича:** `1c5a2169-4b83-40d9-8d82-cc6cd5e0675a`
- **Шаг:** `CLI-TUI-4`, `role=design`
- **Решение Андрея:** брать **B — одно окно с внутренними панелями и вкладками**. A и C остаются архивными черновиками и дальше не полируются.
- **Макет:** [ide-jv-b.html](ide-jv-b.html)

## Что реально даёт JSVision

Источники: [галерея компонентов](https://blendsdk.github.io/jsvision/components/), [MenuBar](https://blendsdk.github.io/jsvision/components/application/menu-bar.html), [StatusLine](https://blendsdk.github.io/jsvision/components/application/status-line.html), [Window](https://blendsdk.github.io/jsvision/components/application/window.html), [TabView](https://blendsdk.github.io/jsvision/components/containers/tabs.html), [SplitView](https://blendsdk.github.io/jsvision/components/containers/split-view.html), [ListView](https://blendsdk.github.io/jsvision/components/containers/list-view.html), [Scroller](https://blendsdk.github.io/jsvision/components/containers/scroller.html), [Dialog](https://blendsdk.github.io/jsvision/components/containers/dialog.html), [Memo](https://blendsdk.github.io/jsvision/components/editor/memo.html), [Data Grid](https://blendsdk.github.io/jsvision/components/data-grid/), [события и команды](https://blendsdk.github.io/jsvision/guide/events-commands-and-keymaps.html), [темы](https://blendsdk.github.io/jsvision/guide/theming-and-colour-depth.html).

| Контрол / подход JSVision | Где применяется в B | Чего не было или что было слабо в прототипе |
|---|---|---|
| `Application` + command loop | Общие команды `new`, `search`, `queue`, `theme`, `stop` | Не нужны разные обработчики для кнопки, клавиши и пункта меню |
| `MenuBar`, `~x~` | «Проект / Вид / Помощь», `F10`, `Alt+П/В/М`, hotkey внутри popup | В прототипе были короткие заголовки без видимых акселераторов и полноценной клавиатурной модели |
| `StatusLine`, `StatusItem` | Реальные команды текущей области: открыть, отправить, поставить в очередь, листать | Низ был занят пассивным текстом и общими подсказками, не меняющимися по контексту |
| `Window` | Единственная рамка рабочей области | Два независимых окна тратили ширину и на 40×20 теряли разговор |
| `SplitView` + focusable `Splitter` | Навигатор ↔ рабочая область; мышь и `←/→` | Ширина панели была фиксированной; теперь есть сохраняемая геометрия |
| `TabView` | «Разговор / Очередь / Контекст»; `Ctrl+PgUp/PgDn`, `Alt+Р/О/К` | Контекст конкурировал с лентой за высоту; вкладки сохраняют черновик и scroll |
| `ListView<T>` | Проекты и чаты на снимке 69 проектов / 2071 доступного чата | Нужны виртуальное окно, раздельные `focused`/`selected`, Page/Home/End, type-ahead при реализации |
| `Scroller` + `ScrollBar` | Лента, длинные результаты и списки | Прокрутка есть, но бегунок и позиция читались слабо |
| `Input` | Фильтр, глобальный поиск, палитра команд | Это однострочный контрол, а не замена композеру |
| `Memo` | Многострочный композер; `Tab` проходит дальше | В JSVision-прототипе композер был однострочным `Input` |
| `Dialog` + focus scope | Permission, поиск, команды, справка, навигатор на 50 колонках | Узкий кадр просто обрезал вторую область; теперь навигация остаётся доступной |
| `DataGrid` | Очередь: номер, полный текст, время, restore/remove | Очередь была визуально оторвана от основного рабочего процесса |
| `ProgressBar` / `Spinner` | Детерминированный прогресс и загрузка снимка | Загрузка должна быть отдельным состоянием, а не пустой лентой |
| `Tree` | Не используется: проекты и чаты — два плоских списка | Дерево здесь тратило бы узкие колонки на отступы и guides |
| `Desktop`, movable `Window` | Не используются в выбранном B | Оконный менеджер, drag, z-order и восстановление — ненужная цена для основного сценария |
| `CodeEditor` / `Terminal` | Не используются: это чат с инструментами, не редактор кода или произвольный PTY | Не заменяем доменную ленту универсальным терминальным выводом |
| `ComboBox` / `History`, Check/Radio, FormDialog | Следующие настройки модели/режима, если появятся в CLI | Не добавляем контролы в макет без реального сценария |

### Подходы, которые меняют структуру

1. **Команда одна, входов много.** MenuItem, StatusItem, Button и keymap должны emit'ить один именованный intent. Состояние enabled/disabled тоже общее.
2. **Фокус и выбор различны.** Стрелки двигают `focused`; Enter/двойной клик подтверждают `selected`. В макете это `>` и `●`, а не две почти одинаковые заливки.
3. **Retained views.** Вкладки не пересоздают содержимое: текст Memo и прокрутка ленты переживают переключение.
4. **Viewport у каждого владельца.** ListView виртуализирует коллекции, Scroller владеет лентой; страница не получает общий скролл.
5. **Модальность — у Dialog.** На 50×24 навигатор становится Dialog, а не исчезает за краем.
6. **Тема — полная карта ролей.** При переезде `createTheme()` + `overrides/roleOverrides` и `app.setTheme()` меняют карту без сброса дерева. Сами контролы не должны рисовать literal colors.

## Что было не так с цветом

Прежний JSVision-прототип маппировал светлые `bgMain/bgCard/accentLight` почти одинаково на меню, окна, выбор и кнопки. Получались соседние бежевые поверхности: интерактивность зависела от тонкой разницы тонов, а фокус не имел собственного сильного сигнала. Статус и меню сливались в одну полосу, disabled и обычная кнопка были слишком похожи.

В B роли разведены намеренно:

| Роль | Классика | AI Home | Высокий контраст |
|---|---|---|---|
| Desktop | `infoBg` | `bgMain` | `termBg` |
| Window / обычный текст | `planLight` / `textPrimary` | `bgCard` / `textPrimary` | `bgWhite` / `textPrimary` |
| Рамка / заголовок | `info` / `textHeading` | `accent` / `textHeading` | `navInk` / `textHeading` |
| MenuBar / StatusLine | `planLight` / `planText` | `navInk` / `onNavInk` | `navInk` / `onNavInk` |
| Выбранная строка | `plan` / `onAccent` | `accent` / `onWarning` | `navInk` / `onNavInk` |
| Hover | `infoBg` / `textHeading` | `accentLight` / `textHeading` | `bgSelected` / `textHeading` |
| Фокус | `warning` / `onWarning` | `warning` / `onWarning` | `warning` / `onWarning` |
| Обычная кнопка | `bgSelected` / `textHeading` | `bgSelected` / `textHeading` | `navInk` / `onNavInk` |
| Основная кнопка | `plan` / `onAccent` | `accent` / `onWarning` | `plan` / `onAccent` |
| Нажатие | `accentMuted` / `textHeading` | `accentMuted` / `textHeading` | `accentMuted` / `textHeading` |
| Disabled | `bgInset` / `textMuted` + зачёркивание | то же | то же |
| Поле / кромка фокуса | `bgWhite` + `info` / `warning` | `bgWhite` + `accent` / `warning` | `bgWhite` + `navInk` / `warning` |
| Скроллбар / бегунок | `infoBg` / `warning` | `bgInset` / `accent` | `bgSelected` / `navInk` |
| Тень | символы `░`, `textMuted` | то же | то же |

Это **роли Turbo Vision по смыслу**, не буквальная палитра Borland: тёмная рабочая область, читаемая рамка и заголовок, серая пассивная поверхность, инверсный/акцентный выбор и яркий жёлтый фокус. Холодный вариант использует наш indigo/cyan (`plan/info`), а не CGA-синий.

## Контраст — фактические пары токенов

WCAG-контраст вычислен по значениям `frontend/src/lib/theme.css`; e2e дополнительно проверяет computed styles в браузере. Все перечисленные текстовые пары проходят **4,5:1**.

| Схема | Тема | Выбранная строка | Обычная кнопка | Основная кнопка | Фокус |
|---|---|---:|---:|---:|---:|
| Классика | светлая | **5,22:1** | **11,68:1** | **5,22:1** | **6,18:1** |
| Классика | тёмная | **5,31:1** | **10,63:1** | **5,31:1** | **8,24:1** |
| AI Home | светлая | **5,42:1** | **11,68:1** | **5,42:1** | **6,18:1** |
| AI Home | тёмная | **6,54:1** | **10,63:1** | **6,54:1** | **8,24:1** |
| Высокий контраст | светлая | **12,97:1** | **12,97:1** | **5,22:1** | **6,18:1** |
| Высокий контраст | тёмная | **13,66:1** | **13,66:1** | **5,31:1** | **8,24:1** |

Дополнительные пары: нажатие `textHeading/accentMuted` — **10,57:1 / 9,63:1**; hover в «Классике» — **13,06:1 / 12,45:1**, в «AI Home» — **12,97:1 / 11,16:1**, в «Высоком контрасте» — **11,68:1 / 10,63:1**. Поле ввода `textHeading/bgWhite` — **15,19:1 / 12,12:1**. Disabled специально не претендует на активный контраст: оно убрано из Tab-order, не реагирует на ввод и дополнительно зачёркнуто.

Цвет не единственный носитель состояния: `>` — фокус, `●` — выбор, `>●` — совпадение; у фокуса есть рамка/подчёркивание, у disabled — зачёркивание. Это обязательно сохранить при `mono` и ASCII-fallback. Числовые результаты здесь относятся к truecolor браузерного макета; деградация в 256/16 цветов проверяется отдельно уже на JSVision serializer при реализации.

## Как читать состояния

- **Обычная кнопка:** собственная заливка и внутренняя кромка 1 ячейки.
- **Под курсором:** другая спокойная заливка и кромка 2 ячейки.
- **В фокусе:** жёлтая `warning`, тёмный `onWarning`, явная рамка и жирное начертание. Правило имеет достаточную специфичность, чтобы hover под курсором не перебивал клавиатурный фокус.
- **Нажата:** `accentMuted`, подчёркивание; кнопка не уезжает из-под указателя между press/release.
- **Недоступна:** нейтральный `bgInset/textMuted`, зачёркивание, `disabled`, нет hover/click.
- **Поле:** утоплено внутренней кромкой; при фокусе — `warning` 2px.
- **Меню:** акселератор подчёркнут `warning` 2px; hover и открытый пункт получают `warning/onWarning`.

## Проверка

`frontend/e2e/cli-tui-jsvision.spec.ts` открывает B через `file://`, сети не требуется. Проверяются реальные объёмы, глобальный поиск, фокус/выбор, меню и контекстный статус, поток и очередь, permission с безопасным Enter=deny, пустое состояние/загрузка/ошибка, сохранение черновика во вкладках, SplitView мышью и клавишами, точные **120×40 / 80×24 / 50×24**, все три схемы на каждой ширине и каждая схема в обеих темах, computed colors, контраст, пять состояний кнопки, поле, скроллбар и акселераторы. Тест также отклоняет сырой hex и внешние ресурсы в исходниках макетов.
