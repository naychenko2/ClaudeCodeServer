import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  TAB_STACK_STORAGE_KEY, HIDE_TABBAR, NEW_PROJECT_HASH, DOC_HASH_PREFIX, READER_HASH_PREFIX,
  IMAGE_HASH_PREFIX, MIDI_HASH_PREFIX, DIFF_HASH, COMMIT_HASH, INTRO_HASH, HANDS_FREE_HASH,
  readTabStack, writeTabStack, pushTabRoute, popTabRoute, resetTabStack, syncTabStack, shouldHideTabbar,
} from '../tabStack';

// Мок sessionStorage: прогон в node (vitest.config — environment node).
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

describe('стек таба: хранение по ключу таба', () => {
  beforeEach(() => { sessionStorage.removeItem(TAB_STACK_STORAGE_KEY); });

  it('стек таба сохраняется при смене таба', () => {
    pushTabRoute('chats', '#/chats/a');
    pushTabRoute('projects', '#/projects');
    expect(readTabStack('chats')).toEqual(['#/chats/a']);
    expect(readTabStack('projects')).toEqual(['#/projects']);
  });

  // Гонка «два таба подряд» (постановка Ф3): два read-modify-write подряд.
  // Мутация «общий ключ стека» (пишет все табы в один ключ) краснит ровно этот тест:
  // второй тап перезаписывает стек первого.
  it('два таба подряд — побеждает последний, стеки не теряются', () => {
    pushTabRoute('chats', '#/chats/a');
    pushTabRoute('projects', '#/projects');
    pushTabRoute('more', '#/home');
    expect(readTabStack('chats')).toEqual(['#/chats/a']);
    expect(readTabStack('projects')).toEqual(['#/projects']);
    expect(readTabStack('more')).toEqual(['#/home']);
  });

  it('повторный тап по активному ведёт к корню раздела — основание остаётся, глубины снимаются', () => {
    pushTabRoute('more', '#/notes');
    pushTabRoute('more', '#/notes/x');
    resetTabStack('more');
    expect(readTabStack('more')).toEqual(['#/notes']);
  });

  it('pushTabRoute не растит стек дублем подряд', () => {
    pushTabRoute('projects', '#/projects');
    pushTabRoute('projects', '#/projects');
    expect(readTabStack('projects')).toEqual(['#/projects']);
  });

  it('popTabRoute снимает верх и возвращает маршрут, пустой стек — null', () => {
    pushTabRoute('tasks', '#/calendar/board');
    pushTabRoute('tasks', '#/calendar');
    expect(popTabRoute('tasks')).toBe('#/calendar');
    expect(popTabRoute('tasks')).toBe('#/calendar/board');
    expect(popTabRoute('tasks')).toBeNull();
  });

  it('битый sessionStorage — пустой стек, исключений нет', () => {
    sessionStorage.setItem(TAB_STACK_STORAGE_KEY, '{oops');
    expect(readTabStack('chats')).toEqual([]);
    // И запись не бросает: свежий readAll → {} → перезапись чистым объектом
    pushTabRoute('chats', '#/chats/a');
    expect(readTabStack('chats')).toEqual(['#/chats/a']);
  });

  it('не-объект в хранилище — как отсутствие данных', () => {
    sessionStorage.setItem(TAB_STACK_STORAGE_KEY, '[1,2]');
    expect(readTabStack('chats')).toEqual([]);
  });
});

describe('правило «таббара нет» (HIDE_TABBAR)', () => {
  it('в чате таббара нет', () => {
    expect(shouldHideTabbar('#/chats/abc-123')).toBe(true);
  });

  it('список чатов — раздел с таббаром', () => {
    expect(shouldHideTabbar('#/chats')).toBe(false);
  });

  // Х6 (инвариант Ф3): таббара нет в редакторе заметки — экран отдан целиком
  it('в редакторе заметки таббара нет', () => {
    expect(shouldHideTabbar('#/notes/abc-123')).toBe(true);
  });

  it('список заметок — раздел с таббаром', () => {
    expect(shouldHideTabbar('#/notes')).toBe(false);
  });

  it('прочие разделы хаба — таббар есть', () => {
    expect(shouldHideTabbar('#/projects')).toBe(false);
    expect(shouldHideTabbar('#/more')).toBe(false);
    expect(shouldHideTabbar('#/calendar')).toBe(false);
  });

  // В3 (screens-onboarding.md «Новый проект»): экран создания проекта — без таббара,
  // список проектов — раздел с таббаром. Маршрут точный, parseHash его не разбирает.
  it('новый проект — экран без таббара, список проектов — раздел', () => {
    expect(shouldHideTabbar(NEW_PROJECT_HASH)).toBe(true);
    expect(shouldHideTabbar('#/projects')).toBe(false);
  });

  it('каждый маршрут HIDE_TABBAR — hash-префикс: начинается с «#/», с трейлинг-слэшем или точный', () => {
    // Точные маршруты (без подпутей): В3 — новый проект, П5 — дифф и коммит, В2 — знакомство, Ч7 — разговор без рук
    const exact = new Set([NEW_PROJECT_HASH, DIFF_HASH, COMMIT_HASH, INTRO_HASH, HANDS_FREE_HASH]);
    for (const p of HIDE_TABBAR) {
      expect(p.startsWith('#/')).toBe(true);
      // Трейлинг-слэш нужен префиксным маршрутам с подпутями (#/chats/{id});
      // у точных подпутей нет — слэш не требуется
      if (!exact.has(p)) expect(p.endsWith('/')).toBe(true);
    }
  });
});

// П5 (screens-project.md «Дифф файла» и «Коммит»): дифф и коммит — экраны без таббара
// (инвариант Ф3). Маршруты точные (#/diff, #/commit), parseHash их не разбирает.
describe('дифф и коммит (П5): таббар скрыт', () => {
  it('маршрут диффа — экран без таббара', () => {
    expect(shouldHideTabbar(DIFF_HASH)).toBe(true);
    expect(shouldHideTabbar('#/diff')).toBe(true);
  });

  it('маршрут коммита — экран без таббара', () => {
    expect(shouldHideTabbar(COMMIT_HASH)).toBe(true);
    expect(shouldHideTabbar('#/commit')).toBe(true);
  });

  it('проект с открытой панелью «Изменения» — раздел с таббаром', () => {
    expect(shouldHideTabbar('#/project/p1')).toBe(false);
  });
});

// В2 (screens-onboarding.md «Знакомство»): экран знакомства — overlay без таббара.
// Маршрут точный (#/intro), parseHash его не разбирает. Мутация «убрать INTRO_HASH
// из HIDE_TABBAR» краснит этот тест.
describe('знакомство (В2): таббар скрыт', () => {
  it('маршрут знакомства — экран без таббара', () => {
    expect(shouldHideTabbar(INTRO_HASH)).toBe(true);
    expect(shouldHideTabbar('#/intro')).toBe(true);
  });

  it('корень «Чатов» — раздел с таббаром', () => {
    expect(shouldHideTabbar('#/chats')).toBe(false);
  });
});

// Ф3д: зеркало стека по nav-событию — App-слушатель зовёт syncTabStack на каждый
// navPush/navReplace (страницы продолжают писать nav-снимки как раньше).
describe('syncTabStack — зеркало стека по nav-событию', () => {
  beforeEach(() => { sessionStorage.removeItem(TAB_STACK_STORAGE_KEY); });

  it('вершина стека == hash — стек уже актуален', () => {
    pushTabRoute('chats', '#/chats/a');
    syncTabStack('chats', '#/chats/a', '#/chats');
    expect(readTabStack('chats')).toEqual(['#/chats/a']);
  });

  it('hash == корень таба — reset к основанию [stack[0]]', () => {
    pushTabRoute('chats', '#/chats/a');
    pushTabRoute('chats', '#/chats/b');
    syncTabStack('chats', '#/chats', '#/chats');
    expect(readTabStack('chats')).toEqual(['#/chats/a']);
  });

  it('hash == корень таба при стеке [корень] — основание сохраняется', () => {
    pushTabRoute('chats', '#/chats');
    pushTabRoute('chats', '#/chats/a');
    syncTabStack('chats', '#/chats', '#/chats');
    expect(readTabStack('chats')).toEqual(['#/chats']);
  });

  it('hash == предпоследний — навигация вверх: pop вершины', () => {
    pushTabRoute('more', '#/more');
    pushTabRoute('more', '#/notes');
    pushTabRoute('more', '#/notes/x');
    syncTabStack('more', '#/notes', '#/more');
    expect(readTabStack('more')).toEqual(['#/more', '#/notes']);
  });

  it('новый маршрут вглубь — push', () => {
    pushTabRoute('more', '#/more');
    pushTabRoute('more', '#/notes');
    syncTabStack('more', '#/notes/x', '#/more');
    expect(readTabStack('more')).toEqual(['#/more', '#/notes', '#/notes/x']);
  });
});

// П4 (screens-project.md «Просмотр файла»): файл открывается экраном без таббара
// (решение Андрея), маршрут #/project/{id}/file/{path} — не префикс, а сегмент.
describe('просмотр файла (П4): таббар скрыт', () => {
  it('маршрут файла — экран без таббара', () => {
    expect(shouldHideTabbar('#/project/p1/file/docs/a.md')).toBe(true);
    expect(shouldHideTabbar('#/project/p1/file/check.mjs')).toBe(true);
  });

  it('проект без открытого файла — раздел с таббаром', () => {
    expect(shouldHideTabbar('#/project/p1')).toBe(false);
    expect(shouldHideTabbar('#/project/p1/task/t1')).toBe(false);
  });
});

// Чат проекта (screens-chat.md «Чат проекта»): адрес #/project/{id}/chat/{chatId} —
// сегмент в середине маршрута. Мутация «убрать CHAT_HASH_SEGMENT из shouldHideTabbar»
// краснит этот тест.
describe('чат проекта: таббар скрыт', () => {
  it('чат внутри проекта — экран без таббара', () => {
    expect(shouldHideTabbar('#/project/p1/chat/c1')).toBe(true);
    expect(shouldHideTabbar('#/project/p1/chat/8fc6f5af-f6c7-466b-9a17-52db02e9428c')).toBe(true);
  });

  it('проект без чата и другие его экраны — раздел с таббаром', () => {
    expect(shouldHideTabbar('#/project/p1')).toBe(false);
    expect(shouldHideTabbar('#/project/p1/task/t1')).toBe(false);
    expect(shouldHideTabbar('#/project/p1/board')).toBe(false);
    expect(shouldHideTabbar('#/project/p1/feature/f1')).toBe(false);
  });

  it('глобальный чат и список чатов — прежнее поведение', () => {
    expect(shouldHideTabbar('#/chats/abc')).toBe(true);
    expect(shouldHideTabbar('#/chats')).toBe(false);
  });
});

// П6 (screens-project.md «Документ» и «Ридер»): документ и ридер — экраны без
// таббара (инвариант Ф3). Адрес несёт ключ экрана: путь документа (encodeURIComponent)
// и URL статьи. Мутация «убрать маршрут из HIDE_TABBAR» краснит этот тест.
describe('документ и ридер (П6): таббар скрыт', () => {
  it('открытый документ — экран без таббара', () => {
    expect(shouldHideTabbar(`${DOC_HASH_PREFIX}${encodeURIComponent('docs/architecture/llm-providers.md')}`)).toBe(true);
    expect(shouldHideTabbar(`${DOC_HASH_PREFIX}README.md`)).toBe(true);
  });

  it('открытая статья ридера — экран без таббара', () => {
    expect(shouldHideTabbar(`${READER_HASH_PREFIX}${encodeURIComponent('https://example.com/post')}`)).toBe(true);
  });

  it('без ключа экрана таббар есть: #/doc и #/reader — не маршруты экранов', () => {
    expect(shouldHideTabbar('#/doc')).toBe(false);
    expect(shouldHideTabbar('#/reader')).toBe(false);
    expect(shouldHideTabbar('#/project/p1')).toBe(false);
  });
});

// Ч6 (screens-chat.md «Картинка экраном» и «MIDI-редактор»): тап по картинке в ленте
// и MIDI-редактор — экраны без таббара. Адрес несёт ключ экрана (адрес картинки,
// имя MIDI-файла — encodeURIComponent). Мутация «убрать маршрут из HIDE_TABBAR»
// краснит этот тест.
describe('картинка и MIDI (Ч6): таббар скрыт', () => {
  it('открытая картинка — экран без таббара', () => {
    expect(shouldHideTabbar(`${IMAGE_HASH_PREFIX}${encodeURIComponent('https://cdn.example.com/a.png')}`)).toBe(true);
    expect(shouldHideTabbar(`${IMAGE_HASH_PREFIX}img-1`)).toBe(true);
  });

  it('открытый MIDI-редактор — экран без таббара', () => {
    expect(shouldHideTabbar(`${MIDI_HASH_PREFIX}${encodeURIComponent('мелодия.mid')}`)).toBe(true);
    expect(shouldHideTabbar(`${MIDI_HASH_PREFIX}song.mid`)).toBe(true);
  });

  it('без ключа экрана таббар есть: #/image и #/midi — не маршруты экранов', () => {
    expect(shouldHideTabbar('#/image')).toBe(false);
    expect(shouldHideTabbar('#/midi')).toBe(false);
    expect(shouldHideTabbar('#/chats')).toBe(false);
  });
});

// Ч7 (screens-chat.md «Разговор без рук»): разговор без рук — отдельный экран без
// таббара (решение Андрея). Маршрут точный (#/hands-free), parseHash его не разбирает.
// Мутация «убрать HANDS_FREE_HASH из HIDE_TABBAR» краснит этот тест.
describe('разговор без рук (Ч7): таббар скрыт', () => {
  it('маршрут разговора без рук — экран без таббара', () => {
    expect(shouldHideTabbar(HANDS_FREE_HASH)).toBe(true);
    expect(shouldHideTabbar('#/hands-free')).toBe(true);
  });

  it('чат и разделы — таббар по-своему: чат скрыт, список чатов — раздел', () => {
    expect(shouldHideTabbar('#/chats/abc')).toBe(true);
    expect(shouldHideTabbar('#/chats')).toBe(false);
  });
});
