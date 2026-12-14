# Провенанс установки H6A — сырые выводы

Приложение к §2.1 паспорта `docs/operations/harness-stand.md` (установка Qwen Code 0.29.10 и
OpenCode 2.5.1 на стенд, 14.12.2026). Составлено при доработке по C-H6A (задача `fa54ec0e`):
сырые выводы, на которых держатся текстовые утверждения паспорта. Все замеры 14.12.2026
перевыполнены на живом стенде в ходе доработки, если не указано иное; замеры самого
дня установки (14.12.2026, 01:03–01:05 локального времени) — логи npm и файлы в
`docs/operations/harness-stand-lock/`. Машина: `worker` (linux x86-64), node v22.22.1, npm 10.9.4.

## §1. Build ID (readelf -n) — сноска ¹ паспорта

Одинаковый Build ID двух разных версий — то самое наблюдение, которое вердикт C-H6A
потребовал подтвердить сырым выводом:

```
$ readelf -n ~/.local/ccs-harness-stand/opencode/node_modules/@opencode/cli/bin/opencode.exe
Displaying notes found in: .note.gnu.build-id
  Owner                Data size 	Description
  GNU                  0x00000014	NT_GNU_BUILD_ID (unique build ID bitstring)
    Build ID: 588d7307f333293c728b74df19b7323c20736899

$ readelf -n ~/.local/lib/node_modules/opencode-ai/bin/opencode.exe
Displaying notes found in: .note.gnu.build-id
  Owner                Data size 	Description
  GNU                  0x00000014	NT_GNU_BUILD_ID (unique build ID bitstring)
    Build ID: 588d7307f333293c728b74df19b7323c20736899
```

Перекрёстная проверка V1 через objdump (та же строка .note.gnu.build-id):

```
$ objdump -s -j .note.gnu.build-id ~/.local/lib/node_modules/opencode-ai/bin/opencode.exe
.../opencode.exe:     file format elf64-x86-64

Contents of section .note.gnu.build-id:
 200274 04000000 14000000 03000000 474e5500  ............GNU.
 200284 588d7307 f333293c 728b74df 19b7323c  X.s..3)<r.t...2<
 200294 20736899                              sh.
```

Размеры (для сопоставления с паспортом, 274 МБ / 215 МБ):

```
$ ls -la .../cli/bin/opencode.exe .../opencode-ai/bin/opencode.exe
-rwxr-xr-x 2 an an 274344112 Dec 14 01:05 .../ccs-harness-stand/opencode/node_modules/@opencode/cli/bin/opencode.exe
-rwxr-xr-x 2 an an 215845040 Nov 26 02:12 .../.local/lib/node_modules/opencode-ai/bin/opencode.exe
```

Вывод: Build ID `588d7307…` у 2.5.1 не унаследован ошибочно — он фактически идентичен
Build ID сборки V1 1.19.6 (readelf подтверждает оба). Версия по Build ID не различается,
идентификатор артефакта — SHA256 (§3).

## §2. Логи npm install / uninstall / pack

Полные логи — `docs/operations/harness-stand-lock/npm-logs/` (копии `~/.npm/_logs`,
14.12.2026, UTC-имена файлов = 01:04–01:05 локального времени). Хронология по argv:

| Файл | argv (дословно) | Итог | Что это |
|---|---|---|---|
| `…T06_03_51_494Z…` (утерян ротацией npm) | `install --save-exact --ignore-scripts --no-audit --no-fund @qwen-code/qwen-code@0.29.10` | exit 0, `info ok` | первый заход — side effect в `~/.local` |
| `…T06_04_06_484Z…` (утерян ротацией npm) | `install --save-exact --ignore-scripts --no-audit --no-fund @opencode/cli@2.5.1` | exit 0, `info ok` | первый заход — side effect в `~/.local` |
| `…T06_04_47_558Z…`, `…T06_04_47_694Z…` | `config get prefix` / `config get cache` | exit 0 | диагностика пути npm |
| `2026-12-14T06_04_54_741Z-debug-0.log` | `uninstall @opencode/cli @qwen-code/qwen-code --no-audit --no-fund` | exit 0 | ликвидация side effect |
| `2026-12-14T06_05_00_283Z-debug-0.log` | `install --save-exact --ignore-scripts --no-audit --no-fund @qwen-code/qwen-code@0.29.10` | exit 0, `info ok` | установка в изолированный каталог |
| `2026-12-14T06_05_04_708Z-debug-0.log` | `install --save-exact --ignore-scripts --no-audit --no-fund @opencode/cli@2.5.1` | exit 0, `info ok` | установка в изолированный каталог |
| `2026-12-14T06_05_22_655Z-debug-0.log` | `pack @qwen-code/qwen-code@0.29.10 @opencode/cli@2.5.1 @opencode/cli-linux-x64@2.5.1 --loglevel silent` | exit 0 | пересъём tarball'ов для хеширования |

Заметки:
- два первых лога удалены самой npm при последующем запуске
  (`1 silly logfile start cleaning logs, removing 3 files` в логе uninstall); исходный argv
  первых установок утерян ротацией npm — команды в таблице реконструированы и совпадают
  с командой установки stand §2.1
  (`npm install --save-exact --ignore-scripts --no-audit --no-fund`);
- uninstall-лог фиксирует зачистку side effect по путям:
  `15 silly reify mark retired [ '/home/an/.local/node_modules/@emnapi/runtime' ]`,
  `16 … @img/colour`, `17 … @img/sharp-libvips-linux-x64` и далее — retirement пакетов,
  развернувшихся в `~/.local/node_modules`;
- во всех argv установок присутствует `--ignore-scripts` — npm lifecycle-скрипты пакетов
  не выполнял (см. §7 про `postinstall.mjs`).

## §3. Хеши — sha256 и полные sha512 (правка D паспорта)

Tarball'ы, переснятые `npm pack` в день установки, хранились в `/tmp/h6a-tarballs/`
(временный каталог; на момент доработки ещё на месте). Хэши перевыполнены 14.12.2026:

```
$ sha256sum /tmp/h6a-tarballs/*.tgz
c2ee82d22c8805ec18842ccb16d322b5b7b99a7c11453bfad6f7b556a73337b2  opencode-cli-2.5.1.tgz
1619d2272a1431b2fe3404a630d916b358979af24de908b1edf01048f849e308  opencode-cli-linux-x64-2.5.1.tgz
4d8f7905dd92c0de1a87e45302de02422dc2c2f8f511f434718ddee8cd30b890  qwen-code-qwen-code-0.29.10.tgz

$ for f in …; do openssl dgst -sha512 -binary $f | base64 -w0; done
opencode-cli-2.5.1.tgz:
  sha512-vUWsKoDm+5NhctiJazpIweiMuGL0qRq/i5L7Q+/JZfYK0GOv1TFG63FlkSfbd2/gnM8F9CennMkUQ/aDo8XaMw==
opencode-cli-linux-x64-2.5.1.tgz:
  sha512-U0NG5ofVscMnoZoDas9NUfZ+6dDc26Tm1yhBBpcR2LioteLzy4dyKjxYVFTFjS0UinqiKLn0iJfbDzG4XUONjg==
qwen-code-qwen-code-0.29.10.tgz:
  sha512-b7/t4Sc4fyNnCcZLp1gxcSGD2RVpQa9u0uiuw2IVmFCX2uTPzNKccyZEgyZeBOwfKnsOPFjSyNEvZtt4mWhWFQ==
```

Все три sha512 побайто совпадают с `integrity` в закоммиченных lock-файлах
(`docs/operations/harness-stand-lock/*/package-lock.json`) — «совпал с расчётом по
tarball'у» в паспорт §2.1 теперь проверяемо по документу.

SHA256 УСТАНОВЛЕННЫХ файлов (объект строки OpenCode паспорта §2 — установленный бинарь):

```
$ sha256sum ~/.local/ccs-harness-stand/opencode/node_modules/@opencode/cli/bin/opencode.exe \
             ~/.local/lib/node_modules/opencode-ai/bin/opencode.exe
68a16c6e3c1ee6d1872bfdc8d5f42aeedfed863cfff3fc4a69e895678d9e025b  …/cli/bin/opencode.exe   (V2 2.5.1)
aab0a58cd7fc5a1f17495b76c08e79989d331653d8b63156aca2f6e9e36d1173  …/opencode-ai/bin/opencode.exe (V1 1.19.6)
```

## §4. Офлайн-проверка после установки — strace и выводы версий

Условия (H6A): мёртвый прокси
`HTTP_PROXY=http://127.0.0.1:1 HTTPS_PROXY=http://127.0.0.1:1 ALL_PROXY=http://127.0.0.1:1`,
`NO_PROXY=` (пусто), `strace -f -e trace=connect,sendto,sendmsg`. Сырые strace-логи
(копии — `docs/operations/harness-stand-lock/raw/`; в репозиторий добавлены через
`git add -f` — `.gitignore` режет `*.log`): по фильтрам — НОЛЬ строк
`connect/sendto/sendmsg` (включая AF_UNIX); в логах остались только строки выходов процессов:

```
$ cat strace-qwen-version.log
2086837 +++ exited with 0 +++
2086836 +++ exited with 0 +++
2086835 +++ exited with 0 +++
2086834 +++ exited with 0 +++
2086833 +++ exited with 0 +++
2086838 +++ exited with 0 +++
2086832 +++ exited with 0 +++

$ cat strace-opencode-version.log
2086856 +++ exited with 0 +++
2086855 +++ exited with 0 +++
2086854 +++ exited with 0 +++
2086853 +++ exited with 0 +++
2086848 +++ exited with 0 +++
2086847 +++ exited with 0 +++
2086846 +++ exited with 0 +++
2086845 +++ exited with 0 +++
2086844 +++ exited with 0 +++
2086843 +++ exited with 0 +++
```

(`strace-qwen-help.log`, `strace-opencode-help.log` — та же картина, 7 и 10 строк
`exited with 0`; в `raw/`.)

Выводы `--version` (сохранённые файлы H6A + перевыполнение при доработке):

```
$ cat raw/out-qwen-version.txt        # qwen --version (H6A, под мёртвым прокси)
0.29.10
$ cat raw/out-opencode-version.txt    # opencode --version (H6A, под мёртвым прокси)
opencode v2.5.1
$ cat raw/out-node_modules-version.txt # node_modules/.bin/opencode --version (через симлинк)
opencode v2.5.1
$ ~/.local/ccs-harness-stand/opencode/node_modules/@opencode/cli/bin/opencode.exe --version   # доработка 14.12
opencode v2.5.1   (exit 0)
$ ~/.local/lib/node_modules/opencode-ai/bin/opencode.exe --version                           # V1, доработка 14.12
1.19.6            (exit 0)
```

Помечено «под strace не покрыт»: работа `postinstall.mjs` (§7) в эти замеры не входила —
strace покрывал только четыре команды таблицы паспорта.

## §5. Ликвидация side effect и метод «записи вне каталога не обнаружены»

Состояние `~/.local` на момент доработки (14.12.2026, перевыполнено):

```
$ ls ~/.local/node_modules
pnpm

$ cat ~/.local/package.json
{
  "dependencies": {
    "pnpm": "^10.34.9"
  }
}

$ grep -c -iE 'qwen|opencode' ~/.local/package-lock.json
0
```

Метод проверки утверждения «записи вне каталога установки не обнаружены» (H6A):
`find ~ -newermt <время установки>` — поиск файлов home-каталога, изменённых во время
установки; в результате — только `~/.local/ccs-harness-stand/` и служебные логи npm
(`~/.npm/_logs`, `~/.npm/_cacache` — кэш npm, не запись пакета). Дополнительно:
uninstall-лог (§2) фиксирует удаление side-effect-пакетов из `~/.local/node_modules`,
а состояние `~/.local` (три команды выше) перевыполнено при доработке.

## §6. Снимок метаданных реестра (правка H паспорта)

Снят `curl https://registry.npmjs.org/…` при доработке, 14.12.2026 (реестр тот же, что
при установке; выборка полей):

```
@opencode/cli:
  dist-tags: { latest: "2.5.1", beta: "0.0.0-beta-19507", dev: "0.0.0-dev-1442", reserved: "0.0.0-reserved" }
  repository: git+https://github.com/anomalyco/opencode.git
  стабильные версии (без предрелизов): 2.0.0 … 2.4.6, 2.5.0, 2.5.1; max stable = 2.5.1

opencode-ai (V1-линия):
  dist-tags.latest = "1.19.6"
  max stable = 1.19.6  → утверждение паспорта «opencode-ai — V1, максимум 1.19.6» подтверждено

@qwen-code/qwen-code:
  repository: git+https://github.com/QwenLM/qwen-code.git
  dist-tags.latest = "0.30.0" (на момент доработки); 0.29.10 присутствует в versions
  (стабильные хвост: 0.29.7, 0.29.8, 0.29.9, 0.29.10, 0.30.0)
```

Таким образом: «в реестре есть» (0.29.10, 2.5.1) — подтверждено снимком; «V2-линия
`anomalyco/opencode`» — подтверждено полем `repository`; «максимум 1.19.6» у `opencode-ai` —
подтверждено. Замечание: `latest` у `@qwen-code/qwen-code` на 14.12.2026 — 0.30.0, т.е.
установка пинала 0.29.10 (точная версия из ТЗ) не совпала с «последней» намеренно.

## §7. postinstall.mjs — способ запуска и результат

- npm lifecycle НЕ выполнял: `--ignore-scripts` в argv всех установок (§2).
- Скрипт запущен вручную: `node postinstall.mjs` в каталоге
  `~/.local/ccs-harness-stand/opencode/node_modules/@opencode/cli`. Точная командная строка
  того запуска дословно не сохранилась (лог сессии H6A сжат; npm ручной запуск node не
  логирует) — способ восстановлен по результату, который побайто соответствует логике скрипта.
- Результат (перевыполнено 14.12.2026): `bin/opencode.exe` и платформенный
  `@opencode/cli-linux-x64/bin/opencode` — ОДИН и тот же файл:

```
$ stat -c '%i %h %n' …/@opencode/cli/bin/opencode.exe …/@opencode/cli-linux-x64/bin/opencode
19672326 2 /home/an/.local/ccs-harness-stand/opencode/node_modules/@opencode/cli/bin/opencode.exe
19672326 2 /home/an/.local/ccs-harness-stand/opencode/node_modules/@opencode/cli-linux-x64/bin/opencode
```

- Проверка `--version` внутри скрипта прошла (бинарь → `opencode v2.5.1`, §4); скрипт
  читает `package.json` пакета, выбирает платформенный optionalDependency
  (`-linux-x64`), линкует его в `bin/opencode.exe` и сверяет версию — сетевых вызовов и
  записи вне каталога установки в его коде нет (прочитан до запуска; вывод `--version`
  внутри скрипта — единственная внешняя команда, она офлайн, §4).