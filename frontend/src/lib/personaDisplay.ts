// Единое отображение персоны: подпись (роль, имя или номер), две строки подписи
// и сборка номера в группе одинаковых ролей.
//
// Номер собирается ТОЛЬКО здесь: внешние компоненты не склеивают «№» сами, а берут
// готовое число из buildPersonaNumbers и передают его в personaLabel/personaTitleLines.
// Так все места (списки, шапки, чаты) показывают «Дизайнер №2» одинаково.
//
// Каноническое место для новой студии персон. Исторические personaLabel/
// personaTitleLines в lib/personas.ts остаются до перевода внешних точек: они
// про номер не знают.

export interface PersonaTitleSource {
  role?: string | null;
  name: string;
}

export interface PersonaNumberSource extends PersonaTitleSource {
  id: string;
  /** Стабильный ключ порядка внутри группы ролей; без него — id. */
  handle?: string | null;
}

const collator = new Intl.Collator('ru', { sensitivity: 'base', numeric: true });

function normalizeRole(role?: string | null): string {
  return (role ?? '').trim().replace(/\s+/g, ' ');
}

// Номер показывается со второго: «Дизайнер», «Дизайнер №2».
function numberSuffix(number?: number | null): string {
  return number && number > 1 ? ` №${number}` : '';
}

/**
 * Подпись в одну строку: роль главная, имя в скобках; без имени — номер роли.
 * «Дизайнер (Светлана)», «Дизайнер», «Дизайнер №2».
 */
export function personaLabel(p: PersonaTitleSource, number?: number | null): string {
  const role = normalizeRole(p.role);
  const name = p.name.trim();
  if (role) return name ? `${role} (${name})` : `${role}${numberSuffix(number)}`;
  // Без роли группы нет — номер не к чему относить.
  return name;
}

/**
 * Две строки подписи для мест с аватаром: роль сверху (главная), имя под ней.
 * Без имени номер остаётся в роли, второй строки нет.
 */
export function personaTitleLines(
  p: PersonaTitleSource,
  number?: number | null,
): { primary: string; secondary?: string } {
  const role = normalizeRole(p.role);
  const name = p.name.trim();
  if (role) return name ? { primary: role, secondary: name } : { primary: `${role}${numberSuffix(number)}` };
  return { primary: name };
}

/**
 * Карта id → номер внутри группы одинаковой роли.
 *
 * Группа — нормализованная роль без учёта регистра; персона без роли в группы
 * не попадает (её подпись — имя, номер ей не нужен). Порядок внутри группы
 * не зависит от позиции в списке: сначала handle, затем id — поэтому номера
 * не прыгают при сортировке и фильтрации.
 */
export function buildPersonaNumbers(
  personas: readonly PersonaNumberSource[],
): ReadonlyMap<string, number> {
  const groups = new Map<string, PersonaNumberSource[]>();
  for (const p of personas) {
    const role = normalizeRole(p.role);
    if (!role) continue;
    const key = role.toLowerCase();
    const list = groups.get(key);
    if (list) list.push(p);
    else groups.set(key, [p]);
  }

  const numbers = new Map<string, number>();
  for (const list of groups.values()) {
    list.sort(compareStable);
    list.forEach((p, i) => numbers.set(p.id, i + 1));
  }
  return numbers;
}

function stableKey(p: PersonaNumberSource): string {
  return (p.handle?.trim() || p.id).toLowerCase();
}

function compareStable(a: PersonaNumberSource, b: PersonaNumberSource): number {
  const byKey = collator.compare(stableKey(a), stableKey(b));
  return byKey !== 0 ? byKey : collator.compare(a.id, b.id);
}
