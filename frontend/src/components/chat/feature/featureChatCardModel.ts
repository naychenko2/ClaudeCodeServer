// FS-FCm · карточка фичи в шапке чата (макет feature-page-simplify-v5-chat-header, §2–§3, §6):
// ЧИСТАЯ модель — две строки FeatureChatCard без DOM, запросов и новой семантики. Компонент
// (FS-FC) рисует только по этой модели. FS-FCb добавил три величины от бэка: текст вопроса
// с подписью ASK_LABEL (row.ask), «часы стоят» (eta.clockStopped) и «обещали ≈ N» у закрытой
// (run.epic.initialEtaMinutes) — все три читаются только из полей бэка, фронт состояние не выводит.
//
// Вход — строка индекса (FeatureIndexFeature) и run чата (FeatureRun | null): features/{id}
// не читаем (записка §6). Все величины — бэковые (run.stepProgress / фолбэк индекса
// stepProgressFromIndex / epic.note.estimate через featureEstimateView); фронт не пересчитывает
// — как в FeatureBanner. Фраза строится из featureRowModel (общие слова строки, не копия):
// приоритет тот же — тревога → закрыта → «Сейчас» → слово состояния.
//
// Инвариант макета §3: в чате, где ждут или стоит, карточка не имеет кнопки перехода
// в этот же чат: wait → «Ответить здесь» (компонент фокусирует поле ввода),
// stopped → действия нет вовсе («Перезапустить шаг» уже стоит в ленте). «К мержу» ведёт
// на страницу фичи, не в чат, — остаётся и в своём чате (toMerge — маршрут компонента).

import { featurePageStatusTag, shortRunTagLabel, type FeatureRunTag } from '../../feature/FeatureStatusTag';
// Общий словарь подписей тревоги (FS-FY): карточка и плашка страницы говорят одними словами.
import { ASK_LABEL } from '../../feature/FeatureAskBlock';
// Общая метка merge_pending и словарь слов состояния RUN_WORDS (chatGroups, доработка Ш9):
// та же строка и те же слова, что у тега, строки индекса и строки списка.
import { MERGE_PENDING_STATUS, RUN_WORDS } from '../../../lib/chatGroups';
import { formatDuration } from '../../feature/FeatureStatsBits';
import { getPersonaById } from '../../../lib/personas';
import { plural } from '../../../lib/plural';
import { stepProgressFromIndex } from '../../../lib/featureProgress';
import { featureRowModel } from './FeatureBanner';
import { featureEstimateView } from './featureTruthModel';
import type { FeatureIndexFeature } from '../../../types/featureIndex';
import type { FeatureRun } from '../../../types/featureRun';

// Глиф карточки (макет §2 «Элемент → компонент», «info / warning / danger / success по
// состоянию»): warning — ждёт/ждёт согласия, danger — стоит, success — закрыта, info — всё
// остальное (идёт/очередь/пауза/черновик). Компонент рисует соответствующий FeatureGlyph.
export type ChatCardGlyph = 'info' | 'warning' | 'danger' | 'success';

export interface FeatureChatCardPhrase {
  // «Нужно от тебя» / «Что мешает» — только ASK_LABEL (общий словарь плашки страницы,
  // FeatureAskBlock) и только по бэковому row.ask (FS-FCb); без ask — null.
  label: string | null;
  text: string;
  tone: 'muted' | 'warn' | 'danger';
  // Имя, которое компонент выделает <b> внутри текста («Сейчас {Имя} — …»); null — имени нет.
  name: string | null;
}

export interface FeatureChatCardAction {
  label: string;
  // Чат тревоги (feature.attention.sessionId); null — чата нет (компонент ведёт на страницу).
  sessionId: string | null;
  // true — кнопка ведёт на страницу фичи («К мержу»), не в чат.
  toMerge: boolean;
}

export interface FeatureChatCardModel {
  title: string;
  glyph: ChatCardGlyph;
  // Тег статуса строки 1 (тот же, что в шапке страницы v4); на мобиле тега нет (макет §2:
  // «тон фразы ниже уже говорит о состоянии»).
  tag: FeatureRunTag | null;
  // «6 из 44»; у закрытой с итогом — «12 шагов»; null — чисел нет (старые ответы).
  count: string | null;
  // «≈ 2 д» по оценке оркестратора; у закрытой с итогом — длительность; без run — null.
  // «часы стоят» — по бэковому eta.clockStopped (FS-FCb).
  eta: string | null;
  // true — срок «часы стоят»: компонент красит его C.warningText (макет §2).
  etaPaused: boolean;
  phrase: FeatureChatCardPhrase;
  // Вид тревоги (Ш9): у «ждёт вас» и «ждёт согласия на мерж» один глиф warning, но разные
  // слова словаря — различие держит поле модели, а не разбор текста фразы. null — тревоги нет.
  alarmKind: 'wait' | 'merge' | 'stop' | null;
  // Единственный источник кнопки тревоги карточки (компонент сам ничего не выводит).
  action: FeatureChatCardAction | null;
  isKeyChat: boolean;
  keySessionId: string | null;
  showTracker: boolean;
}

export function featureChatCardModel(
  feature: FeatureIndexFeature, run: FeatureRun | null,
  sessionId: string, isMobile: boolean, nowMs: number,
): FeatureChatCardModel {
  const closed = feature.state === 'merged' || feature.state === 'closed';
  // Модель строки — существующая (FeatureBanner): слова тревоги/«Сейчас»/состояния общие.
  const row = featureRowModel(feature, run, isMobile);

  const glyph: ChatCardGlyph =
    feature.state === 'stopped' ? 'danger'
      : feature.state === 'waiting' || feature.state === 'merge_pending' ? 'warning'
        : closed ? 'success'
          : 'info';

  // Вид тревоги — тот же признак состояния, что у row.alarm, но с различием wait/merge:
  // у них один глиф, а слова словаря разные (Ш9).
  const alarmKind: FeatureChatCardModel['alarmKind'] =
    feature.state === 'stopped' ? 'stop'
      : feature.state === 'merge_pending' ? 'merge'
        : feature.state === 'waiting' ? 'wait' : null;

  // Тег — общий с шапкой страницы (featurePageStatusTag); очередь/пауза — по hold-полям
  // индекса (holdReason/queue), своей копии слов нет.
  const tag = isMobile
    ? null
    : featurePageStatusTag(feature.state, { holdReason: feature.holdReason, queue: feature.queue });

  // Счёт и срок. Закрытая с итогом — «N шагов · длительность» (run.summary, как «Итоги»
  // страницы); иначе — корзины бэка (run.stepProgress, фолбэк индекс); нет чисел — строки
  // нет (не нули). Итога у закрытой нет (старые ответы) — честный фолбэк по корзинам.
  const summary = closed ? run?.summary ?? null : null;
  const sp = summary ? null : run?.stepProgress ?? stepProgressFromIndex(feature);
  const count = summary
    ? `${summary.steps} ${plural(summary.steps, 'шаг', 'шага', 'шагов')}`
    : sp ? `${sp.accepted} из ${sp.total}` : null;
  // «часы стоят» — только по бэковому eta.clockStopped (макет §6 «Б», «ключи»): при живом
  // сроке часы не идут (ждёт/стоит); своей догадки о состоянии нет.
  const etaPaused = feature.eta?.clockStopped != null;
  const eta = etaPaused
    ? 'часы стоят'
    : summary
      ? formatDuration(summary.durationMinutes)
      : run ? featureEstimateView(run, nowMs)?.rowEta ?? null : null;

  // Фраза: приоритет тот же, что у featureRowModel (тревога → закрыта → «Сейчас» → состояние),
  // но слово бэкового ask важнее слов alarmView (макет §6 «Б»): десктоп — подпись ASK_LABEL и
  // вопрос как есть (бэк режет text ≤ 120, строка компонента — с многоточием); мобила — подписи
  // и вопроса нет, короткая фраза FS-FCm (на 360 вопрос не помещается). Нет ask — как в FS-FCm.
  const ask = isMobile ? null : feature.ask ?? null;
  let phrase: FeatureChatCardPhrase;
  if (ask) {
    // Тон — по виду тревоги, тот же, что у плашки страницы: wait/merge — warn, stopped — danger.
    phrase = {
      label: ask.source === 'stopped' ? ASK_LABEL.blocker : ASK_LABEL.need,
      text: ask.text,
      tone: ask.source === 'stopped' ? 'danger' : 'warn',
      name: ask.personaId ? getPersonaById(ask.personaId)?.name ?? null : null,
    };
  } else if (row.alarm) {
    // Тревога — тоном целиком (имя уже внутри alarmText, отдельного <b> нет).
    phrase = { label: null, text: row.alarmText, tone: row.alarm === 'wait' ? 'warn' : 'danger', name: null };
  } else if (closed) {
    // «Смержена 19 октября» — тот же формат даты, что у «Итогов» страницы (FeatureClosedSummary);
    // даты мержа нет — слово состояния («закрыта без мержа»), выдуманной даты нет.
    const at = summary?.mergedAt ? new Date(summary.mergedAt) : null;
    // «обещали ≈ N» — первая оценка оркестратора (бэк: TaskItem.InitialEtaMinutes, пишется один
    // раз): хвост только при дате мержа и живом поле; нет поля — без хвоста.
    const promised = run?.epic?.initialEtaMinutes;
    const promisedTail = promised != null && promised > 0 ? ` · обещали ≈ ${formatDuration(promised)}` : '';
    phrase = {
      label: null,
      text: at && !Number.isNaN(at.getTime())
        ? `Смержена ${at.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })}${promisedTail}`
        : `${row.statusWord ?? ''}${row.statusWordPost}`,
      tone: 'muted', name: null,
    };
  } else if (row.nowName) {
    // «Сейчас {Имя} — {шаг} +N»; на мобиле без шага (как нынешняя строка).
    phrase = {
      label: null,
      text: `Сейчас ${row.nowName}${!isMobile && row.nowWhat ? ` — ${row.nowWhat}` : ''}${row.nowRest > 0 ? ` +${row.nowRest}` : ''}`,
      tone: 'muted', name: row.nowName,
    };
  } else {
    phrase = { label: null, text: `${row.statusWord ?? ''}${row.statusWordPost}`, tone: 'muted', name: null };
  }

  // Действие тревоги: цель — чат тревоги. В этом чате: wait → «Ответить здесь», stopped → null
  // (инвариант §3). «К мержу» — переход на страницу, не в чат: инвариант его не касается.
  let action: FeatureChatCardAction | null = null;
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
    title: feature.title,
    glyph,
    tag,
    count,
    eta,
    etaPaused,
    phrase,
    alarmKind,
    action,
    isKeyChat: feature.keySessionId != null && feature.keySessionId === sessionId,
    keySessionId: feature.keySessionId ?? null,
    // Полосы нет только у закрытой (макет §5: «закрытой — 65/71, полосы нет»).
    showTracker: !closed,
  };
}

// FP-C1 (макет chat-feature-fit-v1, вариант А, §5 «Слово состояния») + Ш9: короткое слово
// состояния для строки-подзаголовка шапки. Главное слово — из единого словаря
// (chatGroups.RUN_WORDS и короткие формы shortRunTagLabel): у строки чата своего
// словаря нет — прежние «ждёт тебя»/«стоит: {имя}» были вторым словарём и расходились с
// плашкой страницы («ждёт вас») и тегом. Признак состояния — model.glyph и model.alarmKind,
// НЕ разбор текста фразы:
// · warning → «ждёт вас: {phrase.name}» (имени нет — без двоеточия); merge_pending →
//   «ждёт согласия на мерж» (та же метка, что тег страницы и строка индекса, без дубля);
// · danger → «стоит: {phrase.name}»;
// · info/success → короткая форма метки тега (те же слова, что у узкой шапки 360);
// · тега нет (мобильная модель) → слова info/success нет (''): 360-строка показывает
//   счёт/срок или слово тревоги (тревоге тег не нужен — она из glyph/alarmKind).
// Служебная подпись (имя ожидающего) к слову добавляется, слово не заменяет.
export interface ChatCardStateWord {
  text: string;
  tone: 'muted' | 'warn' | 'danger' | 'success';
}

export function chatCardStateWord(model: FeatureChatCardModel): ChatCardStateWord {
  const name = model.phrase.name;
  // Служебная подпись имени — через двоеточие; без имени её нет вовсе.
  const withName = (word: string): string => (name ? `${word}: ${name}` : word);
  switch (model.glyph) {
    case 'warning':
      return model.alarmKind === 'merge'
        ? { text: MERGE_PENDING_STATUS, tone: 'warn' }
        : { text: withName(RUN_WORDS.waiting), tone: 'warn' };
    case 'danger':
      return { text: withName(RUN_WORDS.stopped), tone: 'danger' };
    case 'success':
      return { text: model.tag ? shortRunTagLabel(model.tag.label) : '', tone: 'success' };
    default:
      return { text: model.tag ? shortRunTagLabel(model.tag.label) : '', tone: 'muted' };
  }
}
