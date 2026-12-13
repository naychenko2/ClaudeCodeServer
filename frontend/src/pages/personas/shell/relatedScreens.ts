// Точки входа студии в соседние подсистемы — только ссылки и подписи.
// Редакторы специальностей, процессов, сфер, моделей, расходов, MCP, плагинов,
// заметок и памяти НЕ переписываются: студия ведёт туда, где они уже живут.
//
// Список — данные, а не разметка: по нему рисуется диалог «Связанные экраны»
// и по нему же проверяются переходы в тестах.
import type { Project } from '../../../types';
import { navPush } from '../../../lib/nav';

export type RelatedScreenId =
  | 'specialties' | 'processes' | 'spheres' | 'models' | 'spend'
  | 'mcp' | 'plugins' | 'notes' | 'memory';

export interface RelatedScreen {
  id: RelatedScreenId;
  title: string;
  hint: string;
  // Не задан — у подсистемы нет честного перехода отсюда: показываем только подпись
  // «где это живёт», а не мёртвую кнопку.
  run?: () => void;
}

export interface RelatedScreensContext {
  project: Project | null;
  // Открыть действующий редактор процессов (WorkflowTemplatesEditor) — монтирует shell.
  onOpenProcesses?: () => void;
  // Перейти к памяти команды (вкладка студии) либо к личной памяти персоны.
  onOpenMemory?: () => void;
}

function openUrl(url: string): void {
  window.dispatchEvent(new CustomEvent('cc-open-url', { detail: { url } }));
}

export function relatedScreens(ctx: RelatedScreensContext): RelatedScreen[] {
  const { project } = ctx;
  return [
    {
      id: 'specialties',
      title: 'Специальности',
      hint: 'Каталог ролей, умений и картинок. Общая роль персоны меняется там.',
      run: () => navPush({ screen: 'specialties' }),
    },
    {
      id: 'processes',
      title: 'Процессы фичи',
      hint: project
        ? 'Действующий редактор этапов и назначений проекта — открывается как есть.'
        : 'Процессы настраиваются в настройках проекта.',
      run: ctx.onOpenProcesses,
    },
    {
      id: 'spheres',
      title: 'Сферы',
      hint: 'Состав и устав сферы — на странице проектов; студия их не меняет.',
      run: () => navPush({ screen: 'projects' }),
    },
    {
      id: 'models',
      title: 'Модели и расходы',
      hint: 'Назначения моделей, цепочки и расход — в общем разделе.',
      run: () => openUrl('#/models'),
    },
    {
      id: 'spend',
      title: 'Расход',
      hint: 'Аналитика расхода по местам и моделям.',
      run: () => navPush({ screen: 'spend' }),
    },
    {
      id: 'mcp',
      title: 'Серверы MCP',
      hint: 'Личный реестр серверов и выдача проектам — в меню профиля (⋯ → Серверы MCP).',
    },
    {
      id: 'plugins',
      title: 'Плагины',
      hint: project
        ? 'Плагины проекта открываются в его настройках.'
        : 'Плагины настраиваются в проекте.',
      run: project
        ? () => window.dispatchEvent(new CustomEvent('cc-open-plugins', { detail: { projectId: project.id } }))
        : undefined,
    },
    {
      id: 'notes',
      title: 'Заметки',
      hint: 'Общая база заметок: источники знаний персон живут там.',
      run: () => navPush({ screen: 'notes' }),
    },
    {
      id: 'memory',
      title: 'Память',
      hint: 'Память команды проекта и личная память персоны.',
      run: ctx.onOpenMemory,
    },
  ];
}
