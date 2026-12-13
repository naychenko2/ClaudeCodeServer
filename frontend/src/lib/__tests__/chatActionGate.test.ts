// M2-B3 · Единый гейт разрешённых действий чата (allowedChatActionKeys, lib/chatActions).
// Матрица: 3 входа (строка сегмента, карточка списка, шапка открытого чата) ×
// владелец/участник × чтение/запись/офлайн. Инварианты:
//   • при одинаковом контексте набор разрешённых ключей у всех входов ИДЕНТИЧЕН —
//     расхождение общих разрешённых ключей 0 (разные наборы по ролям = дефект гейта);
//   • читателю не разрешено ничего из записи; редактору — настройки владельца;
//   • офлайн — не разрешено ни одного действия ни у одного входа;
//   • удаление — только владелец либо автор собственного приватного чата.
// Доказательство «у запрещённого действия 0 вызовов» на живых компонентах — в
// ChatCard.test.ts, ProjectChatsSegment.test.tsx и ChatHeaderBar.mobileActions.test.tsx.

import { describe, expect, it } from 'vitest';
import {
  CHAT_ACTION_ORDER, allowedChatActionKeys, chatActionAllowed, createSubjectMoveGuard,
  type ChatActionEntry, type ChatActionGateCtx, type ChatActionKey,
} from '../chatActions';

const ENTRIES: ChatActionEntry[] = ['segment', 'card', 'header'];

// Каналы все открыты: различие входов в этих кейсах — только правила ролей/онлайна
const FULL_CHANNELS: Partial<Record<ChatActionKey, boolean>> = {
  rename: true, pin: true, tags: true, subject: true, wall: true,
  notify: true, dossier: true, wiki: true, expiry: true, archive: true, delete: true,
};

const ctx = (over: Partial<ChatActionGateCtx>): ChatActionGateCtx => ({
  entry: 'card', online: true, project: null, chat: null, myUserId: null,
  channels: FULL_CHANNELS, ...over,
});

// Ключи всех трёх входов для одного контекста
const keysOfAll = (over: Partial<ChatActionGateCtx>): string[][] =>
  ENTRIES.map(e => allowedChatActionKeys(ctx({ ...over, entry: e })));

describe('M2-B3 · actionGate: сходимость входов', () => {
  it('один контекст — одинаковый набор разрешённых ключей у всех трёх входов (расхождение 0)', () => {
    const contexts: [string, Partial<ChatActionGateCtx>][] = [
      ['владелец личного проекта (myRole нет)', { project: null }],
      ['владелец общего проекта', { project: { myRole: 'owner' } }],
      ['участник · чтение (reader)', { project: { myRole: 'reader' } }],
      ['участник · запись (editor)', { project: { myRole: 'editor' } }],
      ['офлайн', { online: false }],
      ['ключи закрыты каналами', { channels: { rename: false, wall: false } }],
    ];
    for (const [name, over] of contexts) {
      const [seg, card, header] = keysOfAll(over);
      expect(card, `${name}: карточка и сегмент разошлись`).toEqual(seg);
      expect(header, `${name}: шапка и сегмент разошлись`).toEqual(seg);
      // Порядок — канонический каталог
      expect(seg, `${name}: порядок не канонический`).toEqual(
        CHAT_ACTION_ORDER.filter(k => (seg as string[]).includes(k)),
      );
    }
  });

  it('владелец: разрешён весь каталог', () => {
    const set = new Set<ChatActionKey>(allowedChatActionKeys(ctx({ project: { myRole: 'owner' } })));
    expect([...set].sort()).toEqual([...CHAT_ACTION_ORDER].sort());
  });
});

describe('M2-B3 · actionGate: роли', () => {
  it('читатель: ноль действий записи и ноль настроек владельца', () => {
    const set = new Set(allowedChatActionKeys(ctx({ project: { myRole: 'reader' } })));
    // «Тема» — запись (M2-B3д, блокер 1): PUT реестра и PUT переноса (ChatSubjectsController)
    // требуют Write, читателю бэк отвечает 403 — гейт отказывает на всех трёх входах
    for (const k of ['rename', 'tags', 'subject', 'archive', 'delete', 'notify', 'dossier', 'expiry', 'wiki'] as ChatActionKey[]) {
      expect(set.has(k), `читателю разрешено «${k}»`).toBe(false);
    }
    // Отметка и стена не запись: решаются контекстом входа
    expect(set.has('pin')).toBe(true);
  });

  it('редактор (запись): настройки владельца — срок, мьют, досье, вики — запрещены', () => {
    const set = new Set(allowedChatActionKeys(ctx({ project: { myRole: 'editor' } })));
    for (const k of ['expiry', 'notify', 'dossier', 'wiki'] as ChatActionKey[]) {
      expect(set.has(k), `редактору разрешено «${k}»`).toBe(false);
    }
    // Запись чата редактору открыта
    for (const k of ['rename', 'tags', 'archive'] as ChatActionKey[]) {
      expect(set.has(k), `редактору закрыто «${k}»`).toBe(true);
    }
  });

  it('удаление: свой приватный чат — автору можно, чужому и старому (null) — нет', () => {
    const mine = allowedChatActionKeys(ctx({
      project: { myRole: 'editor' }, myUserId: 'u-me',
      chat: { createdByUserId: 'u-me', privateToUserId: 'u-me' },
    }));
    expect(mine).toContain('delete');
    const others = allowedChatActionKeys(ctx({
      project: { myRole: 'editor' }, myUserId: 'u-me',
      chat: { createdByUserId: 'u-x', privateToUserId: 'u-x' },
    }));
    expect(others).not.toContain('delete');
    // Fail-closed: у старых записей авторские поля null — автором не считается
    const legacy = allowedChatActionKeys(ctx({
      project: { myRole: 'editor' }, myUserId: 'u-me',
      chat: { createdByUserId: null, privateToUserId: null },
    }));
    expect(legacy).not.toContain('delete');
    // Владелец проекта удаляет любой общий чат
    const owner = allowedChatActionKeys(ctx({
      project: { myRole: 'owner' }, myUserId: 'u-me',
      chat: { createdByUserId: 'u-x', privateToUserId: 'u-x' },
    }));
    expect(owner).toContain('delete');
  });

  it('офлайн: не разрешено ни одного действия ни у одного входа', () => {
    for (const e of ENTRIES) {
      expect(allowedChatActionKeys(ctx({ entry: e, online: false })), `офлайн: ${e} что-то разрешено`).toEqual([]);
    }
  });

  it('шапка в колонке стены (compact): удаления нет, остальное по правилам', () => {
    expect(chatActionAllowed('delete', ctx({ entry: 'header', compact: true }))).toBe(false);
    expect(chatActionAllowed('archive', ctx({ entry: 'header', compact: true }))).toBe(true);
    // Не compact — удаление на месте
    expect(chatActionAllowed('delete', ctx({ entry: 'header', compact: false }))).toBe(true);
  });

  it('канал закрыт — действие не разрешено даже владельцу', () => {
    expect(chatActionAllowed('wall', ctx({ channels: { wall: false } }))).toBe(false);
    expect(chatActionAllowed('subject', ctx({ channels: { subject: false } }))).toBe(false);
    expect(chatActionAllowed('rename', ctx({ channels: { rename: false } }))).toBe(false);
  });
});

describe('M2-B3 · замок переноса темы (createSubjectMoveGuard)', () => {
  it('двойной тап одного выбора — второй begin блокируется, разный выбор замещает полёт', () => {
    const g = createSubjectMoveGuard();
    const t1 = g.begin('chat-1', { subjectId: 's1' });
    expect(t1, 'первый выбор не запущен').not.toBeNull();
    // Тот же выбор в полёте — замка нет
    expect(g.begin('chat-1', { subjectId: 's1' }), 'двойной тап прошёл второй запрос').toBeNull();
    // Другой выбор — разрешён (замок по чату и ДЕЙСТВИЮ), старый токен больше не свой
    const t2 = g.begin('chat-1', { subjectId: 's2' });
    expect(t2).not.toBeNull();
    expect(g.isCurrent('chat-1', t1), 'поздний ответ ушедшего заказа посчитан своим').toBe(false);
    expect(g.isCurrent('chat-1', t2)).toBe(true);
    // Другой чат — своя клетка замка
    const t3 = g.begin('chat-2', { subjectId: 's1' });
    expect(t3).not.toBeNull();
    expect(g.isCurrent('chat-2', t3)).toBe(true);
    // Завершение снимает только свой токен
    g.end('chat-1', t2);
    expect(g.isCurrent('chat-1', t2)).toBe(false);
    const again = g.begin('chat-1', { subjectId: 's2' });
    expect(again, 'после завершения повторный выбор заблокирован').not.toBeNull();
    g.end('chat-1', again);
    g.end('chat-2', t3);
  });

  it('«Без темы» и release — отдельные действия одного чата', () => {
    const g = createSubjectMoveGuard();
    const t1 = g.begin('chat-1', { subjectId: null });
    expect(t1).not.toBeNull();
    expect(g.begin('chat-1', { subjectId: null })).toBeNull();
    // release — другое действие: не гасится
    const t2 = g.begin('chat-1', { release: true });
    expect(t2).not.toBeNull();
    g.end('chat-1', t2);
  });
});
