// Ф3: общая логика подтверждения переименования ключевого чата (featureChatRename).
//   • featureChatRenameKeyOf — ключ пары только из привязки keyChat индекса (R-Б1):
//     чат ключевой ровно тогда, когда keyChat указывает на него; нет привязки — нет
//     ключевого пути (обычный чат);
//   • requestFeatureChatRename — ОДНА запрос-полёт на пару: повторное подтверждение
//     получает тот же запрос, а не второй; после ответа пара свободна; ДРУГОЙ чат той же
//     фичи — отдельный запрос (проверка пары по chatId И featureId);
//   • отказ — результат-отказ с текстом по коду бэка, не исключение: 409/403/офлайн
//     различимы, «ложного успеха» нет. Тексты ОТКАЗОВ сверяются литералами, а не ссылкой
//     на таблицу реализации: «отказы различимы по причине» — утверждение о самих текстах,
//     сверка с таблицей её не проверяет (таблица и при смешении кодов осталась бы «зеленой»);
//   • isSameRenamePair — ответ старой пары не применим к новому чату.
//
// Окружение node: индекс — через тестовый шов __test.setIndex, api.tasks — мок (сети нет).
// Мутации (проверяются в копии дерева scripts/mutation-copy.sh, в рабочем дереве не остаются):
//  • «проверка пары без chatId» — в pairKey/featureChatRenameKeyOf оставить только
//    featureId → «другой чат той же фичи — отдельный запрос» красный;
//  • «нет блокировки повтора» — убрать возврат running в requestFeatureChatRename →
//    «повторный подтверждение до ответа — один запрос» красный;
//  • «отказ без текста кода» — убрать lookup RENAME_FEATURE_REFUSALS → «409
//    feature_title_conflict различается» красный;
//  • «смешать тексты отказов» — в RENAME_FEATURE_REFUSALS заменить текст invalid_feature_title
//    на текст feature_title_conflict → «400 invalid_feature_title» красный (буквальный
//    текст в тесте — независимая проверка различимости, а не сверка с таблицей).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  featureChatRenameKeyOf, isSameRenamePair, requestFeatureChatRename,
  renameFeatureRefusal, __test as renameTest,
} from './featureChatRename';
import { __test as featuresIndexTest } from '../../../lib/featuresIndex';
import { api } from '../../../lib/api';
import type { FeaturesIndex } from '../../../types/featureIndex';

const renameMock = vi.fn();

beforeEach(() => {
  featuresIndexTest.reset();
  renameTest.reset();
  renameMock.mockReset();
  renameMock.mockResolvedValue({ featureId: 'f1', chatId: 'c1', title: '', keyChat: null });
  // Мок одной команды бэка: дальше по коду она не идёт, её вызов — предмет проверки
  vi.spyOn(api.tasks, 'renameFeatureTitle').mockImplementation(((fid: string, body: unknown) => renameMock(fid, body)) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  featuresIndexTest.reset();
  renameTest.reset();
});

// Индекс с одной фичей и привязкой keyChat на chatId (бэковая форма FeatureKeyChatBinding)
function indexWithKeyChat(chatId: string, title: string): FeaturesIndex {
  return {
    features: [{
      featureId: 'f1', title, projectId: 'p1', bucket: 'running', state: 'running',
      attention: null, rail: [], chips: [], stepsAccepted: 1, stepsTotal: 4, loops: 0,
      now0: null, lastActivityAt: null, summary: null,
      keySessionId: chatId, keyArchived: false, keyProjectId: null,
      keyChat: { chatId, featureId: 'f1', title, source: 'start' },
    }],
    chats: { [chatId]: [{ featureId: 'f1', kind: 'curator', taskRole: null, stepRef: null, lane: null }] },
  };
}

describe('featureChatRenameKeyOf: ключ пары — только из keyChat индекса', () => {
  it('keyChat указывает на чат → пара chatId/featureId с исходным именем (expectedTitle = keyChat.title)', () => {
    featuresIndexTest.setIndex('p1', indexWithKeyChat('c1', 'Волна Х'));
    expect(featureChatRenameKeyOf('c1')).toEqual({ chatId: 'c1', featureId: 'f1', expectedTitle: 'Волна Х' });
  });

  it('keyChat на другом чате → null: этот чат не ключевой, путь обычный', () => {
    featuresIndexTest.setIndex('p1', indexWithKeyChat('other', 'Волна Х'));
    expect(featureChatRenameKeyOf('c1')).toBeNull();
  });

  it('фича без keyChat (старый ответ / общий чат) → null (норма, не ошибка)', () => {
    const idx = indexWithKeyChat('c1', 'Волна Х');
    idx.features[0].keyChat = null;
    featuresIndexTest.setIndex('p1', idx);
    expect(featureChatRenameKeyOf('c1')).toBeNull();
  });

  it('индекс не загружен → null (до прихода индекса ключевой путь не открывается)', () => {
    expect(featureChatRenameKeyOf('c1')).toBeNull();
  });
});

describe('requestFeatureChatRename: одна запрос-полёт на пару', () => {
  it('повторный подтверждение до ответа — тот же запрос, api зовётся один раз', async () => {
    let resolveFirst: (v: unknown) => void = () => {};
    renameMock.mockImplementationOnce(() => new Promise(r => { resolveFirst = r; }));
    const key = { chatId: 'c1', featureId: 'f1', expectedTitle: 'Старое имя' };
    const p1 = requestFeatureChatRename(key, 'Новое имя');
    const p2 = requestFeatureChatRename(key, 'Другое имя'); // пока первый не отвечен — новый запрос не заводим
    expect(p2).toBe(p1);
    expect(renameMock).toHaveBeenCalledTimes(1);
    resolveFirst({ featureId: 'f1', chatId: 'c1', title: 'Новое имя', keyChat: null });
    expect(await p1).toEqual({ ok: true });
    expect(renameTest.inflightCount()).toBe(0);
  });

  it('после ответа пара свободна: новое подтверждение — новый запрос со свежим expectedTitle', async () => {
    const key = { chatId: 'c1', featureId: 'f1', expectedTitle: 'Старое имя' };
    expect(await requestFeatureChatRename(key, 'Новое имя')).toEqual({ ok: true });
    const key2 = { chatId: 'c1', featureId: 'f1', expectedTitle: 'Новое имя' };
    expect(await requestFeatureChatRename(key2, 'Ещё имя')).toEqual({ ok: true });
    expect(renameMock).toHaveBeenCalledTimes(2);
    expect(renameMock.mock.calls[1][1]).toEqual({ chatId: 'c1', expectedTitle: 'Новое имя', title: 'Ещё имя' });
  });

  it('другой чат той же фичи — отдельный запрос (проверка пары полная: chatId И featureId)', async () => {
    const a = { chatId: 'c1', featureId: 'f1', expectedTitle: 'Имя' };
    const b = { chatId: 'c2', featureId: 'f1', expectedTitle: 'Имя' };
    let resolveA: (v: unknown) => void = () => {};
    renameMock.mockImplementationOnce(() => new Promise(r => { resolveA = r; }));
    void requestFeatureChatRename(a, 'Новое');
    void requestFeatureChatRename(b, 'Новое');
    resolveA({});
    expect(renameMock).toHaveBeenCalledTimes(2);
    expect(renameMock.mock.calls[0][0]).toBe('f1');
    expect((renameMock.mock.calls[0][1] as { chatId: string }).chatId).toBe('c1');
    expect((renameMock.mock.calls[1][1] as { chatId: string }).chatId).toBe('c2');
  });

  it('тело команды — {chatId, expectedTitle, title}: исходное имя из пары, новое — из ввода', async () => {
    await requestFeatureChatRename({ chatId: 'c1', featureId: 'f1', expectedTitle: 'Старое имя' }, 'Новое имя');
    expect(renameMock).toHaveBeenCalledWith('f1', { chatId: 'c1', expectedTitle: 'Старое имя', title: 'Новое имя' });
  });
});

describe('отказ — видимый и различимый, не исключение', () => {
  // Тексты сверяются ЛИТЕРАЛАМИ: это проверка «отказы различимы по причине» — о самих
  // текстах, независимая от таблицы реализации (Ф3-д: сверка с таблицей свою декларацию
  // не проверяла — при смешении текстов в таблице тесты оставались «зелёными»)
  it('409 feature_title_conflict: текст про изменившееся имя — не общий', async () => {
    renameMock.mockRejectedValueOnce(Object.assign(new Error('server'), { status: 409, body: { code: 'feature_title_conflict', error: 'title conflict' } }));
    const r = await requestFeatureChatRename({ chatId: 'c1', featureId: 'f1', expectedTitle: 'Имя' }, 'Новое');
    expect(r).toEqual({ ok: false, error: 'Название фичи уже изменилось — обновите и повторите' });
  });

  it('400 invalid_feature_title: «Недопустимое имя» — отдельный текст, не смешан с конфликтом', async () => {
    renameMock.mockRejectedValueOnce(Object.assign(new Error('server'), { status: 400, body: { code: 'invalid_feature_title', error: 'bad title' } }));
    const r = await requestFeatureChatRename({ chatId: 'c1', featureId: 'f1', expectedTitle: 'Имя' }, '   ');
    expect(r).toEqual({ ok: false, error: 'Недопустимое имя' });
  });

  it('409 feature_chat_not_bound: «только из однозначного ключевого чата» — отдельный текст', async () => {
    renameMock.mockRejectedValueOnce(Object.assign(new Error('server'), { status: 409, body: { code: 'feature_chat_not_bound', error: 'not bound' } }));
    const r = await requestFeatureChatRename({ chatId: 'c1', featureId: 'f1', expectedTitle: 'Имя' }, 'Новое');
    expect(r).toEqual({ ok: false, error: 'Имя фичи меняется только из её однозначного ключевого чата' });
  });

  it('403 без знакомого кода: серверный текст как есть', async () => {
    renameMock.mockRejectedValueOnce(Object.assign(new Error('нет права'), { status: 403, body: { error: 'Нет права записи в этом проекте' } }));
    const r = await requestFeatureChatRename({ chatId: 'c1', featureId: 'f1', expectedTitle: 'Имя' }, 'Новое');
    expect(r).toEqual({ ok: false, error: 'Нет права записи в этом проекте' });
  });

  it('офлайн (OfflineError-подобный): message как видимый отказ, ложного успеха нет', async () => {
    renameMock.mockRejectedValueOnce(Object.assign(new Error('Действие недоступно офлайн'), { name: 'OfflineError' }));
    const r = await requestFeatureChatRename({ chatId: 'c1', featureId: 'f1', expectedTitle: 'Имя' }, 'Новое');
    expect(r.ok).toBe(false);
    expect(r).toEqual({ ok: false, error: 'Действие недоступно офлайн' });
  });

  it('офлайн освобождает пару: после отказа следующий подтверждение — новый запрос', async () => {
    renameMock.mockRejectedValueOnce(Object.assign(new Error('офлайн')));
    expect((await requestFeatureChatRename({ chatId: 'c1', featureId: 'f1', expectedTitle: 'Имя' }, 'Новое')).ok).toBe(false);
    expect(renameTest.inflightCount()).toBe(0);
    expect((await requestFeatureChatRename({ chatId: 'c1', featureId: 'f1', expectedTitle: 'Имя' }, 'Новое')).ok).toBe(true);
    expect(renameMock).toHaveBeenCalledTimes(2);
  });

  it('renameFeatureRefusal: неизвестный код — серверный error, без него — общий текст', () => {
    expect(renameFeatureRefusal({ body: { code: 'weird', error: 'серверное объяснение' } })).toBe('серверное объяснение');
    expect(renameFeatureRefusal({})).toBe('Не удалось переименовать фичу');
  });
});

describe('isSameRenamePair: ответ старой пары не применим к новому чату', () => {
  const key = { chatId: 'c1', featureId: 'f1', expectedTitle: 'Имя' };
  it('та же пара — применим', () => {
    expect(isSameRenamePair(key, { chatId: 'c1', featureId: 'f1', expectedTitle: 'Другое имя' })).toBe(true);
  });
  it('другой чат или другая фича (смена привязки) — не применим', () => {
    expect(isSameRenamePair(key, { chatId: 'c2', featureId: 'f1', expectedTitle: 'Имя' })).toBe(false);
    expect(isSameRenamePair(key, { chatId: 'c1', featureId: 'f2', expectedTitle: 'Имя' })).toBe(false);
    expect(isSameRenamePair(key, null)).toBe(false);
  });
});
