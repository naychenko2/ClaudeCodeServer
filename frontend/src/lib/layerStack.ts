// Стек слоёв оверлеев для Esc (каркас Г, primitives.md: «Esc закрывает слои по одному
// сверху вниз»). Модуль чистый: только данные и операции стека, без DOM — обработчик
// клавиатуры вешает сам слой (MobileSheet), в capture-фазе на document, чтобы сработать
// раньше bubble-обработчиков нижних слоёв (Modal и др.), и по снятию верхнего гасит
// событие (stopPropagation), чтобы одно нажатие закрыло ровно один слой.

interface LayerEntry {
  id: string;
  onClose: () => void;
}

const stack: LayerEntry[] = [];

// Повторное открытие слоя с тем же id не дублирует запись: слой поднимается на вершину.
export function pushLayer(id: string, onClose: () => void): void {
  const existing = stack.findIndex(e => e.id === id);
  if (existing >= 0) stack.splice(existing, 1);
  stack.push({ id, onClose });
}

// Снятие по id: закрываемый слой не трогает соседей, отсутствие записи — не ошибка
// (размонтирование без закрытия чистит стек без исключений).
export function releaseLayer(id: string): void {
  const i = stack.findIndex(e => e.id === id);
  if (i >= 0) stack.splice(i, 1);
}

export function getLayerDepth(): number {
  return stack.length;
}

// Esc адресуется только верхнему слою: если верхний — не владелец вызова, событие
// не гасится (false), и остаётся нижним слоям и прочим обработчикам.
export function handleEscapeTop(
  e: { key: string; defaultPrevented: boolean; preventDefault: () => void },
  ownerId: string,
): boolean {
  if (e.key !== 'Escape' || e.defaultPrevented) return false;
  const top = stack[stack.length - 1];
  if (!top || top.id !== ownerId) return false;
  e.preventDefault();
  stack.splice(stack.length - 1, 1);
  top.onClose();
  return true;
}
