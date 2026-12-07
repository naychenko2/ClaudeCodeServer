// Закрепление чата (Ф1): единый путь для шапки и карточек списков.
// Отметка личная — PUT /chats/{id}/user-state (общий PUT /chats/{id} только
// автору, читателю 404); источник правды — ответ ручки, событий сервер не шлёт.
import type { Session } from '../../types';
import { showToast } from '../../lib/toast';
import { chatsApi } from './api';

// Идентификаторы чатов с летящим запросом (на уровне модуля — переживает
// компоненты и экраны): single-flight по чату.
const inFlight = new Set<string>();

// Переключает закрепление чата. Второй вызов того же чата, пока первый запрос
// летит, — no-op (null): запрос к серверу уходит один, применяется ответ
// единственного запроса. Сбой гасится здесь: тост и null, наружу без rejection.
export async function togglePinned(s: Session): Promise<Session | null> {
  if (inFlight.has(s.id)) return null;
  inFlight.add(s.id);
  try {
    return await chatsApi.chats.setUserState(s.id, { pinned: !s.isPinned });
  } catch {
    showToast('Чат', 'Не удалось изменить закрепление', 'info');
    return null;
  } finally {
    // В любом исходе: после отказа следующий клик снова ходит к серверу
    inFlight.delete(s.id);
  }
}