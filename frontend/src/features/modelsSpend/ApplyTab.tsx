import { useEffect, useRef, useState } from 'react';
import { RotateCcw, Zap } from 'lucide-react';
import { Button, IconButton, Toggle } from '../../components/ui';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { describeRouteLabel, routeLabel, type ProviderData, type TierKey } from '../../lib/modelProvidersShared';
import { RoutePicker } from '../../components/RoutePicker';
import { EffectiveLine } from '../../components/EffectiveLine';
import { invalidateEffectiveLines, resolvePlacePreset, stepsWord, usePresets, useSpecialtySettings } from '../../lib/presets';
import type { LayerReducer } from '../../lib/presets';
import { C, FS, R } from '../../lib/design';
import { localEngineLabel } from '../../lib/localEngine';
import { ImageGenSection } from './ImageGenSection';
import { LocalMediaProviderSection } from './LocalMediaProviderSection';
import { MediaGatewaySection } from './MediaGatewaySection';
import { NightExecutorsEditor, type NightExecutorsBody } from './NightExecutorsEditor';
import { api } from '../../lib/api';
import { loadModels, type ModelOption } from '../../lib/models';
import type { AppSettings, JudgeProbeResponse, OllamaActionInfo, OllamaUsageInfo } from '../../types';

// Вкладка «Применение» (макет models-spend-v3.html §3): стратегия («Автоматически» /
// «Бесплатно · локальная») + таблица «Кто что выполняет» — группы мест, выбор маршрута
// (слот/модель/локаль/пресет) в каждой строке, тумблер для утреннего брифа.
// Переписанный ApplySection/ActionRow из прежнего ModelProvidersSections.tsx — теперь на едином RoutePicker.

const BRIEFING_KEY = 'daily-briefing';
// Ручная проба маршрута есть ровно у одного места каталога (S1: статическая ручка
// /admin/local-actions/wiki-judge/probe) — кнопка «Проверить» принадлежит только его строке.
const WIKI_JUDGE_KEY = 'wiki-judge';

// Имя модели в ответе пробы — человеческой подписью: 'unknown' — метка бэка «вердикт
// вынесен, имени модель не назвала» (WikiJudgeSweep.cs:105), человеку — теми же словами,
// что в карточке ночи (judgeModelNames, WikiNightlyBlock); null — ответа модели нет вовсе,
// прежняя «модель не названа».
const probeModelLabel = (m: string | null): string =>
  m === 'unknown' ? 'движок не сообщил имя' : m ?? 'модель не названа';

interface ApplyTabProps {
  isAdmin: boolean;
  data: ProviderData;
  models: ModelOption[];
  tierModels: Record<TierKey, string>;
  savingScope: 'global' | 'owner' | 'user' | null;
  onSaveLayer: (scope: 'global' | 'owner' | 'user', reducer: LayerReducer,
    userId?: string | null) => Promise<void>;
}

export function ApplyTab({ isAdmin, data, models, tierModels, savingScope, onSaveLayer }: ApplyTabProps) {
  const { info, setInfo, globalSettings, setGlobalSettings } = data;
  const [busy, setBusy] = useState<string | null>(null);
  const [presetBusy, setPresetBusy] = useState<'tiers' | 'tiers-local' | null>(null);
  const [briefingBusy, setBriefingBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const briefingOn = globalSettings?.dailyBriefingEnabled ?? true;
  const ollamaOn = info?.enabled ?? false;

  if (!isAdmin) {
    // Не-админу назначение мест недоступно, но чем рисуются иконки и аватары —
    // показываем: диалоги генерации подписывают провайдера, и вопрос «кто рисует» общий.
    return <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ fontSize: FS.sm, color: C.textMuted, padding: '8px 0' }}>
        Назначение мест настраивает администратор. Ваши уровни — на вкладке «Модели по умолчанию».
      </div>
      <ImageGenSection isAdmin={false} titleStyle={lvlStyle} />
    </div>;
  }
  if (info === undefined) {
    return <div style={{ color: C.textMuted, fontSize: FS.md, padding: '8px 0' }}>Загрузка…</div>;
  }

  async function toggleBriefing(v: boolean) {
    const prev = globalSettings;
    setBriefingBusy(true); setError(null);
    setGlobalSettings(s => s ? { ...s, dailyBriefingEnabled: v } : s);
    try { const saved = await api.settings.save({ dailyBriefingEnabled: v } as Partial<AppSettings>); setGlobalSettings(saved); }
    catch (e) { setGlobalSettings(prev); setError(e instanceof Error ? e.message : 'Не удалось сохранить'); }
    finally { setBriefingBusy(false); }
  }

  async function applyPreset(key: 'tiers' | 'tiers-local') {
    setPresetBusy(key); setError(null);
    try {
      await api.localActions.applyPreset(key);
      const d = await api.usage.get().catch(() => undefined);
      setInfo(d?.ollama ?? { enabled: false, actions: [] });
      // Назначения мест изменились — строки «Сейчас пойдёт» нужно пересчитать свежим
      // серверным резолвом, иначе они покажут старую модель до переоткрытия модалки
      invalidateEffectiveLines();
    } catch (e) { setError(e instanceof Error ? e.message : 'Не удалось применить цепочку'); }
    finally { setPresetBusy(null); }
  }

  const patch = (a: OllamaActionInfo) =>
    setInfo(prev => prev ? { ...prev, actions: prev.actions.map(x => x.key === a.key ? a : x) } : prev);

  // Момент последней записи в строку места. Сохранение «Исполнителей ночи» и выбор
  // маршрута — два запроса об одном состоянии строки, и они не обязаны идти по очереди
  // (блок и пикер — разные контролы). До экрана доходит только ответ последней записи:
  // ответ старого запроса не затирает более свежий.
  const lastWrite = useRef(new Map<string, number>());
  const claimWrite = (key: string): number => {
    const n = (lastWrite.current.get(key) ?? 0) + 1;
    lastWrite.current.set(key, n);
    return n;
  };
  const isLastWrite = (key: string, n: number): boolean => lastWrite.current.get(key) === n;

  async function pick(a: OllamaActionInfo, route: string) {
    const my = claimWrite(a.key);
    setBusy(a.key); setError(null);
    patch({ ...a, route, preset: null, engine: null, routedToOllama: route === 'local', source: 'admin' });
    try {
      const res = await api.localActions.setRoute(a.key, route);
      // Ответ устаревшего выбора не затирает более свежую запись этой строки
      if (!isLastWrite(a.key, my)) return;
      patch({ ...a, route: res.route, preset: res.preset ?? null, engine: res.engine ?? null, routedToOllama: res.route === 'local',
        source: res.source as OllamaActionInfo['source'] });
      void loadModels();
      // Кэш effective-line ключуется по actionKey и сам по себе не видит смену маршрута —
      // сбрасываем, чтобы подсказка перерисовалась сразу, а не после переоткрытия модалки
      invalidateEffectiveLines();
    } catch (e) {
      if (isLastWrite(a.key, my)) { patch(a); setError(e instanceof Error ? e.message : 'Не удалось сохранить'); }
    }
    finally { setBusy(null); }
  }

  // «Исполнители ночи» (W7c): сохранение списка места. Ответ PUT для рендера не берётся:
  // его форма (плоский executors) не равна форме списка в снимке (хвост ревью W7a) —
  // состояние строки перечитываем из /usage, как после массового пресета. Отказ не
  // глотаем здесь: тексты валидатора показывает сам блок (Notice W7b), строка места
  // остаётся какой была.
  async function saveExecutors(a: OllamaActionInfo, body: NightExecutorsBody) {
    const my = claimWrite(a.key);
    await api.localActions.putLocalActionExecutors(a.key, body);
    const d = await api.usage.get().catch(() => undefined);
    // Более свежая запись этой строки (выбор маршрута) уже в полёте — её ответ важнее
    if (!isLastWrite(a.key, my)) return;
    // Перечитка не удалась — оставляем строку как есть: сохранение прошло, а пустая
    // таблица выглядела бы как его отказ.
    if (!d?.ollama) return;
    setInfo(d.ollama);
    invalidateEffectiveLines();
  }

  async function reset(a: OllamaActionInfo) {
    setBusy(a.key); setError(null);
    try {
      const res = await api.localActions.reset(a.key);
      patch({ ...a, route: res.route, preset: res.preset ?? null, engine: res.engine ?? null, routedToOllama: res.route === 'local',
        source: res.source as OllamaActionInfo['source'] });
      invalidateEffectiveLines();
    } catch (e) { setError(e instanceof Error ? e.message : 'Не удалось сбросить'); }
    finally { setBusy(null); }
  }

  const actions = info.actions ?? [];
  const groups: string[] = [];
  for (const a of actions) if (!groups.includes(a.group)) groups.push(a.group);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {/* Стратегия */}
      <div style={lvlStyle}>Стратегия</div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
        <StrategyCard
          active={!ollamaOn} disabled={presetBusy !== null} loading={presetBusy === 'tiers'}
          title="Автоматически"
          desc="Каждому месту — уровень по сложности. Быстрый старт, баланс цены и качества."
          onClick={() => applyPreset('tiers')}
        />
        <StrategyCard
          active={ollamaOn} disabled={presetBusy !== null || !info.enabled} loading={presetBusy === 'tiers-local'}
          title="Бесплатно · с локальной"
          desc={info.enabled
            ? `Мелкие задачи — на локальной модели ${localEngineLabel(info.provider)}, сложным — облачная по уровню.`
            : `Пометьте провайдера «бесплатным» в конфиге или настройте ${localEngineLabel(info.provider)} — и стратегия появится.`}
          onClick={() => applyPreset('tiers-local')}
        />
      </div>
      <div style={{ fontSize: FS.xs, color: C.textMuted, lineHeight: 1.4, padding: '0 2px' }}>
        Стратегия применяется разом ко всем местам ниже. {ollamaOn ? 'Локальная модель включена.' : 'Локальная модель не настроена.'}
      </div>

      {/* Картинки — отдельная настройка: генератор и модель для иконок и аватаров */}
      <ImageGenSection isAdmin titleStyle={lvlStyle} />

      {/* Поставщик картинок: режим off/comfy/gateway и проверка связи (ADR-044, К9);
          секция сама гардится по isAdmin */}
      <LocalMediaProviderSection isAdmin={isAdmin} titleStyle={lvlStyle} />

      {/* Шлюз медиа — выпуск и отзыв ключей инсталляций (К8); секция сама гардится по isAdmin */}
      <MediaGatewaySection isAdmin={isAdmin} titleStyle={lvlStyle} />

      {/* Группы мест */}
      {groups.map(g => (
        <div key={g}>
          <div style={lvlStyle}>{g}</div>
          <div style={{ background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.lg, overflow: 'hidden' }}>
            {actions.filter(a => a.group === g).map((a, i) => (
              <ActionRow
                key={a.key}
                action={a}
                first={i === 0}
                busy={busy === a.key}
                tierModels={tierModels}
                ollamaModel={info.model ?? undefined}
                ollamaProvider={info.provider}
                models={models}
                savingScope={savingScope}
                onSaveLayer={onSaveLayer}
                onPick={route => pick(a, route)}
                onReset={() => reset(a)}
                localEngines={info.localEngines}
                mainLocalEnabled={ollamaOn}
                onSaveExecutors={(body) => saveExecutors(a, body)}
                // Ручная проба судьи (S2): просто вызов probe — без setRoute/reset/пресета,
                // состояние строки проба не трогает. Отказ не глотается здесь: текст
                // показывает строка (рядом с кнопкой), а не общий error-баннер вкладки.
                // Прокидовка условная, как у соседних enabled/onToggleEnabled: колбэк живёт
                // только у строки судьи (ручка пробы статическая, S1).
                onProbe={a.key === WIKI_JUDGE_KEY ? () => api.localActions.probeJudge() : undefined}
                enabled={a.key === BRIEFING_KEY ? briefingOn : undefined}
                onToggleEnabled={a.key === BRIEFING_KEY ? toggleBriefing : undefined}
                toggleBusy={a.key === BRIEFING_KEY && briefingBusy}
              />
            ))}
          </div>
        </div>
      ))}

      {!info.enabled && (
        <div style={{ padding: '9px 11px', borderRadius: R.md, fontSize: FS.sm, lineHeight: 1.5,
          color: C.textSecondary, background: C.bgInset, border: `1px solid ${C.border}` }}>
          Локальная модель не настроена — шаг локали в цепочке пропускается.
        </div>
      )}
      {error && (
        <div style={{ padding: '7px 10px', borderRadius: R.sm, fontSize: FS.sm,
          color: C.dangerText, background: C.dangerBg, border: `1px solid ${C.dangerBorder}` }}>{error}</div>
      )}
    </div>
  );
}

const lvlStyle = {
  fontFamily: "'Hanken Grotesk', sans-serif", fontSize: FS.xs, fontWeight: 700, color: C.textMuted,
  textTransform: 'uppercase', letterSpacing: '0.07em', margin: '12px 2px 6px',
} as const;

function StrategyCard({ active, disabled, loading, title, desc, onClick }: {
  active: boolean; disabled: boolean; loading: boolean; title: string; desc: string; onClick: () => void;
}) {
  return (
    <button type="button" onClick={onClick} disabled={disabled || loading}
      style={{
        textAlign: 'left', font: 'inherit', cursor: disabled ? 'default' : 'pointer',
        background: C.bgWhite, border: `1px solid ${active ? C.accent : C.border}`, borderRadius: R.xl,
        padding: '12px 13px', opacity: disabled && !loading ? 0.55 : 1,
        boxShadow: active ? 'var(--shadow-focus)' : 'none',
      }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={{
          width: 14, height: 14, borderRadius: '50%', border: `2px solid ${active ? C.accent : C.dashed}`,
          flexShrink: 0, background: active ? C.accent : 'transparent',
          boxShadow: active ? `inset 0 0 0 2px ${C.bgWhite}` : 'none',
        }} />
        <span style={{ fontSize: FS.base, fontWeight: 700, color: C.textHeading }}>{loading ? 'Применяю…' : title}</span>
      </div>
      <div style={{ fontSize: FS.xs, color: C.textMuted, lineHeight: 1.45, marginTop: 6 }}>{desc}</div>
    </button>
  );
}

// === Строка места каталога ===
function ActionRow({ action: a, first, busy, tierModels, ollamaModel, ollamaProvider, models, savingScope,
  onSaveLayer, onPick, onReset, localEngines, mainLocalEnabled, onSaveExecutors, onProbe, enabled, onToggleEnabled, toggleBusy }: {
  action: OllamaActionInfo;
  first: boolean;
  busy: boolean;
  tierModels: Record<TierKey, string>;
  ollamaModel?: string;
  ollamaProvider?: string;
  models: ModelOption[];
  savingScope: 'global' | 'owner' | 'user' | null;
  // Контракт редьюсерный (см. presets.saveLayer). ActionRow напрямую не пишет — он
  // только прокидывает onSaveLayer в PresetCreationCtx (RoutePicker/PresetOptions).
  onSaveLayer: (scope: 'global' | 'owner' | 'user', reducer: LayerReducer,
    userId?: string | null) => Promise<void>;
  onPick: (route: string) => void;
  onReset: () => void;
  // Блок «Исполнители ночи» (W7c): движки из снимка (ollama.localEngines), флаг основной
  // локали и сохранение списка места. Рисуются только месту с флагом каталога
  // parallelExecutors; ActionRow живёт лишь при админе (не-админ выходит выше по isAdmin),
  // отдельного условия по роли здесь нет.
  localEngines?: OllamaUsageInfo['localEngines'];
  mainLocalEnabled: boolean;
  onSaveExecutors: (body: NightExecutorsBody) => Promise<void>;
  // Ручная проба судьи вики (S2): один тестовый вызов места без записей в вики. Прокидывается
  // условно — только строке wiki-judge (как enabled/onToggleEnabled выше); рисунка и состояния
  // достаются ей же; назначение маршрута проба не меняет.
  onProbe?: () => Promise<JudgeProbeResponse>;
  enabled?: boolean;
  onToggleEnabled?: (v: boolean) => void;
  toggleBusy?: boolean;
}) {
  // Снимок слоя берём сами из стора — снаружи не получаем (структурный запрет).
  const settings = useSpecialtySettings();
  const presets = usePresets();
  const settingsLoaded = settings !== null;
  const overridden = a.source === 'admin';
  const route = a.route ?? '';
  const localOnStrong = !!a.requiresStrong && route === 'local';
  const { preset, broken: brokenPreset } = resolvePlacePreset(route, a.preset, presets, settingsLoaded);
  // Места каталога — общие для всех, поэтому личный пресет сюда не подставить
  // (бэк 400 по global-слою): валидация ручного ввода тоже проверяет только общие.
  const globalPresetIds = presets.filter(p => p.scope === 'global').map(p => p.id);

  const triggerLabel = brokenPreset
    ? 'Цепочка удалена — по умолчанию'
    : preset ? `${preset.name} · ${stepsWord(preset.steps.length)}` : routeLabel(route, ollamaModel, tierModels, a.engine);

  // Место, умеющее вести несколько ночных работ (флаг каталога, сейчас это одно
  // wiki-nightly): под выбором его маршрута — блок «Исполнители ночи». При непустом
  // списке сам выбор маршрута к ночи больше не относится — он подписан ниже строкой,
  // чтобы админ не выбирал маршрут, который ничего не делает.
  const nightExec = a.parallelExecutors === true;
  const nightRunners = a.executors?.items ?? [];

  // Ручная проба судьи (S2): состояние живёт в строке — при её unmount состояние и гарды
  // умирают вместе с ней. probeSeq — номер запроса: ответ устаревшего запроса не затирает
  // более новый; routeAtProbe — снимок маршрута строки на момент запуска: ответ, описывающий
  // уже не ту настройку, не показывается. routeNow обновляется каждым рендером — это
  // фактический маршрут строки в момент, когда приходит ответ.
  const isJudge = a.key === WIKI_JUDGE_KEY;
  const [probeBusy, setProbeBusy] = useState(false);
  const [probeRes, setProbeRes] = useState<JudgeProbeResponse | null>(null);
  const probeSeq = useRef(0);
  const probeMounted = useRef(true);
  const routeAtProbe = useRef('');
  const routeNow = useRef(route);
  // после каждого commit — фактический маршрут строки на момент, когда может прийти ответ
  useEffect(() => { routeNow.current = route; });
  // StrictMode (main.tsx): mount → cleanup → setup. Флаг обязан восстанавливаться
  // в setup-фазе: иначе после remount проба теряет и результат, и busy — кнопка
  // «Проверить» навсегда в загрузке (образец — usePaymentReminder.ts)
  useEffect(() => {
    probeMounted.current = true;
    return () => { probeMounted.current = false; };
  }, []);

  async function runProbe() {
    // Повторный клик, пока запрос этой строки в полёте: второго вызова нет. Гард — по
    // этой строке (своё состояние), а не по глобальному «любая строка занята».
    if (probeBusy) return;
    // Колбэк прокидован только строке судьи (условно, как у соседей): без него пробы нет —
    // и быть не может, кнопка рисуется только при isJudge.
    if (!onProbe) return;
    const my = ++probeSeq.current;
    routeAtProbe.current = route;
    setProbeBusy(true);
    try {
      const res = await onProbe();
      // Устаревший ответ: запущен более новый запрос, строка сменила маршрут с момента
      // запуска, или строки уже нет на экране — он не затирает новый результат
      if (probeSeq.current !== my || !probeMounted.current) return;
      if (routeNow.current !== routeAtProbe.current) return;
      setProbeRes(res);
    } catch (e) {
      // HTTP/сетевой отказ: понятный текстом в строке, кнопка снова доступна. Rejection
      // ловится здесь — наружу React-обработчика ничего не уходит.
      if (probeSeq.current === my && probeMounted.current) {
        setProbeRes({ ok: false, route: null, model: null, costUsd: null, error: e instanceof Error ? e.message : 'Проба не прошла' });
      }
    } finally {
      if (probeSeq.current === my && probeMounted.current) setProbeBusy(false);
    }
  }

  return (
    // Строка места — сетка «описание | выбор маршрута» (как была flex), а подпись и блок
    // «Исполнители ночи» занимают всю ширину строки под ней: на 360 px они не шире строки
    // и не дают горизонтального переполнения.
    <div className="cc-mprov-row" data-testid={`action-row-${a.key}`} style={{
      display: 'grid', gridTemplateColumns: '1fr auto', alignItems: 'center', columnGap: 10,
      padding: '8px 12px', borderTop: first ? 'none' : `1px solid ${C.borderLight}`, transition: 'background 0.12s',
    }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
          <span style={{ fontSize: FS.base, fontWeight: 600, color: C.textHeading,
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.title}</span>
          {a.requiresStrong && (
            <span title={localOnStrong ? 'Нужна сильная модель — локальная будет пропущена' : 'Нужна сильная модель — локаль не подойдёт'}>
              <Zap size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ color: localOnStrong ? C.dangerText : C.accent }} />
            </span>
          )}
          {overridden && (
            <IconButton size="xs" tone="muted" onClick={onReset} disabled={busy} title="Переопределено — вернуть значение из конфигурации">
              <RotateCcw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            </IconButton>
          )}
        </div>
        {/* «Сейчас пойдёт» — серверный резолв места */}
        <EffectiveLine ctx={{ kind: 'action', actionKey: a.key }} />
        {/* Голосовой чат: override на модели другого поставщика ломает транскрипт (CLI
            стартует в чужом профиле с --resume), поэтому бэкенд применяет её, только к
            чатам того же поставщика — подсказка, чтобы админ не ждал чуда. */}
        {a.key === 'chat-voice' && (
          <div style={{ fontSize: FS.xs, color: C.textMuted, lineHeight: 1.4 }}>
            Модель другого поставщика применяется только к чатам того же поставщика.
          </div>
        )}
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
        {onToggleEnabled && (
          <span title="Присылать утренний бриф по расписанию. Собрать вручную можно и при выключенном">
            <Toggle checked={enabled ?? true} onChange={onToggleEnabled} disabled={toggleBusy}
              ariaLabel={`${a.title} — выполнять по расписанию`} width={34} height={20} />
          </span>
        )}
        <RoutePicker
          route={route}
          label={triggerLabel}
          models={models}
          tierModels={tierModels}
          ollamaModel={ollamaModel}
          ollamaProvider={ollamaProvider}
          allowLocal={!a.agentic}
          showTiers
          showPresets
          // Место каталога общее для всех пользователей: LocalActionsAdminController.Set
          // валидирует preset:{id} только по Global.Presets, личная ссылка тут всегда 400.
          // presetScope="global" ограничивает и список выбора, и слой inline-созданной
          // цепочки — иначе «Собрать цепочку…» заводила бы ЛИЧНЫЙ пресет, который потом
          // не сохранить (MAJOR 2, ревью 65d8df66). Правка backend-валидации не нужна:
          // фронт просто не даёт создать/выбрать то, что бэкенд всё равно отклонит.
          presetScope="global"
          presetCreation={settings ? {
            savingScope,
            onSaveLayer: (scope, reducer, userId) => onSaveLayer(scope, reducer, userId),
          } : undefined}
          busy={busy}
          onChange={onPick}
          manual={{ models, presetIds: globalPresetIds }}
          // Контекст места (ADR-027 §2): место с картинками прячет слепые маршруты,
          // место ракурса показывает «Локально, InsightFace». Обычные места — как раньше.
          place={{ input: a.input ?? 'text', facePose: !!a.facePose }}
        />
      </div>

      {/* Подпись выбора маршрута места: при непустом списке ночь идёт списком исполнителей,
          а не этим маршрутом — админ видит это сразу под контролем, а не догадывается. */}
      {nightExec && nightRunners.length > 0 && (
        <div data-testid="night-executors-caption" style={{ gridColumn: '1 / -1', minWidth: 0,
          fontSize: FS.xs, color: C.textMuted, lineHeight: 1.4 }}>
          ночь идёт по списку исполнителей
        </div>
      )}

      {/* Блок «Исполнители ночи» — сразу под выбором маршрута своего места, на всю ширину
          строки; остальные места его не получают (флага каталога у них нет). */}
      {nightExec && (
        <div style={{ gridColumn: '1 / -1', minWidth: 0 }}>
          <NightExecutorsEditor
            engines={localEngines ?? []}
            value={a.executors ?? null}
            mainLocalEnabled={mainLocalEnabled}
            onSave={(body) => onSaveExecutors(body)}
          />
        </div>
      )}

      {/* Ручная проба судьи (S2): только строка wiki-judge, на всю ширину под строкой.
          Подпись называет смысл маршрута «local» честно: локальная — первый шаг, возможен
          фолбэк на облако, это НЕ «только локально». */}
      {isJudge && (
        <div style={{ gridColumn: '1 / -1', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ fontSize: FS.xs, color: C.textMuted, lineHeight: 1.4 }}>
            Проба — один пробный вызов по текущему маршруту: «local» — локальная первым шагом,
            возможен фолбэк, не «только локально». Ничего в вики не записывается.
          </div>
          <Button variant="secondary" size="xs" loading={probeBusy} dataTestId="judge-probe"
            title="Один синтетический вызов судьи по текущему маршруту, без записей в вики"
            ariaLabel="Проверить маршрут судьи вики"
            onClick={() => { void runProbe(); }}>
            {probeBusy ? 'Проверяю…' : 'Проверить'}
          </Button>
          {probeRes && (probeRes.ok ? (
            // Успех: эффективный маршрут и фактически ответившая модель рядом — при фолбэке
            // они различаются, и это видно сразу. Цена — тем же форматом, что чипы баланса
            // этой модалки (BalanceChip).
            <div data-testid="judge-probe-result" style={{
              padding: '6px 9px', borderRadius: R.sm, fontSize: FS.sm, lineHeight: 1.45,
              color: C.textSecondary, background: C.bgInset, border: `1px solid ${C.border}`,
            }}>
              {describeRouteLabel(probeRes.route, ollamaModel, tierModels)} → {probeModelLabel(probeRes.model)}
              {probeRes.costUsd != null && <> · ≈ ${probeRes.costUsd < 1 ? probeRes.costUsd.toFixed(3) : probeRes.costUsd.toFixed(2)}</>}
            </div>
          ) : (
            <div data-testid="judge-probe-result" style={{
              padding: '6px 9px', borderRadius: R.sm, fontSize: FS.sm, lineHeight: 1.45,
              color: C.dangerText, background: C.dangerBg, border: `1px solid ${C.dangerBorder}`,
            }}>
              {`Судья отказал: ${probeRes.error ?? 'без причины'}`}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
