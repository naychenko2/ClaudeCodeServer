import { useCallback, useEffect, useRef, useState } from 'react';
import { Power, RotateCcw, Moon } from 'lucide-react';
import { Button, ConfirmDialog, Modal } from './ui';
import { MobileToolbarHeader } from './Toolbar';
import { canOpenAdminScreen } from './avatarMenuGates';
import { api, type PowerActionKind, type PowerState } from '../lib/api';
import { C, FS, MODAL_W, SP, Z } from '../lib/design';
import { useIsMobile } from '../lib/breakpoints';
import { ICON_SIZE } from './ui/icons';

// Серверный замок фичи С ПРИЧИНОЙ: 'on' — открыт, 'disabled' — рубильник
// выключен (PowerControl:Enabled), 'unavailable' — машина не Windows,
// 'unknown' — сервер не ответил на статус-запрос. Раньше экран получал один
// boolean (enabled && available) и подписывал обе серверные причины как
// «выключено на сервере» — формулировка врала (хвосты ревью R-Хв, R-Хвм)
export type PowerServerLock = 'on' | 'disabled' | 'unavailable' | 'unknown';

interface Props {
  // Роль текущего пользователя: прямой маршрут в экран (в обход меню аватара)
  // отбивается на месте — инвариант «питание видит только админ»
  isAdmin: boolean;
  // Серверный замок фичи с причиной: HubHeader спрашивает статус-эндпоинт и
  // различает рубильник и не-Windows. Закрыт — экран отказывает даже админу,
  // тот же замок, что у пункта меню
  serverLock: PowerServerLock;
  onClose: () => void;
}

// Действия питания машины, на которой крутится продукт. Порядок — от самого разрушительного к
// самому безобидному, а главной (accent) кнопки здесь нет вовсе: ни одно из трёх не является
// «обычным» действием, и подсвеченная кнопка провоцировала бы нажать её не глядя.
const ACTIONS: { kind: PowerActionKind; label: string; icon: typeof Power; hint: string }[] = [
  { kind: 'shutdown', label: 'Выключить', icon: Power, hint: 'Машина погаснет. Поднять её удалённо будет нечем.' },
  { kind: 'restart', label: 'Перезагрузить', icon: RotateCcw, hint: 'Машина уйдёт в перезагрузку и вернётся сама.' },
  { kind: 'sleep', label: 'Усыпить', icon: Moon, hint: 'Машина уснёт; разбудить можно по сети или кнопкой.' },
];

// Мобильный порядок (макет hub.html#power): безобидные сверху, опасная — снизу и
// только через диалог.
const MOBILE_ACTIONS: { kind: PowerActionKind; label: string; icon: typeof Power }[] = [
  { kind: 'restart', label: 'Перезагрузить', icon: RotateCcw },
  { kind: 'sleep', label: 'Сон', icon: Moon },
  { kind: 'shutdown', label: 'Выключить', icon: Power },
];

const LABEL: Record<PowerActionKind, string> = {
  shutdown: 'Выключение',
  restart: 'Перезагрузка',
  sleep: 'Сон',
};

// Как часто пересчитываем оставшиеся секунды. Отсчёт локальный: сервер уже сказал, когда
// сработает, и лишний опрос ничего не уточнит.
const TICK_MS = 500;

export function PowerModal({ isAdmin, serverLock, onClose }: Props) {
  const isMobile = useIsMobile();
  const denied = !canOpenAdminScreen(isAdmin, serverLock === 'on');
  const [state, setState] = useState<PowerState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Мобильный диалог «Выключить?»: опасное действие только через подтверждение
  const [confirmShutdown, setConfirmShutdown] = useState(false);
  // Момент срабатывания как метка времени; null — ничего не запланировано
  const [runAt, setRunAt] = useState<number | null>(null);
  const [left, setLeft] = useState(0);
  const alive = useRef(true);
  // Блокировка повторного вызова: двойной тап по кнопке (или по подтверждению
  // диалога) — один запрос на действие. Ref, а не state: тапы приходят до ре-рендера.
  const inFlight = useRef<Set<PowerActionKind>>(new Set());

  // StrictMode (main.tsx): mount → cleanup → setup. Флаг обязан восстанавливаться
  // в setup-фазе: иначе после remount теряются и стартовый снимок, и исход действия
  // (образец — usePaymentReminder.ts)
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  // Стартовый снимок. Команду мог поставить кто-то другой (или это же окно до перезагрузки
  // страницы) — тогда открытое окно обязано показать чужой обратный отсчёт, а не форму выбора.
  // Отказанный доступ не дёргаем статус: ручка админская.
  useEffect(() => {
    if (denied) return;
    api.power.status()
      .then(s => {
        if (!alive.current) return;
        setState(s);
        if (s.pending) setRunAt(Date.now() + s.pending.secondsLeft * 1000);
      })
      .catch(() => { if (alive.current) setError('Не удалось прочитать состояние.'); });
  }, [denied]);

  // Обратный отсчёт. Когда он доходит до нуля, команда уже ушла машине: дальше окно ничего не
  // решает, поэтому просто говорит об этом (продукт вот-вот погаснет вместе с машиной).
  useEffect(() => {
    if (runAt === null) return;
    const tick = () => setLeft(Math.max(0, Math.ceil((runAt - Date.now()) / 1000)));
    tick();
    const id = setInterval(tick, TICK_MS);
    return () => clearInterval(id);
  }, [runAt]);

  const schedule = useCallback(async (action: PowerActionKind) => {
    if (inFlight.current.has(action)) return;
    inFlight.current.add(action);
    setError(null);
    setBusy(true);
    try {
      const accepted = await api.power.schedule(action);
      if (!alive.current) return;
      setRunAt(Date.now() + accepted.secondsLeft * 1000);
      setState(s => s ? { ...s, pending: { action, runAt: accepted.runAt, secondsLeft: accepted.secondsLeft, requestedBy: '' } } : s);
    } catch (e) {
      if (alive.current) setError((e as Error).message || 'Команда отклонена сервером.');
    } finally {
      inFlight.current.delete(action);
      if (alive.current) setBusy(false);
    }
  }, []);

  const cancel = useCallback(async () => {
    setError(null);
    setBusy(true);
    try {
      await api.power.cancel();
      if (!alive.current) return;
      setRunAt(null);
      setState(s => s ? { ...s, pending: null } : s);
    } catch (e) {
      if (alive.current) setError((e as Error).message || 'Отменить не вышло.');
    } finally {
      if (alive.current) setBusy(false);
    }
  }, []);

  const pendingAction = state?.pending?.action ?? null;
  const counting = runAt !== null && left > 0;
  const fired = runAt !== null && left === 0;

  // Причина отказа разведена по статусу: «не админ», «рубильник выключен на
  // сервере», «машина не Windows» и «сервер не ответил» — serverLock различает
  // их, один текст называл бы причину неверно. Сравнение ЯВНОЕ по каждому
  // статусу: третья ветка «по умолчанию» подписала бы 'on' как «недоступно на
  // этой машине» — ложь (хвост R-Хвм). 'on' — не причина отказа (denied=false),
  // текст не показывается. Один и тот же в обеих ветках (мобильной и десктопной).
  const deniedText = !isAdmin
    ? 'Экран недоступен: управление питанием компьютера — только для администратора.'
    : serverLock === 'disabled'
      ? 'Экран недоступен: управление питанием компьютера выключено на сервере (PowerControl:Enabled).'
      : serverLock === 'unavailable'
        ? 'Экран недоступен: управление питанием компьютера недоступно на этой машине — работает только на Windows.'
        : serverLock === 'unknown'
          ? 'Экран недоступен: сервер не ответил — состояние управления питанием компьютера проверить не удалось.'
          : ''; // 'on': denied=false, текст не показывается

  // Мобильная ветка (screens-hub.md «power»): экран со своим «назад», пояснение,
  // три кнопки 48 столбиком; «Выключить» — только через диалог с объяснением,
  // что пропадёт. Подтверждение — тост-отказ или отсчёт на месте.
  if (isMobile) {
    return (
      <div style={{
        position: 'fixed', inset: 0, zIndex: Z.modal, background: C.bgMain,
        display: 'flex', flexDirection: 'column',
      }}>
        <MobileToolbarHeader title="Питание компьютера" onBack={onClose} backLabel="Назад" />
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: `0 ${SP.lg}px ${SP.xxl}px` }}>
          {denied ? (
            <div style={{ padding: `${SP.xl}px 0`, color: C.textMuted, fontSize: FS.base, lineHeight: 1.5 }}>
              {deniedText}
            </div>
          ) : (
            <>
              {error && <div style={{ color: C.danger, fontSize: FS.base, padding: `${SP.md}px 0 0` }}>{error}</div>}

              {state && !state.available && (
                <div style={{ color: C.textMuted, fontSize: FS.base, lineHeight: 1.5, padding: `${SP.md}px 0 0` }}>
                  Машина сервера не умеет выполнять такие команды — управление питанием доступно только
                  на Windows.
                </div>
              )}

              {counting && (
                <>
                  <div style={{ fontSize: FS.base, lineHeight: 1.5, padding: `${SP.md}px 0` }}>
                    <b>{pendingAction ? LABEL[pendingAction] : 'Команда'}</b> через <b>{left} с</b>. Это
                    последняя возможность передумать: после срабатывания продукт станет недоступен, а
                    активные чаты и сессии оборвутся.
                  </div>
                  <Button variant="ghost" size="lg" fullWidth loading={busy} onClick={() => void cancel()}>
                    Отменить
                  </Button>
                </>
              )}

              {fired && (
                <div style={{ color: C.textMuted, fontSize: FS.base, lineHeight: 1.5, padding: `${SP.md}px 0` }}>
                  Команда ушла машине. Отменить её уже нельзя — если продукт ещё отвечает, значит
                  система только начала завершать работу.
                </div>
              )}

              {!counting && !fired && state?.available !== false && (
                <>
                  <p style={{ color: C.textMuted, fontSize: FS.base, lineHeight: 1.5, margin: `${SP.md}px 0 ${SP.lg}px` }}>
                    Команду отдаёт сам сервер. Действие сработает через {state?.delaySeconds ?? 60} с —
                    до этого его можно отменить. После выключения включить машину отсюда не получится.
                  </p>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: SP.md }}>
                    {MOBILE_ACTIONS.map(({ kind, label, icon: Icon }) => (
                      <Button
                        key={kind}
                        variant={kind === 'shutdown' ? 'danger' : 'ghost'}
                        size="lg"
                        fullWidth
                        disabled={busy || state === null}
                        leftIcon={<Icon size={ICON_SIZE.sm} strokeWidth={2} />}
                        onClick={() => {
                          if (kind === 'shutdown') setConfirmShutdown(true);
                          else void schedule(kind);
                        }}
                      >
                        {label}
                      </Button>
                    ))}
                  </div>
                </>
              )}
            </>
          )}
        </div>
        {confirmShutdown && (
          <ConfirmDialog
            title="Выключить компьютер?"
            subtitle="Сервер AI Home остановится, идущие ходы оборвутся. Включить машину отсюда не получится."
            confirmLabel="Выключить"
            confirmVariant="danger"
            onConfirm={() => { setConfirmShutdown(false); void schedule('shutdown'); }}
            onCancel={() => setConfirmShutdown(false)}
          />
        )}
      </div>
    );
  }

  return (
    <Modal width={MODAL_W.form} title="Питание компьютера" onClose={onClose} closeOnBackdrop={!counting}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: SP.md, fontSize: FS.base, color: C.textPrimary }}>
        {/* Отказ — и на десктопе: прямой маршрут в окно (в обход меню аватара) отбивается
            на месте, тот же canOpenAdminScreen, что и у мобильной ветки */}
        {denied ? (
          <div style={{ color: C.textMuted, lineHeight: 1.5 }}>{deniedText}</div>
        ) : (
          <>
            {error && <div style={{ color: C.danger }}>{error}</div>}

            {state && !state.available && (
              <div style={{ color: C.textMuted }}>
                Машина сервера не умеет выполнять такие команды — управление питанием доступно только
                на Windows.
              </div>
            )}

            {counting && (
              <>
                <div style={{ lineHeight: 1.5 }}>
                  <b>{pendingAction ? LABEL[pendingAction] : 'Команда'}</b> через <b>{left} с</b>. Это
                  последняя возможность передумать: после срабатывания продукт станет недоступен, а
                  активные чаты и сессии оборвутся.
                </div>
                <Button variant="ghost" fullWidth loading={busy} onClick={() => void cancel()}>
                  Отменить
                </Button>
              </>
            )}

            {fired && (
              <div style={{ color: C.textMuted, lineHeight: 1.5 }}>
                Команда ушла машине. Отменить её уже нельзя — если продукт ещё отвечает, значит
                система только начала завершать работу.
              </div>
            )}

            {!counting && !fired && state?.available !== false && (
              <>
                <div style={{ color: C.textMuted, lineHeight: 1.5 }}>
                  Действие сработает через {state?.delaySeconds ?? 60} с — до этого его можно отменить.
                  Несохранённые данные в открытых на машине программах будут потеряны: завершение
                  работы принудительное, спрашивать там некому.
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
                  {ACTIONS.map(({ kind, label, icon: Icon, hint }) => (
                    <div key={kind} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <Button
                        variant={kind === 'shutdown' ? 'danger' : 'ghost'}
                        fullWidth
                        disabled={busy || state === null}
                        leftIcon={<Icon size={ICON_SIZE.sm} strokeWidth={2} />}
                        onClick={() => void schedule(kind)}
                      >
                        {label}
                      </Button>
                      <div style={{ color: C.textMuted, fontSize: FS.sm, lineHeight: 1.4 }}>{hint}</div>
                    </div>
                  ))}
                </div>
              </>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
