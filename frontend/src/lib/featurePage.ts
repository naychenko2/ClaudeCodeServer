// Данные страницы фичи (волна 2 «Обзор фич», шаг Ф2.2).
//
// Источник правды — БЭК: REST `GET /api/tasks/features/{fid}` отдаёт обёртку
// `{ run, events, eventsTotal }` — агрегат `FeatureRun` одной фичи + лента событий.
// Фронт НЕ пересчитывает — только показывает (как `featureRuns.ts`).
//
// Модель: ОДИН запрос, пока страница открыта (fid ≠ null). Пока страница открыта,
// живое обновление по `task_changed` (тот же канал, что в `lib/tasks.ts`/`featureRuns.ts`)
// с ДЕБАУНСОМ 1,5 с и фильтром `task.featureId === fid || task.id === fid`: событие
// чужой фичи страницу не трогает, серия своих в окне — один перезапрос.
//
// Состояния: loading | ok | notFound(404) | disabled(503) | error.
// Урок волны 1 (MAJOR-1): никаких запросов по потребителю сверх одного — первичный
// запрос один, live-перезапрос дебаунсит в один.
//
// Стор — ОДНА страница (fid → state): страница фичи одна на вкладку (маршрут
// #/project/{pid}/feature/{fid}), Map по fid не нужен. Срез — стабильная ссылка
// (тот же объект, пока не пришёл новый fetch), иначе useSyncExternalStore зациклит.
//
// Стор держит и UI-состояние страницы (выбранная вкладка, волна 3 Ф1): оно живёт
// на уровне модуля (не в DOM/компоненте), поэтому выбор вкладки переживает
// скрытие/возврат страницы и перемонтирование.

import { useEffect, useSyncExternalStore } from 'react';
import { api } from './api';
import { onMessage } from './signalr';
import type { FeaturePage } from '../types/featureIndex';
import type { FeatureRun } from '../types/featureRun';
import type { ServerMessage } from '../types';
import type { PlanState } from './featureProgress';

// ── Сводка состояния фичи (волна 6 «Обзор фич», шаг F1) ──────────────────────────
//
// Фронтальное зеркало бэкового проектора `FeatureBrief.Build`: контракт — заметка
// «Волна 6 «Обзор фич» — сводка состояния фичи, разрез (Александр, 25.10)», п. 6.
// Бэк считает всё (`kind` — таблица от `run.State`, `now` — `run.Now[0]`/Attention,
// `done` — `StepProgress`, `elapsed` — `stats.timeline`, `estimate`, `stale`);
// фронт ничего не пересчитывает — только переводит ключи в слова (шаг F2/F5).
// Здесь только форма данных, логики нет.

// Категория состояния блока — словарь бэка (п. 4 разреза), девять значений.
// 'merged' — фича смержена в master (merge Done), но эпик ещё не закрыт
// (run.Closed = false, Б-1.1): в фильтре остаётся среди открытых; для свода
// ведётся так же, как 'closed' (Ф-1.1).
export type FeatureBriefKind =
  | 'running' | 'waiting_you' | 'error' | 'paused'
  | 'queued' | 'draft' | 'idle' | 'closed' | 'merged';

// «Сейчас»: первая запись `run.Now` или `Attention`; null — фича не идёт.
// Поля, которых бэк не имеет (record BriefNow: nullable TaskId/PersonaId/StepRef/
// Lane/Since), — `string | null` по образцу FeatureAttention (types/featureIndex.ts):
// бывает null — фронт не должен падать.
export interface FeatureBriefNow {
  stage: string;
  taskId: string | null;
  personaId: string | null;
  stepRef: string | null;
  lane: string | null;
  since: string | null;
}

// «Сделано»: из `StepProgress` и `Verdicts`.
export interface FeatureBriefDone {
  stepsAccepted: number;
  stepsTotal: number;
  loops: number;
  planState: PlanState;
}

// «Дальше»: первая pending-стадия после активной (≤3, skipped/absent пропущены);
// строку «После ревью — проверка…» собирает фронт из этого массива (п. 4).
export interface FeatureBriefNext {
  stage: string;
  // Исполнитель стадии ещё не назначен — null (фронт не должен падать).
  personaId: string | null;
}

// Оценка времени v1 по истории проекта (п. 3); null — «оценки пока нет».
export interface FeatureBriefEstimate {
  remainingMinutes: number;
  p25: number;
  p75: number;
  source: 'history';
  sampleSize: number;
}

// Позиция в очереди фич (п. 5); null — очередь не готова, показываем без номера.
export interface FeatureBriefQueue {
  position: number;
  total: number;
}

// Согласие двух оценок срока (макет feature-summary-2, «Правило двух оценок»): считает бэк —
// оценка оркестратора против [p25, p75] истории и порога 30 мин; null — сравнивать не с чем.
export type FeatureBriefAgreement = 'within' | 'above' | 'below';

// Оценка оркестратора: пишется одним вызовом с голосом, стареет вместе с ним (`note.stale`).
// Процента и счётчиков в оценке нет; etaEndsAt = `note.at + etaMinutes` (null на паузе,
// в очереди, в «ждёт вас»).
export interface FeatureBriefNoteEstimate {
  // Ещё не начатое: первый пункт — «следом».
  remaining: string[];
  etaMinutes: number | null;
  why: string | null;
  agreement: FeatureBriefAgreement | null;
  etaEndsAt: string | null;
}

// Голос оркестратора (п. 1–2): `text` наружу только владельцу; `stale` считает бэк.
export interface FeatureBriefNote {
  text: string;
  at: string;
  // Голос писал человек (byUser) — персоны нет: null (фронт не должен падать).
  byPersonaId: string | null;
  byUser: boolean;
  stageAtWrite: string;
  stale: boolean;
  // Оценка оркестратора; нет — null или поля нет (старый ответ).
  estimate?: FeatureBriefNoteEstimate | null;
}

// Строка «Сейчас» (brief.active[], макет 2): активная задача фичи. Порядок задаёт бэк:
// ждёт человека → ошибка/стоит → остальные по времени. Текст строки собирает фронт по
// stage/stepRef/lane; у эпика, ждущего человека, stage = 'feature'.
export type FeatureBriefActiveState = 'working' | 'review' | 'waiting_you' | 'error' | 'held';

export interface FeatureBriefActive {
  taskId: string;
  stage: string;
  stepRef: string | null;
  lane: string | null;
  personaId: string | null;
  state: FeatureBriefActiveState;
  since: string;
  // waiting_you — причина ожидания, error — причина остановки.
  reason: string | null;
}

// «Нужно от тебя» (FS-E4, бэк FeatureBrief.BriefAsk, FeatureBrief.cs:148): одна фраза
// с источником тревоги. source — вид тревоги как есть (FeatureAttention.kind: wait | merge |
// stopped); since/personaId/sessionId — поля тревоги как есть. Бэковые DateTime?/string?
// сериализуют null-ом — `string | null` по образцу FeatureAttention (nullable-терпимость).
export interface FeatureAsk {
  text: string;
  source: 'wait' | 'merge' | 'stopped';
  since?: string | null;
  personaId?: string | null;
  sessionId?: string | null;
}

// «Срок» (FS-V2, бэк FeatureBrief.BriefEta, FeatureBrief.cs:162, EtaOf :621): ОДИН срок вместо
// выбора карточки между note.estimate и estimate: выбор источника делает бэк (note → history),
// карточка не выбирает сама. minutes есть всегда (eta null ⇔ числа нет — «одного срока» без
// числа не бывает); endsAt — дата только от оценки оркестратора, у истории даты нет никогда.
// FS-T2 (решение Андрея 11.11, карточка 47a8f163): clockStopped='stopped' — часы стоят из-за
// остановки, дата остаётся прежней оценкой (карточка выводит подпись «оценка до остановки»);
// 'wait' — часы стоят, пока ждём человека: дату бэк гасит (FeatureBrief.cs:642), карточка
// вместо даты выводит жёлтую подпись «часы стоят, пока ждём тебя».
export interface FeatureEta {
  minutes: number;
  endsAt?: string | null;
  source: 'note' | 'history';
  clockStopped?: 'wait' | 'stopped' | null;
}

// Блок «Сводка» страницы фичи: аддитивное поле `brief` ответа
// `GET /api/tasks/features/{featureId}` (в `FeaturePage` — опционально).
export interface FeatureBrief {
  kind: FeatureBriefKind;
  now: FeatureBriefNow | null;
  reason: string | null;
  done: FeatureBriefDone;
  next: FeatureBriefNext[];
  elapsedMinutes: number | null;
  // Время в очереди (R-F8): аддитивное поле контракта (бэк-шаг B8) — старых ответов оно не
  // несёт. «в очереди N» выводится ТОЛЬКО по нему: elapsedMinutes — объединение work-интервалов
  // (бэк: WorkWallMinutes), не время в очереди.
  queueWaitMinutes?: number | null;
  estimate: FeatureBriefEstimate | null;
  queue: FeatureBriefQueue | null;
  note: FeatureBriefNote | null;
  // Срок из первой оценки оркестратора после старта: «на старте обещала ≈ N» в итоге закрытой.
  initialEtaMinutes?: number | null;
  // Оценка старта по впереди стоящим фичам очереди: «старт ≈ 15:00».
  queueStartEstimate?: string | null;
  // Все активные задачи фичи; brief.now — его первая строка. Старый бэк поля не несёт.
  active?: FeatureBriefActive[];
  // Время последнего ЗАПИСАННОГО события состояния (бэк B6, дефект f2da9354); снятие
  // паузы/ожидания значение откатывает (см. ADR-031 §2). Отдельное от computedAt — момента
  // этого ответа: computedAt — «насколько свеж снимок», updatedAt — «насколько old показано».
  // Карточка читает его в строке «обновлено N назад» (briefUpdatedText). null — событий
  // состояния нет вовсе (тестовая фикстура бэка); у живой фичи заполнено.
  updatedAt?: string | null;
  // «Нужно от тебя» (FS-E4): null — тревоги нет (бэк AskOf: Attention null).
  ask?: FeatureAsk | null;
  // «Срок» (FS-V2): один срок с источником; null — ни одной оценки нет. Выбор источника
  // (note → history) делает бэк — карточка фронта не выбирает сама.
  eta?: FeatureEta | null;
  computedAt: string;
}

// Состояние страницы фичи.
//   loading  — первичный запрос в полёте (страница открыта, данных ещё нет);
//   ok       — данные есть (run + events + eventsTotal);
//   notFound — 404: фичи нет / чужая / удалена (бэк не отличает — один 404);
//   disabled — 503: подсистема Tasks выключена на сервере (ADR-014);
//   error    — прочий сбой (сеть, 5xx, таймаут).
export type FeaturePageState =
  | { status: 'loading' }
  | { status: 'ok'; page: FeaturePage }
  | { status: 'notFound' }
  | { status: 'disabled' }
  | { status: 'error' };

// Пустое состояние — стабильная ссылка, чтобы getSnapshot не плодил новые объекты.
const LOADING: FeaturePageState = { status: 'loading' };

let _state: FeaturePageState = LOADING;
// Открытая страница (fid эпика); null — страница закрыта.
let _fid: string | null = null;
// Лимит ленты событий (GET features/{fid}?eventsLimit=…): undefined → дефолт бэка
// (100), 'all' → вся лента (после «Показать все»). Сбрасывается при смене fid.
let _eventsLimit: string | undefined = undefined;
// Лента «История» раскрыта (показаны все события, не только 8): UI-состояние вкладки.
// Живёт в сторе (уровень модуля, не в компоненте): переживает уход на другую вкладку
// и возврат (локальный useState сбрасывался при перемонтировании вкладки).
let _eventsExpanded = false;
// Якорь этапа (волна 3, Ф-pl-b): клик по точке этапа на плашке чата открывает страницу
// на вкладке «Хронология», ПРОКРУЧЕННОЙ/раскрытой на этом этапе. One-shot сигнал (seq) —
// тот же приём, что focusFeatureStep в featureRuns.ts: повторный фокус на тот же этап
// даёт новую ссылку → вкладка раскрывает его заново. Не сбрасывается в setPage: страница
// монтируется ПОСЛЕ клика, и сброс в setPage стёр бы якорь до того, как вкладка прочитает.
export interface FeatureStageFocus { key: string; seq: number }
let _stageFocus: FeatureStageFocus | null = null;
let _stageFocusSeq = 0;
// Локальная ошибка догрузки: догрузка всей ленты (eventsLimit=all) упала, но страница
// остаётся с уже загруженными событиями (не роняется в error); на ленте —
// «не удалось догрузить · Повторить». Сбрасывается успешной догрузой/перезапросом/сменой fid.
let _expandError = false;
// Флаг УСПЕШНОЙ догрузки всей ленты (eventsLimit=all): true, когда лента уже полностью
// загружена (ответ пришёл), а не только «запрошено». Разводит «запрошено» (_eventsLimit='all',
// ставится ДО запроса) и «загружено»: повторное «Показать все»/«Повторить» по уже
// загруженной ленте — без нового GET (м.2, повтор после ошибки). Сбрасывается в setPage/reset.
let _eventsLoaded = false;
const _listeners = new Set<() => void>();
function emit() { _listeners.forEach(fn => fn()); }

// Дебаунс живого перезапроса: серия task_changed в окне → один перезапрос.
const REFRESH_DEBOUNCE_MS = 1500;
let _pending: ReturnType<typeof setTimeout> | null = null;
let _realtimeWired = false;

function subscribe(fn: () => void): () => void {
  _listeners.add(fn);
  return () => { _listeners.delete(fn); };
}

// Смена состояния (новый объект → новая ссылка → useSyncExternalStore видит).
function setState(s: FeaturePageState) {
  _state = s;
  emit();
}

// Первичный/live-запрос страницы. `initial` — первичный (страница открыта):
// сначала loading, чтобы скелет показался; live — не сбрасывает в loading (старые
// данные держим до прихода новых). `expand` — догрузка всей ленты (eventsLimit=all):
// при сбое страница НЕ роняется в error (данные уже загружены), а получает локальную
// ошибку на ленте (_expandError). Ответ: 200 → ok, 404 → notFound, 503 → disabled,
// прочее → error (или локальная ошибка при догрузке).
function fetchPage(fid: string, initial: boolean, signal?: AbortSignal, expand = false) {
  if (initial) { setState({ status: 'loading' }); _expandError = false; }
  void api.tasks.getFeature(fid, _eventsLimit, signal)
    .then(page => { if (_fid === fid) { _expandError = false; if (expand) _eventsLoaded = true; setState({ status: 'ok', page }); } })
    .catch((e: Error & { status?: number }) => {
      if (_fid !== fid) return; // страница сменилась/закрыта — поздний ответ не затирает
      if (e.name === 'AbortError') return; // запрос отменён (fid сменился) — не сбой, а отмена
      if (e.status === 404) setState({ status: 'notFound' });
      else if (e.status === 503) setState({ status: 'disabled' });
      else if (expand) { _expandError = true; emit(); } // догрузка упала: страница с данными, локальная ошибка
      else setState({ status: 'error' });
    });
}

// Открытие/смена страницы: fid. Эффект хука зовёт её, тесты — напрямую.
// Смена fid (открыли другую фичу / закрыли) — вкладка, лимит ленты, раскрытие и
// локальная ошибка догрузки сбрасываются к дефолту (лента снова с дефолтным лимитом
// бэка, не «all»/раскрытая предыдущей фичи).
function setPage(fid: string | null) {
  if (fid !== _fid) {
    _tab = DEFAULT_TAB;
    _mainTab = DEFAULT_MAIN_TAB;
    _eventsLimit = undefined;
    _eventsExpanded = false;
    _eventsLoaded = false;
    _expandError = false;
  }
  _fid = fid;
}

// === Вкладка страницы (волна 3, Ф1) ===
//
// Выбранная вкладка сохраняется при скрытии/возврате страницы: состояние — в этом
// сторе (уровень модуля), а не в DOM/компоненте. Страница одна на вкладку —
// одно значение; смена fid сбрасывает к дефолту («Хронология»).
export type FeaturePageTab = 'timeline' | 'plans' | 'chats' | 'tasks' | 'events' | 'stats';
const DEFAULT_TAB: FeaturePageTab = 'timeline';
let _tab: FeaturePageTab = DEFAULT_TAB;

// Счётчик вкладки «Шаги»: знаменатель трекера (stepProgress.total — тот же, что на полосе
// готовности), а не число задач. Нет агрегата прогресса (старый ответ) — число цепочек.
export function stepsTabCount(run: FeatureRun): number {
  return run.stepProgress?.total ?? run.stepChains?.length ?? 0;
}

// Внешняя точка перехода на вкладку (старые значения): перевод по таблице toMainTab.
// Раннего выхода по прошлому значению нет: пользователь мог переключить вкладку руками
// (setFeatureMainTab), и повторный переход на то же старое значение обязан её открыть.
// Лишних уведомлений нет: setFeatureMainTab ранне выходит при том же мейн-значении.
export function setFeaturePageTab(t: FeaturePageTab) {
  _tab = t;
  setFeatureMainTab(toMainTab(t));
}

// === Мейн-вкладка «Ход · Материалы · Разбор» (FS-FTABS, макет v4) ===
//
// По макету v4 (docs/mockups/feature-page-simplify-v4-clickable.md §7) страница
// живёт на трёх вкладках, и у «Разбора» сегментов нет: стор сегмента не нужен,
// якорь не храним — вкладка всегда открывается сверху.
//
// Стор живёт рядом со старым `_tab`, ничего не ломая, до FS-FP: там FeaturePage
// и FeaturePageTabs перейдут на этот стор, а старый снимется. Умолчание —
// 'progress'; сброс — там же, где у `_tab` (смена fid, __test.reset).
export type FeatureMainTab = 'progress' | 'materials' | 'review';

// Названия мейн-вкладок: ОДИН словарь.
export const FEATURE_MAIN_TAB_LABEL: Record<FeatureMainTab, string> = {
  progress: 'Ход',
  materials: 'Материалы',
  review: 'Разбор',
};

// Название мейн-вкладки (Ш12): первая вкладка называется «Ход» всегда — и у фичи с
// маршрутом, и у легаси (решение Ш12: одно имя на одно место, содержимое меняется —
// имя нет; граф процесса остаётся содержимым «Хода» у фичи с маршрутом). hasRoute
// оставлен в сигнатуре: её зовёт featureBackNav и тесты — удаление пропа изменило бы
// всех потребителей ради строки, которая больше не выбирает. Прочие имена — из словаря.
export function featureMainTabLabel(t: FeatureMainTab, hasRoute: boolean): string {
  void hasRoute;
  return FEATURE_MAIN_TAB_LABEL[t];
}

// Признак маршрута по run фичи: подтверждённый (epic.workflow) или рёбра в стадиях. ЕДИНЫЙ
// предикат для показа графа процесса (FeaturePage → FeatureStageArea) и для имени первой
// вкладки (featureMainTabLabel) — минор ревью 8910d5b6 (дефект 762b7c03): та же формула
// вторым экземпляром жила в FeatureStageArea.hasProcessGraph, и правка на одной стороне
// молча разошлась бы с именем на другой. Легаси (ни подтверждённого, ни рёбер) — false.
export function hasRouteOfRun(run: FeatureRun): boolean {
  return !!run.epic?.workflow || hasProposalGraph(run) || (run.stages ?? []).some(s => (s.after?.length ?? 0) > 0);
}

// Граф ПРЕДЛОЖЕНИЯ (F08): маршрут не подтверждён, но модель предложила шаблон и бэк отдал
// его узлы (stage.proposed) — страница рисует их фиолетовым пунктиром. {state:'none'} —
// «модель не предложила»: узлов предложения нет, это пустое состояние, а не граф.
export function hasProposalGraph(run: FeatureRun): boolean {
  const epic = run.epic;
  if (!epic || epic.workflow) return false;
  const proposal = epic.workflowProposal;
  if (!proposal || proposal.state === 'none') return false;
  return (run.stages ?? []).length > 0;
}

// Признак маршрута ОТКРЫТОЙ страницы фичи: тонкая обёртка «открытая страница + её run» —
// по нему страница именует первую вкладку (featureMainTabLabel), тем же именем канал
// возврата (featureBackNav) записывает вкладку в момент перехода. false — страница не
// открыта, данных нет, страница другой фичи.
export function featureHasRoute(featureId: string): boolean {
  if (_fid !== featureId || _state.status !== 'ok') return false;
  return hasRouteOfRun(_state.page.run);
}

// Перевод старых значений в новые — строго по таблице FS-FTABS:
// timeline/tasks → progress, plans → materials, chats/events/stats → review.
// Полного покрытия union — нет: новая вкладка FeaturePageTab без строки здесь
// не соберётся (tsc), перевод не «провалится» молча.
export function toMainTab(t: FeaturePageTab): FeatureMainTab {
  switch (t) {
    case 'timeline':
    case 'tasks':
      return 'progress';
    case 'plans':
      return 'materials';
    case 'chats':
    case 'events':
    case 'stats':
      return 'review';
  }
}

const DEFAULT_MAIN_TAB: FeatureMainTab = 'progress';
let _mainTab: FeatureMainTab = DEFAULT_MAIN_TAB;

// Текущая мейн-вкладка без подписки.
export function getFeatureMainTab(): FeatureMainTab {
  return _mainTab;
}

// Установить мейн-вкладку (no-op при том же значении — подписчики уведомляются
// только при реальной смене, как setFeaturePageTab).
export function setFeatureMainTab(t: FeatureMainTab) {
  if (_mainTab === t) return;
  _mainTab = t;
  emit();
}

// Хук: мейн-вкладка страницы (тот же стор, что и данные).
export function useFeatureMainTab(): FeatureMainTab {
  return useSyncExternalStore(
    subscribe,
    () => _mainTab,
    () => _mainTab,
  );
}

// Якорь этапа (Ф-pl-b): поставить one-shot сигнал «раскрыть этап key на Хронологии».
// `seq` — монотонный счётчик: повторный клик по тому же этапу всё равно даёт новую ссылку.
export function focusFeatureStage(key: string) {
  if (!key) return;
  _stageFocusSeq += 1;
  _stageFocus = { key, seq: _stageFocusSeq };
  emit();
}

// Хук: текущий one-shot якорь этапа (null, пока сигнала не было).
export function useFeatureStageFocus(): FeatureStageFocus | null {
  return useSyncExternalStore(
    subscribe,
    () => _stageFocus,
    () => _stageFocus,
  );
}

// Сброс якоря ПОСЛЕ прочтения (M4): вкладка «Хронология» применила его (раскрыла/
// прокрутила этап) — якорь гаснет. Иначе повторный монтаж вкладки (смена вкладки и
// возврат, смена фичи) перечитал бы СТАРЫЙ якорь и раскрыла бы старый этап, хотя
// последнее открытие было БЕЗ stage.
export function clearFeatureStageFocus() {
  if (!_stageFocus) return;
  _stageFocus = null;
  emit();
}

// === Фокус перехода «чат ⇄ страница фичи» (Ф2/Д4) ===
// «Enter или тап сразу открывают страницу; фокус переходит на её заголовок, «Назад»
// возвращает фокус на исходную ссылку». Оба направления — one-shot сигналы того же
// стора страницы: их ставит тот, кто исполняет переход, и гасит тот, кто применил.
// Прочитанность — по seq (тот же паттерн, что якорь этапа): повторный переход даёт
// новый сигнал, старый не перечитывается.

let _titleFocusSeq = 0;
let _titleFocus: { seq: number } | null = null;

// Открыли страницу из чата (fromChat): фокус на её заголовке при монтировании.
export function requestFeatureTitleFocus() {
  _titleFocusSeq += 1;
  _titleFocus = { seq: _titleFocusSeq };
  emit();
}
export function useFeatureTitleFocus(): { seq: number } | null {
  return useSyncExternalStore(
    subscribe,
    () => _titleFocus,
    () => _titleFocus,
  );
}
export function clearFeatureTitleFocus() {
  if (!_titleFocus) return;
  _titleFocus = null;
  emit();
}

let _linkFocusSeq = 0;
let _linkFocus: { chatId: string; seq: number } | null = null;

// Вернулись со страницы к чату: фокус на исходной ссылке этого чата.
export function requestFeatureLinkFocus(chatId: string) {
  if (!chatId) return;
  _linkFocusSeq += 1;
  _linkFocus = { chatId, seq: _linkFocusSeq };
  emit();
}
export function useFeatureLinkFocus(): { chatId: string; seq: number } | null {
  return useSyncExternalStore(
    subscribe,
    () => _linkFocus,
    () => _linkFocus,
  );
}
export function clearFeatureLinkFocus() {
  if (!_linkFocus) return;
  _linkFocus = null;
  emit();
}

// Живой перезапрос по task_changed: дебаунс 1,5 с. Если перезапрос уже в очереди —
// новый событие не плодит (серия → один запрос).
function scheduleRefresh(fid: string) {
  if (_pending) return;
  _pending = setTimeout(() => {
    _pending = null;
    fetchPage(fid, false);
  }, REFRESH_DEBOUNCE_MS);
}

// Свой ли это событие: задача фичи (featureId === fid) или сам эпик (id === fid).
// Удаление (action=deleted) игнорируем, как в featureRuns.ts: агрегат фичи не зависит
// от жизни отдельной задачи, а 404 «фичу удалили» первичный запрос уже обработал.
function isOwnEvent(msg: ServerMessage, fid: string): boolean {
  if (msg.type !== 'task_changed' || msg.action === 'deleted') return false;
  const t = msg.task;
  return t.featureId === fid || t.id === fid;
}

// Обработчик task_changed: страница закрыта — событие проигнорировано.
function handleTaskChanged(msg: ServerMessage) {
  if (!_fid) return;
  if (!isOwnEvent(msg, _fid)) return;
  scheduleRefresh(_fid);
}

// Подписка на task_changed (тот же канал, что в lib/tasks.ts) — один раз.
function wireRealtime() {
  if (_realtimeWired) return;
  _realtimeWired = true;
  onMessage(handleTaskChanged);
}

// Повторный запрос (кнопка «Повторить» в состоянии ошибки, макет §5.7): сброс в
// loading + новый первичный запрос. Публичный шов (не __test) — UI его зовёт.
// Действует, только пока страница открыта (_fid === fid): закрытая страница не
// перезапрашивается (как и live-события).
export function refetchFeaturePage(fid: string) {
  if (_fid !== fid) return;
  fetchPage(fid, true);
}

// «Показать все» (вкладка «История»): догрузить ВСЮ ленту (eventsLimit=all). Бэк
// по умолчанию режет ленту до 100 (eventsLimit), а eventsTotal — общее число до
// обрезки; без догрузки «Показать все · 1000» раскрывало бы только 100. После
// раскрытия лимит остаётся 'all' — live-перезапросы тоже тянут всю ленту (иначе
// лента «схлопнулась бы» обратно к 100 на следующем task_changed). Не сбрасывает в
// loading (initial=false): старые данные держим до прихода новых, без мигания.
// Кэш (м.2): лента уже догружена (УСПЕШНО, _eventsLoaded) — повторное раскрытие/повтор
// без запроса (не плодим лишний GET всей ленты). «Запрошено» (_eventsLimit='all', ставится
// ДО запроса) ≠ «загружено»: после упавшей догрузки _eventsLoaded=false → «Повторить»
// уходит в новый GET. Действует, только пока страница открыта.
export function expandFeaturePageEvents(fid: string) {
  if (_fid !== fid) return;
  if (_eventsLoaded) {
    // Уже догружено: повторное раскрытие/повтор — только UI (раскрыть + снять локальную
    // ошибку), без нового GET.
    _eventsExpanded = true;
    _expandError = false;
    emit();
    return;
  }
  _eventsLimit = 'all';
  _eventsExpanded = true;
  _expandError = false;
  emit();
  fetchPage(fid, false, undefined, true);
}

// «Свернуть» (вкладка «История»): обратно к 8 последним. Данные (лента) не меняются —
// меняется только видимое раскрытие (UI-состояние в сторе, переживает смену вкладки).
export function collapseFeaturePageEvents(fid: string) {
  if (_fid !== fid || !_eventsExpanded) return;
  _eventsExpanded = false;
  emit();
}

// Хуки UI-состояния вкладки «История» (тот же стор, что и данные): раскрытие ленты
// (показаны все события, не только 8) и локальная ошибка догрузки.
export function useFeaturePageEventsExpanded(): boolean {
  return useSyncExternalStore(subscribe, () => _eventsExpanded, () => _eventsExpanded);
}
export function useFeaturePageExpandError(): boolean {
  return useSyncExternalStore(subscribe, () => _expandError, () => _expandError);
}

// Хук: данные страницы фичи.
//   `fid` — id эпика; null — страница закрыта (сброс в loading, запрос не идёт).
// Один первичный запрос на открытие/смену fid; live-перезапрос по task_changed (дебаунс).
export function useFeaturePage(fid: string | null): FeaturePageState {
  const state = useSyncExternalStore(
    subscribe,
    () => _state,
    () => _state,
  );
  useEffect(() => {
    wireRealtime();
    if (!fid) {
      // Страница закрыта: сбрасываем fid (live-события больше не наши) и в loading.
      setPage(null);
      if (_pending) { clearTimeout(_pending); _pending = null; }
      setState(LOADING);
      return;
    }
    setPage(fid);
    // Первичный запрос: один, пока страница открыта. AbortController отменяет в-полёте
    // запрос при быстрой смене fid (не плодим параллельных GET); cancel-метка _fid не
    // даёт позднему ответу (fid сменился/страница закрыта) затереть свежий срез.
    const controller = new AbortController();
    fetchPage(fid, true, controller.signal);
    return () => {
      if (_pending) { clearTimeout(_pending); _pending = null; }
      controller.abort();
    };
  }, [fid]);
  return state;
}

// Тестовые швы (не публичное API): сброс стора + прямой доступ к внутреннему состоянию.
export const __test = {
  reset() {
    _state = LOADING;
    _fid = null;
    _pending = null;
    _tab = DEFAULT_TAB;
    _mainTab = DEFAULT_MAIN_TAB;
    _eventsLimit = undefined;
    _eventsExpanded = false;
    _eventsLoaded = false;
    _expandError = false;
    _stageFocus = null;
    _stageFocusSeq = 0;
    _titleFocus = null;
    _titleFocusSeq = 0;
    _linkFocus = null;
    _linkFocusSeq = 0;
    _listeners.clear();
    _realtimeWired = false;
  },
  focusFeatureStage,
  clearFeatureStageFocus,
  stageFocus: () => _stageFocus,
  requestFeatureTitleFocus,
  clearFeatureTitleFocus,
  titleFocus: () => _titleFocus,
  requestFeatureLinkFocus,
  clearFeatureLinkFocus,
  linkFocus: () => _linkFocus,
  // Выбранная вкладка (M4: клик по точке ставит 'timeline' явно).
  tab: () => _tab,
  // Мейн-вкладка (FS-FTABS) и подписка на emit — для счётчика уведомлений в тестах.
  mainTab: () => _mainTab,
  subscribe,
  setState,
  state: () => _state,
  fid: () => _fid,
  setFid: (f: string | null) => { _fid = f; },
  setPage,
  handleTaskChanged,
  isOwnEvent,
  pending: () => _pending !== null,
  scheduleRefresh,
  fetchPage,
  // Текущий лимит ленты (undefined → дефолт бэка, 'all' → вся лента).
  eventsLimit: () => _eventsLimit,
  // Успешно догружена ли вся лента (true → повторное раскрытие/повтор без GET).
  eventsLoaded: () => _eventsLoaded,
  expandFeaturePageEvents,
  collapseFeaturePageEvents,
  // Раскрытие ленты (все события, не только 8) и локальная ошибка догрузки.
  eventsExpanded: () => _eventsExpanded,
  setEventsExpanded: (v: boolean) => { _eventsExpanded = v; },
  expandError: () => _expandError,
  setExpandError: (v: boolean) => { _expandError = v; },
};
