import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { Archive, ArrowLeft, ChevronRight, Clock, Diamond, Ellipsis, FileText, Gauge, ListChecks, MessageSquare, Monitor, Pin, Plus } from 'lucide-react';
import { C, CHAT_MAX_W, FONT, FS, R, SP, TB } from '../../../../frontend/src/lib/design';
import { MOBILE_MAX } from '../../../../frontend/src/lib/breakpoints';
import { Badge } from '../../../../frontend/src/components/ui/Badge';
import { Button } from '../../../../frontend/src/components/ui/Button';
import { IconButton } from '../../../../frontend/src/components/ui/IconButton';
import { Modal } from '../../../../frontend/src/components/ui/Modal';
import { Select } from '../../../../frontend/src/components/ui/Select';
import { ICON_SIZE, ICON_STROKE } from '../../../../frontend/src/components/ui/icons';
import { FeatureTrackerBar } from '../../../../frontend/src/components/chat/feature/FeatureTrackerBar';
import { featureRunStatusTag } from '../../../../frontend/src/components/feature/FeatureStatusTag';
import { PersonaAvatar } from '../../../../frontend/src/features/personas/PersonaAvatar';
import type { Persona } from '../../../../frontend/src/features/personas/types';
import { projectTone } from '../../../../frontend/src/lib/projectTone';
import type { Project } from '../../../../frontend/src/types';

// Фича 9e2438b8-96d0-4c10-a69b-c1e050cc79e9, шаг Д6 (V5+).
const states = ['running', 'waiting', 'paused', 'merged', 'closed'] as const;
type State = typeof states[number];
const tones = { running: C.info, waiting: C.warning, paused: C.plan, merged: C.success, closed: C.textMuted };
const label = (state: State) => featureRunStatusTag(state).label;
const icon = (Icon: typeof Diamond, size: number = ICON_SIZE.xs) => <Icon aria-hidden="true" size={size} strokeWidth={ICON_STROKE} />;
const hit = { minHeight: TB.iconHitMobile, minWidth: TB.iconHitMobile };
const quietHit = { ...hit, padding: 0, border: 'none', gap: SP.xs };
const vars = {
  ...Object.fromEntries(Object.entries({ sp: SP, fs: FS, tb: TB }).flatMap(([group, scale]) =>
    Object.entries(scale).filter(([, value]) => typeof value === 'number').map(([key, value]) => [`--${group}-${key}`, `${value}px`]))),
  '--chat': `${CHAT_MAX_W}px`, '--sans': FONT.sans, '--serif': FONT.serif, '--v5-avatar-radius': R.full,
} as CSSProperties;
const projectFixture = (id: string, name: string, color?: string): Project => ({
  id, name, rootPath: '', createdAt: '', updatedAt: '', icon: color ? { kind: 'initials', color } : undefined,
});
const project = projectFixture('workspace', 'Рабочая среда', 'cyan');
const archiveProject = projectFixture('archive', 'Личный архив');

function titlePalette() {
  const theme = getComputedStyle(document.documentElement);
  const resolve = (color: string) => color.startsWith('var(') ? theme.getPropertyValue(color.slice(4, -1)).trim() : color;
  const rgb = (hex: string) => [1, 3, 5].map(offset => parseInt(hex.slice(offset, offset + 2), 16));
  const luminance = (channels: number[]) => channels.reduce((sum, channel, i) => {
    const s = channel / 255;
    return sum + [0.2126, 0.7152, 0.0722][i] * (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4);
  }, 0);
  const background = luminance(rgb(resolve(C.bgMain)));
  const heading = rgb(resolve(C.textHeading));
  return Object.fromEntries([project, archiveProject].map(item => {
    const tone = projectTone(item)!;
    const base = rgb(resolve(tone));
    // 16 px на телефоне — обычный текст: держим 4,5:1 на обеих ширинах.
    for (let mix = 0; mix < 100; mix += 5) {
      const l = luminance(base.map((channel, i) => channel + (heading[i] - channel) * mix / 100));
      if ((Math.max(l, background) + 0.05) / (Math.min(l, background) + 0.05) >= 4.5) {
        return [item.id, mix ? `color-mix(in srgb, ${tone} ${100 - mix}%, ${C.textHeading})` : tone];
      }
    }
    return [item.id, C.textHeading];
  }));
}
const defaultTitle = 'Новый чат';
const shortFeature = 'Шапка чата';
const longFeature = 'Шапка чата: видимость технических значков и представление связанных фич на телефоне и широком экране перед выпуском';
const longTitle = 'Согласование очень длинного названия сценария, который должен пережить смену устройства, проекта и режима работы';
const persona = (id: string, name: string, role: string, color: string, scope: Persona['scope'] = 'project'): Persona => ({
  id, name, role, handle: id, ownerId: 'mockup', scope, avatar: { kind: 'initials', color }, memoryEnabled: false,
});
const kira = persona('kira', 'Кира', 'Разработчик интерфейса', 'purple');
const egor = persona('egor', 'Егор', 'Планировщик', 'blue');
const sofya = persona('sofya', 'Софья', 'Оркестратор', 'green');
const alisa = persona('alisa', 'Алиса', 'Личный помощник', 'orange', 'global');

type Scene = {
  id: string; caption: string; title: string; project?: Project; tags?: string[]; people?: Persona[];
  active?: string; marker?: 'temporary' | 'archived' | 'online' | 'offline'; feature?: 'key' | 'related';
};
const scenes: Scene[] = [
  { id: 'ordinary', caption: 'Обычный чат', title: 'Как устроены фоновые задачи' },
  { id: 'empty', caption: 'Пустое название', title: '', people: [alisa] },
  { id: 'default', caption: 'Название по умолчанию', title: defaultTitle, project, people: [kira] },
  { id: 'persona-project', caption: 'Проектная персона', title: 'Сверка перед выпуском', project, people: [kira] },
  { id: 'persona-global', caption: 'Глобальная персона', title: 'Разобрать входящие', people: [alisa] },
  { id: 'group', caption: 'Групповой чат', title: 'Согласование шапки', project, people: [kira, egor, sofya], active: egor.id },
  { id: 'project', caption: 'Проект и теги', title: 'Сценарии панели поиска', project, tags: ['Поиск', 'Дизайн', 'Мобильная версия'] },
  { id: 'key', caption: 'Ключевой чат фичи', title: 'Обсуждение шапки', tags: ['Дизайн'], people: [sofya], feature: 'key' },
  { id: 'step', caption: 'Чат шага', title: 'Ш1 · Сверка', project, tags: ['Дизайн'], people: [kira], feature: 'related' },
  { id: 'executor', caption: 'Чат исполнителя', title: 'Ш2 · План', project, tags: ['План'], people: [egor], feature: 'related' },
  { id: 'temporary', caption: 'Временный чат', title: 'Черновик письма', marker: 'temporary' },
  { id: 'archived', caption: 'Архивный чат', title: 'Итоги прошлой недели', marker: 'archived' },
  { id: 'device-online', caption: 'Локальный проект · в сети', title: 'Заметки на ноутбуке', project: archiveProject, marker: 'online' },
  { id: 'device-offline', caption: 'Локальный проект · офлайн', title: 'Заметки на ноутбуке', project: archiveProject, marker: 'offline' },
  { id: 'long-title', caption: 'Длинное название чата', title: longTitle, project, tags: ['Мобильная версия', 'Проверка'], people: [kira] },
];
const markers = {
  temporary: { text: 'Осталось 2 ч', glyph: Clock, tone: 'neutral' },
  archived: { text: 'В архиве', glyph: Archive, tone: 'neutral' },
  online: { text: 'В сети', glyph: Monitor, tone: 'neutral' },
  offline: { text: 'Офлайн', glyph: Monitor, tone: 'warning' },
} as const;

function TechnicalCluster({ phone }: { phone: boolean }) {
  // Неподвижный правый кластер V4; поведение действий не прототипируем заново.
  return <div className="technical" data-testid="technical" aria-hidden="true">
    <span className="quota-pill">{icon(Gauge)}<b>62%</b>{!phone && <span>кэш</span>}</span>
    {!phone && <><Badge>0,08 $</Badge><span className="static-icon">{icon(FileText, ICON_SIZE.sm)}</span><span className="static-icon">{icon(Pin, ICON_SIZE.sm)}</span></>}
    <span className="static-icon">{icon(Ellipsis, ICON_SIZE.md)}</span>
  </div>;
}

type FeatureId = 'header' | 'quotas';
const hrefFor = (id: FeatureId) => `#feature/${id}`;
const routeFromHash = () => location.hash === hrefFor('header') ? 'header' : location.hash === hrefFor('quotas') ? 'quotas' : null;
function feature(id: FeatureId, state: State, long: boolean) {
  const other = id === 'quotas';
  const current = other ? 'paused' : state;
  const total = other ? 12 : 44;
  return { id, project, name: other ? 'Квоты' : long ? longFeature : shortFeature, state: current, total, accepted: current === 'merged' ? total : other ? 2 : 6 };
}

type Feature = ReturnType<typeof feature>;
function Edge({ state, accepted, total }: Feature) {
  return <div className="v5-edge" aria-hidden="true">
    <FeatureTrackerBar testId="edge" style={{ height: SP.xxs, gap: 0, borderRadius: 0 }} bar={{
      segments: [
        { key: 'accepted', count: accepted, label: 'принято', color: tones[state] },
        ...(total > accepted ? [{ key: 'notCreated' as const, count: total - accepted, label: 'осталось', color: C.progressTrack }] : []),
      ],
      percent: Math.round(100 * accepted / total), inMaster: 0, masterDraw: 0,
    }} />
  </div>;
}

type Card = { people: Persona[]; active?: string; anchor: HTMLElement };
function AvatarTrigger({ people, active, phone, onOpen }: Omit<Card, 'anchor'> & { phone: boolean; onOpen: (card: Card) => void }) {
  const group = people.length > 1;
  const title = group ? `Участники чата: ${people.map(p => p.name).join(', ')}` : `Карточка персоны: ${people[0].name}`;
  const size = group ? SP.lg + SP.xs : phone ? SP.xl : SP.xxl;
  return <IconButton size="lg" variant="media" className="v5-avatar" ariaLabel={title} title={title}
    style={{ ...hit, width: 'auto' }} onClick={e => onOpen({ people, active, anchor: e.currentTarget as HTMLElement })}>
    <span className="v5-stack" aria-hidden="true">{people.map((p, i) => <span className={group ? 'v5-stack-face' : undefined} key={p.id}
      style={group ? { marginInlineStart: i ? -SP.sm : 0, borderColor: p.id === active ? C.accent : C.bgMain, zIndex: p.id === active ? people.length + 1 : people.length - i } : undefined}>
      <PersonaAvatar persona={p} size={size} />
    </span>)}{group && people.length < 4 && <span className="v5-stack-add">{icon(Plus)}</span>}</span>
  </IconButton>;
}

function Preview({ scene, phone, state, long, multiple, titleColors, onNavigate, onOpen }: {
  scene: Scene; phone: boolean; state: State; long: boolean; multiple: boolean; titleColors: Record<string, string>;
  onNavigate: (id: FeatureId, anchor: HTMLElement) => void; onOpen: (card: Card) => void;
}) {
  const [other, setOther] = useState(false);
  const hasSwitch = scene.feature === 'related' && multiple;
  const current = scene.feature ? feature(hasSwitch && other ? 'quotas' : 'header', state, long) : null;
  const key = scene.feature === 'key';
  const title = key && current ? current.name : scene.title.trim() || defaultTitle;
  const titleProject = key ? current?.project : scene.project;
  const titleColor = (titleProject && titleColors[titleProject.id]) ?? C.textHeading;
  const marker = scene.marker && markers[scene.marker];
  const hasMeta = !!(titleProject || scene.tags?.length || marker || (!key && current));
  const link = current && <Button size="xs" variant="ghost" href={hrefFor(current.id)} dataTestId="feature-link" title={current.name}
    ariaLabel={`${current.name} — открыть фичу. Состояние: ${label(current.state)}. Принято ${current.accepted} из ${current.total} шагов.`}
    style={{ ...quietHit, font: 'inherit', color: 'inherit', justifyContent: 'flex-start', maxWidth: '100%', flexShrink: key ? 1 : undefined }}
    onClick={(event: MouseEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      event.preventDefault();
      onNavigate(current.id, event.currentTarget as HTMLElement);
    }}>
    {!key && icon(Diamond)}<span className="truncate v5-link-text">{current.name}</span>
  </Button>;
  const nextName = other ? feature('header', state, long).name : 'Квоты';
  return <div className="workspace" data-kind={scene.id}>
    {!phone && <aside className="rail" aria-hidden="true"><span>{icon(MessageSquare, ICON_SIZE.sm)}</span>{icon(ListChecks, ICON_SIZE.sm)}</aside>}
    <div className="canvas"><div className="column">
      <header className="chat-head" data-testid="chat-header">
        <div className="toolbar" data-testid="toolbar">
          {phone && <span className="static-icon" aria-hidden="true">{icon(ArrowLeft, ICON_SIZE.md)}</span>}
          {scene.people && <AvatarTrigger people={scene.people} active={scene.active} phone={phone} onOpen={onOpen} />}
          <div className="v5-identity">
            <h3 className="title v5-title" data-testid="chat-title" title={key ? undefined : title} style={{ color: titleColor }}>
              {key ? link : <span className="truncate">{title}</span>}
            </h3>
            {hasMeta && <div className="v5-meta" data-testid="chat-meta">
              {titleProject && <span className="truncate v5-project" title={titleProject.name}>{titleProject.name}</span>}
              {scene.tags?.map((tag, i) => <span key={tag} className={`v5-tag ${i ? 'v5-tag-extra' : ''}`}>
                <Badge size="xs" title={tag} style={{ paddingInline: SP.xs }}>{tag}</Badge>
              </span>)}
              {marker && <Badge size="xs" tone={marker.tone} icon={icon(marker.glyph)}>{marker.text}</Badge>}
              {!key && current && <div className="v5-feature" data-testid="feature-meta">
                {link}
                {hasSwitch && <Button size="xs" variant="ghost" style={{ ...quietHit, flexShrink: 0, fontSize: FS.xs }}
                  ariaLabel={`Следующая фича: ${nextName}. Сейчас ${other ? 2 : 1} из 2`} title={`Следующая фича: ${nextName}`}
                  dataTestId="feature-next" onClick={() => setOther(value => !value)}>{other ? 2 : 1}/2{icon(ChevronRight)}</Button>}
              </div>}
            </div>}
          </div>
          <TechnicalCluster phone={phone} />
        </div>
        {current && <Edge {...current} />}
      </header>
    </div></div>
  </div>;
}

const params = new URLSearchParams(location.search);
function App() {
  const [state, setState] = useState<State>(states.find(s => s === params.get('s')) ?? 'waiting');
  const [widthOption, setWidth] = useState(params.get('w') === '390' ? '390' : '1280');
  const [viewport, setViewport] = useState(innerWidth);
  const [theme, setTheme] = useState(params.get('theme') === 'dark' ? 'dark' : 'light');
  const [titleColors, setTitleColors] = useState<Record<string, string>>({});
  const [long, setLong] = useState(params.get('long') === '1');
  const [multiple, setMultiple] = useState(params.get('many') === '1');
  const [route, setRoute] = useState(routeFromHash);
  const [card, setCard] = useState<Card | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const cardHeading = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const width = Math.min(Number(widthOption), viewport);
  const phone = width <= MOBILE_MAX;
  const pageFeature = route && feature(route, state, long);
  const onNavigate = (id: FeatureId, anchor: HTMLElement) => { returnFocus.current = anchor; location.hash = hrefFor(id); };
  const back = () => { if (returnFocus.current) history.back(); else location.hash = ''; };
  const cardAnchor = useRef<HTMLElement | null>(null);
  const closeCard = () => setCard(null);

  useEffect(() => {
    const resize = () => setViewport(innerWidth);
    const hashchange = () => setRoute(routeFromHash());
    addEventListener('resize', resize);
    addEventListener('hashchange', hashchange);
    return () => { removeEventListener('resize', resize); removeEventListener('hashchange', hashchange); };
  }, []);
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
    setTitleColors(titlePalette());
  }, [theme]);
  useEffect(() => {
    const query = new URLSearchParams({ s: state, theme, w: widthOption, long: long ? '1' : '0', many: multiple ? '1' : '0' });
    try { history.replaceState(history.state, '', `?${query}${location.hash}`); } catch { /* Часть браузеров не меняет запрос у локального файла. */ }
  }, [state, theme, widthOption, long, multiple]);
  useEffect(() => { if (route) heading.current?.focus(); else returnFocus.current?.focus(); }, [route]);
  useEffect(() => {
    if (card) {
      cardAnchor.current = card.anchor;
      cardHeading.current?.focus();
    } else {
      cardAnchor.current?.focus();
      cardAnchor.current = null;
    }
  }, [card]);

  return <div className={`gallery v5 ${phone ? 'phone' : ''}`} style={{ ...vars, maxWidth: width }}>
    <main hidden={!!route} inert={card ? true : undefined}>
      <div className="intro">
        <p className="v5-version">Д6 · Вариант 5+</p>
        <h1>Цвет проекта в названии чата</h1>
        <p>В проекте название чата окрашено в его цвет. Если второй строки нет, название стоит по центру шапки по вертикали. В ключевом чате заголовок по-прежнему открывает фичу.</p>
        <div className="controls">
          <label><span>Состояние фичи</span><Select value={state} options={states.map(s => ({ value: s, label: label(s) }))} onChange={s => s && setState(s)} /></label>
          <label><span>Тема</span><Select value={theme} options={[{ value: 'light', label: 'Светлая' }, { value: 'dark', label: 'Тёмная' }]} onChange={t => t && setTheme(t)} /></label>
          <label><span>Ширина</span><Select value={widthOption} options={[{ value: '1280', label: '1280 пикселей' }, { value: '390', label: '390 пикселей' }]} onChange={w => w && setWidth(w)} /></label>
        </div>
        <div className="toggles">
          <Button variant="ghost" size="xs" style={hit} ariaPressed={long} onClick={() => setLong(value => !value)}>Длинное имя фичи</Button>
          <Button variant="ghost" size="xs" style={hit} ariaPressed={multiple} onClick={() => setMultiple(value => !value)}>Несколько фич</Button>
        </div>
      </div>
      <section data-testid="frames" aria-label="Состояния шапки чата">
        <div className="frame-heading"><strong>Состояния шапки</strong><span>{width} px · {theme === 'dark' ? 'тёмная' : 'светлая'}</span></div>
        {scenes.map(scene => <article key={scene.id}>
          <div className="spec-label"><h2>{scene.caption}</h2><span>{scene.feature && label(state)}</span></div>
          <Preview key={`${scene.id}/${multiple}`} {...{ scene, phone, state, long, multiple, titleColors, onNavigate }} onOpen={setCard} />
        </article>)}
      </section>
    </main>
    {pageFeature && <main className="feature-page" data-testid="feature-page">
      <Button size="sm" variant="ghost" style={quietHit} onClick={back} leftIcon={icon(ArrowLeft, ICON_SIZE.sm)}>Назад к макету</Button>
      <h1 ref={heading} tabIndex={-1}>{pageFeature.name}</h1>
      <p className="page-state">Состояние: {label(pageFeature.state)}</p>
      <p>Принято {pageFeature.accepted} из {pageFeature.total} шагов.</p>
      {pageFeature.state === 'waiting' && <p>Нужно выбрать, как показывать фичу в шапке.</p>}
    </main>}
    {card && <Modal onClose={closeCard} hideCloseButton>
      <div role="dialog" aria-modal="true" aria-labelledby="v5-card-title" ref={cardHeading} tabIndex={-1} style={{ fontFamily: FONT.sans }}>
        <h2 id="v5-card-title" style={{ margin: 0, fontSize: FS.lg, color: C.textHeading }}>{card.people.length > 1 ? 'Участники чата' : card.people[0].name}</h2>
        <ul className="v5-card-members" style={{ marginBlock: SP.md }}>
          {card.people.map(p => <li key={p.id}>
            <PersonaAvatar persona={p} size={SP.xxl} />
            <div>{card.people.length > 1 && <strong>{p.name}</strong>}<div>{p.role} · {p.scope === 'global' ? 'Глобальная персона' : 'Проектная персона'}</div></div>
            {card.active === p.id && <Badge size="xs" tone="accent">Отвечает</Badge>}
          </li>)}
        </ul>
        <Button size="sm" variant="secondary" style={hit} onClick={closeCard}>Закрыть</Button>
      </div>
    </Modal>}
  </div>;
}

createRoot(document.getElementById('root')!).render(<App />);
