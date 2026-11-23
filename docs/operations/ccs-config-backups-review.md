# Ревизия бэкапов конфигов CCS (`/opt/ccs/app/appsettings.json.bak-*`)

Дата проверки: 23.11.2026. Проверка только на чтение, файлы не изменялись.

## Сводка

Бэкапов именно `appsettings.json` (без `.Local`) — **5**. Бэкапы `appsettings.Local.json` (машинные, их ~60) в объём задачи не входят.

| Файл | mtime | Размер | Провайдеров в `LlmProviders` | Отличие от текущего |
|---|---|---|---|---|
| `appsettings.json.bak-20261121-cleanup` | 2026-11-20 14:08 | 116 246 | 11 (нет `local-inkling`) | самый старый; нет `local-inkling` (35 ключей), нет `kimi/ScrubLateToolBlocks`, нет `glm/#comment-qma`; в `CheapHttpSources` есть лишний источник `minimax` (Thinking-режим), который позже вырезали |
| `appsettings.json.bak-20261121-glmflash` | 2026-11-21 19:51 | 113 201 | 11 (нет `local-inkling`) | нет `local-inkling` (33 ключа); `kimi/ScrubLateToolBlocks` уже есть |
| `appsettings.json.bak-20261123-inkling` | 2026-11-23 01:24 | 114 836 | 11 (нет `local-inkling`) | снимок **до** добавления провайдера `local-inkling`; остальное совпадает с `glmflash` |
| `appsettings.json.bak-20261123-strata-drop` | 2026-11-23 01:42 | 120 214 | 12 (`local-inkling` + `local-qwen`) | **ближе всего к текущему**: отличается только окно Inkling — 256 000 против 420 000 в текущем |
| `appsettings.json.bak-20261123-fp8` | 2026-11-23 05:10 | 92 952 | 11 (`local-inkling` есть, `local-qwen` **нет**) | нет `local-qwen` (48 ключей: `ContextWindow`, `KeepMcpServers`, `KeepMcpTools`, комментарии `#comment-*`); окно Inkling 256 000 |

Текущий `appsettings.json` — 2026-11-23 10:04, 120 214 байт, 12 провайдеров, окно Inkling 420 000.

## Хронология (по mtime, не по имени файла)

Имя бэкапа не гарантирует дату: `bak-20261121-cleanup` фактически записан 20.11 14:08.

1. **20.11 14:08** — `cleanup`: 11 провайдеров, есть `CheapHttpSources.minimax` (Thinking), нет `local-inkling`.
2. **21.11 19:51** — `glmflash`: добавлен `kimi/ScrubLateToolBlocks`, вырезан `CheapHttpSources.minimax`.
3. **23.11 01:24** — `inkling`: снимок перед добавлением `local-inkling`.
4. **23.11 01:42** — `strata-drop`: 12 провайдеров (`local-inkling` + `local-qwen`), окно Inkling 256K.
5. **23.11 05:10** — `fp8`: `local-qwen` убран (48 ключей), Inkling остался на 256K.
6. **23.11 10:04** — текущий: `local-qwen` возвращён, окно Inkling поднято до 420K.

Ключевой вывод: имя `strata-drop` относится к снимку **перед** откатом `local-qwen`, но сам снимок `local-qwen` содержит — то есть это срез «до откатa», а не «после». Откат (шаг 5) зафиксирован бэкапом `fp8`.

## Рекомендация

Оставить два:

- `appsettings.json.bak-20261123-strata-drop` — эталонный срез боевого состояния с обоими локальными провайдерами; откатная точка, если Inkling 420K окажется нерабочим.
- `appsettings.json.bak-20261123-fp8` — единственный снимок состояния без `local-qwen` (состояние с `local-inkling` и окном 256K); нужен, если откат `local-qwen` придётся повторять.

Удалить (устаревшие, ценности не несут):

- `appsettings.json.bak-20261121-cleanup` — перекрыт `glmflash`, отличается только вырезанным `CheapHttpSources.minimax`.
- `appsettings.json.bak-20261121-glmflash` — перекрыт `inkling`.
- `appsettings.json.bak-20261123-inkling` — перекрыт `strata-drop` (отличается лишь отсутствием `local-inkling`).

Правило на будущее: бэкап `appsettings.json` держать не более двух — «предыдущее боевое» и «предыдущий откат»; остальное удалять сразу после следующего снимка. Машинные `appsettings.Local.json.bak-*` (около 60 файлов, с 19.09 по 20.11) — отдельная ревизия, там устаревание накопилось сильнее.
