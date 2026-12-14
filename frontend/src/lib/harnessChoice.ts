// Выбор движка (харнесса) при создании чата — ХАРН H5F, фича «Сменные харнессы CCS»
// (эпик c4946503).
//
// Движок — ось, ОТДЕЛЬНАЯ от модели: пикер не смешивается с ModelPicker, ключ уходит
// в запрос создания отдельным полем (контракт H5B: CreateChatRequest/CreateSessionRequest/
// CreatePersonaChatRequest.HarnessKey → Session.HarnessBinding, допуск — EntryGate бэка).
//
// Доступность: пилотные ключи (qwen-code, opencode-v2) — за per-user флагом
// 'alternate-harnesses' (бэковый FeatureFlagKeys.AlternateHarnesses). Флаг выключен —
// контрол не рисуется И ключ в тело запроса не попадает: создание идёт эталонным путём
// (критерий c1). Флаг включён — новый чат отправляет выбранный черновик ключ НЕЗАВИСИМО
// от модели. Прочие быстрые входы (QuickActions, онбординг, AI startChat, «Зафиксировать
// через чат») ключ не подают и сохраняют Claude.
//
// Черновик выбора — персистентный (localStorage, префикс 'cc_harness_draft'), ключ
// области — владелец/проект (чаты вне проекта — '-'): выбор переживает перезагрузку,
// но не течёт между владельцами и проектами. Существующий чат движок не меняет:
// PUT чата поля harnessKey не несёт (закрепление — только при создании, H2D/H5B).
//
// Конкурентность (ChoiceRace, критерий c3):
// • двойной клик — ОДИН запрос на черновик: singleFlightCreate отдаёт повторному
//   вызову тот же промис (пока первый не завершился);
// • поздний ответ другого черновика (другого проекта) — вызывающий отбрасывает его
//   по isHarnessScopeCurrent: чужой чат не открывается;
// • сбой — выбор не теряется: черновик не трогается, текст отказа уходит тостом
//   вызывающего (недоступный выбор НЕ заменяется эталонным молча).

import { useSyncExternalStore } from 'react';
import { FLAGS, getFlag, useFeature } from './featureFlags';
import { getMeSnapshot, useMe } from './defaultPersona';

// Каталог зеркалит HarnessContract (backend/ClaudeHomeServer.Llm/ILlmSessionAdapter.cs:54):
// ключи и эталон. Подписи — для UI; белый список на фронте нужен, чтобы не записать в
// черновик ключ, который сервер отклонит (незнакомый ключ в saveHarnessDraft не пишется).
export const HARNESS_REFERENCE = 'claude-code';
export const HARNESS_QWEN = 'qwen-code';
export const HARNESS_OPENCODE = 'opencode-v2';

export interface HarnessOption {
  key: string;
  label: string;  // имя для сегментов пикера и плашки фактов в ленте
  hint: string;   // описание: title сегмента, строка витрины
  pilot: boolean; // пилотный ключ (за флагом); эталон — false
}

// Hint'ы уходят в title сегментов — язык выгоды, не системный жаргон: человек не знает,
// что такое «флаг» и «эталон» (находка дизайн-ревью H5F)
export const HARNESS_OPTIONS: HarnessOption[] = [
  { key: HARNESS_REFERENCE, label: 'Claude Code', hint: 'Основной движок (Claude Code CLI)', pilot: false },
  { key: HARNESS_QWEN, label: 'Qwen Code', hint: 'Qwen Code CLI — экспериментальный движок для нового чата, история не переносится', pilot: true },
  { key: HARNESS_OPENCODE, label: 'OpenCode V2', hint: 'OpenCode V2 — экспериментальный движок для нового чата, история не переносится', pilot: true },
];

export function isKnownHarness(key: string | null | undefined): key is string {
  return !!key && HARNESS_OPTIONS.some(o => o.key === key);
}

// Подпись движка для плашки фактов маршрута: неизвестный ключ (новый пилот раньше
// каталога) показывается как есть — честнее, чем пустота или чужая подпись
export function harnessLabel(key: string | null | undefined): string {
  return HARNESS_OPTIONS.find(o => o.key === key)?.label ?? (key ?? '');
}

// Видимость выбора движка: per-user флаг (приходит в featureFlags ответа /auth/me).
// Без флага нет ни контрола, ни ключа в запросе (c1)
export function harnessPickVisible(): boolean {
  return getFlag(FLAGS.alternateHarnesses);
}

// Реактивный вариант того же признака (компоненты): подписка на стор флагов
export function useHarnessPickVisible(): boolean {
  return useFeature(FLAGS.alternateHarnesses);
}

// === Черновик выбора (владелец/проект) ============================================
// Хранилище: модульная карта поверх localStorage (префикс 'cc_harness_draft', ключ
// области «ownerId:projectId»). Стор и подписки — по образцу featureFlags.ts: значение
// живёт в модуле, запись будит подписчиков, useSyncExternalStore читает версию.

const DRAFT_PREFIX = 'cc_harness_draft:';
let _drafts: Record<string, string> | null = null;
let _draftVersion = 0;
const _draftListeners = new Set<() => void>();

function draftStorageKey(ownerId: string | null, projectId: string | null): string {
  return `${ownerId ?? '-'}:${projectId ?? '-'}`;
}

function ensureDrafts(): Record<string, string> {
  if (_drafts) return _drafts;
  _drafts = {};
  try {
    if (typeof localStorage !== 'undefined') {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k?.startsWith(DRAFT_PREFIX)) continue;
        const v = localStorage.getItem(k);
        if (v) _drafts[k.slice(DRAFT_PREFIX.length)] = v;
      }
    }
  } catch { /* хранилище недоступно (приватный режим/node) — черновик живёт в памяти сессии */ }
  return _drafts;
}

// Текущий черновик области: отсутствие или незнакомое значение — эталон (claude-code)
export function loadHarnessDraft(ownerId: string | null, projectId?: string | null): string {
  const key = ensureDrafts()[draftStorageKey(ownerId, projectId ?? null)];
  return isKnownHarness(key) ? key : HARNESS_REFERENCE;
}

// Записать выбор. Незнакомый ключ не пишется (сервер бы отклонил — лучше не сохранять).
export function saveHarnessDraft(ownerId: string | null, projectId: string | null | undefined, key: string): void {
  if (!isKnownHarness(key)) return;
  const map = ensureDrafts();
  const scope = draftStorageKey(ownerId, projectId ?? null);
  map[scope] = key;
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(DRAFT_PREFIX + scope, key);
  } catch { /* хранилище недоступно — значение остаётся в памяти модуля */ }
  _draftVersion++;
  _draftListeners.forEach(fn => fn());
}

function subscribeHarnessDrafts(fn: () => void): () => void {
  _draftListeners.add(fn);
  return () => _draftListeners.delete(fn);
}

// Хук пикера: ключ черновика области (владелец из стора /me — смена логина меняет
// область) и запись. Подписка на два стора: /me (владелец) и черновики (значение)
export function useHarnessDraft(projectId?: string | null): { draft: string; setDraft: (key: string) => void } {
  const me = useMe();
  useSyncExternalStore(subscribeHarnessDrafts, () => _draftVersion, () => _draftVersion);
  return {
    draft: loadHarnessDraft(me.userId, projectId ?? null),
    setDraft: key => saveHarnessDraft(me.userId, projectId ?? null, key),
  };
}

// === Ключ в запрос создания =======================================================

// Область черновика создания: тот же ключ владелец/проект, что у хранилища.
// Вызывающие берут по нему single-flight и сверку «текущий ли черновик» на ответ
export function harnessScopeKey(projectId?: string | null): string {
  return draftStorageKey(getMeSnapshot().userId, projectId ?? null);
}

// Ключ для тела запроса создания. null — поле НЕ отправляем:
// • флаг выключен — никакого нового ключа (c1: «без флага нет контрола и ключа»);
// • вызывающий — быстрый вход без явного выбора (он pickHarnessRequestKey не зовёт).
// Флаг включён — отправляется выбранный черновик, независимо от модели (c1).
export function pickHarnessRequestKey(projectId?: string | null): string | null {
  if (!harnessPickVisible()) return null;
  const key = loadHarnessDraft(getMeSnapshot().userId, projectId ?? null);
  return isKnownHarness(key) ? key : HARNESS_REFERENCE;
}

// === Конкурентность создания (ChoiceRace, c3) ====================================

const _flights = new Map<string, Promise<unknown>>();
let _currentScope: string | null = null;

// Один запрос на черновик: повторный вызов пока первый в полёте получает ТОТ ЖЕ промис
// (двойной клик не плодит POST создания). Старт новой области помечает её «текущей»:
// поздний ответ прежней области вызывающий отбрасывает (isHarnessScopeCurrent).
// Возврат к области с живым полётом (D-H5F, блокер 3) тоже возвращает её «текущей»:
// повторный клик переиспользует промис, и ответ этого полёта откроет СВОЙ чат,
// а не будет отброшен как поздний.
export function singleFlightCreate<T>(scopeKey: string, work: () => Promise<T>): Promise<T> {
  const existing = _flights.get(scopeKey);
  if (existing) {
    _currentScope = scopeKey;
    return existing as Promise<T>;
  }
  _currentScope = scopeKey;
  const p = Promise.resolve().then(work).finally(() => {
    if (_flights.get(scopeKey) === p) _flights.delete(scopeKey);
  });
  _flights.set(scopeKey, p);
  return p;
}

// Текущий ли этот черновик (сверка на поздний ответ): после старта создания в другой
// области (другой проект) — нет. Вызывающий с этим результатом НЕ открывает чат.
export function isHarnessScopeCurrent(scopeKey: string): boolean {
  return _currentScope === scopeKey;
}

// Тестовые швы: сброс гонки и хранилища черновиков (между тестами, как __test
// в featureFlags.ts). В node-окружении vitest localStorage может отсутствовать —
// хранилище тогда только в памяти, очистка обе
export const __test = {
  resetRace() { _flights.clear(); _currentScope = null; },
  resetDrafts() {
    _drafts = null;
    _draftVersion = 0;
    try {
      if (typeof localStorage !== 'undefined') {
        const dead: string[] = [];
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k?.startsWith(DRAFT_PREFIX)) dead.push(k);
        }
        dead.forEach(k => localStorage.removeItem(k));
      }
    } catch { /* хранилище недоступно — чистим только память */ }
  },
};