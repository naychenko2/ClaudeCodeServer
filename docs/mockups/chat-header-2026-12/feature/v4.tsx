import { useEffect, useRef, useState, type CSSProperties, type MouseEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowLeft, ChevronDown, ChevronRight, Diamond, Ellipsis, FileText, Gauge, GitBranch, ListChecks, MessageSquare, Pin } from 'lucide-react';
import { C, CHAT_MAX_W, FONT, FS, SP, TB } from '../../../../frontend/src/lib/design';
import { MOBILE_MAX } from '../../../../frontend/src/lib/breakpoints';
import { Badge } from '../../../../frontend/src/components/ui/Badge';
import { Button } from '../../../../frontend/src/components/ui/Button';
import { TextField } from '../../../../frontend/src/components/ui/Field';
import { Select } from '../../../../frontend/src/components/ui/Select';
import { ICON_SIZE, ICON_STROKE } from '../../../../frontend/src/components/ui/icons';
import { FeatureTrackerBar } from '../../../../frontend/src/components/chat/feature/FeatureTrackerBar';
import { featureRunStatusTag } from '../../../../frontend/src/components/feature/FeatureStatusTag';

// Фича 9e2438b8-96d0-4c10-a69b-c1e050cc79e9, шаг Д4.
const states = ['running', 'waiting', 'paused', 'merged', 'closed'] as const;
type State = typeof states[number];
const tones: Record<State, string> = {
  running: C.info, waiting: C.warning, paused: C.plan, merged: C.success, closed: C.textMuted,
};
const stateLabel = (state: State) => state === 'waiting' ? 'ждёт тебя' : featureRunStatusTag(state).label;
const examples = [
  ['base', 'Без фичи', 'Эталон высоты и правых значков', 'Кира · Сверка'],
  ['key', 'Ключевой чат', 'Одно имя вместо двух. Заголовок открывает фичу.', ''],
  ['step', 'Чат шага', 'Свой заголовок. Фича — тихая ссылка в мете.', 'Кира · Ш1 · Сверка'],
  ['executor', 'Чат исполнителя', 'Свой заголовок. Связь с фичей устроена так же.', 'Егор · Ш2 · План'],
] as const;
type Example = typeof examples[number][0];
type FeatureId = 'header' | 'quotas';
const initialName = 'Шапка чата';
const longName = 'Шапка чата: видимость технических значков и представление связанных фич на телефоне, в узкой колонке и на широком экране перед выпуском';
const secondName = 'Квоты';
const params = new URLSearchParams(location.search);
const hit = { minHeight: TB.iconHitMobile, minWidth: TB.iconHitMobile };
const quietHit = { ...hit, padding: 0, border: 'none', gap: SP.xs } as const;
const icon = (Icon: typeof Diamond, size: number = ICON_SIZE.xs) => <Icon aria-hidden="true" size={size} strokeWidth={ICON_STROKE} />;
const vars = {
  ...Object.fromEntries(Object.entries({ sp: SP, fs: FS, tb: TB }).flatMap(([group, scale]) =>
    Object.entries(scale).filter(([, value]) => typeof value === 'number').map(([key, value]) => [`--${group}-${key}`, `${value}px`]))),
  '--chat': `${CHAT_MAX_W}px`, '--sans': FONT.sans, '--serif': FONT.serif,
} as CSSProperties;

function routeFromHash(): FeatureId | null {
  if (location.hash === '#feature/header') return 'header';
  if (location.hash === '#feature/quotas') return 'quotas';
  return null;
}

function progress(state: State, secondary: boolean) {
  const total = secondary ? 12 : 44;
  return { total, accepted: state === 'merged' ? total : secondary ? 2 : 6 };
}

function Edge({ state, accepted, total }: { state: State; accepted: number; total: number }) {
  const percent = Math.round(100 * accepted / total);
  return <div className="v4-edge" aria-hidden="true">
    <FeatureTrackerBar testId="edge" style={{ height: SP.xxs, gap: 0, borderRadius: 0 }} bar={{
      segments: [
        ...(accepted > 0 ? [{ key: 'accepted' as const, count: accepted, label: 'принято', color: tones[state] }] : []),
        ...(total > accepted ? [{ key: 'notCreated' as const, count: total - accepted, label: 'осталось', color: C.progressTrack }] : []),
      ],
      percent, inMaster: 0, masterDraw: 0,
    }} />
  </div>;
}

function TechnicalCluster({ phone }: { phone: boolean }) {
  // Неподвижный правый кластер из Д3 — ни один контрол здесь не переосмысляем.
  return <div className="technical" data-testid="technical" aria-hidden="true">
    <span className="quota-pill">{icon(Gauge)}<b>62%</b>{!phone && <span>кэш</span>}</span>
    {!phone && <><Badge>0,08 $</Badge><span className="static-icon">{icon(FileText, ICON_SIZE.sm)}</span><span className="static-icon">{icon(Pin, ICON_SIZE.sm)}</span></>}
    <span className="static-icon">{icon(Ellipsis, ICON_SIZE.md)}</span>
  </div>;
}

function Preview({ kind, title, state, phone, name, multiple, onNavigate }: {
  kind: Example; title: string; state: State; phone: boolean; name: string; multiple: boolean;
  onNavigate: (href: string, anchor: HTMLElement) => void;
}) {
  const [index, setIndex] = useState(0);
  const key = kind === 'key';
  const base = kind === 'base';
  const canSwitch = !key && !base && multiple;
  const secondary = canSwitch && index === 1;
  const activeName = secondary ? secondName : name;
  const activeState = secondary ? 'paused' : state;
  const { accepted, total } = progress(activeState, secondary);
  const href = `#feature/${secondary ? 'quotas' : 'header'}`;
  const open = (event: MouseEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    onNavigate(href, event.currentTarget as HTMLElement);
  };
  const link = <Button size="xs" variant="ghost" href={href} onClick={open} dataTestId="feature-link"
    ariaLabel={`${activeName} — открыть фичу. Состояние: ${stateLabel(activeState)}. Принято ${accepted} из ${total} шагов.`}
    title={activeName} style={{ ...quietHit, font: 'inherit', color: 'inherit', width: key ? 'fit-content' : undefined, maxWidth: '100%', justifyContent: 'flex-start' }}>
    {!key && icon(Diamond)}<span className="truncate v4-link-text">{activeName}</span>
  </Button>;
  const nextName = secondary ? name : secondName;
  return <div className="workspace" data-kind={kind}>
    {!phone && <aside className="rail" aria-hidden="true"><span>{icon(MessageSquare, ICON_SIZE.sm)}</span>{icon(ListChecks, ICON_SIZE.sm)}</aside>}
    <div className="canvas"><div className="column">
      <header className="chat-head" data-testid="chat-header">
        <div className="toolbar" data-testid="toolbar">
          {phone && <span className="static-icon" aria-hidden="true">{icon(ArrowLeft, ICON_SIZE.md)}</span>}
          <div className="v4-identity">
            <h3 className="title v4-title" data-testid="chat-title" title={key ? undefined : title}>
              {key ? link : <><span className="truncate">{title}</span>{phone && base && icon(ChevronDown)}</>}
            </h3>
            {base && <span className="ordinary-meta" aria-label="Из задачи"><span className="ordinary-topic">{icon(ListChecks)}{!phone && 'Из задачи'}</span>{!phone && 'Рабочая среда'}</span>}
            {!base && !key && <div className="v4-meta" data-testid="feature-meta">
              {link}
              {canSwitch && <Button size="xs" variant="ghost" style={{ ...quietHit, flexShrink: 0, color: C.textSecondary, fontSize: FS.xs }}
                ariaLabel={`Следующая фича: ${nextName}. Сейчас ${index + 1} из 2`} title={`Следующая фича: ${nextName}`}
                dataTestId="feature-next" onClick={() => setIndex(i => 1 - i)}>{index + 1}/2{icon(ChevronRight)}</Button>}
            </div>}
          </div>
          <TechnicalCluster phone={phone} />
        </div>
        {!base && <Edge state={activeState} accepted={accepted} total={total} />}
      </header>
      <div className="conversation"><p>{icon(GitBranch)} Основная ветка</p><div>Собрала материалы для сверки. Обсудим решение здесь.</div></div>
    </div></div>
  </div>;
}

function App() {
  const [state, setState] = useState<State>(states.find(s => s === params.get('s')) ?? 'waiting');
  const [widthOption, setWidth] = useState(params.get('w') === '390' ? '390' : '1280');
  const [viewport, setViewport] = useState(innerWidth);
  const [theme, setTheme] = useState(params.get('theme') === 'dark' ? 'dark' : 'light');
  const [multiple, setMultiple] = useState(params.get('many') === '1');
  const [name, setName] = useState(params.get('long') === '1' ? longName : initialName);
  const [draft, setDraft] = useState('Шапка и навигация чата');
  const [notice, setNotice] = useState('');
  const [route, setRoute] = useState(routeFromHash);
  const heading = useRef<HTMLHeadingElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const width = Math.min(Number(widthOption), viewport);
  const phone = width <= MOBILE_MAX;
  const pageState = route === 'quotas' ? 'paused' : state;
  const pageProgress = progress(pageState, route === 'quotas');
  const onNavigate = (href: string, anchor: HTMLElement) => { returnFocus.current = anchor; location.hash = href; };
  const back = () => { if (returnFocus.current) history.back(); else location.hash = ''; };

  useEffect(() => {
    const resize = () => setViewport(innerWidth);
    const hashchange = () => setRoute(routeFromHash());
    addEventListener('resize', resize);
    addEventListener('hashchange', hashchange);
    return () => { removeEventListener('resize', resize); removeEventListener('hashchange', hashchange); };
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    const query = new URLSearchParams({ s: state, theme, w: widthOption, long: name === longName ? '1' : '0', many: multiple ? '1' : '0' });
    try { history.replaceState(history.state, '', `?${query}${location.hash}`); } catch { /* Некоторые браузеры не меняют запрос у локального файла. */ }
  }, [state, theme, widthOption, name, multiple]);
  useEffect(() => { if (route) heading.current?.focus(); else returnFocus.current?.focus(); }, [route]);

  const changeName = (source: 'start' | 'feature' | 'chat') => {
    const next = draft.trim();
    if (!next) return;
    setName(next);
    const prefix = source === 'start' ? 'Фича запущена' : source === 'feature' ? 'Имя изменено на странице фичи' : 'Переименование из чата подтверждено для всей фичи';
    setNotice(`${prefix}. Имя фичи и ключевого чата: «${next}». Заголовки остальных чатов не изменились.`);
  };

  return <div className={`gallery v4 ${phone ? 'phone' : ''}`} style={{ ...vars, maxWidth: width }}>
    <main hidden={!!route}>
      <div className="intro">
        <p className="v4-version">Д4 · Вариант 4</p>
        <h1>Одно имя для фичи и ключевого чата</h1>
        <p>В ключевом чате название открывает фичу. В остальных чатах ссылка остаётся в мете. Состояние видно только по нижней кромке; точное название состояния и счёт — на странице фичи.</p>
        <div className="controls">
          <label><span>Состояние</span><Select value={state} options={states.map(s => ({ value: s, label: stateLabel(s) }))} onChange={s => s && setState(s)} /></label>
          <label><span>Тема</span><Select value={theme} options={[{ value: 'light', label: 'Светлая' }, { value: 'dark', label: 'Тёмная' }]} onChange={t => t && setTheme(t)} /></label>
          <label><span>Ширина</span><Select value={widthOption} options={[{ value: '1280', label: '1280 пикселей' }, { value: '390', label: '390 пикселей' }]} onChange={w => w && setWidth(w)} /></label>
        </div>
        <div className="toggles">
          <Button variant="ghost" size="xs" style={hit} ariaPressed={name === longName} onClick={() => { setName(name === longName ? initialName : longName); setNotice(''); }}>Длинное название</Button>
          <Button variant="ghost" size="xs" style={hit} ariaPressed={multiple} onClick={() => setMultiple(value => !value)}>Несколько фич</Button>
        </div>
      </div>
      <section data-testid="frames" aria-label="Сравнение шапок">
        <div className="frame-heading"><strong>Шапка чата</strong><span>{width} пикселей · {theme === 'dark' ? 'тёмная' : 'светлая'}</span></div>
        {examples.map(([kind, label, caption, title]) => <article key={kind}>
          <div className="spec-label"><h2>{label}</h2><span>{caption}</span></div>
          <Preview key={`${kind}/${multiple}`} {...{ kind, title, state, phone, name, multiple, onNavigate }} />
        </article>)}
      </section>
      <section className="v4-naming" aria-labelledby="naming">
        <h2 id="naming">Как меняется имя</h2>
        <p>При старте ключевой чат получает имя фичи. После переименования фичи заголовок ключевого чата обновляется. Ручное переименование из ключевого чата меняет имя всей фичи — только после явного подтверждения.</p>
        <label><span>Название фичи</span><TextField value={draft} onChange={setDraft} style={{ minHeight: TB.iconHitMobile }} /></label>
        <div className="toggles">
          <Button size="sm" variant="secondary" style={hit} disabled={!draft.trim()} onClick={() => changeName('start')}>Запустить фичу</Button>
          <Button size="sm" variant="secondary" style={hit} disabled={!draft.trim()} onClick={() => changeName('feature')}>Сохранить на странице фичи</Button>
          <Button size="sm" variant="secondary" style={hit} disabled={!draft.trim()} onClick={() => changeName('chat')}>Переименовать фичу из чата</Button>
        </div>
        <p role="status">{notice}</p>
      </section>
    </main>
    {route && <main className="feature-page" data-testid="feature-page">
      <Button size="sm" variant="ghost" style={quietHit} onClick={back} leftIcon={icon(ArrowLeft, ICON_SIZE.sm)}>Назад к макету</Button>
      <h1 ref={heading} tabIndex={-1}>{route === 'quotas' ? secondName : name}</h1>
      <p className="page-state">Состояние: {stateLabel(pageState)}</p>
      <p>Принято {pageProgress.accepted} из {pageProgress.total} шагов.</p>
      {pageState === 'waiting' && <p>Нужно выбрать, как показывать фичу в шапке. В приложении здесь доступен переход к чату, где ждут ответ.</p>}
    </main>}
  </div>;
}

createRoot(document.getElementById('root')!).render(<App />);
