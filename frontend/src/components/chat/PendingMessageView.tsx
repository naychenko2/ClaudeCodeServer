// === Сообщения, ждущие конца текущего хода ===
// Агент прислал сообщение (chats_send) в занятый чат: сервер принял его в очередь и
// доставит после хода. Показываем строкой-конвертом в конце ленты: лицо, имя, начало
// текста; клик раскрывает целиком, крестик отменяет доставку. Компактность важнее
// полноты: очередь бывает длинной, а стопка полноразмерных карточек читается как сбой.
//
// Пунктир C.dashed + утопленный фон — принятый в проекте язык «ещё не вещь» (кнопки
// «создать», зона дропа). Глухой прозрачности нет: приглушение несут рамка и фон,
// а opacity поверх C.textMuted роняла бы контраст подписей.
import { useEffect, useRef, useState } from 'react';
import { AlertCircle, ChevronDown, CloudOff, Inbox, Unplug, User } from 'lucide-react';
import { C, FONT, R, SP, FS } from '../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../ui/icons';
import { IconButton } from '../ui/IconButton';
import { Button } from '../ui/Button';
import { Badge } from '../ui/Badge';
import { PersonaAvatar } from '../../components/personas/PersonaAvatar';
import { UserAvatar } from '../ui/UserAvatar';
import { useMessageAuthor } from '../../features/projects/members/MessageAuthorLine';
import { AUTHOR_GONE_LABEL } from '../../features/projects/members/messageAuthor';
import { MarkdownContent } from './MarkdownContent';
import { MessageOriginChip } from '../MessageOriginChip';
import { getPersonaById, ensurePersonasLoaded } from '../../lib/personas';
import { personaLabel } from '../../lib/personaDisplay';
import { useAgentsRunning } from '../../lib/agentsPresence';
import { showToast } from '../../lib/toast';
import { denialTextOf } from '../../features/projects/members/participantGate';
import type { PendingChatMessage } from '../../lib/chatReducer';

// Длительность ухода строки после доставки/отмены — столько же держим её в DOM
const LEAVE_MS = 150;
// Высота раскрытого тела до кнопки «Показать целиком». Ограничиваем по пикселям, а не
// по строкам: в тексте бывают блоки кода и списки, и line-clamp резал бы их посередине
const BODY_MAX_H = 220;

// Превью в свёрнутой строке — plain: разметка в одну строку читается как мусор
// («## Итог», «**готово**», ```` ```ts ````). Снимаем самый частый синтаксис, текст оставляем.
function previewOf(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, '⟨код⟩')      // блоки кода — одним словом
    .replace(/`([^`]+)`/g, '$1')               // инлайн-код
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1') // ссылки и картинки — только текст
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')        // заголовки
    .replace(/^\s{0,3}>\s?/gm, '')             // цитаты
    .replace(/^\s*[-*+]\s+/gm, '')             // маркеры списка
    .replace(/(\*\*|__|\*|_|~~)/g, '')         // выделения
    .replace(/\s+/g, ' ')
    .trim();
}

// Компактное «ждёт N» — не «N минут назад»: речь о длительности ожидания, а не о
// моменте в прошлом, и место в строке ограничено
function waitedFor(iso: string): string {
  const sec = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (sec < 60) return `ждёт ${Math.floor(sec)} сек`;
  if (sec < 3600) return `ждёт ${Math.floor(sec / 60)} мин`;
  return `ждёт ${Math.floor(sec / 3600)} ч`;
}

interface RowProps {
  item: PendingChatMessage;
  // Отмена доставки; undefined — нет связи, вместо крестика показываем причину
  // Возвращает Promise: отказ по коду поднимается наверх — строка откатит отметку (useSession)
  onCancel?: (id: string) => void | Promise<unknown>;
  // false — отменять нельзя по роли (чужое в общем проекте): кнопки нет вовсе, а не «нет связи»
  cancelAllowed?: boolean;
  // Прервать идущий ход и доставить ЭТУ запись сейчас; undefined — нет связи, нет права
  // или активен цикл «до готово» (сервер ответил бы 409 loop_active)
  onPreempt?: (messageId: string) => void;
  isMobile?: boolean;
  // Строка уходит (доставлена или отменена) — гасим её перед снятием с DOM
  leaving?: boolean;
  // Нужен для признака «живые агенты в этом чате» — без него предупреждение у кнопки
  // перебоя показало бы ложь
  sessionId: string;
}

function PendingMessageRow({ item, onCancel, cancelAllowed = true, onPreempt, isMobile, leaving, sessionId }: RowProps) {
  // Предупреждаем только ради INLINE-агентов: фоновая команда (дев-сервер, watch) переживёт
  // Interrupt и сообщение о ней было бы ложью. Источник — стор agentsPresence, ветка _ids
  const agentsRunning = useAgentsRunning(sessionId);
  // Лицо отправителя: в не-персон-чате стор мог быть не загружен
  useEffect(() => { void ensurePersonasLoaded(); }, []);
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  // Пересчитываем «ждёт N» раз в 20с, пока строка висит
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick(n => n + 1), 20_000);
    return () => clearInterval(t);
  }, []);

  const sender = item.senderPersonaId ? getPersonaById(item.senderPersonaId) : null;
  // kind=user — своё сообщение, ждущее в «честной очереди»: подпись «Вы», без персоны и
  // чипа-источника (это не чужое входящее). Агентские строки (chats_send) — прежняя логика.
  const isUser = item.kind === 'user';
  // Чужое сообщение человека в общем проекте: аватар и имя автора вместо «Вы»
  // (свои, личный проект и записи без senderUserId — author = null)
  const author = useMessageAuthor(isUser ? item.senderUserId : undefined);
  // Ждёт устройство, а не конец хода: своя рамка, подпись и пояснение, перебоя нет
  const deviceWait = !!item.waitingForDevice;
  // Персона → её имя; иначе имя чата-отправителя; иначе нейтральная подпись
  const title = isUser ? (author ? author.name : 'Вы') : (sender ? personaLabel(sender) : (item.senderChatName || 'Входящее сообщение'));
  const preview = previewOf(item.text);

  const cancel = () => {
    if (!onCancel || cancelling) return;
    setCancelling(true);
    // Отметка «отменяем» оптимистична. Отказ по коду (not_sender — чужое сообщение, S2a-10b):
    // строка возвращается в живое состояние (сообщение всё ещё в очереди), причина — тостом,
    // по коду текстом клиента. Случай сети сюда не доходит: useSession глотает его молча,
    // снимок от сервера поправит.
    void Promise.resolve(onCancel(item.id)).catch((e: unknown) => {
      setCancelling(false);
      showToast('Очередь', denialTextOf(e) ?? 'Не удалось отменить сообщение');
    });
  };

  return (
    <div style={{
      border: `1px dashed ${deviceWait ? C.warning : C.dashed}`, borderRadius: R.lg, background: C.bgInset,
      // Уход и отмена — одинаково приглушают строку, чтобы подмена не «моргала»
      opacity: leaving ? 0 : cancelling ? 0.55 : 1,
      transform: leaving ? 'translateY(-2px)' : 'none',
      transition: `opacity ${LEAVE_MS}ms ease, transform ${LEAVE_MS}ms ease`,
    }}>
      <div
        onClick={() => setOpen(o => !o)}
        style={{
          display: 'flex', alignItems: 'center', gap: SP.sm,
          padding: `${SP.xs}px ${SP.xs}px ${SP.xs}px ${SP.sm}px`,
          cursor: 'pointer', minHeight: isMobile ? 44 : undefined,
        }}
      >
        {author
          ? <UserAvatar userId={author.userId} displayName={author.name} size={18} gone={author.gone} />
          : isUser
          ? <User size={ICON_SIZE.xs} strokeWidth={ICON_STROKE}
              style={{ color: C.textMuted, flexShrink: 0 }} />
          : sender
            ? <PersonaAvatar persona={sender} size={isMobile ? 24 : 20} />
            : <Inbox size={ICON_SIZE.xs} strokeWidth={ICON_STROKE}
                style={{ color: C.textMuted, flexShrink: 0 }} />}

        <span style={{
          fontSize: FS.sm, fontWeight: 600, color: C.textSecondary, flex: '0 1 auto',
          maxWidth: '38%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        }}>
          {title}
        </span>
        {author?.gone && (
          <span style={{ fontSize: FS.xs, color: C.textMuted, whiteSpace: 'nowrap', flexShrink: 0 }}>· {AUTHOR_GONE_LABEL}</span>
        )}

        {deviceWait && (
          <Badge tone="warning" size="xs" title="Уйдёт в работу, когда устройство проекта выйдет на связь"
            icon={<Unplug size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} aria-hidden />}>
            Ждёт устройство
          </Badge>
        )}

        {!isUser && item.senderOrigin && <MessageOriginChip origin={item.senderOrigin} style={{ flex: '0 0 auto' }} />}

        {/* Превью в одну строку — при раскрытии уступает место полному тексту */}
        {!open && (
          <span style={{
            flex: 1, minWidth: 0, fontSize: FS.sm, color: C.textMuted,
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}>
            {preview}
          </span>
        )}
        {open && <span style={{ flex: 1 }} />}

        {!isMobile && (
          <span style={{ fontSize: FS.xs, color: C.textMuted, whiteSpace: 'nowrap', flexShrink: 0 }}>
            {cancelling ? 'отменяем…' : waitedFor(item.enqueuedAt)}
          </span>
        )}

        <ChevronDown
          size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} aria-hidden
          style={{
            color: C.textMuted, flexShrink: 0,
            transform: open ? 'rotate(180deg)' : 'none', transition: 'transform 0.15s',
          }}
        />

        {!cancelAllowed ? null : onCancel ? (
          <span onClick={e => e.stopPropagation()} style={{ display: 'inline-flex', flexShrink: 0 }}>
            <IconButton
              onClick={cancel}
              disabled={cancelling}
              title="Не доставлять это сообщение"
              size={isMobile ? 'lg' : 'xs'}
              tone="danger"
            >
              <svg width={ICON_SIZE.xs} height={ICON_SIZE.xs} viewBox="0 0 24 24" fill="none"
                stroke="currentColor" strokeWidth={ICON_STROKE} strokeLinecap="round">
                <path d="M18 6 6 18" /><path d="m6 6 12 12" />
              </svg>
            </IconButton>
          </span>
        ) : (
          // Пропавший крестик читался бы как баг — показываем причину
          <CloudOff
            size={ICON_SIZE.xs} strokeWidth={ICON_STROKE}
            aria-label="Отмена недоступна: нет связи"
            style={{ color: C.textMuted, flexShrink: 0, marginRight: SP.xs }}
          />
        )}
      </div>

      {/* Тело — тот же Markdown, что и у доставленного сообщения: агенты шлют сюда код,
          списки и заголовки, а сырым текстом это читалось как мусор из звёздочек. Заодно
          при доставке карточка не «прыгает» — разметка уже отрисована так же. */}
      {open && (
        <div
          onClick={e => e.stopPropagation()}
          style={{
            padding: `0 ${SP.md}px ${SP.sm}px ${isMobile ? SP.md : 38}px`,
            fontSize: FS.base, color: C.textSecondary, wordBreak: 'break-word',
            ...(full ? {} : { maxHeight: BODY_MAX_H, overflow: 'hidden' }),
          }}
        >
          <MarkdownContent text={item.text} />
        </div>
      )}
      {open && deviceWait && (
        <div style={{
          padding: `0 ${SP.md}px ${SP.sm}px ${isMobile ? SP.md : 38}px`,
          fontSize: FS.xs, color: C.textMuted,
        }}>
          Устройство проекта не в сети — уйдёт в работу, когда оно выйдет на связь
        </div>
      )}
      {open && !deviceWait && (
        // Ход в очереди — свой или агентский: объясняем, почему карточка стоит, а не ушла
        // в работу, и даём явный перебой. Отправка сама ход не прерывает (иначе сделанная
        // им работа и токены выбрасываются) — «не жди, начинай сейчас» это отдельное
        // осознанное действие. На wire kind только 'user'|'agent': сервер мапит сюда и
        // Report, и агентские записи (PendingQueueService.VisiblePending), поэтому блок
        // открыт для всех, кроме ждущих устройство. Служебные записи восстановления
        // (SteerRestore/AgentSteerRestore) на wire неотличимы — их перебой сервер
        // отклоняет 409 not_preemptable, откат делает useSession.
        <>
          {/* Предупреждение о цене перебоя: при Interrupt гибнет процесс CLI вместе с
              живущими ВНУТРИ него inline-агентами. Workflow-агенты — отдельные процессы,
              они переживают прерывание, поэтому смотрим именно на _ids, а не на _commandIds
              (дев-сервер/watch там живут часами и «оборвутся» звучало бы ложно). Формулировка
              называет последствие, а не пугает абстрактно. Без живых агентов — пусто: кнопка
              выглядит ровно как раньше. */}
          {agentsRunning && onPreempt && (
            <div
              role="status"
              style={{
                margin: `${SP.xs}px ${SP.md}px 0 ${isMobile ? SP.md : 38}px`,
                padding: '8px 10px',
                background: C.warningBg, border: `1px solid ${C.warning}`,
                borderRadius: R.md,
                display: 'flex', alignItems: 'flex-start', gap: SP.sm,
                fontSize: FS.xs, color: C.warningText, fontFamily: FONT.sans, lineHeight: 1.45,
              }}
            >
              <AlertCircle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} aria-hidden
                style={{ color: C.warning, flexShrink: 0, marginTop: 2 }} />
              <span>Прервёт ход — работающие агенты оборвутся вместе с ним</span>
            </div>
          )}
          <div style={{
            padding: `0 ${SP.md}px ${SP.sm}px ${isMobile ? SP.md : 38}px`,
            display: 'flex', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap',
            fontSize: FS.xs, color: C.textMuted,
          }}>
            <span>{isUser
              ? (author ? `Уйдёт, когда агент ответит ${author.name}` : 'Уйдёт в работу, когда Claude закончит текущий шаг')
              : 'Уйдёт после текущего хода'}</span>
            {onPreempt && (
              <Button
                variant="ghost"
                size="xs"
                onClick={e => { e.stopPropagation(); onPreempt(item.id); }}
                title="Оборвать текущий ход, не дожидаясь его конца, и отправить это сообщение сейчас"
              >
                Прервать и отправить
              </Button>
            )}
          </div>
        </>
      )}
      {open && !full && item.text.length > 220 && (
        <div style={{ padding: `0 ${SP.md}px ${SP.sm}px ${isMobile ? SP.md : 38}px` }}>
          <button
            onClick={e => { e.stopPropagation(); setFull(true); }}
            style={{
              border: 'none', background: 'none', padding: 0, cursor: 'pointer',
              fontFamily: FONT.sans, fontSize: FS.xs, fontWeight: 600, color: C.textSecondary,
            }}
          >
            Показать целиком
          </button>
        </div>
      )}
    </div>
  );
}

interface Props {
  items: PendingChatMessage[];
  // Возвращает Promise: отказ по коду поднимается наверх — строка откатит отметку (useSession)
  onCancel?: (id: string) => void | Promise<unknown>;
  // Можно ли отменять именно это сообщение (отправитель или владелец проекта); не задано — можно
  canCancelItem?: (item: PendingChatMessage) => boolean;
  // Прервать ход ради конкретной записи (её id приходит в вызове); undefined — нет связи,
  // нет права или активен цикл «до готово»
  onPreempt?: (messageId: string) => void;
  isMobile?: boolean;
  // ID чата — чтобы рядок мог спросить «есть ли тут живые агенты» у agentsPresence
  sessionId: string;
}

// Держит ушедшие строки лишние 150мс, чтобы доставка/отмена не выглядела мгновенной
// подменой. Сервер шлёт очередь полным снимком, поэтому «ушедшие» вычисляются здесь.
export function PendingMessageList({ items, onCancel, canCancelItem, onPreempt, isMobile, sessionId }: Props) {
  const [leavingIds, setLeavingIds] = useState<string[]>([]);
  const [shown, setShown] = useState(items);
  const prevRef = useRef(items);

  useEffect(() => {
    const prev = prevRef.current;
    prevRef.current = items;
    const gone = prev.filter(p => !items.some(i => i.id === p.id));
    if (gone.length === 0) {
      setShown(items);
      // Отметки ухода гасим здесь же. Их снимал таймер ниже, но cleanup убивает его при
      // ЛЮБОЙ смене items — а переключение чата меняет их дважды подряд (у соседнего чата
      // своя очередь, и его вход в группу сразу приносит снимок). Без сброса строка,
      // вернувшаяся вместе с чатом, осталась бы висеть прозрачной до перезагрузки страницы.
      setLeavingIds(ids => (ids.length ? [] : ids));
      return;
    }

    // Показываем ушедшие ещё один кадр — с ними отработает transition
    setShown([...items, ...gone]);
    setLeavingIds(gone.map(g => g.id));
    const t = setTimeout(() => {
      setShown(items);
      setLeavingIds([]);
    }, LEAVE_MS);
    return () => clearTimeout(t);
  }, [items]);

  if (shown.length === 0) return null;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xs, marginTop: SP.sm }}>
      {shown.map(p => (
        <PendingMessageRow
          key={p.id}
          item={p}
          isMobile={isMobile}
          leaving={leavingIds.includes(p.id)}
          sessionId={sessionId}
          onCancel={onCancel}
          cancelAllowed={canCancelItem ? canCancelItem(p) : true}
          // Перебой адресный: preemptForPending(id) переставляет ЭТУ запись в голову с
          // сохранением порядка остальных, поэтому кнопка у каждой строки, а не только
          // у первой. Ждущие устройство стоят в хвосте снимка и перебоем не доставляются.
          // preemptable приходит с сервера (B3): false — служебная запись (восстановление
          // steer), сервер ответит 409 not_preemptable, кнопку не показываем. Нет поля
          // (старый сервер) — кнопка как раньше.
          onPreempt={!p.waitingForDevice && p.preemptable !== false ? onPreempt : undefined}
        />
      ))}
    </div>
  );
}
