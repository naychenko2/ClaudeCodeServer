#!/usr/bin/env bash
# tests-affected.sh — какие тест-проекты (*.Tests.csproj) затронуты изменениями.
#
# Берёт список изменённых файлов, находит проекты, которым они принадлежат, и идёт
# по графу ProjectReference в ОБРАТНУЮ сторону (кто зависит от изменённого, транзитивно).
# Ссылка с ReferenceOutputAssembly="false" (динамические модули: Main тянет их только ради
# порядка сборки и копии dll в modules/) — «мягкое» ребро: зависимый проект попадает в набор,
# но дальше от него замыкание НЕ идёт (типов модуля он не видит, потребители Main их не
# перекомпилируют). Тест-проекты, которым типы модуля нужны, ссылаются на него напрямую —
# это жёсткое ребро. Внешних зависимостей нет: bash 4+, git, awk, sed, grep.
#
# Плюс статическая карта внешних чтений: часть тестов читает файлы вне backend/ — сторожа
# по составу фронта, карта фич, встроенные файлы установщика, воркер ComfyUI. Они заданы
# ниже точечно; пополнять карту обязан автор нового repo-reading теста
# (docs/operations/testing.md, «Как гонять»).
#
# Консервативный фолбэк: scripts/**, .github/**, общие package/toolchain-конфиги,
# неизвестный deploy/** и любой неизвестный путь, а также сбой git или разбора входа —
# ВСЕ тест-проекты, а не пусто. Пустой вывод означает только «ProjectReference и карта
# ничего не нашли»: это сигнал до CI, а не разрешение пропустить финальный прогон.
#
# Использование:
#   scripts/tests-affected.sh                # изменения от merge-base с master до рабочего дерева
#   scripts/tests-affected.sh <base>         # от <base> (коммит/ветка) до рабочего дерева
#   git diff --name-only A B | scripts/tests-affected.sh -   # список файлов со stdin
#   git diff --name-status A B | scripts/tests-affected.sh - # то же со статусами (A/M/D/R…)
#   scripts/tests-affected.sh -v [<base>|-]  # причины отбора — в stderr
#   scripts/tests-affected.sh --explain [<base>|-]  # JSON с причинами отбора — в stdout
#   scripts/tests-affected.sh --projects [<base>|-] # ВСЕ затронутые .csproj (не только *.Tests)
#
# Вывод: пути *.Tests.csproj от корня репозитория, по одному в строке, отсортированы;
# пусто — тест-проекты не затронуты. Диагностика — только в stderr. Пример прогона
# затронутых:
#   scripts/tests-affected.sh | xargs -r -n1 dotnet test -v q -clp:ErrorsOnly
#
# Коды правил --explain (фиксированный словарь; машина читает, ПОЧЕМУ выбран проект):
#   own              — файл внутри каталога проекта (backend/<проект>/…)
#   graph            — проект достигнут по ProjectReference (жёсткое ребро), транзитивно
#   soft             — мягкое ребро ReferenceOutputAssembly="false" (в набор, без продолжения)
#   external-map     — точечная карта внешних чтений (frontend/src, frontend/modules,
#                      docs/architecture/features.md, deploy/agent-install, deploy/selectel,
#                      worker_acestep)
#   adr-contract     — контракт ADR, который читают .NET-тесты (ADR-013/022/023/025)
#   claude-md        — CLAUDE.md (корень или вложенный) → Guards.Tests
#   docs-add-delete  — A/D/R/C-правка docs/** или цели ссылки из карты → Guards.Tests + монолит
#   fallback-all     — фолбэк «все тесты»: неизвестный путь, scripts/**, .github/**,
#                      общие toolchain-конфиги, сбой git/разбора входа
#
# Формат --explain (stdout, один объект JSON):
#   {"base": "<sha>"|null, "fallback": null|"<причина>",
#    "projects": [{"path": "<csproj>", "reasons": [{"file": "<путь>", "rule": "<код>"}]}]}
# base — null при входе из stdin; fallback — строка при фолбэке «все тесты» (у каждого
# проекта появляется причина fallback-all). --projects меняет набор (все .csproj, в том
# числе без тест-зависимых), --explain меняет формат; флаги комбинируются.
#
# Правила (консервативные — лучше лишний тест-проект, чем пропущенный):
#   * файл внутри каталога проекта → этот проект (самый вложенный каталог с .csproj);
#   * файл в backend/ вне каталога проекта (Directory.Build.*, *.slnx, global.json…) → ВСЕ тесты;
#   * внешние чтения — точечные владельцы (доказаны тестами, которые читают эти файлы):
#     frontend/src/** → монолит + Personas.Tests (ProjectCapabilitiesGuardTests,
#     PersonaZoneGuardTests) + CodeGraph.Tests (TypeScriptGraphProviderTests строит граф
#     по всему frontend/src); frontend/src/features/team/teamMechanics.ts — дополнительно
#     Team.Tests (TeamMechanicsCatalogTests читает этот файл точечно);
#     frontend/src/components/feature/FeaturePageHeader.tsx — дополнительно
#     Tasks.Tests (FeatureQueuePolicyTests читает этот файл точечно);
#     frontend/modules/** → монолит (DynamicModuleFrontendGuardTests);
#     docs/architecture/features.md → монолит (PlansControllerTests);
#     deploy/agent-install/** → монолит (AgentDownloadsControllerTests);
#     deploy/selectel/** → монолит (SelectelLocalTemplateTests, SelectelComposeGuardTests);
#     deploy/comfyui/audio/workers/worker_acestep.py → Images.Tests (LocalMediaAudioTests);
#     backend/modules/** → монолит + Guards.Tests (repo-wide сторожи читают backend/**:
#     SourceLinkGuardTests, SsrfSafeHandlerTests, DirectProjectAccessGuardTests; сам
#     модуль — не тест-проект, жёстких рёбер к нему нет);
#     backend/ClaudeHomeServer.Guards.Tests/** и backend/ClaudeHomeServer.Tests/** →
#     CodeGraph.Tests (ConsumersTailContributorTests читает *.cs этих проектов
#     по ContractGuardMap);
#   * контракты ADR, которые читают .NET-тесты (M-правка тоже): docs/adr/ADR-013-turn-event-bus.md
#     → Turn.Tests (TurnEventsMapContractTests); docs/adr/ADR-022-video-editor.md → VideoEditor.Tests
#     (VideoContractExamplesTests); docs/adr/ADR-023-contracts.md → ChatContext.Tests
#     (ChatContextContractsTests); docs/adr/ADR-025-contracts.md → монолит
#     (MediaFormatContractExamplesTests);
#   * CLAUDE.md (в корне или вложенный) → Guards.Tests — сторож гигиены карт — с обычным
#     замыканием графа; вложенная карта внутри проекта затрагивает и свой проект;
#   * добавление/удаление/переименование (A/D/R/C) или неизвестный статус для docs/** и для
#     цели ссылки из карты → Guards.Tests + монолит; правка содержимого (M) таких файлов —
#     только точечные владельцы выше (для ADR из карты — и они, независимо от статуса);
#   * rename (R/C) разбирается по обоим путям;
#   * остальной frontend/** (e2e, public, тесты vitest) — ничего: .NET-тесты их не читают;
#   * scripts/**, .github/**, общие package/toolchain-конфиги, неизвестный deploy/** и любой
#     неизвестный путь → ВСЕ тесты.
set -euo pipefail
# Порядок вывода — побайтовый: он одинаков на машине разработчика и в CI,
# поэтому список можно сравнивать с эталоном дословно.
export LC_ALL=C

VERBOSE=0
EXPLAIN=0
MODE_PROJECTS=0
BASE_ARG=""
while [ $# -gt 0 ]; do
  case "$1" in
    -v) VERBOSE=1; shift ;;
    --explain) EXPLAIN=1; shift ;;
    --projects) MODE_PROJECTS=1; shift ;;
    *) BASE_ARG="$1"; shift; break ;;
  esac
done

ROOT="$(git rev-parse --show-toplevel)"
cd "$ROOT"

why() { [ "$VERBOSE" = 1 ] && echo "$*" >&2 || true; }
die() { echo "tests-affected: $*" >&2; exit 1; }

# Точечные внешние владельцы. Имена сверяются с деревом ниже: если тест-проект
# переименован, карта устарела — скрипт падает с диагнозом, а не молча отдаёт пустой набор.
MONOLITH="backend/ClaudeHomeServer.Tests/ClaudeHomeServer.Tests.csproj"
PERSONAS_TESTS="backend/ClaudeHomeServer.Personas.Tests/ClaudeHomeServer.Personas.Tests.csproj"
GUARDS_TESTS="backend/ClaudeHomeServer.Guards.Tests/ClaudeHomeServer.Guards.Tests.csproj"
IMAGES_TESTS="backend/ClaudeHomeServer.Images.Tests/ClaudeHomeServer.Images.Tests.csproj"
TEAM_TESTS="backend/ClaudeHomeServer.Team.Tests/ClaudeHomeServer.Team.Tests.csproj"
TASKS_TESTS="backend/ClaudeHomeServer.Tasks.Tests/ClaudeHomeServer.Tasks.Tests.csproj"
CODEGRAPH_TESTS="backend/ClaudeHomeServer.CodeGraph.Tests/ClaudeHomeServer.CodeGraph.Tests.csproj"
TURN_TESTS="backend/ClaudeHomeServer.Turn.Tests/ClaudeHomeServer.Turn.Tests.csproj"
VIDEOEDITOR_TESTS="backend/ClaudeHomeServer.VideoEditor.Tests/ClaudeHomeServer.VideoEditor.Tests.csproj"
CHATCONTEXT_TESTS="backend/ClaudeHomeServer.ChatContext.Tests/ClaudeHomeServer.ChatContext.Tests.csproj"

# --- список изменённых файлов: строки "STATUS<TAB>ПУТЬ"; пустой статус — статус неизвестен ---
INPUT=""
BASE_SHA=""   # SHA базы для --explain; пуст при входе из stdin
if [ "$BASE_ARG" = "-" ]; then
  RAW="$(cat)"
  if [ -z "$RAW" ]; then
    why "вход пустой: изменений нет"
  elif grep -q $'^[A-Z][0-9]*\t' <<< "$RAW"; then
    INPUT="$RAW"
    why "вход: git diff --name-status"
  else
    INPUT="$(sed 's/^/\t/' <<< "$RAW")"
    why "вход: список путей без статусов — для A/D/R-чувствительных путей берём больший набор"
  fi
else
  BASE="${BASE_ARG:-$(git merge-base HEAD master 2>/dev/null || git rev-parse HEAD~1 2>/dev/null || true)}"
  [ -n "$BASE" ] || die "не удалось определить base: нет master и нет аргумента <base>"
  BASE_SHA="$(git rev-parse "$BASE" 2>/dev/null || true)"
  INPUT="$(git diff --name-status "$BASE")" || die "git diff --name-status $BASE не удался"
  while IFS= read -r f; do
    [ -n "$f" ] && INPUT+=$'\nA\t'"$f"
  done < <(git ls-files --others --exclude-standard)
  why "base = $BASE"
fi

# --- проекты и обратный граф ссылок ---
declare -A PROJ_DIR   # проект (путь csproj) → каталог
declare -A RDEPS      # проект → пробел-список тех, кто на него ссылается
ALL_PROJECTS=()
while IFS= read -r csproj; do
  ALL_PROJECTS+=("$csproj")
  PROJ_DIR["$csproj"]="${csproj%/*}"
done < <(find backend -name '*.csproj' -not -path '*/bin/*' -not -path '*/obj/*' -not -path '*/node_modules/*' | sort)

for p in "$MONOLITH" "$PERSONAS_TESTS" "$GUARDS_TESTS" "$IMAGES_TESTS" \
         "$TEAM_TESTS" "$TASKS_TESTS" "$CODEGRAPH_TESTS" "$TURN_TESTS" \
         "$VIDEOEDITOR_TESTS" "$CHATCONTEXT_TESTS"; do
  [ -n "${PROJ_DIR[$p]:-}" ] || die "карта внешних владельцев ссылается на несуществующий проект: $p"
done

norm_ref() {  # каталог проекта + Include="..\X\Y.csproj" → путь цели от корня репозитория
  local d="$1" inc="$2"
  while [ "${inc#../}" != "$inc" ]; do
    inc="${inc#../}"
    d="${d%/*}"
    [ -n "$d" ] || d="."
  done
  inc="${inc#./}"
  if [ "$d" = "." ]; then echo "$inc"; else echo "$d/$inc"; fi
}

# ProjectReference бывает многострочным — один awk по всем csproj склеивает файл целиком
# и выдаёт теги как "ссылающийся<TAB>цель<TAB>мягкость".
while IFS=$'\t' read -r src inc flag; do
  [ -n "$inc" ] || continue
  soft=""
  [ "$flag" = "soft" ] && soft="|soft"
  RDEPS["$(norm_ref "${PROJ_DIR[$src]}" "${inc//\\//}")"]+="$src$soft "
done < <(
  find backend -name '*.csproj' -not -path '*/bin/*' -not -path '*/obj/*' -not -path '*/node_modules/*' -print0 |
  xargs -0 -r awk '
    function flush() {
      if (buf == "") return
      n = split(buf, parts, "<ProjectReference")
      for (i = 2; i <= n; i++) {
        tag = parts[i]
        p = index(tag, ">")
        if (p > 0) tag = substr(tag, 1, p - 1)
        if (!match(tag, /Include="[^"]+"/)) continue
        soft = (tolower(tag) ~ /referenceoutputassembly="false"/) ? "\tsoft" : ""
        print cur "\t" substr(tag, RSTART + 9, RLENGTH - 10) soft
      }
      buf = ""
    }
    FNR == 1 { flush(); cur = FILENAME }
    { buf = buf " " $0 }
    END { flush() }
  '
)

# --- цели ссылок из карт (CLAUDE.md в корне и вложенные) ---
# Их живость проверяет ProjectMapHygieneGuardTests (Guards.Tests): добавление, удаление
# или переименование такой цели меняет исход сторожа, поэтому их статус важен.
declare -A MAP_TARGET
while IFS= read -r t; do
  [ -n "$t" ] && MAP_TARGET["$t"]=1
done < <(
  find . -name CLAUDE.md -not -path './node_modules/*' -print0 |
  xargs -0 -r awk '
    function parent(p) { if (sub(/\/[^/]*$/, "", p)) return p; return "." }
    FNR == 1 { dir = parent(FILENAME) }
    {
      s = $0
      while (match(s, /\]\([^)]+\)/)) {
        t = substr(s, RSTART + 2, RLENGTH - 3)
        s = substr(s, RSTART + RLENGTH)
        sub(/#.*/, "", t)
        if (t == "" || t ~ /^(https?:|mailto:)/) continue
        d = dir
        while (substr(t, 1, 3) == "../") { t = substr(t, 4); d = parent(d) }
        sub(/^\.\//, "", t)
        if (substr(t, 1, 1) == "/") { print substr(t, 2); continue }
        if (d == "." || d == "") print t
        else print d "/" t
        print t
      }
    }
  '
)

is_map_target() {  # путь → является ли целью ссылки из какой-нибудь карты
  local f="$1" t
  [ "${#MAP_TARGET[@]}" -gt 0 ] || return 1
  for t in "${!MAP_TARGET[@]}"; do
    t="${t%/}"
    [ -n "$t" ] || continue
    case "$f" in "$t"|"$t"/*) return 0 ;; esac
  done
  return 1
}

# --- файлы → затронутые проекты (прямо) ---
declare -A AFFECTED
declare -A REASONS        # проект → строки "файл|правило" (для --explain)
FALLBACK_FILES=""         # файлы, вызвавшие фолбэк «все тесты» (по строке на файл)
FULL_REASON=""

add_owner() {  # проект файл правило
  AFFECTED["$1"]="$2"
  REASONS["$1"]+="$2|$3"$'\n'
  why "файл $2 → проект $1 ($3)"
}
full_set() {
  [ -n "$FULL_REASON" ] || FULL_REASON="$1"
  FALLBACK_FILES+="$2"$'\n'
  why "файл $2 → все тесты: $1"
}

owner_of() {  # путь файла → csproj самого вложенного каталога-владельца
  local f="$1" best="" bestlen=0 p d
  for p in "${ALL_PROJECTS[@]}"; do
    d="${PROJ_DIR[$p]}"
    case "$f" in "$d"/*) [ ${#d} -gt "$bestlen" ] && { best="$p"; bestlen=${#d}; } ;; esac
  done
  echo "$best"
}

status_sensitive() {  # A/D/R/C или неизвестный статус — исход сторожа по таким файлам меняется
  case "$1" in ""|A|D|R*|C*|T) return 0 ;; *) return 1 ;; esac
}

classify_file() {  # путь + статус → владельцы или полный набор
  local f="$1" st="$2" o
  [ -n "$f" ] || return 0

  case "$f" in
    CLAUDE.md|*/CLAUDE.md)
      add_owner "$GUARDS_TESTS" "$f" claude-md
      o="$(owner_of "$f")"
      [ -n "$o" ] && add_owner "$o" "$f" own
      return 0 ;;
  esac

  if status_sensitive "$st" && is_map_target "$f"; then
    why "файл $f — цель ссылки из карты"
    add_owner "$GUARDS_TESTS" "$f" docs-add-delete
    add_owner "$MONOLITH" "$f" docs-add-delete
  fi

  case "$f" in
    backend/*)
      o="$(owner_of "$f")"
      if [ -n "$o" ]; then add_owner "$o" "$f" own; else full_set "общий конфиг backend/ вне каталога проекта" "$f"; fi
      # внешние читатели этих путей — repo-wide сторожи и ConsumersTailContributorTests
      case "$f" in
        backend/modules/*)
          add_owner "$MONOLITH" "$f" external-map
          add_owner "$GUARDS_TESTS" "$f" external-map ;;
        backend/ClaudeHomeServer.Guards.Tests/*|backend/ClaudeHomeServer.Tests/*)
          add_owner "$CODEGRAPH_TESTS" "$f" external-map ;;
      esac
      return 0 ;;
    scripts/*|.github/*)
      full_set "меняется сам раннер/гейт проверки" "$f"; return 0 ;;
    frontend/src/features/team/teamMechanics.ts)
      # точечный читатель — TeamMechanicsCatalogTests (Team.Tests); остальной frontend/src — нет
      add_owner "$MONOLITH" "$f" external-map; add_owner "$PERSONAS_TESTS" "$f" external-map
      add_owner "$TEAM_TESTS" "$f" external-map; add_owner "$CODEGRAPH_TESTS" "$f" external-map; return 0 ;;
    frontend/src/components/feature/FeaturePageHeader.tsx)
      # точечный читатель — FeatureQueuePolicyTests (QUEUE_DENIED); остальной frontend/src — без Tasks.Tests
      add_owner "$MONOLITH" "$f" external-map; add_owner "$PERSONAS_TESTS" "$f" external-map
      add_owner "$CODEGRAPH_TESTS" "$f" external-map; add_owner "$TASKS_TESTS" "$f" external-map
      return 0 ;;
    frontend/src/*)
      # CodeGraph.Tests строит TS-граф по всему frontend/src (TypeScriptGraphProviderTests)
      add_owner "$MONOLITH" "$f" external-map; add_owner "$PERSONAS_TESTS" "$f" external-map
      add_owner "$CODEGRAPH_TESTS" "$f" external-map; return 0 ;;
    frontend/modules/*)
      add_owner "$MONOLITH" "$f" external-map; return 0 ;;
    docs/architecture/features.md)
      add_owner "$MONOLITH" "$f" external-map; return 0 ;;
    deploy/agent-install/*)
      add_owner "$MONOLITH" "$f" external-map; return 0 ;;
    deploy/selectel/*)
      # шаблон, compose-файлы и README площадки читают сторожа SelectelLocalTemplateTests
      # и SelectelComposeGuardTests монолита
      add_owner "$MONOLITH" "$f" external-map; return 0 ;;
    deploy/comfyui/audio/workers/worker_acestep.py)
      add_owner "$IMAGES_TESTS" "$f" external-map; return 0 ;;
    package.json|package-lock.json|global.json|frontend/package.json|frontend/package-lock.json|frontend/tsconfig*.json|frontend/vite.config.*|frontend/vitest.config.*|frontend/playwright*.config.*|frontend/eslint*.config.*|frontend/eslint-rules/*)
      full_set "общий package/toolchain-конфиг влияет за пределы фронта" "$f"; return 0 ;;
    frontend/*)
      why "файл $f — остальной frontend/: .NET-тесты его не читают"; return 0 ;;
    docs/*)
      # контракты этих ADR читают .NET-тесты — их владелец добавляется и при M-правке текста
      case "$f" in
        docs/adr/ADR-013-turn-event-bus.md) add_owner "$TURN_TESTS" "$f" adr-contract ;;
        docs/adr/ADR-022-video-editor.md) add_owner "$VIDEOEDITOR_TESTS" "$f" adr-contract ;;
        docs/adr/ADR-023-contracts.md) add_owner "$CHATCONTEXT_TESTS" "$f" adr-contract ;;
        docs/adr/ADR-025-contracts.md) add_owner "$MONOLITH" "$f" adr-contract ;;
      esac
      if status_sensitive "$st"; then
        add_owner "$GUARDS_TESTS" "$f" docs-add-delete; add_owner "$MONOLITH" "$f" docs-add-delete
      else
        why "файл $f — правка содержимого документа: внешних .NET-владельцев нет"
      fi
      return 0 ;;
    *)
      full_set "неизвестный путь — классифицировать нечем" "$f"; return 0 ;;
  esac
}

while IFS= read -r line; do
  [ -n "$line" ] || continue
  case "$line" in
    *$'\t'*)
      st="${line%%$'\t'*}"; rest="${line#*$'\t'}" ;;
    *)
      st=""; rest="$line" ;;
  esac
  if [ -z "$st" ] || [[ "$st" =~ ^[A-Z][0-9]*$ ]]; then : ; else die "не удалось разобрать строку входа: $line"; fi
  [ -n "$rest" ] || die "не удалось разобрать строку входа: $line"
  case "$st" in
    R*|C*)
      # rename: старое имя исчезло, новое появилось — разбираем оба пути
      old="${rest%%$'\t'*}"; new="${rest#*$'\t'}"
      [ "$new" != "$rest" ] || die "rename без нового пути: $line"
      classify_file "$old" D
      classify_file "$new" A ;;
    *)
      classify_file "$rest" "$st" ;;
  esac
done <<< "$INPUT"

# --- обратное транзитивное замыкание (мягкое ребро — в набор, но без продолжения) ---
declare -A SEEN EXPANDED
queue=("${!AFFECTED[@]}")
for q in "${queue[@]}"; do SEEN["$q"]=1; done
while [ "${#queue[@]}" -gt 0 ]; do
  cur="${queue[0]}"; queue=("${queue[@]:1}")
  [ -z "${EXPANDED[$cur]:-}" ] || continue
  EXPANDED["$cur"]=1
  for entry in ${RDEPS[$cur]:-}; do
    dep="${entry%|soft}"
    if [ "$entry" = "$dep" ]; then
      why "  $cur ← $dep"; SEEN["$dep"]=1; queue+=("$dep")
    else
      why "  $cur ← $dep (ReferenceOutputAssembly=false: без продолжения)"; SEEN["$dep"]=1
    fi
  done
done

# --- причины отбора (для --explain): фиксированная точка по тому же графу ---
# Причина проекта-приёмника = причины его источников с кодом правила ребра (graph/soft).
# Каждая итерация ПЕРЕСОБИРАЕТ карту из предыдущей с дедупликацией sort -u: инкрементальное
# накопление копий растит списки причин экспоненциально и не сходится. Итеративность нужна,
# потому что причины могут прийти в проект уже после его «раскрытия» (входящее ребро из
# проекта, раскрытого позже).
declare -A REASONS_FINAL
if [ "$EXPLAIN" = 1 ]; then
  declare -A CUR NEXT
  for p in "${!SEEN[@]}"; do CUR["$p"]="${REASONS[$p]:-}"; done
  changed=1
  while [ "$changed" = 1 ]; do
    changed=0
    unset NEXT; declare -A NEXT
    for p in "${!SEEN[@]}"; do NEXT["$p"]="${REASONS[$p]:-}"; done
    for p in "${!EXPANDED[@]}"; do
      for entry in ${RDEPS[$p]:-}; do
        dep="${entry%|soft}"
        if [ "$entry" = "$dep" ]; then rule="graph"; else rule="soft"; fi
        while IFS= read -r e; do
          [ -n "$e" ] || continue
          NEXT["$dep"]+="${e%%|*}|$rule"$'\n'
        done <<< "${CUR[$p]:-}"
      done
    done
    for p in "${!SEEN[@]}"; do
      a="$(printf '%s\n' "${CUR[$p]:-}" | sort -u)"
      b="$(printf '%s\n' "${NEXT[$p]:-}" | sort -u)"
      CUR["$p"]="$b"
      REASONS_FINAL["$p"]="$b"
      [ "$a" = "$b" ] || changed=1
    done
  done
fi

# --- JSON-вывод (--explain) ---
json_escape() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }

emit_explain() {
  local base_json="null" fb_json="null" out first p entries e f r rfirst
  [ -n "$BASE_SHA" ] && base_json="\"$(json_escape "$BASE_SHA")\""
  [ -n "$FULL_REASON" ] && fb_json="\"$(json_escape "$FULL_REASON")\""
  out="{\"base\": $base_json, \"fallback\": $fb_json, \"projects\": ["
  first=1
  for p in "${ALL_PROJECTS[@]}"; do
    # --projects расширяет набор до всех .csproj; по умолчанию — только *.Tests.csproj
    if [ "$MODE_PROJECTS" = 0 ]; then
      case "$p" in *.Tests.csproj) : ;; *) continue ;; esac
    fi
    { [ -n "$FULL_REASON" ] || [ -n "${SEEN[$p]:-}" ]; } || continue
    [ "$first" = 1 ] || out+=", "
    first=0
    out+="{\"path\": \"$(json_escape "$p")\", \"reasons\": ["
    entries="${REASONS_FINAL[$p]:-}"
    if [ -n "$FULL_REASON" ]; then
      while IFS= read -r f; do
        [ -n "$f" ] && entries+=$'\n'"$f|fallback-all"
      done <<< "$FALLBACK_FILES"
      entries="$(printf '%s\n' "$entries" | sort -u)"
    fi
    rfirst=1
    while IFS= read -r e; do
      [ -n "$e" ] || continue
      f="${e%%|*}"; r="${e##*|}"
      [ "$rfirst" = 1 ] || out+=", "
      rfirst=0
      out+="{\"file\": \"$(json_escape "$f")\", \"rule\": \"$r\"}"
    done <<< "$entries"
    out+="]}"
  done
  out+="]}"
  printf '%s\n' "$out"
}

if [ "$EXPLAIN" = 1 ]; then
  emit_explain
  exit 0
fi

# --- вывод: только *.Tests.csproj (или все .csproj с --projects) ---
{
  for p in "${ALL_PROJECTS[@]}"; do
    if [ "$MODE_PROJECTS" = 0 ]; then
      case "$p" in *.Tests.csproj) : ;; *) continue ;; esac
    fi
    if [ -n "$FULL_REASON" ] || [ -n "${SEEN[$p]:-}" ]; then echo "$p"; fi
  done
} | sort -u
