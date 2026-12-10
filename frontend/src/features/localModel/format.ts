// Чистые функции форматирования вкладки «LLM»: юнит-тесты без React и DOM.
// Все подписи — по спецификации макета (docs/mockups/local-model-stats-panel.html,
// раздел «Спецификация для Киры»): единицы, запятая как десятичный разделитель,
// «—» когда движок значение не отдал.

import type { LocalModelDutyCall, LocalModelDutyReason, LocalModelJobKind, LocalModelStats } from './api';
// Строки мест whoRows берёт тем же маппингом, что «Кто сейчас» в «Дежурстве»: карточка
// и блок обязаны называть один вызов одинаково (единственный источник подписей звена —
// dutyFormat.ts). Цикла инициализации нет: перекрёстные ссылки только в телах функций.
import { dutyWhoRows } from './dutyFormat';

// Текст «не сообщает»: с именем движка — «Движок {имя} это не сообщает»,
// без имени — «Движок этого не сообщает» (иначе было бы «Движок движок»).
// Общий helper фичи: и вкладка «LLM», и график «Нагрузка и кэш» говорят одно и то же.
export function notReportedText(engine: string | null | undefined): string {
  const name = engine?.trim();
  return name ? `Движок ${name} это не сообщает` : 'Движок этого не сообщает';
}

// === Числа ===

// Ток/с: «38 ток/с» — целое, без десятичных (движок целыми и отсчитывает)
export function formatTps(v?: number | null): string {
  if (v == null || !Number.isFinite(v)) return '—';
  return `${Math.round(v)} ток/с`;
}

// Секунды с одним знаком: «6,4 с» (время до первого токена). Ровно один знак —
// величина измеренная, «6» и «6,0» для глаза одно, а «6,043» — ложная точность.
// Без значения — «—» (null — нет данных, не ноль: «0,0 с» было бы выдуманным ответом).
export function formatSec(v?: number | null): string {
  if (v == null || !Number.isFinite(v)) return '—';
  return `${v.toFixed(1).replace('.', ',')} с`;
}

// Долю 0..1 зажать в диапазон: бэк обещает 0..1, но выброс (сбой датчика)
// не должен растягивать полосу или процент
export function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

// Процент из доли 0..1: «61 %». Бэк отдаёт доли (0.61), не проценты;
// значения вне 0..1 зажимаются (0.5 → «50 %»). Без значения — «—».
export function formatPerc(fraction?: number | null): string {
  if (fraction == null || !Number.isFinite(fraction)) return '—';
  return `${Math.round(clamp01(fraction) * 100)} %`;
}

// Десятичное число по-русски: «21,4»; целое — без хвоста: «24»
function ruNum(n: number): string {
  const r = Math.round(n * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1).replace('.', ',');
}

// Память видеокарты: «21,4/24 ГБ»
export function formatGpuMem(usedMb?: number | null, totalMb?: number | null): string {
  if (usedMb == null || totalMb == null || !Number.isFinite(usedMb) || !Number.isFinite(totalMb)) return '—';
  return `${ruNum(usedMb / 1024)}/${ruNum(totalMb / 1024)} ГБ`;
}

// Мощность: «212/220 Вт»; без лимита карты — «212 Вт»
export function formatPower(w?: number | null, limitW?: number | null): string {
  if (w == null || !Number.isFinite(w)) return '—';
  if (limitW == null || !Number.isFinite(limitW)) return `${Math.round(w)} Вт`;
  return `${Math.round(w)}/${Math.round(limitW)} Вт`;
}

// «не отвечает с 14:32» — из unix-мс (как downSince у бэка); без момента — пусто
export function formatSince(ms?: number | null): string {
  if (ms == null || !Number.isFinite(ms)) return '';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// «обновлено HH:MM:SS» — время последней точки истории (unix-мс, серверные таймштампы,
// не Date.now() клиента: часы рассинхронизированы). Пустая строка — точек нет, честного
// источника времени нет (фразу не показываем).
export function formatUpdatedAt(history?: { t: number }[] | null): string {
  let max = 0;
  for (const h of history ?? []) if (h.t > max) max = h.t;
  if (max <= 0) return '';
  const d = new Date(max);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n: number) => String(n).padStart(2, '0');
  return `обновлено ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// === «Скорость ответа»: подписи окон и подсказки к числам ===
// (фича llm-answer-speed, docs/features/llm-answer-speed-spec.md: сравнение с
// Artificial Analysis «Output Speed» и OpenRouter «throughput» — оба сквозные).

// Подпись окна из ответа ('5m' / '1h'). Неизвестный ключ остаётся как есть:
// выдуманного окна придумывать нечем.
const ANSWER_SPEED_WINDOW_LABEL: Record<string, string> = { '5m': 'за 5 минут', '1h': 'за час' };
export function answerSpeedWindowLabel(key: string): string {
  return ANSWER_SPEED_WINDOW_LABEL[key] ?? key;
}

// Подсказки к числам карточки: что это, с чем сравнивать, и порог медианы.
// Порог берётся из ответа (minTokensForMedian); его нет — про порог молчим,
// выдуманную границу в подсказку не ставим.
// Точку отсчёта называем прямо (поправка Артёма, подзадача 5987bf81): сборщик шлюза
// снимает начало ДО SendAsync (LlmGatewayEndpoints.cs:229–241) и заканчивает по
// последней дельте наблюдателя — то есть «от отправки запроса шлюзом CCS».
export function answerSpeedTpsHint(winLabel: string): string {
  return `сквозная скорость ответа ${winLabel}: все выходные токены делить на всё время запроса — от отправки запроса шлюзом CCS до последнего токена. Так же считают Artificial Analysis и OpenRouter — сравнивать надо это число.`;
}
export function answerSpeedMedianHint(winLabel: string, minTokens?: number | null): string {
  const base = `медиана скорости по отдельным запросам ${winLabel}: половина запросов быстрее, половина медленнее`;
  if (minTokens == null || !Number.isFinite(minTokens)) return base;
  return `${base}. В медиану входят только ответы не короче ${minTokens} токенов — короткие сильно занижают её.`;
}
export const TTFT_MEDIAN_HINT = 'время до первого токена: половина запросов отвечает быстрее, половина медленнее';
export const TTFT_P90_HINT = 'время до первого токена, 90-й перцентиль: девять запросов из десяти отвечают быстрее этого';

// Подсказка KPI «скорость генерации (пока пишет)»: это число — НЕ то, с чем сверяют
// облачные оценки (для них есть «Скорость ответа»).
export const GEN_SPEED_HINT = 'скорость генерации, пока модель пишет: токены делить только на время генерации. С цифрами Artificial Analysis и OpenRouter сравнивается «Скорость ответа», а не это число.';

// === Подписи видеокарт ===

// «RTX 3090 · текст» / «RTX 3090 · медиа» — имя из nvidia-smi хоста плюс место работы
const GPU_KIND_LABEL: Record<'text' | 'media', string> = { text: 'текст', media: 'медиа' };
export function gpuLabel(name: string, kind: 'text' | 'media'): string {
  return `${name} · ${GPU_KIND_LABEL[kind]}`;
}

// «карта 0 из 2»
export function gpuOrdinal(index: number, total: number): string {
  return `карта ${index} из ${total}`;
}

// «1 карта / 2 карты / 5 карт» — русское склонение числа видеокарт
export function gpuCountLabel(n: number): string {
  const abs = Math.abs(n) % 100;
  const last = abs % 10;
  if (abs > 10 && abs < 20) return `${n} карт`;
  if (last === 1) return `${n} карта`;
  if (last >= 2 && last <= 4) return `${n} карты`;
  return `${n} карт`;
}

// === Подписи статуса стенда (макет bonsai-toolbar §4) ===
// Бэкенд отдаёт групповой статус; точную подпись разводит фронт по состоянию арбитра:
// 'yielded' + причины — факт уступки («Уступила карту»), 'yielded' без причин с остатком
// паузы — ожидание возврата, 'starting' — загрузка, 'waiting-vram' — ожидание памяти.
// Тон первых трёх — нейтральный: уступка — штатная работа арбитра, не авария (макет §4);
// «ждёт память» — warning: сама не рассосётся. Без арбитра бэкенд 'yielded' не ставит
// (Б3b), поэтому fallback — групповая подпись.

export type StatusTone = 'success' | 'warning' | 'danger' | 'muted';
export interface StatusPill { label: string; tone: StatusTone }

// Точное состояние дежурства из снимка: 'yielded' стенда разводится по arbiter.state и
// причинам; всё остальное — сам статус. Общий источник для пилюли, точки и подсказки.
type YieldPhase = 'yielding' | 'waiting-return' | 'starting' | 'waiting-vram';
function yieldPhase(data: LocalModelStats): YieldPhase {
  const a = data.duty?.arbiter;
  if (a?.state === 'starting') return 'starting';
  if (a?.state === 'waiting-vram') return 'waiting-vram';
  // 'yielded' без причин с названным остатком паузы — ожидание возврата; 0 — конец паузы,
  // модель вот-вот встанет (демо макета с quiet=0). Без остатка (арбитр его не назвал) —
  // групповая подпись: «вот-вот» без названного срока была бы выдуманной точностью
  if (a?.state === 'yielded' && (a.reasons?.length ?? 0) === 0 && a.quietLeftS != null && Number.isFinite(a.quietLeftS)) return 'waiting-return';
  return 'yielding';
}

export function statusPill(data: LocalModelStats): StatusPill {
  switch (data.status) {
    case 'working': return { label: 'Работает', tone: 'success' };
    case 'busy': return { label: 'Занята', tone: 'warning' };
    case 'down': return { label: 'Недоступна', tone: 'danger' };
    case 'notConnected': return { label: 'Не подключена', tone: 'muted' };
    case 'yielded': {
      switch (yieldPhase(data)) {
        case 'starting': return { label: 'Загружается', tone: 'muted' };
        case 'waiting-vram': return { label: 'Ждёт память карты', tone: 'warning' };
        case 'waiting-return': return { label: 'Ждёт возврата', tone: 'muted' };
        default: return { label: 'Уступила карту', tone: 'muted' };
      }
    }
  }
}

// «Арбитр недоступен» (макет §4, хвост ревью Ф2 4): метрики отвечают (статус обычный),
// но /state молчит — состояние не рассосётся само, и развести уступку и аварию сейчас
// нечем. Общий признак точки и подсказки: 'notConnected' (стенд не настроен) под него не
// попадает — предупреждать о ненастроенном нечем.
function arbiterUnreachable(data: LocalModelStats): boolean {
  return (data.status === 'working' || data.status === 'busy') && data.duty?.arbiter?.reachable === false;
}

// Тон точки на сегменте второго движка и на значке рельса (тот же, Ф6): идущая уступка —
// muted, то, что само не рассосётся (память, молчание стенда или арбитра) — warning (макет §4:
// «accent закреплён за „что-то идёт прямо сейчас“», жёлтый — за неотсашивающееся).
export function standDot(data: LocalModelStats): 'muted' | 'warning' | null {
  switch (data.status) {
    case 'yielded':
      return yieldPhase(data) === 'waiting-vram' ? 'warning' : 'muted';
    case 'down':
      return 'warning';
    default:
      return arbiterUnreachable(data) ? 'warning' : null;
    }
}

// Короткая причина для подсказки (колонка 'short' таблицы KINDS макета,
// bonsai-toolbar.html:288): подсказка — одна строка, полные подписи — в «Дежурстве»
// (dutyFormat.ts). Неизвестный вид — короткой формы нет: подсказка остаётся общей,
// без выдуманного суффикса.
const JOB_KIND_SHORT: Record<LocalModelJobKind, string> = {
  image: 'картинка',
  video: 'видео',
  audio: 'звук',
  lora: 'LoRA',
};
function reasonShort(r: LocalModelDutyReason | undefined): string | null {
  switch (r?.kind) {
    case 'comfy':
      // задание с этого сервера и опознанного вида — короткая форма вида;
      // иначе — «ComfyUI» (строка 'alien' макета)
      return r.known === true && r.jobKind ? JOB_KIND_SHORT[r.jobKind] : 'ComfyUI';
    case 'lease':
      return 'аренда';
    case 'gpu':
      return 'процесс';
    default:
      return null;
  }
}

// «м:сс» из остатка секунд — то же форматирование, что formatClockLeft в dutyFormat.ts:
// подсказка рельса и строка «Вернётся» в «Дежурстве» должны называть одно время одинаково.
// 0 → «0:00», «вот-вот» выбирает вызывающий: в подсказке нет «вернётся через 0:00».
function clockLeft(s: number): string {
  const whole = Math.floor(s);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

// Подсказка сегмента «второй движок» (title/aria-label) — та же строка, что подсказка рельса
// (макет §2): «вернётся через м:сс» — остаток из последнего снимка, тот же, что в
// «Дежурстве»; живого тиканья между опросами нет — следующий опрос рельса (Ф6)
// принесёт новое значение. null — подсказки нет (стенд работает).
export function standHint(data: LocalModelStats): string | null {
  switch (data.status) {
    case 'yielded': {
      switch (yieldPhase(data)) {
        case 'starting': return 'Модель загружается';
        case 'waiting-vram': return 'Модель ждёт память карты';
        case 'waiting-return': {
          const left = data.duty?.arbiter?.quietLeftS ?? 0;
          return left > 0 ? `Модель вернётся через ${clockLeft(left)}` : 'Модель вот-вот вернётся';
        }
        default: {
          const short = reasonShort(data.duty?.arbiter?.reasons?.[0]);
          return short ? `Модель уступила карту: ${short}` : 'Модель уступила карту';
        }
      }
    }
    case 'down': return 'Модель недоступна';
    default:
      // Та же таблица макета §4, что у standDot: подсказка «арбитр не отвечает»
      return arbiterUnreachable(data) ? 'Модель: арбитр не отвечает' : null;
  }
}

// Короткий статус пункта «Локальные модели» в мобильном меню «⋯» (колонка
// «Подсказка рельса / меню «⋯»» таблицы §4): одно слово или «через м:сс» — строка
// меню короткая, полные формулировки живут в подсказке рельса (standHint) и в
// «Дежурстве». Тон и наличие статуса — ровно те же, что у точки (standDot):
// 'muted' — штатный курс арбитра, 'warning' — то, что само не рассосётся. null —
// статуса нет: фича в норме или её состояния не знают (опрос второй дорожки живёт
// только у админа с флагом).
export type MenuStatusTone = 'muted' | 'warning';
export interface MenuStatus { text: string; tone: MenuStatusTone }

export function menuStatus(data: LocalModelStats | null): MenuStatus | null {
  if (!data) return null;
  switch (data.status) {
    case 'yielded': {
      switch (yieldPhase(data)) {
        case 'starting': return { text: 'загружается', tone: 'muted' };
        case 'waiting-vram': return { text: 'нет памяти', tone: 'warning' };
        case 'waiting-return': {
          // «через м:сс» из остатка паузы; на нуле — «вот-вот», а не «через 0:00»
          const left = data.duty?.arbiter?.quietLeftS ?? 0;
          return { text: left > 0 ? `через ${clockLeft(left)}` : 'вот-вот', tone: 'muted' };
        }
        default: return { text: 'уступила', tone: 'muted' };
      }
    }
    case 'down': return { text: 'недоступна', tone: 'warning' };
    default:
      return arbiterUnreachable(data) ? { text: 'нет арбитра', tone: 'warning' } : null;
  }
}

// Тон точки на САМОЙ кнопке «⋯» мобильной шапки (Ф9, макет bonsai-toolbar, renderPhone:
// точка на кнопке «Ещё» — тот же standDot/dotColor, что у рельса). Кнопка и её пункт —
// один сигнал одного состояния: тон и наличие берутся ровно оттуда же, откуда статус
// пункта (menuStatus), а он — из standDot; три индикатора не могут разойтись. null —
// точки нет: состояние в норме или не известно (снимка нет).
export function triggerDot(data: LocalModelStats | null): MenuStatusTone | null {
  return menuStatus(data)?.tone ?? null;
}

// Подсказка/aria-имя самой кнопки «⋯» (Ф9, доработка по ревью): точка на кнопке несёт
// состояние только цветом, а на мобиле панель «Локальные модели» живёт только в этом
// меню — кнопка единственная точка входа, и её имя должно называть то же состояние,
// что точка. Формулировки — ровно standHint (тот же текст, что у подсказки рельса),
// префикс «Ещё · » — как у динамического triggerTitle композера (Composer.tsx).
// Тон null (норма или снимка нет) — «Ещё» без состояния: выдуманного не добавляем.
export function triggerTitleFor(data: LocalModelStats | null): string {
  if (!data || !triggerDot(data)) return 'Ещё';
  const hint = standHint(data);
  return hint ? `Ещё · ${hint}` : 'Ещё';
}

// === Строки «Кто сейчас на модели» ===

// Подсказка к значению скорости в строке чата: формулу считает бэк
// (SseUsageObserver.cs:167–178): выходные токены ÷ время от начала ответа движка
// (момент заголовков) до последней дельты. Strata шлёт заголовки ДО ожидания слота и
// чтения промпта (они идут внутри генератора, после заголовков), поэтому в интервал
// входят ожидание слота в движке и чтение промпта; не входит только очередь шлюза CCS
// до отправки запроса (поправка Артёма, карточка 02a99fe4).
// Это СРЕДНЯЯ по завершённым запросам текущего хода, а не скорость одного запроса:
// ActiveChats отдаёт CurrentGenTps — Σ токенов ÷ Σ генерации накопленного хода
// (LocalModelTurnMeter.cs:388, 465–472), поэтому в тексте называем среднее и его
// область — «по завершённым запросам этого хода» (хвост ревью 9a059b29).
export const WHO_SPEED_HINT = 'средняя сквозная скорость по завершённым запросам этого хода: токены делить на время от начала ответа движка до последнего токена — с ожиданием слота в движке и чтением промпта; очередь CCS до отправки запроса не входит';

// Строка списка: чат со скоростью. Чужой чат — «Чат другого пользователя»
// БЕЗ названия и перехода (правило: даже админ не видит чужие названия);
// строка места (второй стенд, duty.callsNow) — между чатами и «прочими»;
// «Прочие запросы: N» — хвост списка, тоже без перехода.
export type WhoRow =
  | {
      kind: 'chat';
      own: boolean;
      // Чужой чат — заглушка, не название
      title: string;
      project?: string;
      speed: string;
      // gen — «38 ток/с» (C.textSecondary), read — «читает» (C.textMuted),
      // wait — «ждёт» (C.warningText)
      tone: 'gen' | 'read' | 'wait';
      sessionId?: string;
      key: string;
    }
  | {
      kind: 'place';
      // Название места (системное действие сервера, не чат: владельца и промпта нет)
      title: string;
      // Звено цепочки: «локальная» / «MiniMax · страховка» / «облако»; queued — «ждёт в очереди»
      linkText: string;
      // Ждущий вызов: длительность красится warning (та же, что строка «Дежурства»)
      queued: boolean;
      // «2,1 с»; '' — длительности нет (вызов ещё не начался): значения не показываем
      duration: string;
      // sessionId НЕТ вовсе — строка места не кликабельна никогда (разрез v2, §4)
      key: string;
    }
  | {
      kind: 'key';
      // Имя ключа площадки (админ сам его дал; ни id, ни префикса наружу нет — разрез §4)
      name: string;
      // Число внешних запросов через ключ прямо сейчас (> 0)
      requests: number;
      key: string;
    }
  | { kind: 'others'; count: number; key: string };

// Порядок строк — как в макете: чаты (идущие, затем ждущие — в порядке поступления,
// номер очереди стенд не отдаёт), затем места, затем «прочие». Скорость: генерация —
// ток/с, чтение промпта — «читает», ожидание — «ждёт» без номера. Имя проекта резолвит
// вызывающий из стора проектов по projectId (бэк отдаёт только id, и только для своих
// чатов); для чужого чата проекта нет вовсе.
// callsNow — вызовы мест второго стенда (duty.callsNow): без этого аргумента список
// прежний (main не меняется); с ним — строки мест после чатов, до «прочих».
// external — активные внешние ключи дорожки (LocalModelStats.external): строки
// площадок между местами и «прочими» (порядок по убыванию точности атрибуции:
// чаты → места → площадки → «прочие»). Порядок — как отдал сервер, без клиентской
// сортировки: строки не прыгают между опросами. Ключ — индекс сервера (ext-{i}):
// два ключа с одинаковым именем — две строки (агрегация по id уже на сервере).
export function whoRows(
  chats?: LocalModelStats['chats'],
  othersCount?: number,
  projectNameFor?: (projectId?: string) => string | undefined,
  callsNow?: LocalModelDutyCall[] | null,
  external?: LocalModelStats['external'],
): WhoRow[] {
  const rows: WhoRow[] = [];
  (chats ?? []).forEach((c, i) => {
    const key = `chat-${i}`;
    let speed: string;
    let tone: 'gen' | 'read' | 'wait';
    if (c.phase === 'waiting') {
      speed = 'ждёт';
      tone = 'wait';
    } else if (c.phase === 'generating' && c.genTps != null && Number.isFinite(c.genTps)) {
      speed = formatTps(c.genTps);
      tone = 'gen';
    } else {
      // prefill/чтение промпта и прочие фазы без скорости
      speed = 'читает';
      tone = 'read';
    }
    rows.push({
      kind: 'chat',
      own: c.own,
      title: c.own ? (c.title ?? '—') : 'Чат другого пользователя',
      project: c.own ? projectNameFor?.(c.projectId) : undefined,
      speed,
      tone,
      sessionId: c.sessionId,
      key,
    });
  });
  // Строки мест — из того же маппинга, что «Кто сейчас» в «Дежурстве» (dutyWhoRows):
  // карточка и блок обязаны называть один вызов одинаково. Ключ — по имени места
  // (контракт соседей): тот же вызов между опросами хранит свой ключ, список не
  // перемонтирует строки, когда кто-то закончился. Два открытых вызова одного места
  // возможны (две сессии — одно место): второму и далее — номер повтора, ключи не
  // столкуются; префикс place- отделит ключ места от ключа чата при любом имени.
  // Имя экранируется ('\'→'\\', '#'→'\#'): '#' — разделитель номера повтора, и имя
  // с ним столкнулся бы с ключом повтора другого имени ('X#2' против второго вызова
  // 'X', хвост R-F2). Экранирование обоих символов инъективно: разделитель в ключе
  // всегда неэкранированный, имена с '#' и без остаются разными ключами.
  const seen = new Map<string, number>();
  for (const c of dutyWhoRows(callsNow)) {
    const n = (seen.get(c.place) ?? 0) + 1;
    seen.set(c.place, n);
    const enc = c.place.replace(/\\/g, '\\\\').replace(/#/g, '\\#');
    rows.push({
      kind: 'place',
      title: c.place,
      linkText: c.linkText,
      queued: c.queued,
      duration: c.duration,
      key: n === 1 ? `place-${enc}` : `place-${enc}#${n}`,
    });
  }
  // Строки площадок (внешние ключи фасада): между местами и «прочими». «Активная»
  // = есть запросы сейчас: requests <= 0 пропускается. Ключ — индекс в массиве
  // сервера (ext-{i}), а не имя: совпадающие имена не склеиваются, и строка
  // держит свой ключ между опросами, пока ключ на месте.
  for (const [i, k] of (external?.keys ?? []).entries()) {
    if (!(k.requests > 0)) continue;
    rows.push({ kind: 'key', name: k.name, requests: k.requests, key: `ext-${i}` });
  }
  if ((othersCount ?? 0) > 0) rows.push({ kind: 'others', count: othersCount!, key: 'others' });
  return rows;
}

// «1 запрос / 2 запроса / 5 запросов» — русское склонение числа внешних запросов
// (алгоритм как у gpuCountLabel); «N запросов» в строке площадки собирается из
// числа и слова раздельно: число — моно, слово — вторичный тон (макет §3.2).
export function requestsWord(n: number): string {
  const abs = Math.abs(n) % 100;
  const last = abs % 10;
  if (abs > 10 && abs < 20) return 'запросов';
  if (last === 1) return 'запрос';
  if (last >= 2 && last <= 4) return 'запроса';
  return 'запросов';
}

export function requestsCountLabel(n: number): string {
  return `${n} ${requestsWord(n)}`;
}

// Подсказка полосы «Внешние запросы» (title подписи поля графика): величина —
// ПИК одновременных за интервал, а не сумма, не токены/с и не доля GPU.
export const EXTERNAL_HINT = 'пик одновременных внешних запросов за интервал: сколько запросов через внешний доступ шло в одно и то же время. Это не токены в секунду, не доля видеокарты и не сумма запросов за интервал.';

// === «Сравнить с облаком» — последней закрытой строкой вкладки (Ф-4) ===
// Имя секции — «Сравнить с облаком» (решение Майи от 21.11): прежняя карточка
// «Облачные модели: скорость ответа» снята, её полное содержимое живёт в теле
// раскрытия. Имя самого опроса и ответа API осталось прежним (api.ts, types.ts).
// Числа облака — сессионная скорость по нашей нагрузке за сутки: токены ходов ÷
// время запросов к API по каждому ходу (приращение накопительного duration_api_ms),
// без времени работы инструментов.
// Это НЕ то же определение, что у локальной строки «Скорость ответа» под
// «Точными метриками» (там — один запрос, от отправки до
// последнего токена): путать их нельзя.

// Окно снимка: последние 24 часа от момента запроса, его считает бэкенд
// (SpendAnswerSpeedService.AnswerSpeed) и называет в ответе (from/to — ISO UTC).
// Фронт окно не вычисляет: прежняя дата-пара «вчера—сегодня» по местному времени
// давала 24–48 часов (хвост ревью aa8af844, п.1). Подпись честна: «за сутки» —
// ровно те 24 часа, которые считает бэкенд.
export const CLOUD_SPEED_WINDOW_LABEL = 'за сутки';

// Определение — честно, в одну фразу. Отсылка к локальным метрикам — по решению Майи
// от 21.11: прежняя ссылка на карточку «Скорость ответа» устарела — она живёт внутри
// раскрытия «Точные метрики», туда и ведём.
// Про знаменатель (задача 654c083c): время API — приращение накопительного счётчика CLI между
// итогами одного процесса; в него входят и служебные запросы между ходами (подсказки следующего
// шага --prompt-suggestions: их генерация идёт ПОСЛЕ отдачи result — их время и короткие ответы
// приходят на следующем окне). На этих запросах число ниже скорости чистого ответа: сверка
// 20.11 по приращениям дала Opus ~78 / Sonnet ~92 ток/с против 96 / 125 по журналам сессий.
export const CLOUD_SPEED_DEFINITION_HINT =
  'сквозная скорость облачной модели за сутки: все выходные токены ходов этой модели делить на время запросов к API по каждому ходу (приращение накопительного duration_api_ms) — без времени работы инструментов. В это время входят и служебные запросы между ходами (подсказки следующего шага): на них число чуть ниже скорости чистого ответа. Определение сессионное: так же считают для многошаговой сессии в Artificial Analysis. Локальные метрики для сравнения смотрите в раскрытии „Точные метрики“.';

// Время до первого токена у облака CCS не меряет — отдельной строкой тела раскрытия,
// а не прочерком (три строки тела — определение окна, разница окон и это — остаются
// отдельными фактами, решение по тексту интерфейса от 21.11). Формулировка — по
// согласованному тексту: «Поэтому TTFT в этом сравнении не показываем».
export const CLOUD_SPEED_NO_TTFT_HINT =
  'время до первого токена у облачных моделей CCS не меряет: у него нет времени первого токена провайдера. Поэтому TTFT в этом сравнении не показываем';

// Медиана по ходам: половина ходов быстрее, половина медленнее; порог — из ответа.
export function cloudSpeedMedianHint(minTokens?: number | null): string {
  const base = 'медиана скорости по отдельным ходам этой модели за сутки: половина ходов быстрее, половина медленнее';
  if (minTokens == null || !Number.isFinite(minTokens)) return base;
  return `${base}. В медиану входят только ходы с ответом не короче ${minTokens} токенов — короткие сильно занижают её.`;
}

// Число ходов — по нему видно, насколько оценка опорная.
export const CLOUD_SPEED_REQUESTS_HINT =
  'сколько ходов этой модели было за сутки: по этому числу видно, насколько оценка опорная';

// Подсказка числа «сквозная скорость» — то же определение, что и в строках тела:
// один источник на весь раздел (прежняя «карточка» снята, текст тот же).
export function cloudSpeedTpsHint(): string {
  return CLOUD_SPEED_DEFINITION_HINT;
}

// === Внешний доступ (вкладка «Доступ»): токены, даты, порог квоты ===
// Формат чисел — по спецификации макета local-model-external-access-v1 (§ «Ключи площадок»):
// < 1 000 — «840»; < 1 000 000 — «12,4 тыс.»; иначе — «1,24 млн» / «38,5 млн».
// Десятичный разделитель — запятая. Хвостовые нулы снимаются («38,50» → «38,5»,
// «120,00» → «120»): макет показывает и «38,5 млн», и «120 млн» без хвоста.
// Это НЕ formatTokens из components/feature/FeatureStatsFormat.ts («1,2М»/«640 тыс.»):
// там другой формат и другая фича — совпадение имени между модулями случайное.
export function formatTokens(n: number): string {
  if (!Number.isFinite(n)) return '—';
  const abs = Math.abs(n);
  if (abs < 1_000) return String(Math.round(n));
  if (abs < 1_000_000) return `${trimNum(n / 1_000, 1)} тыс.`;
  return `${trimNum(n / 1_000_000, 2)} млн`;
}

// Десятичное с запятой, не больше max знаков; хвостовые нулы ДРОБНОЙ части снимаются
// («38,50» → «38,5», «120,00» → «120»). Целые нули не трогаем: toFixed всегда даёт
// точку, поэтому срез нулей делается только после проверки наличия точки.
function trimNum(n: number, max: number): string {
  let s = n.toFixed(max);
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  return s.replace('.', ',');
}

// Короткие месяцы в родительном падеже — «создан 2 дек», «отозван 5 дек» (макет).
const MONTH_GEN_SHORT = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];

// «создан 2 дек» / «отозван 5 дек» — короткий день и месяц; год только если не этот.
export function formatKeyDate(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const sameYear = d.getFullYear() === now.getFullYear();
  const dayMonth = `${d.getDate()} ${MONTH_GEN_SHORT[d.getMonth()]}`;
  return sameYear ? dayMonth : `${dayMonth} ${d.getFullYear()}`;
}

// «последний запрос сегодня, 14:32» / «вчера, 20:41» / «20 ноя»; запросов не было —
// «запросов не было» (макет § «Ключи площадок»). Время — локальное (часы браузера):
// даты приходят в ISO UTC, а «сегодня/вчера» админ читает по своим часам.
export function formatLastUsed(iso: string | null | undefined): string {
  if (!iso) return 'запросов не было';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'запросов не было';
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const t = d.getTime();
  if (t >= startOfToday) return `сегодня, ${hm}`;
  if (t >= startOfToday - 86_400_000) return `вчера, ${hm}`;
  return `${d.getDate()} ${MONTH_GEN_SHORT[d.getMonth()]}`;
}

// === Порог квоты (макет, решение #7): < 80 % — accent, 80–99 % — warning, 100 % — danger ===
// Цвет — не единственный сигнал: у 100 % у подписи появляется «· исчерпана», число остаётся.
export type QuotaTone = 'accent' | 'warning' | 'danger';

export function quotaPercent(used: number, limit: number | null | undefined): number | null {
  // null/undefined — без лимита: полосы нет. 0 — НЕ «без лимита»: бэк
  // (ExternalKeyStore) принимает 0 как валидный лимит, каждый запрос упрётся в квоту,
  // поэтому 0 = 100 % — полоса danger и подпись «· исчерпана» (честный UI, Д-Ф6).
  if (limit == null) return null;
  if (limit <= 0) return 100;
  return Math.min(100, Math.max(0, (used / limit) * 100));
}

export function quotaTone(pct: number): QuotaTone {
  if (pct >= 100) return 'danger';
  if (pct >= 80) return 'warning';
  return 'accent';
}

