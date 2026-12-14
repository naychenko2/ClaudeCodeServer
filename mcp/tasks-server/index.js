// MCP-сервер задач ClaudeHomeServer: stdio, JSON-RPC (newline-delimited),
// без внешних зависимостей — деплой не требует npm install.
//
// ЗАМОРОЖЕН (ветка отката, ADR-012 фаза 2 волна 2): источник контракта —
// backend/ClaudeHomeServer/Services/Mcp/Http/TasksToolset.cs; правки схем/поведения
// обязаны ехать парой с http-веткой (сторож парности — TasksToolsetParityTests).
// Файл не удалять: Mcp:HttpTransport=false возвращает tasks на stdio с этим env.
//
// Окружение (задаёт ClaudeSession при запуске claude):
//   TASKS_API_URL    — базовый URL бэкенда (http://127.0.0.1:5000)
//   TASKS_API_TOKEN  — сервисный JWT владельца сессии
//   TASKS_PROJECT_ID — id проекта сессии; пусто = контекст личных задач
//   TASKS_EXECUTE    — "0" = аварийно убрать tasks_run_executor (прямые запуски сервера).
//                      В продукте инструмент подключён всегда: можно ли запускать исполнителя
//                      на конкретном ходу, решает бэкенд ([DenyOnDelegatedTurn])
//   TASKS_SESSION_ID — id чата-источника: проставляется в sourceSessionId создаваемых задач
//   TASKS_SELF_PERSONA_ID — персона текущего чата: постановщик (createdByPersonaId) создаваемых задач
//   TASKS_EXTRA_PROJECT_IDS          — CSV id проектов из кросс-проектных привязок ProjectTasks
//                                      текущей персоны: их задачи доступны в дополнение к TASKS_PROJECT_ID
//   TASKS_EXTRA_PROJECT_IDS_READONLY — CSV подмножество TASKS_EXTRA_PROJECT_IDS только для чтения
//                                      (create/update/delete там запрещены)

import { createInterface } from 'node:readline';
import { AsyncLocalStorage } from 'node:async_hooks';

// Процесс сервера не имеет права умирать от одной необработанной ошибки: вместе с ним из хода
// исчезают ВСЕ его инструменты, а незавершённые вызовы падают «Stream closed» — ровно та
// картина, на которую жаловались. Логируем и продолжаем жить: обработчики вызовов независимы,
// поэтому уцелевший процесс отработает следующий вызов, а причина останется в stderr.
process.on('unhandledRejection', err => {
  console.error(`[mcp] необработанное отклонение промиса: ${err?.stack ?? err}`);
});
process.on('uncaughtException', err => {
  console.error(`[mcp] необработанное исключение: ${err?.stack ?? err}`);
});
// CLI закрыл pipe (убил сервер, завершился ход) — писать больше некуда. Это штатное
// завершение, а не авария: без обработчика EPIPE всплыл бы как uncaughtException.
process.stdout.on('error', err => {
  if (err?.code === 'EPIPE') process.exit(0);
  console.error(`[mcp] ошибка записи в stdout: ${err?.message ?? err}`);
});


// Имя инструмента текущего вызова — уезжает в заголовке X-Mcp-Tool: без него на бэкенде
// не видно, ЧТО именно отказало (диагностика MCP шла только разбором истории чатов вручную).
// AsyncLocalStorage, а не переменная модуля: вызовы инструментов идут параллельно и
// перетирали бы её друг у друга.
const callCtx = new AsyncLocalStorage();


const API_URL = (process.env.TASKS_API_URL ?? 'http://localhost:5000').replace(/\/$/, '');
const API_TOKEN = process.env.TASKS_API_TOKEN ?? '';
const PROJECT_ID = process.env.TASKS_PROJECT_ID || null;
// tasks_run_executor подключён ВСЕГДА (состав инструментов не зависит от хода): можно ли
// запускать исполнителя ИМЕННО СЕЙЧАС, решает бэкенд по идущему ходу вызывающей сессии
// ([DenyOnDelegatedTurn] на /api/tasks/{id}/execute). Переменная осталась аварийным
// рубильником для прямых запусков сервера и выключается только явным "0" — при пустом env
// инструмент обязан быть на месте, иначе состав «мерцает» и процесс CLI перезапускается.
const EXECUTE_ENABLED = process.env.TASKS_EXECUTE !== '0';
const SESSION_ID = process.env.TASKS_SESSION_ID || null;
const SELF_PERSONA_ID = process.env.TASKS_SELF_PERSONA_ID || null;
const EXTRA_PROJECT_IDS = new Set((process.env.TASKS_EXTRA_PROJECT_IDS || '').split(',').map(s => s.trim()).filter(Boolean));
const EXTRA_PROJECT_IDS_READONLY = new Set((process.env.TASKS_EXTRA_PROJECT_IDS_READONLY || '').split(',').map(s => s.trim()).filter(Boolean));

// Пояс пользователя (задача 30f6a219): срок задачи сервер считает в User.TimeZone, а CLI хода
// может идти по другому поясу (CCS_CHAT_TZ, например America/New_York) — без подсказки модель
// ставит срок по своему локальному часу, и срок уезжает на часы. stdio-ветка берёт пояс при
// старте из GET /api/auth/me (сервисный токен хода — владельца сессии: у ребёнка и
// container-пользователя User.TimeZone свой, токен свой). Сбоя нет — нет и эха: инструкция
// без пояса и dueLocal/remindLocal не едут, деградация без поломки.
const USER_TZ = await fetch(`${API_URL}/api/auth/me`, {
  signal: AbortSignal.timeout(3000),
  headers: { Authorization: `Bearer ${API_TOKEN}` },
})
  .then(res => (res.ok ? res.json() : null))
  .then(me => (typeof me?.timeZone === 'string' && me.timeZone.trim() ? me.timeZone.trim() : null))
  .catch(() => null);

// Все проекты, чьи задачи видны в этом ходу (текущий + кросс-проектные привязки)
function allowedProjectIds() {
  const set = new Set(EXTRA_PROJECT_IDS);
  if (PROJECT_ID) set.add(PROJECT_ID);
  return set;
}

// Проект доступен для ЧТЕНИЯ (текущий или любая ProjectTasks-привязка, включая readonly).
// PROJECT_ID пуст (личный/глобальный контекст) — сужения нет вовсе (как у tasks_list scope=all):
// владение всё равно перепроверяет бэкенд, а тут это уже весь воркспейс владельца по дизайну.
function assertProjectReadable(projectId) {
  if (!PROJECT_ID || projectId === PROJECT_ID) return;
  if (!EXTRA_PROJECT_IDS.has(projectId))
    throw new Error(`Нет доступа к проекту ${projectId} — нужна привязка ProjectTasks персоне (см. tasks_list_projects).`);
}

// Проект доступен для ЗАПИСИ (текущий или полная — не readonly — привязка ProjectTasks)
function assertProjectWritable(projectId) {
  if (!PROJECT_ID) return;
  assertProjectReadable(projectId);
  if (projectId !== PROJECT_ID && EXTRA_PROJECT_IDS_READONLY.has(projectId))
    throw new Error(`Доступ к проекту ${projectId} только для чтения (привязка ProjectTasks с readonly) — создавать/менять задачи нельзя.`);
}

// Задача принадлежит проекту, видимому в этом ходу (проверка при непустом PROJECT_ID —
// закрывает дыру, когда tasks_get/tasks_list(scope=all)/tasks_search по чужому проекту
// возвращали задачу любого проекта владельца безотносительно контекста чата)
function assertTaskAccessible(task) {
  if (!PROJECT_ID) return; // чат вне проекта / глобальная персона — весь воркспейс, как и раньше
  // ЛИЧНАЯ задача владельца (без проекта) доступна из любого его чата. Контекст проекта нужен,
  // чтобы не лезть в ЧУЖИЕ проекты, а личные дела пользователя чужими не являются — владение
  // уже проверил бэкенд по токену. Раньше запрет бил и по ним: задача читалась, а tasks_update
  // по ней падал «недоступна в этом контексте» — со стороны это выглядело как отвалившийся
  // инструмент («минуту назад работало»).
  if (!task.projectId) return;
  if (!allowedProjectIds().has(task.projectId))
    throw new Error(`Задача ${task.id} недоступна в этом контексте — она принадлежит другому проекту.`);
}

// Задача видна в scope=all/tasks_search текущего контекста (та же проверка, но фильтрующая,
// не бросающая — используется на списках, где недоступные записи просто отфильтровываются)
function isTaskInScope(task) {
  if (!PROJECT_ID) return true;
  // Личные задачи владельца видны и из проектного чата — иначе scope=all обещал «все задачи
  // пользователя по всем проектам и личные», а отдавал один текущий проект (и tasks_search
  // молча терял личные находки). Дефолтный scope=context остаётся строго проектным.
  if (!task.projectId) return true;
  return allowedProjectIds().has(task.projectId);
}

// --- HTTP к бэкенду ---

// Секундная недоступность бэкенда (рестарт, деплой, перезапуск прокси) превращалась в серию
// красных карточек: ретраев не было ни одного. Паузы короткие — вызов инструмента не должен
// висеть минутами, а бэкенд поднимается быстро.
const RETRY_DELAYS_MS = [300, 900];
// За частью эндпоинтов стоит вызов модели (локальная Ollama или Claude) — им дефолта мало
const LLM_TIMEOUT_MS = 180_000;
const RETRIABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Ошибка соединения: запрос ТОЧНО не дошёл до бэкенда — повторять безопасно даже для мутаций
const isConnectionError = err =>
  ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(err?.cause?.code);

// Сеть или таймаут: запрос мог и дойти — повторяем только идемпотентные чтения
const isNetworkError = err =>
  err?.name === 'TimeoutError' || err?.name === 'AbortError'
  || err?.cause?.code !== undefined || /fetch failed/i.test(err?.message ?? '');

function shouldRetry(err, method, attempt) {
  if (attempt >= RETRY_DELAYS_MS.length) return false;
  if (isConnectionError(err)) return true;
  // Повтор POST/PUT/DELETE мог бы задвоить задачу или запустить второго исполнителя —
  // мутации повторяем только когда точно известно, что запрос не дошёл (выше)
  if ((method ?? 'GET').toUpperCase() !== 'GET') return false;
  return err?.status ? RETRIABLE_STATUS.has(err.status) : isNetworkError(err);
}

// Текст ошибки для модели с ЯВНЫМ классом. Без него «HTTP 503», «HTTP 403» и «задача
// принадлежит другому проекту» выглядят одинаково — в истории прода видно, как после первой
// красной карточки модель бросала попытки, даже когда сбой был временный.
function describeError(err) {
  if (isNetworkError(err))
    return 'Временный сбой связи с сервером'
      + (err?.name === 'TimeoutError' ? ' (таймаут)' : '')
      + '. Это не запрет — повтори вызов через несколько секунд.';
  const status = err?.status;
  if (!status) return String(err?.message ?? err);
  const body = err.bodyText ? ` ${err.bodyText}` : '';
  // 409/429 — «занято» (в т.ч. переполненная очередь сообщений занятого чата). Проверяем ДО
  // общего 5xx: совет «повтори через несколько секунд» гнал бы модель спамить в эту очередь.
  if (status === 409 || status === 429)
    return `Сейчас занято (HTTP ${status}).${body} Повтори позже, не чаще раза в 30 секунд.`;
  if (RETRIABLE_STATUS.has(status))
    return `Временный сбой на сервере (HTTP ${status}).${body} Это не запрет — повтори вызов через несколько секунд.`;
  return `Отказ (HTTP ${status}).${body} Повторять тот же вызов бессмысленно — само условие не изменится.`;
}

async function api(path, { timeoutMs = 60_000, ...options } = {}, attempt = 0) {
  try {
    const res = await fetch(`${API_URL}${path}`, {
      ...options,
      // Таймаут: без него подвисший бэкенд вешает вызов инструмента до дефолта undici (~300с)
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        Authorization: `Bearer ${API_TOKEN}`,
        ...(callCtx.getStore()?.tool ? { 'X-Mcp-Tool': callCtx.getStore().tool } : {}),
        // Сессия, в которой работает модель: по ней бэкенд определяет, идёт ли делегированный
        // ход, и сам решает, что на нём запрещено (запуск исполнителя). Состав инструментов
        // сервера при этом остаётся неизменным — иначе процесс CLI перезапускается.
        ...(SESSION_ID ? { 'X-Caller-Session-Id': SESSION_ID } : {}),
        ...(options.headers ?? {}),
      },
    });
    if (!res.ok) {
      const body = await res.text();
      const err = new Error(`HTTP ${res.status}: ${body}`);
      err.status = res.status;
      err.bodyText = body;
      throw err;
    }
    return parseBody(res);
  } catch (err) {
    if (!shouldRetry(err, options.method, attempt)) throw err;
    await sleep(RETRY_DELAYS_MS[attempt]);
    return api(path, { timeoutMs, ...options }, attempt + 1);
  }
}

// Тело успешного ответа. Пустое тело — НЕ ошибка: ASP.NET на части операций отвечает
// `Ok()` без объекта, а `res.json()` кидал на нём «Unexpected end of JSON input» —
// удавшееся действие выглядело для модели провалом, и она повторяла его второй раз.
async function parseBody(res) {
  if (res.status === 204) return null;
  const text = await res.text();
  if (!text) return null;
  try { return JSON.parse(text); }
  catch { return text; }
}

// Компактное представление задачи для ответа модели
function brief(t) {
  return {
    id: t.id,
    title: t.title,
    status: t.status,
    priority: t.priority,
    dueDate: t.dueDate ?? null,
    dueTime: t.dueTime ?? null,
    reminderMinutes: t.reminderMinutes ?? null,
    // Правило повторения показываем, только если оно активно
    recurrence: t.recurrence && t.recurrence.type !== 'none' ? t.recurrence : null,
    assignee: t.assignee ?? null,
    // Исполнитель-персона (id): задача выполняется силами Claude от её лица
    personaId: t.personaId ?? null,
    projectId: t.projectId ?? null,
    columnId: t.columnId ?? null,
    // Тип карточки: task — обычная, defect — дефект (правила DefectRules)
    kind: t.kind ?? 'task',
    // Признак наличия вердикта: true, если дефект закрыт через verification.
    // Outcome == closedWithoutCheck (без verification) выдаёт false: дизъюнкция закрытого
    // дефекта опирается на заполненный Verification ИЛИ Outcome (DefectRules).
    hasVerification: !!t.verification,
    // Исход дефекта: closedWithoutCheck у закрытого внутренним путём, null — обычная задача
    // или дефект, закрытый через verification. Парный полю outcome в http-ветке TasksToolset.cs.
    outcome: t.outcome ?? null,
    // Дата+время завершения (когда статус стал done); null — не завершена или неизвестно.
    // В режиме списка «Готово» задачи идут сверху вниз от свежих к старым по этому полю.
    completedAt: t.completedAt ?? null,
    labels: t.labels,
    subtasks: `${(t.subtasks ?? []).filter(s => s.isDone).length}/${(t.subtasks ?? []).length}`,
  };
}

// --- Эхо срока в поясе пользователя (задача 30f6a219) ---
// CLI хода может идти по другому поясу (CCS_CHAT_TZ), а срок сервер считает в User.TimeZone.
// В ответе tasks_create/tasks_update показываем фактический момент и остаток времени: модель
// видит расхождение с намерением («через 2 часа») и сама правит срок. Строки те же, что у
// http-ветки (TasksToolset → TaskDueCalculator.DueEchoText): dueLocal/remindLocal.

// UTC-момент срока из dueDate/dueTime: та же семантика, что TaskDueCalculator.DueMomentUtc
// (ParseExact-строгость, дефолт 09:00 пояса пользователя, кривой вход → null)
function dueMomentUtc(dueDate, dueTime, tz) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate ?? '')) return null;
  let h = 9, m = 0;
  if (dueTime != null) {
    if (!/^\d{2}:\d{2}$/.test(dueTime)) return null;
    h = Number(dueTime.slice(0, 2)); m = Number(dueTime.slice(3));
    if (h > 23 || m > 59) return null;
  }
  // Офсет пояса уточняется двумя итерациями utc = wall − offset(utc) (пограничные случаи DST):
  // прикладная точность минут, ошибка первой итерации в пределах часа
  const wall = Date.UTC(Number(dueDate.slice(0, 4)), Number(dueDate.slice(5, 7)) - 1, Number(dueDate.slice(8, 10)), h, m);
  let utc = wall;
  for (let i = 0; i < 2; i++) utc = wall - tzOffsetMs(utc, tz);
  return utc;
}

// Смещение пояса (мс) в указанный UTC-момент
function tzOffsetMs(utcMs, tz) {
  const p = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(utcMs)).reduce((acc, x) => (acc[x.type] = x.value, acc), {});
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - utcMs;
}

// Локальное время пояса "YYYY-MM-DD HH:MM"
function formatLocal(utcMs, tz) {
  const p = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(utcMs)).reduce((acc, x) => (acc[x.type] = x.value, acc), {});
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

// «Через N д M ч / N ч M мин / N мин / через <1 мин» либо «уже в прошлом» — как TimeLeftText C#
function timeLeftText(ms) {
  if (ms < 0) return 'уже в прошлом';
  if (ms < 60_000) return 'через <1 мин';
  if (ms < 3_600_000) return `через ${Math.floor(ms / 60_000)} мин`;
  if (ms < 48 * 3_600_000) return `через ${Math.floor(ms / 3_600_000)} ч ${Math.floor(ms / 60_000) % 60} мин`;
  return `через ${Math.floor(ms / 86_400_000)} д ${Math.floor(ms / 3_600_000) % 24} ч`;
}

// Обогащает ответ create/update эхо-полями. Без USER_TZ (сбой /api/auth/me) — ответ как есть.
function withDueEcho(task) {
  if (!task || typeof task !== 'object' || !USER_TZ) return task;
  const moment = dueMomentUtc(task.dueDate, task.dueTime, USER_TZ);
  if (!moment) return task;
  const now = Date.now();
  const out = {
    ...task,
    dueLocal: `сработает ${formatLocal(moment, USER_TZ)} ${USER_TZ}`
      + `${task.dueTime ? '' : ' (время дня по умолчанию 09:00)'} — ${timeLeftText(moment - now)}`,
  };
  if (task.reminderMinutes != null) {
    const at = moment - task.reminderMinutes * 60_000;
    out.remindLocal = `напоминание ${formatLocal(at, USER_TZ)} ${USER_TZ} — ${timeLeftText(at - now)}`;
  }
  return out;
}

// --- Инструменты ---

const CONTEXT_NOTE = PROJECT_ID
  ? 'Контекст — текущий проект.'
  : 'Контекст — личные задачи пользователя (вне проектов).';

const ENUMS = {
  status: ['todo', 'inProgress', 'done'],
  priority: ['urgent', 'high', 'medium', 'low'],
  assignee: ['me', 'claude'],
};

// Дефолтные колонки доски (когда у проекта нет кастомных, а также для личных задач)
const DEFAULT_COLUMNS = [
  { id: 'todo', name: 'К выполнению', category: 'todo' },
  { id: 'inProgress', name: 'В работе', category: 'inProgress' },
  { id: 'done', name: 'Готово', category: 'done' },
];

// Ссылка на справочник сервера (поле instructions ответа initialize): развёрнутые пояснения
// к повторению, уровню модели, персоне-исполнителю и worktree лежат ТАМ — один раз на сервер,
// а не в каждой из схем create/update, где раньше дублировались слово в слово.
const SEE_INSTRUCTIONS = 'см. инструкции сервера tasks';

// Схема columnId: колонка доски проекта. Статус выводится из категории колонки на бэке —
// достаточно указать columnId (список — через tasks_board_columns).
const COLUMN_ID_SCHEMA = {
  type: 'string',
  description: 'ID колонки доски проекта (см. tasks_board_columns); статус выставится по её категории',
};

// Правило повторения задачи (соответствует TaskRecurrence на бэке).
// Требует заданного dueDate: серия ведётся одним экземпляром — при переводе
// текущего в done автоматически создаётся следующий (нужен фич-флаг task-recurrence).
const RECURRENCE_SCHEMA = {
  type: 'object',
  description: `Повторение задачи, требует dueDate (${SEE_INSTRUCTIONS})`,
  required: ['type'],
  properties: {
    type: { type: 'string', enum: ['none', 'daily', 'weekly', 'monthly', 'yearly'] },
    interval: { type: 'integer', minimum: 1, description: 'Каждые N периодов (дефолт 1)' },
    weekdays: { type: 'array', items: { type: 'integer', minimum: 1, maximum: 7 }, description: 'Только для weekly: ISO-дни (1=Пн … 7=Вс)' },
    until: { type: 'string', description: 'Последняя дата серии YYYY-MM-DD; опустить — бессрочно' },
  },
};

const REMINDER_MINUTES_SCHEMA = {
  type: 'integer',
  description: 'Напоминание: за сколько минут до срока уведомить (0 = в момент срока). Требует dueDate.',
};

// Персона-исполнитель: id персоны, которая выполнит задачу от своего лица (с её
// характером, моделью и памятью). Список доступных персон и их id — personas_list
// (MCP personas-server). Назначение персоны автоматически ставит исполнителя Claude.
const PERSONA_ID_SCHEMA = {
  type: 'string',
  description: `ID персоны-исполнителя (см. personas_list); assignee выставится сам, "" — снять`,
};

// Время жизни чата исполнения (актуально только при исполнителе Claude/персона):
// чат исполнения удалится сам вместе с историей, если не будет активности N минут.
// Не указано — дефолт 1440 (сутки).
const EXECUTION_TTL_SCHEMA = {
  type: 'integer',
  description: 'TTL чата исполнения в минутах от последней активности (дефолт 1440)',
};

// Уровень модели исполнителя: под какую работу задача. Резолвится в конкретную модель
// на бэке (слоты «сильная/средняя/слабая» владельца). Не задан — уровень берётся
// от персоны-исполнителя и назначения места «исполнитель задач».
const MODEL_TIER_SCHEMA = {
  type: 'string',
  enum: ['strong', 'medium', 'weak'],
  description: `Уровень модели исполнения (${SEE_INSTRUCTIONS}); сомневаешься — не указывай`,
};

// Отдельное git worktree для чата-исполнителя: дерево должно УЖЕ существовать (тумблер
// worktree в чате или git worktree add). Бэкенд сверяет путь с «git worktree list» репы
// проекта; не сошлось — исполнитель просто стартует в корне проекта.
const WORKTREE_PATH_SCHEMA = {
  type: 'string',
  description: `Абсолютный путь СУЩЕСТВУЮЩЕГО git worktree проекта (${SEE_INSTRUCTIONS}); "" — убрать`,
};

const WORKTREE_BRANCH_SCHEMA = {
  type: 'string',
  description: 'Ветка этого worktree (метка в git-баре чата); пусто — из самого дерева',
};

// Markdown-итог выполнения задачи — прикрепляет исполнитель при завершении/обновлении.
// null/отсутствует = не менять, "" = очистить (как у description).
const RESULT_MARKDOWN_SCHEMA = {
  type: 'string',
  description: 'Markdown-описание итога выполнения (заменяет целиком). "" — очистить.',
};

// Ссылки на файлы проекта — относительные пути от корня проекта через / (напр. "src/index.ts").
// Заменяют список целиком.
const LINKED_FILES_SCHEMA = {
  type: 'array',
  items: { type: 'string' },
  description: 'Пути файлов проекта (от корня проекта, через /). Заменяют список целиком.',
};

// Тип карточки задачи: task — обычная, defect — дефект (правила DefectRules).
const KIND_SCHEMA = {
  type: 'string',
  enum: ['task', 'defect'],
  description: `Тип карточки (${SEE_INSTRUCTIONS})`,
};

// Шаги воспроизведения дефекта. steps обязателен у дефекта, expected/actual — пояснения
// наблюдателя, опциональны. Передаётся ЦЕЛИКОМ: частичное обновление стирает прежние поля.
const REPRO_SCHEMA = {
  type: 'object',
  description: `Шаги воспроизведения дефекта (${SEE_INSTRUCTIONS})`,
  properties: {
    steps: { type: 'string', description: 'Шаги (markdown); обязательны у дефекта' },
    expected: { type: 'string', description: 'Ожидаемое поведение (опционально)' },
    actual: { type: 'string', description: 'Фактическое поведение (опционально)' },
  },
};

// Подтверждение проверки дефекта. Автора (человек/персона) и отметку времени бэкенд ставит
// сам по сессии вызова; MCP передаёт комментарий проверяющего и вердикт (исход витка).
const VERIFICATION_SCHEMA = {
  type: 'object',
  description: 'Вердикт: исполнитель своего step/rework не снимает; withdrawn агента — только с notes; returnReason — при returned (other — с текстом в notes); этап поиска (флаг NoVerdict маршрута) закрывается без вердикта-суждения: присланные accepted/accepted_with_remarks/returned отклоняются до записи, withdrawn разрешён',
  properties: {
    notes: { type: 'string' },
    verdict: {
      type: 'string',
      enum: ['accepted', 'accepted_with_remarks', 'returned', 'withdrawn'],
    },
    returnReason: {
      type: 'string',
      enum: ['size', 'side-effect', 'contract', 'robustness', 'quality', 'other'],
    },
  },
};

// Критерии приёмки и свидетельства. Парные AcceptanceSchema/EvidenceSchema http-ветки TasksToolset.cs.
const ACCEPTANCE_SCHEMA = {
  type: 'array',
  description: 'Критерии приёмки {id?, text, covers?}: заменяют список целиком; исполнитель их не меняет; пустой id — c1, c2…',
  items: {
    type: 'object',
    required: ['text'],
    // Трассировка «требование → критерий» (разрез §1, шаг 2B): только схема — covers едут
    // прозрачно внутри acceptance-массива; паритет вложенных схем держит TasksToolsetParityTests.
    properties: {
      covers: {
        type: 'array',
        items: { type: 'string' },
        description: 'id требований фичи (R1…Rn из Acceptance эпика), которые закрывает критерий; только внутри фичи',
      },
    },
  },
};

const EVIDENCE_SCHEMA = {
  type: 'array',
  description: 'Свидетельства {criterionId, how, result}: добавляются; закрытие требует свидетельство на каждый критерий',
  items: {
    type: 'object',
    required: ['criterionId', 'how', 'result'],
  },
};

// Исход дефекта: closedWithoutCheck — внутренний путь закрытия без отдельной проверки.
const OUTCOME_SCHEMA = {
  type: 'string',
  enum: ['closedWithoutCheck'],
  description: `Исход дефекта (${SEE_INSTRUCTIONS})`,
};

// Разметка фичи (режим «Исполнение фичи»). Описания по одной строке: общий лимит на
// tool-level description ≤ 1950 символов (стек MCP режет длинные), значения — enum'ы.
// Парные поля http-ветки TasksToolset.cs (FeatureIdSchema/RoleSchema/StepRefSchema/LaneSchema/
// ReviewOfSchema) — паритет по составу полей держит TasksToolsetParityTests.
const FEATURE_ID_SCHEMA = {
  type: 'string',
  description: `Id задачи-эпика фичи (${SEE_INSTRUCTIONS})`,
};

const ROLE_SCHEMA = {
  type: 'string',
  // Паритет с TaskRoles.All (http-ветка TasksToolset.cs): порядок значений обязан
  // совпадать — его сверяет TasksToolsetParityTests.EnumЗначения_СовпадаютПосимвольно.
  enum: ['feature', 'cut', 'design', 'plan', 'step', 'rework', 'review', 'qa', 'final', 'merge', 'consult'],
  description: 'Роль в фиче: feature · cut · design (задача дизайнера, этап необязателен) · plan · step · rework · review · qa · final · merge · consult',
};

const STEP_REF_SCHEMA = {
  type: 'string',
  description: 'Код шага из плана (у step/rework)',
};

const LANE_SCHEMA = {
  type: 'string',
  description: 'Линия (бэк/фронт; у step/rework)',
};

const REVIEW_OF_SCHEMA = {
  type: 'array',
  items: { type: 'string' },
  description: 'Id задач, которые оценивает это ревью/проверка/финал; у role=rework — обязательная связь с review/qa/final той же фичи',
};

// Структурный список шагов плана (честный прогресс фичи): массив {stepRef, title, lane}.
// Допустим только у role=plan; stepRef непуст и уникален, лимиты — в TaskManager.
const PLAN_STEPS_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      stepRef: { type: 'string', description: 'Код шага (уникален, непуст)' },
      title: { type: 'string', description: 'Название шага' },
      lane: { type: 'string', description: 'Линия (бэк/фронт)' },
      kind: {
        type: 'string',
        enum: ['step', 'review', 'qa', 'final'],
        description: 'Вид: step (по умолчанию) — исполняемый шаг, в знаменателе; review/qa/final — не шаг плана',
      },
    },
  },
  description: 'Структурный список шагов плана: планировщик (role=plan) заполняет знаменатель «сколько всего»; stepRef непуст и уникален',
};

// Ссылки через свойства объектов в inputSchema линтер TS на .js не всегда видит —
// явное использование убирает ложные ворнинги «declared but never read».
void KIND_SCHEMA; void REPRO_SCHEMA; void VERIFICATION_SCHEMA; void OUTCOME_SCHEMA;
void FEATURE_ID_SCHEMA; void ROLE_SCHEMA; void STEP_REF_SCHEMA; void LANE_SCHEMA; void REVIEW_OF_SCHEMA; void PLAN_STEPS_SCHEMA;

// Справочник сервера (поле instructions ответа initialize): клиент кладёт его в контекст один
// раз на сервер, тогда как повторённый в схемах текст оплачивается в каждой из них — правило
// повторения, уровень модели и worktree шли ×2 (tasks_create + tasks_update). Лимит ~1950 символов
// из сторожа McpInstructionsLengthGuardTests — держим суть, подробности в описаниях схем.
const INSTRUCTIONS = [
  'Справочники сервера «Задачи» (на них ссылаются описания инструментов).',
  '',
  'ПОВТОРЕНИЕ (recurrence): требует dueDate; ОДИН экземпляр серии, следующий создаётся при завершении',
  '  текущего. type: daily|weekly|monthly|yearly; "none" — только в tasks_update (снять). interval —',
  '  каждые N периодов (2 недели = weekly + interval 2).',
  '',
  'УРОВЕНЬ МОДЕЛИ (modelTier): strong — архитектура/ревью/запутанный баг; medium — реализация',
  '  по плану/тесты/доки; weak — механическая правка. Не задан — от персоны-исполнителя и системы.',
  '',
  'WORKTREE (worktreePath): дерево должно УЖЕ существовать — бэкенд сверяет путь с «git worktree',
  '  list» проекта, чужой путь игнорируется.',
  '',
  'ДЕФЕКТЫ (kind=defect): правила DefectRules — нельзя создать сразу в done, попасть в колонку',
  '  ревью без repro.steps, закрыть без verification или outcome. kind можно менять и после',
  '  создания (tasks_update({ id, kind: "task" })).',
  '',
  'REPRO: steps обязателен, expected/actual опциональны. Передаётся ЦЕЛИКОМ — для правки одного',
  '  поля шлите весь объект, иначе прежние поля пропадут. Стереть — передайте {} целиком.',
  '',
  'VERIFICATION/OUTCOME: один из двух для закрытия дефекта. Поля принимают и tasks_complete,',
  '  и tasks_update (если хочется сменить verdict/outcome без немедленного done).',
  '  verification.notes — комментарий проверяющего (автора и время бэк ставит сам по',
  '  X-Caller-Session-Id). outcome=closedWithoutCheck — снять дефект без отдельной проверки.',
  '',
  'ОЧИСТКА в tasks_update: "" в dueDate/dueTime убирает срок, -1 в reminderMinutes — снимает',
  '  напоминание, -1 в executionExpiresAfterMinutes — делает чат бессрочным.',
  '',
  'ПЛАН (planSteps): задача role=plan заполняет planSteps — структурный список шагов',
  '  [{stepRef, title, lane}]; stepRef непуст и уникален. Markdown плана — проза, знаменатель',
  '  «сколько всего» берётся из planSteps. Доработка (role=rework) ОБЯЗАНА ссылаться на',
  '  review/qa/final той же фичи через reviewOf — иначе 400 (связь обязательна при создании).',
].join('\n');

const TOOLS = [
  {
    name: 'tasks_list_projects',
    description: 'Проекты, чьи задачи доступны в этом ходу (текущий плюс кросс-проектные привязки): ' +
      'id, имя, readOnly. По ним выбирай projectId для tasks_create/tasks_list.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'tasks_list',
    description: `Список задач. ${CONTEXT_NOTE} scope=all — все задачи пользователя по всем проектам и личные.`,
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ENUMS.status, description: 'Фильтр по статусу' },
        priority: { type: 'string', enum: ENUMS.priority, description: 'Фильтр по приоритету' },
        assignee: { type: 'string', enum: ENUMS.assignee, description: 'Фильтр по исполнителю (me — пользователь, claude — Claude)' },
        from: { type: 'string', description: 'Срок от даты включительно, YYYY-MM-DD (задачи без срока не попадают)' },
        to: { type: 'string', description: 'Срок до даты включительно, YYYY-MM-DD (задачи без срока не попадают)' },
        scope: { type: 'string', enum: ['context', 'all'], description: 'context (дефолт) — текущий проект/личные; all — все задачи пользователя' },
        projectId: { type: 'string', description: 'Явный проект — переопределяет scope, только его задачи' },
      },
    },
  },
  {
    name: 'tasks_search',
    description: 'Поиск задач по названию, описанию и меткам — по всем задачам пользователя (все проекты + личные).',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Строка поиска' },
      },
    },
  },
  {
    name: 'tasks_get',
    description: 'Полная карточка задачи по id: описание (markdown), подзадачи, метки, срок.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string', description: 'ID задачи (полный или его начало от 8 символов)' } },
    },
  },
  {
    name: 'tasks_create',
    description: `Создать задачу. ${CONTEXT_NOTE}`,
    inputSchema: {
      type: 'object',
      required: ['title'],
      properties: {
        title: { type: 'string', description: 'Название задачи' },
        description: { type: 'string', description: 'Описание (markdown)' },
        priority: { type: 'string', enum: ENUMS.priority, description: 'Приоритет (по умолчанию medium)' },
        dueDate: { type: 'string', description: 'Срок YYYY-MM-DD' },
        dueTime: { type: 'string', description: 'Время HH:MM' },
        reminderMinutes: REMINDER_MINUTES_SCHEMA,
        recurrence: RECURRENCE_SCHEMA,
        assignee: { type: 'string', enum: ENUMS.assignee, description: 'Исполнитель' },
        personaId: PERSONA_ID_SCHEMA,
        modelTier: MODEL_TIER_SCHEMA,
        worktreePath: WORKTREE_PATH_SCHEMA,
        worktreeBranch: WORKTREE_BRANCH_SCHEMA,
        subtasks: { type: 'array', items: { type: 'string' }, description: 'Названия подзадач' },
        labels: { type: 'array', items: { type: 'string' }, description: 'Метки' },
        columnId: COLUMN_ID_SCHEMA,
        executionExpiresAfterMinutes: EXECUTION_TTL_SCHEMA,
        kind: KIND_SCHEMA,
        repro: REPRO_SCHEMA,
        featureId: FEATURE_ID_SCHEMA,
        role: ROLE_SCHEMA,
        stepRef: STEP_REF_SCHEMA,
        lane: LANE_SCHEMA,
        reviewOf: REVIEW_OF_SCHEMA,
        acceptance: ACCEPTANCE_SCHEMA,
        planSteps: PLAN_STEPS_SCHEMA,
        projectId: { type: 'string', description: 'Проект задачи, если не текущий (см. tasks_list_projects; нужен полный доступ)' },
      },
    },
  },
  {
    name: 'tasks_update',
    description: 'Обновить поля задачи: поля как при создании, передавай только изменяемые. ' +
      `Очистка значений и сброс повторения — ${SEE_INSTRUCTIONS}.`,
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'ID задачи' },
        title: { type: 'string' },
        description: { type: 'string', description: 'Описание (markdown), заменяет целиком' },
        status: { type: 'string', enum: ENUMS.status },
        priority: { type: 'string', enum: ENUMS.priority },
        dueDate: { type: 'string', description: 'YYYY-MM-DD или "" чтобы убрать срок' },
        dueTime: { type: 'string', description: 'HH:MM или "" чтобы убрать время' },
        reminderMinutes: REMINDER_MINUTES_SCHEMA,
        recurrence: RECURRENCE_SCHEMA,
        // S2b-2b: значением может быть username участника проекта задачи — фиксированного
        // enum здесь быть не может (списка username'ов в схеме нет); «me»/«claude» — прежние
        assignee: { type: 'string', description: 'me, claude или username участника' },
        personaId: PERSONA_ID_SCHEMA,
        modelTier: MODEL_TIER_SCHEMA,
        worktreePath: WORKTREE_PATH_SCHEMA,
        worktreeBranch: WORKTREE_BRANCH_SCHEMA,
        resultMarkdown: RESULT_MARKDOWN_SCHEMA,
        linkedFiles: LINKED_FILES_SCHEMA,
        labels: { type: 'array', items: { type: 'string' }, description: 'Метки (заменяют целиком)' },
        columnId: { ...COLUMN_ID_SCHEMA, description: COLUMN_ID_SCHEMA.description + '; "" — сброс на дефолтную' },
        executionExpiresAfterMinutes: EXECUTION_TTL_SCHEMA,
        kind: KIND_SCHEMA,
        repro: REPRO_SCHEMA,
        featureId: FEATURE_ID_SCHEMA,
        role: ROLE_SCHEMA,
        stepRef: STEP_REF_SCHEMA,
        lane: LANE_SCHEMA,
        reviewOf: REVIEW_OF_SCHEMA,
        acceptance: ACCEPTANCE_SCHEMA,
        evidence: EVIDENCE_SCHEMA,
        planSteps: PLAN_STEPS_SCHEMA,
        verification: VERIFICATION_SCHEMA,
        outcome: OUTCOME_SCHEMA,
        projectId: { type: 'string', description: 'В другой проект (tasks_list_projects); "" — личная' },
      },
    },
  },
  {
    name: 'tasks_board_columns',
    description: `Колонки Kanban-доски ${PROJECT_ID ? 'текущего проекта' : '(личные задачи используют дефолтные)'}: id, name, category (todo/inProgress/done). Нужен, чтобы задать columnId в tasks_create/tasks_update.`,
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'tasks_complete',
    description: 'Пометить задачу выполненной (status → done) и сразу прикрепить итог: ' +
      'resultMarkdown (что сделано) и linkedFiles (итоговые файлы). Для дефекта — verification ' +
      '(кто проверил) или outcome (внутренний путь closedWithoutCheck). Это ТОЛЬКО смена статуса — ' +
      'исполнителя запускает tasks_run_executor.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'ID задачи' },
        resultMarkdown: { ...RESULT_MARKDOWN_SCHEMA, description: 'Короткий итог сделанного (markdown)' },
        linkedFiles: { ...LINKED_FILES_SCHEMA, description: 'Итоговые файлы проекта (пути от корня, через /)' },
        evidence: EVIDENCE_SCHEMA,
        verification: VERIFICATION_SCHEMA,
        outcome: OUTCOME_SCHEMA,
      },
    },
  },
  {
    name: 'tasks_delete',
    description: 'Удалить задачу безвозвратно.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string', description: 'ID задачи' } },
    },
  },
  {
    name: 'tasks_add_subtask',
    description: 'Добавить подзадачу к задаче.',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'title'],
      properties: {
        taskId: { type: 'string', description: 'ID родительской задачи' },
        title: { type: 'string', description: 'Название подзадачи' },
      },
    },
  },
  {
    name: 'tasks_toggle_subtask',
    description: 'Отметить подзадачу выполненной или снять отметку. Подзадачу можно указать по id или точному названию.',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'isDone'],
      properties: {
        taskId: { type: 'string', description: 'ID задачи' },
        subtaskId: { type: 'string', description: 'ID подзадачи' },
        subtaskTitle: { type: 'string', description: 'Точное название подзадачи (если id неизвестен)' },
        isDone: { type: 'boolean', description: 'true — выполнена' },
      },
    },
  },
  // tasks_suggest_meta и tasks_normalize_title из инструментов чата убраны: это UI-хелперы
  // формы задачи, их зовёт фронт по REST (/api/tasks/ai/classify, /ai/normalize-title).
  // За две недели наблюдений модель не позвала их ни разу — заголовок и приоритет она
  // и так формулирует сама, прямо в tasks_create.
  {
    name: 'tasks_find_duplicate',
    description: 'Проверить, дублирует ли новая задача одну из существующих задач владельца (предотбор по ключевым словам + ' +
      'модель). Возвращает {duplicateId, reason} или duplicateId=null. Полезно перед tasks_create, чтобы не плодить дубли.',
    inputSchema: {
      type: 'object',
      required: ['title'],
      properties: {
        title: { type: 'string', description: 'Название новой задачи' },
        description: { type: 'string', description: 'Описание (опционально)' },
      },
    },
  },
];

// tasks_run_executor — только на пользовательском ходу (env выставляет ClaudeSession):
// исполнитель порождает новую сессию Claude, на агентных ходах не даётся (анти-рекурсия)
if (EXECUTE_ENABLED) {
  TOOLS.push({
    name: 'tasks_run_executor',
    description: 'Запустить Claude-исполнителя задачи: отдельная сессия в проекте задачи ' +
      '(личная — чат вне проекта), работает в фоне и сама ведёт статус через tasks_*. ' +
      'Возвращает задачу с id сессии-исполнителя. ' +
      'НЕ отмечает задачу выполненной — для смены статуса на done используй tasks_complete.',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: { taskId: { type: 'string', description: 'ID задачи' } },
    },
  });
}

// tasks_start_feature (B4 фичи «Персоны заводят фичи сами»): stdio-дверь к тому же
// FeatureStartService, что и http-ветка — внутренний REST POST /api/tasks/start-feature,
// второй реализации нет. Схема — зеркало http-схемы (TasksToolset.cs), паритет проверяет
// TasksToolsetParityTests. Аргументов persona/model/workflow/confirm/autoStart/merge/deploy
// в схеме нет: ими метод не управляется; пришли — бэкенд отклонит вызов до записи.
TOOLS.push({
  name: 'tasks_start_feature',
  description: 'Запуск фичи: сервер сам создаёт чат руководителя проекта, регистрирует эпик и доставляет инициатор. Успех — started с chatId/epicId; повтор с тем же брифом возвращает те же ID.',
  inputSchema: {
    type: 'object',
    required: ['projectId', 'title'],
    properties: {
      projectId: { type: 'string', description: 'Целевой проект' },
      title: { type: 'string', description: 'Название фичи, 1–200' },
      briefText: { type: 'string', description: 'Текст брифа, 1–50000; ровно один из briefText/briefNoteId' },
      briefNoteId: { type: 'string', description: 'Заметка-бриф (notes_search/notes_read); ровно один из briefText/briefNoteId' },
      preferredRoute: { type: 'string', description: 'Пожелание маршрута, ≤2000; пожелание, не решение маршрута' },
    },
  },
});

// tasks_change_route (M4, разрез 6fa30f10 §3): для ПАРНОСТИ состава здесь заглушка-отказ.
// Живая реализация — только в http-ветке (TasksToolset): агентская смена маршрута меряется
// живым контекстом хода (сессия-вызыватель, актор, рамка, глубина делегирования), которого
// у stdio-процесса нет. Схема — зеркало http-схемы; паритет проверяет TasksToolsetParityTests.
TOOLS.push({
  name: 'tasks_change_route',
  description: 'Смена маршрута фичи агентом: по активному мандату человека применяет сразу, без мандата — подаёт заявку владельцу. Доступно только по HTTP-ветке сервера задач.',
  inputSchema: {
    type: 'object',
    required: ['featureId', 'reason'],
    properties: {
      featureId: { type: 'string', description: 'Эпик фичи' },
      templateId: { type: 'string', description: 'Целевой шаблон; не задан — текущий (тогда разрешены только пропуски)' },
      skipped: { type: 'array', items: { type: 'string' }, description: 'Id снимаемых optional-этапов; не задан — прежние пропуски' },
      reason: { type: 'string', description: 'Причина смены, 1..500 символов' },
    },
  },
});

// --- Реализация инструментов ---

function json(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

async function callTool(name, args) {
  switch (name) {
    case 'tasks_list_projects': {
      const entries = [];
      if (PROJECT_ID) entries.push({ id: PROJECT_ID, readOnly: false });
      for (const id of EXTRA_PROJECT_IDS) entries.push({ id, readOnly: EXTRA_PROJECT_IDS_READONLY.has(id) });
      const result = [];
      for (const e of entries) {
        try {
          const proj = await api(`/api/projects/${encodeURIComponent(e.id)}`);
          result.push({ id: e.id, name: proj.name, readOnly: e.readOnly, current: e.id === PROJECT_ID });
        } catch { /* проект удалён/недоступен — пропускаем */ }
      }
      return json(result);
    }

    case 'tasks_list': {
      const params = new URLSearchParams();
      // from/to — фильтр по диапазону срока (DueDate) на бэке, границы включительно
      for (const k of ['status', 'priority', 'assignee', 'from', 'to'])
        if (args[k]) params.set(k, String(args[k]));

      // projectId явно указан — точечный запрос по одному (доступному) проекту, вне scope
      if (args.projectId) {
        const pid = String(args.projectId);
        assertProjectReadable(pid);
        params.set('projectId', pid);
        return json((await api(`/api/tasks?${params}`)).map(brief));
      }

      if (args.scope === 'all') {
        const data = await api(`/api/tasks?${params}`);
        return json(data.filter(isTaskInScope).map(brief));
      }

      if (PROJECT_ID) params.set('projectId', PROJECT_ID);
      else params.set('personal', 'true');
      const data = await api(`/api/tasks?${params}`);
      return json(data.map(brief));
    }

    case 'tasks_search': {
      const params = new URLSearchParams({ q: String(args.query ?? '') });
      const data = await api(`/api/tasks?${params}`);
      return json(data.filter(isTaskInScope).map(brief));
    }

    case 'tasks_get': {
      const task = await api(`/api/tasks/${args.id}`);
      assertTaskAccessible(task);
      return json(task);
    }

    case 'tasks_board_columns': {
      if (!PROJECT_ID)
        return json({ note: 'Личные задачи используют дефолтные колонки.', columns: DEFAULT_COLUMNS });
      const proj = await api(`/api/projects/${PROJECT_ID}`);
      const cols = proj.boardColumns && proj.boardColumns.length ? proj.boardColumns : DEFAULT_COLUMNS;
      return json(cols.map(c => ({ id: c.id, name: c.name, category: c.category })));
    }

    case 'tasks_create': {
      const body = { title: args.title };
      for (const k of ['description', 'priority', 'dueDate', 'dueTime', 'reminderMinutes', 'recurrence', 'assignee', 'personaId', 'modelTier', 'worktreePath', 'worktreeBranch', 'labels', 'columnId', 'executionExpiresAfterMinutes', 'kind', 'repro', 'acceptance'])
        if (args[k] !== undefined) body[k] = args[k];
      // Происхождение задачи из окружения хода: персона-постановщик (если ход шёл от её лица)
      // и чат-источник. Чат-источник — факт «задача рождена в этом чате», он не зависит от того,
      // кто говорил, поэтому шлём его всегда, когда известен id чата. Раньше оба поля гейтевались
      // персоной — рудимент механики докладов (требование персон с обеих сторон уже снято, см.
      // TaskExecutionService.ShouldReportToDelegator), и задача из обычного чата без персоны
      // оставалась без SourceSessionId → её чат-исполнитель всплывал в корень вместо дочерней связи.
      if (SELF_PERSONA_ID) body.createdByPersonaId = SELF_PERSONA_ID;
      if (SESSION_ID) body.sourceSessionId = SESSION_ID;
      if (Array.isArray(args.subtasks) && args.subtasks.length)
        body.subtasks = args.subtasks.map(t => ({ title: String(t) }));
      // Целевой проект: по умолчанию текущий; явный projectId, отличный от текущего,
      // требует полной (не readonly) привязки ProjectTasks
      const targetProjectId = args.projectId ? String(args.projectId) : PROJECT_ID;
      if (targetProjectId && targetProjectId !== PROJECT_ID) assertProjectWritable(targetProjectId);
      const path = targetProjectId ? `/api/projects/${targetProjectId}/tasks` : '/api/tasks';
      return json(withDueEcho(await api(path, { method: 'POST', body: JSON.stringify(body) })));
    }

    case 'tasks_update': {
      const { id, ...rest } = args;
      // Текущая задача должна быть видна в этом контексте (закрывает дыру: без этого можно
      // было редактировать чужой проект по одному только taskId, зная его)
      if (PROJECT_ID) assertTaskAccessible(await api(`/api/tasks/${id}`));
      // Перенос в другой проект — целевой проект должен быть доступен на запись
      if (rest.projectId) assertProjectWritable(String(rest.projectId));
      return json(withDueEcho(await api(`/api/tasks/${id}`, { method: 'PUT', body: JSON.stringify(rest) })));
    }

    case 'tasks_complete': {
      if (PROJECT_ID) assertTaskAccessible(await api(`/api/tasks/${args.id}`));
      const body = { status: 'done' };
      if (args.resultMarkdown !== undefined) body.resultMarkdown = args.resultMarkdown;
      if (args.linkedFiles !== undefined) body.linkedFiles = args.linkedFiles;
      // Для дефекта бэкенд требует verification или outcome (DefectRules); MCP-слой
      // не подставляет автора вердикта — бэкенд берёт personaId из сессии вызова
      // (X-Caller-Session-Id) сам, иначе мы бы затирали фактического автора дефолтом чата.
      if (args.verification !== undefined) body.verification = args.verification;
      if (args.evidence !== undefined) body.evidence = args.evidence;
      if (args.outcome !== undefined) body.outcome = args.outcome;
      const task = await api(`/api/tasks/${args.id}`, { method: 'PUT', body: JSON.stringify(body) });
      // Мягкое предупреждение (паритет с CompleteResponse http-ветки): ревью/проверку/финал
      // фичи закрыли без вердикта — карточка его не покажет, а блокировать закрытие ради UI
      // нельзя. Отдельное поле warning, не notes.
      if (task && task.featureId && ['review', 'qa', 'final'].includes(task.role) && !task.verification?.verdict)
        task.warning = 'У ревью/проверки/финала фичи нет вердикта — карточка его не покажет. '
          + 'Задайте verification.verdict (accepted · accepted_with_remarks · returned · withdrawn).';
      return json(task);
    }

    case 'tasks_run_executor': {
      // Аварийный рубильник прямого запуска (TASKS_EXECUTE="0"); в продукте запрет по ходу
      // приходит от бэкенда — 403 с объяснением, почему запуск сейчас невозможен
      if (!EXECUTE_ENABLED) throw new Error('tasks_run_executor выключен на этом сервере (TASKS_EXECUTE=0)');
      const t = await api(`/api/tasks/${args.taskId}/execute`, { method: 'POST' });
      return json({
        id: t.id,
        title: t.title,
        status: t.status,
        executorSessionId: t.linkedSessionId ?? null,
        note: 'Исполнитель запущен и работает в фоне — прогресс виден в связанной сессии и статусе задачи.',
      });
    }

    case 'tasks_start_feature': {
      // stdio-дверь (B4): гейты и сага — на бэкенде, тот же FeatureStartService, что и у
      // http-ветки; второй реализации нет по построению (постановка B4: «третьей реализации нет»).
      // Запрещённые аргументы не фильтруем — бэкенд отклонит вызов с чужим аргументом до
      // записи, и модель увидит отказ. Кросс-проектный вызов — как у tasks_create: требует
      // полной привязки ProjectTasks (в личном чате PROJECT_ID пуст — гард no-op, отказ
      // вернёт бэкенд по гейтам сервиса).
      if (PROJECT_ID && String(args.projectId) !== PROJECT_ID) assertProjectWritable(String(args.projectId));
      return json(await api('/api/tasks/start-feature', { method: 'POST', body: JSON.stringify(args) }));
    }

    case 'tasks_delete': {
      if (PROJECT_ID) assertTaskAccessible(await api(`/api/tasks/${args.id}`));
      await api(`/api/tasks/${args.id}`, { method: 'DELETE' });
      return { content: [{ type: 'text', text: `Задача ${args.id} удалена.` }] };
    }

    case 'tasks_add_subtask': {
      // Подзадачи обновляются списком целиком: читаем, добавляем, сохраняем
      const task = await api(`/api/tasks/${args.taskId}`);
      if (PROJECT_ID) assertTaskAccessible(task);
      const subtasks = [...task.subtasks, { id: '', title: String(args.title), isDone: false }];
      return json(await api(`/api/tasks/${args.taskId}`, {
        method: 'PUT', body: JSON.stringify({ subtasks }),
      }));
    }

    case 'tasks_toggle_subtask': {
      const task = await api(`/api/tasks/${args.taskId}`);
      if (PROJECT_ID) assertTaskAccessible(task);
      const match = s =>
        (args.subtaskId && s.id === args.subtaskId) ||
        (args.subtaskTitle && s.title === args.subtaskTitle);
      if (!task.subtasks.some(match))
        throw new Error('Подзадача не найдена — проверьте subtaskId/subtaskTitle через tasks_get');
      const subtasks = task.subtasks.map(s => match(s) ? { ...s, isDone: Boolean(args.isDone) } : s);
      return json(await api(`/api/tasks/${args.taskId}`, {
        method: 'PUT', body: JSON.stringify({ subtasks }),
      }));
    }

    case 'tasks_change_route':
      // Заглушка-отказ (M4): живой путь — http-ветка бэкенда (TasksToolset tasks_change_route).
      // Здесь нет живого контекста хода (сессия-вызыватель, актор, рамка, глубина делегирования),
      // поэтому смена маршрута через stdio невозможна по построению — не «не реализована», а закрыта.
      throw new Error('tasks_change_route доступен только по HTTP-ветке сервера задач (MCP-конфиг хода); в stdio-процессе смены маршрута нет');

    case 'tasks_find_duplicate': {
      const body = { title: String(args.title), description: args.description, projectId: PROJECT_ID || null };
      return json(await api('/api/tasks/ai/find-duplicate', { method: 'POST', body: JSON.stringify(body), timeoutMs: LLM_TIMEOUT_MS }));
    }

    default:
      throw new Error(`Неизвестный инструмент: ${name}`);
  }
}

// --- JSON-RPC поверх stdio (newline-delimited) ---

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

const rl = createInterface({ input: process.stdin, terminal: false });

// Обработка ОДНОГО JSON-RPC сообщения. Вынесена из обработчика строки, чтобы поддержать
// batch (массив сообщений): раньше массив уходил в деструктуризацию, id оказывался undefined,
// и запрос молча терялся — ответа клиент не получал вовсе и ждал до своего таймаута.
async function handleMessage(msg) {
  // null — валидный JSON: деструктуризация его роняла процесс (unhandled rejection),
  // а вместе с процессом исчезали ВСЕ инструменты сервера («Stream closed»)
  if (msg === null || typeof msg !== 'object') return;

  const { id, method, params } = msg;
  // Нотификации (без id) не требуют ответа
  if (id === undefined || id === null) return;

  try {
    switch (method) {
      case 'initialize':
        reply(id, {
          protocolVersion: params?.protocolVersion ?? '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'tasks', version: '1.0.0' },
          instructions: INSTRUCTIONS,
        });
        break;
      case 'tools/list':
        reply(id, { tools: TOOLS });
        break;
      case 'tools/call': {
        try {
          reply(id, await callCtx.run({ tool: params.name },
            () => callTool(params.name, params.arguments ?? {})));
        } catch (err) {
          // Ошибка инструмента — валидный результат с isError, не protocol error
          reply(id, {
            content: [{ type: 'text', text: `Ошибка: ${describeError(err)}` }],
            isError: true,
          });
        }
        break;
      }
      case 'ping':
        reply(id, {});
        break;
      default:
        replyError(id, -32601, `Метод не поддерживается: ${method}`);
    }
  } catch (err) {
    replyError(id, -32603, String(err?.message ?? err));
  }
}

rl.on('line', async line => {
  line = line.trim();
  if (!line) return;
  let msg;
  try { msg = JSON.parse(line); }
  catch (err) {
    // Раньше битая строка проглатывалась молча — сбой было невозможно связать с причиной
    console.error(`[mcp] пропущена нечитаемая строка stdin: ${err?.message ?? err}`);
    return;
  }
  // Batch: по спецификации это массив сообщений (мы эхом подтверждаем protocolVersion
  // клиента, включая версии, где batch разрешён) — обрабатываем каждое.
  if (Array.isArray(msg)) { for (const one of msg) await handleMessage(one); return; }
  await handleMessage(msg);
});
