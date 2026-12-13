# Актуальность бандлов на :80 и dev — планшетная раскладка (13.12.2026)

Снимок на 13.12.2026, 13:18 MSK (10:18 UTC). Проверка снята вручную с живых процессов, не по
отчётам прошлых задач.

## Короткий вывод

- **Фронтенд-бандл на :80 и на dev-стенде `:5521` — байт-в-байт один и тот же** (`index.html`
  `979b80a7…`, бандл `index-ZFy13qUb.js` `c35e0acf…`). **Разное поведение на :80 и dev
  расхождением бандлов НЕ объясняется.**
- **Расходится бэкенд**: прод собран с `f06b0007` (02:13:57), dev-стенд — с `ab15b0fbd`
  (03:58:29). Это 39 коммитов, среди них API аватара специальности. На проде
  `/api/specialties/{key}/avatar` → **404**, на dev → **401** (маршрут есть, нужен вход).
  То есть прод-фронт (уже с фичей «Персоны проекта») ходит в прод-бэкенд, где части его API нет.
- Ожидаемая ветка — `master` = `bcb2e12f1` (05:10). Прод-бэкенд отстаёт от неё на 51 коммит,
  dev-бэкенд — на 12. Фронт собран с `ab15b0fbd`, но его входные файлы с тех пор не менялись
  (`frontend/src`, конфиги, `index.html`), поэтому для сборки он эквивалентен текущему master.
- **В момент проверки шла выкатка** `20261213-101134` (`master` `bcb2e12f`, фаза `switching`):
  после неё прод-бэкенд станет текущим, а фронт пересоберётся. Проверку надо повторить после
  окончания — это не расхождение, а незавершённый переход.

## :80 (боевой)

| Что | Значение |
|---|---|
| Процесс | `dotnet /opt/ccs/app/ClaudeHomeServer.dll`, PID 2718676 |
| Старт процесса | 13.12.2026 03:43:38 EST (08:43 UTC) |
| `X-Build` (`/api/health`) | **20261213-021357** |
| `/opt/ccs/app/build-id.txt` | `20261213-021357`, `sha=f06b0007`, `builtAt=2026-12-13T07:13:57Z` |
| Бэкенд DLL | mtime 13.12.2026 02:13:54 EST |
| Последняя выкатка бэкенда | `20261213-070833` (`f06b0007`), успешна, лог «ГОТОВО» в 02:18:22 EST |
| `wwwroot/index.html` | mtime 13.12.2026 04:00:27 EST, sha256 `979b80a7d778e2c183cec6f2f1d0552a56a1f176b7ba7d3944d8acff5bab6391` |
| Отдаваемый бандл | `/assets/index-ZFy13qUb.js`, sha256 `c35e0acf4b367aa6c357e6aa2b5e5a600b6d7a27760cf7f125b710b503f820d9`, 4 332 051 б |
| Откуда фронт | выложен отдельно от `/home/an/Sources/ClaudeCodeServer/frontend/dist` (задача `83f8a32d`, бэкап `/opt/ccs/releases/wwwroot-backup-20261213-045144.tar.gz`) |

## dev-стенд `:5521`

| Что | Значение |
|---|---|
| Адрес | `http://127.0.0.1:5521` (Development) |
| Процесс | `ClaudeHomeServer --urls http://localhost:5521`, PID 3077155 |
| Старт процесса | 13.12.2026 03:59:33 EST |
| Бэкенд DLL | mtime 13.12.2026 03:58:29 EST — сборка с `ab15b0fbd` (master на тот момент) |
| Ревизия дерева сейчас | `/home/an/Sources/ClaudeCodeServer`, master `bcb2e12f1` |
| Раздача статики | симлинк `backend/ClaudeHomeServer/bin/Debug/net10.0/wwwroot → frontend/dist` |
| `frontend/dist/index.html` | mtime 13.12.2026 04:00:27 EST, sha256 `979b80a7…` |
| Отдаваемый бандл | `/assets/index-ZFy13qUb.js`, sha256 `c35e0acf…` |

## Сверка «диск ↔ отдача»

| Точка | index.html sha256 | бандл sha256 |
|---|---|---|
| `:80` отдача | `979b80a7…` | `c35e0acf…` |
| `:5521` отдача | `979b80a7…` | `c35e0acf…` |
| `frontend/dist` (primary) | `979b80a7…` | `c35e0acf…` |
| `/opt/ccs/app/wwwroot` (прод) | `979b80a7…` | — |
| аватарка `analyst-Cuzz0GV_.jpg` | :80 и :5521 → `1868719045a3…1171`, совпадает с dist и прод-диском |

ETag у обоих `1dd8ae0656e62b0`, `Last-Modified` у обоих `Sun, 13 Dec 2026 09:00:27 GMT` — это
физически один и тот же файл, а не две похожие сборки.

## Почему фронт считается актуальным

Сборка `frontend/dist` сделана с master `ab15b0fbd` (03:42 EST). С тех пор master ушёл на
`bcb2e12f1` (05:10), но diff `ab15b0fbd..HEAD` по `frontend/src`, `frontend/package.json`,
`frontend/vite.config.ts`, `frontend/index.html` **пуст**; единственный коммит с фронтом —
`a264df045`, и он добавляет только e2e-спеки (`frontend/e2e/qa/*.qa.spec.ts`), которые в
vite-сборку не входят. Значит пересборка с текущего master даст тот же бандл.

## Расхождение, которое реально есть — бэкенд

- `f06b0007` (прод) → `ab15b0fbd` (dev): **39 коммитов**, в т.ч. `PersonasController`,
  `SpecialtiesController`, `PersonaManager`, `SpecialtyAvatarSeam` — API наследования роли и
  аватара специальности.
- `f06b0007` → `bcb2e12f1` (master): **51 коммит**; `ab15b0fbd` → `bcb2e12f1`: 12.
- Проба маршрутов (без изменений данных, только чтение):

  | Маршрут | :80 | :5521 |
  |---|---|---|
  | `GET /api/specialties` | 401 | 401 |
  | `GET /api/specialties/analyst/avatar` | **404** | **401** |
  | `GET /api/specialties/analyst/avatar/original` | **404** | **401** |

  404 на проде = маршрута нет в сборке `f06b0007`; 401 на dev = маршрут есть, требует вход.

## Незавершённая выкатка

На момент снимка `mcp__wsp__deploy_status`: `20261213-101134`, `ref=master`, `sha=bcb2e12f`,
`running=true`, ступени `build: ok`, `sandbox-image: ok`, фаза `switching`. Она перезапустит
прод и обновит и бэкенд, и фронт. После её завершения цифры выше (X-Build, sha, возможно хеш
бандла) изменятся — это ожидаемо.

## Команды для повторной проверки

```bash
# --- прод :80 (Host: localhost — иначе Kestrel отдаёт 400 Invalid Hostname) ---
curl -s -D - -o /dev/null -H "Host: localhost" http://127.0.0.1/api/health | grep -i x-build
cat /opt/ccs/app/build-id.txt
stat -c '%y %n' /opt/ccs/app/ClaudeHomeServer.dll /opt/ccs/app/wwwroot/index.html
curl -s -H "Host: localhost" http://127.0.0.1/ | sha256sum
B=$(curl -s -H "Host: localhost" http://127.0.0.1/ | grep -oE 'assets/index-[A-Za-z0-9_-]+\.js' | head -1)
echo "$B"
curl -s -H "Host: localhost" "http://127.0.0.1/$B" | sha256sum

# --- dev :5521 ---
curl -s http://127.0.0.1:5521/ | sha256sum
B2=$(curl -s http://127.0.0.1:5521/ | grep -oE 'assets/index-[A-Za-z0-9_-]+\.js' | head -1)
echo "$B2"
curl -s "http://127.0.0.1:5521/$B2" | sha256sum
ss -tlnp | grep ':5521'
ps -o pid,lstart,cmd -p "$(ss -tlnpH 'sport = :5521' | grep -oE 'pid=[0-9]+' | cut -d= -f2)"
stat -c '%y %n' /home/an/Sources/ClaudeCodeServer/backend/ClaudeHomeServer/bin/Debug/net10.0/ClaudeHomeServer.dll
stat -c '%y %n' /home/an/Sources/ClaudeCodeServer/frontend/dist/index.html
readlink -f /home/an/Sources/ClaudeCodeServer/backend/ClaudeHomeServer/bin/Debug/net10.0/wwwroot

# --- эталон на диске и ревизия ---
sha256sum /home/an/Sources/ClaudeCodeServer/frontend/dist/index.html
git -C /home/an/Sources/ClaudeCodeServer rev-parse HEAD
git -C /home/an/Sources/ClaudeCodeServer log -1 --format='%cI %s'

# --- расходятся ли бэкенды (404 = маршрута нет, 401 = есть, нужен вход) ---
for p in /api/specialties /api/specialties/analyst/avatar; do
  printf '%-40s prod=' "$p"; curl -s -o /dev/null -w '%{http_code}' -H "Host: localhost" "http://127.0.0.1$p"
  printf ' dev='; curl -s -o /dev/null -w '%{http_code}\n' "http://127.0.0.1:5521$p"
done

# --- журнал выкатки ---
python3 - <<'PY'
import json
d=json.load(open('/opt/ccs/releases/deploy-state.json'))
c=d['current']; print('current:', c['id'], c['phase'], c['sha'], c['startedAt'])
print('last ok:', d['history'][0]['id'], d['history'][0]['sha'], d['history'][0]['phase'])
PY
```
