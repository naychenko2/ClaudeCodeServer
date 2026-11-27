// TextPicker — модульный тест общего picker'а (CLI-UI-3b).
// 18 пунктов на окне 8: ↑/↓ двигают выбор и видимое окно, ←/→ листают страницы,
// маркер «>» всегда видим и всегда на выбранном пункте, Enter отдаёт пункт ровно один
// раз, Esc и повторный Enter после закрытия ничего не возвращают.

import test from 'node:test';
import assert from 'node:assert/strict';
import { PICKER_MARK, PICKER_WINDOW, TextPicker } from '../src/terminal/text-picker.ts';

/** 18 пунктов вида «item 01»…«item 18» — ровно два с половиной окна по 8. */
const ITEMS = Array.from({ length: 18 }, (_, index) => `item ${String(index + 1).padStart(2, '0')}`);

/** Строки видимого окна и индекс выбранной строки в них. */
function marked(lines: string[]): { selectedIndex: number } {
  const selectedIndex = lines.findIndex((line) => line.startsWith(`${PICKER_MARK} `));
  return { selectedIndex };
}

test('picker: окно не шире 8 строк и начинается с первого пункта', () => {
  const picker = new TextPicker(ITEMS);
  assert.equal(picker.count, 18);
  const lines = picker.visibleLines();
  assert.equal(lines.length, PICKER_WINDOW);
  assert.ok(lines[0]!.startsWith(`${PICKER_MARK} item 01`), 'первый пункт не выбран и не помечен');
  assert.ok(lines[1]!.startsWith('  item 02'), 'невыбранный пункт не помечен отступом');
  assert.equal(marked(lines).selectedIndex, 0, 'маркер не на выбранном пункте');
});

test('picker: ↑/↓ двигают выбор; на концах списка не оборачиваются', () => {
  const picker = new TextPicker(ITEMS);
  picker.move(1);
  assert.equal(picker.selectedIndex, 1);
  const lines = picker.visibleLines();
  assert.equal(marked(lines).selectedIndex, 1, 'маркер не следовал за выбором');
  assert.ok(lines[1]!.startsWith(`${PICKER_MARK} item 02`), 'выбран не второй пункт');

  // Шаг за конец списка — не обход и не «частичный» сдвиг: выбор не меняется.
  picker.move(-2);
  assert.equal(picker.selectedIndex, 1);
  picker.move(1);
  assert.equal(picker.selectedIndex, 2);

  // Верхний край списка — не обход: движение вверх с первого не меняет выбор.
  for (let step = 0; step < 3; step += 1) picker.move(-1);
  assert.equal(picker.selectedIndex, 0);
});

test('picker: видимое окно следует за выбором и никогда не теряет маркер', () => {
  const picker = new TextPicker(ITEMS);
  for (let index = 0; index < ITEMS.length; index += 1) {
    // Доводим выбор до каждого индекса шагом вниз и проверяем окно на нём. Движение
    // ограничено числом шагов, а не условием по состоянию: сломанный move() даёт
    // красный assert, а не вечный цикл.
    for (let step = picker.selectedIndex; step < index; step += 1) picker.move(1);
    const lines = picker.visibleLines();
    assert.ok(lines.length <= PICKER_WINDOW, `окно шире ${PICKER_WINDOW} строк`);
    const { selectedIndex } = marked(lines);
    assert.ok(selectedIndex >= 0, `при выборе ${index} маркер не виден в окне`);
    assert.ok(
      lines[marked(lines).selectedIndex]!.startsWith(`${PICKER_MARK} ${ITEMS[index]}`),
      `при выборе ${index} маркер на другом пункте`,
    );
  }
  // Дошёл до конца списка — окно показывает последние 8, выбор на последнем пункте.
  assert.equal(picker.selectedIndex, 17);
  const lines = picker.visibleLines();
  assert.equal(lines[0], '  item 11');
  assert.ok(lines[7]!.startsWith(`${PICKER_MARK} item 18`), 'последний пункт не помечен');
});

test('picker: ←/→ листают страницы; окно подтягивается, за границей — последний пункт', () => {
  const picker = new TextPicker(ITEMS);
  picker.page(1);
  assert.equal(picker.selectedIndex, 8, '→ не перенес на следующую страницу');
  let lines = picker.visibleLines();
  // Окно подтянулось ровно настолько, чтобы выбор (item 09) вернулся в него:
  // item 02…item 09, маркер на последней строке окна.
  assert.ok(lines[0]!.startsWith('  item 02'), 'окно не подтянулось к выбору страницы');
  assert.ok(lines[7]!.startsWith(`${PICKER_MARK} item 09`), 'маркер не на выбранном пункте страницы');

  picker.page(1);
  assert.equal(picker.selectedIndex, 16, '→ не перенес на третью страницу');
  picker.page(1); // за списком — последний пункт
  assert.equal(picker.selectedIndex, 17);
  lines = picker.visibleLines();
  assert.ok(lines[7]!.startsWith(`${PICKER_MARK} item 18`), 'последний пункт не помечен');

  picker.page(-1);
  assert.equal(picker.selectedIndex, 9);
  picker.page(-2); // до начала списка
  assert.equal(picker.selectedIndex, 0);
  assert.equal(picker.windowStart(), 0, 'окно не вернулось к началу списка');
});

test('picker: Enter возвращает выбранный пункт ровно один раз; повторный Enter — null', () => {
  const picker = new TextPicker(ITEMS);
  picker.move(2);
  const first = picker.submit();
  assert.equal(first, 'item 03', 'Enter вернул не выбранный пункт');
  assert.equal(picker.isOpen, false, 'после Enter picker остался открыт');
  assert.equal(picker.submit(), null, 'повторный Enter вернул пункт второй раз');
  assert.equal(picker.selected, null, 'закрытый picker отдаёт выбранный пункт');
  // Клавиши закрытого picker'а ничего не меняют.
  picker.move(1);
  picker.page(1);
  assert.equal(picker.selectedIndex, 2);
});

test('picker: Esc закрывает без действия; поздний Enter после закрытия не принимается', () => {
  const picker = new TextPicker(ITEMS);
  picker.move(1);
  picker.close();
  assert.equal(picker.isOpen, false, 'Esc не закрыл picker');
  assert.equal(picker.submit(), null, 'поздний Enter после Esc вернул пункт');
  assert.equal(picker.selected, null);
});

test('picker: пустой список не открывается; render задаёт текст строки', () => {
  const empty = new TextPicker<string>([]);
  assert.equal(empty.isOpen, false, 'пустой список открыт');
  assert.equal(empty.submit(), null);
  assert.deepEqual(empty.visibleLines(), []);

  // render — как строить пункт: маркер остаётся маркером, текст — из render.
  const objects = [{ id: 'a' }, { id: 'b' }];
  const picker = new TextPicker(objects, { render: (item) => `id=${item.id}` });
  assert.deepEqual(picker.visibleLines(), ['> id=a', '  id=b']);
  assert.equal(picker.submit(), objects[0]);
});
