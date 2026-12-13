// Блок подтверждения маршрута фичи (feature-workflows, C2; разрез docs/research/
// ai-fabrika-workflow-cut-2026-11.md §4–§5): показывает предложение модели (шаблон и
// обоснование), даёт сменить шаблон и снять необязательные этапы, «Подтвердить маршрут»
// → confirmWorkflow, «Подобрать маршрут» → recommendWorkflow (обе ручки из
// features/workflowTemplates/api.ts). Подтверждает только человек (И7): свой ответ confirm —
// записанный сервером маршрут с новой версией — блок применяет себе сразу (Ф-2.15), своего
// refetch эпика здесь нет. Дальше настоящее состояние эпика приходит штатным task_changed и
// заменяет собой этот ответ (сброс applied).
//
// Состояние (выбор шаблона, снятие этапов, локальное предложение) привязано к featureId:
// при смене фичи оно сбрасывается, идущий «Подобрать» прерывается AbortSignal, а его ответ
// всё равно не применился бы (applyRecommend в модели). Двойной клик любой кнопки — один
// запрос: ref-guard синхронный, state busy догорает до ответа. Ошибка — текст в блоке
// (role=alert), необработанных rejection нет.
//
// B3 (разрез 6c51a42a, F1): ответ «Подобрать» — состояние эпика на момент вызова {proposal,
// confirmed}: авто-выбор model/default применяется сразу, без ожидания task_changed. Источник
// маршрута (human/model/default) и его текст — в строке подтверждённого и в «Почему так»
// (default — детерминированное объяснение, без rationale предложения). Конкурентность:
// ручной confirm и новый «Подобрать» поднимают поколение запроса (genRef) — поздний ответ
// старого поколения не меняет человеческий маршрут.
//
// Этапы рисует WorkflowLadder (F02): колонки, снятие кликом по чипу, имена и линии — там.
// Тон карточки по состоянию (F03): предложение модели — planLight, подтверждённый — bgWhite,
// прочее (нет предложения, «Подбираем») — bgSelected; тревожные строки — токены Notice.
// Состояния: «предлагает» (тег «ждёт вас» только при needsHuman), «правит человек» (тег
// «сменили вы», вместо обоснования пометка), «подтверждено» (✓ маршрут / авто, «Почему так»),
// «Подбираем» (идущий recommend) и «Модель не предложила маршрут» (proposal.state='none').
// «Шаблон изменился» (F04): янтарная карточка — лестница v2 (readonly, новые этапы с зелёной рамкой),
// «Обновить маршрут до vN» (confirm с прежним skipped из confirmed) и «Оставить vN» (keep-version).
// Мобила 360: кнопки полной шириной, тач-цели ≥40.
// Встраивание в шапку страницы фичи и мини-граф — вне этого шага (C3b / хвосты).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Info } from 'lucide-react';
import { C, FONT, FS, R, SP, TB } from '../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../ui/icons';
import { markdownToPlain } from '../../lib/markdownPlain';
import { Badge, Button, Select, Toggle } from '../../components/ui';
import { WorkflowLadder } from './WorkflowLadder';
import { WorkflowRouteSheet } from './WorkflowRouteSheet';
import { STAGE_ROLE_LABEL } from '../../features/workflowTemplates/WorkflowStageRow';
import { workflowTemplatesApi } from '../../features/workflowTemplates/api';
import { normalizeStages } from '../../features/workflowTemplates/workflowGraphModel';
import { refetchFeaturePage } from '../../lib/featurePage';
import {
  applyConfirmed, applyRecommend, confirmBodyOf, confirmedLineText, confirmedRationaleOf,
  confirmationSourceOf, defaultExplainText, doubtReasonText, gateStagesOf, gatesDiff, isAutoSelection,
  initialRemovedIds, newStageIds, pickInitialTemplate, rationaleByText, routeBlockState, shownConfirmed,
  stageReasonLines, templateUpdateText, toggleGate, updateExplainText,
  type ConfirmedRoute, type RecommendAnswer, type RequestRef, type StageGateChoice,
} from './FeatureWorkflowConfirmModel';
import { FeatureRouteAgent } from './FeatureRouteAgent';
import type { WorkflowChangeRequest, WorkflowProposal, WorkflowStage, WorkflowTemplateEntry, WorkflowTemplateScope } from '../../features/workflowTemplates/types';

export interface FeatureWorkflowConfirmProps {
  // id эпика: ключ состояния и обеих ручек. Смена — выбор сбрасывается.
  featureId: string;
  // Область каталога шаблонов: нет — глобальная, есть — глобальная + проектная.
  projectId?: string;
  // epic.workflowProposal как есть (null/нет — предложения нет: предлагает человек).
  proposal?: WorkflowProposal | null;
  // epic.workflow как есть (null/нет — маршрут не подтверждён).
  confirmed?: ConfirmedRoute | null;
  isMobile: boolean;
  // Тихий режим (шапка страницы фичи, C3b): блок рисуется, только когда от человека что-то
  // нужно — есть предложение без подтверждения или «шаблон изменился». Подтверждённый маршрут
  // без перемен не занимает места. Каталог шаблонов тот же один запрос, что и без флага.
  quiet?: boolean;
  // epic.routeRequired: фича в режиме маршрута. Без предложения и подтверждения блок
  // всё равно виден — состояние «предложения нет» (M5).
  routeRequired?: boolean | null;
  // Мобильный вид (F05): шапка страницы запросила открыть шторку («Подтвердить» из области
  // этапа). Работает при isMobile && quiet; иначе игнорируется.
  sheetOpenRequest?: boolean;
  // Шторку закрыли — страница снимает свой флаг запроса (R-F05). Пока флаг не снят, он
  // остаётся true, и повторное «Подтвердить» не открывает шторку снова (мёртвая кнопка).
  onSheetClosed?: () => void;
  // Pending-заявка агентской смены (эпик.workflowChangeRequest, M6): ждёт решения человека —
  // в тихом режиме блок рисуется, не сворачиваясь в строку.
  pendingRequest?: WorkflowChangeRequest | null;
}

interface SelectedKey { id: string; scope: WorkflowTemplateScope }

const errText = (e: unknown): string =>
  e instanceof Error && e.message ? e.message : 'Не получилось, попробуйте ещё раз';

// Ф-2.42 (замечание человека): строка объяснения — только в состоянии предложения (тон
// plan), текст по состоянию: в «сменили вы» про выбор человека, иначе противоречит бейджу.
// В карточке — только смысл цвета: про запуск исполнителей уже сказано в подписи под
// кнопкой, вторая фраза была дублем. В шторке про цвет не говорится (она нейтральная,
// фиолетовый — в шапке, из которой в неё приходят), а про невыполнение — да: там дубля нет.
const PLAN_HINT_MODEL = 'Фиолетовый цвет означает: это предложение модели.';
const PLAN_HINT_EDITED = 'Фиолетовый цвет означает: ваш выбор шаблона.';
const SHEET_HINT_MODEL = 'Это предложение модели. Пока маршрут не подтверждён, предложенные этапы не выполняются.';
const SHEET_HINT_EDITED = 'Это ваш выбор шаблона. Пока маршрут не подтверждён, предложенные этапы не выполняются.';

// 409 route_gates_frozen (F-A2): маршрут уже подтверждён (например, автоподтверждением
// между открытием диалога и записью). Фолбэк — когда сервер не прислал message.
const GATES_FROZEN_FALLBACK = 'Маршрут уже подтверждён — показ и согласование меняются только до подтверждения.';

export function FeatureWorkflowConfirm({
  featureId, projectId, proposal, confirmed: confirmedState, isMobile, quiet, routeRequired, sheetOpenRequest, onSheetClosed, pendingRequest,
}: FeatureWorkflowConfirmProps): React.ReactElement {
  const [entries, setEntries] = useState<WorkflowTemplateEntry[] | null>(null);
  const [selKey, setSelKey] = useState<SelectedKey | null>(null);
  // null — человек ничего не трогал: снятие берётся из предложения модели.
  const [removedTouched, setRemovedTouched] = useState<string[] | null>(null);
  // Гейты «Результаты этапов» (F-A2): действительные значения show/approval по тронутым
  // этапам. null — человек тумблеры не трогал: в тело confirm поле gates не кладётся.
  // Сбрасывается там же, где removedTouched (смена фичи, смена шаблона человеком);
  // ответ подбора его не трогает — поздний recommend не отменяет выбор человека.
  const [gatesTouched, setGatesTouched] = useState<Record<string, StageGateChoice> | null>(null);
  const [localProposal, setLocalProposal] = useState<WorkflowProposal | null>(null);
  // Ответ собственного подтверждения (Ф-2.15): записанный сервером маршрут — им блок и
  // показывает, пока настоящее состояние эпика не пришло штатным task_changed.
  const [applied, setApplied] = useState<ConfirmedRoute | null>(null);
  const [busyConfirm, setBusyConfirm] = useState(false);
  const [busyRecommend, setBusyRecommend] = useState(false);
  const [busyKeep, setBusyKeep] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  // Тихий режим: подтверждённый маршрут свёрнут в строку, «Сменить» разворачивает блок.
  const [expanded, setExpanded] = useState(false);
  // «Почему так» у подтверждённого маршрута: раскрытое обоснование под строкой.
  const [whyOpen, setWhyOpen] = useState(false);
  // «Выбрать вручную» в состоянии «Подбираем»: показать Select, не дожидаясь ответа модели.
  const [manual, setManual] = useState(false);
  // Мобила (F05): шторка «Маршрут фичи» и раскрытое по ⓘ обоснование в ней.
  const [sheetOpen, setSheetOpen] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);

  const featureIdRef = useRef(featureId);
  // ref-guard, а не state: state обновился бы только со следующим рендером, а двойной
  // клик приходит двумя обработчиками за один (тот же приём, что busyRef в редакторе).
  const confirmBusyRef = useRef(false);
  const recommendBusyRef = useRef(false);
  const keepBusyRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  // Поколение запросов (B3): любое действие, меняющее маршрут (ручной confirm, новый «Подобрать»,
  // смена фичи), поднимает его — поздний ответ старого поколения не применяется, даже если он
  // содержит confirmed (авто-выбор model/default). Тот же приём, что generation в createFlagsRefresher.
  const genRef = useRef(0);
  const currentRef = (): RequestRef => ({ featureId: featureIdRef.current, generation: genRef.current });
  // Признак «пришло настоящее состояние эпика»: ответ своего подтверждения держится только
  // до него (ссылка props меняется на каждом refetch — тот же приём, что featureIdRef).
  const confirmedRef = useRef(confirmedState);

  // Смена фичи — синхронный сброс до рендера: выбор, снятие и локальное предложение
  // принадлежат одной фиче; идущий recommend прерывается (его ответ всё равно не применился бы).
  if (featureIdRef.current !== featureId) {
    featureIdRef.current = featureId;
    genRef.current++;
    setSelKey(null);
    setRemovedTouched(null);
    setGatesTouched(null);
    setLocalProposal(null);
    setApplied(null);
    setErrorText(null);
    setExpanded(false);
    setWhyOpen(false);
    setManual(false);
    setSheetOpen(false);
    setInfoOpen(false);
    confirmedRef.current = confirmedState;
    abortRef.current?.abort();
  }
  // Пришёл новый confirmed эпика (refetch по task_changed) — свой ответ больше не нужен:
  // истина уже в состоянии, держаться поверх него он не должен.
  if (confirmedRef.current !== confirmedState) {
    confirmedRef.current = confirmedState;
    setApplied(null);
  }
  // Подтверждённый маршрут, с которым работает весь блок: состояние эпика или ответ своего
  // подтверждения этой же фичи (Ф-2.15: версия читается сразу, а не через полторы секунды
  // дебаунса и сети).
  const confirmed = shownConfirmed(confirmedState ?? null, applied);
  // Шторка открывается по ЗАПРОСУ страницы (уровень флага). Флаг снимает сама страница
  // в onSheetClosed (R-F05): пока он не снят, он остаётся true, и повторное «Подтвердить»
  // не открывает шторку снова (мёртвая кнопка).
  useEffect(() => { if (sheetOpenRequest) setSheetOpen(true); }, [sheetOpenRequest]);

  const load = useCallback(() => workflowTemplatesApi.listTemplates(projectId), [projectId]);
  useEffect(() => {
    let cancelled = false;
    setEntries(null);
    load()
      .then(r => { if (!cancelled) setEntries(r); })
      .catch(e => { if (!cancelled) { setEntries([]); setErrorText(errText(e)); } });
    return () => { cancelled = true; };
  }, [load]);

  // Уход с экрана: висящий recommend (модель ждёт десятки секунд) не должен доживать здесь.
  useEffect(() => () => { abortRef.current?.abort(); }, []);

  // {state:'none'} — «модель не предложила маршрут»: шаблона в нём нет, предложением оно не считается.
  const rawProposal = localProposal ?? proposal ?? null;
  const shownProposal = rawProposal && rawProposal.state !== 'none' ? rawProposal : null;
  const selectedEntry = useMemo(() => {
    if (!entries) return null;
    if (selKey) return entries.find(e => e.template?.id === selKey.id && e.scope === selKey.scope) ?? null;
    return pickInitialTemplate(entries, shownProposal, confirmed ?? null);
  }, [entries, selKey, shownProposal, confirmed]);

  const removedIds = useMemo(
    () => (selectedEntry ? removedTouched ?? initialRemovedIds(selectedEntry.template, shownProposal, confirmed) : []),
    [selectedEntry, removedTouched, shownProposal, confirmed],
  );
  const removedSet = useMemo(() => new Set(removedIds), [removedIds]);

  const toggleRemoved = (id: string) => {
    setRemovedTouched(removedSet.has(id) ? removedIds.filter(x => x !== id) : [...removedIds, id]);
  };

  // «Результаты этапов» (F-A2): этапы, у которых шаблон задал ОБА поля show/approval
  // и которые не сняты. Нет ни одного — блока нет (v1-шаблоны и старый сервер гейтов
  // не показывают: оверрайда не над чем).
  const gateStages = useMemo(
    () => (selectedEntry ? gateStagesOf(selectedEntry.template, removedIds) : []),
    [selectedEntry, removedIds],
  );
  // Клик тумблера: действительные значения этапа (шаблон, наложенный выбором человека)
  // → toggleGate с замком → новая карта в gatesTouched.
  const onToggleGate = (stage: WorkflowStage, field: 'show' | 'approval', value: boolean) => {
    const base: Record<string, StageGateChoice> = {};
    for (const s of gateStages) {
      base[s.id ?? ''] = gatesTouched?.[s.id ?? ''] ?? { show: s.show === true, approval: s.approval === true };
    }
    setGatesTouched(toggleGate(base, stage.id ?? '', field, value));
  };

  // Причины рекомендателя по optional-этапам (S-RC): источник — stageReasons предложения
  // (в состоянии предложения) или подтверждённого маршрута (сервер несёт их из предложения);
  // «что предлагала модель» — skipped того же источника. Оверрайд человека (снял/вернул
  // этап относительно предложения) приоритетнее причины модели — строка показывает и то и другое.
  // Нет stageReasons (null или поля нет) — строк нет вовсе.
  const reasonSource = confirmed
    ? { reasons: confirmed.stageReasons ?? null, skipped: confirmed.skipped ?? [] }
    : { reasons: shownProposal?.stageReasons ?? null, skipped: shownProposal?.skipped ?? [] };
  const reasonLines = stageReasonLines(
    selectedEntry?.template ?? null, reasonSource.reasons, removedIds, reasonSource.skipped,
    role => STAGE_ROLE_LABEL[role] ?? role,
  );

  const pickTemplate = (key: string) => {
    // Ключ Select — «scope:id» (один id может жить в двух областях). Смена шаблона —
    // новое начало: снятие предложений к другому шаблону не переносим.
    const sep = key.indexOf(':');
    const scope = key.slice(0, sep) as WorkflowTemplateScope;
    const id = key.slice(sep + 1);
    setSelKey({ id, scope });
    setRemovedTouched(null);
    // Смена шаблона человеком — новое начало и для гейтов: значения относятся к этапам
    // ДРУГОГО шаблона, оверрайды к нему не применяются.
    setGatesTouched(null);
  };

  // Ручное действие над маршрутом (confirm, «обновить до vN») делает идущий подбор устаревшим
  // (B3): решение человека старше, и поздний ответ подбора — в т.ч. с авто-выбранным confirmed —
  // его не перетирает. Отмена идущего запроса — заодно: он всё равно не применился бы.
  const invalidateRecommend = () => {
    genRef.current++;
    abortRef.current?.abort();
  };

  // Применить ответ подтверждения: он становится видом блока, только если относится к
  // показанной фиче и к живому действию (поздний ответ другой фичи — нет, тот же приём,
  // что applyRecommend).
  const applyConfirm = (answer: ConfirmedRoute | null, requested: RequestRef) => {
    const next = applyConfirmed(requested, currentRef(), answer);
    if (next) setApplied(next);
  };

  const onConfirm = () => {
    const entry = selectedEntry;
    if (!entry || confirmBusyRef.current) return;
    confirmBusyRef.current = true;
    setBusyConfirm(true);
    setErrorText(null);
    invalidateRecommend();
    const requested = currentRef();
    // Гейты (F-A2): только отличия выбора человека от шаблона; не трогал или без
    // отличий — undefined, и тело уходит байт в байт прежним (без поля gates).
    const gates = gatesTouched ? gatesDiff(entry.template, removedIds, gatesTouched) : undefined;
    workflowTemplatesApi
      // Успешный ответ — записанный сервером маршрут: его и показываем. Отказ — только
      // показать, состояние остаётся прежним.
      .confirmWorkflow(featureId, confirmBodyOf(entry.template, entry.scope, removedIds, gates))
      .then(r => applyConfirm(r, requested))
      .catch(e => {
        // 409 route_gates_frozen: между открытием диалога и записью маршрут подтвердили
        // (например, автоподтверждением). Гейты уже заморожены: показать текст сервера,
        // перечитать состояние эпика — и НЕ повторять запрос с гейтами автоматически.
        const err = e as Error & { status?: number; body?: { error?: string; message?: string } };
        if (err.status === 409 && err.body?.error === 'route_gates_frozen') {
          setErrorText((err.body.message ?? '').trim() || GATES_FROZEN_FALLBACK);
          refetchFeaturePage(featureId);
          return;
        }
        setErrorText(errText(e));
      })
      .finally(() => { confirmBusyRef.current = false; setBusyConfirm(false); });
  };

  // «Обновить маршрут до vN»: то же подтверждение, но с прежним снятием из confirmed.skipped
  // (confirmBodyOf отсеивает то, что в новой версии уже не съёмно), а не из предложения модели.
  // Ответ сервера несёт записанную версию — она и становится видимой сразу (Ф-2.15), карточка
  // «шаблон изменился» при новой подтверждённой версии больше не предлагается.
  const onUpdateRoute = () => {
    if (!confirmed || !confirmedTemplate || confirmBusyRef.current) return;
    confirmBusyRef.current = true;
    setBusyConfirm(true);
    setErrorText(null);
    // Ручное подтверждение новой версии — тоже действие над маршрутом (B3): идущий подбор
    // устаревает так же, как при обычном confirm.
    invalidateRecommend();
    const requested = currentRef();
    workflowTemplatesApi
      .confirmWorkflow(featureId, confirmBodyOf(confirmedTemplate, confirmed.scope, confirmed.skipped ?? []))
      .then(r => applyConfirm(r, requested))
      .catch(e => setErrorText(errText(e)))
      .finally(() => { confirmBusyRef.current = false; setBusyConfirm(false); });
  };

  // «Оставить vN»: маршрут не меняется, предупреждение закрывается до следующей версии шаблона.
  const onKeepVersion = () => {
    if (!confirmedTemplate || keepBusyRef.current) return;
    keepBusyRef.current = true;
    setBusyKeep(true);
    setErrorText(null);
    workflowTemplatesApi
      .keepVersion(featureId, confirmedTemplate.version)
      .catch(e => setErrorText(errText(e)))
      .finally(() => { keepBusyRef.current = false; setBusyKeep(false); });
  };

  const onRecommend = () => {
    if (recommendBusyRef.current) return;
    // Фича и поколение на момент запроса: ответ сверяется с ними (applyRecommend), а не с
    // текущими пропами — смена фичи или ручной confirm во время ожидания не принимает
    // устаревший ответ. Новый «Подобрать» — новое поколение: ответ предыдущего подбора
    // (если он ещё в полёте) не доезжает поверх нового.
    invalidateRecommend();
    const requested = currentRef();
    const ac = new AbortController();
    abortRef.current = ac;
    recommendBusyRef.current = true;
    setBusyRecommend(true);
    setErrorText(null);
    workflowTemplatesApi
      .recommendWorkflow(requested.featureId, ac.signal)
      .then((answer: RecommendAnswer) => {
        const applied = applyRecommend(requested, currentRef(), answer);
        if (!applied) return;
        // B3: при включённой оси подбор может закончиться записанным маршрутом (авто-выбор
        // model/default) — применяем его сразу, блок не ждёт штатный task_changed.
        // Иначе — предложение (или его отсутствие): свой выбор шаблона/снятия человека не
        // переживает чужой подбор, ручка пишет предложение, а не маршрут.
        setApplied(applied.confirmed);
        setLocalProposal(applied.confirmed ? null : applied.proposal);
        setSelKey(null);
        setRemovedTouched(null);
      })
      .catch(e => {
        // Отмена нашим же AbortController — не отказ и не ошибка: человек ушёл с экрана.
        if (e instanceof Error && e.name === 'AbortError') return;
        setErrorText(errText(e));
      })
      .finally(() => {
        recommendBusyRef.current = false;
        setBusyRecommend(false);
        abortRef.current = null;
      });
  };

  const loading = entries === null;
  // Предложенного/подтверждённого шаблона нет в каталоге (например, удалён): сказать прямо,
  // человек выбирает другой — «удалённый шаблон не ломает идущие фичи» (§4).
  const missingTemplate = !loading && !selectedEntry && (!!shownProposal || !!confirmed);
  // Строка «шаблон изменился» — только про правку ПОДТВЁЖДЁННОГО шаблона (§4): ищем в
  // каталоге его (по id+scope), а не выбранный в Select. Выбор другого шаблона — смена
  // выбора, не правка маршрута (ложной строки нет); правка подтверждённого шаблона при
  // выбранном другом — истинный сигнал не теряется.
  const confirmedTemplate = useMemo(() => {
    if (!entries || !confirmed) return null;
    return entries.find(e => e.template?.id === confirmed.templateId && e.scope === confirmed.scope)?.template ?? null;
  }, [entries, confirmed]);
  const updateText = templateUpdateText(confirmed ?? null, confirmedTemplate);
  const canConfirm = !!selectedEntry && !busyConfirm;
  // Тихий режим: нужен ответ человека (предложение ждёт подтверждения, подобрали новое) или
  // шаблон подтверждённого маршрута изменился; ошибка и идущий запрос блок не прячут.
  const blockState = routeBlockState(routeRequired, rawProposal, confirmed ?? null);
  const actionable = (!!shownProposal && !confirmed) || !!localProposal || !!updateText
    // М6: заявка агентской смены ждёт решения человека — блок не сворачивается в строку.
    || (pendingRequest?.state ?? '').trim() === 'pending'
    || blockState === 'none' || !!errorText || busyConfirm || busyRecommend || busyKeep;
  // Пока каталог не загружен, имя шаблона неизвестно: строку не рисуем, иначе она мигнёт id → имя.
  const lineReady = !!confirmed && !loading;
  const lineText = lineReady ? confirmedLineText(confirmed!, confirmedTemplate) : null;

  // Обоснование подтверждённого (B3): model/human — rationale предложения (сервер его не
  // стирает); default — детерминированный текст, rationale сомнительного ответа не показывается.
  // Видно только по «Почему так».
  const confirmedSource = confirmed ? confirmationSourceOf(confirmed) : null;
  const confirmedRationale = confirmed ? confirmedRationaleOf(confirmed, proposal ?? null) : '';
  const confirmedModel = confirmedSource === 'default' ? null : proposal?.model ?? null;
  const confirmedProposedAt = confirmed?.proposedAt ?? proposal?.proposedAt ?? null;

  // Строка подтверждённого: тег, сводка, кто подтвердил, «Почему так» (R25–R27). Один вид для
  // тихой строки и раскрытого блока.
  const confirmedRow = (withChange: boolean) => (
    <div data-testid="feature-workflow-confirm-confirmed" style={{ display: 'flex', flexDirection: 'column', gap: SP.xs }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap' }}>
        <Badge tone="success" size="xs" icon={<Check size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}>маршрут</Badge>
        {isAutoSelection(confirmed!) && <Badge tone="plan" size="xs">авто</Badge>}
        <span data-testid="feature-workflow-confirm-line" style={{ fontSize: FS.sm, color: C.textSecondary, minWidth: 0 }}>
          {confirmedLineText(confirmed!, confirmedTemplate)}
        </span>
        <span style={{ flex: 1 }} />
        <Button
          variant="ghost" size={isMobile ? 'sm' : 'xs'} dataTestId="feature-workflow-confirm-why"
          ariaExpanded={whyOpen} style={isMobile ? { minHeight: TB.iconHitMobile } : undefined}
          onClick={() => setWhyOpen(v => !v)}
        >
          Почему так
        </Button>
        {withChange && (
          <Button variant="ghost" size={isMobile ? 'sm' : 'xs'} style={isMobile ? { minHeight: TB.iconHitMobile } : undefined} dataTestId="feature-workflow-confirm-change" onClick={() => setExpanded(true)}>
            Сменить
          </Button>
        )}
      </div>
      {whyOpen && (
        <div data-testid="feature-workflow-confirm-why-text">
          {confirmedSource === 'default'
            ? <div style={{ fontSize: FS.sm, color: C.textSecondary }}>{defaultExplainText()}</div>
            : confirmedRationale
              ? quote(confirmedRationale, rationaleByText(confirmedModel, confirmedProposedAt, confirmedSource === 'model' ? 'выбрано моделью' : 'подтверждено человеком'))
              : <div style={{ fontSize: FS.sm, color: C.textMuted }}>Обоснования нет: маршрут подтверждён без предложения модели.</div>}
        </div>
      )}
    </div>
  );

  // Мобильный вид шапки (F05): компактная строка вместо блока, всё остальное — в шторке.
  const sheetMode = isMobile && !!quiet;
  if (quiet && !actionable && !(sheetMode && sheetOpen)) {
    if (!confirmed || !lineText) return <></>;
    if (!expanded) {
      return (
        <div
          data-testid="feature-workflow-confirm-compact"
          style={{
            padding: `${SP.sm}px ${SP.md}px`, borderRadius: R.lg, marginBottom: SP.md,
            background: C.bgWhite, border: `1px solid ${C.borderLight}`, fontFamily: FONT.sans,
          }}
        >
          {confirmedRow(true)}
        </div>
      );
    }
  }

  const templateOptions = (entries ?? []).map(e => ({
    value: `${e.scope}:${e.template.id}`,
    label: `${e.template.name} · ${e.scope === 'project' ? 'проект' : 'глобальный'} · v${e.template.version}`,
  }));

  // Состояния блока (R2): предложение модели, пусто/«Подбираем», подтверждено. «Правит человек» —
  // предложение, у которого человек выбрал другой шаблон.
  const showProposal = !!shownProposal && !confirmed;
  const edited = showProposal && !!selKey && !!selectedEntry
    && (selectedEntry.template.id !== shownProposal!.templateId || selectedEntry.scope !== shownProposal!.scope);
  const needsHuman = showProposal && shownProposal!.needsHuman === true;
  const doubt = needsHuman ? doubtReasonText(shownProposal!.doubtReason) : null;
  // «Подбираем» и «Предложения нет» по данным различимы только идущим запросом (proposal.state
  // из B03 даёт 'none'; пока ответа нет — подбор идёт).
  const searching = busyRecommend && !showProposal && !confirmed && !manual;
  const noneState = !showProposal && !confirmed && !searching && blockState === 'none';
  const isConfirmed = !!confirmed;
  const tone = isConfirmed
    ? { bg: C.bgWhite, border: C.borderLight }
    : showProposal ? { bg: C.planLight, border: C.planBorder } : { bg: C.bgSelected, border: C.borderLight };
  // Карточка «шаблон изменился» (R28–R32): ждёт решения человека, обычный редактор под ней молчит.
  const updateCardOn = !!updateText && !!confirmed && !!confirmedTemplate;
  const showEditor = !searching && !updateCardOn && (!isConfirmed || !quiet || expanded);
  const touch = isMobile ? { minHeight: TB.iconHitMobile } : undefined;
  const updateCard = updateCardOn ? (
    <div
      data-testid="feature-workflow-confirm-update"
      role="alert"
      style={{
        display: 'flex', flexDirection: 'column', gap: SP.sm, padding: SP.md, borderRadius: R.lg,
        background: C.warningBg, border: `1px solid ${C.warning}`,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap' }}>
        <Badge tone="warning" size="xs">шаблон изменился</Badge>
        <span data-testid="feature-workflow-confirm-update-title" style={{ fontSize: FS.sm, fontWeight: 600, color: C.warningText }}>
          {`«${confirmedTemplate!.name || confirmed!.templateId}»: v${confirmed!.confirmedVersion} → v${confirmedTemplate!.version}`}
        </span>
      </div>
      <WorkflowLadder
        stages={normalizeStages(confirmedTemplate!.stages ?? [])}
        removedIds={confirmed!.skipped ?? []}
        mode="readonly"
        newIds={newStageIds(confirmed!, confirmedTemplate!)}
        isMobile={isMobile}
      />
      <div data-testid="feature-workflow-confirm-update-text" style={{ fontSize: FS.sm, color: C.textSecondary }}>
        {updateExplainText(confirmed!, confirmedTemplate!, role => STAGE_ROLE_LABEL[role] ?? role)}
      </div>
      <div style={{ display: 'flex', gap: SP.sm, flexWrap: 'wrap' }}>
        <Button
          variant="primary" size="sm" loading={busyConfirm} disabled={busyConfirm || busyKeep}
          fullWidth={isMobile} style={touch} dataTestId="feature-workflow-confirm-update-apply" onClick={onUpdateRoute}
        >
          {`Обновить маршрут до v${confirmedTemplate!.version}`}
        </Button>
        <Button
          variant="ghost" size="sm" loading={busyKeep} disabled={busyConfirm || busyKeep}
          fullWidth={isMobile} style={touch} dataTestId="feature-workflow-confirm-update-keep" onClick={onKeepVersion}
        >
          {`Оставить v${confirmed!.confirmedVersion}`}
        </Button>
      </div>
    </div>
  ) : null;
  const recommendLabel = showProposal ? 'Подобрать заново' : noneState ? 'Подобрать ещё раз' : 'Подобрать маршрут';
  const recommendBtn = (
    <Button
      variant="ghost" size={isMobile ? 'sm' : 'xs'} loading={busyRecommend}
      style={isMobile ? { minHeight: TB.iconHitMobile } : undefined}
      dataTestId="feature-workflow-confirm-recommend" onClick={onRecommend}
    >
      {recommendLabel}
    </Button>
  );

  // Строки причин по optional-этапам (S-RC): имя этапа, решение модели и — когда человек
  // снял/вернул этап — свой выбор приоритетом над причиной модели. Пусто (нет причин) — блока нет.
  const reasonBlock = reasonLines.length > 0 ? (
    <div data-testid="feature-workflow-confirm-reasons" style={{ display: 'flex', flexDirection: 'column', gap: SP.xs }}>
      <span style={{
        fontSize: FS.xs, fontWeight: 600, color: C.textMuted,
        textTransform: 'uppercase', letterSpacing: '0.05em',
      }}>
        Причины по этапам «по ситуации»
      </span>
      {reasonLines.map(l => (
        <div key={l.stageId} data-testid="feature-workflow-confirm-reason" style={{ fontSize: FS.sm, color: C.textSecondary }}>
          <b style={{ color: C.textHeading }}>{l.name}</b>
          {/* Вся строка одним выражением: фрагменты JSX рождают лишние пробелы между узлами. */}
          {l.human
            ? ` — вы: ${l.human === 'removed' ? 'снять' : 'оставить'} · модель: ${l.modelSkipped ? 'снять' : 'оставить'} — «${l.modelReason}»`
            : ` — модель: ${l.modelSkipped ? 'снять' : 'оставить'} — «${l.modelReason}»`}
        </div>
      ))}
    </div>
  ) : null;

  // «Результаты этапов» (F-A2, ADR-045 §2, макет route-confirm-reasons.html:306–335):
  // раздельные тумблеры «Показать в чате» и «Требовать согласования» у этапов
  // interview/plan/design, у которых шаблон задал оба поля. Замок: включённое
  // согласование запирает «Показать» включённым («Согласование требует показа»).
  // Только в неподтверждённом состоянии: гейты подтверждённого маршрута заморожены
  // сервером (отказ 409 route_gates_frozen), карточка обновления их не шлёт.
  const gatesBlock = !isConfirmed && !updateCardOn && gateStages.length > 0 ? (
    <div data-testid="feature-workflow-confirm-gates" style={{ display: 'flex', flexDirection: 'column', gap: SP.xs }}>
      <span style={{
        fontSize: FS.xs, fontWeight: 600, color: C.textMuted,
        textTransform: 'uppercase', letterSpacing: '0.05em',
      }}>
        Результаты этапов
      </span>
      {gateStages.map(s => {
        const id = s.id ?? '';
        const choice = gatesTouched?.[id] ?? { show: s.show === true, approval: s.approval === true };
        const name = (s.title ?? '').trim() || (STAGE_ROLE_LABEL[s.role] ?? s.role);
        return (
          <div
            key={id} data-testid="feature-workflow-confirm-gate" data-stage-id={id}
            style={{ display: 'flex', alignItems: 'center', gap: SP.md, flexWrap: 'wrap' }}
          >
            <b style={{ color: C.textHeading, fontSize: FS.sm }}>{name}</b>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: SP.xs }}>
              <Toggle
                checked={choice.show}
                disabled={choice.approval}
                isMobile={isMobile}
                ariaLabel={`Показать «${name}» в чате`}
                onChange={v => onToggleGate(s, 'show', v)}
              />
              <span style={{ fontSize: FS.sm, color: C.textSecondary }}>Показать в чате</span>
            </span>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: SP.xs }}>
              <Toggle
                checked={choice.approval}
                isMobile={isMobile}
                ariaLabel={`Требовать согласование «${name}»`}
                onChange={v => onToggleGate(s, 'approval', v)}
              />
              <span style={{ fontSize: FS.sm, color: C.textSecondary }}>Требовать согласования</span>
            </span>
            {choice.approval && (
              <span data-testid="feature-workflow-confirm-gate-lock" style={{ fontSize: FS.xs, color: C.warningText }}>
                Согласование требует показа
              </span>
            )}
          </div>
        );
      })}
    </div>
  ) : null;

  if (sheetMode) {
    // Шаблон и снятые этапы строки: предложение/выбор — из редактора, «изменился»/подтверждено — из маршрута.
    const rowTemplate = updateCardOn || isConfirmed ? confirmedTemplate : selectedEntry?.template ?? null;
    const rowRemoved = updateCardOn || isConfirmed ? confirmed?.skipped ?? [] : removedIds;
    const rowName = rowTemplate?.name
      || (updateCardOn || isConfirmed ? confirmed?.templateId : shownProposal?.templateId) || '';
    let rowCount = '';
    if (rowTemplate) {
      const all = normalizeStages(rowTemplate.stages ?? []);
      const off = new Set(rowRemoved);
      rowCount = ` · ${all.filter(x => !off.has(x.id ?? '')).length} из ${all.length} этапов`;
    }
    const rowTag = updateCardOn ? 'шаблон изменился' : noneState || searching ? 'нет маршрута' : 'ждёт вас';
    const rowText = searching ? 'Подбираем маршрут…'
      : noneState ? 'Модель не предложила маршрут'
        : `${rowName}${rowCount}`;
    // Закрытие шторки снимает и запрос страницы (onSheetClosed): иначе флаг остаётся true,
    // и повторное «Подтвердить» не открывает шторку снова (R-F05).
    const closeSheet = () => { setSheetOpen(false); setInfoOpen(false); onSheetClosed?.(); };
    // Подвал по состоянию (R36–R38): подтвердить + подобрать заново / обновить + оставить /
    // закрыть; в «Подбираем» и «нет предложения» — «Подобрать заново» (на десктопе подпись другая).
    const fb = { fullWidth: true, style: { minHeight: TB.iconHitMobile } } as const;
    const redo = (
      <Button variant="ghost" size="sm" {...fb} loading={busyRecommend} disabled={loading}
        dataTestId="feature-workflow-confirm-recommend" onClick={onRecommend}>
        Подобрать заново
      </Button>
    );
    const sheetFooter = isConfirmed && !updateCardOn ? (
      <Button variant="primary" size="sm" {...fb} dataTestId="feature-workflow-confirm-close" onClick={closeSheet}>
        Закрыть
      </Button>
    ) : updateCardOn ? (
      <>
        <Button variant="primary" size="sm" {...fb} loading={busyConfirm} disabled={busyConfirm || busyKeep}
          dataTestId="feature-workflow-confirm-update-apply" onClick={onUpdateRoute}>
          {`Обновить маршрут до v${confirmedTemplate!.version}`}
        </Button>
        <Button variant="ghost" size="sm" {...fb} loading={busyKeep} disabled={busyConfirm || busyKeep}
          dataTestId="feature-workflow-confirm-update-keep" onClick={onKeepVersion}>
          {`Оставить v${confirmed!.confirmedVersion}`}
        </Button>
      </>
    ) : searching ? redo : (
      <>
        <Button variant="primary" size="sm" {...fb} loading={busyConfirm} disabled={!canConfirm}
          dataTestId="feature-workflow-confirm-submit" onClick={onConfirm}>
          Подтвердить маршрут
        </Button>
        {redo}
      </>
    );
    const rationaleText = (confirmed ? confirmedRationale : (shownProposal?.rationale ?? '').trim()) || '';
    return (
      <>
        {(!isConfirmed || updateCardOn) && (
          <div
            data-testid="feature-workflow-confirm-mobile-row"
            style={{
              display: 'flex', alignItems: 'center', gap: SP.sm, padding: `${SP.sm}px ${SP.md}px`,
              borderRadius: R.lg, marginBottom: SP.md, fontFamily: FONT.sans, fontSize: FS.sm,
              color: C.textPrimary, background: updateCardOn ? C.warningBg : C.planLight,
              border: `1px solid ${updateCardOn ? C.warning : C.planBorder}`,
            }}
          >
            <Badge tone="warning" size="xs">{rowTag}</Badge>
            <span
              data-testid="feature-workflow-confirm-mobile-row-text"
              style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
            >
              {rowText}
            </span>
            <Button variant="primary" size="sm" style={{ minHeight: TB.iconHitMobile, flexShrink: 0 }}
              dataTestId="feature-workflow-confirm-mobile-open" onClick={() => setSheetOpen(true)}>
              Посмотреть
            </Button>
          </div>
        )}
        {sheetOpen && (
          <WorkflowRouteSheet onClose={closeSheet} footer={sheetFooter}>
            {isConfirmed && !updateCardOn && lineReady && confirmedRow(false)}
            {/* М6: смена агентом в шторке — между строкой маршрута и редактором. */}
            {isConfirmed && !updateCardOn && (
              <FeatureRouteAgent featureId={featureId} isMobile={isMobile} entries={entries} />
            )}
            {doubt && (
              <div data-testid="feature-workflow-confirm-doubt" style={{ fontSize: FS.sm, color: C.warningText }}>
                Сомневаюсь: {doubt}.
              </div>
            )}
            {searching && (
              <div data-testid="feature-workflow-confirm-searching" style={{ fontSize: FS.sm, color: C.textSecondary }}>
                Модель обычно отвечает до полуминуты: она читает название и описание фичи и выбирает из шаблонов проекта и глобальных.
              </div>
            )}
            {noneState && (
              <div data-testid="feature-workflow-confirm-none" style={{ fontSize: FS.sm, color: C.textSecondary }}>
                Подбор не ответил или ответ не прошёл проверку. Выберите шаблон сами, этапы появятся ниже.
              </div>
            )}
            {showProposal && (
              <div data-testid="feature-workflow-confirm-plan-hint" style={{ fontSize: FS.sm, color: C.textSecondary }}>
                {edited ? SHEET_HINT_EDITED : SHEET_HINT_MODEL}
              </div>
            )}
            {updateCardOn && (
              <div data-testid="feature-workflow-confirm-update-text" style={{ fontSize: FS.sm, color: C.textSecondary }}>
                <b>{`«${confirmedTemplate!.name || confirmed!.templateId}»: v${confirmed!.confirmedVersion} → v${confirmedTemplate!.version}. `}</b>
                {updateExplainText(confirmed!, confirmedTemplate!, role => STAGE_ROLE_LABEL[role] ?? role)}
              </div>
            )}
            {!searching && !isConfirmed && !updateCardOn && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xs }}>
                <span style={{ fontSize: FS.xs, color: C.textMuted }}>Шаблон</span>
                <Select
                  value={selectedEntry ? `${selectedEntry.scope}:${selectedEntry.template.id}` : ''}
                  onChange={pickTemplate}
                  disabled={loading || templateOptions.length === 0}
                  placeholder={loading ? 'Загрузка шаблонов…' : 'Выберите шаблон…'}
                  options={templateOptions}
                  title="Шаблон маршрута"
                />
                {edited && <Badge tone="neutral" size="xs">сменили вы</Badge>}
              </div>
            )}
            {missingTemplate && !isConfirmed && (
              <div style={{ fontSize: FS.sm, color: C.textSecondary }}>
                Предложенный шаблон не найден в каталоге — выберите другой.
              </div>
            )}
            {!searching && (
              <WorkflowLadder
                stages={updateCardOn || isConfirmed
                  ? confirmedTemplate ? normalizeStages(confirmedTemplate.stages ?? []) : null
                  : selectedEntry ? normalizeStages(selectedEntry.template.stages ?? []) : null}
                removedIds={updateCardOn || isConfirmed ? confirmed?.skipped ?? [] : removedIds}
                mode={updateCardOn || isConfirmed ? 'readonly' : 'interactive'}
                newIds={updateCardOn ? newStageIds(confirmed!, confirmedTemplate!) : undefined}
                onToggle={updateCardOn || isConfirmed ? undefined : toggleRemoved}
                isMobile
              />
            )}
            {!searching && reasonBlock}
            {!searching && gatesBlock}
            {rationaleText && !updateCardOn && !isConfirmed && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xs }}>
                <Button variant="ghost" size="sm" style={{ minHeight: TB.iconHitMobile, alignSelf: 'flex-start' }}
                  ariaExpanded={infoOpen} dataTestId="feature-workflow-confirm-info"
                  onClick={() => setInfoOpen(v => !v)}>
                  <Info size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={{ verticalAlign: -3 }} /> Почему так
                </Button>
                {infoOpen && (
                  <div data-testid="feature-workflow-confirm-rationale">
                    {edited
                      ? quote('Модель предлагала другой шаблон. Вы выбрали этот — обоснование к нему не относится, решение за вами.',
                        rationaleByText(shownProposal!.model, shownProposal!.proposedAt, ''))
                      : quote(rationaleText, rationaleByText(shownProposal?.model, shownProposal?.proposedAt, 'обоснование модели'))}
                  </div>
                )}
              </div>
            )}
            {errorText && (
              <div role="alert" style={{ fontSize: FS.sm, fontWeight: 600, color: C.dangerText }}>{errorText}</div>
            )}
          </WorkflowRouteSheet>
        )}
      </>
    );
  }

  return (
    <div
      data-testid="feature-workflow-confirm"
      style={{
        display: 'flex', flexDirection: 'column', gap: SP.md,
        padding: SP.md, borderRadius: R.lg,
        background: tone.bg, border: `1px solid ${tone.border}`,
        fontFamily: FONT.sans, fontSize: FS.base, color: C.textPrimary,
        // В шапке страницы отступ вниз несёт сам блок: когда он молчит, зазора нет.
        ...(quiet ? { marginBottom: SP.md } : {}),
      }}
    >
      {isConfirmed && lineReady && confirmedRow(false)}

      {!isConfirmed && (
        <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap' }}>
          {needsHuman && (
            <Badge tone="warning" size="xs" title={doubt ?? undefined}>ждёт вас</Badge>
          )}
          <span style={{ fontSize: FS.sm, fontWeight: 600, color: C.textHeading }}>
            {showProposal ? 'Маршрут предлагает модель'
              : searching ? 'Подбираем маршрут…'
                : noneState ? 'Модель не предложила маршрут' : 'Маршрут фичи'}
          </span>
          <span style={{ flex: 1 }} />
          {!searching && recommendBtn}
        </div>
      )}

      {showProposal && (
        <div data-testid="feature-workflow-confirm-plan-hint" style={{ fontSize: FS.sm, color: C.textSecondary }}>
          {edited ? PLAN_HINT_EDITED : PLAN_HINT_MODEL}
        </div>
      )}

      {doubt && (
        <div data-testid="feature-workflow-confirm-doubt" style={{ fontSize: FS.sm, color: C.warningText }}>
          Сомневаюсь: {doubt}.
        </div>
      )}

      {searching && (
        <div data-testid="feature-workflow-confirm-searching" style={{ display: 'flex', flexDirection: 'column', gap: SP.sm, alignItems: 'flex-start' }}>
          <div style={{ fontSize: FS.sm, color: C.textSecondary }}>
            Модель обычно отвечает до полуминуты: она читает название и описание фичи и выбирает из шаблонов проекта и глобальных.
          </div>
          <Button
            variant="ghost" size={isMobile ? 'sm' : 'xs'} style={isMobile ? { minHeight: TB.iconHitMobile } : undefined}
            dataTestId="feature-workflow-confirm-manual" onClick={() => setManual(true)}
          >
            Выбрать вручную
          </Button>
        </div>
      )}

      {noneState && (
        <div data-testid="feature-workflow-confirm-none" style={{ fontSize: FS.sm, color: C.textSecondary }}>
          Подбор не ответил или ответ не прошёл проверку. Выберите шаблон сами, этапы появятся ниже.
        </div>
      )}

      {updateCard}

      {showEditor && (
        <>
          <div style={{ display: 'flex', flexDirection: isMobile ? 'column' : 'row', gap: SP.sm, alignItems: isMobile ? 'stretch' : 'center', flexWrap: 'wrap' }}>
            <span style={{ fontSize: FS.xs, color: C.textMuted }}>Шаблон</span>
            <div style={{ flex: isMobile ? undefined : '0 1 auto', minWidth: 0 }}>
              <Select
                value={selectedEntry ? `${selectedEntry.scope}:${selectedEntry.template.id}` : ''}
                onChange={pickTemplate}
                disabled={loading || templateOptions.length === 0}
                placeholder={loading ? 'Загрузка шаблонов…' : 'Выберите шаблон…'}
                options={templateOptions}
                title="Шаблон маршрута"
              />
            </div>
            {edited && <Badge tone="neutral" size="xs">сменили вы</Badge>}
          </div>

          {showProposal && (edited
            ? (
              <div data-testid="feature-workflow-confirm-edited">
                {quote(
                  'Модель предлагала другой шаблон. Вы выбрали этот — обоснование к нему не относится, решение за вами.',
                  rationaleByText(shownProposal!.model, shownProposal!.proposedAt, ''),
                )}
              </div>
            )
            : (shownProposal!.rationale ?? '').trim() && (
              <div data-testid="feature-workflow-confirm-rationale">
                {quote(shownProposal!.rationale!.trim(), rationaleByText(shownProposal!.model, shownProposal!.proposedAt, 'обоснование модели'))}
              </div>
            ))}

          {missingTemplate && (
            <div style={{ fontSize: FS.sm, color: C.textSecondary }}>
              Предложенный шаблон не найден в каталоге — выберите другой.
            </div>
          )}

          <WorkflowLadder
            stages={selectedEntry ? normalizeStages(selectedEntry.template.stages ?? []) : null}
            removedIds={removedIds}
            onToggle={toggleRemoved}
            isMobile={isMobile}
          />

          {reasonBlock}
          {gatesBlock}
        </>
      )}

      {/* М6: смена маршрута агентом (мандат, заявка, журнал) — только у подтверждённого
          маршрута: до подтверждения агенту менять нечего. Состояние блок несёт сам
          (GET workflow), каталог — общий с этим блоком. */}
      {isConfirmed && (
        <FeatureRouteAgent featureId={featureId} isMobile={isMobile} entries={entries} />
      )}

      {errorText && (
        <div role="alert" style={{ fontSize: FS.sm, fontWeight: 600, color: C.dangerText }}>{errorText}</div>
      )}

      {showEditor && (
        <div style={{ display: 'flex', gap: SP.sm, flexWrap: 'wrap', alignItems: 'center' }}>
          <Button
            variant="primary"
            size="sm"
            loading={busyConfirm}
            disabled={!canConfirm}
            fullWidth={isMobile}
            style={isMobile ? { minHeight: TB.iconHitMobile } : undefined}
            dataTestId="feature-workflow-confirm-submit"
            onClick={onConfirm}
          >
            Подтвердить маршрут
          </Button>
          {!isConfirmed && (
            <span style={{ fontSize: FS.sm, color: C.textMuted }}>
              {selectedEntry ? 'Пока не подтвердите, исполнители фичи не стартуют.' : 'Сначала шаблон.'}
            </span>
          )}
          {isConfirmed && recommendBtn}
        </div>
      )}
    </div>
  );
}

// Обоснование модели цитатой с акцентной полосой и подписью «Flash · дата · …» (R6).
function quote(text: string, by: string): React.ReactElement {
  return (
    <div style={{ borderLeft: `3px solid ${C.accent}`, paddingLeft: SP.md, display: 'flex', flexDirection: 'column', gap: SP.xxs }}>
      <div style={{ fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.5 }}>{markdownToPlain(text)}</div>
      {by && <div style={{ fontSize: FS.xs, color: C.textMuted }}>{by}</div>}
    </div>
  );
}
