import { Sparkles, Gem, Brain, Feather, Lock, Zap, Cpu, Check } from 'lucide-react';
import { useModels, modelProvider, providerLabel, providerCapsByKey, providerAvailable, modelLabel, useDefaultModelOption,
  modelFamily, modelRowLabel, modelNameFor, versionHint,
  USAGE, type UsageKey } from '../lib/models';
// Чистые хелперы проектного каталога (F1) — отдельный модуль: тесты пикера мокают
// lib/models фиксированным набором экспортов, новые имена там не появятся
import {
  catalogDefaultOption, catalogIsLocalProvider, catalogModelProvider, catalogProviderAvailable,
  catalogProviderLabel, staleCatalogSelection, type ModelCatalog,
} from '../lib/modelCatalog';
import { MODEL_CLASS_TITLE, type ModelClassKey } from '../lib/modelTiers';
import { effortLabel } from '../lib/effort';
import { WindowBadge } from './ModelPicker';
import { ComposerMenu, type ComposerMenuGroup } from './ComposerMenu';
import { ComposerEffortPanel, EffortBars } from './ComposerEffortPanel';
import { C, FONT, FS, R, SP } from '../lib/design';
import { useAccountUsage } from '../lib/accountUsage';
// Badge — прямо из файла, не из барреля './ui': баррель тянет IconButton с
// document.head.appendChild на уровне модуля, а этот файл импортируют и тесты
// без DOM (sharedProjectModelAndCompanion)
import { Badge } from './ui/Badge';

// Выбор модели и усилия в полосе контролов композера — одна плашка «модель · усилие»:
// усилие — настройка модели, отдельной кнопкой оно лишь ело место в полосе. В меню
// сверху список моделей, снизу ползунок усилия (если родитель передал onEffortChange).
// Вся механика меню — в ComposerMenu (визуально одинаковая с меню режимов прав); здесь
// только сборка групп и иконки.
//
// Провайдер-агностичен: модели группируются по провайдеру (Claude, DeepSeek, GLM,
// OpenRouter, …), группа Claude идёт первой. Модели прямого HTTP-адаптера
// (provider «…-direct») скрыты — они только для фоновых задач, не для чата. Так же
// скрыты модели недоступных провайдеров (available=false с бэка): ход на них упадёт
// (инцидент стенда RR — модели Claude в пикере без подписки Anthropic).
//
// Строка модели — одна строка чтения: «иконка типа → имя → тип серым → окно»
// (решение Андрея 07.12.2026). Имя — ровно как называет провайдер, без имени
// провайдера и без слова типа внутри (modelRowLabel); тип — РОЛЬ модели из каталога
// бэка (подпись «Роль (Провайдер)», та же классификация у ModelIcon), слово из
// MODEL_CLASS_TITLE, серым текстом в слоте цены; роли в подписи нет — догадка по id,
// класс неизвестен — слова нет. Ценовое слово (COST_TIER_PILL) из строки убрано —
// ценовой класс остаётся в админских экранах (features/modelsSpend).
// Описание (что модель делает) остаётся мелким только у ВЫБРАННОЙ: у остальных оно
// превращало выбор из четырёх пунктов в чтение четырёх абзацев.
//
// Смена провайдера у НАЧАТОГО чата не проходит обычным update (транскрипт живёт у
// эндпоинта провайдера) — её проводит родитель через миграцию чата. Поэтому у таких
// групп в списке стоит пометка о переносе, чтобы выбор не выглядел безобидным.
interface Props {
  value?: string | null;
  onChange: (model: string) => void;
  // Чат уже начат (есть транскрипт) — смена провайдера означает перенос чата
  started?: boolean;
  isMobile?: boolean;
  // Схлопнуть плашку до иконки (узкая полоса контролов)
  compact?: boolean;
  // Место применения: подпись пункта «По умолчанию» — от назначения ЭТОГО места
  // (чат персоны и обычный чат могут быть назначены на разные модели)
  usage?: UsageKey;
  // Показывать пометку о заморозке модели у НАЧАТОГО чата. По умолчанию — да, когда started.
  showFreezeNote?: boolean;
  // Усилие рассуждения. Родитель не передаёт onEffortChange, если провайдер усилие не
  // поддерживает — тогда ни подписи, ни ползунка
  effort?: string | null;
  onEffortChange?: (effort: string) => void;
  // Показывать столбики уровня усилия в плашке. Узкая полоса снимает их первыми
  // (лестница STRIP_RIGHT_MAX): уровень остаётся в тултипе и в меню
  showEffortLabel?: boolean;
  // Потолок ширины триггера в полной (не compact) форме. Задаётся родителем из таблицы
  // номиналов полосы контролов (STRIP_RIGHT_MAX в Composer.tsx) — иначе фактическая ширина
  // пикера может уехать за край полосы после снятия overflow:hidden. Compact-форма
  // (узкий экран) уже имеет фиксированную ширину в ComposerMenu — этот проп на неё
  // не действует
  maxTriggerWidth?: number;
  // Я здесь участник общего проекта (не его владелец): модель проекта — решение владельца,
  // участнику остаётся смотреть. Строки списка выключены, сверху — пояснение (п.16 карты).
  // У владельца общего проекта и в личном проекте — как прежде
  participant?: boolean;
  // Проекция каталога ЛОКАЛЬНОГО проекта (F1, GET /api/models?projectId=): список
  // пикера и подписи — только из неё; null — глобальный каталог. Пока грузится или
  // упал, список пуст (глобальные варианты не подставляются), а сохранённая модель
  // вне проекции подписывается нейтрально — «старый выбор» (OldSelection)
  catalog?: ModelCatalog | null;
}

// Класс модели — единый источник классификации (решение Андрея 07.12.2026, доработка
// по ревью S8): слово типа в строке = РОЛЬ модели из каталога бэка — подпись
// «Роль (Провайдер)», ту же роль знает и бэк, — а не догадка по id. На реальном
// каталоге regex по id расходился с ролью в 5 из 18 («mini» внутри «minimax» давал
// «Лёгкая», «pro» внутри «k3.1-pro-highspeed» — «Сильная») и молчал ещё в 5.
// Роли в подписи нет (Qwen, Nemotron, Claude через прокси) — прежняя догадка по id:
// fable/ultra/max — «Ультра». Незнакомая модель — null (тип не показываем).
// Зовётся и ModelIcon (иконка), и серым словом типа в строке.
// Роль ищется как отдельное слово: «сильная» внутри «посильная» — не роль.
const ROLE_CLASS: Array<[RegExp, ModelClassKey]> = [
  [/(?:^|[^а-яё])ультра(?![а-яё])/i, 'ultra'],
  [/(?:^|[^а-яё])сильная(?![а-яё])/i, 'strong'],
  [/(?:^|[^а-яё])универсальная(?![а-яё])/i, 'universal'],
  [/(?:^|[^а-яё])лёгкая(?![а-яё])/i, 'light'],
];
export function modelClass(value?: string | null, displayName?: string, isLocal = false): ModelClassKey | null {
  // 1. Роль из подписи каталога — единственный источник правды о тире модели
  if (displayName) {
    for (const [re, cls] of ROLE_CLASS) if (re.test(displayName)) return cls;
  }
  // У локальных моделей id — стабильный алиас маршрута: «flash» мог остаться
  // от прежней модели. Без явной роли не приписываем новой модели старый класс.
  if (isLocal) return null;
  // 2. Догадка по id — только для облачных моделей без роли в подписи
  const v = modelFamily((value ?? '').toLowerCase());
  if (!v) return null;                                                       // «По умолчанию»
  if (v === 'fable' || /ultra|\bmax\b/.test(v)) return 'ultra';              // самая мощная
  if (v === 'opus' || /\bpro\b|reasoner|\br1\b/.test(v)) return 'strong';    // тяжёлые рассуждения
  if (v === 'haiku' || /\bmini\b|flash|lite|fast|turbo|nano|small/.test(v)) return 'light'; // быстрая
  if (v === 'sonnet' || /chat|\bv3\b/.test(v)) return 'universal';           // экономичная
  return null;
}

// Иконка модели по классу: Ультра — самоцвет, Сильная — мозг, Лёгкая — молния,
// Универсальная — перо. Незнакомая модель получает нейтральный чип, «По умолчанию» — искры.
// displayName — подпись каталога: роль из неё важнее догадки по id (см. modelClass),
// иначе иконка и серое слово типа в строке говорили бы о модели разное.
export function ModelIcon({ value, displayName, size = 14, isLocal }:
  { value?: string | null; displayName?: string; size?: number; isLocal?: boolean }) {
  const props = { size, strokeWidth: 2, style: { flexShrink: 0 } as const };
  if (!(value ?? '')) return <Sparkles {...props} />;                        // «По умолчанию»
  const cls = modelClass(value, displayName, isLocal ?? providerCapsByKey(modelProvider(value)).isLocal);
  if (cls === 'ultra') return <Gem {...props} />;
  if (cls === 'strong') return <Brain {...props} />;
  if (cls === 'light') return <Zap {...props} />;
  if (cls === 'universal') return <Feather {...props} />;
  return <Cpu {...props} />;                                                 // нейтральная
}

// Имена моделей по нашим алиасам: «Сильная (GPT)», «Универсальная (GLM)», «Лёгкая (Kimi)».
// На кнопке композера такая модель показывается значком роли и коротким ИМЕНЕМ модели
// (modelRowLabel — Name каталога), без слова-роли и без имени провайдера: репро R-МОБ-2 —
// раньше в кнопку попадал провайдер из подписи «Роль (Провайдер)». Значок у не-алиасов —
// прежний ModelIcon.
const ALIAS_RE = /^(Сильная|Универсальная|Лёгкая)\s*\((.+)\)$/;
export function parseModelAlias(label: string): { role: string; provider: string } | null {
  const m = ALIAS_RE.exec(label.trim());
  return m ? { role: m[1], provider: m[2].trim() } : null;
}

// Значок роли: Сильная — мозг, Универсальная — процессор, Лёгкая — перо (выбор Андрея)
function AliasIcon({ role, size = 14 }: { role: string; size?: number }) {
  const props = { size, strokeWidth: 2, style: { flexShrink: 0 } as const };
  if (role === 'Сильная') return <Brain {...props} />;
  if (role === 'Лёгкая') return <Feather {...props} />;
  return <Cpu {...props} />;                                              // Универсальная
}

// Ключ группы композера: все локальные провайдеры — одна группа, остальные — по провайдеру
// (сборка ключей и подписей — в useModelGroups: для проекции каталога признак
// локальности и подпись берутся из её строки провайдеров, не из глобального стора)
const LOCAL_GROUP = '__local';

// Ч4: сборка списка моделей для ДВУХ форм — поповера (ComposerMenu) и встраиваемого вида
// (ModelPickerList, вкладка «Модель» шторки «Чем отвечает»). Один источник: группы, шапка
// «По умолчанию», пометки переноса, выключение строк у участника.
//
// catalog (F1) — проекция каталога ЛОКАЛЬНОГО проекта (GET /api/models?projectId=):
// запрещённый провайдер отсутствует во всех строках, поэтому ни одна группа, строка
// и подпись запрещённого провайдера сюда не попадают. null — глобальный каталог стора
// как прежде. Пока проекция грузится или упала, её строки пусты: глобальные варианты
// не подставляются.
export function useModelGroups(value: string | null | undefined, started: boolean | undefined,
  participant: boolean | undefined, usage: UsageKey, catalog?: ModelCatalog | null) {
  const models = useModels();
  const defaultOption = useDefaultModelOption(usage);

  // Исчерпание провайдеров — из общего опроса /api/usage (scope=limits, раз в 60 с):
  // без запросов на строку и без своих расчётов квоты, бэк считает в одной точке
  // (LlmProviderAvailability.ExhaustedProviders) и отдаёт блок providerLimits.
  // Ключ в блоке есть только у исчерпанного провайдера; блока нет или запрос упал —
  // строки обычные. Пункт «По умолчанию» не серим: за ним может стоять любая модель
  const providerLimits = useAccountUsage(true)?.providerLimits;

  // Активный каталог (F1): строки и ответы про провайдеров — из проекции, если задана
  const source = catalog ? catalog.models : models;
  const availableOf = (provider: string) =>
    catalog ? catalogProviderAvailable(catalog, provider) : providerAvailable(provider);
  const providerLabelOf = (key: string) =>
    catalog ? catalogProviderLabel(catalog, key) : providerLabel(key);
  const localProviderOf = (provider: string) =>
    catalog ? catalogIsLocalProvider(catalog, provider) : providerCapsByKey(provider).isLocal;
  const providerOf = (v?: string | null) =>
    catalog ? catalogModelProvider(catalog, v, usage) : modelProvider(v, usage);

  // Прямой HTTP-адаптер в чате не годится (нужны агентские вызовы) — прячем. Так же
  // прячем недоступного провайдера (available=false с бэка, Р29): ход на его моделях
  // упадёт. Флаг отсутствует — провайдер считается доступным (fallback-каталог, старый бэк).
  const selectable = source.filter(m => {
    const provider = m.provider ?? 'claude';
    return !provider.endsWith('-direct') && availableOf(provider);
  });
  // Пустой список не обрываем здесь: хук читают два потребителя (ComposerModelPicker
  // гейтит пустой список своим early return, ModelPickerList в AnswerBySheet рисует
  // пустые группы). Null из хука ломал бы деструктурирование у обоих.

  // «По умолчанию» лежит в каталоге как value '', а в сессии тот же смысл несёт null —
  // без нормализации активная строка не подсвечивалась бы вовсе
  const current = value ?? '';
  const currentProvider = providerOf(current);

  // Группировка по провайдеру, Claude первой, остальные по алфавиту подписи. Локальные
  // провайдеры (isLocal с бэка: свои движки на наших машинах) сведены в одну группу
  // «Локальные» — их несколько (Flash-Next на ai, Gemma на Video), а для выбора важно
  // «своя или облачная», а не чей это эндпоинт.
  // Пункт «По умолчанию» (value '') из групп исключён — он стоит НАД ними отдельной
  // строкой: настройка может указывать на модель любого провайдера, и место внутри
  // Claude — артефакт того, что этот пункт приходит из каталога CLI.
  const groupKeyOfView = (provider: string) => (localProviderOf(provider) ? LOCAL_GROUP : provider);
  const groupLabelOfView = (key: string) => (key === LOCAL_GROUP ? 'Локальные' : providerLabelOf(key));
  const byProvider = new Map<string, typeof selectable>();
  for (const m of selectable) {
    if (!m.value) continue;
    const key = groupKeyOfView(m.provider ?? 'claude');
    if (!byProvider.has(key)) byProvider.set(key, []);
    byProvider.get(key)!.push(m);
  }
  // GPT — первым: это основной провайдер владельца, его модели должны стоять выше
  // остальных. Дальше Claude (если показывается), затем по алфавиту подписи. Группа
  // deepseek (прямой DeepSeek API) — последней, после всех, включая «Локальные»
  // (решение Андрея 08.12); opencode-go (тоже DeepSeek внутри) остаётся на общем месте.
  const groupRank = (k: string) => (k === 'gpt' ? 0 : k === 'claude' ? 1 : k === 'deepseek' ? 3 : 2);
  const providerKeys = [...byProvider.keys()].sort((a, b) =>
    groupRank(a) !== groupRank(b) ? groupRank(a) - groupRank(b) : groupLabelOfView(a).localeCompare(groupLabelOfView(b)));
  // Заголовки групп нужны, только когда провайдеров больше одного
  const showHeaders = providerKeys.length > 1;

  // Пункт «По умолчанию» — из назначений АКТИВНОГО каталога: у проекции запрещённое
  // назначение приходит null («решает CLI»), чужих моделей там нет
  const defaultView = catalog ? catalogDefaultOption(catalog, usage, modelLabel) : defaultOption;

  // Отдельная группа-шапка с единственным пунктом «По умолчанию (<модель>)». Показываем,
  // только если модель за пунктом доступна: её провайдер — у модели назначения места,
  // не задано — дефолтный claude. Недоступен — пункт ведёт на падающий ход, не рисуем.
  // Наличие ''-записи проверяем по всему каталогу: тег провайдера у неё (claude) не о
  // том, чья модель стоит за пунктом — назначение может указывать и на чужую модель.
  const defaultAssignedProvider = providerOf('');
  const defaultVisible = source.some(m => !m.value)
    && availableOf(defaultAssignedProvider);
  const defaultGroup: ComposerMenuGroup[] = defaultVisible ? [{
    key: '__default',
    label: undefined,
    // Отчерк: при одном провайдере заголовков групп нет, и пункт сливался бы со списком
    divider: true,
    note: started && defaultAssignedProvider !== currentProvider
      ? `Перенесёт чат к ${providerLabelOf(defaultAssignedProvider)} — контекст сохранится`
      : undefined,
    items: [{
      value: '',
      label: defaultView.label,
      // Цена из строки убрана (решение Андрея 07.12): у «По умолчанию» нет своего типа —
      // подпись и так называет модель, за которой стоит назначение места
      // Описание — только у выбранной строки (см. шапку файла)
      description: current === '' ? defaultView.description : undefined,
      icon: <ModelIcon value="" />,
      badge: <WindowBadge tokens={defaultView.contextWindow} />,
      // «По умолчанию» — тоже настройка владельца: участнику не выбирается
      disabled: !!participant,
    }],
  }] : [];

  const groups: ComposerMenuGroup[] = providerKeys.map(pk => ({
    key: pk,
    label: showHeaders ? groupLabelOfView(pk) : undefined,
    // Перенос чата: другой провайдер И разговор уже начат. В группе «Локальные» провайдеров
    // несколько — перенос, если хоть одна её модель у другого провайдера, чем текущий чат.
    note: started && byProvider.get(pk)!.some(m => (m.provider ?? 'claude') !== currentProvider)
      ? `Перенесёт чат к ${pk === LOCAL_GROUP ? 'другой модели' : providerLabelOf(pk)} — контекст сохранится`
      : undefined,
    items: byProvider.get(pk)!.map(m => {
      // Серое слово типа вместо ценового (решение Андрея 07.12, доработка по ревью S8):
      // класс — из роли каталога (подпись m.label), слово из MODEL_CLASS_TITLE;
      // неизвестный класс — слова нет (тип не выдумываем). Слово едет в слоте цены
      // строки ComposerMenu — там оно рисуется серым перед бейджем.
      const cls = modelClass(m.value, m.label, pk === LOCAL_GROUP);
      return {
        value: m.value,
        // Имя — из каталога бэка (Name записи, 08.12.2026); у записей без Name — прежняя
        // эвристика по подписи/описанию (голый технический id не показываем, ревью S8, major 2)
        label: modelRowLabel(m.value, m.label, m.description, m.name),
        hint: versionHint(m),
        price: cls ? MODEL_CLASS_TITLE[cls] : undefined,
        // Описание — только у выбранной строки (см. шапку файла)
        description: m.value === current ? m.description : undefined,
        icon: <ModelIcon value={m.value} displayName={m.label} isLocal={pk === LOCAL_GROUP} />,
        badge: <WindowBadge tokens={m.contextWindow} />,
        // Участник не меняет модель проекта — строки только для чтения (п.16)
        disabled: !!participant,
        // Исчерпанный провайдер — строка приглушена с подписью, но НЕ disabled:
        // выбрать её можно, фолбэк решает бэк
        limited: !!(providerLimits && providerLimits[m.provider ?? 'claude']),
      };
    }),
  }));

  return { selectable, groups: [...defaultGroup, ...groups], defaultOption: defaultView, current, currentProvider };
}

// Ч4: встраиваемый список моделей без поповера — вкладка «Модель» шторки «Чем отвечает».
// Строки 48: значок тира/класса, имя, цена, окно; выбранная строка — подложка bgSelected
// и галка; заголовки групп и пометки переноса — те же, что у поповера (один источник
// useModelGroups). Участнику строки выключены (participant).
export function ModelPickerList({ value, onChange, started, participant, usage = USAGE.chatNew, catalog }: {
  value?: string | null;
  onChange: (model: string) => void;
  started?: boolean;
  participant?: boolean;
  usage?: UsageKey;
  // Проекция каталога локального проекта (F1): строки только из неё, глобальные
  // варианты не подставляются ни при загрузке, ни при отказе
  catalog?: ModelCatalog | null;
}) {
  const { groups, current } = useModelGroups(value, started, participant, usage, catalog);
  return (
    <div data-model-picker-list="" style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      {/* Состояния проекции (F1): пока каталог проекта грузится или недоступен —
          служебная строка вместо списка; пустых групп запрещённого провайдера тут нет
          в любом состоянии */}
      {catalog && catalog.status !== 'ready' && (
        <div data-model-picker-status={catalog.status} style={{
          padding: `${SP.sm}px 10px`, fontSize: FS.xs, color: C.textMuted,
          fontFamily: FONT.sans, lineHeight: 1.35,
        }}>
          {catalog.status === 'loading' ? 'Загружаем каталог проекта…' : 'Каталог проекта недоступен'}
        </div>
      )}
      {catalog?.status === 'ready' && groups.length === 0 && (
        <div data-model-picker-status="empty" style={{
          padding: `${SP.sm}px 10px`, fontSize: FS.xs, color: C.textMuted,
          fontFamily: FONT.sans, lineHeight: 1.35,
        }}>
          В этом проекте нет доступных моделей
        </div>
      )}
      {groups.map(g => (
        <div key={g.key}>
          {g.label && (
            <div style={{
              padding: `${SP.sm}px 10px 3px`, fontSize: FS.xs, fontWeight: 700, color: g.accent ? C.accent : C.textMuted,
              textTransform: 'uppercase', letterSpacing: '0.06em', fontFamily: FONT.sans,
            }}>{g.label}</div>
          )}
          {g.note && (
            <div style={{ padding: `0 10px ${SP.xs}px`, fontSize: FS.xs, color: C.textMuted, fontFamily: FONT.sans, lineHeight: 1.35 }}>
              {g.note}
            </div>
          )}
          {g.items.map(item => {
            const active = item.value === current;
            return (
              <button
                key={item.value}
                type="button"
                disabled={item.disabled}
                data-model-row={item.value || '__default'}
                aria-pressed={active}
                onClick={() => onChange(item.value)}
                style={{
                  display: 'flex', alignItems: 'center', gap: SP.sm, width: '100%', minHeight: 48,
                  padding: `8px 10px`, border: 'none', borderRadius: R.lg, boxSizing: 'border-box',
                  background: active ? C.bgSelected : 'transparent',
                  cursor: item.disabled ? 'default' : 'pointer', opacity: item.disabled ? 0.5 : 1,
                  textAlign: 'left',
                }}
              >
                {/* Исчерпанный провайдер: иконка и имя приглушены, под именем подпись —
                    как в поповере (один источник useModelGroups) */}
                {item.limited
                  ? <span style={{ color: C.textMuted, display: 'flex', flexShrink: 0 }}>{item.icon}</span>
                  : item.icon}
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{
                    display: 'block', fontSize: FS.md, fontWeight: 600,
                    color: item.limited ? C.textMuted : C.textHeading, fontFamily: FONT.sans,
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                  }}>{item.label}</span>
                  {item.limited && (
                    <span style={{ display: 'block', fontSize: FS.xs, color: C.textMuted, marginTop: 1, lineHeight: 1.35, fontFamily: FONT.sans }}>
                      Лимит исчерпан
                    </span>
                  )}
                  {item.description && (
                    <span style={{ display: 'block', fontSize: FS.xs, color: C.textMuted, marginTop: 1, lineHeight: 1.35, fontFamily: FONT.sans }}>
                      {item.description}
                    </span>
                  )}
                </span>
                {item.price && <Badge size="xs" tone="neutral">{item.price}</Badge>}
                {item.badge}
                {active && <Check size={15} strokeWidth={2.5} stroke={C.accent} style={{ flexShrink: 0 }} />}
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}

export function ComposerModelPicker({ value, onChange, started, isMobile, compact,
  usage = USAGE.chatNew, showFreezeNote, effort, onEffortChange, showEffortLabel = true,
  maxTriggerWidth, participant, catalog }: Props) {
  const { selectable, groups, defaultOption, current } = useModelGroups(value, started, participant, usage, catalog);
  // Полный каталог — до early return: хук не должен зависеть от пустоты списка (правила hooks)
  const models = useModels();
  // Пустой ГЛОБАЛЬНЫЙ каталог — пикера нет (прежнее поведение). Пустая проекция
  // локального проекта — пикер остаётся (чип сохранённого выбора виден), список пуст
  if (selectable.length === 0 && !catalog) return null;

  // Уровень усилия в плашке — столбиками, словом он только в тултипе и в меню
  const effortValue = effort ?? '';
  const frozen = !!started && (showFreezeNote ?? true);

  // Кнопка композера: короткое ИМЯ модели — из того же источника, что и строки меню
  // (modelNameFor: modelRowLabel по каталогу, фолбэк modelLabel). Подпись DisplayName
  // у алиасов — «Роль (Провайдер)» («Сильная (GPT)»): раньше кнопка брала из неё
  // провайдера («GPT») — репро R-МОБ-2; теперь — имя модели. Значок роли у алиаса
  // сохраняется (решение Андрея 07.12). Тултип называет то же имя — с кнопкой не
  // расходится. Тот же помощник у мобильного чипа «Чем» (R-МОБ-2-д, d0274363).
  // Роль (parseModelAlias → AliasIcon, ModelIcon → modelClass) разбирается из подписи
  // ЗАПИСИ каталога (DisplayName «Роль (Провайдер)»), а не из modelLabel: у локальных
  // моделей modelLabel теперь отдаёт Name каталога (И2, lib/models.ts), роли в Name нет.
  // Записи вне каталога — modelLabel, как раньше. Имя кнопки (modelName) от
  // разбора роли не зависит — оно уже собрано в lib/models.ts (modelNameFor).
  const currentEntry = current
    ? (catalog ? catalog.models : models).find(m => m.value === current)
    : undefined;
  const currentLabel = current ? (currentEntry?.label ?? modelLabel(current)) : '';
  const currentAlias = current ? parseModelAlias(currentLabel) : null;
  // «Старый выбор» (F1/OldSelection): сохранённая модель не встречается в активном
  // каталоге (запрещена проекцией или ещё грузится) — имя не показываем, плашка
  // плашка несёт нейтральное «Модель». Сам выбор чата НЕ меняется — только показ.
  const stale = staleCatalogSelection(catalog, current);
  const modelName = stale ? 'Модель' : modelNameFor(current, catalog ? catalog.models : models);

  return (
    <ComposerMenu
      value={current}
      groups={groups}
      onChange={onChange}
      triggerIcon={stale
        ? <Sparkles size={14} strokeWidth={2} style={{ flexShrink: 0 }} />
        : currentAlias
          ? <AliasIcon role={currentAlias.role} />
          : <ModelIcon value={current} displayName={currentLabel} />}
      // На дефолте пишем «Модель», а не «По умолчанию»: так плашка называет, чем
      // управляет. Точное значение — в тултипе.
      triggerLabel={modelName}
      triggerSuffix={onEffortChange && showEffortLabel && <EffortBars value={effortValue} />}
      title={(stale
        ? 'Модель чата недоступна в этом проекте — выберите другую'
        : `Модель: ${current ? modelName : defaultOption.label}`)
        // В compact-форме (узкая полоса) тултип — единственный способ сказать, почему
        // список только для чтения
        + (participant ? ' · выбирает владелец проекта' : '')
        + (onEffortChange ? ` · Усилие: ${effortLabel(effortValue)}` : '')}
      isMobile={isMobile}
      compact={compact}
      maxTriggerWidth={maxTriggerWidth}
      // Участнику пояснение идёт вместо пометки заморозки: менять модель он не может
      // вовсе, а «на что повлияет правка» ему решать не о чем
      header={participant ? <ModelOwnerNote /> : frozen && <ComposerFreezeNote />}
      footer={onEffortChange && <ComposerEffortPanel value={effort} onChange={onEffortChange} />}
    />
  );
}

// Пометка о заморозке модели у начатого чата: чат держит выбранную модель до конца,
// правки цепочки и уровней действуют на новые чаты. В полосе под неё места нет, поэтому
// она стоит первой строкой меню — там, где человек и собирается модель сменить. В меню
// одна короткая строка, полное объяснение — в тултипе (и в NewChatSetup ДО первого хода).
// Текст — про цепочки, а не «модель закреплена»: сменить модель можно (строкой ниже
// меню предупреждает о переносе чата), неизменна лишь раскладка цепочек и уровней.
// Без заливки и с отчерком: это сведения о чате, а заливка — у пометки о переносе,
// иначе две одинаковые серые плашки подряд не различить.
function ComposerFreezeNote() {
  return (
    <div
      title="Модель этого чата выбрана при создании. Правки цепочек и уровней подействуют на новые чаты."
      style={{
        display: 'flex', alignItems: 'center', gap: SP.sm,
        margin: `0 ${SP.xs}px ${SP.xs}px`, padding: `${SP.xs}px ${SP.sm}px ${SP.sm}px`,
        borderBottom: `1px solid ${C.borderLight}`, cursor: 'help',
        fontSize: FS.xs, color: C.textMuted, lineHeight: 1.35, fontFamily: FONT.sans,
      }}
    >
      <Lock size={12} strokeWidth={2} style={{ flexShrink: 0 }} />
      <span>Правки цепочек — только для новых чатов</span>
    </div>
  );
}

// Пояснение для участника общего проекта: модель — решение владельца, список только для
// чтения. Вид — как пометка заморозки (та же строка с отчерком снизу, без заливки):
// это сведения о чате, а не запрет — человек видит, на чём проект идёт, и может это
// прочитать в тултипе плашки и в compact-форме.
function ModelOwnerNote() {
  return (
    <div
      title="Модель общего проекта выбирает его владелец. Участникам остаётся смотреть, на чём идёт чат."
      style={{
        display: 'flex', alignItems: 'center', gap: SP.sm,
        margin: `0 ${SP.xs}px ${SP.xs}px`, padding: `${SP.xs}px ${SP.sm}px ${SP.sm}px`,
        borderBottom: `1px solid ${C.borderLight}`, cursor: 'help',
        fontSize: FS.xs, color: C.textMuted, lineHeight: 1.35, fontFamily: FONT.sans,
      }}
    >
      <Lock size={12} strokeWidth={2} style={{ flexShrink: 0 }} />
      <span>Модель выбирает владелец проекта</span>
    </div>
  );
}
