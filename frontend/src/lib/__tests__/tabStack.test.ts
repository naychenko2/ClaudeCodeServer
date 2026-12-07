import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  TAB_STACK_STORAGE_KEY, HIDE_TABBAR,
  readTabStack, writeTabStack, pushTabRoute, popTabRoute, resetTabStack, shouldHideTabbar,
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

  it('повторный тап по активному ведёт к корню — стек таба чистится', () => {
    pushTabRoute('more', '#/notes');
    resetTabStack('more');
    expect(readTabStack('more')).toEqual([]);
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

  it('прочие разделы хаба — таббар есть', () => {
    expect(shouldHideTabbar('#/projects')).toBe(false);
    expect(shouldHideTabbar('#/more')).toBe(false);
    expect(shouldHideTabbar('#/calendar')).toBe(false);
  });

  it('каждый маршрут HIDE_TABBAR — hash-префикс со слэшами по краям', () => {
    for (const p of HIDE_TABBAR) expect(p.startsWith('#/') && p.endsWith('/')).toBe(true);
  });
});
