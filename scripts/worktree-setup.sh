#!/usr/bin/env bash
#
# worktree-setup.sh — подготовка свежего git worktree к разработке.
#
# Зачем: `frontend/node_modules` в worktree пустая — каталог в .gitignore,
# npm-зависимости лежат только в основном дереве. Node-экстрактор кодеграфа
# (frontend/scripts/codegraph-extractor.mjs) грузит `typescript` через
# createRequire и резолвит его вверх по дереву: без node_modules в worktree
# он не находит пакет, снапшот пуст, и CodeGraph.Tests падает
# (Frontend_AvatarMenu_References_SegmentedControl_Through_Index_Reexport).
#
# Что делает:
#   1. symlink `frontend/node_modules` -> node_modules основного дерева
#      (первая запись `git worktree list` — primary checkout). Идемпотентен:
#      существующий корректный symlink не трогает, реальную папку (npm ci в
#      worktree) не затирает.
#   2. пакеты из LOCAL_NPM_PACKAGES (cli) — свои зависимости: `npm ci` в самом
#      worktree. Общий каталог для них не годится: симлинк на node_modules
#      соседнего дерева с параллельным `npm ci` даёт гонку — тесты падают с
#      ERR_MODULE_NOT_FOUND на @microsoft/signalr (инцидент 26.11.2026).
#      Уже стоящий симлинк заменяется локальной установкой, реальная папка
#      не трогается.
#
# Использование: scripts/worktree-setup.sh [путь к worktree]
#   Без аргумента — текущий каталог. Путь к основному дереву не хардкодится:
#   берётся из `git worktree list`, поэтому скрипт переносим между машинами.

set -euo pipefail

WT="${1:-.}"
cd "$WT"
# Каталог нормализуем: ниже пути собираются как "$WT/..." уже изнутри него.
WT="$(pwd -P)"

# Пакеты вне frontend, которым нужны СВОИ зависимости в каждом worktree (см. шапку).
# Список явный: новая запись добавляется осознанно — обход всех package.json тянул бы
# mcp-dify, который собирается отдельно и в подготовке worktree не участвует.
LOCAL_NPM_PACKAGES=(cli)

# Основной (primary) worktree — первая запись `git worktree list --porcelain`.
# awk дочитывает вывод до конца и печатает только первую запись: без раннего
# exit git не получает SIGPIPE — под `set -o pipefail` он падал с 141 и ронял
# весь скрипт, symlink не создавался.
MAIN_TREE="$(git worktree list --porcelain | awk '/^worktree /{if (!seen) {print $2; seen=1}}')"

if [ -z "$MAIN_TREE" ]; then
  echo "ошибка: не определён основной worktree (git worktree list пуст)" >&2
  exit 1
fi

link_frontend_node_modules() {
  local src="$MAIN_TREE/frontend/node_modules" dst="$WT/frontend/node_modules"

  if [ ! -d "$src" ]; then
    echo "ошибка: $src не существует — сначала npm ci в основном дереве" >&2
    exit 1
  fi

  if [ -L "$dst" ]; then
    if [ "$(readlink "$dst")" = "$src" ]; then
      echo "ок: $dst -> $src (уже стоит)"
      return 0
    fi
    # Symlink на чужое — заменяем на основной путь.
    rm "$dst"
  elif [ -d "$dst" ]; then
    # Реальная папка: npm ci уже прогоняли в этом worktree — не затираем.
    echo "ок: $dst — реальная папка, symlink не ставим"
    return 0
  fi

  ln -s "$src" "$dst"
  echo "ок: $dst -> $src"
}

install_local_packages() {
  local pkg dir nm

  for pkg in "${LOCAL_NPM_PACKAGES[@]}"; do
    dir="$WT/$pkg"

    if [ ! -f "$dir/package.json" ]; then
      echo "ок: $pkg — пакета в этом дереве нет, пропуск"
      continue
    fi

    nm="$dir/node_modules"
    if [ -L "$nm" ]; then
      # Общий каталог под параллельным npm ci ломает прогоны — ставим своё.
      echo "заменяю симлинк $nm на локальную установку (общий каталог даёт гонку npm ci)"
      rm "$nm"
    elif [ -d "$nm" ]; then
      echo "ок: $nm — реальная папка, зависимости свои"
      continue
    fi

    if [ ! -f "$dir/package-lock.json" ]; then
      echo "ошибка: $dir/package-lock.json не найден — нечем ставить зависимости" >&2
      exit 1
    fi

    echo "ставлю зависимости: npm ci в $pkg"
    if ! ( cd "$dir" && npm ci --no-audit --no-fund ); then
      echo "ошибка: npm ci в $pkg не удался" >&2
      exit 1
    fi
    echo "ок: $nm — свои зависимости поставлены"
  done
}

link_frontend_node_modules
install_local_packages
