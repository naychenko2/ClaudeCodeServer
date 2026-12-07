#!/usr/bin/env bash
# Фикстура QA-приёмки «Гигиены диска»: git-репо с тремя worktree-кандидатами.
# Идемпотентна: пересоздаёт деревья с нуля (чистка в прогонах их сносит).
set -euo pipefail
D=/tmp/ccs-hygiene-qa-fixture
DATA=/tmp/ccs-hygiene-qa-data/data
REPO="$D/qa-repo"

rm -rf "$D/qa-trees"
mkdir -p "$D/qa-trees"

# Репозиторий — с нуля, если его нет (базовый коммит с фиксированной датой:
# простой дерева меряется и по времени последнего коммита)
if [ ! -d "$REPO/.git" ]; then
  mkdir -p "$REPO"
  git -C "$REPO" init -q -b main
  echo demo > "$REPO/README.md"
  git -C "$REPO" add README.md
  GIT_AUTHOR_DATE="2026-11-20T10:00:00" GIT_COMMITTER_DATE="2026-11-20T10:00:00" \
    git -C "$REPO" -c user.name=QA -c user.email=qa@local commit -q -m "init"
fi

git -C "$REPO" worktree prune
git -C "$REPO" branch -D feature/artifacts feature/busy feature/merged feature/dangling 2>/dev/null || true

mk() { # mk <имя> <файл> <коммит-сообщение>
  git -C "$REPO" worktree add -q -b "feature/$1" "$D/qa-trees/$1"
  echo "$2" > "$D/qa-trees/$1/file.txt"
  git -C "$D/qa-trees/$1" add file.txt
  GIT_AUTHOR_DATE="2026-11-20T10:30:00" GIT_COMMITTER_DATE="2026-11-20T10:30:00" \
    git -C "$D/qa-trees/$1" -c user.name=QA -c user.email=qa@local commit -q -m "$3"
}

# 1) артефакты + sparse 60 ГБ → кандидат CleanArtifacts, объём кандидатов ≥ 50 ГБ
mk artifacts c1 "артефакты"
mkdir -p "$D/qa-trees/artifacts/backend/Demo/bin" "$D/qa-trees/artifacts/backend/Demo/obj" \
         "$D/qa-trees/artifacts/frontend/dist" "$D/qa-trees/artifacts/frontend/node_modules/m"
head -c 104857600 /dev/urandom > "$D/qa-trees/artifacts/backend/Demo/bin/a.bin"
echo d > "$D/qa-trees/artifacts/frontend/dist/index.html"
echo n > "$D/qa-trees/artifacts/frontend/node_modules/m/x.js"
truncate -s 60G "$D/qa-trees/artifacts/sparse.bin"

# 2) занятое дерево → кандидат CleanArtifacts, который между планом и чисткой «занят»
mk busy c2 "занятое"
mkdir -p "$D/qa-trees/busy/backend/Demo/bin"
head -c 1048576 /dev/urandom > "$D/qa-trees/busy/backend/Demo/bin/b.bin"

# 3) влитое чистое дерево → кандидат RemoveWorktree.
# main сбрасываем на базовый коммит: иначе merge из прошлого прогона сделает
# «Already up to date», и дерево не будет кандидатом на снос.
BASE_COMMIT=$(git -C "$REPO" rev-list --max-parents=0 HEAD)
git -C "$REPO" checkout -q main
git -C "$REPO" reset -q --hard "$BASE_COMMIT"
mk merged c3 "влитое"
# Дата коммита merge тоже фиксирована: «простой» дерева меряется по более позднему
# из mtime активности и времени последнего коммита репозитория — свежий merge
# обнулил бы простой и дерево стало бы «правки моложе порога» (не кандидат).
GIT_AUTHOR_DATE="2026-11-20T11:05:00" GIT_COMMITTER_DATE="2026-11-20T11:05:00" \
  git -C "$REPO" merge -q --no-ff feature/merged -m "merge c3"

# Висячая запись (каталог удалён, запись в git осталась) — категория 4
git -C "$REPO" worktree add -q -b feature/dangling "$D/qa-trees/dangling" || true
rm -rf "$D/qa-trees/dangling"

# Старый mtime всем деревьям: простой > IdleHours (1 ч на стенде)
find "$D/qa-trees" "$REPO" -exec touch -d "2026-11-20 12:00" {} + 2>/dev/null || true

# Каталоги-скелет и сирота в базе worktrees (категории 6 и 10)
BASE="$DATA/homes/admin/.worktrees/qa-hygiene-demo"
rm -rf "$BASE/qa-empty-skeleton" "$BASE/qa-orphan"
mkdir -p "$BASE/qa-empty-skeleton" "$BASE/qa-orphan"
echo o > "$BASE/qa-orphan/orphan.txt"

# Пути наблюдения (категории 12 и 13) — объём без действий
mkdir -p "$D/observe-tools" "$D/observe-foreign"
head -c 5242880 /dev/urandom > "$D/observe-tools/cache.bin"
head -c 1048576 /dev/urandom > "$D/observe-foreign/foreign.bin"

echo "фикстура готова: $(git -C "$REPO" worktree list | wc -l) записей worktree"
