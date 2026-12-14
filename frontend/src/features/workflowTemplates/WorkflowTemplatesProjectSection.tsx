// Секция «Процессы» в карточке проекта (C1b): шаблоны процесса фич.
// Писать может только владелец проекта (временно, до ответа на вопрос 3 Андрею).
//
// Витрина карточки держит ВЫБОР (задача 98ae1ccf, пожелание Андрея 14.12):
// компактный список шаблонов проекта из listTemplates(projectId) — глобальные
// и проектные, с метой B08; выбор строки локальный (у проекта нет «активного»
// шаблона на сервере). Правка живёт НЕ в карточке: «Открыть в окне» — широкое
// окно (~1080) с действующим WorkflowTemplatesEditor, тот же монтаж, что у
// студии персон («Команда → Процессы фичи», pages/personas/index.tsx): в 1080
// редактор встаёт в две колонки вместо стопки в 500-пиксельной карточке
// (дефект 3c6e9ac6). Правка шаблона не меняет параметры проекта: редактор
// пишет только /api/workflow-templates, карточка api.projects.update не дёргает.
// После закрытия окна список перечитывается — сводка и пикер не stale.
import { useCallback, useEffect, useState } from 'react';
import { Workflow } from 'lucide-react';
import { useMe } from '../../lib/defaultPersona';
import { Badge, Button, Modal } from '../../components/ui';
import { C, FONT, FS, R, SP } from '../../lib/design';
import { AccordionSection } from '../projects/dialogs/AccordionSection';
import { workflowTemplatesApi } from './api';
import {
  canWriteProjectTemplates, entryMetaMap, itemMetaLine, pluralRu, splitEntries,
} from './workflowEditorLogic';
import { WorkflowTemplatesEditor } from './WorkflowTemplatesEditor';
import type { WorkflowTemplate, WorkflowTemplateEntry, WorkflowTemplateScope } from './types';
import type { Project } from '../../types';

export function WorkflowTemplatesProjectSection({ project }: { project: Project }): React.ReactElement {
  const me = useMe();
  const [entries, setEntries] = useState<WorkflowTemplateEntry[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Выбор строки — локальный: ключ «область:id» (как sel-ключи редактора);
  // по умолчанию — первая строка списка
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);

  // keep=true — тихое перечитывание (после закрытия окна): список и выбор не
  // гаснут на время запроса, сводка аккордеона не мигает «загрузка».
  const load = useCallback(async (keep = false) => {
    if (!keep) { setEntries(null); setLoadError(null); }
    try {
      const list = await workflowTemplatesApi.listTemplates(project.id);
      setEntries(list);
      // Успех снимает ошибку при любом keep: иначе успешный ретрай оставляет
      // секцию застрявшей на ошибке при уже загруженных данных (вердикт 9847e6d0).
      setLoadError(null);
      // Выбор переживает перезагрузку, только если строка ещё в списке: после
      // удаления шаблона prev-ключ устаревает, откат — на первую строку списка
      // (иначе подсветка исчезает тихо, вердикт 9847e6d0, кандидат 3).
      setSelectedKey(prev => {
        const first = list.length > 0 ? `${list[0].scope}:${list[0].template.id}` : null;
        return prev != null && list.some(t => `${t.scope}:${t.template.id}` === prev) ? prev : first;
      });
    } catch (e) {
      setLoadError(e instanceof Error && e.message ? e.message : 'Не удалось загрузить шаблоны');
    }
  }, [project.id]);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- загрузка списка при открытии карточки
  useEffect(() => { void load(); }, [load]);

  const canWrite = canWriteProjectTemplates(project.ownerId, me.userId);
  const { globals, locals } = entries
    ? splitEntries(entries, true)
    : { globals: [] as WorkflowTemplate[], locals: [] as WorkflowTemplate[] };
  const metas = entries ? entryMetaMap(entries) : {};

  // Сводка аккордеона: суммарное число шаблонов области (глобальные + проектные)
  // — то, что человек увидит в пикере. До загрузки сводки нет (как у секций
  // без данных: заголовок остаётся).
  const summary = entries == null
    ? undefined
    : `${entries.length} ${pluralRu(entries.length, 'шаблон', 'шаблона', 'шаблонов')}`;

  // Строка пикера: имя с тегами (встроенный/копия — как у редактора) и мета B08.
  // Выбор чисто визуальный: подсветка и data-selected. Без aria-current —
  // «активного» шаблона проекта на сервере нет, скринридер прочёл бы первую
  // строку «текущей» (вердикт 9847e6d0, кандидат 2). Повторный клик по
  // выбранной не гасит: список короток, «ничего не выбрано» здесь не нужно.
  const renderRow = (t: WorkflowTemplate, scope: WorkflowTemplateScope) => {
    const key = `${scope}:${t.id}`;
    const selected = selectedKey === key;
    const metaLine = itemMetaLine(t, metas[key]);
    return (
      <button
        key={key}
        type="button"
        data-testid="project-template-row"
        data-scope={scope}
        data-selected={selected ? 'true' : undefined}
        onClick={() => setSelectedKey(key)}
        style={{
          display: 'flex', flexDirection: 'column', gap: SP.xxs, width: '100%',
          padding: `${SP.sm}px ${SP.md}px`, textAlign: 'left', cursor: 'pointer',
          fontFamily: FONT.sans, fontSize: FS.base,
          background: selected ? C.bgSelected : 'transparent',
          border: '1px solid transparent', borderRadius: R.lg,
        }}
      >
        <span style={{ display: 'flex', alignItems: 'center', gap: SP.sm, minWidth: 0 }}>
          <span style={{
            flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            fontWeight: 600, color: C.textHeading,
          }}>
            {t.name}
          </span>
          {t.builtInKey && <Badge tone="accent" size="xs">встроенный</Badge>}
          {t.basedOn && <Badge tone="neutral" size="xs">копия</Badge>}
        </span>
        {metaLine && <span style={{ fontSize: FS.xs, color: C.textMuted }}>{metaLine}</span>}
      </button>
    );
  };

  return (
    <AccordionSection icon={Workflow} title="Процессы" summary={summary}>
      {loadError != null ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
          <div style={{ fontSize: FS.sm, color: C.dangerText }}>{loadError}</div>
          <Button variant="ghost" size="xs" dataTestId="retry-templates" onClick={() => void load(true)}>
            Повторить
          </Button>
        </div>
      ) : entries == null ? (
        <div style={{ fontSize: FS.sm, color: C.textMuted }}>Загружаю шаблоны…</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xs, minWidth: 0 }}>
          <SectionLabel>Глобальные · правит админ</SectionLabel>
          {globals.map(t => renderRow(t, 'global'))}
          <SectionLabel>Проект «{project.name}» · правит владелец</SectionLabel>
          {locals.map(t => renderRow(t, 'project'))}
          {locals.length === 0 && (
            <div style={{ fontSize: FS.sm, color: C.textSecondary, padding: `${SP.xxs}px 0` }}>
              Своих процессов в проекте пока нет — фичи берут глобальные.
            </div>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xxs, marginTop: SP.xs }}>
            <Button
              variant="secondary" size="sm" dataTestId="open-templates-window"
              onClick={() => setEditorOpen(true)}
            >
              Открыть в окне
            </Button>
            <span style={{ fontSize: FS.xs, color: C.textMuted }}>
              Правка шаблона не меняет параметры проекта.
            </span>
          </div>
        </div>
      )}
      {/* Правка — в широком окне: 1080 вмещает двухколоночный редактор
          (список 260 + колонка редактора), в карточке шириной 500 он складывался
          в стопку (дефект 3c6e9ac6). Мобайл сюда не приходит: на телефоне
          настройки — экран ProjectSettingsScreen со своей полноэкранной модалкой. */}
      {editorOpen && (
        <Modal
          width={1080}
          title={`Процессы · ${project.name}`}
          onClose={() => { setEditorOpen(false); void load(true); }}
        >
          <WorkflowTemplatesEditor
            projectId={project.id}
            projectName={project.name}
            canWrite={canWrite}
            isAdmin={me.role === 'admin'}
            mcpChoices={project.mcpServersOn ?? []}
          />
        </Modal>
      )}
    </AccordionSection>
  );
}

// Подпись секции списка: тот же стиль, что ListLabel редактора
function SectionLabel({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <div style={{
      fontSize: FS.xs, fontWeight: 600, color: C.textSecondary, textTransform: 'uppercase',
      letterSpacing: '0.05em', fontFamily: FONT.sans,
    }}>{children}</div>
  );
}
