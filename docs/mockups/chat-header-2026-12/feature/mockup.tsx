import { useEffect, useRef, useState, type CSSProperties, type MouseEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowLeft, ArrowRight, ChevronDown, CircleAlert, Diamond, Ellipsis, FileText, Gauge, GitBranch, ListChecks, MessageSquare, Pin } from 'lucide-react';
import { C, CHAT_MAX_W, FONT, FS, R, SP, TB } from '../../../../frontend/src/lib/design';
import { MOBILE_MAX } from '../../../../frontend/src/lib/breakpoints';
import { Badge } from '../../../../frontend/src/components/ui/Badge';
import { Button } from '../../../../frontend/src/components/ui/Button';
import { IconButton } from '../../../../frontend/src/components/ui/IconButton';
import { Select } from '../../../../frontend/src/components/ui/Select';
import { TextArea } from '../../../../frontend/src/components/ui/Field';
import { ICON_SIZE, ICON_STROKE } from '../../../../frontend/src/components/ui/icons';
import { FeatureTrackerBar } from '../../../../frontend/src/components/chat/feature/FeatureTrackerBar';
import { featureRunStatusTag, shortRunTagLabel } from '../../../../frontend/src/components/feature/FeatureStatusTag';

const states = ['running', 'waiting', 'paused', 'merged', 'closed'] as const;
type State = typeof states[number];
type FeatureId = 'header' | 'header-long' | 'quotas';
type Route = { id: FeatureId; state: State };
const names: Record<FeatureId, string> = {
  header: 'Шапка чата',
  'header-long': 'Шапка чата: видимость технических значков и представление связанных фич перед выпуском',
  quotas: 'Квоты',
};
const word = (state: State) => {
  const label = featureRunStatusTag(state).label;
  return state === 'waiting' ? 'ждёт тебя' : state === 'closed' || state === 'paused' ? shortRunTagLabel(label) : label;
};
const variants = [
  ['base', 'Без фичи', 'Эталон высоты и состава шапки'],
  ['before', 'Было', 'Подзаголовок вместо меты, кромка и отдельное действие'],
  ['v1', 'V1 · В мета-строке', 'Глиф, имя и счёт или состояние'],
  ['v2', 'V2 · Чип у заголовка', 'Имя и состояние рядом с именем чата'],
  ['v3', 'V3 · Только кромка и статус', 'Тег в мете, имя на странице фичи'],
] as const;
type Variant = typeof variants[number][0];
const params = new URLSearchParams(location.search);
const target = { minHeight: TB.iconHitMobile, minWidth: TB.iconHitMobile };
const textTarget = { ...target, padding: 0, border: 'none', gap: SP.xs, justifyContent: 'flex-start' } as const;
const icon = (Icon: typeof Diamond, size: number = ICON_SIZE.xs) => <Icon aria-hidden="true" size={size} strokeWidth={ICON_STROKE} />;
const tokens = Object.fromEntries(Object.entries({ sp: SP, fs: FS, r: R, tb: TB }).flatMap(([group, scale]) =>
  Object.entries(scale).filter(([, value]) => typeof value === 'number').map(([key, value]) => [`--${group}-${key}`, `${value}px`])));
const vars = { ...tokens, '--chat': `${CHAT_MAX_W}px`, '--sans': FONT.sans, '--serif': FONT.serif, '--mono': FONT.mono } as CSSProperties;

function readRoute(): Route | null {
  const match = /^#feature\/(header|header-long|quotas)\/(running|waiting|paused|merged|closed)$/.exec(location.hash);
  return match ? { id: match[1] as FeatureId, state: match[2] as State } : null;
}

function Tracker({ state, secondary }: { state: State; secondary: boolean }) {
  if (state === 'merged' || state === 'closed') return null;
  const accepted = secondary ? 2 : 6;
  const total = secondary ? 12 : 44;
  const bar = {
    segments: [
      { key: 'accepted' as const, count: accepted, label: 'принято', color: C.success },
      { key: 'work' as const, count: 1, label: 'в работе', color: state === 'waiting' ? C.warning : state === 'paused' ? C.textMuted : C.info },
      { key: 'notCreated' as const, count: total - accepted - 1, label: 'осталось', color: C.progressTrack },
    ], percent: Math.round(100 * accepted / total), inMaster: 0, masterDraw: 0,
  };
  return <FeatureTrackerBar bar={bar} ariaLabel={`Готово ${accepted} из ${total} шагов`} testId="edge" style={{ height: SP.xxs, gap: 0, borderRadius: 0 }} />;
}

function TechnicalCluster({ phone }: { phone: boolean }) {
  // Неподвижный фон сравнения: настройки, пилюли и действия не прототипируем заново.
  return <div className="technical" data-testid="technical" aria-hidden="true">
    <span className="quota-pill">{icon(Gauge)}<b>62%</b>{!phone && <span>кэш</span>}</span>
    {!phone && <><Badge>0,08 $</Badge><span className="static-icon">{icon(FileText, ICON_SIZE.sm)}</span><span className="static-icon">{icon(Pin, ICON_SIZE.sm)}</span></>}
    <span className="static-icon">{icon(Ellipsis, ICON_SIZE.md)}</span>
  </div>;
}

function Preview({ variant, state, phone, long, multiple, onNavigate }: {
  variant: Variant; state: State; phone: boolean; long: boolean; multiple: boolean;
  onNavigate: (route: string, anchor: HTMLElement) => void;
}) {
  const [index, setIndex] = useState(0);
  const [reply, setReply] = useState(false);
  const [draft, setDraft] = useState('');
  const textarea = useRef<HTMLDivElement>(null);
  const featured = variant !== 'base';
  const isNew = featured && variant !== 'before';
  const canSwitch = isNew && multiple;
  const secondary = canSwitch && index === 1;
  const id = secondary ? 'quotas' : long ? 'header-long' : 'header';
  const current = secondary ? 'paused' : state;
  const name = names[id];
  const label = word(current);
  const count = secondary ? '2/12' : '6/44';
  const waiting = current === 'waiting';
  const tone = waiting ? C.warningText : current === 'merged' ? C.successText : C.textSecondary;
  const url = `#feature/${id}/${current}`;
  const open = (event: MouseEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    onNavigate(url, event.currentTarget as HTMLElement);
  };
  const routeLabel = `К фиче: ${name}, ${current === 'closed' ? featureRunStatusTag(current).label : label}${variant === 'v1' && current === 'running' ? ', готово 6 из 44 шагов' : ''}`;
  const action = () => {
    setReply(true);
    requestAnimationFrame(() => textarea.current?.querySelector('textarea')?.focus());
  };
  const meta = <span className="ordinary-meta"><span className="ordinary-topic" title="Из задачи">{icon(ListChecks)}{!phone && <span className="truncate">Из задачи</span>}</span>{!phone && <span className="truncate">Рабочая среда</span>}</span>;
  const featureName = <span className="feature-name truncate" data-testid="feature-name">{name}</span>;
  const status = <span data-testid="state" className="state" style={{ color: tone }}>
    {variant === 'v1' && current === 'running' ? count : label}
  </span>;
  const namedFeature = <span className="feature-label">
    {icon(waiting ? CircleAlert : Diamond)}{featureName}{status}
  </span>;
  const tag = <Badge size="xs" icon={icon(waiting ? CircleAlert : Diamond)} tone={waiting ? 'warning' : current === 'merged' ? 'success' : 'neutral'}
    style={{ flexShrink: 1, paddingInline: SP.xs, color: tone, background: waiting ? C.warningBg : current === 'merged' ? C.successBg : C.bgSelected }}><span data-testid="state">{label}</span></Badge>;
  const chip = <span className="feature-chip" style={{ color: tone, background: waiting ? C.warningBg : C.bgSelected }}>
    {icon(waiting ? CircleAlert : Diamond)}{featureName}{status}
  </span>;
  const link = <Button size="xs" variant="ghost" dataTestId="feature-link" href={url} onClick={open} ariaLabel={routeLabel} title={`${name} · ${label}`}
    style={{ ...textTarget, flex: '0 1 auto', color: tone, maxWidth: '100%' }}>
    {variant === 'v3' ? tag : variant === 'v2' ? chip : namedFeature}
  </Button>;
  const next = secondary ? names[long ? 'header-long' : 'header'] : names.quotas;
  const switcher = canSwitch && <Button size="xs" variant="ghost" dataTestId="feature-next" ariaLabel={`Следующая фича: ${next}. Сейчас ${index + 1} из 2`} title={`Следующая фича: ${next}`}
    style={{ ...textTarget, justifyContent: 'center', flexShrink: 0, color: C.textSecondary, fontSize: FS.xs }} onClick={() => setIndex(i => 1 - i)}>
    {index + 1}/2{icon(ArrowRight)}
  </Button>;
  return <div className="workspace" data-variant={variant}>
    {!phone && <aside className="rail" aria-hidden="true"><span>{icon(MessageSquare, ICON_SIZE.sm)}</span>{icon(ListChecks, ICON_SIZE.sm)}</aside>}
    <div className="canvas">
      <div className="column">
        <header className="chat-head" data-testid="chat-header">
          <div className="toolbar" data-test-row>
            {phone && <span className="static-icon" aria-hidden="true">{icon(ArrowLeft, ICON_SIZE.md)}</span>}
            <div className="identity">
              <div className="title" data-testid="chat-title"><span className="truncate">Сверка</span>{phone && icon(ChevronDown)}</div>
              {(!isNew || variant === 'v2') && <div className="ordinary-slot">{variant === 'before' ? <div className="feature-row before-row">{link}{!phone && <span className="old-detail">{count} · ≈ 2 ч</span>}</div> : meta}</div>}
              {isNew && <div className="feature-slot" data-testid="placement" data-test-row>
                <div className="feature-row">{link}{switcher}{variant !== 'v2' && meta}</div>
              </div>}
            </div>
            {featured && waiting && !phone && <Button variant="primary" size="xs" dataTestId="alarm" ariaLabel={`Ответить здесь: ${name}`} style={{ ...target, whiteSpace: 'nowrap', flexShrink: 0 }} onClick={action}>Ответить здесь</Button>}
            <TechnicalCluster phone={phone} />
          </div>
          {(variant === 'before' || variant === 'v3') && <Tracker state={current} secondary={secondary} />}
        </header>
        <div className="conversation">
          <p><span aria-hidden="true">{icon(GitBranch)}</span> Основная ветка</p>
          <div>Собрала материалы для сверки. Обсудим решение здесь.</div>
          {reply && <div ref={textarea}><TextArea ariaLabel="Ответ в чате" placeholder="Напишите ответ…" value={draft} onChange={setDraft} /></div>}
        </div>
      </div>
    </div>
  </div>;
}

function App() {
  const [state, setState] = useState<State>(states.find(s => s === params.get('s')) ?? 'waiting');
  const [w, setWidth] = useState(params.get('w') === '390' ? '390' : '1280');
  const [theme, setTheme] = useState(params.get('theme') === 'dark' ? 'dark' : 'light');
  const [long, setLong] = useState(params.get('long') === '1');
  const [multiple, setMultiple] = useState(params.get('many') === '1');
  const [viewport, setViewport] = useState(innerWidth);
  const [route, setRoute] = useState(readRoute);
  const [answered, setAnswered] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const width = Math.min(Number(w), viewport);
  const phone = width <= MOBILE_MAX;
  useEffect(() => {
    const resize = () => setViewport(innerWidth);
    const hashchange = () => { setRoute(readRoute()); setAnswered(false); };
    addEventListener('resize', resize);
    addEventListener('hashchange', hashchange);
    return () => { removeEventListener('resize', resize); removeEventListener('hashchange', hashchange); };
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    const query = new URLSearchParams({ s: state, theme, w, long: long ? '1' : '0', many: multiple ? '1' : '0' });
    try { history.replaceState(history.state, '', `?${query}${location.hash}`); } catch { /* На локальных файлах браузер может запретить изменение запроса. */ }
  }, [state, w, theme, long, multiple]);
  useEffect(() => { if (route) heading.current?.focus(); else returnFocus.current?.focus(); }, [route]);
  const onNavigate = (href: string, anchor: HTMLElement) => { returnFocus.current = anchor; location.hash = href; };
  const back = () => { if (returnFocus.current) history.back(); else location.hash = ''; };
  return <div style={{ ...vars, maxWidth: width }} className={`gallery ${phone ? 'phone' : ''}`}>
    <main hidden={!!route}>
      <div className="intro">
        <h1>Фича в шапке чата</h1>
        <p>Меняется только представление фичи. Выберите состояние, чтобы сравнить три варианта с чатом без фичи.</p>
        <div className="controls">
          <label><span>Состояние</span><Select value={state} options={states.map(s => ({ value: s, label: word(s) }))} onChange={s => s && setState(s)} /></label>
          <label><span>Тема</span><Select value={theme} options={[{ value: 'light', label: 'Светлая' }, { value: 'dark', label: 'Тёмная' }]} onChange={t => t && setTheme(t)} /></label>
          <label><span>Ширина</span><Select value={w} options={[{ value: '1280', label: '1280 px' }, { value: '390', label: '390 px' }]} onChange={value => value && setWidth(value)} /></label>
        </div>
        <div className="toggles">
          <Button variant={long ? 'secondary' : 'ghost'} size="xs" style={target} ariaLabel="Длинное название" ariaPressed={long} onClick={() => setLong(value => !value)}>Длинное название</Button>
          <Button variant={multiple ? 'secondary' : 'ghost'} size="xs" style={target} ariaLabel="Несколько фич" ariaPressed={multiple} onClick={() => setMultiple(value => !value)}>Несколько фич</Button>
        </div>
      </div>
      <section className="frames" data-testid="frames" aria-label="Сравнение шапок">
        <div className="frame-heading"><strong>{word(state)}{long ? ' · длинное название' : ''}</strong><span>{width} px · {theme === 'dark' ? 'тёмная' : 'светлая'}</span></div>
        {variants.map(([variant, name, caption]) => <article className="specimen" key={variant}>
          <div className="spec-label"><h2>{name}</h2><span>{caption}</span></div>
          <Preview key={`${long}/${multiple}/${state}`} {...{ variant, state, phone, long, multiple, onNavigate }} />
        </article>)}
      </section>
      <p className="footnote">Технические значки, меню, настройка видимости и кнопки добавления не входят в макет. Связанные фичи листаются кнопкой «1/2»; переход не открывает поповер.</p>
    </main>
    {route && <main className="feature-page" data-testid="feature-page">
      <IconButton size="lg" title="Назад к сравнению" ariaLabel="Назад к сравнению" onClick={back}>{icon(ArrowLeft, ICON_SIZE.sm)}</IconButton>
      <h1 ref={heading} tabIndex={-1}>{names[route.id]}</h1>
      <p className="page-state" style={{ color: route.state === 'waiting' ? C.warningText : C.textSecondary }}>{word(route.state)}</p>
      <p>Принято {route.id === 'quotas' ? '2 из 12' : '6 из 44'} шагов.{route.state === 'running' ? ' Примерный остаток — 2 ч.' : ''}</p>
      {route.state === 'waiting' && <><p>Нужно выбрать, как показывать фичу в шапке.</p>
        <Button variant="primary" style={target} dataTestId="page-alarm" ariaLabel={`Ответить: ${names[route.id]}`} onClick={() => setAnswered(true)}>Ответить</Button>
        <p role="status">{answered ? 'В приложении это действие откроет чат, где ждут ответ.' : ''}</p>
      </>}
    </main>}
  </div>;
}

createRoot(document.getElementById('root')!).render(<App />);
