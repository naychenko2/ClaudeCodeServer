// Вид мобильного хаба «Чаты»: хранение выбора и группировка «По проектам».
// Чистые функции — окружение node, без DOM (localStorage подменяем картой).
//
// Мутации, которые обязаны краснить:
//  • «всегда возвращать list» в loadChatsHubView → «выбор переживает перезагрузку»;
//  • «сортировать проекты по порядку входа» → «проекты по алфавиту, внепроектные
//    последними»;
//  • «внутри группы по возрастанию даты» → «внутри по дате newest».

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHATS_HUB_VIEW_KEY, loadChatsHubView, persistChatsHubView, CHATS_HUB_VIEWS,
} from '../components/hubTabsModel';
import { groupChatsByProject, NO_PROJECT_GROUP_TITLE } from './chatGroups';
import type { Session } from '../types';

const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => store.clear(),
  });
});

const chat = (id: string, over: Partial<Session> = {}): Session => ({
  id, name: `Чат ${id}`, mode: 'auto', status: 'finished', messageCount: 1,
  createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T10:00:00Z', origin: 'manual',
  ...over,
} as Session);

describe('вид хаба: хранение выбора', () => {
  it('умолчание — «Список»', () => {
    expect(loadChatsHubView()).toBe('list');
  });

  it('сохранённый вид переживает перезагрузку', () => {
    persistChatsHubView('features');
    expect(loadChatsHubView()).toBe('features');
    expect(store.get(CHATS_HUB_VIEW_KEY)).toBe('features');
  });

  it('мусор в хранилище читается как «Список», а не роняет экран', () => {
    store.set(CHATS_HUB_VIEW_KEY, 'no-such-view');
    expect(loadChatsHubView()).toBe('list');
  });

  it('переключатель знает ровно три вида в порядке «список · по проектам · по фичам»', () => {
    expect(CHATS_HUB_VIEWS.map(v => v.key)).toEqual(['list', 'projects', 'features']);
    expect(CHATS_HUB_VIEWS.map(v => v.label)).toEqual(['Список', 'По проектам', 'По фичам']);
  });
});

describe('«По проектам»: группировка по имени проекта с wire', () => {
  it('проекты — по алфавиту, внепроектные — последней группой «Без проекта»', () => {
    const groups = groupChatsByProject([
      chat('d'), // вне проекта
      chat('c', { projectId: 'p2', projectName: 'Бета' }),
      chat('b', { projectId: 'p1', projectName: 'Альфа' }),
    ]);
    expect(groups.map(g => g.title)).toEqual(['Альфа', 'Бета', NO_PROJECT_GROUP_TITLE]);
    expect(groups.map(g => g.chats.map(c => c.id))).toEqual([['b'], ['c'], ['d']]);
  });

  it('два проекта с одинаковым названием остаются разными группами (ключ — projectId)', () => {
    const groups = groupChatsByProject([
      chat('a', { projectId: 'p1', projectName: 'Одно имя' }),
      chat('b', { projectId: 'p2', projectName: 'Одно имя' }),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups.map(g => g.key)).toEqual(['p1', 'p2']);
  });

  it('внутри группы — свежие сверху, закреплённый первым', () => {
    const groups = groupChatsByProject([
      chat('old', { projectId: 'p1', projectName: 'Альфа', updatedAt: '2026-11-01T10:00:00Z' }),
      chat('new', { projectId: 'p1', projectName: 'Альфа', updatedAt: '2026-12-05T10:00:00Z' }),
      chat('pin', { projectId: 'p1', projectName: 'Альфа', isPinned: true, updatedAt: '2026-10-01T10:00:00Z' }),
    ]);
    expect(groups[0].chats.map(c => c.id)).toEqual(['pin', 'new', 'old']);
  });

  it('пустых групп нет: внепроектные дают ровно одну группу «Без проекта»', () => {
    const groups = groupChatsByProject([chat('d')]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ key: '', title: NO_PROJECT_GROUP_TITLE });
  });
});
