// Единый каталог действий чата — общий для карточки в списке и шапки открытого чата.
// Оба места показывают ОДИН набор: что доступно, решают колбэки/контекст (закрепление
// живёт только у чатов вне проекта, досье — только у проектных, стена — у воркспейса),
// а что стоит кнопкой снаружи, а что живёт в меню — выбор пользователя (глазик).
//
// Здесь только метаданные: ключ, подпись и дефолтная видимость. Исполнение действия
// у каждого места своё (в карточке переименование правит имя на месте, в шапке —
// диалогом), и склеивать эти реализации в один рантайм смысла нет.

import { chatActionDeniedReason } from '../features/projects/members/participantGate';
import type { Project, Session } from '../types';

export type ChatActionKey =
  | 'rename' | 'pin' | 'tags' | 'subject' | 'wall' | 'notify' | 'dossier' | 'wiki' | 'expiry' | 'archive' | 'delete';

// Порядок — канонический: в каком бы месте действие ни рисовалось, соседи те же
export const CHAT_ACTION_ORDER: ChatActionKey[] = [
  'rename', 'pin', 'tags', 'subject', 'wall', 'notify', 'dossier', 'wiki', 'expiry', 'archive', 'delete',
];

export const CHAT_ACTION_LABELS: Record<ChatActionKey, string> = {
  rename: 'Переименовать',
  pin: 'Закрепить',
  tags: 'Теги',
  // Тема чата: только в списке проекта и только у корневого чата
  subject: 'Тема',
  wall: 'На стену',
  notify: 'Уведомления',
  dossier: 'Досье решений',
  wiki: 'Вики',
  expiry: 'Срок хранения',
  archive: 'В архив',
  delete: 'Удалить',
};

// Что скрыто, пока пользователь не трогал глазик. Показывать все восемь кнопок
// сразу нельзя — ряд и карточка распухнут; наружу выведено то, чем пользуются чаще,
// остальное лежит в меню и достаётся оттуда одним кликом по глазику.
//
// Наборы РАЗНЫЕ, потому что места разные по смыслу: в списке чат перебирают
// (поднять нужный, промаркировать, выкинуть лишний), а в открытом чате уже
// работают — там важнее пометить тему и видеть, что чат временный.

// Плитка в списке: Закрепить · Теги · Удалить. Архив по умолчанию под глазиком,
// но у АРХИВНОГО чата возвращается кнопкой в ряду вне зависимости от настройки
// (см. ChatCard.quickButtons) — поэтому спрятавший действие человек всё равно
// сможет вытащить чат обратно из карточки
export const CARD_ACTIONS_HIDDEN_BY_DEFAULT: ChatActionKey[] = [
  'rename', 'subject', 'wall', 'notify', 'dossier', 'wiki', 'expiry', 'archive',
];

// Шапка открытого чата: Теги · Срок хранения (у срока ещё и роль индикатора —
// у временного чата он показывает остаток). Архив убран в «⋯» по умолчанию, но
// у архивного чата становится видимой кнопкой — направление «Вернуть из архива».
// «Тема» (M2-B3) живёт в «⋯» и правом клике: путь «Тема → Без темы» — из меню,
// ряд кнопок темы не несёт (вернуть её в ряд можно тем же глазиком)
export const HEADER_ACTIONS_HIDDEN_BY_DEFAULT: ChatActionKey[] = [
  'rename', 'pin', 'wall', 'notify', 'dossier', 'subject', 'archive', 'delete',
];

// Мобильная шапка: ряд там не переносится, и каждая кнопка отъедает у названия
// чата. Наружу оставляем только срок хранения — он же индикатор временного чата;
// остальное достаётся из «⋯», которое на мобиле раскрывается боттом-шитом
export const HEADER_COMPACT_HIDDEN_BY_DEFAULT: ChatActionKey[] = [
  'rename', 'pin', 'tags', 'wall', 'notify', 'dossier', 'subject', 'archive', 'delete',
];

// Колонка «Стены»: там своя настройка видимости, ОБЩАЯ для всех чатов на стене —
// колонки узкие и одинаковые, и держать набор кнопок отдельно у каждого чата
// значило бы настраивать одно и то же по многу раз. Наружу по умолчанию только
// срок хранения (он же индикатор временного чата), остальное — из «⋯»
export const WALL_ACTIONS_HIDDEN_BY_DEFAULT: ChatActionKey[] = [
  'rename', 'pin', 'tags', 'wall', 'notify', 'dossier', 'subject', 'archive', 'delete',
];

// === Пилюли шапки чата (индикаторы, не действия) ===
// Контекст, деньги, расход, механика команды, прогресс workflow. Управляются тем
// же глазиком в «⋯», что и кнопки действий: у кого-то на экране важны деньги, у
// кого-то только контекст, а у третьего шапка должна быть пустой.
//
// Только в ОБЫЧНОЙ шапке: в колонке «Стены» пилюль нет вовсе (там узко), а на
// мобиле они склеены в одну кольцевую пилюлю — прятать в ней нечего по частям.
//
// Контекст и лимиты — одна кольцевая пилюля под ключом cost; прежнего отдельного ключа
// context больше нет, сохранённые наборы переводит migrateRingPillHidden.
export type ChatBadgeKey = 'mechanic' | 'workflow' | 'cost' | 'fal' | 'glif' | 'spend'
  // мобильная кольцевая пилюля (RingPillBadge): тем же глазиком, но целиком
  | 'mobile-pills';

export const CHAT_BADGE_ORDER: ChatBadgeKey[] = [
  'mechanic', 'workflow', 'cost', 'fal', 'glif', 'spend',
];

export const CHAT_BADGE_LABELS: Record<ChatBadgeKey, string> = {
  mechanic: 'Механика команды',
  workflow: 'Прогресс workflow',
  cost: 'Контекст и лимиты',
  fal: 'Траты fal.ai',
  glif: 'Генерации glif',
  spend: 'Расход токенов',
  'mobile-pills': 'Пилюли в шапке',
};

// Перевод сохранённого набора скрытых ключей шапки на кольцевую пилюлю. Раньше
// контекст (context) и стоимость (cost) прятались по отдельности, теперь оба живут
// в одной пилюле под ключом cost:
// - cost скрыт, context нет — человек прятал только стоимость, а контекст хотел
//   видеть: снимаем cost, иначе вместе со стоимостью пропал бы и контекст;
// - оба скрыты — пилюля остаётся скрытой;
// - ключ-сирота context вычищается в любом случае.
// Вызывается ОДИН раз (см. useActionVisibility): после перевода набор ["cost"]
// означает уже «спрятать пилюлю», и повторный прогон её бы вернул
export function migrateRingPillHidden(hidden: string[]): string[] {
  const keepCost = hidden.includes('context');
  return hidden.filter(k => k !== 'context' && (k !== 'cost' || keepCost));
}

// Перевод сохранённого набора плитки: кнопка «Тема» появилась позже, и у тех, кто
// успел тронуть глазик, её ключа в наборе нет — новая кнопка вылезала в ряд, хотя
// по дефолту (CARD_ACTIONS_HIDDEN_BY_DEFAULT) она в меню. Прячем её один раз;
// вернуть в ряд можно тем же глазиком, повторно миграция не сработает (маркер)
export function migrateCardSubjectHidden(hidden: string[]): string[] {
  return hidden.includes('subject') ? hidden : [...hidden, 'subject'];
}

// Перевод сохранённого набора плитки: кнопка «Вики» появится позже, и у тех, кто
// успел тронуть глазик, её ключа в наборе нет — новая кнопка вылезала в ряд, хотя
// по дефолту она в меню. Прячем её один раз; вернуть в ряд можно тем же глазиком,
// повторно миграция не сработает (маркер)
export function migrateCardWikiHidden(hidden: string[]): string[] {
  return hidden.includes('wiki') ? hidden : [...hidden, 'wiki'];
}

// Перевод сохранённого набора шапки (обычная и стена): действие «Тема» (M2-B3)
// добавилось позже, и у тех, кто успел тронуть глазик, его ключа в наборе нет —
// новая кнопка вылезала бы в ряд шапки, хотя по дефолту «Тема» живёт в «⋯».
// Прячем один раз; вернуть в ряд можно тем же глазиком, повторно миграция
// не сработает (маркер)
export function migrateHeaderSubjectHidden(hidden: string[]): string[] {
  return hidden.includes('subject') ? hidden : [...hidden, 'subject'];
}

// Пилюли по умолчанию показаны все — они и есть сводка состояния чата;
// прятать их имеет смысл только осознанно (в HIDDEN-наборах их нет)

// === Единый гейт разрешённых действий (M2-B3) ===
// «Строка» (сегмент чатов проекта и карточка списка) и шапка показывают один и тот же
// РАЗРЕШЁННЫЙ набор: права роли, авторство чата и онлайн решаются здесь, в одном месте
// (зеркало бэковых гейтов — participantGate.chatActionDeniedReason). Каналы входа —
// какие действия это место вообще может исполнить (дан колбэк/есть контекст) — приносит
// вызывающий: у сегмента нет «стены», у карточки вне проекта нет досье, и это не
// расхождение гейта, а данные входа.
//
// Инвариант: при одинаковом контексте набор разрешённых ключей у всех входов
// ОДИНАКОВЫЙ — расхождение ключей по ролям/онлайну есть дефект гейта, а не дизайна.

export type ChatActionEntry = 'segment' | 'card' | 'header';

export interface ChatActionGateCtx {
  entry: ChatActionEntry;
  // Мутации online-only: офлайн ни одно действие не разрешено (запрос до сервера
  // не доехал бы, а оптимистичная запись врала бы о результате)
  online: boolean;
  // Проект и чат — для гейта прав (chatActionDeniedReason): те же суженные типы,
  // что у самого гейта. Не переданы (undefined) — повод не проверяется: у карточки
  // причины приходят пропами от списка (он знает проект)
  project?: Pick<Project, 'myRole'> | null;
  chat?: Pick<Session, 'createdByUserId' | 'privateToUserId'> | null;
  myUserId?: string | null;
  // Каналы входа: false — действие этому входу недоступно (колбэка нет).
  // Не указанный ключ — канал есть
  channels?: Partial<Record<ChatActionKey, boolean>>;
  // Шапка в узкой колонке «Стены» (compact): удаления там нет вовсе
  compact?: boolean;
}

// Можно ли этому входу это действие в этом контексте
export function chatActionAllowed(key: ChatActionKey, ctx: ChatActionGateCtx): boolean {
  if (!ctx.online) return false;
  // Единственное различие входов по правилам, а не по каналам: колонка стены
  // шапки не удаляет чат (у неё нет владельца списка)
  if (ctx.entry === 'header' && ctx.compact && key === 'delete') return false;
  if (chatActionDeniedReason(key, ctx.project, ctx.chat, ctx.myUserId)) return false;
  if (ctx.channels?.[key] === false) return false;
  return true;
}

// Разрешённые ключи входа в каноническом порядке — источник и для availability-карт
// компонентов, и для теста сходимости входов
export function allowedChatActionKeys(ctx: ChatActionGateCtx): ChatActionKey[] {
  return CHAT_ACTION_ORDER.filter(k => chatActionAllowed(k, ctx));
}

// === Гонка переноса чата в тему (M2-B3) ===
// Блокировка по чату и действию на время запроса: повторный тот же выбор, пока PUT
// в полёте, не шлётся (двойной тап — одна запись); выбор другой темы заменяет полёт,
// и его поздний ответ больше не «свой» — строку не меняет. Отказ вызывающий показывает
// сам (тост) и откатывает оптимистику.
export type SubjectMoveBody = { subjectId: string | null } | { release: true };

export interface SubjectMoveGuard {
  // Запрос можно посылать: токен заказа или null — тот же выбор уже в полёте
  begin(chatId: string, body: SubjectMoveBody): object | null;
  // Ответ принадлежит ЭТОМУ заказу (не вытеснен более поздним переносом чата)
  isCurrent(chatId: string, token: object | null): boolean;
  // Заказ завершён (успех или отказ): снять с чата
  end(chatId: string, token: object | null): void;
}

const moveKeyOf = (body: SubjectMoveBody): string =>
  'release' in body ? 'release' : `s:${body.subjectId ?? 'none'}`;

export function createSubjectMoveGuard(): SubjectMoveGuard {
  const pending = new Map<string, { key: string; token: object }>();
  return {
    begin(chatId, body) {
      const key = moveKeyOf(body);
      const cur = pending.get(chatId);
      // Двойной тап того же выбора — один запрос: замок держится до ответа
      if (cur && cur.key === key) return null;
      const token = {};
      pending.set(chatId, { key, token });
      return token;
    },
    isCurrent(chatId, token) {
      return token != null && pending.get(chatId)?.token === token;
    },
    end(chatId, token) {
      if (token != null && pending.get(chatId)?.token === token) pending.delete(chatId);
    },
  };
}
