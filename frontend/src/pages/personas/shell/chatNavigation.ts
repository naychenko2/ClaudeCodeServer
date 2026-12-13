// «Поговорить» из студии: создать чат от лица персоны и увести туда же, куда
// уводит действующий раздел «Персоны» (события cc-open-session / диплинк #/chats/{id}).
// Отдельная функция, чтобы оболочка и оба хаба не повторяли навигацию трижды.
import type { Persona, Project, Session } from '../../../types';
import { api } from '../../../lib/api';
import { showToast } from '../../../lib/toast';
import { setChatBackOrigin } from '../../../lib/chatBackOrigin';

export interface ChatNavigation {
  projects: readonly Project[];
  // Родитель умеет открыть созданную сессию сам (интеграция в рабочей области).
  // Не задан — студия уходит событиями приложения, как раздел «Персоны».
  onOpenSession?: (session: Session) => void;
}

/**
 * Создаёт чат персоны. true — чат создан (навигация выполнена или отдана onOpenSession),
 * false — создать не удалось; ошибка уже показана тостом.
 */
export async function talkToPersona(persona: Persona, nav: ChatNavigation): Promise<boolean> {
  let session: Session;
  try {
    session = await api.personas.createChat(persona.id, {});
  } catch (e) {
    showToast('Персоны', e instanceof Error ? e.message : 'Не удалось создать чат');
    return false;
  }
  if (nav.onOpenSession) { nav.onOpenSession(session); return true; }

  if (session.projectId) {
    const project = nav.projects.find(p => p.id === session.projectId);
    if (!project) {
      showToast('Персоны', 'Проект персоны недоступен.');
      return false;
    }
    // Стартовую сессию подхватывает рабочая область проекта (тот же ключ, что у раздела «Персоны»)
    sessionStorage.setItem('cc_pending_session', JSON.stringify(session));
    window.dispatchEvent(new CustomEvent('cc-open-session', { detail: { project } }));
    return true;
  }

  // Глобальная персона: чат живёт среди обычных чатов; «назад» из него ведёт в профиль
  setChatBackOrigin(session.id, `#/personas/${encodeURIComponent(persona.id)}`);
  localStorage.setItem('cc_open_chat', session.id);
  window.dispatchEvent(new CustomEvent('cc-open-url', {
    detail: { url: `#/chats/${encodeURIComponent(session.id)}` },
  }));
  return true;
}

/**
 * Открыть существующую сессию из ленты активности — без создания нового чата.
 */
export function openPersonaSession(session: Session, nav: ChatNavigation): void {
  if (nav.onOpenSession) { nav.onOpenSession(session); return; }
  if (session.projectId) {
    const project = nav.projects.find(p => p.id === session.projectId);
    if (!project) {
      showToast('Персоны', 'Проект чата недоступен.');
      return;
    }
    sessionStorage.setItem('cc_pending_session', JSON.stringify(session));
    window.dispatchEvent(new CustomEvent('cc-open-session', { detail: { project } }));
    return;
  }
  localStorage.setItem('cc_open_chat', session.id);
  window.dispatchEvent(new CustomEvent('cc-open-url', {
    detail: { url: `#/chats/${encodeURIComponent(session.id)}` },
  }));
}
