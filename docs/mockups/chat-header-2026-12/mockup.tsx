import React, { useEffect, useId, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Activity, Archive, ArrowLeft, ArrowUp, Bot, ChevronDown, CircleAlert, Clock3, Cpu, Diamond, Ellipsis, Folder, Gauge, GitBranch, Layers, ListChecks, MessageSquare, Monitor, PanelRight, Workflow, X } from 'lucide-react';
import { C, FONT, FS, R, SP, TB, CHAT_MAX_W } from '../../../frontend/src/lib/design';
import { Button } from '../../../frontend/src/components/ui/Button';
import { IconButton } from '../../../frontend/src/components/ui/IconButton';
import { Select } from '../../../frontend/src/components/ui/Select';
import { Menu, MenuItem } from '../../../frontend/src/components/ui/Menu';
import { Modal } from '../../../frontend/src/components/ui/Modal';
import { Badge } from '../../../frontend/src/components/ui/Badge';
import { TextArea } from '../../../frontend/src/components/ui/Field';
import { StatusTag, featureRunStatusTag } from '../../../frontend/src/components/feature/FeatureStatusTag';
import { ICON_SIZE, ICON_STROKE } from '../../../frontend/src/components/ui/icons';
import { MOBILE_MAX } from '../../../frontend/src/lib/breakpoints';
import { alerts, cases, comparisons, featureStates, people, turns, variantInfo } from './scenarios.mjs';

const featureNames = { header: 'Новая шапка чата', quotas: 'Квоты и расход' };
type FeatureId = keyof typeof featureNames;
type FeatureState = keyof typeof featureStates;
const cdComparisons = [...comparisons, { id: 'feature-links', label: 'Переход к фиче и переключатель' }];
const defaultScene = cases.find(item => item.id === 'feature-waiting')!;
const get = new URLSearchParams(location.search);
const initialView = ['1280', '800', '390'].includes(get.get('w') ?? '') ? get.get('w')! : 'auto';
const tokens = Object.fromEntries(Object.entries({ sp: SP, fs: FS, r: R, tb: TB }).flatMap(([ns, group]) =>
  Object.entries(group).filter(([, value]) => typeof value === 'number').map(([key, value]) => [`--${ns}-${key}`, `${value}px`])));
const styleVars = { ...tokens, '--sans': FONT.sans, '--serif': FONT.serif, '--mono': FONT.mono, '--chat': `${CHAT_MAX_W}px` } as React.CSSProperties;
const touch = { minHeight: TB.iconHitMobile, minWidth: TB.iconHitMobile };
const glyph = (Icon: typeof Activity, size = ICON_SIZE.sm) => <Icon size={size} strokeWidth={ICON_STROKE} aria-hidden="true" />;

type Scene = typeof defaultScene;
type Variant = keyof typeof variantInfo;
type Layer = 'chat' | 'features' | 'menu' | 'tech' | 'participants' | 'context' | 'alert';
type OpenLayer = { kind: Layer; anchor: HTMLElement };

function HeaderPreview({ scene, before = false, variant = 'c', phone, compact = false, withComposer = false, onFeature }: {
  scene: Scene; before?: boolean; variant?: Variant; phone: boolean; compact?: boolean; withComposer?: boolean;
  onFeature: (id: FeatureId, state: FeatureState, anchor: HTMLElement) => void;
}) {
  const [layer, setLayer] = useState<OpenLayer | null>(null);
  const [notice, setNotice] = useState('');
  const [draft, setDraft] = useState('');
  const atComposer = variant === 'd';
  const [activeFeature, setActiveFeature] = useState<FeatureId>('header');
  const featureState = activeFeature === 'quotas' ? 'running' : scene.feature as FeatureState | undefined;
  const feature = featureState && featureStates[featureState];
  const goToFeature = (anchor: HTMLElement) => { if (featureState) onFeature(activeFeature, featureState, anchor); };
  const turn = scene.turn && turns[scene.turn];
  const alarm = scene.alert && alerts[scene.alert];
  const overlayId = useId();
  const surface = useRef<HTMLDivElement>(null);
  const title = scene.count ? people.slice(0, Math.min(scene.count, phone && !before ? 2 : 3)).join(', ') +
    (scene.count > (phone && !before ? 2 : 3) ? ` и ещё ${scene.count - (phone && !before ? 2 : 3)}` : '') : scene.role ?? scene.title;
  const displayTurn = turn && !alarm && !feature && (!before || scene.turn === 'running') ? (phone ? turn.short : turn.full) : '';
  const titleHint = scene.person ? `${scene.role}: ${scene.person} — ${scene.title}` : scene.title;
  const tag = feature && { ...featureRunStatusTag(featureState), label: feature.word, ...(featureState === 'waiting' ? { dot: false } : {}) };
  const open = (kind: Layer, anchor: HTMLElement) => setLayer({ kind, anchor });
  const close = () => {
    setLayer(null);
    requestAnimationFrame(() => layer?.anchor.isConnected && layer.anchor.focus());
  };
  const act = (text: string) => { close(); setNotice(`В приложении: ${text.toLocaleLowerCase('ru')}. Макет не меняет данные.`); };
  useEffect(() => { if (layer) {
    if (phone) surface.current?.parentElement?.querySelector('button')?.focus();
    else surface.current?.focus();
  } }, [layer, phone]);
  const inLayer = (event: React.KeyboardEvent) => {
    if (!phone || event.key !== 'Tab') return;
    const controls = [...(surface.current?.parentElement?.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], select, input') ?? [])];
    const edge = event.shiftKey ? controls[0] : controls.at(-1);
    if (!controls.length || document.activeElement === edge) {
      event.preventDefault();
      (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
    }
  };
  const icons = {
    phone: phone ? 'lg' as const : 'md' as const,
    more: before ? 'Настроить шапку' : 'Ещё действия',
  };
  const featureTitle = `К фиче: ${featureNames[activeFeature]}${feature ? `, ${feature.word}, ${feature.note}` : ''}`;
  const summary = scene.speaker ? `${scene.speaker} говорит` : scene.person ? `${scene.person} · ${scene.global ? 'глобальная' : 'проектная'} персона` : undefined;
  const lead = scene.person;
  const openTitle: Layer = phone ? 'chat' : scene.count ? 'participants' : 'chat';
  const titleName = phone ? `Чаты: ${scene.title}` : scene.count ? `Участники: ${scene.count}` : `О чате: ${scene.title}`;
  const actionButton = (text: string) => <Button variant="primary" style={phone ? touch : undefined} onClick={() => act(text)}>{text}</Button>;
  const quota = scene.alert === 'quota' ? [100, 31] : [74, 31];
  const rows = [
    [Gauge, 'Расход у поставщика', '0,08 $ за чат'],
    [Activity, 'Расход токенов', '12 400 за чат'],
    [Layers, 'Кэш контекста', '62% из кэша'],
    [Clock3, 'Квоты', scene.alert === 'quota' ? '100% за 5 ч · сброс в 18:00 · 31% за неделю' : '74% за 5 ч · 31% за неделю'],
    [Cpu, 'Локальная модель', '28 токенов/с · очередь 1'],
    [Workflow, 'Цикл работы', '2 из 5 шагов'],
  ] as const;
  const panelTitle = layer?.kind === 'features' ? 'Фичи чата' : layer?.kind === 'tech' ? 'Технические детали' :
    layer?.kind === 'alert' ? alarm?.label : layer?.kind === 'menu' ? icons.more : layer?.kind === 'participants' ? 'Участники чата' :
      layer?.kind === 'context' ? 'Контекст хода' : phone ? 'Чаты' : 'О чате';
  const members = scene.count && <ul className="members">{people.slice(0, scene.count).map(name => <li key={name}><span className={`avatar small ${name === scene.speaker ? 'speaking' : ''}`}>{name[0]}</span>{name}{name === scene.speaker && <Badge tone="success">говорит</Badge>}</li>)}</ul>;
  const panelContent = <div ref={surface} tabIndex={-1} id={overlayId} className="panel-content">
    {layer?.kind === 'menu' && <>
      {!atComposer && <MenuItem icon={<Gauge />} label={before ? 'Видимость технических значков' : 'Технические детали'} isMobile={phone} onClick={() => before ? act('Настроить видимость значков') : open('tech', layer.anchor)} />}
      {scene.count && <MenuItem icon={<MessageSquare />} label="Участники чата" isMobile={phone} onClick={() => open('participants', layer.anchor)} />}
      {feature && <MenuItem icon={<Diamond />} label="К фиче" isMobile={phone} onClick={() => { close(); goToFeature(layer.anchor); }} />}
      <MenuItem icon={<Archive />} label={scene.archived ? 'Вернуть из архива' : 'Убрать в архив'} isMobile={phone} onClick={() => act(scene.archived ? 'Вернуть из архива' : 'Убрать в архив')} />
    </>}
    {(layer?.kind === 'tech' || layer?.kind === 'alert') && <>
      {alarm && <div className="alert-detail"><strong>{alarm.label}</strong><p>{alarm.detail}</p>{actionButton(alarm.action)}</div>}
      {layer.kind === 'tech' && <dl className="readings">{rows.map(([Icon, name, value]) => <div key={name}><dt>{glyph(Icon)}{name}</dt><dd>{Icon === Clock3 && <span className="quota-rings" aria-hidden="true">{quota.map((percent, index) => <svg key={index} viewBox="0 0 16 16" width={ICON_SIZE.sm} height={ICON_SIZE.sm}>
        <circle cx="8" cy="8" r="6" fill="none" stroke={C.progressTrack} strokeWidth="2" />
        <circle cx="8" cy="8" r="6" fill="none" stroke={percent === 100 ? C.danger : C.textSecondary} strokeWidth="2" pathLength="100" strokeDasharray={`${percent} 100`} transform="rotate(-90 8 8)" />
      </svg>)}</span>}{value}</dd></div>)}</dl>}
    </>}
    {layer?.kind === 'features' && (Object.keys(featureNames) as FeatureId[]).map(id => (
      <MenuItem key={id} icon={<Diamond />} label={featureNames[id]} hint={id === activeFeature ? 'Выбрана' : undefined} isMobile={phone} onClick={() => { setActiveFeature(id); close(); }} />
    ))}
    {layer?.kind === 'participants' && members}
    {layer?.kind === 'context' && <p>Где: основная ветка. С чем: макет шапки. Чем: модель проекта. Плюс: 1 файл.</p>}
    {layer?.kind === 'chat' && <>
      <strong className="full-name">{scene.title}</strong>
      {turn && <p data-testid="turn-details">Ход: {turn.full}</p>}
      {scene.project && <p>Проект: {scene.project}</p>}
      {summary && <p>{summary}</p>}
      {scene.tags && <p>Теги: {scene.tags.join(', ')}</p>}
      {scene.device && <p>Рабочий ноутбук: {alarm ? 'офлайн' : 'онлайн'}</p>}
      {members}
      {phone && <MenuItem icon={<MessageSquare />} label="Черновик письма" hint="Другой чат" isMobile onClick={() => act('Перейти в выбранный чат')} />}
    </>}
  </div>;
  const detailButton = (name: string, kind: Layer, Icon: typeof Activity, soft = false) => <IconButton size={icons.phone} variant={soft ? 'soft' : 'ghost'} ariaLabel={name} title={name} expanded={layer?.kind === kind} onClick={e => open(kind, e.currentTarget)}>{glyph(Icon)}</IconButton>;
  const contextChip = (name: string, value: string, Icon?: typeof Activity) => (
    <Button variant="ghost" size="xs" ariaLabel={`${name}: ${value}`} style={{ minWidth: 0, ...(phone ? touch : null) }} onClick={e => open('context', e.currentTarget)}>
      {Icon && glyph(Icon, ICON_SIZE.xs)}<span className="truncate"><span className="quiet">{name}:</span> {value}</span>
    </Button>
  );
  const meta = !feature && <div className="meta" data-testid="ordinary-meta">
    {(scene.person || scene.count) && <span className="truncate chat-topic">{scene.title}</span>}
    {summary && <span className={`truncate ${scene.speaker ? 'speaker-label' : ''}`}>{scene.speaker ? <><i className="dot" aria-hidden="true" />{summary}</> : summary}</span>}
    {before && displayTurn && phone ? null : <>
      {scene.project && <span className={`meta-project truncate ${summary ? 'optional' : ''}`}>{glyph(Folder, ICON_SIZE.xs)}{scene.project}</span>}
      {scene.origin && <Badge tone="info">{scene.origin}</Badge>}
      {scene.temporary && <Badge tone="warning">{before ? '2 ч' : 'Временный · ещё 2 ч'}</Badge>}
      {!before && scene.archived && <Badge tone="neutral">В архиве</Badge>}
      {scene.device && (!scene.alert || before) && <span className="truncate">{before && phone ? (alarm ? 'Офлайн' : 'Локальный') : `Ноутбук ${alarm ? 'офлайн' : 'онлайн'}`}</span>}
      {scene.tags && <span className="tags">{scene.tags.slice(0, phone && !before ? 1 : 3).map(t => <Badge key={t} tone="neutral">{t}</Badge>)}{phone && !before && <span>+{scene.tags.length - 1}</span>}</span>}
    </>}
    {displayTurn && <span className={`turn ${scene.turn === 'waiting' ? 'turn-wait' : ''}`} role="status" data-testid="turn-signal"><i className="dot" aria-hidden="true" />{before && phone && scene.turn === 'running' ? 'идёт' : displayTurn}</span>}
  </div>;
  return <div className={`sample ${phone ? 'phone' : ''} ${compact ? 'compact' : ''}`} data-variant={before ? 'before' : variant}>
    <div className="workspace">
      {!compact && <aside className="rail" aria-hidden="true"><span className="rail-mark">{glyph(MessageSquare)}</span>{glyph(Folder)}{glyph(ListChecks)}</aside>}
      <div className="canvas">
        {!compact && <div className="crumb">Чаты {scene.project && <><span>/</span> {scene.project}</>}</div>}
        <div className="column" data-testid="island">
          <header className={`chat-head ${before ? 'legacy' : ''}`} data-testid="chat-header">
            <div className="toolbar" data-nowrap>
              {phone && detailButton('К списку чатов', 'chat', ArrowLeft)}
              {scene.count ? <IconButton size={icons.phone} ariaLabel={`Участники группы: ${scene.count}`} title="Участники группы" expanded={layer?.kind === 'participants'} onClick={e => open('participants', e.currentTarget)}>
                <span className="avatar-stack" aria-hidden="true">{[scene.speaker, people[0]].map(person => <span key={person} className={`avatar small ${person === scene.speaker ? 'speaking' : ''}`}>{person[0]}</span>)}</span>
              </IconButton> : (!phone || withComposer) && <div className="avatar" aria-hidden="true">{lead ? lead[0] : glyph(scene.feature ? Diamond : scene.device ? Monitor : MessageSquare)}</div>}
              <div className="identity">
                <Button variant="ghost" size="xs" title={titleHint} ariaLabel={titleName} ariaExpanded={layer?.kind === openTitle} ariaControls={layer?.kind === openTitle ? overlayId : undefined} style={{ ...touch, width: '100%', minWidth: 0, padding: 0, border: 'none', textAlign: 'left', justifyContent: 'flex-start' }} onClick={e => open(openTitle, e.currentTarget)}>
                  <span className="title-wrap"><span className="chat-title truncate" data-nowrap>{withComposer ? scene.title : title}</span>{phone && glyph(ChevronDown, ICON_SIZE.xs)}</span>
                </Button>
                {withComposer && <span className="identity-note truncate">{lead} · {scene.role}</span>}
                {meta}
              </div>
              <div className="head-actions">
                {before && <div className="legacy-tools" aria-label="Технические значки до изменения">
                  {!phone && <Badge tone="neutral">0,08 $</Badge>}
                  <IconButton size={icons.phone} ariaLabel="Кэш и квоты" title="Кэш и квоты" onClick={e => open('tech', e.currentTarget)} variant="soft">{glyph(Gauge)}</IconButton>
                  {!phone && <Badge tone="neutral">62% кэш</Badge>}
                </div>}
                {!before && variant === 'a' && detailButton('Технические детали', 'tech', Activity)}
                {detailButton(icons.more, 'menu', Ellipsis)}
              </div>
            </div>
            {feature && <div className="feature-line" data-testid="feature-line" data-nowrap>
              <Button variant="ghost" size="xs" ariaLabel={featureTitle} onClick={e => goToFeature(e.currentTarget)} style={{ minHeight: phone ? TB.iconHitMobile : TB.iconHitDesktop, minWidth: 0, padding: 0, border: 'none', flex: '1 1 auto', justifyContent: 'flex-start' }}>
                <span className="feature-id">{glyph(Diamond, ICON_SIZE.xs)}<span className="truncate">{featureNames[activeFeature]}</span></span>
                <span className={featureState === 'waiting' ? 'feature-badge wait-tag' : 'feature-badge'}><StatusTag tag={tag} testId="feature-tag" /></span>
                <span className="feature-note truncate">{feature.note}</span>
              </Button>
              {scene.multipleFeatures && detailButton('Выбрать фичу (2)', 'features', Layers)}
              {feature.action && !phone && actionButton(feature.action)}
            </div>}
            {alarm && !before && !atComposer && <div className="alarm-line" data-testid="visible-alert" data-nowrap>
              {variant === 'c' ? <Button variant="ghost" size="xs" leftIcon={glyph(CircleAlert, ICON_SIZE.xs)} ariaExpanded={layer?.kind === 'alert'} style={{ color: C.dangerText, padding: 0, border: 'none', ...(phone ? touch : {}) }} onClick={e => open('alert', e.currentTarget)}>{alarm.label}{glyph(ChevronDown, ICON_SIZE.xs)}</Button> : <span className="alarm-label">{glyph(CircleAlert, ICON_SIZE.xs)}{alarm.label}</span>}
            </div>}
          </header>
          {!compact && !withComposer && <div className="context-line" data-testid="context-line"><span>{glyph(GitBranch, ICON_SIZE.xs)} Основная ветка</span>{detailButton('Контекст хода', 'context', PanelRight)}</div>}
          {feature?.progress != null && <div className="edge" role="progressbar" aria-label="Готово 6 из 14 шагов" aria-valuemin={0} aria-valuemax={14} aria-valuenow={6} data-testid="feature-edge"><div style={{ width: `${100 * feature.progress}%`, background: before ? C.accent : featureState === 'paused' ? C.textMuted : featureState === 'waiting' ? C.warning : C.info }} /></div>}
          {!compact && <div className="feed"><span className="avatar small" aria-hidden="true">{glyph(Bot, ICON_SIZE.xs)}</span><p>{feature && turn ? `В ленте: ход ${turn.full}.` : before && scene.turn === 'waiting' ? 'В ленте: нужно твоё подтверждение.' : before && scene.turn === 'error' ? 'В ленте: ошибка хода, провайдер не ответил.' : feature ? 'Собрала материалы для сверки. Обсудим решение здесь.' : 'Собрала главное. Дальше — детали и следующий шаг.'}</p></div>}
          {withComposer && <>
            <div className="comparison-feed"><div className="feed"><span className="avatar small" aria-hidden="true">{lead?.[0]}</span><p>Подготовила макет. Осталось выбрать, где показывать квоты и расход.</p></div></div>
            <div className="composer-preview" data-testid="composer">
              <div className="composer-context" data-testid="composer-context" aria-label="Строка контекста хода" role="group">
                <div className="composer-context-row context-where">
                  {contextChip('Где', 'основная ветка', GitBranch)}
                </div>
                <div className="composer-context-row context-choices">
                  {contextChip('С чем', 'макет шапки')}
                  {contextChip('Чем', 'модель проекта')}
                </div>
                <div className="composer-context-row context-refs">{contextChip('Плюс', '1 файл')}</div>
                {atComposer && <div className="composer-tech">{detailButton('Технические детали', 'tech', Gauge, true)}</div>}
              </div>
              {atComposer && alarm && <div className="composer-alert" data-testid="visible-alert">
                <div className="composer-reason" role="status">{glyph(CircleAlert, ICON_SIZE.xs)}<div><strong>{alarm.label}</strong><br />{alarm.reason}</div></div>
                <Button variant="danger" size="xs" style={phone ? touch : undefined} onClick={() => act(alarm.action)}>{alarm.action}</Button>
              </div>}
              <div className="composer-field" data-testid="composer-field">
                <TextArea value={draft} onChange={setDraft} ariaLabel="Сообщение" placeholder="Напишите сообщение…" minHeight={phone ? TB.iconHitMobile : TB.iconHitDesktop} style={{ resize: 'none', verticalAlign: 'middle' }} />
                <IconButton size={icons.phone} ariaLabel="Отправить сообщение" title="Отправить сообщение" tone="accent" disabled={!draft.trim() || scene.alert === 'quota' || scene.alert === 'offline'} onClick={() => act('Отправить сообщение')}>{glyph(ArrowUp)}</IconButton>
              </div>
            </div>
          </>}
          {notice && <p className="notice" role="status">{notice}</p>}
        </div>
      </div>
    </div>
    {layer && (phone ? <Modal title={panelTitle} onClose={close} hideCloseButton cardStyle={{ display: 'flex' }}>
      <div className="sheet-inner" role="dialog" aria-modal="true" aria-label={panelTitle} onKeyDown={inLayer}>
        <div className="sheet-close"><IconButton size="lg" title="Закрыть" ariaLabel="Закрыть" onClick={close}>{glyph(X)}</IconButton></div>
        {panelContent}
      </div>
    </Modal> : <Menu onClose={close} anchor={layer.anchor.getBoundingClientRect()} preferUp={(atComposer && layer.kind === 'tech') || (withComposer && layer.kind === 'context')} minWidth={280} maxWidth={380} maxHeight={425}>
      <div className="popup-title">{panelTitle}</div>{panelContent}
    </Menu>)}
  </div>;
}

function App() {
  const initialCd = cdComparisons.find(item => item.id === get.get('compare-cd'))?.id;
  const initialCompare = comparisons.find(item => item.id === get.get('compare'))?.id;
  const [mode, setMode] = useState(initialCd ? 'compare-cd' : initialCompare ? 'compare' : 'matrix');
  const [scene, setScene] = useState(cases.find(item => item.id === get.get('scene')) ?? defaultScene);
  const [comparison, setComparison] = useState(initialCd ?? initialCompare ?? 'calm');
  const [theme, setTheme] = useState(get.get('theme') === 'dark' ? 'dark' : 'light');
  const [width, setWidth] = useState(initialView);
  const [measured, setMeasured] = useState(innerWidth);
  const [route, setRoute] = useState(location.hash);
  const returnFocus = useRef<HTMLElement | null>(null);
  const featureHeading = useRef<HTMLHeadingElement>(null);
  const [featureResponse, setFeatureResponse] = useState('');
  const [, routeId, routeState] = /^#feature\/(header|quotas)\/(running|waiting|paused|merged|closed)$/.exec(route) ?? [];
  const pageFeature = routeId ? featureStates[routeState as FeatureState] : undefined;
  const showFeature = (id: FeatureId, state: FeatureState, anchor: HTMLElement) => {
    returnFocus.current = anchor;
    location.hash = `feature/${id}/${state}`;
  };
  useEffect(() => {
    const change = () => { setRoute(location.hash); setFeatureResponse(''); };
    addEventListener('hashchange', change);
    return () => removeEventListener('hashchange', change);
  }, []);
  useEffect(() => {
    if (pageFeature) { window.scrollTo(0, 0); featureHeading.current?.focus(); }
    else returnFocus.current?.focus();
  }, [pageFeature]);
  const galleryWidth = Math.min(measured, width === 'auto' ? measured : Number(width));
  const phone = galleryWidth <= MOBILE_MAX;
  const tablet = galleryWidth > MOBILE_MAX && galleryWidth < 1000;
  const compareScene = { ...cases[0], title: 'Сверка перед выпуском', project: 'Рабочая среда', alert: comparison in alerts ? comparison : undefined };
  const cdScene = { ...compareScene, ...cases.find(item => item.id === 'persona-project'), feature: comparison === 'feature-links' ? 'waiting' : 'running', device: comparison === 'offline', multipleFeatures: comparison === 'feature-links' };
  const isCd = mode === 'compare-cd';
  const shownComparisons = isCd ? cdComparisons : comparisons;
  const currentComparison = shownComparisons.find(item => item.id === comparison) ?? shownComparisons[0];
  useEffect(() => {
    const resize = () => setMeasured(innerWidth);
    addEventListener('resize', resize);
    return () => removeEventListener('resize', resize);
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.setProperty('--mock-width', `${galleryWidth}px`);
    const query = new URLSearchParams();
    query.set(mode === 'matrix' ? 'scene' : mode, mode === 'matrix' ? scene.id : currentComparison.id);
    query.set('theme', theme);
    if (width !== 'auto') query.set('w', width);
    try { history.replaceState(null, '', `?${query}${location.hash}`); } catch { /* Файл можно открыть и в браузере, который не даёт менять локальный адрес. */ }
  }, [mode, scene, comparison, theme, width, galleryWidth, currentComparison.id]);
  return <><main hidden={Boolean(pageFeature)} className="gallery" style={{ maxWidth: galleryWidth }} data-size={phone ? 'phone' : tablet ? 'tablet' : 'desktop'}>
    <div className="gallery-intro">
      <div className="folio"><span>{isCd ? 'Д2' : 'Д1'} / рабочая среда</span><span>03 декабря 2026</span></div>
      <h1>Шапка чата</h1>
      <p className="lede">Сначала — с кем чат и что требует внимания. Расход, квоты и остальные технические данные — по запросу.</p>
      <div className="gallery-tabs" aria-label="Лист макета">
        <Button style={touch} variant={mode === 'matrix' ? 'secondary' : 'ghost'} ariaPressed={mode === 'matrix'} onClick={() => setMode('matrix')}>Было → стало</Button>
        <Button style={touch} variant={mode === 'compare' ? 'secondary' : 'ghost'} ariaPressed={mode === 'compare'} onClick={() => setMode('compare')}>Варианты A / B / C</Button>
        <Button style={touch} variant={isCd ? 'secondary' : 'ghost'} ariaPressed={isCd} onClick={() => setMode('compare-cd')}>Сравнение C / D</Button>
      </div>
      <div className="gallery-controls">
        <label className="case-select"><span>{mode === 'matrix' ? 'Состояние шапки' : 'Общий сценарий'}</span>
          {mode === 'matrix' ? <Select title="Состояние шапки" value={scene.id} options={cases.map(item => ({ value: item.id, label: item.label, group: item.group }))} onChange={value => setScene(cases.find(item => item.id === value) ?? defaultScene)} /> :
            <Select title="Общий сценарий" value={currentComparison.id} options={shownComparisons.map(item => ({ value: item.id, label: item.label }))} onChange={value => setComparison(value || 'calm')} />}
        </label>
        <label><span>Тема</span><Select title="Цветовая тема" value={theme} options={[{ value: 'light', label: 'Светлая' }, { value: 'dark', label: 'Тёмная' }]} onChange={value => setTheme(value)} /></label>
        <label><span>Ширина, px</span><Select title="Ширина кадра" value={width} options={[{ value: 'auto', label: 'По окну' }, ...['1280', '800', '390'].map(value => ({ value, label: value }))]} onChange={value => setWidth(value)} /></label>
      </div>
    </div>
    {mode === 'matrix' ? <section className="frames" data-testid="frames" aria-label="Сравнение шапки до и после">
      <div className="frame-index"><span>{scene.label}</span><span>{galleryWidth} px · {theme === 'dark' ? 'тёмная' : 'светлая'}</span></div>
      <div className="specimen"><div className="spec-label"><strong>Было</strong><span>Схема по текущему коду</span></div><HeaderPreview key={`before-${scene.id}-${phone}`} scene={scene} before phone={phone} onFeature={showFeature} /></div>
      <div className="specimen"><div className="spec-label"><strong>Стало</strong><span>Общая структура · вариант C</span></div><HeaderPreview key={`${scene.id}-${phone}`} scene={scene} phone={phone} onFeature={showFeature} /></div>
    </section> : <section className="frames" data-testid="frames" aria-label={isCd ? 'Сравнение вариантов C и D' : 'Три способа показать технические детали'}>
      <div className="frame-index"><span>{currentComparison.label}</span><span>{galleryWidth} px · {theme === 'dark' ? 'тёмная' : 'светлая'}</span></div>
      {(isCd ? ['c', 'd'] as const : ['a', 'b', 'c'] as const).map(variant => <div className="specimen" key={`${mode}-${variant}-${comparison}-${phone}`}>
        <div className="spec-label"><strong>{variant.toUpperCase()} · {variantInfo[variant].label}</strong>{variant === 'c' && <span>Рекомендую</span>}</div>
        <HeaderPreview scene={isCd ? cdScene : compareScene} variant={variant} phone={phone} compact withComposer={isCd} onFeature={showFeature} />
        <p className="variant-caption">{isCd && variant === 'c' ? '«⋯ → Технические детали» — в любом состоянии. При блокере нажмите на причину в шапке.' : variantInfo[variant].caption}</p>
      </div>)}
    </section>}
  </main>
  {pageFeature && <main className="gallery" style={{ maxWidth: galleryWidth }}>
    <div className="gallery-intro feature-page" data-testid="feature-page">
      <Button variant="ghost" leftIcon={glyph(ArrowLeft)} style={touch} onClick={() => { location.hash = ''; }}>Назад к чату</Button>
      <p className="quiet">Страница фичи</p>
      <h1 ref={featureHeading} tabIndex={-1}>{featureNames[routeId as FeatureId]}</h1>
      <StatusTag tag={{ ...featureRunStatusTag(routeState as FeatureState), label: pageFeature.word }} />
      <p>{pageFeature.detail}</p>
      {pageFeature.action && <Button style={touch} onClick={() => setFeatureResponse('В приложении здесь откроется действие по фиче. Макет не меняет данные.')}>{pageFeature.action}</Button>}
      {featureResponse && <p role="status">{featureResponse}</p>}
    </div>
  </main>}
  </>;
}

document.documentElement.dataset.theme = get.get('theme') === 'dark' ? 'dark' : 'light';
Object.entries(styleVars).forEach(([key, value]) => document.documentElement.style.setProperty(key, String(value)));
createRoot(document.getElementById('root')!).render(<App />);
