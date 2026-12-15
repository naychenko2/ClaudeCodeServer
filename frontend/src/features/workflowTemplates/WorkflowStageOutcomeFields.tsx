// «Оркестратору после доклада» (фича 446f75cc, контракт v1 «Контракт JSON — подсказки
// по исходам доклада (v1)», макет stage-texts-v2): общий текст и варианты реакции по
// исходам доклада. Для каждого исхода используется ровно один текст — точный ключ →
// общий → стандартная подсказка (контракт §3); выбор делает сервер, здесь только
// черновик и его проверка до отправки.
//
// Где что живёт: черновики вариантов — в этапе (onReportPromptsByOutcome, ключ — исход)
// и уходят на сервер только через patch → normalizeForSave (значение тримвится, пустые
// записи убираются, объект шлётся хотя бы {}); «вкладка» (какой вариант открыт), карта
// отменённых очисток и предложение о несовместимых вариантах — локальное состояние
// блока, в шаблон не пишутся (контракт шага F2). Родитель монтирует блок по ключу
// outcomeFieldsKey(stage), поэтому черновики и отмены не перетекают на другой этап;
// при смене показанного шаблона настройка этапа размонтируется вовсе.
//
// Особые режимы (§8.2 контракта): merge — блок не рисуется (у этапа остаётся одно поле
// «Исполнителю при постановке»); interview/cut/design/plan — общий текст без вариантов
// с подписью-исключением. Режим поиска (noVerdict) — только у review; смена роли или
// режима при несовместимых непустых вариантах останавливается (incompatibleOutcomeKeys)
// и предлагает вернуться или очистить их явно.
//
// Лимиты (контракт §1): 600 единиц UTF-16 после trim — ошибка (сохранение закрыто,
// его блок — stageErrors/canSave), 501–599 — предупреждение, 600 — «Достигнут лимит».
// Счётчик — после обрезки краёв, в единицах UTF-16 (тот же подсчёт, что у сервера).

import { useEffect, useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { C, FIELD, FONT, FS, R, SP } from '../../lib/design';
import { Button, Field, Notice, TextArea, Toggle } from '../../components/ui';
import { useIsMobile } from '../../lib/breakpoints';
import {
  ON_REPORT_PROMPT_LIMIT, ON_REPORT_PROMPT_RECOMMENDED, REPORT_OUTCOME_NAMES,
  reportOutcomeKeys, reportOutcomeName,
} from './workflowTemplateModel';
import type { WorkflowStage } from './types';

// Подписи состояний поля (макет stage-texts-v2, feedback()): превышение, лимит,
// рекомендация. Пустое поле — своя подпись (emptyNote), её передаёт вызывающий.
const LIMIT_TEXT = 'Достигнут лимит. Сохранить можно.';
const WARN_TEXT = `Лучше уложиться в ${ON_REPORT_PROMPT_RECOMMENDED} знаков. Сохранить можно.`;
const overText = (len: number): string =>
  `Сократите текст до ${ON_REPORT_PROMPT_LIMIT} знаков. Лишних знаков: ${len - ON_REPORT_PROMPT_LIMIT}.`;

// Подпись-исключение (§8.2 контракта): у ролей без вариантов общий текст остаётся,
// но доставка при таком результате не обещается. У merge блок не рисуется вовсе.
const RESULT_CARD_EXCEPTION = 'Если результат показан только в карточке, оркестратор не получит подсказку.';
const EXCEPTIONS: Record<string, string> = {
  interview: 'Здесь исходы не настраиваются. Интервью ведётся в основном чате.',
  cut: RESULT_CARD_EXCEPTION,
  design: RESULT_CARD_EXCEPTION,
  plan: RESULT_CARD_EXCEPTION,
};

// Ключ монтажа блока: этап в границах шаблона. Родитель ставит его в key, поэтому
// смена этапа (даже на этап той же роли) пересоздаёт блок: открытая «вкладка» и отмены
// очистки не перетекают. Смена шаблона настройку размонтирует целиком (selectedStageId
// сбрасывается при open()), поэтому id шаблона в ключ не нужен.
export function outcomeFieldsKey(stage: WorkflowStage): string {
  return `${stage.id ?? ''}|${stage.role}`;
}

// Смена роли или режима поиска против вариантов этапа (макет: «остановить смену,
// предложить вернуться или явно очистить их»). null — смена проходит: непустых
// несовместимых записей нет. Иначе — список ключей, которые станут недопустимыми
// (в том числе у роли без вариантов: любой ключ). Пустые записи не считаются:
// стирать нечего, данные не теряются.
export function incompatibleOutcomeKeys(
  stage: WorkflowStage,
  next: { role?: string | null; noVerdict?: boolean | null },
): string[] | null {
  const dict = stage.onReportPromptsByOutcome;
  if (!dict) return null;
  const role = (next.role ?? stage.role ?? '').trim();
  const noVerdict = next.noVerdict === undefined ? stage.noVerdict : next.noVerdict;
  const allowed = reportOutcomeKeys(role, noVerdict);
  const bad = Object.keys(dict).filter(
    k => !allowed.includes(k) && (dict[k] ?? '').trim() !== '',
  );
  return bad.length > 0 ? bad : null;
}

// Строка отказа про конкретный вариант (адресная метка этапа, контракт §4). Форматов
// два: сервер печатает КЛЮЧ латиницей — «ключ исхода «returned»…» (WorkflowRules.cs:282),
// «текст исхода «done»…» (:284); валидатор клиента — русское НАЗВАНИЕ — «исход
// «Возвращено»…» (workflowTemplateModel.ts:322,325). Регулярка берёт токен из обоих:
// у сервера слово в родительном падеже («исхода»), у валидатора — в именительном
// («исход»). Разрешение — сначала по ключу, потом по названию. null — строка не про
// вариант (в том числе «неизвестный ключ исхода «foo»»: варианта с таким ключом нет).
const OUTCOME_LINE_RE = /исход[а]? «([^»]+)»/;
export function serverErrorOutcomeKey(line: string): string | null {
  const m = OUTCOME_LINE_RE.exec(line);
  if (!m) return null;
  for (const key of Object.keys(REPORT_OUTCOME_NAMES)) {
    if (key === m[1]) return key;                        // формат сервера: ключ
    if (REPORT_OUTCOME_NAMES[key] === m[1]) return key; // формат валидатора: название
  }
  return null;
}

export interface StageOutcomeFieldsProps {
  stage: WorkflowStage;
  readOnly: boolean;
  patch: (p: Partial<WorkflowStage>) => void;
  // Отказ сервера строками (400 или подсказки валидатора) с меткой этапа: строки в
  // формате ключа сервера («ключ исхода «returned»», «текст исхода «done»…») или
  // названия валидатора («исход «Возвращено»…») привязываются к карточке и полю
  // своего варианта. Передаётся редактором из сводки ошибок (F3).
  serverErrors?: readonly string[];
  // Сигнал редактора (F3): клик по строке сводки «Исправьте поле …» открывает этот
  // вариант (key — ключ исхода) или общий текст (key — null) и ставит фокус в поле.
  // Новое значение на каждый клик; эффект срабатывает только по смене сигнала.
  outcomeJump?: { key: string | null } | null;
}

// Блок «Оркестратору после доклада» (фича 446f75cc, шаг F2): общий текст, выбор
// «Редактировать текст для…», одно поле варианта со счётчиком, очистка с отменой,
// режим поиска у review и остановка несовместимых смен. Правка идёт только через
// patch — запросов и записи в стор у блока нет.
export function StageOutcomeFields({
  stage, readOnly, patch, serverErrors, outcomeJump,
}: StageOutcomeFieldsProps): React.ReactElement | null {
  const isMobile = useIsMobile();
  // Локальное состояние блока — в шаблон не пишется (контракт F2). Хуки — до любых
  // ранние выходов: их число от рендера к рендеру постоянно.
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [undo, setUndo] = useState<Record<string, string>>({});
  const [conflict, setConflict] = useState<{ keys: string[]; next: boolean } | null>(null);
  const commonHostRef = useRef<HTMLDivElement | null>(null);
  const variantHostRef = useRef<HTMLDivElement | null>(null);
  // F3: клик по строке сводки — открыть нужный вариант и поставить фокус в поле. Поле
  // варианта — один узел textarea на все ключи (React переиспользует элемент,
  // меняются содержимое и подпись), поэтому фокус не теряется после setActiveKey:
  // ключ ставится, фокус — сразу, поле остаётся в DOM. Эффект срабатывает только по
  // смене сигнала: ручные вкладки и правки фокус не перехватывают.
  useEffect(() => {
    if (!outcomeJump) return;
    const k = outcomeJump.key;
    const keys = reportOutcomeKeys((stage.role ?? '').trim(), stage.noVerdict);
    const host = k === null ? commonHostRef.current : keys.includes(k) ? variantHostRef.current : null;
    if (host === null) return;
    if (k !== null) setActiveKey(k);
    const ta = host.querySelectorAll('textarea')[0] as HTMLTextAreaElement | undefined;
    ta?.focus();
    // stage/activeKey в зависимостях намеренно нет: сигнал срабатывает один раз на клик.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [outcomeJump]);

  const role = (stage.role ?? '').trim();
  // merge — только «исполнителю при постановке»: ни общего текста реакции, ни вариантов.
  if (role === 'merge') return null;

  const keys = reportOutcomeKeys(role, stage.noVerdict);
  const simple = keys.length === 0; // cut, design, plan, interview
  const dict = stage.onReportPromptsByOutcome ?? {};
  const common = stage.onReportPrompt ?? '';
  const commonLen = common.trim().length;

  // Открытый вариант: сохранённый выбор, если он ещё допустим (смена режима сузила
  // список), иначе первый ключ. При пустом списке вариантов — null.
  const active = activeKey !== null && keys.includes(activeKey) ? activeKey : (keys[0] ?? null);

  // ─── Подсказка состояния поля (макет feedback()) ───
  const lenFeedback = (len: number, emptyNote: string | null): { text: string | null; color: string } => {
    if (len > ON_REPORT_PROMPT_LIMIT) return { text: overText(len), color: C.dangerText };
    if (len === ON_REPORT_PROMPT_LIMIT) return { text: LIMIT_TEXT, color: C.warningText };
    if (len > ON_REPORT_PROMPT_RECOMMENDED) return { text: WARN_TEXT, color: C.warningText };
    if (len === 0 && emptyNote !== null) return { text: emptyNote, color: C.textMuted };
    return { text: null, color: C.textMuted };
  };

  const commonOver = commonLen > ON_REPORT_PROMPT_LIMIT;
  const commonFb = lenFeedback(
    commonLen,
    'Если нет и своего текста, останутся только стандартные правила.',
  );

  // ─── Ошибки сервера по вариантам: у карточки и у поля своего варианта ───
  const errorLines = (serverErrors ?? []).filter(l => serverErrorOutcomeKey(l) !== null);
  const errorKeys = new Set(errorLines.map(l => serverErrorOutcomeKey(l) ?? ''));
  const activeErrorText = active !== null && errorKeys.has(active)
    ? errorLines.filter(l => serverErrorOutcomeKey(l) === active).join(' ')
    : null;

  // ─── Правка вариантов ───
  const setVariant = (key: string, value: string) => {
    patch({ onReportPromptsByOutcome: { ...dict, [key]: value } });
    // Новый ввод гасит отмену очистки: возвращать старое уже незачем.
    setUndo(u => {
      if (!(key in u)) return u;
      const next = { ...u };
      delete next[key];
      return next;
    });
  };
  const activeRaw = active === null ? '' : (dict[active] ?? '');
  const activeLen = activeRaw.trim().length;
  const activeOver = activeLen > ON_REPORT_PROMPT_LIMIT;
  // Пустой вариант: «Не задано — берётся общий текст»; общий пуст — и он.
  const activeEmptyNote = (active !== null && undo[active] !== undefined ? 'Вариант очищен. ' : '')
    + 'Не задано — берётся общий текст'
    + (commonLen === 0 ? '. Он тоже пуст.' : '');
  const activeFb = lenFeedback(activeLen, activeEmptyNote);
  const activeHint = activeFb.text !== null
    ? activeFb
    : activeErrorText !== null
      ? { text: activeErrorText, color: C.dangerText }
      : { text: null, color: C.textMuted };
  // «Очистить вариант» недоступно, когда стирать нечего и отмены нет.
  const clearDisabled = active === null
    || ((dict[active] ?? '').trim() === '' && undo[active] === undefined);
  const onClearToggle = () => {
    if (active === null || readOnly) return;
    const prev = undo[active];
    if (prev !== undefined) {
      // Отмена очистки: возврат полный, запись прежней.
      patch({ onReportPromptsByOutcome: { ...dict, [active]: prev } });
      setUndo(u => {
        const next = { ...u };
        delete next[active];
        return next;
      });
      return;
    }
    setUndo(u => ({ ...u, [active]: activeRaw }));
    patch({ onReportPromptsByOutcome: { ...dict, [active]: '' } });
  };

  // ─── Режим поиска (только review) и остановка несовместимых смен ───
  const onModeChange = (v: boolean) => {
    if (readOnly) return;
    const bad = incompatibleOutcomeKeys(stage, { noVerdict: v });
    if (bad !== null) {
      // Смена остановлена: предложить вернуться или очистить варианты явно.
      setConflict({ keys: bad, next: v });
      return;
    }
    setConflict(null);
    setUndo({});
    patch({ noVerdict: v });
  };
  const applyConflict = () => {
    if (conflict === null) return;
    // Явная очистка: несовместимые записи удаляются, смена режима применяется.
    const next = { ...dict };
    for (const k of conflict.keys) delete next[k];
    patch({ onReportPromptsByOutcome: next, noVerdict: conflict.next });
    setConflict(null);
    setUndo({});
  };

  const counterStyle = (over: boolean, warn: boolean): React.CSSProperties => ({
    fontFamily: FONT.mono, fontSize: FS.xs, flexShrink: 0, whiteSpace: 'nowrap',
    color: over ? C.dangerText : warn ? C.warningText : C.textMuted,
  });
  const counterText = (len: number, over: boolean): string =>
    (over ? 'Ошибка · ' : '') + `${len}/${ON_REPORT_PROMPT_LIMIT}`;

  const exception = EXCEPTIONS[role] ?? null;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: SP.md, minWidth: 0 }}>
      <span style={{ fontFamily: FONT.sans, fontSize: FS.md, fontWeight: 600, color: C.textHeading }}>
        Оркестратору после доклада
      </span>
      <span style={{ fontSize: FS.sm, color: C.textSecondary }}>
        {simple
          ? `Рекомендуем 300–${ON_REPORT_PROMPT_RECOMMENDED} знаков.`
          : 'Для каждого исхода используется один текст: свой или общий. Рекомендуем 300–500 знаков.'}
      </span>

      {/* Общий текст: виден всегда — его берут все исходы без своего текста. */}
      <Field label="Общий текст">
        <div ref={commonHostRef} style={{ display: 'flex', flexDirection: 'column', gap: SP.xs, minWidth: 0 }}>
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <span
              data-outcome-counter="common"
              style={counterStyle(commonOver, !commonOver && commonLen > ON_REPORT_PROMPT_RECOMMENDED)}
            >
              {`${commonLen}/${ON_REPORT_PROMPT_LIMIT}`}
            </span>
          </div>
          <TextArea
            value={common}
            onChange={v => patch({ onReportPrompt: v })}
            readOnly={readOnly}
            autoGrow
            minHeight={80}
            maxHeight={320}
            placeholder="Что сверить перед следующим действием…"
            ariaLabel="Оркестратору после доклада: общий текст"
            invalid={commonOver}
            style={commonOver ? { border: `1px solid ${C.dangerBorder}` } : undefined}
          />
          {/* Об изменении состояния объяняем живым region'ом, а не о каждом знаке. */}
          {commonFb.text !== null && (
            <span aria-live="polite" style={{ fontSize: FS.xs, color: commonFb.color }}>{commonFb.text}</span>
          )}
        </div>
      </Field>

      {exception !== null && (
        <div data-outcome-exception="" style={{
          fontSize: FS.sm, color: C.warningText, background: C.warningBg,
          borderLeft: `2px solid ${C.warningText}`, borderRadius: R.md,
          padding: `${SP.sm}px ${SP.md}px`,
        }}>
          {exception}
        </div>
      )}

      {/* Режим поиска — только у review (у прочих ролей noVerdict — ошибка разметки). */}
      {role === 'review' && (
        <div style={{ display: 'flex', gap: SP.md, alignItems: 'flex-start' }}>
          <Toggle
            checked={stage.noVerdict === true}
            disabled={readOnly}
            ariaLabel="Режим поиска"
            onChange={onModeChange}
          />
          <span style={{ minWidth: 0, flex: 1 }}>
            <b style={{ color: C.textHeading, fontSize: FS.sm }}>Режим поиска</b>
            <span style={{ display: 'block', fontSize: FS.xs, color: C.textMuted, marginTop: 2 }}>
              Этап поиска закрывается без вердикта — единственный возможный исход подсказки, поисковый.
            </span>
          </span>
        </div>
      )}

      {/* Несовместимая смена режима: остановлена, предложены возврат или явная очистка. */}
      {conflict !== null && (
        <Notice
          tone="warning"
          icon={AlertTriangle}
          title={`Несовместимые варианты: ${conflict.keys.map(k => `«${reportOutcomeName(k)}»`).join(', ')}.`}
          action={
            <div style={{ display: 'flex', gap: SP.sm, flexWrap: 'wrap' }}>
              <Button variant="ghost" size="sm" dataTestId="outcome-conflict-back" onClick={() => setConflict(null)}>
                Вернуться
              </Button>
              <Button variant="secondary" size="sm" dataTestId="outcome-conflict-clear" onClick={applyConflict}>
                Очистить и продолжить
              </Button>
            </div>
          }
        >
          Смена режима не применена: вернитесь или очистите эти варианты явно.
        </Notice>
      )}

      {/* Выбор варианта: карта-радио со счётчиком каждого; открыт один — его поле ниже. */}
      {!simple && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm, minWidth: 0 }}>
          <span style={{ fontSize: FS.sm, fontWeight: 600, color: C.textSecondary }}>
            Редактировать текст для…
          </span>
          <div
            role="radiogroup"
            aria-label="Редактировать текст для…"
            style={{
              display: 'grid', gap: SP.sm,
              gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : 'repeat(2, minmax(0, 1fr))',
            }}
          >
            {keys.map(k => {
              const len = (dict[k] ?? '').trim().length;
              const over = len > ON_REPORT_PROMPT_LIMIT;
              const err = errorKeys.has(k);
              const chosen = k === active;
              return (
                <button
                  key={k}
                  type="button"
                  role="radio"
                  aria-checked={chosen}
                  aria-label={reportOutcomeName(k)}
                  data-outcome-key={k}
                  onClick={() => setActiveKey(k)}
                  style={{
                    display: isMobile ? 'grid' : 'flex',
                    gridTemplateColumns: isMobile ? 'auto minmax(0, 1fr)' : undefined,
                    alignItems: isMobile ? 'start' : 'center',
                    gap: SP.sm, textAlign: 'left',
                    padding: `${SP.sm}px ${SP.md}px`,
                    minHeight: isMobile ? FIELD.heightMobile : 40,
                    borderRadius: R.lg, fontFamily: FONT.sans, fontSize: FS.sm,
                    cursor: readOnly ? 'default' : 'pointer',
                    border: `1px solid ${err
                      ? (chosen ? C.dangerText : C.dangerBorder)
                      : chosen ? C.accent : C.border}`,
                    background: chosen ? C.accentLight : C.bgWhite,
                    color: C.textHeading,
                    fontWeight: chosen ? 600 : 400,
                  }}
                >
                  <span aria-hidden style={{
                    flexShrink: 0, marginTop: 2, width: 14, height: 14, borderRadius: R.full, boxSizing: 'border-box',
                    border: `${chosen ? 4 : 1}px solid ${err ? C.dangerText : chosen ? C.accent : C.border}`,
                    background: C.bgWhite,
                  }} />
                  <span style={{ minWidth: 0, gridColumn: isMobile ? 2 : undefined }}>{reportOutcomeName(k)}</span>
                  <span
                    data-outcome-counter={k}
                    style={{
                      ...counterStyle(over, !over && len > ON_REPORT_PROMPT_RECOMMENDED),
                      ...(isMobile ? { gridColumn: 2 } : { marginLeft: 'auto' }),
                    }}
                  >
                    {counterText(len, over)}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Поле открытого варианта: одно на все ключи; счётчик варианта — на карточке. */}
          {active !== null && (
            <Field label={reportOutcomeName(active)}>
              <div ref={variantHostRef} style={{ display: 'flex', flexDirection: 'column', gap: SP.xs, minWidth: 0 }}>
                {!readOnly && (
                  <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                    <Button
                      variant="ghost"
                      size="md"
                      disabled={clearDisabled}
                      dataTestId="clear-outcome"
                      style={isMobile ? { minHeight: FIELD.heightMobile } : undefined}
                      onClick={onClearToggle}
                    >
                      {undo[active] !== undefined ? 'Отменить очистку' : 'Очистить вариант'}
                    </Button>
                  </div>
                )}
                <TextArea
                  value={activeRaw}
                  onChange={v => setVariant(active, v)}
                  readOnly={readOnly}
                  autoGrow
                  minHeight={80}
                  maxHeight={320}
                  placeholder="Что проверить именно в этом случае…"
                  ariaLabel={`Оркестратору после доклада: ${reportOutcomeName(active)}`}
                  invalid={activeOver || activeErrorText !== null}
                  style={activeOver || activeErrorText !== null
                    ? { border: `1px solid ${C.dangerBorder}` }
                    : undefined}
                />
                {activeHint.text !== null && (
                  <span data-outcome-hint="" aria-live="polite" style={{ fontSize: FS.xs, color: activeHint.color }}>
                    {activeHint.text}
                  </span>
                )}
              </div>
            </Field>
          )}
        </div>
      )}
    </div>
  );
}