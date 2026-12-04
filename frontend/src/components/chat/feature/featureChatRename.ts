// Ф3 (макет chat-header-2026-12/feature, Д4 правило 3): переименование ключевого чата —
// переименование фичи. Одна логика на оба входа: шапку открытого чата (ChatHeaderBar:
// ряд, «⋯», правый клик) и карточку списка (ChatCard через ChatList/SessionList).
// Обычный чат — прежний путь (updateChatFields / onRename), этот модуль его не касается.
//
// Ключ — пара chatId/featureId с исходным именем из индекса (keyChat.title, R-Б1):
// команда PUT /features/{fid}/title сверяет пару и expectedTitle (оптимистичная версия),
// ответ применяется только к той же паре — ответ старой пары не относится к новому чату.
// Привязку фронт НЕ пересчитывает: ключевой чат — тот, на котором стоит keyChat индекса.

import { api } from '../../../lib/api';
import { featureOf } from '../../../lib/featuresIndex';

export interface FeatureChatRenameKey {
  chatId: string;
  featureId: string;
  // Текущее показанное имя — оптимистичная версия команды (expectedTitle).
  expectedTitle: string;
}

// Ключ из индекса: привязка keyChat указывает ровно на этот чат (isKey — по chatId,
// не по keySessionId — тот же источник, что у заголовка в FeatureChatCard). Привязки
// нет (обычный/исполнительский/общий чат, старый ответ) — null: ключевой путь не открывается.
export function featureChatRenameKeyOf(sessionId: string): FeatureChatRenameKey | null {
  for (const { feature } of featureOf(sessionId)) {
    const kc = feature.keyChat;
    if (kc && kc.chatId === sessionId && kc.featureId === feature.featureId) {
      return { chatId: sessionId, featureId: feature.featureId, expectedTitle: kc.title };
    }
  }
  return null;
}

// Та же проверка пары, что держит входы: сравнение ПОЛНОЙ пары. Отвечает за правило
// «ответ старой пары не применим к новому чату»: компонент применяет результат ответа,
// только если пара не изменилась (смена чата, смена привязки).
export function isSameRenamePair(a: FeatureChatRenameKey, b: FeatureChatRenameKey | null): boolean {
  return b != null && a.chatId === b.chatId && a.featureId === b.featureId;
}

// Тексты подтверждения (Д4): ОДИНАКОВЫЕ на обоих входах — объяснение, кнопка, поле.
// «Изменится имя фичи и её ключевого чата» — явное следствие правки; «Переименовать
// фичу» — имя действия, а не чата: меняется ровно одна запись эпика.
export const RENAME_FEATURE_UI = {
  title: 'Переименовать фичу',
  explain: 'Изменится имя фичи и её ключевого чата.',
  confirm: 'Переименовать фичу',
  field: 'Название фичи',
} as const;

// Отказы по коду бэка (R-Б1): причины разные, их не смешать. feature_chat_rename_required —
// отказ СТАРЫХ входов переименования чата (оба REST PUT, retitle): ключевой чат ими не
// переименовывается (бэк FeatureChatRenameRequiredException). Незнакомый код — серверный
// текст как есть; нет текста — общий.
export const RENAME_FEATURE_REFUSALS: Record<string, string> = {
  feature_title_conflict: 'Название фичи уже изменилось — обновите и повторите',
  invalid_feature_title: 'Недопустимое имя',
  feature_chat_not_bound: 'Имя фичи меняется только из её однозначного ключевого чата',
  feature_chat_rename_required: 'Это ключевой чат фичи: его имя — название фичи',
};

export function renameFeatureRefusal(e: unknown): string {
  const err = e as { body?: { code?: string; error?: string }; message?: string };
  const code = err?.body?.code;
  if (code && RENAME_FEATURE_REFUSALS[code]) return RENAME_FEATURE_REFUSALS[code];
  return err?.body?.error || err?.message || 'Не удалось переименовать фичу';
}

export type FeatureChatRenameResult = { ok: true } | { ok: false; error: string };

// Одна запрос-полёт на пару: повторное подтверждение (или второй вход, пока первый
// не отвечен) получает ТОТ ЖЕ запрос, а не второй. После ответа пара свободна — новое
// подтверждение становится новым запросом (свежим expectedTitle).
const inflight = new Map<string, Promise<FeatureChatRenameResult>>();
const pairKey = (k: FeatureChatRenameKey) => `${k.chatId}|${k.featureId}`;

export function requestFeatureChatRename(
  key: FeatureChatRenameKey, title: string,
): Promise<FeatureChatRenameResult> {
  const pk = pairKey(key);
  const running = inflight.get(pk);
  if (running) return running;
  const p = api.tasks
    .renameFeatureTitle(key.featureId, { chatId: key.chatId, expectedTitle: key.expectedTitle, title })
    .then(() => ({ ok: true } as const))
    // Офлайн (OfflineError) и любой отказ — результат-отказ, не исключение: вызывающий
    // обязан показать отказ, а не ловить брошенное.
    .catch((e: unknown) => ({ ok: false, error: renameFeatureRefusal(e) } as const))
    .finally(() => { if (inflight.get(pk) === p) inflight.delete(pk); });
  inflight.set(pk, p);
  return p;
}

// Тестовый шов: состояние полёта и сброс реестра (не публичное API).
export const __test = {
  inflightCount: () => inflight.size,
  reset: () => { inflight.clear(); },
};
