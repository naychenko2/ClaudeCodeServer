import { useEffect, useState } from 'react';
import { Bell } from 'lucide-react';
import type { NotificationItem } from '../../types';
import { C, FONT, FS, SP } from '../../lib/design';
import {
  ensureNotificationsSubscribed,
  ensureNotificationsLoaded,
  getNotifications,
  subscribeToNotifications,
} from '../../lib/notifications';
import { NotificationAvatar } from './NotificationAvatar';
import { formatTime } from './kindMeta';

// ====== Содержимое шторки «Уведомления» (Х5) ======
// Тело шторки из колокола шапки (макет hub.html#notif): группы «Ждут вас»
// (непрочитанные) ПЕРВЫМИ и «Раньше» (прочитанные), строки 56 — аватар 32,
// заголовок в две строки, время справа. Оболочку (MobileSheet, «Прочитать все»,
// закрытие по тапу) держит components/NotificationsSheet.tsx.
// Вынесено из NotificationsPage.tsx в отдельный файл: иначе components/
// NotificationsSheet тянул бы за собой NotificationsPage → HubHeader →
// components/NotificationsSheet — цикл импортов (R-Х5, хвост ревью).
function SheetGroupCaption({ children }: { children: string }) {
  return (
    <div style={{
      padding: `${SP.md}px ${SP.lg}px ${SP.xs}px`,
      fontFamily: FONT.sans, fontSize: FS.xxs, fontWeight: 700, color: C.textMuted,
      letterSpacing: '0.08em', textTransform: 'uppercase',
    }}>{children}</div>
  );
}

// Строка 56 шторки: тап отдаёт наверх (открыть чат + закрыть шторку).
// Экспортируется: карточка «Ждут вас» мобильной «Главной» (Х5) переиспользует
// ту же строку — цель 56 держится в одном месте
export function SheetRow({ item, onRowTap }: { item: NotificationItem; onRowTap: (item: NotificationItem) => void }) {
  return (
    <button
      type="button"
      onClick={() => onRowTap(item)}
      style={{
        display: 'flex', alignItems: 'center', gap: SP.md, width: '100%',
        minHeight: 56, padding: `${SP.sm}px ${SP.lg}px`,
        border: 'none', background: 'transparent', cursor: 'pointer',
        textAlign: 'left', minWidth: 0,
      }}
    >
      <NotificationAvatar
        personaId={item.personaId}
        personaName={item.personaName}
        personaColor={item.personaColor}
        kind={item.kind}
        size={32}
      />
      <span style={{
        flex: 1, minWidth: 0, fontFamily: FONT.sans, fontSize: FS.md, color: C.textPrimary,
        display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden',
      }}>
        {item.title}
      </span>
      <span style={{ flexShrink: 0, fontFamily: FONT.sans, fontSize: FS.xs, color: C.textMuted }}>
        {formatTime(item.createdAt)}
      </span>
    </button>
  );
}

export function NotificationsSheetList({ onRowTap }: { onRowTap: (item: NotificationItem) => void }) {
  const [, rerender] = useState(0);
  useEffect(() => {
    ensureNotificationsSubscribed();
    void ensureNotificationsLoaded().then(() => rerender(n => n + 1));
    return subscribeToNotifications(() => rerender(n => n + 1));
  }, []);

  const notifs = getNotifications();
  const waiting = notifs.filter(n => !n.isRead);
  const earlier = notifs.filter(n => n.isRead);

  if (notifs.length === 0) {
    return (
      <div style={{
        display: 'flex', flexDirection: 'column', alignItems: 'center',
        justifyContent: 'center', padding: '64px 16px', textAlign: 'center',
      }}>
        <div style={{
          width: 72, height: 72, borderRadius: '50%', background: C.bgPanel,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          color: C.textMuted, marginBottom: SP.lg,
        }}>
          <Bell size={32} />
        </div>
        <div style={{ fontSize: FS.lg, fontWeight: 600, color: C.textHeading, marginBottom: SP.sm }}>
          Всё чисто
        </div>
        <div style={{ fontSize: FS.sm, color: C.textMuted, maxWidth: 280, lineHeight: 1.6 }}>
          Новые уведомления появятся здесь.
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', paddingBottom: SP.lg }}>
      {waiting.length > 0 && (
        <>
          <SheetGroupCaption>Ждут вас</SheetGroupCaption>
          {waiting.map(n => <SheetRow key={n.id} item={n} onRowTap={onRowTap} />)}
        </>
      )}
      {earlier.length > 0 && (
        <>
          <SheetGroupCaption>Раньше</SheetGroupCaption>
          {earlier.map(n => <SheetRow key={n.id} item={n} onRowTap={onRowTap} />)}
        </>
      )}
    </div>
  );
}