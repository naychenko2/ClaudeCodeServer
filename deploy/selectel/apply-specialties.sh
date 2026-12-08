#!/usr/bin/env bash
# Р35: наложение набора специальностей из specialties.rr.json на текущий слой стенда.
#
# Семантика наложения (запись специальности в слое заменяет шаблон ЦЕЛИКОМ):
#   promptSections и defaultBindings — из specialties.rr.json;
#   access/tools/disallowedTools/defaultTier и ячейки tierStrong/Medium/Weak —
#     из ТЕКУЩЕЙ записи слоя стенда, а если записи нет — из эффективного шаблона
#     каталога (GET /api/specialties); иначе дефолт продукта (full, без ограничений);
#   presets и defaultSpecialty текущего слоя сохраняются как есть (у стенда свои).
#
# Зависимости: curl, jq, python3.

set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

BASE_URL="${BASE_URL:-http://127.0.0.1:5000}"
CCS_USER="${CCS_USER:-admin}"
CCS_PASS="${CCS_PASS:-}"
CCS_TOKEN="${CCS_TOKEN:-}"
HOST_OVERRIDE="${HOST_OVERRIDE:-}"
DRY_RUN=0

case "${1:-}" in
  "") ;;
  --dry-run) DRY_RUN=1 ;;
  *) echo "Неизвестный аргумент: $1; используй --dry-run" >&2; exit 2 ;;
esac

command -v jq >/dev/null || { echo "Нужен jq" >&2; exit 2; }
command -v python3 >/dev/null || { echo "Нужен python3" >&2; exit 2; }
[ -f specialties.rr.json ] || { echo "Нет specialties.rr.json рядом со скриптом" >&2; exit 2; }

curl_opts=(-sS -H 'Content-Type: application/json')
[ -n "$HOST_OVERRIDE" ] && curl_opts+=(-H "Host: $HOST_OVERRIDE")

# --- Аутентификация: готовый токен или логин по паре имя/пароль ---
if [ -z "$CCS_TOKEN" ]; then
  [ -n "$CCS_PASS" ] || { echo "Задай CCS_TOKEN или CCS_USER/CCS_PASS" >&2; exit 2; }
  resp=$(curl "${curl_opts[@]}" -X POST \
    -d "{\"username\":\"$CCS_USER\",\"password\":\"$CCS_PASS\"}" \
    "$BASE_URL/api/auth/login") || { echo "Вход не удался: нет связи с $BASE_URL" >&2; exit 1; }
  CCS_TOKEN=$(jq -r '.token // empty' <<<"$resp")
  [ -n "$CCS_TOKEN" ] && [ "$CCS_TOKEN" != "null" ] \
    || { echo "Вход не удался: ${resp:0:200}" >&2; exit 1; }
fi
auth=(-H "Authorization: Bearer $CCS_TOKEN")

# --- GET текущего состояния стенда ---
settings=$(curl "${curl_opts[@]}" "${auth[@]}" "$BASE_URL/api/specialties/settings") \
  || { echo "GET settings не удался" >&2; exit 1; }
jq -e '.version' >/dev/null 2>&1 <<<"$settings" \
  || { echo "GET settings вернул не тот ответ: ${settings:0:200}" >&2; exit 1; }
catalog=$(curl "${curl_opts[@]}" "${auth[@]}" "$BASE_URL/api/specialties") \
  || { echo "GET /api/specialties не удался" >&2; exit 1; }

# --- Наложение и дифф: python3 (на ВМ есть 3.11, стандартная библиотека) ---
# Контракт вывода: stdout — ровно JSON нового слоя (один документ), дифф — в stderr.
out=$(python3 - "$settings" "$catalog" <<'PYEOF'
import json, sys

settings = json.loads(sys.argv[1])
catalog = json.loads(sys.argv[2])
overlay = json.load(open("specialties.rr.json", encoding="utf-8"))["specialties"]
cur = settings["global"]["specialties"]

def rights_for(key):
    # Права и матрицы: текущая запись слоя, иначе эффективный шаблон каталога,
    # иначе дефолт продукта (full, без ограничений).
    rec = cur.get(key)
    if rec is not None:
        return rec
    tmpl = next((e["template"] for e in catalog
                 if e["key"] == key and e.get("template")), None)
    return tmpl or {"access": "full", "tools": None, "disallowedTools": None}

new_specialties = dict(cur)
for key, rec in overlay.items():
    r = rights_for(key)
    new_specialties[key] = {
        "access": r.get("access") or "full",
        "tools": r.get("tools"),
        "disallowedTools": r.get("disallowedTools"),
        "defaultTier": r.get("defaultTier"),
        "tierStrong": r.get("tierStrong"),
        "tierMedium": r.get("tierMedium"),
        "tierWeak": r.get("tierWeak"),
        "promptSections": rec.get("promptSections"),
        "defaultBindings": rec.get("defaultBindings"),
    }

# Дифф: только promptSections/defaultBindings; defaultSpecialty набором не задан.
print("=== Набор: %d специальностей; права и матрицы — из текущего слоя, без изменений ===" % len(overlay),
      file=sys.stderr)
for key in sorted(overlay):
    old = cur.get(key)
    old_ps = old.get("promptSections") if old else None
    old_db = old.get("defaultBindings") if old else None
    ps = overlay[key].get("promptSections")
    db = overlay[key].get("defaultBindings")
    def n(x):
        return "%d секций" % len(x) if x else "не заданы"
    def m(x):
        return "%d умений" % len(x) if x else "не заданы"
    print("• %s: promptSections %s (было: %s), defaultBindings %s (было: %s)" % (
        key, n(ps), n(old_ps), m(db), m(old_db)), file=sys.stderr)
print("=== defaultSpecialty: не задан набором, остаётся как в текущем слое ===",
      file=sys.stderr)
print(json.dumps({
    "specialties": new_specialties,
    "defaultSpecialty": settings["global"].get("defaultSpecialty"),
    "presets": settings["global"].get("presets") or [],
}, ensure_ascii=False))
PYEOF
) || { echo "Ошибка python3-наложения" >&2; exit 1; }

# stdout python — ровно JSON слоя; дифф ушёл в stderr на терминал.
layer="$out"

# Гейт перед PUT: слой обязан парситься jq и нести три ключа слоя
# (specialties/defaultSpecialty/presets) — иначе PUT уйдёт мусором.
jq -e 'has("specialties") and has("defaultSpecialty") and has("presets")' >/dev/null <<<"$layer" \
  || { echo "Слой не валиден (jq): ${layer:0:200}" >&2; exit 1; }

# --- PUT обновлённого слоя (если не dry-run) ---
if [ "$DRY_RUN" -eq 1 ]; then
  echo "=== --dry-run: слой не записан; запись требует роль admin ==="
  exit 0
fi

tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
printf '%s' "$layer" > "$tmp"
err=$(mktemp)
trap 'rm -f "$tmp" "$err"' EXIT
http_code=$(curl "${curl_opts[@]}" "${auth[@]}" -w '%{http_code}' -o "$err" \
  -X PUT --data-binary @"$tmp" \
  "$BASE_URL/api/specialties/settings/global")
if [ "$http_code" != "200" ]; then
  echo "PUT вернул ${http_code}: $(head -c 400 "$err")" >&2
  exit 1
fi
echo "=== PUT 200: слой обновлён (записей специальностей: $(jq '.specialties | length' <<<"$layer")) ==="
