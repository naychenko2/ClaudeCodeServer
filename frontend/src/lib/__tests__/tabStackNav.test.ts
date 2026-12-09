import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { TAB_STACK_STORAGE_KEY, readTabStack, writeTabStack } from '../tabStack';
import { tabKeyOf, hubTabOfSnapshot, stackDestForTab, syncTabStackFromHash } from '../tabStackNav';

// Мок sessionStorage: прогон в node (vitest.config — environment node)
function makeStorage(): Storage {
  const m = new Map<string, string>();
  return {
    getLength: () => m.size,
    key: () => null,
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => { m.set(k, v); },
    removeItem: (k) => { m.delete(k); },
  } as Storage;
}

beforeEach(() => { vi.stubGlobal('sessionStorage', makeStorage()); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('tabKeyOf — таб стека для значения хаб-вкладки', () => {
  it('прямые табы и зона проектов (стек для проектов не ведём)', () => {
    expect(tabKeyOf('chats')).toBe('chats');
    expect(tabKeyOf('projects')).toBe('projects');
    expect(tabKeyOf('wall')).toBe('projects');
    expect(tabKeyOf('calendar')).toBe('tasks');
  });

  it('«Ещё»-группа и модули — more; specialties/notifications — вне стека', () => {
    expect(tabKeyOf('more')).toBe('more');
    expect(tabKeyOf('subsystem:notes')).toBe('more');
    expect(tabKeyOf('subsystem:spend')).toBe('more');
    expect(tabKeyOf('personas')).toBe('more');
    expect(tabKeyOf('module:x')).toBe('more');
    expect(tabKeyOf('specialties')).toBeNull();
    expect(tabKeyOf('notifications')).toBeNull();
  });
});

describe('hubTabOfSnapshot — значение вкладки от снимка', () => {
  it('экраны «Ещё»-группы несут свои значения вкладки', () => {
    expect(hubTabOfSnapshot({ screen: 'notes', note: 'n1' })).toBe('subsystem:notes');
    expect(hubTabOfSnapshot({ screen: 'spend' })).toBe('subsystem:spend');
    expect(hubTabOfSnapshot({ screen: 'module', moduleId: 'm1' })).toBe('module:m1');
    expect(hubTabOfSnapshot({ screen: 'chats', chatId: 'a' })).toBe('chats');
    expect(hubTabOfSnapshot({ screen: 'personas', persona: 'p1' })).toBe('personas');
  });
});

describe('stackDestForTab — навигация по стеку', () => {
  it('повторный тап — reset к основанию, dest = основание', () => {
    writeTabStack('more', ['#/more', '#/notes', '#/notes/x']);
    const r = stackDestForTab('subsystem:notes', 'subsystem:notes', true);
    expect(readTabStack('more')).toEqual(['#/more']);
    expect(r?.dest).toEqual({ screen: 'more' });
    expect(r?.tab).toBe('more');
  });

  it('возврат на таб — открывает вершину стека', () => {
    writeTabStack('chats', ['#/chats', '#/chats/a']);
    const r = stackDestForTab('chats', 'projects', false);
    expect(r?.dest).toEqual({ screen: 'chats', chatId: 'a' });
    expect(r?.tab).toBe('chats');
  });

  it('вершина — корень таба или пустой стек — null: dest по-старому', () => {
    writeTabStack('chats', ['#/chats']);
    expect(stackDestForTab('chats', 'projects', false)).toBeNull();
    writeTabStack('chats', []);
    expect(stackDestForTab('chats', 'projects', false)).toBeNull();
  });

  it('projects и specialties — стек не участвует', () => {
    expect(stackDestForTab('projects', 'chats', true)).toBeNull();
    expect(stackDestForTab('specialties', 'more', true)).toBeNull();
  });

  // Регрессия b4033d4a: «Заметки», «Персоны», «Расход» — РАЗНЫЕ разделы одного таба
  // «Ещё», и стек не вправе подменять выбранный раздел вершиной чужого. Иначе тап
  // «Персоны» из «Заметок» открывал «Заметки», а тап по табу «Ещё» — оставлял на них.
  it('тап «Персоны» из «Заметок» ведёт в «Персоны», а не на вершину стека «Заметок»', () => {
    writeTabStack('more', ['#/notes']);
    expect(stackDestForTab('personas', 'subsystem:notes', false)).toBeNull();
  });

  it('повторный тап по табу «Ещё» из «Заметок» открывает экран «Ещё»', () => {
    writeTabStack('more', ['#/more', '#/notes']);
    // toRoot: стек к основанию, основание — корень группы: dest «Ещё», а не «Заметки»
    expect(stackDestForTab('more', 'subsystem:notes', true))
      .toEqual({ dest: { screen: 'more' }, tab: 'more' });
    expect(readTabStack('more')).toEqual(['#/more']);
    // Конец полного перехода: caller открыл «Ещё», зеркало глубину не возвращает.
    syncTabStackFromHash('#/more');
    expect(readTabStack('more')).toEqual(['#/more']);
  });

  it('возврат на таб «Ещё» с другого таба открывает вершину стека группы', () => {
    writeTabStack('more', ['#/more', '#/personas', '#/personas/p1']);
    const r = stackDestForTab('more', 'chats', false);
    expect(r?.dest).toEqual({ screen: 'personas', persona: 'p1', personaView: undefined });
    expect(r?.tab).toBe('personas');
  });

  // Регресс вердикта 13f684b8 (side-effect): тап по табу «Ещё» с ЧУЖОГО таба — это
  // возврат на таб группы, а не вход в раздел; вершина группы обязана приниматься.
  it('регресс: «Заметки» → «Чаты» → таб «Ещё» возвращает на «Заметки»', () => {
    // человек в «Заметках»: зеркало записало глубину группы
    writeTabStack('more', ['#/more']);
    syncTabStackFromHash('#/notes');
    expect(readTabStack('more')).toEqual(['#/more', '#/notes']);
    // ушёл в «Чаты» — стек «Ещё» сохранён (адрес чужого таба его не трогает)
    syncTabStackFromHash('#/chats');
    expect(readTabStack('more')).toEqual(['#/more', '#/notes']);
    // тап по табу «Ещё»: hubTab уже «Чаты», стек группы открывает прежний экран
    const r = stackDestForTab('more', 'chats', false);
    expect(r?.dest).toEqual({ screen: 'notes', note: undefined });
    expect(r?.tab).toBe('subsystem:notes');
    // переход по stack.dest глубину группы не теряет
    syncTabStackFromHash('#/notes');
    expect(readTabStack('more')).toEqual(['#/more', '#/notes']);
  });

  it('тап по табу «Ещё» изнутри группы вершину не подставляет', () => {
    writeTabStack('more', ['#/more', '#/notes']);
    expect(stackDestForTab('more', 'subsystem:notes', false)).toBeNull();
  });
});

// Ф3д: зеркало по адресу — таб определяется hash, а не текущим разделом. Так адрес
// нового раздела не попадает в стек покинутого, а браузерный «назад» снимает верх.
describe('syncTabStackFromHash — зеркало стека по адресу', () => {
  it('открытие чата пишет глубину в стек своего таба', () => {
    writeTabStack('chats', ['#/chats']);
    syncTabStackFromHash('#/chats/a');
    expect(readTabStack('chats')).toEqual(['#/chats', '#/chats/a']);
  });

  it('уход на чужой таб не пишет адрес в покинутый стек (гонка смены таба)', () => {
    writeTabStack('chats', ['#/chats', '#/chats/a']);
    // Событие navReplace пришло ДО перерисовки: текущий раздел ещё «Чаты», адрес — проекты
    syncTabStackFromHash('#/projects');
    expect(readTabStack('chats')).toEqual(['#/chats', '#/chats/a']);
  });

  it('раздел вне стека (Специальности, Уведомления) стек не трогает', () => {
    writeTabStack('more', ['#/more', '#/notes']);
    syncTabStackFromHash('#/specialties');
    syncTabStackFromHash('#/notifications');
    expect(readTabStack('more')).toEqual(['#/more', '#/notes']);
  });

  it('браузерный «назад» на уровень выше снимает вершину стека', () => {
    writeTabStack('more', ['#/more', '#/notes', '#/notes/x']);
    syncTabStackFromHash('#/notes');
    expect(readTabStack('more')).toEqual(['#/more', '#/notes']);
  });

  it('возврат на корень таба — reset к основанию', () => {
    writeTabStack('more', ['#/more', '#/notes', '#/notes/x']);
    syncTabStackFromHash('#/more');
    expect(readTabStack('more')).toEqual(['#/more']);
  });
});
