// Блок «Ночной разбор» настроек вики (F2; макет llm-wiki-v2 «Срез Ф2 02.11»,
// docs/mockups/llm-wiki-v2-proposal.md — тексты и ошибки оттуда слово в слово).
// Данные — тот же снимок настроек стора, что у блока «Применение» (loadWikiSettings /
// useWikiSettings / putWikiNightly, шаг F1): стор оптимистичен и сам откатывает при
// отказе; блок только вызывает стор и показывает его состояния.
//
// Состояния: загрузка (снимка ещё нет) — скелетон; отказ чтения — плашка с «Повторить»;
// тумблер выключен — info-плашка, поля ниже затемнены, но правятся (макет); lastNight
// отсутствует — карточка «Ночного разбора ещё не было» (текст по состоянию тумблера);
// lastNight есть — карточка итога и предупреждение по исходу (тексты — wikiLabels).
//
// Чего в блоке нет намеренно:
// — имени модели и движка при пустом списке исполнителей: контракту настроек имени поля нет
//   (снимок WikiSettingsSnapshot), блок называет только места и кто их назначает («Qwen3.8-27B»
//   в макете — пример макета); вторая фраза подсказки записки («локальная модель…») — только
//   когда модель локальная, фронт этого не знает. При непустом списке исполнителей (W8b)
//   имена — подписи из админского списка: «Чем разбирать» показывает их строкой только для
//   чтения, карточка итога — разбивку попыток;
// — времён остановки («Закончилась в 05:12»): date в контракте — DateOnly без времени
//   (WikiNightlyService.FormatDate), поля времени остановки нет — придумывать нечем.
//
// Ошибки ввода — локальные, до запроса (записка: Field с ошибкой): равные часы окна,
// число ≤ 0, выше потолка. Числовые поля пишутся черновиком и уходят PUT'ом на blur:
// «7000» посреди набора «700000» — уже допустимое значение, отправлять его по каждой
// букве значило бы PUT на каждую цифру. Отказ сохранения — стор откатил оптимистичное, полю
// остаётся показать прежнее значение, блок называет отказ (записка: «Не сохранилось —
// попробуйте ещё раз.»).
//
// onOpenInbox / onOpenJournal — переходы к «Входящим» и «Журналу»: смена подвкладки —
// состояние контейнера (F3). Без колбэка блок кнопки не рисует: кнопка, которая ничего
// не делает, хуже отсутствия кнопки.

import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import { AlertTriangle, Clock, Inbox, Lock } from 'lucide-react';
import {
  C, FONT, FS, R, SHADOW, SP,
  WikiError,
  loadWikiSettings, loadWikiTree, putWikiNightly, runWikiNightlyNow, useWikiSettings, useWikiTree,
  type WikiLastNight, type WikiNightlyOutcome, type WikiNightlyPatch, type WikiSettingsSnapshot,
  Field, TextField,
} from 'aihome_shell/kit';
import { Button } from '../../../components/ui/Button';
import { ConfirmDialog } from '../../../components/ui/ConfirmDialog';
import { Notice } from '../../../components/ui/Notice';
import { ProgressBar } from '../../../components/ui/ProgressBar';
import { Select } from '../../../components/ui/Select';
import { Toggle } from '../../../components/ui/Toggle';
import { ICON_SIZE, ICON_STROKE } from '../../../components/ui/icons';
import {
  NIGHTLY_COMPLETED_LINE, NIGHTLY_MAX_PACKAGES, NIGHTLY_MAX_TOKENS, NIGHTLY_NONE_TITLE,
  NIGHTLY_RUN_ASK_TITLE, NIGHTLY_RUN_BUSY, NIGHTLY_RUN_BUTTON, NIGHTLY_RUN_CONFIRM,
  NIGHTLY_RUN_OFF_HINT, nightlyRejectedLine, nightlyRunAskText, nightlyRunRefusalText,
  nightOutcomeNotice, nightlyNoneText,
} from './wikiLabels';
import { plural } from '../../../lib/plural';
import { useWikiNarrow } from './useWikiNarrow';

// ─── Формат и разбор чисел ───

const pad2 = (n: number) => String(n).padStart(2, '0');

// Разделение — обычный пробел: toLocaleString('ru-RU') даёт NBSP, и сравнение с
// текстами записки («700 000») не должно зависеть от невидимого символа
const fmtNum = (n: number): string => String(Math.trunc(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
const parseNum = (s: string): number | null => {
  const digits = s.replace(/\D/g, '');
  return digits ? Number(digits) : null;
};

// «Прошлая ночь · 26 → 27.10»: ночь идёт от дня перед датой прохода до самой даты
// (date — бэковый DateOnly 'yyyy-MM-dd', проход ставится после успеха — N7b). Дата
// нечитаемая — суффикса нет. Разбор по UTC: дата строки не должна съезжать от пояса
// прогона.
function nightRangeText(date: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return '';
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (Number.isNaN(d.getTime())) return '';
  const prev = new Date(d.getTime() - 86_400_000);
  return ` · ${prev.getUTCDate()} → ${d.getUTCDate()}.${pad2(d.getUTCMonth() + 1)}`;
}

// ─── Сетки (М3, принцип П1): узко = ширина контейнера, не окна ───

// Сетка полей: узко — одна колонка (в панели 340 px две колонки по ~145 px: единицы
// прилипают к полю, тексты ошибок переносятся в 3–4 строки); широко — как было.
// Та же сетка держит блок «Чем разбирать».
export function nightlyFieldCols(narrow: boolean): string {
  return narrow ? '1fr' : '1fr 1fr';
}

// Сетка итога ночи: узко — две колонки (в панели 340 px пять клеток по ~60 px, подписи
// «ждут вас во «Входящих»» ломаются по слогам); широко — как было, все клетки в ряд.
export function lastNightCols(narrow: boolean, cells: number): string {
  return narrow ? '1fr 1fr' : `repeat(${cells}, 1fr)`;
}

// ─── Валидация числовых полей (зеркало бэкового IsValidNightly) ───

type NumKey = 'maxPackagesPerNight' | 'maxPackagesPerSection' | 'inputTokenBudget';

const NUM_MAX: Record<NumKey, number> = {
  maxPackagesPerNight: NIGHTLY_MAX_PACKAGES,
  maxPackagesPerSection: NIGHTLY_MAX_PACKAGES,
  inputTokenBudget: NIGHTLY_MAX_TOKENS,
};

// Тексты — по записке («Срез Ф2 02.11»); «на раздел» бэк мерит тем же потолком, что и
// «на всю вики» (IsValidNightly), поэтому и причина та же
const OVER_MAX_TEXT: Record<NumKey, string> = {
  maxPackagesPerNight: `Не больше ${NIGHTLY_MAX_PACKAGES} — иначе ночь упрётся в лимит «Решений»`,
  maxPackagesPerSection: `Не больше ${NIGHTLY_MAX_PACKAGES} — иначе ночь упрётся в лимит «Решений»`,
  inputTokenBudget: `Не больше ${fmtNum(NIGHTLY_MAX_TOKENS)}`,
};

// ─── Мелкие блоки ───

function LoadingSkeleton() {
  const bar = (w: number) => (
    <div key={w} style={{ height: 10, width: `${w}%`, background: C.bgInset, borderRadius: R.sm, margin: `${SP.md}px 0` }} />
  );
  return <div style={{ padding: SP.md, opacity: 0.7 }} aria-hidden>{bar(60)}{bar(85)}{bar(45)}</div>;
}

const CARD: CSSProperties = {
  padding: SP.md, border: `1px solid ${C.border}`, borderRadius: R.md,
  background: C.bgPanel, boxShadow: SHADOW.card,
};

const SECTION_H3 = { margin: `${SP.lg}px 0 ${SP.xs}px`, fontSize: FS.md, color: C.textHeading } as const;

// Иконка предупреждения по исходу: окно и выключение — часы, сбой — тревога,
// «Входящие» — их икона (макет рисует Clock/Inbox для warning-исходов)
const OUTCOME_ICON: Record<WikiNightlyOutcome, typeof Clock> = {
  budget: Clock,
  open_limit: Inbox,
  window_closed: Clock,
  disabled_midway: Clock,
  error: AlertTriangle,
  completed: Clock, // карточка completed — без предупреждения, иконка не используется
};

function kvCell(v: number, label: string) {
  return (
    <div key={label}>
      <div style={{ fontSize: FS.lg, fontWeight: 600, color: C.textHeading }}>{v}</div>
      <div style={{ fontSize: FS.xs, color: C.textMuted }}>{label}</div>
    </div>
  );
}

// Цена вызовов судья (J-F3, доработка по приёмке Веры b0065470): два знака после точки;
// сумма больше нуля, но меньше цента — «<$0.01» (0.0065 показывать как «$0.01» — неправда:
// toFixed округляет вверх и карточка приписывает ночи несуществующий цент); ровно ноль —
// «$0.00». Та же форма — в бэковом уведомлении (правит Денис, та же постановка J-F3).
const fmtUsd = (v: number): string => {
  if (v <= 0) return '$0.00';
  if (v < 0.01) return '<$0.01';
  return `$${v.toFixed(2)}`;
};

// Имена моделей судья для строки карточки (S4): список без дублей в порядке DTO — бэк
// уже собирает его по первому появлению (WikiNightlyService.Pass.cs:485-486), своей
// сортировки здесь нет. 'unknown' — метка бэка «вердикт вынесен, имени модель не назвала»
// (WikiJudgeSweep.cs:105): человеку — словами.
const judgeModelNames = (models: string[]): string[] =>
  models.map((m) => (m === 'unknown' ? 'движок не сообщил имя' : m));

// Сводка облачного судья этой ночи (J-F3, форма по доработке 12.11): «Судья: принял K,
// отклонил L; вызовов N, $X» — по полям J-F0 (WikiLastNight, J-J4). Показывается только
// при judgeCalls>0 и когда проход не встал (ниже — warning по judgeFirstFailure вместо
// сводки): без вызова модели судья ничего не делал — строки о нём нет. Кодовые
// отказы в неё не входят — их отдельная строка ниже. Та же сводка в бэковом уведомлении
// собрана в Title (WikiNightlyService.cs:999-1000) — здесь она той же мысли, но по форме
// этой карточки.
// S4: при диагностике (judgeModels непустой) сводка называет модели: «Судья (qwen, gemma):
// …». null (старый итог — «диагностики не собирали») и пустой список (поле есть, моделей
// нет) — прежняя форма без скобок: «не измерено» — не то, что карточка говорит человеку.
const judgeSummaryLine = (l: WikiLastNight): string => {
  const models = l.judgeModels;
  const who = models && models.length > 0 ? ` (${judgeModelNames(models).join(', ')})` : '';
  return `Судья${who}: принял ${l.judgeApplied}, отклонил ${l.judgeRejected}; вызовов ${l.judgeCalls}, ${fmtUsd(l.judgeCostUsd)}`;
};

// S4: проход судьи не доведён (judgeFirstFailure непустая) — вместо сводки warning с
// диагностикой: маршруты, которыми шли обращения, сколько операций ещё ждут решения,
// первая причина сбоя; при частичном успехе — и фактически ответившие модели. Бэк
// говорит то же в уведомлении (NotificationBody, WikiNightlyService.cs:834-839) — здесь
// та же мысль формой строки карточки. Строка «ждут решения» (judgeDeferredLine) при
// этом остаётся отдельной: она про число и его причину, эта — про то, чем и где проход
// встал; пустые части не дописываются («маршрутов нет» говорить нечего — тот же приём,
// что на бэке).
const judgeFailureLine = (l: WikiLastNight): string => {
  const parts = [
    l.judgeRoutes && l.judgeRoutes.length > 0 ? `маршруты: ${l.judgeRoutes.join(', ')}` : '',
    l.judgeModels && l.judgeModels.length > 0 ? `ответили: ${judgeModelNames(l.judgeModels).join(', ')}` : '',
    l.judgeDeferred > 0 ? `ждут решения: ${l.judgeDeferred}` : '',
    `первая причина: ${l.judgeFirstFailure ?? ''}`,
  ].filter(Boolean);
  return `Судья не доведён (${parts.join('; ')})`;
};

// «Отклонено кодом: C» — отдельная строка (доработка J-F3 по приёмке Веры): код отклоняет
// операции сам, без судья, — в его сводку эти числа не входят. Показывается при
// codeRejected>0; при нуле сказать нечего (тот же приём, что с «отказано N»).
const codeRejectedLine = (c: number): string => `Отклонено кодом: ${c}`;

// «Судья недоступен — ждут решения: M» — форма Софьи 12.11, как в бэковом уведомлении
// (NotificationBody, WikiNightlyService.cs:959): «M операций ждут» читается обрывком
// фразы; здесь — та же строка с заглавной, как отдельная строка карточки.
// S4: при категории причины «execution_frozen» бэк называет настоящую причину отложенных
// («среда исполнения была заморожена — ждут решения: N», WikiNightlyService.cs:807-811) —
// здесь та же мысль той же формой строки карточки; без категории — прежняя строка.
const judgeDeferredLine = (m: number, cause?: string): string =>
  cause === 'execution_frozen'
    ? `Среда исполнения была заморожена — ждут решения: ${m}`
    : `Судья недоступен — ждут решения: ${m}`;

// «00:41» из DateTimeOffset-строки бэка (ISO со смещением): локальное время машины, ЧЧ:ММ.
// Пустая или нечитаемая строка — суффикса нет (тот же приём, что у nightRangeText: нечем)
const localClockText = (iso: string | null | undefined): string => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};

// Строка одного исполнителя в разбивке итога (W8b): «Qwen 27B: 7 попыток»; у выбывшего —
// «…, выбыл в 00:41». analyzed — число ПОПЫТОК, не чатов (доработка бэка W5 №2): чат,
// отказанный мёртвым движком, добирает другой — его разбор посчитан на обоих. Склонение —
// через общий plural (в wikiLabels своего хелпера склонений нет).
const executorLine = (e: { title: string; analyzed: number; withdrawnAt?: string | null }): string => {
  const clock = localClockText(e.withdrawnAt);
  return `${e.title}: ${e.analyzed} ${plural(e.analyzed, 'попытка', 'попытки', 'попыток')}${clock ? `, выбыл в ${clock}` : ''}`;
};

// «отказано N» — пятая метрика итога (WN-6b): отказанные разборы среди analyzed
// (WikiNightlyService.cs:117-119). Не голое число, как остальные: слово с числом одной строкой,
// подпись называет связь с соседней метрикой («из разобранного» — ровно то, что считает бэк)
function rejectedCell(n: number) {
  return (
    <div key="rejected">
      <div style={{ fontSize: FS.lg, fontWeight: 600, color: C.textHeading }}>{nightlyRejectedLine(n)}</div>
      <div style={{ fontSize: FS.xs, color: C.textMuted }}>из разобранного</div>
    </div>
  );
}

// Итог прошлой ночи: предупреждение по исходу (тексты — wikiLabels), карточка четырёх
// чисел и оценочный расход («≈»: оценка, не факт — ProgressBar estimate: пунктир).
function LastNightBlock({ last, snapshot, narrow, onOpenInbox, onOpenJournal }: {
  last: WikiLastNight;
  snapshot: WikiSettingsSnapshot;
  /** Узкость контейнера блока (М3, П1): из useWikiNarrow, не из ширины окна */
  narrow: boolean;
  onOpenInbox?: () => void;
  onOpenJournal?: () => void;
}) {
  const notice = nightOutcomeNotice(last.outcome, last);
  // «≈ N из M» и полоса — против ТЕКУЩЕГО «Бюджета за ночь» (решение F4, хвост R-F2 (4)):
  // файла с бюджетом на момент той ночи нет (N7c — только estTokens), а текущий человек
  // видит в поле рядом; сравнение честно ровно в эту сторону и сказано в title строки
  const budget = Math.max(1, snapshot.nightly.inputTokenBudget);
  const pct = Math.max(0, Math.min(100, Math.round((last.estTokens / budget) * 100)));
  // rejected — опциональное поле (старый итог без него читается «ничего не отказано», WN-2):
  // строка появляется только при настоящем отказе
  const rejected = last.rejected ?? 0;
  const cells = [
    kvCell(last.selected, 'чатов отобрано'),
    kvCell(last.analyzed, 'разобрано'),
    kvCell(last.applied, 'пакетов применено само'),
    kvCell(last.toInbox, 'ждут вас в «Решениях»'),
    ...(rejected > 0 ? [rejectedCell(rejected)] : []),
  ];
  return (
    <>
      {notice && (
        <div style={{ marginTop: SP.md }}>
          <Notice
            tone={notice.tone}
            icon={OUTCOME_ICON[last.outcome] ?? AlertTriangle}
            title={notice.title ?? undefined}
            action={last.outcome === 'open_limit' && onOpenInbox
              ? <Button variant="secondary" size="sm" dataTestId="wiki-nightly-open-inbox" onClick={onOpenInbox}>Открыть «Решения»</Button>
              : undefined}
          >
            {notice.text}
          </Notice>
        </div>
      )}
      <div data-testid="wiki-nightly-card" style={{ ...CARD, marginTop: SP.md }}>
        <div style={{ display: 'grid', gridTemplateColumns: lastNightCols(narrow, cells.length), gap: SP.md }}>
          {cells}
        </div>
        <div
          title="Расход той ночи против текущего «Бюджета за ночь»"
          style={{ display: 'flex', gap: SP.md, alignItems: 'center', marginTop: SP.md }}
        >
          <span style={{ flex: 1, minWidth: 0 }}><ProgressBar value={pct} estimate /></span>
          <span style={{ fontFamily: FONT.mono, fontSize: FS.xs, color: C.textSecondary }}>
            ≈ {fmtNum(last.estTokens)} из {fmtNum(snapshot.nightly.inputTokenBudget)}
          </span>
        </div>
        {/* Разбивка по названным исполнителям (W8b): по строке на исполнителя, в порядке
            списка стора (не сортировать). По ходу ночи — раньше судья: это о том, кто делал
            разбор. null («не измерено», старый файл итога), [] (путь без названных
            исполнителей) и отсутствие поля — блока нет (тот же приём, что с judge-строками:
            нечего сказать — строки нет). Длинный список на мобиле переносится: ни фиксированных
            ширин, ни nowrap здесь нет. Ключ строки — engine + индекс: в файле стора до дедупа
            возможны два элемента с одним engine (хвост R-W8b п.1), один engine дал бы равные
            ключи — warning React и возможный сбой перерисовки. */}
        {last.executors && last.executors.length > 0 ? (
          <div data-testid="wiki-nightly-executors" style={{ marginTop: SP.md }}>
            {last.executors.map((e, i) => (
              <div key={`${e.engine}:${i}`} style={{ fontSize: FS.sm, color: C.textSecondary, marginTop: i === 0 ? 0 : SP.xs }}>
                {executorLine(e)}
              </div>
            ))}
          </div>
        ) : null}
        {/* J-F3 (доработка по приёмке Веры): кодовые отказы и строки судья — независимые:
            код отклоняет операции сам, без судья. Порядок — по ходу ночи: сначала то, что
            код отверг без вызова модели, затем — что осталось у судья (отложенные и его
            warning). Строка кодовых отказов — первой из judge-строк: это факт разбора. */}
        {last.codeRejected > 0 ? (
          <div data-testid="wiki-nightly-code-rejected" style={{ fontSize: FS.sm, color: C.textSecondary, marginTop: SP.md }}>
            {codeRejectedLine(last.codeRejected)}
          </div>
        ) : null}
        {/* J-F3: предупреждение об отложенных операциях — после кодовых отказов и над
            сводкой: оно о том, чего судья не сделал; цвет — warning-токен дизайн-системы */}
        {last.judgeDeferred > 0 && (
          <div data-testid="wiki-nightly-judge-deferred" style={{ fontSize: FS.sm, color: C.warningText, marginTop: SP.md }}>
            {judgeDeferredLine(last.judgeDeferred, last.judgeDeferredCause)}
          </div>
        )}
        {/* S4: диагностика несостоявшегося прохода — warning по judgeFirstFailure (маршруты,
            ждущие операции, первая причина; при частичном успехе — ответившие модели).
            После кодовых отказов и строки отложенных — тот же порядок «по ходу ночи»:
            сначала то, что код отверг без судья, затем сам судья. Сводка при warning не
            показывается: числа прохода, вставшего на полпути, — не итог. «Ночь упала до
            судьи» (outcome=error без вызовов) ложного отказа не рисует: бэк там диагностики
            не ставит (judgeFirstFailure=null, WikiNightlyService.Pass.cs:138), и при null
            этой строки нет. Длинный текст переносится: ни фиксированных ширин, ни nowrap. */}
        {last.judgeFirstFailure ? (
          <div data-testid="wiki-nightly-judge-failure" style={{ fontSize: FS.sm, color: C.warningText, marginTop: SP.md }}>
            {judgeFailureLine(last)}
          </div>
        ) : null}
        {last.judgeCalls > 0 && !last.judgeFirstFailure ? (
          <div data-testid="wiki-nightly-judge-line" style={{ fontSize: FS.sm, color: C.textSecondary, marginTop: SP.xs }}>
            {judgeSummaryLine(last)}
          </div>
        ) : null}
        <div style={{ fontSize: FS.sm, color: C.textMuted, marginTop: SP.xs }}>
          {last.outcome === 'completed' ? NIGHTLY_COMPLETED_LINE : ''}
          {onOpenJournal && (
            <Button variant="ghost" size="sm" dataTestId="wiki-nightly-open-journal" onClick={onOpenJournal}>Открыть «Журнал»</Button>
          )}
        </div>
      </div>
    </>
  );
}

// ─── Блок ───

export function WikiNightlyBlock({ onOpenInbox, onOpenJournal }: {
  /** Контейнер (F3) передаёт переход к «Входящим»: без колбэка кнопки нет */
  onOpenInbox?: () => void;
  /** …то же для «Журнала» */
  onOpenJournal?: () => void;
}) {
  const snapshot = useWikiSettings();
  // Состояние заведённости вики — из стора дерева (LI-3): поля «initialized» в DTO
  // настроек нет, и второго источника здесь быть не должно; null — дерево ещё не читали,
  // состояния не знаем, подписи нет
  const tree = useWikiTree();
  // М3 (П1): раскладка — по ширине контейнера блока, а не окна: блок живёт и в боковой
  // зоне воркспейса (340–420 px), и на окне 1280 она остаётся той же. Тач-размеры и size
  // кнопок здесь от ширины не зависят (всегда «sm») — менять нечем.
  const [panelRef, narrow] = useWikiNarrow<HTMLDivElement>();
  const [loadError, setLoadError] = useState<unknown>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  // Одна идущая правка (тумблер, окно или поле): слот стора один, вторая правка до
  // ответа первой показала бы состояние, которое бэк ещё не подтвердил
  const [busy, setBusy] = useState(false);
  // Неровное окно — не запрос, а локальная ошибка поля
  const [winError, setWinError] = useState<string | null>(null);
  // Черновик и ошибка числового поля: значение уходит на blur (не по каждой букве),
  // пока поле в работе — в нём черновик, а не значение стора
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [numErrors, setNumErrors] = useState<Record<string, string>>({});
  // «Запустить сейчас» (WN-6b): диалог подтверждения открыт; отказ запуска — текст у кнопки.
  // Состояние «идёт» не локальное: его несёт стор (snapshot.nightlyRunning, WN-6a)
  const [askRun, setAskRun] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);

  const load = useCallback(() => {
    setLoadError(null);
    // Снимок и его поколение — у стора; здесь только старт и отказ для плашки
    loadWikiSettings().catch(e => setLoadError(e));
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- старт загрузки при монтировании блока: другого места старта нет, снимок стора здесь не инициализируется
    load();
  }, [load]);

  const runAction = async (action: () => Promise<{ ok: boolean; error?: WikiError }>) => {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      const r = await action();
      // Отказ контракта: стор уже откатил оптимистичное (putWikiNightly, F1) — полю
      // остаётся показать прежнее значение, блоку — назвать отказ текстом записки
      if (!r.ok) setActionError('Не сохранилось — попробуйте ещё раз.');
    } catch {
      // Сетевой сбой/таймаут — не отказ контракта (та же позиция стора): откат тот же
      setActionError('Не удалось сохранить настройки');
    } finally {
      setBusy(false);
    }
  };

  const validateNum = (k: NumKey, raw: string): string | null => {
    if (raw.trim() === '') return null; // пустой черновик — не ошибка: на blur поле вернётся к текущему значению
    const v = parseNum(raw);
    if (v === null) return 'Нужно число';
    if (v <= 0) return 'Должно быть больше 0';
    if (v > NUM_MAX[k]) return OVER_MAX_TEXT[k];
    return null;
  };

  const setDraft = (k: NumKey, raw: string) => {
    setDrafts(d => ({ ...d, [k]: raw }));
    const err = validateNum(k, raw);
    setNumErrors(p => { const n = { ...p }; if (err) n[k] = err; else delete n[k]; return n; });
  };

  const dropDraft = (k: NumKey) => {
    setDrafts(d => { const n = { ...d }; delete n[k]; return n; });
    setNumErrors(p => { const n = { ...p }; delete n[k]; return n; });
  };

  const commitNum = (k: NumKey) => {
    const raw = drafts[k];
    if (raw === undefined) return; // поле не трогали
    if (raw.trim() === '') { dropDraft(k); return; } // стёрли — не изменение, возврат к текущему значению
    if (numErrors[k]) return; // ошибка у поля: черновик виден, человек исправит или отменит
    const v = parseNum(raw);
    if (v === null) return;
    // Черновик снимается ДО запроса: при отказе поле покажет значение стора — прежнее
    dropDraft(k);
    void runAction(() => putWikiNightly({ [k]: v } as WikiNightlyPatch));
  };

  const tryWindow = (start: number, end: number) => {
    if (start === end) { setWinError('Начало и конец окна совпадают'); return; }
    setWinError(null);
    void runAction(() => putWikiNightly({ windowStartHour: start, windowEndHour: end }));
  };

  // Подтверждение диалога (WN-6b): диалог закрывается первым — состоянием «идёт» владеет стор
  // (runWikiNightlyNow оптимистично ставит nightlyRunning, как тумблер; опрос до конца прохода —
  // его же, WN-6a). Отказ — текст у кнопки, тот же приём, что у ошибки PUT: вызывающий называет
  // причину по коду, состояния стор не залипает. Исключений run не несёт (WN-6a), try не нужен
  const startRun = async () => {
    setAskRun(false);
    setRunError(null);
    const r = await runWikiNightlyNow();
    if (!r.ok) setRunError(nightlyRunRefusalText(r.code));
  };

  if (loadError) {
    // Текст отказа здесь общий: этот блок читает одни настройки, и любой его отказ —
    // «настройки не прочитались» (понятные тексты по кодам — у стора и других экранов)
    return (
      <div data-testid="wiki-nightly-error" style={{ padding: `${SP.sm}px ${SP.md}px` }}>
        <Notice tone="danger" icon={AlertTriangle} title="Не удалось прочитать настройки" action={<Button variant="ghost" size="sm" onClick={load}>Повторить</Button>} />
      </div>
    );
  }

  if (!snapshot) return <LoadingSkeleton />;

  const nightly = snapshot.nightly;
  const gridCols = nightlyFieldCols(narrow);
  // Подписи исполнителей ночи (W8b): порядок списка стора, не сортировать; пустой список
  // и отсутствие поля (старый бэк) — одинаково «списка нет», остаётся общая подсказка
  const execTitles = (nightly.executors ?? []).map((e) => e.title);

  const numInput = (k: NumKey, unit: string) => (
    <span
      data-testid={`wiki-nightly-input-${k}`}
      style={{ flex: '1 1 160px', minWidth: 0, display: 'flex', gap: SP.sm, alignItems: 'center' }}
    >
      <span style={{ flex: 1, minWidth: 0 }}>
        <TextField
          value={drafts[k] ?? fmtNum(nightly[k])}
          onChange={(v) => setDraft(k, v)}
          onFocus={() => { setDrafts(d => (k in d ? d : { ...d, [k]: fmtNum(nightly[k]) })); }}
          onBlur={() => commitNum(k)}
          onEscape={() => dropDraft(k)}
          inputMode="numeric"
          invalid={!!numErrors[k]}
          disabled={busy}
        />
      </span>
      <span style={{ fontSize: FS.sm, color: C.textMuted, whiteSpace: 'nowrap' }}>{unit}</span>
    </span>
  );

  const hourSelect = (value: number, onPick: (h: number) => void) => (
    <span style={{ flex: 1, minWidth: 0 }}>
      <Select
        value={String(value)}
        options={Array.from({ length: 24 }, (_, i) => ({ value: String(i), label: `${pad2(i)}:00` }))}
        disabled={busy}
        onChange={(v) => { if (v !== '') onPick(Number(v)); }}
      />
    </span>
  );

  return (
    <div ref={panelRef} style={{ padding: `${SP.sm}px ${SP.md}px ${SP.md}px` }}>
      <h2 style={{ margin: `${SP.xs}px 0 0`, fontFamily: FONT.serif, fontSize: FS.lg, color: C.textHeading }}>
        Ночной разбор
      </h2>
      <div style={{ fontSize: FS.sm, color: C.textSecondary, marginTop: SP.xs }}>
        Раз в ночь Хранитель разбирает новое в ваших разговорах. Неспорное применяется само,
        спорное ждёт вас в «Решениях». Утром — уведомление с итогом.
      </div>

      <div
        data-testid="wiki-nightly-switch"
        style={{
          display: 'flex', gap: SP.md, alignItems: 'center', marginTop: SP.md,
          padding: SP.md, border: `1px solid ${C.border}`, borderRadius: R.md,
          background: C.bgPanel, boxShadow: SHADOW.card,
        }}
      >
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: FS.base, fontWeight: 500, color: C.textHeading }}>Разбирать по ночам</div>
          <div style={{ fontSize: FS.sm, color: C.textMuted, marginTop: 2 }}>
            По умолчанию выключено — включите, когда будете готовы. Без него вики пополняется
            только кнопкой «Разобрать этот чат».
          </div>
        </div>
        <Toggle
          checked={nightly.enabled}
          disabled={busy}
          focusable
          ariaLabel="Разбирать по ночам"
          onChange={(v) => {
            void runAction(async () => {
              const r = await putWikiNightly({ enabled: v });
              // Включение заводит вики тем же PUT'ом (LI-2): после подтверждённого
              // включения перечитываем дерево — подпись уходит без перезагрузки экрана.
              // Отказ перечитки молчит: настройки уже сохранены, исключение наружу не
              // идёт (иначе «Не удалось сохранить» на сохранённые настройки); устаревший
              // ответ или ответ чужого владельца стор отбрасывает сам (поколение и
              // сверка владельца в loadWikiTree).
              if (r.ok && v) await loadWikiTree().catch(() => undefined);
              return r;
            });
          }}
        />
      </div>

      {/* Вики ещё не заведена (LI-3): её заводит тот же PUT, что включает тумблер (LI-2) —
          после подтверждённого включения дерево перечитывается, и подпись уходит без
          перезагрузки экрана. Подпись называет это, а не просит действия: кнопки здесь нет */}
      {tree && !tree.initialized && (
        <div data-testid="wiki-nightly-uninitialized" style={{ fontSize: FS.sm, color: C.textMuted, marginTop: SP.xs }}>
          Вики ещё не создана — она создастся, как только вы включите ночной разбор.
        </div>
      )}

      {!nightly.enabled && (
        <div style={{ marginTop: SP.md }}>
          <Notice tone="info" icon={Clock}>
            Ночью ничего не разбирается. Отбор чатов всё равно считается — его видно в «Отборе чатов».
          </Notice>
        </div>
      )}

      {actionError && (
        <div style={{ marginTop: SP.md }}>
          <Notice tone="danger" icon={AlertTriangle} title={actionError} />
        </div>
      )}

      {/* Поля: при выключенном тумблере затемнены, но правятся (макет) */}
      <div style={{ display: 'grid', gridTemplateColumns: gridCols, gap: SP.md, marginTop: SP.md, opacity: nightly.enabled ? 1 : 0.6 }}>
        <Field
          label="Окно"
          hint="Время сервера. Не успели к концу окна — остальное следующей ночью."
          error={winError}
        >
          <div data-testid="wiki-nightly-window" style={{ display: 'flex', gap: SP.sm, alignItems: 'center' }}>
            {hourSelect(nightly.windowStartHour, (h) => tryWindow(h, nightly.windowEndHour))}
            <span style={{ color: C.textMuted }}>—</span>
            {hourSelect(nightly.windowEndHour, (h) => tryWindow(nightly.windowStartHour, h))}
          </div>
        </Field>

        <Field
          label="Бюджет за ночь"
          hint="Примерно 20–30 длинных разговоров. Кончился — остальное следующей ночью."
          error={numErrors.inputTokenBudget}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: SP.sm }}>
            {numInput('inputTokenBudget', 'токенов')}
          </div>
        </Field>

        <Field
          label="Пакетов за ночь"
          hint="Чтобы один шумный проект не занял всю ночь. Чатов — до 10 на раздел, хроники в лимит не входят."
          error={numErrors.maxPackagesPerNight ?? numErrors.maxPackagesPerSection}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: SP.sm }}>
            {numInput('maxPackagesPerNight', 'на всю вики')}
            {numInput('maxPackagesPerSection', 'на раздел')}
          </div>
        </Field>
      </div>

      <h3 style={SECTION_H3}>Чем разбирать</h3>
      {/* Только текст, без контролов (решение среза: смена модели — в «Поставщиках
          моделей»). Строка под плашками — про то, кто это делает: при непустом списке
          исполнителей (W8b) она называет их — подписи из админского списка, в порядке
          списка стора, и то, кто его назначает; общая подсказка о «Поставщиках моделей»
          в этом случае говорит то же самое и её нет. Пустой список или отсутствие поля
          (старый бэк) — прежняя общая подсказка.
          S4: третья строка — «Судья спорных правок»: тот же read-only формат, что у двух
          других; здесь её путь настройки (в «Поставщиках моделей» → «Применение»), а не
          исполнители. Никаких input/select/button и ни одной записи маршрута PUT'ом этой
          карточки — редактор маршрута судьи один, в «Поставщиках моделей» (тест
          «ровно один PUT» и count-проверка блока это держат). */}
      <div data-testid="wiki-nightly-engine" style={{ display: 'grid', gridTemplateColumns: gridCols, gap: SP.sm }}>
        {['Разбор', 'Отбор спорных чатов', 'Судья спорных правок'].map((t) => (
          <div key={t} style={{ display: 'flex', gap: SP.sm, alignItems: 'center', padding: `${SP.sm}px ${SP.md}px`, background: C.bgInset, borderRadius: R.md, border: `1px solid ${C.borderLight}` }}>
            <Lock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ color: C.textMuted, flexShrink: 0 }} />
            <span style={{ fontSize: FS.sm, color: C.textHeading }}>{t}</span>
          </div>
        ))}
      </div>
      <div data-testid="wiki-nightly-judge-route-note" style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: FS.xs, color: C.textMuted, marginTop: SP.xs }}>
        <Lock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ color: C.textMuted, flexShrink: 0 }} />
        <span>Настраивается в „Поставщиках моделей“ → „Применение“.</span>
      </div>
      <div data-testid={execTitles.length > 0 ? 'wiki-nightly-executors-note' : undefined} style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: FS.xs, color: C.textMuted, marginTop: SP.xs }}>
        <Lock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ color: C.textMuted, flexShrink: 0 }} />
        <span>{execTitles.length > 0 ? `Исполнители: ${execTitles.join(', ')} (назначает администратор)` : 'Назначает администратор в «Поставщиках моделей».'}</span>
      </div>

      {/* «Запустить сейчас» (WN-6b) — рядом с заголовком итога. flexWrap: на 360 px заголовок и
          кнопка становятся двумя строками, а не выходят за край; фиксированных ширин нет.
          disabled: «идёт» (состояние стора) или выключенный тумблер (решение плана: при
          выключенном не запускаем, и бэк на это отвечает 409 wiki_nightly_disabled) */}
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: SP.sm, margin: `${SP.lg}px 0 ${SP.xs}px` }}>
        <h3 style={{ ...SECTION_H3, margin: 0 }}>Прошлая ночь{snapshot.lastNight ? nightRangeText(snapshot.lastNight.date) : ''}</h3>
        <Button
          variant="secondary"
          size="sm"
          dataTestId="wiki-nightly-run"
          disabled={snapshot.nightlyRunning || !nightly.enabled}
          onClick={() => setAskRun(true)}
        >
          {snapshot.nightlyRunning ? NIGHTLY_RUN_BUSY : NIGHTLY_RUN_BUTTON}
        </Button>
        {!nightly.enabled && (
          <span data-testid="wiki-nightly-run-off-hint" style={{ fontSize: FS.xs, color: C.textMuted }}>{NIGHTLY_RUN_OFF_HINT}</span>
        )}
        {runError && (
          <span data-testid="wiki-nightly-run-error" style={{ fontSize: FS.sm, color: C.dangerText }}>{runError}</span>
        )}
      </div>
      {snapshot.lastNight ? (
        <LastNightBlock last={snapshot.lastNight} snapshot={snapshot} narrow={narrow} onOpenInbox={onOpenInbox} onOpenJournal={onOpenJournal} />
      ) : (
        <div data-testid="wiki-nightly-none" style={{ ...CARD, marginTop: SP.md }}>
          <div style={{ fontSize: FS.base, fontWeight: 500, color: C.textHeading }}>{NIGHTLY_NONE_TITLE}</div>
          <div style={{ fontSize: FS.sm, color: C.textMuted, marginTop: SP.xs }}>
            {nightlyNoneText(nightly.enabled, `${pad2(nightly.windowStartHour)}:00`, `${pad2(nightly.windowEndHour)}:00`)}
          </div>
        </div>
      )}

      {/* Диалог подтверждения ручного запуска (WN-6b): лимит в тексте — тот, что человек видит
          в поле «Пакетов за ночь» (maxPackagesPerNight из снимка, решение 1 плана).
          «Отмена» — встроенная в ConfirmDialog */}
      {askRun && (
        <ConfirmDialog
          title={NIGHTLY_RUN_ASK_TITLE}
          subtitle={nightlyRunAskText(nightly.maxPackagesPerNight)}
          confirmLabel={NIGHTLY_RUN_CONFIRM}
          onConfirm={startRun}
          onCancel={() => setAskRun(false)}
        />
      )}
    </div>
  );
}
