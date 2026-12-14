// Поля настройки этапа (F24, макет templates-editor.html T51–T61): имя, «после», присутствие,
// исполнитель, «тексты этапа» (исполнителю при постановке; оркестратору после доклада —
// общий текст и варианты по исходам, фича 446f75cc, макет stage-texts-v2 — блок в
// WorkflowStageOutcomeFields; предпросмотр — stage-texts-v2, F3), модели по уровням, уровень по
// умолчанию, права, порог и действие при молчании.
// Интерактивные этапы (разрез d605d245 §2.1, макет templates-editor-interview.html): у ролей
// interview|plan|design — «Результат этапа» (Show/Approval) и у plan — «План ведёт» (executor).
// Флаг требований фичи (шаг 2A «требования фичи и сходимость»): у ролей interview|cut —
// «Требования: по ситуации / запросить список» (requireRequirements), не привязан к Presence.
// Состояний черновика не держит (кроме набираемого текста id/«+ Инструмент» и режима исполнителя):
// правка идёт через onChange родителя. Оболочка (шторка/экран) — в WorkflowStageSettings.

import { useRef, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { C, FIELD, FONT, FS, R, SP } from '../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { Button, Checkbox, Chip, EffortPicker, Field, InlineSegmented, PillSwitch, Select, TextArea, TextField, Toggle } from '../../components/ui';
import { RoutePicker } from '../../components/RoutePicker';
import { useModels } from '../../lib/models';
import { usePresets, routeDisplayLabel } from '../../lib/presets';
import { TIER_TITLE, useTierModels, type ModelTierKey } from '../../lib/modelTiers';
import { useIsMobile } from '../../lib/breakpoints';
import { specialtyOf } from '../../lib/specialties';
import type { Persona } from '../personas/types';
import type { SpecialtyCatalogEntry } from '../specialties/types';
import {
  GATES_ROLES, ON_REPORT_PROMPT_LIMIT, PROMPT_LIMIT,
  REQUIREMENTS_ROLES, STALL_POLICIES, STALL_RANGE_ERROR, TITLE_LIMIT,
  reportOutcomeName, stallInRange, titleRequired,
} from './workflowTemplateModel';
import { StageOutcomeFields, outcomeFieldsKey } from './WorkflowStageOutcomeFields';
import { listOrNull, pluralRu, presenceEditable } from './workflowEditorLogic';
import { afterOptions, normalizeStages } from './workflowGraphModel';
import { NON_SKIPPABLE_HINT, STAGE_ROLE_LABEL } from './WorkflowStageRow';
import {
  buildPreviewRequest, createReportHintPreviewRunner, previewOutcomesFor,
  type ReportHintPreviewResponse, type ReportHintPreviewRunner, type ReportOutcome,
} from './reportHintPreview';
import { workflowTemplatesApi } from './api';
import type { WorkflowStage, WorkflowStagePresence } from './types';

const PRESENCE_OPTIONS: { value: WorkflowStagePresence; label: string }[] = [
  { value: 'on', label: 'Всегда' },
  { value: 'optional', label: 'По решению' },
  { value: 'off', label: 'Нет' },
];

// Три карточки «что делать, когда исполнитель молчит» (макет T60): значения — серверные политики.
const POLICY_CARDS: Record<string, { title: string; text: string }> = {
  'nudge-alert': { title: 'Подтолкнуть и сообщить', text: 'как сейчас: автоход «продолжай» и уведомление' },
  alert: { title: 'Только сообщить', text: 'без автохода — решаете вы' },
  'stop-alert': { title: 'Остановить и сообщить', text: 'как кнопка «Стоп» плюс уведомление' },
};

const TIER_SEG: { value: ModelTierKey | 'inherit'; label: string }[] = [
  { value: 'strong', label: 'Strong' },
  { value: 'medium', label: 'Medium' },
  { value: 'weak', label: 'Weak' },
  { value: 'inherit', label: 'как у спец.' },
];

const TIER_CELL_TITLE: Record<ModelTierKey, string> = { strong: 'Strong', medium: 'Medium', weak: 'Weak' };

const LANE_OPTIONS = [
  { value: 'back', label: 'Бэк' },
  { value: 'front', label: 'Фронт' },
  { value: 'other', label: 'Другое' },
];

// Серверный формат id этапа (разрез 2 §1.1): slug [a-z0-9-]{1,32}.
const STAGE_ID_RE = /^[a-z0-9-]{1,32}$/;

const hintStyle = { fontSize: FS.xs, color: C.textMuted } as const;

export interface StageFieldsProps {
  stage: WorkflowStage;
  // Все этапы шаблона и место выбранного: из них считаются id для «после» и дубли id.
  stages: WorkflowStage[];
  index: number;
  readOnly: boolean;
  specialties: SpecialtyCatalogEntry[];
  personas: Persona[];
  // Ключи MCP, уже выданные (проекту/персоне): шаблон может только сузить, не выдать новое.
  mcpChoices: string[];
  // Отказы с адресной меткой этого этапа (400 или подсказки валидатора): у карточки и
  // поля своего варианта. Штатное поле блока «Оркестратору после доклада».
  serverErrors?: readonly string[];
  // Сигнал редактора (F3): клик по строке сводки ошибок открывает этот вариант (key —
  // ключ исхода) или общий текст (key — null) и ставит фокус в поле.
  outcomeJump?: { key: string | null } | null;
  onChange: (next: WorkflowStage) => void;
  onRenameId: (newId: string) => void;
  onRemove: () => void;
}

// Ключ MCP «не выдан персоне»: у выбранной персоны есть привязка этого сервера в режиме «выкл».
// Других данных о выдаче персоне на клиенте нет — остальное отсекает сервер (шаблон лишь сужает).
export function mcpNotGranted(persona: Persona | undefined, key: string): boolean {
  if (!persona) return false;
  return (persona.bindings ?? []).some(b => b.type === 'tool' && (b.target === `mcp:${key}` || b.target === key) && b.mode === 'off');
}

export function StageFields({
  stage, stages, index, readOnly, specialties, personas, mcpChoices, serverErrors, outcomeJump,
  onChange, onRenameId, onRemove,
}: StageFieldsProps): React.ReactElement {
  const isMobile = useIsMobile();
  const fixed = !presenceEditable(stage.role);
  const label = STAGE_ROLE_LABEL[stage.role] ?? stage.role;
  const titleLen = (stage.title ?? '').trim().length;
  const titleNeeded = titleRequired(stages, index);
  const patch = (p: Partial<WorkflowStage>) => onChange({ ...stage, ...p });
  const stageId = stage.id?.trim() || stage.role;
  // Текст поля id, пока человек его набирает (null — показываем настоящий id этапа).
  const [idText, setIdText] = useState<string | null>(null);
  const takenIds = normalizeStages(stages).filter((_, i) => i !== index).map(s => s.id);
  const idError = idText === null ? undefined
    : !STAGE_ID_RE.test(idText.trim()) ? 'Латинские буквы, цифры и дефис, до 32 символов'
    : takenIds.includes(idText.trim()) ? 'Такой id уже есть у другого этапа' : undefined;
  const onIdInput = (v: string) => {
    setIdText(v);
    const t = v.trim();
    // Принимаем только годное имя: ссылки других этапов правятся каскадом сразу.
    if (STAGE_ID_RE.test(t) && !takenIds.includes(t)) onRenameId(t);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: SP.lg }}>
      <Field
        label={<>Имя этапа <span style={{ fontWeight: 400, color: titleNeeded ? C.dangerText : C.textMuted }}>
          {titleNeeded ? '— обязательно' : '— необязательно'}</span></>}
        hint={titleNeeded
          ? `Этап делит роль и линию с другим этапом — имя обязательно и должно от него отличаться (иначе в списке и на схеме две неотличимые «${label}»).`
          : `Пусто — этап подписан ролью: «${label}». До ${TITLE_LIMIT} символов. Имя станет обязательным, если в шаблоне появится второй этап с той же ролью и линией.`}
        error={titleLen > TITLE_LIMIT ? `Имя длиннее ${TITLE_LIMIT} символов` : undefined}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <TextField
              value={stage.title ?? ''}
              onChange={v => patch({ title: v })}
              disabled={readOnly}
              placeholder={label}
              invalid={titleLen > TITLE_LIMIT}
            />
          </div>
          <span style={{ ...hintStyle, fontFamily: FONT.mono, flexShrink: 0 }}>{titleLen} / {TITLE_LIMIT}</span>
        </div>
      </Field>

      <Field label="Id этапа" hint="Имя этапа в маршруте: на него ссылаются поля «после». При переименовании ссылки обновятся сами." error={idError}>
        <TextField
          value={idText ?? stageId}
          onChange={onIdInput}
          onBlur={() => setIdText(null)}
          mono
          disabled={readOnly}
          invalid={idError !== undefined}
          placeholder={stage.role}
        />
      </Field>

      <AfterField stage={stage} stages={stages} index={index} readOnly={readOnly} patch={patch} />

      {stage.role === 'step' && (
        <Field label="Линия" hint="Бэк или фронт — по какой линии идёт этот шаг. Не задана — общая.">
          <Select
            value={stage.lane ?? ''}
            onChange={v => patch({ lane: v || null })}
            disabled={readOnly}
            placeholder="Не задана"
            options={LANE_OPTIONS}
            title="Линия шага"
          />
        </Field>
      )}

      <Field label="Есть в маршруте" hint={fixed ? NON_SKIPPABLE_HINT : '«По решению» — модель предложит, человек решит у каждой фичи.'}>
        {fixed ? (
          <div title={NON_SKIPPABLE_HINT} style={{ fontSize: FS.sm, color: C.textSecondary }}>Всегда</div>
        ) : (
          <PillSwitch<WorkflowStagePresence>
            fill={!isMobile}
            value={(PRESENCE_OPTIONS.some(o => o.value === stage.presence) ? stage.presence : 'on') as WorkflowStagePresence}
            onChange={v => !readOnly && patch({ presence: v })}
            options={PRESENCE_OPTIONS}
            isMobile={isMobile}
          />
        )}
      </Field>

      {GATES_ROLES.includes(stage.role) && (
        <StageGatesFields stage={stage} readOnly={readOnly} patch={patch} />
      )}

      {REQUIREMENTS_ROLES.includes(stage.role) && (
        <RequirementsField stage={stage} readOnly={readOnly} patch={patch} />
      )}

      <ExecutorField stage={stage} specialties={specialties} personas={personas} readOnly={readOnly} patch={patch} />

      {/* «Тексты этапа» (фича 446f75cc): у этапа два адресата. У merge второго текста
          и предпросмотра нет — остаётся одно прежнее поле. Блок «Оркестратору после
          доклада» (общий текст + варианты по исходам, макет stage-texts-v2) смонтирован
          по ключу этапа: черновики и отмены очистки не перетекают на другой этап. */}
      {stage.role === 'merge' ? (
        <PromptField stage={stage} readOnly={readOnly} patch={patch} />
      ) : (
        <>
          <div style={{ fontFamily: FONT.sans, fontSize: FS.lg, fontWeight: 600, color: C.textHeading }}>
            Тексты этапа
          </div>
          <PromptField stage={stage} readOnly={readOnly} patch={patch} />
          <StageOutcomeFields
            key={outcomeFieldsKey(stage)}
            stage={stage} readOnly={readOnly} patch={patch}
            serverErrors={serverErrors} outcomeJump={outcomeJump}
          />
          <ReportHintPreview stage={stage} />
        </>
      )}

      <ModelCells stage={stage} readOnly={readOnly} patch={patch} />

      <Field label="Уровень по умолчанию">
        <InlineSegmented<ModelTierKey | 'inherit'>
          value={stage.defaultTier ?? 'inherit'}
          options={TIER_SEG}
          onChange={v => !readOnly && patch({ defaultTier: v === 'inherit' ? null : v })}
          disabled={readOnly}
          isMobile={isMobile}
        />
      </Field>

      <DisallowedField stage={stage} readOnly={readOnly} patch={patch} />

      <McpField stage={stage} mcpChoices={mcpChoices} personas={personas} readOnly={readOnly} patch={patch} />

      <StallFields stage={stage} readOnly={readOnly} patch={patch} />

      {!readOnly && (
        <div>
          <Button
            variant="danger" size="sm" onClick={onRemove}
            leftIcon={<Trash2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
          >Убрать этап</Button>
        </div>
      )}
    </div>
  );
}

type Patch = (p: Partial<WorkflowStage>) => void;

// «Исполнителю при постановке» (прежнее «Промпт этапа», переименовано в фиче 446f75cc):
// доптест этапа ДОБАВЛЯЕТСЯ к правилам хода, заменить или вырезать их не может.
function PromptField({ stage, readOnly, patch }: {
  stage: WorkflowStage; readOnly: boolean; patch: Patch;
}): React.ReactElement {
  const prompt = stage.prompt ?? '';
  return (
    <Field
      label="Исполнителю при постановке"
      error={prompt.length > PROMPT_LIMIT
        ? `Длиннее ${PROMPT_LIMIT} символов на ${prompt.length - PROMPT_LIMIT} — сократите или вынесите чек-лист в умение исполнителя.`
        : undefined}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xs }}>
        <div style={{ ...hintStyle, display: 'flex', flexWrap: 'wrap', gap: SP.sm, alignItems: 'baseline' }}>
          <span style={{ flex: 1, minWidth: 0 }}>Текст появится после правил в разделе «Этап». Правила останутся в силе</span>
          <span data-prompt-counter="" style={{ fontFamily: FONT.mono, flexShrink: 0, color: prompt.length > PROMPT_LIMIT ? C.dangerText : C.textMuted }}>
            {prompt.length} / {PROMPT_LIMIT}
          </span>
        </div>
        <TextArea
          value={prompt}
          onChange={v => patch({ prompt: v })}
          readOnly={readOnly}
          autoGrow
          minHeight={80}
          maxHeight={320}
          placeholder="Что добавить к правилам этого этапа"
          ariaLabel="Исполнителю при постановке"
          style={prompt.length > PROMPT_LIMIT ? { border: `1px solid ${C.dangerBorder}` } : undefined}
        />
      </div>
    </Field>
  );
}

// Результат предпросмотра: read-only блок с текстом сервера (контракт §5). Выводится
// ЦЕЛИКОМ простым текстом, без разбора (переносится и строка, и длинный идентификатор):
// клиент текст не собирает и не парсит — заглушек и своих генераторов у него нет (И11).
// Исход и источник подписывает сервер; выключенная доставка, сокращение сводки (числа
// серверные) и отсутствие хода — отдельными пометками (макет stage-texts-v2, сцены
// off/short; §8.3: если чисел нет — пометка без чисел). Свой выбор не вычисляется.
export function ReportHintPreviewResult({ text, response }: {
  text: string; response: ReportHintPreviewResponse;
}): React.ReactElement {
  const isMobile = useIsMobile();
  // Источник (§3): outcome → «из исхода», stage → «из общего», base → «без текста».
  // Неизвестный источник — подписи нет: свою формулировку клиент не выдумывает.
  const sourceLabel = response.source === 'outcome' ? 'из исхода'
    : response.source === 'stage' ? 'из общего'
    : response.source === 'base' ? 'без текста' : null;
  const outcomeName = response.outcome ? reportOutcomeName(response.outcome) : null;
  // Причина отсутствия хода (§5): результат показывается карточкой либо нет пути доставки.
  const noTurnText = response.noTurnReason === 'result_card'
    ? 'Нового хода не будет: результат показывается карточкой.'
    : response.noTurnReason === 'no_delivery_path' ? 'Нового хода не будет: у этапа нет пути доставки.'
    : null;
  // Сокращение сводки: числа goalsShown/goalsTotal серверные, клиент их не вычисляет.
  const shortText = response.truncated === true
    ? response.goalsShown != null && response.goalsTotal != null
      ? `Сводка сокращена: показаны ${response.goalsShown} из ${response.goalsTotal} ${pluralRu(response.goalsTotal, 'цель', 'цели', 'целей')}. Полный список — в карточке задачи.`
      : 'Сводка сокращена. Полный список — в карточке задачи.'
    : null;
  const messageStyle: React.CSSProperties = {
    fontSize: FS.sm, color: C.warningText, background: C.warningBg,
    borderLeft: `2px solid ${C.warningText}`, borderRadius: R.md,
    padding: `${SP.sm}px ${SP.md}px`,
  };
  return (
    <div style={{
      display: 'flex', flexDirection: 'column', gap: SP.sm, minWidth: 0,
      background: isMobile ? C.bgPanel : C.bgMain,
      borderRadius: R.xl, padding: SP.md,
      fontSize: FS.base, color: C.textPrimary,
      whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
    }}>
      <span style={{ fontSize: FS.sm, fontWeight: 600, color: C.textSecondary }}>
        Пример для оркестратора · Только чтение
      </span>
      {(outcomeName !== null || sourceLabel !== null) && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: SP.sm, alignItems: 'baseline' }}>
          {outcomeName !== null && <strong style={{ color: C.textHeading }}>{outcomeName}</strong>}
          {sourceLabel !== null && (
            <span style={{ fontSize: FS.sm, color: C.textSecondary }}>Источник: {sourceLabel}</span>
          )}
        </div>
      )}
      {/* Выключенная доставка ≠ пустому полю: пример остаётся, рядом — что не будет доставлено. */}
      {response.deliveryEnabled === false && (
        <span style={messageStyle}>Доставка выключена. Оркестратору ничего не будет доставлено.</span>
      )}
      {shortText !== null && <span style={messageStyle}>{shortText}</span>}
      {noTurnText !== null && <span style={messageStyle}>{noTurnText}</span>}
      <span>{text}</span>
    </div>
  );
}

// «Посмотреть пример для исхода…» + «Предпросмотр» (фича 446f75cc, F3, контракт §5,
// макет stage-texts-v2): выбор примера — тот же список, что у вариантов роли
// (previewOutcomesFor), запрос — раннером. Конкурентность держит раннер
// (reportHintPreview.ts): повторный клик при загрузке не шлёт второй запрос; ключ
// черновика включает всё, что входит в тело запроса, плюс пример (словарь вариантов,
// режим поиска, общий текст, исход) — при смене ответ сбрасывается, и применяется
// только последняя версия запроса текущего черновика, включая ошибки. Пока любой
// текст реакции длиннее 600, запрос закрыт (как сохранение). Предпросмотр не меняет
// шаблон: patch не вызывается, сохранение и снимок «грязного» не задевает. В режиме
// чтения просмотр примера разрешён — он только читает. У ролей без исходов (cut,
// design, plan, interview; merge сюда не попадает вовсе) секции нет.
function ReportHintPreview({ stage }: { stage: WorkflowStage }): React.ReactElement | null {
  const isMobile = useIsMobile();
  const outcomes = previewOutcomesFor(stage.role, stage.noVerdict);
  const [sample, setSample] = useState<ReportOutcome | null>(null);
  const [, setTick] = useState(0);
  const runnerRef = useRef<ReportHintPreviewRunner | null>(null);
  if (!runnerRef.current) {
    runnerRef.current = createReportHintPreviewRunner(
      req => workflowTemplatesApi.reportHintPreview(req),
      () => setTick(t => t + 1),
    );
  }
  const runner = runnerRef.current;
  // Выбранный пример: текущий, если он ещё допустим для роли и режима, иначе первый.
  const outcome: ReportOutcome | null =
    sample !== null && outcomes.some(o => o.value === sample) ? sample : (outcomes[0]?.value ?? null);
  // Ключ черновика = всё, что входит в тело запроса, плюс пример. Словарь — парами по
  // отсортированным ключам: порядок ключей в JSON не значим (контракт §1), перестановка
  // ключей — не «правка». note() идемпотентен на том же ключе: сброс только при
  // настоящем изменении.
  const dict = stage.onReportPromptsByOutcome ?? {};
  const draftKey = JSON.stringify([
    stage.id, stage.role, stage.title, stage.lane,
    stage.noVerdict ?? null, stage.show ?? null, stage.onReportPrompt ?? '',
    Object.keys(dict).sort().map(k => [k, dict[k] ?? '']),
    outcome,
  ]);
  runner.note(draftKey);
  const view = runner.view();
  // Сверх лимита — общий текст или любой вариант: запрос закрыт до сокращения
  // (тот же порог, что у сохранения; макет: «Предпросмотр недоступен…»).
  const overLimit = (stage.onReportPrompt ?? '').trim().length > ON_REPORT_PROMPT_LIMIT
    || Object.values(dict).some(v => (v ?? '').trim().length > ON_REPORT_PROMPT_LIMIT);
  // Хуки отработали — у ролей без исходов секции нет (карточка cut/design/plan — §8.2).
  if (outcome === null) return null;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm, minWidth: 0 }}>
      <span style={{ fontSize: FS.sm, fontWeight: 600, color: C.textSecondary }}>
        Посмотреть пример для исхода…
      </span>
      {/* Десктоп: выбор и кнопка рядом под общей подписью; мобильная: друг под другом
          во всю ширину — кнопка под списком, цель от FIELD.heightMobile (44). */}
      <div style={{ display: 'flex', flexDirection: isMobile ? 'column' : 'row', gap: SP.sm, alignItems: isMobile ? 'stretch' : 'flex-end' }}>
        <div style={{ flex: isMobile ? undefined : 1, minWidth: 0 }}>
          <Select<ReportOutcome>
            value={outcome}
            onChange={v => { if (v) setSample(v); }}
            options={outcomes.map(o => ({ value: o.value, label: o.label }))}
            title="Пример исхода для предпросмотра"
            ariaLabel="Пример исхода"
          />
        </div>
        <Button
          variant="secondary"
          size="md"
          loading={view.status === 'loading'}
          // Текст сверх 600 — просмотр запрещён до сокращения (как сохранение): кнопка
          // остаётся в фокусе, подсказка объясняет причину.
          ariaDisabled={overLimit || undefined}
          title={overLimit ? `Сократите текст до ${ON_REPORT_PROMPT_LIMIT} знаков` : undefined}
          dataTestId="report-hint-preview"
          style={isMobile ? { minHeight: FIELD.heightMobile, width: '100%' } : undefined}
          onClick={() => { if (!overLimit) runner.run(buildPreviewRequest(stage, outcome)); }}
        >
          Предпросмотр
        </Button>
      </div>
      {/* Условность примера — постоянная подпись секции (макет): «Пример, не реальная доставка». */}
      <span style={{ fontSize: FS.xs, color: C.textMuted }}>Пример, не реальная доставка</span>
      {/* Смену состояния (загрузка → результат/отказ) объявляем живым region'ом. */}
      <div aria-live="polite" style={{ display: 'flex', flexDirection: 'column', gap: SP.sm, minWidth: 0 }}>
        {overLimit
          ? (
            <span style={{ fontSize: FS.xs, color: C.dangerText }}>
              Предпросмотр недоступен, пока текст длиннее {ON_REPORT_PROMPT_LIMIT} знаков.
            </span>
          ) : view.status === 'idle'
            ? (
              <span style={{ fontSize: FS.xs, color: C.textMuted }}>Выберите исход и нажмите «Предпросмотр». Задача не создастся.</span>
            ) : view.status === 'loading'
              ? (
                <span style={{ fontSize: FS.xs, color: C.textMuted }}>Готовим пример…</span>
              ) : view.status === 'failed'
                ? (
                  <span style={{ fontSize: FS.xs, color: C.dangerText }}>Не удалось загрузить пример. Нажмите «Предпросмотр» ещё раз.</span>
                ) : (
                  <ReportHintPreviewResult text={view.text} response={view.response} />
                )}
      </div>
    </div>
  );
}

// «После этапов»: выбранные — чипы с «×», добавление — выпадающий «+ Этап» из ещё не выбранных.
function AfterField({ stage, stages, index, readOnly, patch }: {
  stage: WorkflowStage; stages: WorkflowStage[]; index: number; readOnly: boolean; patch: Patch;
}): React.ReactElement {
  const after = stage.after ?? null;
  const shown = Array.from(new Set([...afterOptions(stages, index), ...(after ?? [])]));
  const chosen = after ?? [];
  const rest = shown.filter(id => !chosen.includes(id));
  const set = (next: string[]) => patch({ after: next.length > 0 ? next : null });
  return (
    <Field
      label={<>После этапов <span style={{ fontWeight: 400, color: C.textMuted }}>— кого ждёт этот этап</span></>}
      hint={index === 0
        ? 'Первый этап всегда начинает маршрут.'
        : 'Ничего не выбрано — после предыдущего по списку; несколько — ждёт их все.'}
    >
      {index === 0 ? (
        <span style={{ fontSize: FS.sm, color: C.textSecondary }}>С начала маршрута</span>
      ) : (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
          {after !== null && after.length === 0 && (
            <Chip onRemove={readOnly ? undefined : () => patch({ after: null })} removeLabel="Убрать «с начала»">с начала</Chip>
          )}
          {chosen.map(id => (
            <Chip key={id} onRemove={readOnly ? undefined : () => set(chosen.filter(x => x !== id))} removeLabel={`Убрать «${id}»`}>
              {id}
            </Chip>
          ))}
          {!readOnly && (rest.length > 0 || after === null || after.length > 0) && (
            <div style={{ minWidth: 140 }}>
              <Select
                value=""
                onChange={v => { if (v === '__start') patch({ after: [] }); else if (v) set([...chosen, v]); }}
                placeholder="+ Этап"
                options={[
                  ...rest.map(id => ({ value: id, label: id })),
                  ...(after === null ? [{ value: '__start', label: 'с начала' }] : []),
                ]}
                title="Добавить этап, который нужно дождаться"
              />
            </div>
          )}
        </div>
      )}
    </Field>
  );
}

// «Исполнитель»: сегмент «Специальность / Персона» + выбор + «Сейчас это …». Выбор одного сбрасывает другое.
function ExecutorField({ stage, specialties, personas, readOnly, patch }: {
  stage: WorkflowStage; specialties: SpecialtyCatalogEntry[]; personas: Persona[]; readOnly: boolean; patch: Patch;
}): React.ReactElement {
  const isMobile = useIsMobile();
  const [picked, setPicked] = useState<'specialty' | 'persona' | null>(null);
  const mode = stage.personaId ? 'persona' : (picked ?? 'specialty');
  const spec = stage.specialty && stage.specialty !== 'none' ? stage.specialty : '';
  const persona = stage.personaId ? personas.find(p => p.id === stage.personaId) : spec ? personas.find(p => specialtyOf(p) === spec) : undefined;
  return (
    <Field
      label="Исполнитель"
      hint={persona ? `Сейчас это ${persona.name}.${mode === 'specialty' ? ' Специальность переживёт замену персоны.' : ''}` : 'Специальность или конкретная персона — одно из двух.'}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xs }}>
        <InlineSegmented<'specialty' | 'persona'>
          value={mode}
          options={[{ value: 'specialty', label: 'Специальность' }, { value: 'persona', label: 'Персона' }]}
          onChange={v => {
            if (readOnly) return;
            setPicked(v);
            patch(v === 'specialty' ? { personaId: null } : { specialty: null });
          }}
          disabled={readOnly}
          isMobile={isMobile}
        />
        {mode === 'specialty' ? (
          <Select
            value={spec}
            onChange={v => patch({ specialty: v || null, personaId: null })}
            disabled={readOnly}
            placeholder="Специальность не задана"
            options={specialties.map(s => ({ value: s.key, label: s.label }))}
            title="Специальность этапа"
          />
        ) : (
          <Select
            value={stage.personaId ?? ''}
            onChange={v => patch({ personaId: v || null, specialty: null })}
            disabled={readOnly}
            placeholder="Персона не задана"
            options={personas.map(p => ({ value: p.id, label: p.role ? `${p.role} (${p.name})` : p.name }))}
            title="Персона этапа"
          />
        )}
      </div>
    </Field>
  );
}

// «Результат этапа» интерактивных этапов (разрез d605d245 §2.1, макет
// templates-editor-interview.html): «Показать в чате» и «Требовать согласования» —
// РАЗДЕЛЬНЫЕ тумблеры; согласование требует показа — включённый «Требовать согласования»
// запирает «Показать» включённым (тот же замок, что в макете syncLocks). У plan —
// «План ведёт»: штаб или задача (executor). Значения полей нет (null) — тумблеры
// показывают выключенное и при сохранении поле не отправляется: пустое = дефолт сервера.
function StageGatesFields({ stage, readOnly, patch }: {
  stage: WorkflowStage; readOnly: boolean; patch: Patch;
}): React.ReactElement {
  const isMobile = useIsMobile();
  const showOn = stage.show === true;
  const approvalOn = stage.approval === true;
  // Замок макета: включённое согласование запирает «Показать» включённым.
  const locked = approvalOn;
  const rowStyle: React.CSSProperties = {
    display: 'flex', gap: SP.md, alignItems: 'flex-start',
    padding: `${SP.sm}px ${SP.md}px`, border: `1px solid ${C.borderLight}`,
    borderRadius: R.lg, background: C.bgWhite,
  };
  const togglerow = (
    key: string, checked: boolean, disabled: boolean, ariaLabel: string,
    title: string, hint: string, onToggle: (v: boolean) => void, locknote?: string,
  ) => (
    <div key={key} style={rowStyle}>
      <Toggle checked={checked} disabled={disabled} ariaLabel={ariaLabel} onChange={onToggle} />
      <span style={{ minWidth: 0, flex: 1 }}>
        <b style={{ color: C.textHeading, fontSize: FS.sm }}>{title}</b>
        <span style={{ display: 'block', fontSize: FS.xs, color: C.textMuted, marginTop: 2 }}>{hint}</span>
        {locknote && (
          <span style={{ display: 'block', fontSize: FS.xs, color: C.warningText, marginTop: SP.xxs }}>{locknote}</span>
        )}
      </span>
    </div>
  );
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xs }}>
      <div style={{ fontFamily: FONT.serif, fontSize: FS.base, fontWeight: 600, color: C.textHeading }}>
        Результат этапа
      </div>
      {stage.role === 'interview' && (
        <div style={{
          display: 'flex', gap: SP.sm, alignItems: 'flex-start', padding: `${SP.sm}px ${SP.md}px`,
          border: `1px dashed ${C.planBorder}`, borderRadius: R.lg, background: C.planLight,
          color: C.planText, fontSize: FS.sm,
        }}>
          <span>
            <b>Интервью</b> — отдельный этап: разговор в ключевом чате фичи. Итог — «Бриф интервью»
            для разбора, дизайна и плана. Задачу interview создаёт сервер, вручную её не заводят.
          </span>
        </div>
      )}
      {togglerow(
        'show', showOn, readOnly || locked, 'Показать результат в чате',
        'Показать в чате',
        'Одна карточка результата в ключевом чате; та же версия всегда видна на странице фичи в «Материалах».',
        v => patch({ show: v }),
        locked ? 'Согласование требует показа' : undefined,
      )}
      {togglerow(
        'approval', approvalOn, readOnly, 'Требовать согласования',
        'Требовать согласования',
        'Следующий этап не начнётся, пока владелец проекта не согласует результат. Согласование требует показа карточки — включите «Показать».',
        // Включение согласования включает и показ (Approval=true ⇒ Show=true — правило
        // серверного валидатора); выключение трогает только сам approval.
        v => patch(v ? { approval: true, show: true } : { approval: v }),
      )}
      {stage.role === 'plan' && (
        <Field
          label="План ведёт"
          hint="«Штаб» — планировщик собирает план, карточка штаба приходит в ключевой чат. «Задача» — план собирает исполнитель plan-задачи; карточка та же. Это настройка этапа, а не второй генератор."
        >
          <InlineSegmented<'staff' | 'task'>
            value={stage.executor ?? 'staff'}
            options={[{ value: 'staff', label: 'Штаб' }, { value: 'task', label: 'Задача' }]}
            onChange={v => !readOnly && patch({ executor: v })}
            disabled={readOnly}
            isMobile={isMobile}
          />
        </Field>
      )}
      <span style={hintStyle}>Пусто — значение по умолчанию сервера: план штаб-фичи показывают и согласуют, прочие интерактивные этапы — показывают.</span>
    </div>
  );
}

// «Требования» (шаг 2A фичи «требования фичи и сходимость»): выбор «по ситуации» /
// «запросить список» — флаг состава результата этапа (RequireRequirements). «Запросить
// список» — результат (бриф интервью, нарезка) несёт нумерованный список проверяемых
// требований R1…Rn. НЕ привязан к включению этапа (Presence): рисуется у этапа при любом
// присутствии. Только у ролей interview|cut (REQUIREMENTS_ROLES, на бэке —
// WorkflowRules.RequirementsRoles): у прочих контрол не рисуется и флаг не отправляется.
// Значения нет (null/undefined) — сегмент «по ситуации»: пустое = «по ситуации» (бэкенд
// читает false и отсутствие поля одинаково).
const REQUIREMENTS_SEG: { value: 'auto' | 'list'; label: string }[] = [
  { value: 'auto', label: 'По ситуации' },
  { value: 'list', label: 'Запросить список' },
];

function RequirementsField({ stage, readOnly, patch }: {
  stage: WorkflowStage; readOnly: boolean; patch: Patch;
}): React.ReactElement {
  const isMobile = useIsMobile();
  return (
    <Field
      label="Требования"
      hint="«Запросить список» — результат этапа (бриф интервью, разрез) несёт нумерованный список проверяемых требований R1…Rn. «По ситуации» — исполнитель решает сам (по умолчанию). Настройка не влияет на присутствие этапа в маршруте."
    >
      <InlineSegmented<'auto' | 'list'>
        value={stage.requireRequirements === true ? 'list' : 'auto'}
        options={REQUIREMENTS_SEG}
        onChange={v => {
          if (readOnly) return;
          // Ре-тап активного сегмента не делает форму «грязной»: пишем только когда
          // значение действительно изменилось — снимок различает null и false, и
          // ре-тап «по ситуации» при незаданном флаге не должен зажигать «Сохранить».
          const next = v === 'list';
          if ((stage.requireRequirements === true) !== next) patch({ requireRequirements: next });
        }}
        disabled={readOnly}
        isMobile={isMobile}
        // Тач-цель по высоте (отклонение c3: на десктопе сегменты были 32 < 40):
        // min-height 40 на любой ширине, ширина сегментов от неё не меняется —
        // горизонтального переполнения поля и дорожки не возникает.
        touch
      />
    </Field>
  );
}

// Три колонки Strong/Medium/Weak: пустая — «как у специальности · модель слота», своя — подпись «своя».
// Под каждой моделью — EffortPicker (та же пара «модель + усилие», что у специальности и персоны):
// усилие этапа закрепляется за тиром и применяется, даже если ячейка модели пуста.
function ModelCells({ stage, readOnly, patch }: { stage: WorkflowStage; readOnly: boolean; patch: Patch }): React.ReactElement {
  const isMobile = useIsMobile();
  const models = useModels();
  const presets = usePresets();
  const slots = useTierModels();
  const chainCtx = { tierModels: {} as Record<ModelTierKey, string>, ollamaModel: undefined };
  const cells: Array<{ tier: ModelTierKey; value: string; effort: string; key: 'tierStrong' | 'tierMedium' | 'tierWeak'; effortKey: 'effortStrong' | 'effortMedium' | 'effortWeak' }> = [
    { tier: 'strong', value: stage.tierStrong ?? '', effort: stage.effortStrong ?? '', key: 'tierStrong', effortKey: 'effortStrong' },
    { tier: 'medium', value: stage.tierMedium ?? '', effort: stage.effortMedium ?? '', key: 'tierMedium', effortKey: 'effortMedium' },
    { tier: 'weak', value: stage.tierWeak ?? '', effort: stage.effortWeak ?? '', key: 'tierWeak', effortKey: 'effortWeak' },
  ];
  return (
    <Field label="Модели" hint="Пустая ячейка — как у исполнителя (специальность и персона). Усилие этапа применяется к выбранному тир, даже если ячейка модели пуста.">
      <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : 'repeat(3, minmax(0, 1fr))', gap: SP.sm }}>
        {cells.map(c => {
          const own = c.value !== '';
          const slot = slots[c.tier];
          return (
            <div key={c.tier} data-tier-cell={c.tier} style={{ display: 'flex', flexDirection: 'column', gap: SP.xs, minWidth: 0 }}>
              <span style={{ fontSize: FS.xs, fontWeight: 600, color: C.textSecondary }}>
                {TIER_CELL_TITLE[c.tier]}{own ? ' · своя' : ''}
              </span>
              <RoutePicker
                route={c.value}
                label={own ? routeDisplayLabel(c.value, presets, chainCtx) : ''}
                models={models}
                tierModels={chainCtx.tierModels}
                placeholder={`как у специальности${slot ? ` · ${slot}` : ''}`}
                showTiers={false}
                showPresets
                readOnly={readOnly}
                onChange={v => patch({ [c.key]: v.trim() || null })}
                fullWidth
                dashed={!own}
                cardTitle={TIER_TITLE[c.tier]}
              />
              <EffortPicker
                value={c.effort}
                onChange={v => patch({ [c.effortKey]: v || null })}
                inheritedLabel="не задано"
                inheritLabel="Не задано (как сейчас)"
                inheritHint="Усилие берётся у исполнителя — персона, специальность"
                ariaLabel={`Усилие этапа для уровня «${TIER_CELL_TITLE[c.tier]}»`}
                disabled={readOnly}
                isMobile={isMobile}
              />
            </div>
          );
        })}
      </div>
    </Field>
  );
}

// «Запрещено на этапе»: чипы с «×» и поле «+ Инструмент» (Enter добавляет).
function DisallowedField({ stage, readOnly, patch }: { stage: WorkflowStage; readOnly: boolean; patch: Patch }): React.ReactElement {
  const list = stage.disallowedTools ?? [];
  const [text, setText] = useState('');
  const add = () => {
    const t = text.trim();
    setText('');
    if (t && !list.includes(t)) patch({ disallowedTools: [...list, t] });
  };
  return (
    <Field label="Запрещено на этапе" hint="Права · этап только сужает права персоны, расширить нельзя.">
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
        {list.map(t => (
          <Chip
            key={t}
            onRemove={readOnly ? undefined : () => patch({ disallowedTools: listOrNull(list.filter(x => x !== t)) })}
            removeLabel={`Убрать «${t}»`}
          ><span style={{ fontFamily: FONT.mono }}>{t}</span></Chip>
        ))}
        {!readOnly && (
          <div style={{ minWidth: 140, flex: '0 1 180px' }}>
            <TextField value={text} onChange={setText} onEnter={add} onBlur={add} mono placeholder="+ Инструмент" title="Добавить запрещённый инструмент" />
          </div>
        )}
        {readOnly && list.length === 0 && <span style={hintStyle}>Ничего не запрещено.</span>}
      </div>
    </Field>
  );
}

// «Сузить MCP»: переключатель + сетка. Выключен — исполнитель получает все MCP своей персоны (mcpAllow = null).
function McpField({ stage, mcpChoices, personas, readOnly, patch }: {
  stage: WorkflowStage; mcpChoices: string[]; personas: Persona[]; readOnly: boolean; patch: Patch;
}): React.ReactElement {
  const on = stage.mcpAllow ?? [];
  const [narrow, setNarrow] = useState(on.length > 0);
  const persona = stage.personaId ? personas.find(p => p.id === stage.personaId) : undefined;
  // Ключ, которого уже нет среди выданных, оставляем в списке — иначе правка молча его сотрёт.
  const shown = Array.from(new Set([...mcpChoices, ...on]));
  const narrowed = narrow || on.length > 0;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xs }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm }}>
        <Toggle
          checked={narrowed}
          disabled={readOnly}
          ariaLabel="Сузить MCP"
          onChange={v => {
            setNarrow(v);
            if (!v) patch({ mcpAllow: null });
          }}
        />
        <span style={{ flex: 1, minWidth: 0, fontSize: FS.sm, color: C.textSecondary }}>
          <b style={{ color: C.textHeading }}>Сузить MCP</b> — на этапе только отмеченные; выключите — исполнитель получит все MCP своей персоны
        </span>
      </div>
      {narrowed && (shown.length === 0 ? (
        <span style={hintStyle}>Выданных MCP-серверов нет.</span>
      ) : (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: `${SP.xs}px ${SP.md}px` }}>
          {shown.map(k => {
            const denied = mcpNotGranted(persona, k);
            const checked = on.includes(k);
            return (
              <label
                key={k}
                data-mcp-key={k}
                title={denied ? 'Не выдан персоне — этап его не добавит' : undefined}
                style={{ display: 'inline-flex', alignItems: 'center', gap: SP.xs, opacity: denied ? 0.5 : 1, cursor: denied || readOnly ? 'default' : 'pointer' }}
              >
                <Checkbox
                  checked={checked}
                  disabled={readOnly || (denied && !checked)}
                  ariaLabel={k}
                  onChange={v => patch({ mcpAllow: listOrNull(v ? [...on, k] : on.filter(x => x !== k)) })}
                />
                <span style={{ fontFamily: FONT.mono, fontSize: FS.sm, color: C.textSecondary }}>{k}</span>
                {denied && <span style={hintStyle}>не выдан персоне</span>}
              </label>
            );
          })}
        </div>
      ))}
    </div>
  );
}

// «Если исполнитель молчит»: порог (5–240, ошибка «От 5 до 240 минут») и три радио-карточки действия.
function StallFields({ stage, readOnly, patch }: { stage: WorkflowStage; readOnly: boolean; patch: Patch }): React.ReactElement {
  const isMobile = useIsMobile();
  const bad = !stallInRange(stage.stallMinutes);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: SP.md }}>
      <div style={{ fontFamily: FONT.serif, fontSize: FS.base, fontWeight: 600, color: C.textHeading }}>Если исполнитель молчит</div>
      <div style={{ display: 'flex', flexDirection: isMobile ? 'column' : 'row', gap: SP.md, alignItems: 'flex-start' }}>
        <div style={{ flex: 1, minWidth: 0, width: isMobile ? '100%' : undefined }}>
          <Field
            label={<>Порог молчания, мин <span style={{ fontWeight: 400, color: C.textMuted }}>5–240</span></>}
            hint="Пусто — как в проекте: 20 мин. Это порог тишины, а не лимит длины хода."
            error={bad ? STALL_RANGE_ERROR : undefined}
          >
            <TextField
              value={stage.stallMinutes == null ? '' : String(stage.stallMinutes)}
              onChange={v => {
                const n = parseInt(v.replace(/\D/g, ''), 10);
                // Поле набирается по цифре: диапазон проверяет stageErrors, иначе «15» не набрать.
                patch({ stallMinutes: Number.isFinite(n) ? n : null });
              }}
              inputMode="numeric"
              disabled={readOnly}
              invalid={bad}
              placeholder="как в проекте"
            />
          </Field>
        </div>
        <div role="radiogroup" aria-label="Что делать" style={{ flex: 1, minWidth: 0, width: isMobile ? '100%' : undefined, display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span style={{ fontSize: FS.sm, fontWeight: 600, color: C.textSecondary }}>Что делать</span>
          {STALL_POLICIES.map(p => {
            const card = POLICY_CARDS[p];
            const active = stage.stallPolicy === p;
            return (
              <button
                key={p}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={readOnly}
                onClick={() => patch({ stallPolicy: active ? null : p })}
                style={{
                  display: 'flex', alignItems: 'flex-start', gap: SP.sm, textAlign: 'left', padding: `${SP.sm}px ${SP.md}px`,
                  minHeight: 44, borderRadius: R.lg, fontFamily: FONT.sans, cursor: readOnly ? 'default' : 'pointer',
                  border: `1px solid ${active ? C.accent : C.border}`, background: active ? C.accentLight : C.bgWhite,
                }}
              >
                <span aria-hidden style={{
                  flexShrink: 0, marginTop: 3, width: 14, height: 14, borderRadius: R.full, boxSizing: 'border-box',
                  border: `${active ? 4 : 1}px solid ${active ? C.accent : C.border}`, background: C.bgWhite,
                }} />
                <span style={{ minWidth: 0 }}>
                  <span style={{ display: 'block', fontSize: FS.sm, fontWeight: 600, color: C.textHeading }}>{card?.title ?? p}</span>
                  <span style={{ display: 'block', fontSize: FS.xs, color: C.textMuted }}>{card?.text}</span>
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
