import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, ExternalLink, Play, RefreshCw, Square, TerminalSquare } from 'lucide-react';
import { Badge, Button, EmptyState, Modal } from './ui';
import type { BadgeTone } from './ui';
import { IconButton } from './ui/IconButton';
import { MobileToolbarHeader } from './Toolbar';
import { canOpenAdminScreen } from './avatarMenuGates';
import { api, type RemoteCommandAction, type RemoteCommandResult, type RemoteCommandState } from '../lib/api';
import { C, FONT, FS, MODAL_W, R, SP, Z } from '../lib/design';
import { ICON_SIZE, ICON_STROKE } from './ui/icons';
import { useIsMobile } from '../lib/breakpoints';

// Серверный замок фичи С ПРИЧИНОЙ: 'on' — открыт, 'disabled' — рубильник
// выключен (RemoteCommands), 'empty' — в конфиге нет ни одной команды,
// 'unknown' — сервер не ответил на статус-запрос. Раньше экран получал один
// boolean (enabled && список непуст) и подписывал обе серверные причины как
// «выключено на сервере» — формулировка врала (хвосты ревью R-Хв, R-Хвм)
export type RemoteServerLock = 'on' | 'disabled' | 'empty' | 'unknown';

interface Props {
  // Роль текущего пользователя: прямой маршрут в экран (в обход меню аватара)
  // отбивается на месте — инвариант «пульт видит только админ»
  isAdmin: boolean;
  // Серверный замок фичи с причиной: HubHeader спрашивает статус-эндпоинт и
  // различает рубильник и пустой список. Закрыт — экран отказывает даже админу,
  // тот же замок, что у пункта меню
  serverLock: RemoteServerLock;
  onClose: () => void;
}

// Как часто переспрашиваем состояние, пока по действию идёт ЧУЖАЯ операция (второе окно,
// соседний админ). Свою мы не поллим вовсе — её итог придёт ответом на тот же запрос.
// Дёшево: refresh во время busy не берёт gate и не исполняет команд, а отдаёт кэш.
const BUSY_POLL_MS = 2500;

// Подписи состояний. `unknown` — это «проверить не удалось», а не «остановлен»: пульт
// обязан говорить об этом словами, иначе человек прочитает честное незнание как поломку.
const STATE_TEXT: Record<RemoteCommandState, string> = {
  running: 'Запущен',
  stopped: 'Остановлен',
  unknown: 'Состояние неизвестно',
};

const STATE_TONE: Record<RemoteCommandState, BadgeTone> = {
  running: 'success',
  stopped: 'neutral',
  unknown: 'warning',
};

// Пояснение к состоянию, когда сервер не приложил своего detail. Для unknown оно
// обязательно: бейдж один, а причин у незнания много.
const STATE_HINT: Partial<Record<RemoteCommandState, string>> = {
  unknown: 'Проверить состояние не удалось — команда проверки не отработала.',
};

export function RemoteCommandsModal({ isAdmin, serverLock, onClose }: Props) {
  const isMobile = useIsMobile();
  const denied = !canOpenAdminScreen(isAdmin, serverLock === 'on');
  const [actions, setActions] = useState<RemoteCommandAction[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Причина по действию: короткий итог последней операции или отказ сервера
  const [details, setDetails] = useState<Record<string, string | null>>({});
  // Операции, запущенные ИЗ ЭТОГО окна. Отдельно от serverside busy: по ним не нужен
  // поллинг (ответ придёт сам), а кнопки обязаны показывать спиннер сразу по нажатию.
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const [openOutput, setOpenOutput] = useState<Record<string, boolean>>({});
  const [outputs, setOutputs] = useState<Record<string, string | null>>({});
  const alive = useRef(true);
  // Блокировка повторного вызова по действию: двойной тап «Запустить» (или
  // «Остановить») — один запрос. Ref, а не state: второй тап приходит до ре-рендера,
  // когда disabled на кнопке ещё не успел встать.
  const inFlight = useRef<Set<string>>(new Set());

  // StrictMode (main.tsx): mount → cleanup → setup. Флаг обязан восстанавливаться
  // в setup-фазе: иначе после remount список не грузится, а исходы операций и
  // блокировки кнопок не применяются (образец — usePaymentReminder.ts)
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  // Итог операции ложится поверх карточки: сервер уже прогнал Status и вернул конечное
  // состояние, второй запрос за ним не нужен.
  const applyResult = useCallback((key: string, r: RemoteCommandResult) => {
    if (!alive.current) return;
    setActions(list => list?.map(a => a.key === key ? {
      ...a,
      state: r.state,
      busy: r.busy ?? false,
      checkedAt: r.checkedAt ?? a.checkedAt,
      lastExitCode: r.lastExitCode ?? a.lastExitCode,
    } : a) ?? list);
    setDetails(d => ({ ...d, [key]: r.detail ?? null }));
  }, []);

  const refreshOne = useCallback(async (key: string) => {
    try {
      applyResult(key, await api.remoteCommands.refresh(key));
    } catch (e) {
      if (alive.current) setDetails(d => ({ ...d, [key]: (e as Error).message || 'Обновить состояние не вышло.' }));
    }
  }, [applyResult]);

  // Стартовый снимок: список отдаёт КЭШ статуса, команд не исполняет. Свежесть догоняем
  // явным refresh — по одному действию за раз, чтобы открытие пульта не порождало
  // N процессов на машине разом.
  useEffect(() => {
    // Отказанный доступ не дёргаем статус: ручка админская
    if (denied) return;
    let stopped = false;
    void (async () => {
      let snapshot: RemoteCommandAction[];
      try {
        const s = await api.remoteCommands.status();
        if (!alive.current || stopped) return;
        snapshot = s.enabled ? s.actions : [];
        setActions(snapshot);
      } catch {
        if (alive.current) setError('Не удалось прочитать список действий.');
        return;
      }
      for (const a of snapshot) {
        if (!alive.current || stopped) return;
        await refreshOne(a.key);
      }
    })();
    return () => { stopped = true; };
  }, [denied, refreshOne]);

  // Чужая операция: пока сервер говорит busy, переспрашиваем — иначе второе окно так и
  // осталось бы с надписью «идёт операция» до ручного обновления.
  const busyKeys = (actions ?? []).filter(a => a.busy && !pending[a.key]).map(a => a.key).join(',');
  useEffect(() => {
    if (!busyKeys) return;
    const id = setInterval(() => {
      for (const key of busyKeys.split(',')) void refreshOne(key);
    }, BUSY_POLL_MS);
    return () => clearInterval(id);
  }, [busyKeys, refreshOne]);

  const run = useCallback(async (key: string, op: 'start' | 'stop') => {
    // Блокировка: двойной тап по действию — один запрос (см. inFlight выше)
    if (inFlight.current.has(key)) return;
    inFlight.current.add(key);
    setPending(p => ({ ...p, [key]: true }));
    setDetails(d => ({ ...d, [key]: null }));
    try {
      applyResult(key, await api.remoteCommands[op](key));
    } catch (e) {
      if (!alive.current) return;
      setDetails(d => ({ ...d, [key]: (e as Error).message || 'Команда отклонена сервером.' }));
      // Отказ (409 «занято», 404, обрыв) ничего не говорит о состоянии действия —
      // спрашиваем сервер, вместо того чтобы догадываться.
      await refreshOne(key);
    } finally {
      inFlight.current.delete(key);
      if (alive.current) setPending(p => ({ ...p, [key]: false }));
    }
  }, [applyResult, refreshOne]);

  const toggleOutput = useCallback(async (key: string) => {
    const willOpen = !openOutput[key];
    setOpenOutput(o => ({ ...o, [key]: willOpen }));
    if (!willOpen) return;
    try {
      const { text } = await api.remoteCommands.output(key);
      if (alive.current) setOutputs(o => ({ ...o, [key]: text }));
    } catch {
      if (alive.current) setOutputs(o => ({ ...o, [key]: null }));
    }
  }, [openOutput]);

  const empty = actions !== null && actions.length === 0;

  // Причина отказа разведена по статусу: «не админ», «рубильник выключен на
  // сервере», «список команд пуст» и «сервер не ответил» — serverLock различает
  // их, один текст называл бы причину неверно. Сравнение ЯВНОЕ по каждому
  // статусу: третья ветка «по умолчанию» подписала бы 'on' как «список пуст» —
  // ложь (хвост R-Хвм). 'on' — не причина отказа (denied=false), текст не
  // показывается. Один и тот же в обеих ветках (мобильной и десктопной).
  const deniedText = !isAdmin
    ? 'Экран недоступен: пульт управления — только для администратора.'
    : serverLock === 'disabled'
      ? 'Экран недоступен: пульт управления выключен на сервере (RemoteCommands).'
      : serverLock === 'empty'
        ? 'Экран недоступен: на сервере не заведено ни одной команды пульта — список команд пуст.'
        : serverLock === 'unknown'
          ? 'Экран недоступен: сервер не ответил — список команд пульта проверить не удалось.'
          : ''; // 'on': denied=false, текст не показывается

  // Мобильная ветка (screens-hub.md «remote»): экран со своим «назад», процессы
  // строками 56: имя, способ запуска, слово-метка и отдельная цель 40 справа
  // «Запустить / Остановить»; строка сама не нажимается.
  if (isMobile) {
    return (
      <div style={{
        position: 'fixed', inset: 0, zIndex: Z.modal, background: C.bgMain,
        display: 'flex', flexDirection: 'column',
      }}>
        <MobileToolbarHeader title="Пульт управления" onBack={onClose} backLabel="Назад" />
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: `0 ${SP.lg}px ${SP.xxl}px` }}>
          {denied ? (
            <div style={{ padding: `${SP.xl}px 0`, color: C.textMuted, fontSize: FS.base, lineHeight: 1.5 }}>
              {deniedText}
            </div>
          ) : (
            <>
              {error && <div style={{ color: C.danger, fontSize: FS.base, padding: `${SP.md}px 0 0` }}>{error}</div>}

              {actions === null && !error && (
                <div aria-busy="true" aria-label="Загрузка команд" style={{ paddingTop: SP.sm }}>
                  {[0, 1, 2].map(i => (
                    <div key={i} style={{
                      display: 'flex', alignItems: 'center', gap: SP.md, minHeight: 56,
                      padding: `${SP.sm}px 0`, borderBottom: `1px solid ${C.borderLight}`,
                    }}>
                      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <div style={{ height: 13, width: '45%', borderRadius: R.sm, background: C.bgSelected }} />
                        <div style={{ height: 11, width: '30%', borderRadius: R.sm, background: C.bgSelected }} />
                      </div>
                      <div style={{ width: 40, height: 40, borderRadius: R.lg, background: C.bgSelected, flexShrink: 0 }} />
                    </div>
                  ))}
                </div>
              )}

              {empty && (
                <div style={{ padding: `${SP.xl}px 0` }}>
                  <EmptyState
                    icon={<TerminalSquare size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
                    title="Команд нет"
                    subtitle="Действия заводятся только в appsettings.Local.json на сервере — из веб-морды их не добавить."
                  />
                </div>
              )}

              {actions !== null && actions.length > 0 && (
                <div style={{ paddingTop: SP.sm }}>
                  {actions.map(a => (
                    <MobileActionRow
                      key={a.key}
                      action={a}
                      detail={details[a.key] ?? null}
                      pending={!!pending[a.key]}
                      outputOpen={!!openOutput[a.key]}
                      output={outputs[a.key] ?? null}
                      onRun={op => void run(a.key, op)}
                      onRefresh={() => void refreshOne(a.key)}
                      onToggleOutput={() => void toggleOutput(a.key)}
                    />
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    );
  }

  return (
    <Modal width={MODAL_W.form} title="Пульт управления" onClose={onClose}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: SP.md, fontSize: FS.base, color: C.textPrimary }}>
        {/* Отказ — и на десктопе: прямой маршрут в окно (в обход меню аватара) отбивается
            на месте, тот же canOpenAdminScreen, что и у мобильной ветки */}
        {denied ? (
          <div style={{ color: C.textMuted, lineHeight: 1.5 }}>{deniedText}</div>
        ) : (
          <>
            {error && <div style={{ color: C.danger }}>{error}</div>}

            {actions === null && !error && <div style={{ color: C.textMuted }}>Читаю состояние…</div>}

            {empty && (
              <div style={{ color: C.textMuted, lineHeight: 1.5 }}>
                Действий нет. Список объявляется в конфиге сервера на диске
                (<code>RemoteCommands</code> в <code>appsettings.Local.json</code>) и применяется
                после его перезапуска — из веб-морды команды не заводятся.
              </div>
            )}

            {actions !== null && actions.length > 0 && (
              <>
                <div style={{ color: C.textMuted, lineHeight: 1.5 }}>
                  Действия объявлены в конфиге сервера; отсюда их можно только запускать и
                  останавливать. Состояние сервер берёт из команды проверки, а не из памяти,
                  поэтому оно честно и после его перезапуска.
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
                  {actions.map(a => (
                    <ActionCard
                      key={a.key}
                      action={a}
                      detail={details[a.key] ?? null}
                      pending={!!pending[a.key]}
                      isMobile={isMobile}
                      outputOpen={!!openOutput[a.key]}
                      output={outputs[a.key] ?? null}
                      onRun={op => void run(a.key, op)}
                      onRefresh={() => void refreshOne(a.key)}
                      onToggleOutput={() => void toggleOutput(a.key)}
                    />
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

// Вторичная текстовая кнопка мобильной строки пульта: цель 40 (TB.iconHitMobile)
const mobileSecondaryBtn: React.CSSProperties = {
  minHeight: 40, padding: `0 ${SP.md}px`, borderRadius: R.lg,
  border: `1px solid ${C.border}`, background: 'transparent', color: C.textSecondary,
  fontFamily: FONT.sans, fontSize: FS.sm, fontWeight: 500, cursor: 'pointer',
  display: 'flex', alignItems: 'center', gap: SP.xs,
};

// Строка 56 мобильного пульта (каркас Г, screens-hub.md «remote»): имя, способ
// запуска, слово-метка состояния и отдельная цель 40 справа. Строка сама не цель —
// нажимается только кнопка действия; вторичные («Обновить», «Вывод», «Открыть») —
// отдельным рядом под строкой, тоже цели 40.
function MobileActionRow({ action, detail, pending, outputOpen, output, onRun, onRefresh, onToggleOutput }: {
  action: RemoteCommandAction;
  detail: string | null;
  pending: boolean;
  outputOpen: boolean;
  output: string | null;
  onRun: (op: 'start' | 'stop') => void;
  onRefresh: () => void;
  onToggleOutput: () => void;
}) {
  const busy = pending || action.busy;
  const running = action.state === 'running';
  const hint = detail ?? STATE_HINT[action.state] ?? null;
  // Слово-метка вместо бейджа: состояние читается словом, цвет — токеном статуса
  const stateColor = busy
    ? C.info
    : action.state === 'running' ? C.success
      : action.state === 'stopped' ? C.textMuted : C.warning;

  return (
    <div style={{ borderBottom: `1px solid ${C.borderLight}`, padding: `${SP.sm}px 0` }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: SP.md, minHeight: 56 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{
            fontSize: FS.md, fontWeight: 600, color: C.textHeading,
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}>
            {action.title}
          </div>
          <div style={{
            fontSize: FS.sm, color: C.textMuted,
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}>
            {action.mode === 'daemon' ? 'демон' : 'разовая'}
            {action.checkedAt ? ` · проверено ${formatChecked(action.checkedAt)}` : ''}
            {action.lastExitCode !== null ? ` · код выхода ${action.lastExitCode}` : ''}
          </div>
        </div>
        <span style={{ flexShrink: 0, fontSize: FS.sm, fontWeight: 600, color: stateColor }}>
          {busy ? 'Идёт операция…' : STATE_TEXT[action.state]}
        </span>
        <IconButton
          isMobile
          size="md"
          ariaLabel={`${running ? 'Остановить' : 'Запустить'}: ${action.title}`}
          title={running ? 'Остановить' : 'Запустить'}
          disabled={busy}
          onClick={() => onRun(running ? 'stop' : 'start')}
        >
          {running
            ? <Square size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            : <Play size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
        </IconButton>
      </div>
      {hint && (
        <div style={{ color: C.textMuted, fontSize: FS.sm, lineHeight: 1.5, whiteSpace: 'pre-wrap', paddingBottom: SP.xs }}>
          {hint}
        </div>
      )}
      <div style={{ display: 'flex', gap: SP.sm, paddingTop: SP.xs }}>
        <button type="button" style={mobileSecondaryBtn} onClick={onRefresh}>Обновить</button>
        <button type="button" style={mobileSecondaryBtn} onClick={onToggleOutput}>Вывод</button>
        {action.url && (
          <a
            href={action.url}
            target="_blank"
            rel="noopener noreferrer"
            title={action.url}
            style={{ ...mobileSecondaryBtn, textDecoration: 'none' }}
          >
            Открыть
          </a>
        )}
      </div>
      {outputOpen && (
        <pre style={{
          margin: `${SP.sm}px 0 0`, padding: SP.sm, borderRadius: R.md,
          background: C.termBg, color: C.termText,
          fontFamily: FONT.mono, fontSize: FS.xs, lineHeight: 1.5,
          maxHeight: 240, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word',
        }}>
          {output === null ? 'Вывода нет.' : output || 'Вывода нет.'}
        </pre>
      )}
    </div>
  );
}

interface CardProps {
  action: RemoteCommandAction;
  detail: string | null;
  pending: boolean;
  isMobile: boolean;
  outputOpen: boolean;
  output: string | null;
  onRun: (op: 'start' | 'stop') => void;
  onRefresh: () => void;
  onToggleOutput: () => void;
}

// Карточка одного действия. Accent-кнопки здесь нет вовсе, и это осознанно: действий на
// экране несколько и равноправных, а подсвеченная оранжевым кнопка в каждой карточке
// превратила бы дисциплину «один акцент на экран» в гирлянду.
function ActionCard({ action, detail, pending, isMobile, outputOpen, output, onRun, onRefresh, onToggleOutput }: CardProps) {
  const busy = pending || action.busy;
  const hint = detail ?? STATE_HINT[action.state] ?? null;

  return (
    <div style={{
      display: 'flex', flexDirection: 'column', gap: SP.sm,
      padding: SP.md, borderRadius: R.xl,
      background: C.bgCard, border: `1px solid ${C.borderLight}`,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap' }}>
        <div style={{ fontWeight: 600, flex: 1, minWidth: 0 }}>{action.title}</div>
        {busy
          ? <Badge tone="info" dot>Идёт операция…</Badge>
          : <Badge tone={STATE_TONE[action.state]} dot>{STATE_TEXT[action.state]}</Badge>}
      </div>

      {hint && (
        <div style={{ color: C.textMuted, fontSize: FS.sm, lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>
          {hint}
        </div>
      )}

      <div style={{ color: C.textMuted, fontSize: FS.xs }}>
        {action.checkedAt
          ? `Проверено ${formatChecked(action.checkedAt)}`
          : 'Ещё не проверялось'}
        {action.lastExitCode !== null && `, код выхода ${action.lastExitCode}`}
      </div>

      <div style={{ display: 'flex', gap: SP.sm, flexWrap: 'wrap' }}>
        <Button
          variant="ghost"
          size={isMobile ? 'md' : 'sm'}
          disabled={busy}
          loading={pending}
          leftIcon={<Play size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
          style={{ flex: isMobile ? 1 : undefined }}
          onClick={() => onRun('start')}
        >
          Запустить
        </Button>
        <Button
          variant="ghost"
          size={isMobile ? 'md' : 'sm'}
          disabled={busy}
          leftIcon={<Square size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
          style={{ flex: isMobile ? 1 : undefined }}
          onClick={() => onRun('stop')}
        >
          Остановить
        </Button>
        <Button
          variant="ghost"
          size={isMobile ? 'md' : 'sm'}
          title="Проверить состояние заново"
          // Кнопка НЕ блокируется по busy: refresh не берёт gate действия и во время чужой
          // операции честно отдаёт кэш с пометкой «занято»
          leftIcon={<RefreshCw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
          style={{ flex: isMobile ? 1 : undefined }}
          onClick={onRefresh}
        >
          Обновить
        </Button>
        {action.url && (
          <Button
            variant="ghost"
            size={isMobile ? 'md' : 'sm'}
            title={action.url}
            // Ссылка из конфига действия (например, vscode.dev/tunnel/…): открывается в новой
            // вкладке и не блокируется по busy — чтение страницы от состояния не зависит
            href={action.url}
            leftIcon={<ExternalLink size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
            style={{ flex: isMobile ? 1 : undefined }}
          >
            Открыть
          </Button>
        )}
      </div>

      <div>
        <Button
          variant="ghost"
          size="xs"
          leftIcon={outputOpen
            ? <ChevronDown size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            : <ChevronRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
          onClick={onToggleOutput}
        >
          Вывод
        </Button>
        {outputOpen && (
          <pre style={{
            margin: `${SP.sm}px 0 0`, padding: SP.sm, borderRadius: R.md,
            background: C.termBg, color: C.termText,
            fontFamily: FONT.mono, fontSize: FS.xs, lineHeight: 1.5,
            maxHeight: 240, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word',
          }}>
            {output === null ? 'Вывода нет.' : output || 'Вывода нет.'}
          </pre>
        )}
      </div>
    </div>
  );
}

// Время последней проверки — местное и без даты: пульт смотрят «сейчас», а полная метка
// в карточке только шумит.
function formatChecked(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
