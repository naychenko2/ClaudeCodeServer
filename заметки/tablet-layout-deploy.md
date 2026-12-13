# Выкатка планшетного фикса: dev на 5e159d3f7, :80 — после релиза (13.12.2026)

Снимок 13.12.2026, 15:37 MSK. Шаг волны 6 (`aaee9ef6`). Все цифры сняты с живых процессов,
диска и отдачи, не по отчётам прошлых задач.

## Короткий вывод

- **Кандидат — `5e159d3f7`** («fix(layout): понизить MOBILE_MAX до 640 и вынести контентный
  порог сетки квот», коммит 15:29 MSK). Это доработка Киры по возврату ревью `34f9dcf5`:
  порог `MOBILE_MAX = 640` (зазор между Fold 8 570–620 и Fold 7 673), контентный порог сетки
  квот отделён от порога окна. Дельта-ревью `211bfb4c` — принято.
- **dev-стенд `:5521` обновлён именно на `5e159d3f7`**: отдаёт бандл `index-BZPuW2LJ.js`,
  в чанке `IconButton-xQjUhi0_.js` — `(max-width: 640px)`; порогов 700/600 в `assets` нет.
- **`:80` не тронут** — прод обновляется только по отдельному согласию, и это не сегодня:
  `master` без фикса, прод на `bcb2e12f`. **Фиксация: прод будет обновлён после релиза** —
  после мержа фикса в `master` и согласования окна с Андреем/Софьей.

## dev-стенд `:5521` — после выкатки

| Что | Значение |
|---|---|
| Кандидат | `5e159d3f7` (ветка `fix/tablet-layout-stability`, дерево чистое на момент выкладки) |
| `index.html` sha256 | `dac24cbfadf7df8b482e93df6d57b4d7f8ccbf6584da4ca2129a3ed1a9505b34` |
| Отдаваемый бандл | `assets/index-BZPuW2LJ.js`, sha256 `03aadb04738ec8421a0c695e71d5f280bb3ce884b466310b3d35593968587ad0` |
| Чанк с порогом | `assets/IconButton-xQjUhi0_.js`, sha256 `8891e415c671cd343094764331f7b4de12b18c012a1af823ba51b48e2b15d316`, **`(max-width: 640px)`** |
| Процесс | `ClaudeHomeServer --urls http://localhost:5521`, PID 621626, старт 05:39:01 EST |
| Раздача статики | симлинк `backend/.../bin/Debug/net10.0/wwwroot → frontend/dist` (readlink сверен) |
| Бэкенд стенда | не пересобирался: `ClaudeHomeServer.dll` mtime 05:26:59 EST; `git diff master...HEAD -- backend/` **пуст** — бэкенд ветки идентичен `master` |
| **Время выкатки** | **13.12.2026 15:37 MSK** |

Сверка «диск ↔ отдача»: `index.html` на диске и в ответе `:5521` — `dac24cbf…`, бандл на диске
и в ответе — `03aadb04…`. Раздача идёт с симлинка на каждый запрос, перезапуск процесса не
требовался.

Сборка: `npm run build` в `frontend` через `mcp__dev__build` — 4 из 4 этапов, 0 ошибок, 3:56
(артефакт `.cc-attachments/build-runs/20261213-123302-0cded2/`), собрана в **чистом worktree
на точном коммите `5e159d3f7`** (`/home/an/Sources/ClaudeCodeServer-wt/tablet-deploy-clean`),
затем `frontend/dist` выложен на dev.

## Почему сборка шла из чистой копии

Волна 6 шла параллельно с доработкой по ревью в том же рабочем дереве: без коммита правились
8 файлов (после — коммит `5e159d3f7`). Первая сборка во время этих правок попала в окно
перезаписи файлов (15:20:09–15:20:34 MSK) и по составу недетерминирована — она **отброшена**.
Выложена сборка точного коммита из отдельного worktree: у стенда ровно один известный SHA.

## Проверка кандидата `5e159d3f7`

| Проверка | Как | Итог |
|---|---|---|
| Затронутые vitest (8 файлов: breakpoints, paymentReminder, planForecast, mobileTargets, useWikiNarrow, HygienePanel, workspaceFeatureCenter, workspaceOpenFileSession) | `run_tests` kind=vitest | **317 passed, 1 skipped, exit=0** (артефакт `20261213-123003-41b041`) |
| Сторож кодеграфа фронта | `CodeGraph.Tests`, фильтр `TypeScriptGraphProvider` | **7/7** (`20261213-123119-943ba7`) |
| Сторож зон персон | `Personas.Tests`, фильтр `PersonaZoneGuardTests` | **22/22** (`20261213-123201-bc942a`) |
| Сторож возможностей проекта | `ClaudeHomeServer.Tests`, фильтр `ProjectCapabilitiesGuardTests` | **12/12** (`20261213-123226-82a01b`) |
| Прод-сборка `npm run build` | `mcp__dev__build`, чистое дерево `5e159d3f7` | 4/4 этапа, 0 ошибок |

Все прогоны — на точном коммите `5e159d3f7` (дерево было чистым).

## :80 (боевой) — не тронут

| Что | Значение |
|---|---|
| `X-Build` (`/api/health`, Host: localhost) | `20261213-051616`, HTTP 204 |
| `build-id.txt` | `sha=bcb2e12f`, `ref=HEAD`, `dirty=False`, `builtAt=2026-12-13T10:16:16Z` |
| Процесс | `/usr/bin/dotnet /opt/ccs/app/ClaudeHomeServer.dll`, PID 312927, старт 05:20:46 EST |
| `wwwroot/index.html` | sha256 `6f865493ff1df06ae8e848b314a54df26a3edac1368a4ab165102914bdf593a8` |
| Отдаваемый бандл | `assets/index-BwdM-byj.js`, sha256 `b898d4551841815effaf8a2b4bd4b6188f2b00fb7e475cc2badf11e245ed2656` |
| Последняя выкатка | `20261213-101134`, `ref=master`, `sha=bcb2e12f`, `succeeded` (10:11:34 UTC = 13:11 MSK) |

Планшетного фикса в прод-бандле нет — это ожидаемо, там `master` без фикса.

## Почему прод не выкачен сейчас

1. `master` без фикса: ветка `fix/tablet-layout-stability` ещё не влита.
2. Выкатка прода идёт с `master` и только по явному «принято, выкатываем» владельца с
   согласованным окном — по постановке волны 6 «прод обновляем только по отдельному согласию».
3. `mcp__wsp__deploy_start` по этим причинам не вызывался.

## Что должно произойти до выкатки на :80

1. Мерж `5e159d3f7` (после финальной проверки волны 7: полный зелёный CI, `lint:design`,
   Playwright на планшетных ширинах) в `master`.
2. «Принято, выкатываем» с окном от Андрея/Софьи.
3. `deploy_start` с `ref=master`, дождаться `succeeded`, сверить `X-Build`/`sha` и бандл так же,
   как здесь, — и обновить эту заметку.

## Команды для повторной сверки

```bash
# --- dev :5521 ---
curl -s http://127.0.0.1:5521/ | sha256sum
B=$(curl -s http://127.0.0.1:5521/ | grep -oE 'assets/index-[A-Za-z0-9_-]+\.js' | head -1); echo "$B"
curl -s "http://127.0.0.1:5521/$B" | sha256sum
CH=$(curl -s http://127.0.0.1:5521/ | grep -oE 'assets/IconButton-[A-Za-z0-9_-]+\.js' | head -1); echo "$CH"
curl -s "http://127.0.0.1:5521/$CH" | grep -o '(max-width: [0-9]*px)'
readlink -f backend/ClaudeHomeServer/bin/Debug/net10.0/wwwroot

# --- прод :80 (Host: localhost — иначе Kestrel отдаёт 400 Invalid Hostname) ---
curl -s -D - -o /dev/null -H "Host: localhost" http://127.0.0.1/api/health | grep -iE 'x-build|HTTP/'
cat /opt/ccs/app/build-id.txt
sha256sum /opt/ccs/app/wwwroot/index.html
B2=$(curl -s -H "Host: localhost" http://127.0.0.1/ | grep -oE 'assets/index-[A-Za-z0-9_-]+\.js' | head -1); echo "$B2"
curl -s -H "Host: localhost" "http://127.0.0.1/$B2" | sha256sum

# --- журнал выкаток ---
python3 -c "import json;d=json.load(open('/opt/ccs/releases/deploy-state.json'));h=d['history'][0];print(h.get('id'),h.get('sha'),h.get('phase'),h.get('startedAt'))"
```

## Приёмка волны 6

- [x] Dev-стенд обновлён на сборку **именно `5e159d3f7`** (не `4f1639642`): `(max-width: 640px)`
      в отдаваемом чанке, бандл `index-BZPuW2LJ.js` `03aadb04…`.
- [x] По `:80` — явная фиксация: прод не тронут, будет обновлён после релиза и отдельного
      согласия.
- [x] Хеш коммита (`5e159d3f7`), хеш бандла (`03aadb04…`), хеши `index.html` и чанка, время
      выкатки (13.12.2026 15:37 MSK) записаны.
