// Панель «Контекст» чата (ADR-023 §Д1, макет docs/mockups/composer-actions-v1 §2): одна панель
// оболочки вместо «Картинок», «Звука» и «Видео». Каркас — GenerationPanel; здесь только
// отрисовка по готовой модели: секции «Где», «С чем», «Чем», «Плюс», «Параметры запуска» и низ.
// Подписи объекта и референсов приходят из DTO (`label`, `version`), своих форматтеров нет;
// превью, редактор и строки «Чем» отдаёт вид через слот context-kind (ContextPanelHost).
// Параметры — закрытый набор LaunchParam: неизвестный `kind` не рисуется.
// Пустая панель — один блок «Контекст пуст» с «Добавить из…» (аудит 1.4.1): разделов с
// объяснениями «почему пусто» нет; разделы появляются по мере наполнения панели.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, GitBranch, Pencil, Plus, SlidersHorizontal, Square, Trash2, X } from 'lucide-react';
import { C, FS, R, SP } from '../../lib/design';
import { roleLabel } from '../../lib/chatContext/roleLabels';
import { baseName } from '../../lib/chatContext/labels';
import type { FormatModel } from '../../lib/chatContext/formatTypes';
import type {
  ActionRun, ChatContextPrimary, ChatContextRef, ContextAction, ContextReturn, ExecutorListModel, LaunchParam,
} from '../../lib/chatContext/types';
import { Button, IconButton, InlineSegmented, Menu, MenuItem, ProgressBar, Stepper } from '../ui';
import { ICON_SIZE, ICON_STROKE } from '../ui/icons';
import { unusedBy } from '../../lib/chatContext/fill';
import { changesWord, GitMenuBody, MenuHead, type RowGit } from '../chat/ContextRowView';
import { ExecutorList, ExecutorSummaryRow, EXECUTOR_GROUP_LABEL, rowPriceShort, type ExecutorBadge } from './ExecutorList';
import { GenerationPanel } from './GenerationPanel';
import { FormatBody } from './format/FormatBody';
import { RunLabel } from './RunLabel';

// Тексты пустых состояний — из макета, раздел 4; panel — единое пустое состояние панели
// вместо четырёх объяснений (аудит 1.4.1)
export const EMPTY = {
  panel: 'Контекст пуст',
  primary: 'Ничего не выбрано — «Работать с этой» на карточке ленты или в «Файлах»',
  execChat: 'Исполнитель появится, когда в поле выбрано действие. В «Чате» сообщение уходит Claude — исполнитель не нужен',
  execPending: 'Исполнители появятся после расчёта цены выбранного действия',
  execNoObject: 'Исполнитель появится, когда выберете, с чем работать',
  refs: 'Референсы: персонаж, образец стиля, голос, кадр, файл проекта. Их видят и Claude, и генератор',
  paramsChat: 'Параметры появятся, когда в поле ввода выбрано действие. В «Чате» запуска нет — сообщение уходит Claude',
  paramsNone: (label: string) => `У «${label}» параметров нет: один результат, как есть`,
  footChat: 'В «Чате» запуска нет — сообщение уходит Claude',
} as const;

export interface AddFromItem { id: string; label: string; hint: string; disabledReason?: string; run: (anchor: DOMRect | null) => void }

export interface ContextPanelProps {
  isMobile: boolean;
  // Видимость и работа в проекте: без проекта секции «Где» нет
  git: RowGit | null;
  primary: ChatContextPrimary | null;
  refs: readonly ChatContextRef[];
  iconOf: (kind: string) => ReactNode;
  // Вторая строка карточки «С чем»: «версия 2 из 3 · отмечено: 2»; нет — version из DTO
  sub?: string | null;
  editor: { label: string; hint: string; open: () => void } | null;
  step: { prev: (() => void) | null; next: (() => void) | null } | null;
  ret: ContextReturn | null;
  onReturn: () => void;
  // Выбранное run-действие; null — «Чат»
  action: ContextAction | null;
  exec: ExecutorListModel | null;
  // Секция «Формат» под «Чем» (ADR-025); null — секции нет
  format?: FormatModel | null;
  projectName?: string | null;
  params: readonly LaunchParam[];
  onParam: (p: LaunchParam, value: number | string) => void;
  addFrom: readonly AddFromItem[];
  run: ActionRun;
  // Счётчик повторных показов открытой панели: каждый шаг мигает карточкой «С чем»
  flash: number;
  onRelease: () => void;
  onDetach: (itemId: string) => void;
  onClear: () => void;
  onClose?: () => void;
  // Витрина: шторка внутри своего блока вместо портала в body
  contained?: boolean;
  // Тело встроено в чужую оболочку с готовой шапкой (панель рельса в MobileSheet)
  embedded?: boolean;
  layout?: 'auto' | 'column' | 'sheet';
  // Витрина: шторка опущена до цены
  peeked?: boolean;
}

// Кегль метки раздела — FS.xxs (10) на любой ширине, включая 360: метки разделов —
// конвенция продукта (аудит 1.4.4), на мобиле они не мельче этого
const Section = ({ name, title, aside, children }: { name: string; title: ReactNode; aside?: ReactNode; children: ReactNode }) => (
  <section data-ctx-section={name} style={{ padding: `${SP.sm}px 0`, borderBottom: `1px solid ${C.borderLight}` }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, marginBottom: SP.xs + 2 }}>
      <span style={{ fontSize: FS.xxs, fontWeight: 600, color: C.textMuted, textTransform: 'uppercase', letterSpacing: 0.4 }}>{title}</span>
      <span style={{ flex: 1 }} />
      {aside}
    </div>
    {children}
  </section>
);

const Empty = ({ children }: { children: ReactNode }) => (
  <div data-ctx-empty="" style={{ fontSize: FS.sm, color: C.textMuted, lineHeight: 1.45 }}>{children}</div>
);

function Thumb({ item, icon, size, round }: { item: { thumb: string | null }; icon: ReactNode; size: number; round?: boolean }) {
  return (
    <span style={{
      display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: size, height: size, flexShrink: 0,
      borderRadius: round ? R.max : R.sm, overflow: 'hidden', background: C.bgInset, color: C.accent,
    }}>
      {item.thumb ? <img src={item.thumb} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} /> : icon}
    </span>
  );
}

// ── Где ──

function WhereSection({ git }: { git: RowGit }) {
  const [rect, setRect] = useState<DOMRect | null>(null);
  return (
    <Section name="where" title="Где">
      <button type="button" data-ctx-git="" onClick={e => setRect(e.currentTarget.getBoundingClientRect())}
        title="Ветка и дерево: зафиксировать, опубликовать, показать изменения"
        style={{
          display: 'flex', alignItems: 'center', gap: SP.sm - 2, width: '100%', boxSizing: 'border-box', minHeight: 32,
          padding: `0 ${SP.sm}px`, border: `1px solid ${C.border}`, borderRadius: R.md, background: C.bgCard,
          fontSize: FS.sm, color: C.textSecondary, cursor: 'pointer', fontFamily: 'inherit', textAlign: 'left',
        }}>
        <GitBranch size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />
        <b style={{ color: C.textHeading, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>{git.label}</b>
        <span style={{ color: C.textMuted, flexShrink: 0 }}>· {git.changes ? changesWord(git.changes) : 'нет изменений'}{git.publishN ? ` · ↑${git.publishN}` : ''}</span>
        <span style={{ flex: 1 }} />
        <ChevronDown size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} color={C.textMuted} style={{ flexShrink: 0 }} />
      </button>
      {rect && (
        <Menu anchor={rect} onClose={() => setRect(null)} minWidth={300} maxWidth={340} maxHeight={320} anchorAlign="start">
          <GitMenuBody g={git} close={() => setRect(null)} />
        </Menu>
      )}
    </Section>
  );
}

// ── С чем ──

function WithSection(p: ContextPanelProps) {
  const { primary } = p;
  const [blink, setBlink] = useState(false);
  const first = useRef(true);
  // Повторный показ открытой панели мигает карточкой; первый показ (монтирование) не мигает
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    setBlink(true);
    const t = setTimeout(() => setBlink(false), 900);
    return () => clearTimeout(t);
  }, [p.flash]);

  return (
    <Section name="with" title="С чем">
      {!primary ? <Empty>{EMPTY.primary}</Empty> : (
        <>
          <div data-ctx-card="" data-ctx-flash={blink ? '1' : '0'} style={{
            display: 'flex', alignItems: 'center', gap: SP.sm, padding: SP.sm - 2,
            border: `1px solid ${blink ? C.accent : C.accentMuted}`, borderRadius: R.lg, background: C.bgCard,
            boxShadow: blink ? `0 0 0 3px ${C.accentLight}` : 'none', transition: 'box-shadow .25s, border-color .25s',
            opacity: primary.missing ? 0.6 : 1,
          }}>
            <Thumb item={primary} icon={p.iconOf(primary.kind)} size={44} />
            <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
              <span data-ctx-label="" style={{ fontSize: FS.base, fontWeight: 600, color: C.textHeading, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {baseName(primary.label, true)}{primary.by === 'agent' && <span title="Взял в работу Claude" style={{ color: C.accent, marginLeft: SP.xs }}>✦</span>}
              </span>
              {(p.sub ?? primary.version) && <span data-ctx-version="" style={{ fontSize: FS.xs, color: C.textMuted }}>{p.sub ?? primary.version}</span>}
            </span>
            {p.step && (
              <>
                <IconButton size="xs" title="Предыдущая версия" ariaLabel="Предыдущая версия" disabled={!p.step.prev} onClick={p.step.prev ?? undefined}>
                  <ChevronLeft size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                </IconButton>
                <IconButton size="xs" title="Следующая версия" ariaLabel="Следующая версия" disabled={!p.step.next} onClick={p.step.next ?? undefined}>
                  <ChevronRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                </IconButton>
              </>
            )}
            <IconButton size="xs" title={`Снять «${primary.label}» с работы`} ariaLabel={`Снять «${primary.label}» с работы`} onClick={p.onRelease}>
              <X size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            </IconButton>
          </div>
          {p.editor && (
            <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, marginTop: SP.xs + 2 }}>
              <Button size="xs" variant="secondary" leftIcon={<Pencil size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />} onClick={p.editor.open}
                title={p.editor.hint} style={{ flexShrink: 0 }}>
                {p.editor.label}
              </Button>
              <span style={{ fontSize: FS.xs, color: C.textMuted, minWidth: 0 }}>{p.editor.hint}</span>
            </div>
          )}
        </>
      )}
      {p.ret && (
        <button type="button" data-ctx-return="" onClick={p.onReturn} style={{
          marginTop: SP.xs + 2, padding: 0, border: 'none', background: 'transparent', color: C.accent, cursor: 'pointer',
          fontSize: FS.sm, fontFamily: 'inherit', textAlign: 'left',
        }}>
          ← {p.ret.label}
        </button>
      )}
    </Section>
  );
}

// ── Чем ──

function BySection({ p }: { p: ContextPanelProps }) {
  const { exec, action, primary } = p;
  const [rect, setRect] = useState<DOMRect | null>(null);
  const holder = useRef<HTMLDivElement>(null);
  const cur = exec ? exec.rows.find(r => r.id === exec.value) ?? exec.rows[0] : undefined;
  // Бейдж, имя и «что сейчас» — от выбора exec.value, а не от открытого списка (цена за «Чем»)
  const parts = !cur ? [] : cur.group === 'auto' ? (cur.now ? [cur.now] : []) : [EXECUTOR_GROUP_LABEL[cur.group]];
  const price: ExecutorBadge | undefined = cur ? { label: rowPriceShort(cur), tone: cur.free ? 'good' : 'neutral' } : undefined;
  return (
    <Section name="by" title={action ? `Чем · для «${action.label}»` : 'Чем'}>
      {!exec || !action || !cur ? (
        <Empty>{!primary ? EMPTY.execNoObject : !action ? EMPTY.execChat : EMPTY.execPending}</Empty>
      ) : (
        // В покое — одна строка; список с группами открывается меню поверх панели
        <div ref={holder} data-ctx-exec="">
          <ExecutorSummaryRow
            name={cur.name} parts={parts} price={price} open={!!rect} isMobile={p.isMobile}
            onToggle={() => setRect(r => (r ? null : holder.current?.getBoundingClientRect() ?? null))}
          />
          {rect && (
            <Menu anchor={rect} onClose={() => setRect(null)} anchorAlign="start" maxHeight={420}
              minWidth={rect.width} maxWidth={rect.width} fullWidth={p.isMobile}>
              <ExecutorList bare rows={exec.rows} value={exec.value} isMobile={p.isMobile}
                onChange={id => { setRect(null); exec.onChange(id); }} />
            </Menu>
          )}
        </div>
      )}
    </Section>
  );
}

// ── Формат ──

function FormatSection({ p, m }: { p: ContextPanelProps; m: FormatModel }) {
  return (
    <Section name="format" title="Формат">
      {/* Тело то же, что во всплывашке строки; свои отступы тела внутри секции не нужны */}
      <div style={{ margin: `0 -${SP.md}px` }}>
        <FormatBody m={m} isMobile={p.isMobile} projectName={p.projectName ?? null} />
      </div>
    </Section>
  );
}

// ── Плюс ──

// Кнопка «Добавить из…» и меню референсов — одна на обоих: на «Плюс» и на пустое состояние
// панели (образец задачи: расширить текущий блок, не собирать второй)
function AddFromBlock({ addFrom }: { addFrom: readonly AddFromItem[] }) {
  const [rect, setRect] = useState<DOMRect | null>(null);
  if (addFrom.length === 0) return null;
  return (
    <>
      <div data-ctx-add="">
        <Button size="xs" variant="ghost" leftIcon={<Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
          onClick={e => setRect((e.currentTarget as HTMLElement).getBoundingClientRect())}>
          Добавить из… ▾
        </Button>
      </div>
      {rect && (
        <Menu anchor={rect} onClose={() => setRect(null)} minWidth={280} maxWidth={340} anchorAlign="start">
          <MenuHead>Добавить к контексту</MenuHead>
          {addFrom.map(it => (
            <MenuItem key={it.id} label={it.label} hint={it.disabledReason ?? it.hint} disabled={!!it.disabledReason}
              onClick={() => { const at = rect; setRect(null); it.run(at); }} />
          ))}
        </Menu>
      )}
    </>
  );
}

function PlusSection({ p }: { p: ContextPanelProps }) {
  const actionLabel = p.action?.label ?? null;
  // В «Чате» серых нет: Claude видит всё подключённое
  const gray = (r: ChatContextRef) => !!actionLabel && unusedBy(r, p.action?.op);
  return (
    <Section name="plus" title={`Плюс${p.refs.length ? ` · ${p.refs.length}` : ''}`}
      aside={p.refs.length > 0 ? (
        <button type="button" data-ctx-clear="" onClick={p.onClear} style={{
          display: 'inline-flex', alignItems: 'center', gap: SP.xs, border: 'none', background: 'transparent', padding: 0,
          color: C.textMuted, fontSize: FS.xs, cursor: 'pointer', fontFamily: 'inherit',
        }}><Trash2 size={ICON_SIZE.xs - 1} strokeWidth={ICON_STROKE} />Очистить контекст</button>
      ) : undefined}>
      {p.refs.length === 0 ? <Empty>{EMPTY.refs}</Empty> : (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: SP.xs + 2 }}>
          {p.refs.map(r => {
            const role = roleLabel(r.role);
            const g = gray(r);
            return (
              <span key={r.id} data-ctx-ref={g ? 'gray' : 'on'}
                title={g ? `Серый — не используется в «${actionLabel}»: останется в контексте для Claude и других действий` : r.label}
                style={{
                  display: 'inline-flex', alignItems: 'center', gap: SP.xs + 1, maxWidth: '100%', boxSizing: 'border-box',
                  height: 26, padding: `0 ${SP.xs + 2}px 0 ${SP.xs + 1}px`, borderRadius: R.md, background: C.bgCard,
                  border: `1px ${g ? 'dashed' : 'solid'} ${C.border}`, opacity: g || r.missing ? 0.55 : 1, fontSize: FS.sm, color: C.textSecondary,
                }}>
                <Thumb item={r} icon={p.iconOf(r.kind)} size={18} round={r.role === 'char' || r.role === 'character'} />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, textDecoration: g ? 'line-through' : undefined }}>{baseName(r.label, true)}</span>
                {role && <span style={{ color: C.textMuted, flexShrink: 0 }}>· {role}</span>}
                <IconButton size="xs" title={`Отключить «${r.label}»`} ariaLabel={`Отключить «${r.label}»`} onClick={() => p.onDetach(r.id)}>
                  <X size={ICON_SIZE.xs - 3} strokeWidth={ICON_STROKE} />
                </IconButton>
              </span>
            );
          })}
        </div>
      )}
      {p.addFrom.length > 0 && (
        <div style={{ marginTop: SP.sm }}><AddFromBlock addFrom={p.addFrom} /></div>
      )}
    </Section>
  );
}

// ── Параметры запуска ──

// Перечислимые значения: до 4 — сегмент, больше — кнопка-чип с меню (ширина не растёт с числом значений)
const SEGMENT_MAX = 4;

function OptionsControl({ ariaLabel, value, options, isMobile, onChange }: {
  ariaLabel: string; value: string; options: readonly { value: string; label: string }[]; isMobile: boolean; onChange: (v: string) => void;
}) {
  const [rect, setRect] = useState<DOMRect | null>(null);
  const holder = useRef<HTMLSpanElement>(null);
  if (options.length <= SEGMENT_MAX) return <InlineSegmented isMobile={isMobile} value={value} onChange={onChange} options={[...options]} />;
  const cur = options.find(o => o.value === value);
  return (
    <>
      <span ref={holder} data-ctx-options={ariaLabel} style={{ display: 'inline-flex' }}>
        <Button size={isMobile ? 'sm' : 'xs'} variant="ghostFilled" title={ariaLabel}
          onClick={() => setRect(holder.current?.getBoundingClientRect() ?? null)}>
          {cur?.label ?? value}
          <ChevronDown size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ marginLeft: SP.xs }} aria-hidden />
        </Button>
      </span>
      {rect && (
        <Menu anchor={rect} onClose={() => setRect(null)} anchorAlign="start" minWidth={Math.max(120, rect.width)} maxWidth={220} maxHeight={320}>
          {options.map(o => (
            <MenuItem key={o.value} label={o.label} isMobile={isMobile} onClick={() => { setRect(null); onChange(o.value); }} />
          ))}
        </Menu>
      )}
    </>
  );
}

// Закрытый набор: новый kind добавляется правкой типа LaunchParam и ветки здесь; неизвестный не рисуется
function ParamControl({ param, onChange, isMobile, inline }: { param: LaunchParam; onChange: (v: number | string) => void; isMobile: boolean; inline?: boolean }) {
  const row = (label: string, control: ReactNode) => (
    <div data-ctx-param={param.kind} style={{ display: 'flex', alignItems: 'center', gap: SP.sm, minHeight: 30 }}>
      <span style={{ fontSize: FS.sm, color: C.textSecondary, minWidth: inline ? undefined : 92 }}>{label}</span>
      {control}
    </div>
  );
  switch (param.kind) {
    case 'variants':
      return row('Вариантов', <Stepper ariaLabel="Сколько вариантов" value={param.value} min={param.min} max={param.max} onChange={onChange} touch={isMobile} />);
    case 'duration':
      return row('Длительность', (
        <OptionsControl ariaLabel="Длительность" isMobile={isMobile} value={String(param.value)} onChange={v => onChange(Number(v))}
          options={param.options.map(o => ({ value: String(o), label: `${o} с` }))} />
      ));
    case 'aspect':
      return row('Пропорции', (
        <OptionsControl ariaLabel="Пропорции" isMobile={isMobile} value={param.value} onChange={onChange}
          options={param.options.map(o => ({ value: o, label: o }))} />
      ));
    case 'style':
      return (
        <div data-ctx-param="style" role="radiogroup" aria-label="Стиль" style={{ display: 'flex', flexWrap: 'wrap', gap: SP.xs }}>
          {param.options.map(o => {
            const on = o.value === param.value;
            return (
              <button key={o.value} type="button" role="radio" aria-checked={on} data-ctx-style={o.value || 'none'}
                onClick={() => onChange(o.value)}
                style={{
                  fontSize: FS.sm, padding: `2px ${SP.sm}px`, borderRadius: R.max, cursor: 'pointer',
                  border: `1px solid ${on ? C.accent : C.border}`, background: on ? C.accentLight : 'transparent',
                  color: on ? C.textPrimary : C.textSecondary,
                }}>{o.label}</button>
            );
          })}
        </div>
      );
    case 'fromQuestion':
      return <div data-ctx-param="fromQuestion" style={{ fontSize: FS.sm, color: C.textSecondary }}>{param.label}</div>;
    default:
      return null;
  }
}

export const isKnownParam = (p: { kind: string }): p is LaunchParam =>
  p.kind === 'variants' || p.kind === 'duration' || p.kind === 'aspect' || p.kind === 'style' || p.kind === 'fromQuestion';

function ParamsSection({ p }: { p: ContextPanelProps }) {
  const known = p.params.filter(isKnownParam);
  // «Вариантов» и «Длительность» делят строку (с переносом на узкой шторке)
  const pair = known.some(x => x.kind === 'variants') && known.some(x => x.kind === 'duration');
  const inPair = (x: LaunchParam) => pair && (x.kind === 'variants' || x.kind === 'duration');
  const rest = known.filter(x => !inPair(x));
  const ctl = (param: LaunchParam, inline?: boolean) => (
    <ParamControl key={param.kind} param={param} isMobile={p.isMobile} inline={inline} onChange={v => p.onParam(param, v)} />
  );
  return (
    <Section name="params" title="Параметры запуска">
      {!p.action ? <Empty>{EMPTY.paramsChat}</Empty>
        : known.length === 0 ? <Empty>{EMPTY.paramsNone(p.action.label)}</Empty>
        : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xs }}>
            {pair && (
              <div data-ctx-param-pair="" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: SP.lg, rowGap: SP.xs }}>
                {known.filter(inPair).map(x => ctl(x, true))}
              </div>
            )}
            {rest.map(x => ctl(x))}
          </div>
        )}
    </Section>
  );
}

// ── Низ ──

// Цена, кнопка и прогресс — по ActionRun (useActionRun: общая точка с полем ввода, подписи здесь нет)
function Foot({ run, action }: { run: ActionRun; action: ContextAction | null }) {
  const busy = run.state === 'running';
  const reason = run.blocked;
  return (
    <div data-ctx-section="foot" style={{ display: 'flex', flexDirection: 'column', gap: SP.xs + 2 }}>
      {!action ? <Empty>{EMPTY.footChat}</Empty> : (
        <>
          {run.quote && (
            <div style={{ fontSize: FS.sm, lineHeight: 1.35, color: C.textSecondary }}>
              <b data-ctx-price="" style={{ display: 'block', color: C.textHeading }}>{run.quote.price}</b>
              {run.quote.detail && <span>{run.quote.detail}</span>}
            </div>
          )}
          {run.state === 'done' && run.result && (
            <div data-ctx-result="" style={{ display: 'flex', alignItems: 'center', gap: SP.sm, fontSize: FS.sm, color: C.successText }}>
              <span style={{ flex: 1, minWidth: 0 }}>✓ {run.result.summary}</span>
              {run.result.open && <Button size="xs" variant="ghost" onClick={run.result.open}>Открыть</Button>}
            </div>
          )}
          {busy ? (
            // Ход идёт: подпись с процентом, полоса и «Остановить» (макет, низ панели)
            <div data-ctx-running="" style={{ display: 'flex', alignItems: 'center', gap: SP.sm }}>
              <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: SP.xs }}>
                <span style={{ fontSize: FS.sm, color: C.textPrimary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  <RunLabel parts={{ name: run.labelParts.name.replace(/^✦\s*/, ''), tail: run.labelParts.tail }} />
                </span>
                {run.progress !== null && <ProgressBar value={run.progress} />}
              </div>
              {run.stop && (
                <Button size="xs" variant="secondary" leftIcon={<Square size={ICON_SIZE.xs - 2} strokeWidth={ICON_STROKE} />} onClick={run.stop}>
                  Остановить
                </Button>
              )}
            </div>
          ) : (
            <div data-ctx-run="">
              <Button size="xs" fullWidth disabled={!!reason} title={reason ?? undefined}
                onClick={() => { run.run(run.text).catch(() => { /* причину уже показал запуск */ }); }} style={{ whiteSpace: 'nowrap' }}>
                <RunLabel parts={run.labelParts} />
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

// ── Единое пустое состояние (аудит 1.4.1) ──

// Панель пуста, когда в ней ничего нет: ни основного объекта, ни референсов, ни ветки.
// Ссылка «назад» панель не наполняет — пустое состояние показывается вместе с ней
const isPanelEmpty = (p: Pick<ContextPanelProps, 'primary' | 'refs' | 'git'>) =>
  !p.primary && p.refs.length === 0 && !p.git;

// Один блок вместо разделов, объясняющих «почему пусто»: подпись и единственное действие.
// Разделы появляются по мере наполнения панели — их рисует обычный рендер ниже
function EmptyPanel({ addFrom, ret, onReturn }: { addFrom: readonly AddFromItem[]; ret: ContextReturn | null; onReturn: () => void }) {
  return (
    <div data-testid="context-empty" data-ctx-empty="" style={{ display: 'flex', flexDirection: 'column', gap: SP.sm, padding: `${SP.sm}px 0` }}>
      <span style={{ fontSize: FS.sm, color: C.textMuted, lineHeight: 1.45 }}>{EMPTY.panel}</span>
      <AddFromBlock addFrom={addFrom} />
      {ret && (
        <button type="button" data-ctx-return="" onClick={onReturn} style={{
          padding: 0, border: 'none', background: 'transparent', color: C.accent, cursor: 'pointer',
          fontSize: FS.sm, fontFamily: 'inherit', textAlign: 'left',
        }}>
          ← {ret.label}
        </button>
      )}
    </div>
  );
}

export function ContextPanel(p: ContextPanelProps) {
  const empty = isPanelEmpty(p);
  return (
    <GenerationPanel
      title="Контекст"
      icon={<SlidersHorizontal size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
      panelKey="chatContext"
      layout={p.layout}
      peeked={p.peeked}
      contained={p.contained}
      embedded={p.embedded}
      onClose={p.onClose}
      // В пустой панели запускать нечего: низ с ценой и пояснением «Чата» — только при содержимом
      footContent={empty ? undefined : <Foot run={p.run} action={p.action} />}
      peekSummary={p.primary ? `${p.primary.label}${p.primary.version ? ` · ${p.primary.version}` : ''}` : undefined}
    >
      {empty ? <EmptyPanel addFrom={p.addFrom} ret={p.ret} onReturn={p.onReturn} /> : (
        <div data-context-panel="" style={{ display: 'flex', flexDirection: 'column' }}>
          <WithSection {...p} />
          <BySection p={p} />
          {p.format && p.primary && <FormatSection p={p} m={p.format} />}
          <ParamsSection p={p} />
          <PlusSection p={p} />
          {p.git && <WhereSection git={p.git} />}
        </div>
      )}
    </GenerationPanel>
  );
}
