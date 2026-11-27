#!/usr/bin/env bash
#
# mutation-copy.sh — тёплая изолированная копия дерева для проверки мутаций.
#
# Зачем: мутацию («мутация краснит тест») доказывают в копии, чтобы не трогать общее
# дерево, где параллельно работают соседи. Копия руками в /tmp собирается с нуля (всё
# решение, мимо BuildConcurrencyGate) и остаётся мусором на диске. Эта копия собирается
# инкрементально: пересобираются только тронутые проекты.
#
# Как устроена копия (замеры и обоснование — docs/operations/testing.md, «Мутации в копии»):
#   * git worktree add --detach --no-checkout на коммит источника — .git в копии есть
#     (тесты ищут корень репозитория подъёмом до .git), копия видна в `git worktree list`;
#   * файлы источника — rsync -a по списку `git ls-files -co --exclude-standard`: отслеживаемые
#     с незакоммиченными правками плюс новые неигнорируемые; mtime сохраняются, иначе MSBuild
#     сочтёт все исходники новее obj и пересоберёт всё;
#   * тёплая сборка — rsync -a каталогов obj/ и bin/<конф>/<tfm>/ref/ проектов backend/**.
#     Остальной bin/ (≈14 ГБ из 15) не копируется: он не вход компиляции и доезжает сборкой
#     только для собранных проектов;
#   * абсолютные пути в obj: текстовые файлы с путём источника переписываются на путь копии
#     (fix_obj_paths), а *.CoreCompileInputs.cache пересчитывается (prime_compile_cache) —
#     иначе хеш входов компиляции, куда входят абсолютные пути ссылок на проекты, расходится
#     и CoreCompile идёт заново во ВСЕХ проектах с ProjectReference;
#   * node_modules пакетов вне backend (frontend, cli, mcp-*) — symlink на каталоги
#     источника, как в worktree-setup.sh: в git они не лежат, и без ссылки сборка и тесты
#     пакета в копии не стартуют.
#
# Использование:
#   scripts/mutation-copy.sh create [--from <дерево>]   путь копии — последней строкой stdout;
#                                                       перед созданием молча зовёт gc (24 ч)
#   scripts/mutation-copy.sh remove <путь>
#   scripts/mutation-copy.sh gc [--older-than-hours N]  (дефолт 24)
#
# Корень копий: ${CCS_MUTATION_ROOT:-$HOME/.cache/ccs-mutation}. Сборку и тесты в копии
# запускает вызывающий как обычно; скрипт только создаёт и убирает.

# Под set -e конструкция `cond && cmd` последней в теле цикла, функции или конвейера даёт
# их код 1 при ложном cond и молча роняет скрипт — писать только `if cond; then cmd; fi`.
# -E: ловушка ERR видит сбои и внутри функций (нужна create для причины в stderr).
set -Eeuo pipefail

# Метаданные копии (источник, время создания) — вне самой копии, чтобы не светиться в
# git status: $CCS_MUTATION_ROOT/.meta/<имя копии>.
META_DIR=".meta"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

die() { echo "ошибка: $*" >&2; exit 1; }
log() { echo "$*" >&2; }

mutation_root() {
  local root="${CCS_MUTATION_ROOT:-$HOME/.cache/ccs-mutation}"
  mkdir -p "$root"
  (cd "$root" && pwd -P)
}

# Каталоги obj/ и bin/*/*/ref/ проектов backend (пути от корня дерева).
list_build_dirs() {
  local src="$1"
  [ -d "$src/backend" ] || return 0
  (cd "$src" && find backend -type d \( -name node_modules -o -name .git \) -prune -o \
     -type d -name obj -print -prune)
  (cd "$src" && find backend -type d \( -name node_modules -o -name .git \) -prune -o \
     -type d -path '*/bin/*/*/ref' -print -prune)
}

# Переписать абсолютный путь источника на путь копии в текстовых артефактах obj/:
# сгенерированный .editorconfig (вход компиляции — с mtime источника, иначе CoreCompile),
# dgspec/props/targets/assets restore, списки записанных файлов (IncrementalClean).
fix_obj_paths() {
  local src="$1" dst="$2" f ts esrc edst
  esrc="$(printf '%s' "$src" | sed 's/[#&\\]/\\&/g')"
  edst="$(printf '%s' "$dst" | sed 's/[#&\\]/\\&/g')"
  while IFS= read -r -d '' f; do
    grep -qF "$src" "$f" 2>/dev/null || continue
    ts="$(stat -c %y "$f")"
    sed -i "s#$esrc#$edst#g" "$f"
    touch -d "$ts" "$f"
  done < <(find "$dst/backend" -path '*/obj/*' -type f \( -name '*.txt' -o -name '*.json' \
             -o -name '*.props' -o -name '*.targets' -o -name '*.editorconfig' \) -print0 2>/dev/null)
}

# Пересчитать *.CoreCompileInputs.cache в копии. Это SHA-256 от @(Compile);@(ReferencePath)…
# (цель _GenerateCompileDependencyCache SDK), а в ReferencePath — абсолютные пути ссылок на
# проекты: в копии хеш другой, файл перезаписывается и CoreCompile идёт во всех проектах с
# ProjectReference. Поэтому заранее прогоняем в копии цепочку CoreBuild до CoreCompile
# (без сборки ссылок; PrepareResources обязателен — EmbeddedResource тоже входит в хеш) и
# возвращаем пересчитанным файлам mtime источника.
# Обход — по каждому .csproj с obj/, а не по решению: часть проектов в .slnx не входит и
# собирается только по ссылкам (Execution, Watchdog, Deploy…), решение их не пересчитало бы.
PRIME_TARGETS='<Project>
  <Target Name="CcsPrimeCompileCache"
          DependsOnTargets="BuildOnlySettings;PrepareForBuild;ResolveReferences;PrepareResources;ResolveKeySource;SetWin32ManifestProperties;FindReferenceAssembliesForReferences;_GenerateCompileInputs;BeforeCompile;_TimeStampBeforeCompile;_GenerateCompileDependencyCache" />
</Project>'

prime_compile_cache() {
  local src="$1" dst="$2" sln gitdir targets trav f rel
  command -v dotnet >/dev/null || { log "dotnet не найден — хеши компиляции не пересчитаны"; return 0; }
  gitdir="$(git -C "$dst" rev-parse --path-format=absolute --git-dir)"
  targets="$gitdir/ccs-prime.targets"
  trav="$gitdir/ccs-prime.proj"
  printf '%s\n' "$PRIME_TARGETS" > "$targets"
  {
    echo '<Project><ItemGroup>'
    find "$dst/backend" \( -name node_modules -o -name bin -o -name obj \) -prune -o -name '*.csproj' -print \
      | while IFS= read -r f; do
          if [ -d "$(dirname "$f")/obj" ]; then echo "  <P Include=\"$f\" />"; fi
        done
    echo '</ItemGroup><Target Name="Prime">'
    echo "  <MSBuild Projects=\"@(P)\" Targets=\"CcsPrimeCompileCache\" BuildInParallel=\"true\" Properties=\"BuildingProject=true;BuildProjectReferences=false;CustomAfterMicrosoftCommonTargets=$targets\" />"
    echo '</Target></Project>'
  } > "$trav"
  # Restore по решению: снимает рассинхрон dgspec после смены путей, чтобы первая сборка
  # вызывающего не делала restore сама. Проекты вне решения он тоже достаёт — по ссылкам.
  sln="$(cd "$dst" && ls backend/*.slnx backend/*.sln 2>/dev/null | head -1 || true)"
  if [ -n "$sln" ]; then
    (cd "$dst" && dotnet restore "$sln" -nologo -v:q) >&2 \
      || log "предупреждение: restore в копии не удался"
  fi
  # Второй заход — на случай сбоя самого MSBuild под нагрузкой (ловили «Internal CLR error»).
  (cd "$dst" && dotnet msbuild "$trav" -t:Prime -m:6 -nologo -v:q) >&2 \
    || (cd "$dst" && dotnet msbuild "$trav" -t:Prime -m:6 -nologo -v:q) >&2 \
    || log "предупреждение: пересчёт хешей компиляции не удался — первая сборка будет дольше"
  rm -f "$targets" "$trav"
  while IFS= read -r -d '' f; do
    rel="${f#"$dst"/}"
    if [ -f "$src/$rel" ]; then touch -r "$src/$rel" "$f"; fi
  done < <(find "$dst/backend" -path '*/obj/*' -type f -name '*.CoreCompileInputs.cache' -print0)
}

# Хеш коммита входит в AssemblyInformationalVersion каждого проекта (SourceRevisionId):
# obj, собранный на другом коммите, пересоберёт в копии ВСЁ — так же, как и в самом
# источнике после коммита. Копия тут не поможет, поэтому только предупреждаем.
warn_stale_obj() {
  local src="$1" head="$2" info built
  info="$(find "$src/backend" -path '*/obj/*' -name '*.AssemblyInfo.cs' -print -quit 2>/dev/null || true)"
  [ -n "$info" ] || return 0
  built="$(sed -n 's/.*AssemblyInformationalVersionAttribute("[^"+]*+\([0-9a-f]\{7,\}\)").*/\1/p' "$info" | head -1)"
  [ -n "$built" ] || return 0
  case "$head" in
    "$built"*) ;;
    *) log "предупреждение: obj источника собран на коммите ${built:0:9}, а HEAD — ${head:0:9}:"
       log "  хеш коммита входит в AssemblyInformationalVersion, первая сборка в копии пересоберёт всё."
       log "  Соберите источник на текущем коммите (mcp__dev__build) до create." ;;
  esac
}

# node_modules пакетов вне backend (frontend, cli, mcp-*) — symlink на каталоги источника,
# как в worktree-setup.sh: в git они не лежат, копия их не несёт, и без ссылки сборка и
# тесты пакета в копии не стартуют. Обход идёт по дереву, а не по списку пакетов: новый
# пакет с node_modules подхватится сам. Копируются только отслеживаемые файлы, поэтому
# служебных каталогов (data/, .claude/) в копии нет — там линковать некуда.
link_node_modules() {
  local src="$1" dst="$2" nm rel
  while IFS= read -r -d '' nm; do
    rel="${nm#"$src"/}"
    if [ ! -d "$dst/$(dirname "$rel")" ]; then continue; fi
    if [ -e "$dst/$rel" ]; then continue; fi
    ln -s "$(readlink -f "$nm")" "$dst/$rel"
  done < <(find "$src" \( -name .git -o -name .claude -o -name data \) -prune -o \
             -name node_modules \( -type d -o -type l \) -prune -print0 2>/dev/null)
}

# Недоделанная копия create: путь лежит здесь от mktemp до успешного конца, а ловушка EXIT
# убирает её при любом выходе раньше (die, сбой под set -e, сигнал). FAIL_AT — первая
# упавшая команда, её пишет ловушка ERR.
CREATE_DST=""
FAIL_AT=""

create_cleanup() {
  local rc=$?
  if [ -z "$CREATE_DST" ]; then return 0; fi
  log "ошибка: create прерван (код $rc${FAIL_AT:+; $FAIL_AT}) — убираю недоделанную копию $CREATE_DST"
  remove_copy "$CREATE_DST"
  CREATE_DST=""
}

cmd_create() {
  trap 'FAIL_AT="${FAIL_AT:-строка $LINENO: $BASH_COMMAND}"' ERR
  trap create_cleanup EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  local from=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --from) [ $# -ge 2 ] || die "--from без значения"; from="$2"; shift 2 ;;
      *) die "create: неизвестный аргумент $1" ;;
    esac
  done
  [ -n "$from" ] || from="$(cd "$SCRIPT_DIR/.." && pwd)"
  local src def
  src="$(git -C "$from" rev-parse --show-toplevel 2>/dev/null)" || die "$from — не git-дерево"
  src="$(cd "$src" && pwd -P)"
  # Копия принадлежит дереву-источнику: MCP-инструменты (build/run_tests tree=) принимают её
  # только из чата этого дерева — сверка по .meta source (MutationCopyTree). Когда источник —
  # не то дерево, где лежит скрипт (рабочий worktree задачи), прогон из чата другого дерева
  # будет отклонён; предупреждаем до того, как это случится молча.
  def="$(cd "$SCRIPT_DIR/.." && pwd -P)"
  if [ "$src" != "$def" ]; then
    log "предупреждение: копия принадлежит дереву $src — build/run_tests примут её только из чата этого дерева"
  fi

  local root name dst head
  root="$(mutation_root)"
  case "$src/" in "$root"/*) die "источник $src сам лежит под $root" ;; esac
  # Уборка без расписания: копии старше суток без живых процессов убираются перед каждой новой
  # (логика gc). Молча и в подоболочке — её сбой (die, битые метаданные) create не роняет.
  ( cmd_gc >/dev/null 2>&1 ) || true
  name="$(basename "$src")"
  dst="$(mktemp -d "$root/$name-XXXXXX")"
  CREATE_DST="$dst"
  head="$(git -C "$src" rev-parse HEAD)"

  # Пустой каталог git worktree add принимает. --no-checkout: файлы привезёт rsync с mtime.
  git -C "$src" worktree add --quiet --detach --no-checkout "$dst" "$head" >&2 \
    || die "git worktree add не удался"
  mkdir -p "$root/$META_DIR"
  printf 'source=%s\ncreated=%s\nhead=%s\n' "$src" "$(date +%s)" "$head" > "$root/$META_DIR/$(basename "$dst")"

  # Исходники: отслеживаемые (с рабочими правками) и новые неигнорируемые. Удалённые в
  # рабочем дереве файлы rsync пропустит (--ignore-missing-args) — в копии их тоже не будет.
  (cd "$src" && git ls-files -z -co --exclude-standard) \
    | rsync -a --from0 --files-from=- --ignore-missing-args "$src/" "$dst/"

  # Тёплые obj/ и bin/*/*/ref/.
  local dirs
  dirs="$(list_build_dirs "$src")"
  if [ -n "$dirs" ]; then
    printf '%s\n' "$dirs" | sed 's#$#/***#' \
      | rsync -a --include='*/' --include-from=- --exclude='*' --prune-empty-dirs "$src/" "$dst/"
    fix_obj_paths "$src" "$dst"
    warn_stale_obj "$src" "$head"
  fi

  # Индекс копии = HEAD; рабочие файлы не трогаются, правки источника видны как diff.
  git -C "$dst" reset --quiet >&2 || true

  if [ -n "$dirs" ] && [ "${CCS_MUTATION_NO_PRIME:-}" != 1 ]; then
    prime_compile_cache "$src" "$dst"
  fi

  link_node_modules "$src" "$dst"

  # Копия печатается вызывающему только когда она видна ФС и опознаётся git: иначе вызывающий
  # получил бы путь, который «есть в stdout, но No such file» (наблюдавалось в этом окружении),
  # и искал бы причину не там. Не видна — убираем и отказываемся честно (ловушка).
  [ -d "$dst" ] || die "ФС не видит созданную копию $dst"
  git -C "$dst" rev-parse --quiet --git-dir >/dev/null 2>&1 || die "git не опознаёт копию $dst"

  CREATE_DST=""
  echo "$dst"
}

# Путь обязан быть непосредственным подкаталогом корня копий.
resolve_copy() {
  local p="$1" root rp
  root="$(mutation_root)"
  [ -d "$p" ] || die "$p — не каталог"
  rp="$(cd "$p" && pwd -P)"
  [ "$(dirname "$rp")" = "$root" ] || die "$p не лежит в корне копий $root — отказ"
  case "$(basename "$rp")" in .*) die "$p — служебный каталог корня копий, отказ" ;; esac
  echo "$rp"
}

remove_copy() {
  local rp="$1" common=""
  if [ -f "$rp/.git" ]; then
    common="$(git -C "$rp" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
  fi
  if [ -n "$common" ]; then
    git --git-dir="$common" worktree remove --force --force "$rp" >/dev/null 2>&1 || true
  fi
  rm -rf "$rp"
  rm -f "$(dirname "$rp")/$META_DIR/$(basename "$rp")"
  if [ -n "$common" ]; then
    git --git-dir="$common" worktree prune >/dev/null 2>&1 || true
  fi
}

cmd_remove() {
  [ $# -eq 1 ] || die "использование: remove <путь>"
  local rp
  rp="$(resolve_copy "$1")"
  remove_copy "$rp"
  echo "удалено: $rp"
}

# Есть ли живой процесс с cwd или открытым файлом под путём. Один find по /proc вместо
# readlink на каждый дескриптор: процессов на машине тысячи. Чужие /proc/*/fd без прав
# не читаются — свои процессы видны, этого достаточно.
has_live_process() {
  local dir="$1" hit
  hit="$(find /proc/[0-9]*/cwd /proc/[0-9]*/fd/ -maxdepth 1 \( -lname "$dir" -o -lname "$dir/*" \) \
           -print -quit 2>/dev/null || true)"
  [ -n "$hit" ]
}

cmd_gc() {
  local hours=24
  while [ $# -gt 0 ]; do
    case "$1" in
      --older-than-hours) [ $# -ge 2 ] || die "--older-than-hours без значения"; hours="$2"; shift 2 ;;
      *) die "gc: неизвестный аргумент $1" ;;
    esac
  done
  case "$hours" in ''|*[!0-9]*) die "--older-than-hours ждёт целое число" ;; esac
  local root now d created
  root="$(mutation_root)"
  now="$(date +%s)"
  for d in "$root"/*/; do
    [ -d "$d" ] || continue
    d="${d%/}"
    created="$(sed -n 's/^created=//p' "$root/$META_DIR/$(basename "$d")" 2>/dev/null || true)"
    [ -n "$created" ] || created="$(stat -c %Y "$d")"
    [ $((now - created)) -ge $((hours * 3600)) ] || continue
    if has_live_process "$d"; then
      log "пропущено (живой процесс): $d"
      continue
    fi
    remove_copy "$d"
    echo "удалено: $d"
  done
  # Осиротевшие метаданные: каталога копии нет (прерванный remove, ручной rm), а .meta<имя>
  # остался — сам gc его не чистил (обход идёт по каталогам), и он вечно выглядел бы как
  # след несуществующей копии.
  if [ -d "$root/$META_DIR" ]; then
    local mf
    for mf in "$root/$META_DIR"/*; do
      [ -f "$mf" ] || continue
      if [ ! -d "$root/$(basename "$mf")" ]; then
        rm -f "$mf"
        echo "удалено: осиротевшие метаданные $mf"
      fi
    done
  fi
}

case "${1:-}" in
  create) shift; cmd_create "$@" ;;
  remove) shift; cmd_remove "$@" ;;
  gc) shift; cmd_gc "$@" ;;
  *) die "использование: $0 create [--from <дерево>] | remove <путь> | gc [--older-than-hours N]" ;;
esac
