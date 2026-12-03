// F2 (макет chat-header-2026-12/feature, Д4–Д6 + R-Б1): данные фичей-ссылки в шапке чата.
// ЧИСТАЯ модель — ни DOM, ни запросов, ни новой семантики: компонент (FeatureChatCard)
// рисует только по ней, ChatHeaderBar ставит части на свои места.
//
// Привязка берётся ТОЛЬКО из keyChat индекса (Б1): isKey = keyChat.chatId === sessionId;
// фронт привязку сам не пересчитывает. keySessionId — маршрут докладов
// (FeatureIndex.cs:182-185), для отображения имени не используется. keyChat нет
// (старый ответ, общий неоднозначный чат, чат не видимый владельцу — это норма, не
// ошибка) — компонент рисует обычную шапку без фичи в заголовке.
//
// Имя — из индекса: у ключевого чата keyChat.title (Title эпика — имя, которое бэк
// подтвердил привязкой), у тихой ссылки feature.title. Тот же источник, разные поля.
//
// Слово состояния — общий словарь (featureRunStatusTag / chatGroups), счёт — бэковые
// корзины (run.stepProgress, фолбэк — строка индекса). Нет чисел — нет счёта (не нули).
//
// Кромка (Д4): одно заполнение — цвет это состояние (пять тонов: идёт / ждёт тебя /
// пауза / смержена / закрыта без мержа), длина — доля принятых шагов. Смержена —
// полная; закрыта без мержа — фактическая доля; данных о шагах нет — однотонная
// кромка состояния, и готовность не объявляется в доступном имени.
//
// Действие тревоги — прежний маршрут (featureRowModel + attention): «Ответить здесь»
// — фокус в ЭТОМ чате, «К мержу» — страница; у стоящего в своём чате действия нет
// (инвариант «Перезапустить шаг» уже стоит в ленте).

import { C } from '../../../lib/design';
import { featureRunStatusTag, type FeatureRunTagTone } from '../../feature/FeatureStatusTag';
import { plural } from '../../../lib/plural';
import { stepProgressFromIndex, trackerPercent } from '../../../lib/featureProgress';
import { featureRowModel } from './FeatureBanner';
import type { FeatureIndexFeature } from '../../../types/featureIndex';
import type { FeatureRun } from '../../../types/featureRun';

// Тон кромки (Д4): ровно пять, по состоянию. Тон тега → цвет кромки: тревожные тоны
// (ждёт/стоит/ждёт согласия) — «ждёт тебя», пауза/очередь — «пауза», всё остальное
// открытое — «идёт». Своего состояния модель не выводит: тон — из тега состояния.
export type FeatureEdgeTone = 'run' | 'wait' | 'paused' | 'merged' | 'closed';

const EDGE_TONE: Record<FeatureRunTagTone, FeatureEdgeTone> = {
  notStarted: 'run', run: 'run', loop: 'run', draft: 'run',
  wait: 'wait', stop: 'wait', merge: 'wait',
  hold: 'paused',
  merged: 'merged', closed: 'closed',
};

// Цвет заполнения (макет v4/v5 `tones`): ровно пять, из токенов темы.
const EDGE_COLOR: Record<FeatureEdgeTone, string> = {
  run: C.info, wait: C.warning, paused: C.plan, merged: C.success, closed: C.textMuted,
};

export interface FeatureChatLinkAction {
  label: string;
  // Чат тревоги (feature.attention.sessionId); null — чата нет (компонент ведёт на страницу).
  sessionId: string | null;
  // true — действие ведёт на страницу фичи («К мержу»), не в чат.
  toMerge: boolean;
}

export interface FeatureChatLinkModel {
  featureId: string;
  // Проект ЭПИКА — источник цвета заголовка ключевого чата (Д6) и запасного перехода.
  projectId: string | null;
  // true — этот чат ключевой (привязка keyChat на нём): имя фичи становится заголовком.
  isKey: boolean;
  // Имя фичи: keyChat.title для ключевого, feature.title для тихой ссылки.
  title: string;
  // Слово состояния — общий словарь (featureRunStatusTag.label), для доступного имени.
  stateWord: string;
  // «6 из 44»; у закрытой с итогом — «12 шагов»; null — чисел нет (не объявляется).
  count: string | null;
  // Доступное имя ссылки: сначала полное имя, затем назначение, состояние и точный
  // счёт, если он известен (Д4). Кромка отдельно не озвучивается.
  ariaLabel: string;
  // Кромка: color — состояние (один из пяти токенов); percent — доля принятых (0..100)
  // или null — данных о шагах нет: однотонная кромка состояния (Д4).
  edge: { color: string; percent: number | null };
  // Единственный источник кнопки тревоги (компонент сам ничего не выводит).
  action: FeatureChatLinkAction | null;
}

export function featureChatLinkModel(
  feature: FeatureIndexFeature, run: FeatureRun | null, sessionId: string,
): FeatureChatLinkModel {
  // Привязка — только keyChat (R-Б1). isKey по chatId, не по keySessionId.
  const keyChat = feature.keyChat ?? null;
  const isKey = keyChat != null && keyChat.chatId === sessionId;
  const title = isKey ? keyChat.title : feature.title;

  // Состояние — общий тег (11 состояний + «статус неизвестен» для нового бэка):
  // слово и тон одни с тегом страницы; своей копии слов нет.
  const tag = featureRunStatusTag(feature.state, null, { holdReason: feature.holdReason, queue: feature.queue });
  const edgeColor = EDGE_COLOR[EDGE_TONE[tag.tone] ?? 'run'];

  // Счёт и доля — РАЗНЫЕ источники (R-Ф2, Major 1): бэк даёт summary всем терминальным
  // состояниям (closed без мержа тоже), поэтому summary — только СЧЁТ «N шагов» (как
  // «Итоги» страницы); доля — всегда из корзин (run.stepProgress, фолбэк индекс), и для
  // closed тоже: иначе закрытая без мержа доходила бы до кромки без чисел и выглядела
  // сплошной («полной»), хотя принято, например, 1 из 2. Нет чисел — ни строки, ни доли.
  const summary = run?.summary ?? null;
  const sp = run?.stepProgress ?? stepProgressFromIndex(feature);
  const count = summary
    ? `${summary.steps} ${plural(summary.steps, 'шаг', 'шага', 'шагов')}`
    : sp ? `${sp.accepted} из ${sp.total}` : null;

  // Доля кромки: смержена — полная (Д4 «полная зелёная кромка»); закрыта без мержа —
  // фактическая доля её корзин; данных о шагах нет (нет знаменателя) — null: однотонная
  // кромка состояния, готовность не объявляется.
  const percent = feature.state === 'merged'
    ? 100
    : sp && sp.total > 0 ? trackerPercent(sp.accepted, sp.total) : null;

  const purpose = isKey ? 'ключевой чат фичи, открыть страницу фичи' : 'открыть страницу фичи';
  const ariaLabel = `Фича «${title}» — ${purpose}. Состояние: ${tag.label}${count ? `. Прогресс: ${count}` : ''}`;

  // Действие тревоги: цель — чат тревоги. В этом чате: wait → «Ответить здесь»,
  // stopped → null (инвариант). «К мержу» — переход на страницу, не в чат.
  const row = featureRowModel(feature, run, false);
  let action: FeatureChatLinkModel['action'] = null;
  if (row.alarm) {
    const target = feature.attention?.sessionId ?? null;
    const toMerge = row.actionLabel === 'К мержу';
    if (!toMerge && target === sessionId) {
      action = row.alarm === 'stop' ? null : { label: 'Ответить здесь', sessionId, toMerge: false };
    } else {
      action = { label: row.actionLabel, sessionId: target, toMerge };
    }
  }

  return {
    featureId: feature.featureId,
    projectId: feature.projectId,
    isKey,
    title,
    stateWord: tag.label,
    count,
    ariaLabel,
    edge: { color: edgeColor, percent },
    action,
  };
}
