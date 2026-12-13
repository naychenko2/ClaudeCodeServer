// K2-эфир (M2-W1V): адаптер и тело мобильной панели «Эфир» — шов для K2
// (реестр mobilePanelBodies.tsx подключает тело по ключу; входы S0/E2,
// реестры и шторка — интегратор).
//
// Тело НЕ владеет плеером: живой кадр в продукте ровно ОДИН и рисует его общий
// оверлей в App (features/video/VideoStageFrame) — тело отдаёт под него место
// (useVideoSlot), а выбор канала идёт штатным стором (lib/videoStage). Второй
// iframe не заводится ни при каких состояниях: канал, пауза и «где смотреть» —
// штатные механизмы раздела «Видео» (backend/ClaudeHomeServer.Video/CLAUDE.md).
// Слот — вида 'panel': единственный другой его потребитель — десктопная VideoPanel
// (features/video/VideoPanel.tsx:50), а она в мобильной ветке не смонтирована:
// WorkspacePage уходит в ранний мобильный рендер с MobilePanelSheet
// (WorkspacePage.tsx:3441) и до DesktopWorkspace (там живёт video-панель,
// WorkspacePage.tsx:4064) не доходит. Место одно (сверку ключей при подключении
// делает интегратор).
//
// Адаптер (чистые функции, без React): broadcastGate собирает цели из строк
// каталога — играбельность вычисляется из ответа (embeddable && embedUrl),
// порядок источников прежний (порядок каталога), дубли схлопываются по ключу
// «provider:id» — тому же пространству ключей, что у штатного плеера и
// избранного (lib/videoFavorites.channelKey). broadcastGateTarget резолвит
// ключ без отката на первую цель.
//
// Конкурентность (broadcastRace): запуск — ОТЛОЖЕННАЯ запись в стор. Поколение
// (genRef) растёт на каждом тапе и при смене чата/проекта/области; перед
// записью ответ сверяется с поколением и ключом возврата (область + чат):
// двойной тап схлопывается в один запуск, поздний A не заменяет B, ответ
// ушедшей области отбрасывается до показа. Ссылки на область и поколение
// обновляет LAYOUT-эффект — он флашится синхронно внутри коммита, до paint и
// до любых таймеров, поэтому таймер, сработавший между коммитом смены чата и
// флашем пассивных эффектов, уже видит НОВУЮ область: барьер стоит в коде, а
// не в удаче планировщика. Отказ источника (каталог не
// загрузился) показывается с причиной и ручным повтором; выбор в сторе при
// этом не сбрасывается — повтор находит тот же канал.
//
// События: смена канала — штатная (стор usePanelChannel); закрытие — через
// хозяина K2 (проп onClose). Тело НЕ подписывается на REVEAL-события (K6):
// внешний показ панели — епархия единственного слушателя хоста.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Radio, X } from 'lucide-react';
import type { VideoChannel } from '../../../types';
import { C, FONT, FS, R, SP } from '../../../lib/design';
import { IconButton } from '../../../components/ui';
import { ICON_SIZE, ICON_STROKE } from '../../../components/ui/icons';
import { ScreenErrorTile, SkeletonRows } from '../sheetScreenKit';
import { channelKey, loadLiveChannels, useLiveChannelsState } from '../../../lib/videoFavorites';
import { setPanelChannel, usePanelChannel, useVideoPlayerState } from '../../../lib/videoStage';
import { useVideoSlot } from '../../../features/video/useVideoSlot';
import { useAudioBusy } from '../../../features/video/useVideoFrame';

// ── Адаптер ────────────────────────────────────────────────────────────────────

// Цель эфира: канал штатного плеера под ключом «provider:id» — тем же ключом,
// которым каналы знают избранное и стор панели (lib/videoFavorites.channelKey).
export interface BroadcastGateTarget {
  key: string;
  channel: VideoChannel;
}

// Допуск тела: хост собирает его из своих источников (подсистема «Видео» —
// deps.isSubsystemEnabled резолвера K1; «allowed» — строка мобильного набора:
// матрица проекта, детский снимок, доступность вкладов). Адаптер не проверяет
// допуск сам — он его применяет: выключенная подсистема или запрет дают 0 целей.
export interface BroadcastGateDeps {
  subsystemOn: boolean;
  allowed: boolean;
}

// Цели эфира из строк каталога: порядок источников прежний (входной), дубли по
// ключу схлопнуты, неиграбельные каналы ( embeddable === false либо нет
// embedUrl — «Витрина ТВ» и карточка-ссылка) целями не становятся.
export function broadcastGate(
  channels: readonly VideoChannel[] | null,
  deps: BroadcastGateDeps,
): BroadcastGateTarget[] {
  if (!deps.subsystemOn || !deps.allowed || !channels) return [];
  const out: BroadcastGateTarget[] = [];
  const seen = new Set<string>();
  for (const c of channels) {
    // Играбельность вычисляется из ответа, а не списком id (инвариант раздела)
    if (!c.embeddable || !c.embedUrl) continue;
    const key = channelKey(c);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ key, channel: c });
  }
  return out;
}

// Цель по ключу: ключа нет среди целей — цели нет. Отката на первую цель нет:
// чужой или устаревший ключ не должен открывать чужой канал.
export function broadcastGateTarget(
  targets: readonly BroadcastGateTarget[],
  key: string | null,
): BroadcastGateTarget | null {
  if (!key) return null;
  return targets.find(t => t.key === key) ?? null;
}

// Ключ возврата: область (project:{id} либо personal) + чат. Отложенный запуск
// несёт ключ на момент тапа; перед записью в стор он сверяется с текущим —
// чат/проект/область сменились, поздний ответ отбрасывается до показа.
export interface BroadcastReturnKey {
  scopeKey: string;
  chatId: string | null;
}

export function sameReturnKey(a: BroadcastReturnKey, b: BroadcastReturnKey): boolean {
  return a.scopeKey === b.scopeKey && a.chatId === b.chatId;
}

// ── Тело ───────────────────────────────────────────────────────────────────────

export interface BroadcastBodyProps {
  // Подсистема «Видео» включена (хост берёт из deps.isSubsystemEnabled)
  subsystemOn: boolean;
  // Тело разрешено в мобильном наборе: строка K1 есть (матрица, снимок, вкладки)
  allowed: boolean;
  // Область: project:{id} или personal — часть ключа возврата
  scopeKey: string;
  // Текущий чат — часть ключа возврата (null — чат не выбран)
  chatId: string | null;
  // Закрытие через хозяина K2 (шторка закрывается, возврат ставится)
  onClose: () => void;
}

// Тело «Эфир»: выбрать источник, показать плеер, свернуть и вернуться к нему.
// При запрете тело НЕ МОНТИРУЕТСЯ (ранний возврат до хуков): 0 запросов
// каталога, 0 запусков эфира, 0 лишних кадров.
export function BroadcastBody(props: BroadcastBodyProps) {
  if (!props.subsystemOn || !props.allowed) return null;
  return <BroadcastBodyInner {...props} />;
}

function BroadcastBodyInner({ subsystemOn, allowed, scopeKey, chatId, onClose }: BroadcastBodyProps) {
  // Каталог — из ОБЩЕГО стора: тот же запрос делят полоса, центр и плавающее
  // окно, порядок источников прежний; свой запрос тело не заводит.
  const { channels, failed } = useLiveChannelsState();
  // Канал штатного плеера живёт в сторе, а не в теле: выбор делают и снаружи
  // (каталог, десктоп), тело его отражает — штатная смена канала.
  const playing = usePanelChannel();
  const { paused } = useVideoPlayerState();
  // Занятый звук продукта снимает кадр эфира (оверлей рисуёт null), но подпись
  // пустого кадра обязана различать паузу и занятый звук — контракт useVideoFrame.
  const audioBusy = useAudioBusy();

  const [collapsed, setCollapsed] = useState(false);

  // Поколение и ключ возврата (broadcastRace).
  const genRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scopeRef = useRef<BroadcastReturnKey>({ scopeKey, chatId });
  // LAYOUT-эффект, а не пассивный: react-dom флашит пассивные эффекты
  // асинхронно (Scheduler/MessageChannel), и таймер запуска, поставленный в
  // предыдущей марозадаче, мог срабатывать МЕЖДУ коммитом смены чата и его
  // флашем — обе проверки launch видели бы СТАРУЮ область и записали канал в
  // НОВУЮ. Layout-эффект флашится синхронно внутри коммита (до paint и до
  // любых таймеров), поэтому к моменту срабатывания таймера ссылки уже новые.
  useLayoutEffect(() => {
    scopeRef.current = { scopeKey, chatId };
    // Смена чата/проекта/области поднимает поколение: отложенный запуск
    // прежней области отбрасывается до записи в стор.
    genRef.current += 1;
  }, [scopeKey, chatId]);
  // Уход: отложенный запуск отменяется и поколение растёт — после ухода тела
  // 0 оставшихся подписок и ни одной поздней записи в стор.
  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    genRef.current += 1;
  }, []);

  // Место под кадр (общий оверлей его рисует поверх): отдаём, только пока кадр
  // ЗДЕСЬ — свёрнутый кадр продолжает идти невидимым, но место не держит.
  const shown = !!playing;
  const { frameRef, clipRef } = useVideoSlot('panel', shown && !collapsed);

  // Гейт перепроверяется на каждом рендере: допуск могут отозвать вживую.
  const targets = broadcastGate(channels, { subsystemOn, allowed });

  // Запуск канала — отложенная запись в штатный стор. Двойной тап схлопывается
  // (второй тап подменяет первый — одна запись, одно штатное событие смены
  // канала), поздний ответ сверяется с поколением и ключом возврата.
  const launch = (target: BroadcastGateTarget) => {
    const gen = ++genRef.current;
    const at = { ...scopeRef.current };
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      // Проверка поколения: ответ ушедшего тапа или области не применяется
      if (genRef.current !== gen) return;
      if (!sameReturnKey(at, scopeRef.current)) return;
      setPanelChannel(target.channel);
      // Выбор — намерение смотреть: свёрнутый кадр разворачивается
      setCollapsed(false);
    }, 0);
  };

  return (
    <div
      ref={clipRef}
      data-testid="broadcast-body"
      style={{
        flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column',
        overflow: 'hidden', background: C.bgWhite,
      }}
    >
      {failed ? (
        // Отказ источника: причина видна, повтор — вручную кнопкой. Выбор в
        // сторе не сброшен: повтор находит тот же канал, ввод чата не тронут.
        <ScreenErrorTile message="Каналы не загрузились" onRetry={() => loadLiveChannels(true)} />
      ) : (
        <>
          {shown && !collapsed && (
            <FrameArea
              channel={playing}
              paused={paused}
              audioBusy={audioBusy}
              frameRef={frameRef}
              onCollapse={() => setCollapsed(true)}
              onClose={onClose}
            />
          )}
          {shown && collapsed && (
            <CollapsedBar channel={playing} onExpand={() => setCollapsed(false)} onClose={onClose} />
          )}

          {/* Источники: строки 48 — тач-цель ≥40 на ширине 360 (proposal, п. «тач-цели») */}
          <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
            {!shown && (
              // Режим выбора: приглашение и закрытие через хозяина — кнопка
              // доступна в ЛЮБОМ состоянии, иначе из невыборного тела не выходит
              <div style={{
                display: 'flex', alignItems: 'center', gap: SP.xs,
                padding: `${SP.xs}px ${SP.sm}px`, minHeight: 48,
              }}>
                <span style={{
                  flex: 1, minWidth: 0, fontFamily: FONT.sans, fontSize: FS.sm, color: C.textMuted,
                }}>
                  Выберите канал эфира
                </span>
                <IconButton isMobile size="sm" ariaLabel="Закрыть" title="Закрыть" onClick={onClose}>
                  <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                </IconButton>
              </div>
            )}
            {channels === null ? (
              <SkeletonRows count={4} />
            ) : targets.length === 0 ? (
              <div style={{
                padding: SP.md, fontFamily: FONT.sans, fontSize: FS.sm, color: C.textMuted,
              }}>
                Нет играбельных каналов
              </div>
            ) : (
              targets.map(t => (
                <SourceRow
                  key={t.key}
                  target={t}
                  selected={!!playing && playing.id === t.channel.id && playing.provider === t.channel.provider}
                  onPick={() => launch(t)}
                />
              ))
            )}
          </div>
        </>
      )}
    </div>
  );
}

// Зона кадра: пустой прямоугольник, куда общий оверлей (VideoStageFrame) кладёт
// живой iframe. Тело iframe НЕ рисует — второй плеер не заводится ни при каком
// состоянии; под кадром — строка состояния и управление.
function FrameArea({ channel, paused, audioBusy, frameRef, onCollapse, onClose }: {
  channel: VideoChannel;
  paused: boolean;
  // Занят звук продукта: кадр эфира снят оверлеем — подпись обязана это говорить
  audioBusy: boolean;
  frameRef: React.RefObject<HTMLDivElement | null>;
  onCollapse: () => void;
  onClose: () => void;
}) {
  return (
    <div style={{
      flexShrink: 0, padding: `${SP.sm}px`,
      display: 'flex', flexDirection: 'column', gap: SP.xs,
    }}>
      <div
        ref={frameRef}
        data-testid="broadcast-frame"
        style={{
          position: 'relative', width: '100%', aspectRatio: '16 / 9',
          background: C.mediaBackdrop, borderRadius: R.md, overflow: 'hidden',
        }}
      />
      <div style={{ display: 'flex', alignItems: 'center', gap: SP.xs }}>
        <div
          data-testid="broadcast-caption"
          style={{
            flex: 1, minWidth: 0, fontFamily: FONT.sans, fontSize: FS.xs, color: C.textMuted,
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}
        >
          {/* У эфира пауза И занятый звук снимают кадр (useVideoFrame.frameVisible),
              но пустой кадр подписан правдиво: пауза — одно, разговор — другое,
              как у соседей (VideoPanel «Эфир приостановлен — идёт разговор») */}
          {paused
            ? 'Пауза — кадр снят, эфир продолжится с текущей минуты'
            : audioBusy
              ? 'Эфир приостановлен — идёт разговор'
              : (channel.nowPlaying || channel.title)}
        </div>
        <IconButton
          isMobile size="sm"
          ariaLabel="Свернуть"
          title="Свернуть — эфир продолжит идти в фоне"
          onClick={onCollapse}
        >
          <ChevronDown size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
        </IconButton>
        <IconButton isMobile size="sm" ariaLabel="Закрыть" title="Закрыть" onClick={onClose}>
          <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
        </IconButton>
      </div>
    </div>
  );
}

// Свёрнутый эфир: строка «идёт в фоне» и возврат к плееру. Кадр в это время
// не гаснет (пропал слот — эфир продолжает идти невидимым), звук — лишь там,
// где его разрешает браузер.
function CollapsedBar({ channel, onExpand, onClose }: {
  channel: VideoChannel;
  onExpand: () => void;
  onClose: () => void;
}) {
  return (
    <div
      data-testid="broadcast-collapsed"
      style={{
        flexShrink: 0, display: 'flex', alignItems: 'center', gap: SP.sm,
        minHeight: 48, padding: `${SP.xs}px ${SP.sm}px`,
        borderBottom: `1px solid ${C.borderLight}`, background: C.bgPanel,
      }}
    >
      <Radio size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} color={C.accent} />
      <span style={{
        flex: 1, minWidth: 0, fontFamily: FONT.sans, fontSize: FS.sm, color: C.textHeading,
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      }}>
        Эфир идёт: {channel.title}
      </span>
      <IconButton isMobile size="sm" ariaLabel="Вернуться к плееру" title="Вернуться к плееру" onClick={onExpand}>
        <ChevronUp size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
      </IconButton>
      <IconButton isMobile size="sm" ariaLabel="Закрыть" title="Закрыть" onClick={onClose}>
        <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
      </IconButton>
    </div>
  );
}

// Строка источника: название + «сейчас в эфире», выбранная — с меткой.
function SourceRow({ target, selected, onPick }: {
  target: BroadcastGateTarget;
  selected: boolean;
  onPick: () => void;
}) {
  return (
    <button
      type="button"
      data-broadcast-source={target.key}
      aria-pressed={selected}
      onClick={onPick}
      style={{
        display: 'flex', alignItems: 'center', gap: SP.sm, width: '100%',
        minHeight: 48, padding: `${SP.xs}px ${SP.sm}px`,
        border: 'none', borderBottom: `1px solid ${C.borderLight}`,
        background: selected ? C.bgPanel : 'transparent',
        cursor: 'pointer', textAlign: 'left', fontFamily: FONT.sans,
      }}
    >
      <Radio size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} color={selected ? C.accent : C.textMuted} />
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{
          display: 'block', fontSize: FS.md, fontWeight: 600, color: C.textHeading,
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        }}>
          {target.channel.title}
        </span>
        {target.channel.nowPlaying && (
          <span style={{
            display: 'block', fontSize: FS.xs, color: C.textMuted,
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}>
            {target.channel.nowPlaying}
          </span>
        )}
      </span>
      {selected && (
        <span style={{ fontSize: FS.xs, fontWeight: 600, color: C.accent, flexShrink: 0 }}>Смотрите</span>
      )}
    </button>
  );
}