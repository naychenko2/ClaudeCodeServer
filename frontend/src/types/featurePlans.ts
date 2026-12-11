// Планы и макеты фичи (волна 3 «Обзор фич») — ТОЛЬКО в ответе
// `GET /api/tasks/features/{id}` (поля `plans` и `mockups`). Источник правды — БЭК:
// проектор собирает планы (role=plan/cut/design/consult) и макеты (из шапки/linkedFiles);
// фронт только показывает. Все поля nullable-терпимы: UI обязан пережить отсутствие
// любого (старые ответы не несут plans/mockups).

// Роль плановой задачи: plan — план; cut — разрез; design — дизайн; consult — консультация;
// interview — бриф интервью (этап маршрута «Бриф интервью», роль серверная — P2-2).
export type FeaturePlanRole = 'plan' | 'cut' | 'design' | 'consult' | 'interview';

// План фичи: задача-план/разрез/консультация с её метаданными.
export interface FeaturePlan {
  // Id задачи-плана.
  taskId: string;
  // Роль: plan | cut | design | consult.
  role: FeaturePlanRole;
  // Название плана.
  title: string;
  // Автор (PersonaId); null — без автора.
  authorPersonaId: string | null;
  // Момент создания (ISO-строка).
  createdAt: string;
  // Момент завершения (ISO-строка); null — не завершён.
  completedAt: string | null;
  // true — у плана есть текст (тело).
  hasText: boolean;
  // Пути макетов, связанных с планом.
  mockupPaths: string[];
  // Версия результата этапа (бэк TaskItem.ResultVersion, S-DL); null/нет — легаси-артефакт
  // без версии. Страница фичи и карточка в чате читают ТО ЖЕ состояние с задачи (S-DL),
  // не второй стор. Аддитивное: старый ответ (plans без версии) его не несёт.
  version?: number | null;
  // Состояние решения по версии (бэк StageDecision.State): pending|approved|returned|
  // superseded; null/нет — решения нет (легаси-маршрут без поля Approval). Плашка
  // «ждёт согласования vN» строится по нему и стоит при любом Show (Show управляет только
  // карточкой в ленте, страница результат показывает всегда).
  decisionState?: string | null;
  // Кто принял решение (бэк StageDecision.By); null/нет — решение не принято.
  decisionBy?: string | null;
  // Момент решения (бэк StageDecision.At, ISO); null/нет — решение не принято.
  decisionAt?: string | null;
}

// Статус макета: draft — черновик; approved — принят; rejected — отклонён.
export type FeatureMockupStatus = 'draft' | 'approved' | 'rejected';

// Файл макета: путь + существует ли в дереве проекта.
export interface FeatureMockupFile {
  // Путь файла (от корня проекта).
  path: string;
  // true — файл существует в дереве проекта.
  exists: boolean;
  // Ветка, в которой лежит файл (FS-B3b); нет — main.
  branch?: string;
}

// Материал фичи (FS-B3a): файл, созданный задачей фичи.
export interface FeatureMaterial {
  path: string;
  taskId: string;
  // Момент появления (ISO-строка).
  at: string;
}

// Макет фичи: путь, название, статус, файлы, источник и автор.
export interface FeatureMockup {
  // Путь макета (от корня проекта).
  path: string;
  // Название макета.
  title: string;
  // Статус; null — не задан.
  status: FeatureMockupStatus | null;
  // Файлы макета.
  files: FeatureMockupFile[];
  // Автор-задача макета (FS-B3b): из её дерева читается файл; нет — читается main.
  ownerTaskId?: string;
  // Источник: header — из шапки; linkedFiles — из linkedFiles задачи.
  source: 'header' | 'linkedFiles';
  // Id задачи, к которой относится макет; null — не привязан.
  taskId: string | null;
  // Автор (PersonaId); null — без автора.
  authorPersonaId: string | null;
  // Момент изменения (ISO-строка); null — неизвестен.
  modifiedAt: string | null;
}
