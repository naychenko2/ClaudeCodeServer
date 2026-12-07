import { useEffect, useRef, useState } from 'react';
import { Bell } from 'lucide-react';
import type { NotificationItem } from '../types';
import { C, FONT, FS, R, SP } from '../lib/design';
import {
  ensureNotificationsSubscribed,
  ensureUnreadCountLoaded,
  getUnreadCount,
  markAllRead,
  markRead,
  subscribeToNotifications,
} from '../lib/notifications';
import { openNotificationUrl } from '../features/notifications/kindMeta';
import { NotificationsSheetList } from '../features/notifications/NotificationsSheetList';
import { showToast } from '../lib/toast';
import { MobileSheet } from './ui/MobileSheet';
import { IconButton } from './ui/IconButton';
import { ICON_SIZE } from './ui/icons';

// Шторка «Уведомления» (Х5, макет hub.html#notif): колокол шапки раздела открывает
// шторку почти на весь экран — «Прочитать все», группы «Ждут вас» и «Раньше»,
// строки 56. Тап по уведомлению открывает чат и сам закрывает шторку.
// Тело списка живёт в features/notifications/NotificationsSheetList.tsx —
// отдельный файл, чтобы шторка не тянула за собой NotificationsPage → HubHeader
// (цикл импортов через components/NotificationsSheet, R-Х5, хвост ревью).
export function NotificationsSheet({ open, onClose }: {
  open: boolean;
  onClose: () => void;
}) {
  // Двойной тап «Прочитать все» — один запрос: второй клик до ответа гасится
  const inFlight = useRef(false);
  if (!open) return null;

  const unread = getUnreadCount();

  const markAll = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      // Стор считает по серверной правде (result.marked): read-all помечает все
      // непрочитанные. При ошибке список не мутируется — отметок нет, откатывать нечего
      await markAllRead();
    } catch {
      showToast('Не удалось отметить прочитанными', 'Сервер не ответил — отметки не изменены.', 'error');
    } finally {
      inFlight.current = false;
    }
  };

  const openItem = (item: NotificationItem) => {
    if (!item.isRead) void markRead(item.id);
    if (item.url) openNotificationUrl(item.url);
    onClose();
  };

  return (
    <MobileSheet
      defaultHeight="full"
      title="Уведомления"
      onClose={onClose}
      // «Прочитать все» — вне скролла под шапкой: пока непрочитанных нет, кнопки нет
      headerSlot={unread > 0 ? (
        <div style={{ display: 'flex', justifyContent: 'flex-end', padding: `0 ${SP.lg}px ${SP.sm}px` }}>
          <button
            type="button"
            onClick={() => void markAll()}
            style={{
              minHeight: 40, padding: `0 ${SP.md}px`, borderRadius: R.lg,
              border: 'none', background: 'transparent', cursor: 'pointer',
              fontFamily: FONT.sans, fontSize: FS.sm, fontWeight: 600, color: C.accent,
            }}
          >
            Прочитать все
          </button>
        </div>
      ) : undefined}
    >
      <NotificationsSheetList onRowTap={openItem} />
    </MobileSheet>
  );
}

// Колокол шапки раздела (мобильная ветка HubHeader): бейдж непрочитанных и шторка
// под ним. Бейдж гаснет сам: стор шлёт событие на любое изменение счётчика,
// включая «Прочитать все» — без уведомлений в DOM бейджа нет.
export function NotificationsBell() {
  const [open, setOpen] = useState(false);
  const [badge, setBadge] = useState(0);

  useEffect(() => {
    ensureNotificationsSubscribed();
    void ensureUnreadCountLoaded();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- инициализация бейджа из стора
    setBadge(getUnreadCount());
    return subscribeToNotifications(() => setBadge(getUnreadCount()));
  }, []);

  const tip = badge > 0
    ? `Уведомления (${badge > 99 ? '99+' : badge})`
    : 'Уведомления';

  return (
    <>
      <div style={{ position: 'relative', flexShrink: 0 }}>
        <IconButton isMobile size="lg" ariaLabel={tip} onClick={() => setOpen(true)}>
          <Bell size={ICON_SIZE.sm} strokeWidth={2} />
        </IconButton>
        {badge > 0 && (
          <span data-testid="notif-bell-badge" style={{
            position: 'absolute', top: 2, right: 2, minWidth: 15, height: 15,
            padding: '0 4px', borderRadius: 8, background: C.accent, color: C.onAccent,
            fontSize: 9.5, fontWeight: 700, lineHeight: '15px', textAlign: 'center',
            boxSizing: 'border-box', pointerEvents: 'none',
          }}>
            {badge > 99 ? '99+' : badge}
          </span>
        )}
      </div>
      <NotificationsSheet open={open} onClose={() => setOpen(false)} />
    </>
  );
}