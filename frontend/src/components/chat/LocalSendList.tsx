// === Слой «Отправляется…» (LS-1): мгновенный показ ручной отправки ===
// Реплика, отправленная человеком (useSession.send, auto=false), показывается сразу —
// не дожидаясь исхода хаба (join + SendMessage могут занять сотни миллисекунд).
// Записи живут вне items (ChatState.outbox, lib/chatReducer): исход заменяет показ —
// 'started' тем же setState становится user_message в хвосте items, остальные исходы
// ('queued', 'queued-preempted', 'refused', ошибка транспорта) запись просто снимают.
// Не персистится: в PERSISTED_KINDS и историю не входит, вкладку не покидает.
//
// Рендерится в самом низу ленты — после очереди (ChatPanel, сразу за PendingMessageList):
// только что отправленная реплика — последняя. Слой виден всем, включая детей: это
// собственный ввод человека, а не серверный контент (filterChildFeed его не касается).
//
// Пузырь — тот же UserMessageBubble, что и у подтверждённой реплики (ChatItemView),
// но без строки действий: реплика ещё не отправлена, копировать и ветвиться не от чего.
import { useContext } from 'react';
import { C, FONT, FS, SP } from '../../lib/design';
import { UserMessageBubble } from './ChatItemView';
import { MarkdownContent } from './MarkdownContent';
import { AttachmentThumb } from './AttachmentThumb';
import { relPathTree } from '../../lib/paths';
import { projectRouteOf } from '../../lib/deviceAgent';
import { ChatProjectContext, ChatTreePathContext } from './contexts';
import type { LocalSend } from '../../lib/chatReducer';

interface Props {
  outbox: LocalSend[];
  // ID чата — миниатюрам картинок-вложений (та же ручка, что у пузырей ленты)
  sessionId: string;
}

// Пустой слой не занимает места: в ленте не появляется вовсе
export function LocalSendList({ outbox, sessionId }: Props) {
  if (outbox.length === 0) return null;
  return (
    <div data-testid="local-send-list"
      style={{ display: 'flex', flexDirection: 'column', gap: SP.xs, marginTop: SP.sm }}>
      {outbox.map(ls => <LocalSendRow key={ls.localId} send={ls} sessionId={sessionId} />)}
    </div>
  );
}

function LocalSendRow({ send, sessionId }: { send: LocalSend; sessionId: string }) {
  // Проект и дерево хода — для подписей вложений, как у пузыря ленты: ChatPanel провайдит
  // их под слоем (эти контексты лежат вне цепочки Provider'ов ленты)
  const project = useContext(ChatProjectContext);
  const treePath = useContext(ChatTreePathContext);
  return (
    <div data-testid="local-send" data-local-id={send.localId}
      style={{ alignSelf: 'flex-end', maxWidth: '80%', display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 3 }}>
      <UserMessageBubble text={send.text} actions={false}>
        {/* Markdown и в пузыре пользователя: текст рендерится так же, как у подтверждённой
            реплики, — после исхода она не меняет облик */}
        <div className="cc-user-md">
          <MarkdownContent text={send.text} />
        </div>
        {send.attachedPaths.length > 0 && (
          <div style={{ marginTop: 6, display: 'flex', flexWrap: 'wrap', gap: 4 }}>
            {send.attachedPaths.map(p => (
              /* Подпись и маршрут вложения — те же правила, что у пузыря ленты
                 (ChatItemView, attachedPaths) */
              <AttachmentThumb
                key={p}
                sessionId={sessionId}
                path={p}
                agentRoute={project ? projectRouteOf(project.id) === 'agent' : false}
                label={project ? relPathTree(p, project.rootPath, treePath) : (p.replace(/\\/g, '/').split('/').pop() ?? p)}
              />
            ))}
          </div>
        )}
      </UserMessageBubble>
      {/* Строка состояния: честное «Отправляется…» до исхода хаба. Исход заменяет показ —
          строка уходит вместе с записью (started — реплика станет пузырём в ленте,
          остальные — запись снята) */}
      <span data-testid="local-send-status" style={{
        display: 'inline-flex', alignItems: 'center', gap: 5,
        fontSize: FS.xs, color: C.textMuted, fontFamily: FONT.sans, whiteSpace: 'nowrap',
      }}>
        <span className="tool-spinner" style={{ width: 10, height: 10, borderWidth: 1.5 }} />
        Отправляется…
      </span>
    </div>
  );
}