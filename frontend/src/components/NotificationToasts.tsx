// Тосты пользовательских уведомлений (напоминания о задачах, события Claude-исполнителя,
// сообщения персон по автоматизации). Слушает NotificationMessage (группа user_*) через
// SignalR и показывает стек в правом верхнем углу. Уведомление от персоны несёт её лицо
// (аватар) и строку «Роль (Имя) · Проект»; системное — плитку вида. Клик открывает
// диплинк только через обязательный onNavigate: url пишет и модель, а проверку своего
// origin делает обработчик (notificationTargetUrl), своей навигации здесь нет (S7).
// Закреплённое уведомление (sticky) всплывает при каждом входе, пока не прочитано:
// «Открыть» или ✕ помечают его прочитанным. На десктопе sticky не гаснет по таймеру;
// на мобиле (ДР-1, К6) — уходит через 4 с (lib/toast.autoDismissMs). Ошибка на мобиле
// живёт 8 с (как на десктопе) и тоже снимается ✕: строка стоит на Z.toast поверх
// полноэкранных шторок, и бессрочная плашка перехватывала бы тапы по их футеру
// (ревью f30bc720). Закрепление значит «не помечать прочитанным», а не
// «занимать экран вечно».
// Тост-слой НЕ перехватывает клики интерфейса: слой и карточка — pointer-events:none,
// нажатие проходит сквозь тост к тому, что под ним. Кликабельны только контролы карточки
// (✕, «Открыть», кнопка действия) — они pointer-events:auto. На десктопе закреплённое
// висит неограниченно, и кликабельная карточка лежала бы поверх кнопок шапки раздела
// всё это время: нажатие до них не доходило (упавшие браузерные сценарии).
//
// Мобильная ветка (Ф4, primitives.md «Тост»): вместо двух карточек сверху — одна строка
// от 48 над таббаром или композером; на экране один тост, новый заменяет старый, уходит
// через 4 с, ошибка — через 8 с (role=alert) либо сразу по крестику. Правило и
// скорость — в lib/toast.

import { useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react';
import { C, FONT, FS, R, SP, SHADOW, Z } from '../lib/design';
import { ICON_STROKE } from './ui/icons';
import { useGenSheetRaised } from '../lib/genSheet';
import { useIsMobile } from '../lib/breakpoints';
import { getToastObstacles, subscribeFabObstacle } from '../lib/ai/fabObstacle';
import { readStoredUserId } from '../lib/offline';
import { joinUser, onMessage, onReconnected } from '../lib/signalr';
import { loadUnreadCount, loadUnreadSticky, markRead } from '../lib/notifications';
import { autoDismissMs, isMobileViewport, nextToastList, type LocalToast, type ToastAction } from '../lib/toast';
import { KIND_LABELS, TOAST_META } from '../features/notifications/kindMeta';
import { NotificationAvatar, hasPersona, notifPersonaLabel } from '../features/notifications/NotificationAvatar';

export interface ToastItem {
  id: number;
  title: string;
  body: string;
  url?: string;
  kind: string;
  personaId?: string;
  personaName?: string;
  personaRole?: string;
  personaColor?: string;
  projectName?: string;
  // Серверное уведомление: id — чтобы пометить прочитанным и не задвоить тост
  notificationId?: string;
  sticky?: boolean;
  // Необязательное действие («Отменить», «Открыть»…) — кнопка справа под body.
  // Не задан — тост как раньше, только текст. Колбэк зовётся из NotificationToasts
  // при клике; id не нужен — действие само знает, что делать
  action?: ToastAction;
}

const MAX_TOASTS = 4;   // на десктопе одновременно; переполнение вытесняет самый старый

// Надзаголовок «кто · где»: персона → «Роль (Имя) · Проект», система → «Вид · Проект».
// Локальный тост 'error' использует TOAST_META.label и не показывает аватар персоны.
function eyebrowText(t: ToastItem): string {
  const who = hasPersona(t)
    ? notifPersonaLabel(t)
    : (TOAST_META[t.kind]?.label ?? KIND_LABELS[t.kind] ?? '');
  return t.projectName ? (who ? `${who} · ${t.projectName}` : t.projectName) : who;
}

// Подпись вида для NotificationAvatar: персональный аватар (чаты) либо плитка-индикатор
// системного вида. 'error' — локальный клиентский отказ, рисуется отдельной danger-плиткой
// в NotificationAvatar, чтобы визуально отличаться от обычных info-уведомлений.
function avatarKind(t: ToastItem): string {
  if (hasPersona(t)) return t.kind;
  return t.kind;
}

let nextId = 1;

function joinUserGroup() {
  const uid = readStoredUserId();
  if (uid) joinUser(uid).catch(() => {});
}

export function NotificationToasts({ onNavigate }: { onNavigate: (url: string) => void }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  // Закреплённое снимается только явно — и тогда помечается прочитанным, иначе всплыло
  // бы снова при следующем входе
  const dismiss = (t: ToastItem) => {
    setToasts(prev => prev.filter(x => x.id !== t.id));
    if (t.sticky && t.notificationId)
      markRead(t.notificationId).then(() => loadUnreadCount()).catch(() => {});
  };

  const openToast = (t: ToastItem) => {
    if (!t.url) return;
    dismiss(t);
    onNavigate(t.url);
  };

  useEffect(() => {
    joinUserGroup();
    const offReconnect = onReconnected(joinUserGroup);
    // Таймеры уходов: реестр нужен, чтобы размонтирование снимало их все (иначе
    // висящий setTimeout дёрнул бы setState размонтированного компонента)
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const pushToast = (t: Omit<ToastItem, 'id'>) => {
      const item: ToastItem = { id: nextId++, ...t };
      // Мобильность берём СВЕЖЕЙ (isMobileViewport), а не из useIsMobile: pushToast
      // живёт в подписке с пустыми зависимостями и держал бы устаревший флаг.
      const mobile = isMobileViewport();
      // Одно и то же серверное уведомление (живое + загруженное при входе) — один тост
      setToasts(prev => item.notificationId && prev.some(x => x.notificationId === item.notificationId)
        ? prev : nextToastList(prev, item, mobile, MAX_TOASTS));
      const ms = autoDismissMs(item.kind, item.sticky, mobile);
      if (ms !== null) {
        const timer = setTimeout(() => {
          timers.delete(timer);
          // Сверка по id: таймер старого тоста не гасит уже заменивший его новый
          // (на мобиле старый снят правилом ещё на замене, но его таймер ещё жив)
          setToasts(prev => prev.filter(x => x.id !== item.id));
        }, ms);
        timers.add(timer);
      }
    };
    const off = onMessage(msg => {
      if (msg.type !== 'notification') return;
      pushToast({
        title: msg.title, body: msg.body, url: msg.url, kind: msg.kind,
        personaId: msg.personaId, personaName: msg.personaName, personaRole: msg.personaRole,
        personaColor: msg.personaColor, projectName: msg.projectName,
        notificationId: msg.notificationId, sticky: msg.sticky,
      });
    });
    // Закреплённые, пришедшие, пока вкладка была закрыта, — показываем при входе
    loadUnreadSticky()
      .then(list => list.forEach(n => pushToast({
        title: n.title, body: n.body, url: n.url, kind: n.kind,
        personaId: n.personaId, personaName: n.personaName, personaRole: n.personaRole,
        personaColor: n.personaColor, projectName: n.projectName,
        notificationId: n.id, sticky: true,
      })))
      .catch(() => {});
    // Локальные тосты (клиентские события без сервера)
    const onLocal = (e: Event) => {
      const d = (e as CustomEvent<LocalToast>).detail;
      pushToast({ title: d.title, body: d.body, kind: d.kind ?? 'info', action: d.action });
    };
    window.addEventListener('cc-local-toast', onLocal);
    return () => {
      off(); offReconnect(); window.removeEventListener('cc-local-toast', onLocal);
      for (const timer of timers) clearTimeout(timer);
    };
  }, []);

  // Поднятая шторка панели генерации держит шапку в зоне тостов: тосты уходят под её слой
  const sheetRaised = useGenSheetRaised();
  const isMobile = useIsMobile();
  // Нижняя кромка мобильной строки: над препятствием низа (таббар/композер). Меряем,
  // только пока тост виден и раскладка мобильная — на десктопе строки нет вовсе
  const bottomInset = useBottomObstacleInset(isMobile && toasts.length > 0);

  if (toasts.length === 0) return null;
  // Мобильная ветка: одна строка над таббаром или композером (правило «один на экране»
  // держит в списке ровно последний тост — берём его)
  if (isMobile) {
    const t = toasts[toasts.length - 1];
    return (
      <MobileToastRow
        t={t}
        bottom={bottomInset}
        onDismiss={dismiss}
        onAction={x => { x.action?.onClick(); setToasts(prev => prev.filter(y => y.id !== x.id)); }}
      />
    );
  }
  return (
    <ToastStack
      items={toasts}
      sheetRaised={sheetRaised}
      onOpen={openToast}
      onDismiss={dismiss}
      onAction={t => { t.action?.onClick(); setToasts(prev => prev.filter(x => x.id !== t.id)); }}
    />
  );
}

// Нижняя кромка мобильной строки тоста: расстояние от низа окна до вершины самого
// высокого препятствия низа — таббара разделов, композера чата или FAB «+ Новый чат»
// (слот 'fab' реестра fabObstacle; тост не имеет права лечь на кнопку — дефект d5b40e33).
// Замер — как у плавающей AI-кнопки: подписка на смену узлов + ResizeObserver (композер
// растёт от текста, FAB появляется с готовностью списка). Пусто — 0: строка сядет над
// safe-area (env() в самом bottom).
function useBottomObstacleInset(active: boolean): number {
  const [inset, setInset] = useState(0);
  useEffect(() => {
    if (!active) return;
    let ro: ResizeObserver | null = null;
    const measure = () => {
      const live = getToastObstacles()
        .map(n => n.getBoundingClientRect())
        .filter(r => r.width > 0 || r.height > 0);
      if (!live.length) { setInset(0); return; }
      const topEdge = Math.min(...live.map(r => r.top));
      setInset(Math.max(0, window.innerHeight - topEdge));
    };
    const attach = () => {
      ro?.disconnect();
      const obs = getToastObstacles();
      if (obs.length && typeof ResizeObserver === 'function') {
        ro = ro ?? new ResizeObserver(measure);
        for (const n of obs) ro.observe(n);
      }
      measure();
    };
    const unsub = subscribeFabObstacle(attach);
    window.addEventListener('resize', measure);
    const vv = window.visualViewport;
    vv?.addEventListener('resize', measure);
    attach();
    return () => {
      unsub(); ro?.disconnect();
      window.removeEventListener('resize', measure);
      vv?.removeEventListener('resize', measure);
    };
  }, [active]);
  return inset;
}

// Мобильная строка тоста (primitives.md «Тост», Ф4): одна строка от 48 над композером
// или таббаром — иконка тона, текст, действие-текст 40, крестик 40. Заливка navInk
// (как активная плашка таббара), тон — иконкой. Не перехватывает клики: строка
// pointer-events:none, контролы — auto (тот же приём, что у десктопного стека).
// Ошибка — role=alert и живёт 8 с вместо 4 (успевает прочитаться), но не бессрочно;
// обычный — role=status и 4 с. Крестик снимает раньше срока.
function MobileToastRow({ t, bottom, onDismiss, onAction }: {
  t: ToastItem;
  bottom: number;
  onDismiss: (t: ToastItem) => void;
  onAction: (t: ToastItem) => void;
}) {
  const isError = t.kind === 'error';
  const tone = isError ? C.danger : t.kind === 'success' ? C.success : C.info;
  const ToneIcon = isError ? AlertCircle : t.kind === 'success' ? CheckCircle2 : Info;
  return (
    <div
      data-testid="toast"
      role={isError ? 'alert' : 'status'}
      style={{
        position: 'fixed', left: SP.sm, right: SP.sm,
        // bottom уже включает safe-area (rect таббара/композера его несёт);
        // max() страхует случаем без препятствия — строка не уедет под home-indicator
        bottom: `calc(max(${bottom}px, env(safe-area-inset-bottom, 0px)) + ${SP.sm}px)`,
        minHeight: 48, display: 'flex', alignItems: 'center', gap: SP.sm,
        padding: `0 ${SP.xxs}px 0 ${SP.md}px`,
        background: C.navInk, color: C.onNavInk,
        borderRadius: R.xl, boxShadow: SHADOW.dropdown,
        fontFamily: FONT.sans, fontSize: FS.md,
        // Слой тоста — Z.toast: виден поверх полноэкранных шторок (Z.modal), включая
        // мобильную панель рельса с fillHeight (продуктовое решение Андрея). Раньше
        // строка стояла ниже шторок (К6, аудит 87845a16) — тогда закреплённое
        // уведомление висело поверх бессрочно; теперь sticky уходит через 4 с, ошибка —
        // через 8 с (autoDismissMs), поэтому ничто не висит на шторке бессрочно и не
        // перехватывает тапы по её футеру дольше этого срока. Клики строка не
        // перехватывает: pointer-events:none у строки, auto — только у её контролов. FAB «+ Новый чат»
        // (z 2, ChatsPage) не пересекается со строкой по геометрии: bottomInset
        // меряется по getToastObstacles() (слот 'fab') и садится над кнопкой
        // (дефект d5b40e33). Зазор до таббара/композера — отдельная ступень, не слой.
        zIndex: Z.toast, pointerEvents: 'none',
      }}
    >
      <span style={{ display: 'flex', flexShrink: 0, color: tone }}>
        <ToneIcon size={18} strokeWidth={ICON_STROKE} />
      </span>
      {/* Одна строка: заголовок полужирным, тело через «·»; длинное — под ellipsis */}
      <span style={{
        flex: 1, minWidth: 0,
        whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
      }}>
        <b style={{ fontWeight: 600 }}>{t.title}</b>
        {t.body && t.body !== t.title ? ` · ${t.body}` : ''}
      </span>
      {t.action && (
        <button
          type="button"
          onClick={() => onAction(t)}
          style={{
            flexShrink: 0, minWidth: 40, height: 40, border: 'none', background: 'none',
            cursor: 'pointer', color: C.onNavInk, fontFamily: FONT.sans,
            fontSize: FS.md, fontWeight: 600, padding: `0 ${SP.xs}px`,
            pointerEvents: 'auto',
          }}
        >
          {t.action.label}
        </button>
      )}
      <button
        type="button"
        onClick={() => onDismiss(t)}
        aria-label="Скрыть уведомление"
        title="Закрыть"
        style={{
          flexShrink: 0, width: 40, height: 40, border: 'none', background: 'none',
          cursor: 'pointer', color: C.onNavInk,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          pointerEvents: 'auto',
        }}
      >
        <X size={18} strokeWidth={ICON_STROKE} />
      </button>
    </div>
  );
}

// Слой тостов — только вид, без состояния и подписок: правило «тост не перехватывает
// клики интерфейса» должно проверяться рендером. Слой и карточка — pointer-events:none:
// тост висит над интерфейсом, но нажатию не мешает (тот же приём, что у «призрака»
// разделителя в PanelZone). Кликабельны контролы карточки: ✕, «Открыть», действие.
export function ToastStack({ items, sheetRaised, onOpen, onDismiss, onAction }: {
  items: ToastItem[];
  sheetRaised: boolean;
  onOpen: (t: ToastItem) => void;
  onDismiss: (t: ToastItem) => void;
  onAction: (t: ToastItem) => void;
}) {
  if (items.length === 0) return null;
  return (
    <div data-testid="toast-layer" style={{
      // Слой тоста — Z.toast, выше модалок и их поповеров (Z.modal + 1): это осознанно.
      // Тост — уведомление, его должны быть видно в том числе поверх полноэкранной
      // модалки (Modal size="fullscreen" — редакторы картинок/видео/аудио). Слой и
      // карточка — pointer-events:none, нажатие проходит сквозь тело тоста, НО контролы
      // карточки (✕, «Открыть», действие) — pointer-events:auto; у полноэкранной модалки
      // крестик стоит в правом верхнем углу экрана, ровно в зоне тоста (top:14, right:14,
      // ширина до 360), — карточка перекрывает его и перехватывает клик: обычная 8 с,
      // а закреплённая (sticky на десктопе по таймеру не уходит) — до ✕. Принятый
      // размен: видимость уведомления выше. sheetRaised опускает тост только под
      // шторку генерации (Z.modal - 1 — её шапка сидит в зоне тостов).
      position: 'fixed', top: 14, right: 14, zIndex: sheetRaised ? Z.modal - 1 : Z.toast,
      display: 'flex', flexDirection: 'column', gap: 10,
      maxWidth: 'min(360px, calc(100vw - 28px))',
      pointerEvents: 'none',
    }}>
      {items.map(t => {
        const eyebrow = eyebrowText(t);
        // 'error' — клиентский отказ (текст сервера в body). Рамка danger, чтобы
        // оператор не перепутал с обычным info
        const isError = t.kind === 'error';
        return (
          <div
            key={t.id}
            data-testid="toast"
            style={{
              display: 'flex', gap: SP.md, alignItems: 'flex-start',
              padding: '13px 15px',
              background: C.bgCard,
              border: `1px solid ${isError ? C.dangerBorder : C.border}`,
              borderRadius: R.xl, boxShadow: SHADOW.dropdown,
              pointerEvents: 'none',
            }}
          >
            <div style={{ marginTop: 1, flexShrink: 0 }}>
              <NotificationAvatar
                personaId={t.personaId}
                personaName={t.personaName}
                personaColor={t.personaColor}
                kind={avatarKind(t)}
                size={36}
              />
            </div>
            <div style={{ minWidth: 0, flex: 1 }}>
              {eyebrow && (
                <div style={{
                  fontFamily: FONT.sans, fontSize: FS.xs, color: C.textMuted,
                  marginBottom: SP.xxs,
                  whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                }}>
                  {eyebrow}
                </div>
              )}
              <div style={{
                fontFamily: FONT.sans, fontSize: FS.base, fontWeight: 700,
                color: isError ? C.danger : C.textHeading,
                whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
              }}>
                {t.title}
              </div>
              <div style={{
                fontFamily: FONT.sans, fontSize: FS.sm,
                color: isError ? C.dangerText : C.textSecondary,
                marginTop: SP.xxs,
                overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical',
              }}>
                {t.body}
              </div>
              {/* Адрес уведомления — переход остаётся явной кнопкой: сама карточка клики
                  не принимает. Форма та же, что у кнопки-действия ниже: accent-цветом,
                  без заливки */}
              {t.url && (
                <div style={{ marginTop: SP.sm, display: 'flex', justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    data-testid="toast-open"
                    onClick={() => onOpen(t)}
                    style={{
                      border: 'none', background: 'none', cursor: 'pointer', padding: 0,
                      color: C.accent, fontFamily: FONT.sans, fontWeight: 600,
                      fontSize: FS.sm, lineHeight: 1.2, pointerEvents: 'auto',
                    }}
                  >
                    Открыть
                  </button>
                </div>
              )}
              {t.action && (
                // Кнопка-действие — справа под body, на своей строке («Отменить» в тосте
                // архивации): зовёт свой колбэк и снимает тост. Курсор pointer — только
                // на ней
                <div style={{ marginTop: SP.sm, display: 'flex', justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    onClick={() => onAction(t)}
                    style={{
                      border: 'none', background: 'none', cursor: 'pointer', padding: 0,
                      color: C.accent, fontFamily: FONT.sans, fontWeight: 600,
                      fontSize: FS.sm, lineHeight: 1.2, pointerEvents: 'auto',
                    }}
                  >
                    {t.action.label}
                  </button>
                </div>
              )}
            </div>
            <button
              onClick={() => onDismiss(t)}
              title="Закрыть"
              style={{
                border: 'none', background: 'none', cursor: 'pointer', padding: 2,
                color: C.textMuted, fontSize: 13, lineHeight: 1, fontFamily: FONT.sans, flexShrink: 0,
                display: 'flex', alignItems: 'center', pointerEvents: 'auto',
              }}
            >
              <X size={13} strokeWidth={ICON_STROKE} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
