// Навигация в ждущий чат — общий модуль для двух входов: плавающей FAB
// (AiLauncher, десктоп) и AI-кнопки таббара (MobileTabBar, мобила, Ф4).
// Вынесено, чтобы развилка «тап ведёт в ждущий чат» жила в одном месте и не
// разъезжалась между платформами (доработка 98b7a34e, пункт 2).
//
// Адрес важнее подписи: навигация работает по одним id, без полной Session/Project
// в записи. Проектный чат открывает воркспейс (cc-open-session) и выбирает сессию
// (cc_pending_project_chat — WorkspacePage сам найдёт её в списке проекта);
// внепроектный — раздел «Чаты» по id.
import { getNav } from '../nav';
import { getCachedProject, ensureProjectsLoaded } from '../../features/projects/useAllProjects';
import type { Project } from '../../types';
import type { AiAwaitingRec } from './awaiting';

export function openWaitingChat(rec: AiAwaitingRec): void {
  if (rec.projectId) {
    const go = (p: Project) => {
      sessionStorage.setItem('cc_pending_project_chat', `${p.id}|${rec.chatId}`);
      // Проект уже на экране — cc-open-session не перемонтирует WorkspacePage (тот же
      // key={project.id}), а его эффект-потребитель зависит от [project.id] и не
      // перезапускается: чат бы не открылся, а cc_pending_project_chat остался бы в
      // sessionStorage и сработал позже. Поэтому дёргаем слушатель напрямую (тот же
      // приём, что в App.openNotificationUrl). Другой проект/раздел — cc-open-session.
      const n = getNav();
      if (n?.screen === 'project' && n.project?.id === p.id) {
        window.dispatchEvent(new Event('cc-pending-project-chat'));
      } else {
        window.dispatchEvent(new CustomEvent('cc-open-session', { detail: { project: p } }));
      }
    };
    const cached = getCachedProject(rec.projectId);
    if (cached) go(cached);
    else void ensureProjectsLoaded().then(list => {
      const p = list.find(x => x.id === rec.projectId);
      if (p) go(p);
    });
  } else {
    localStorage.setItem('cc_open_chat', rec.chatId);
    window.dispatchEvent(new CustomEvent('cc-open-chat', { detail: { chatId: rec.chatId } }));
  }
}