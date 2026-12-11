// Раздел «Специальности» — самостоятельный экран хаба (#/specialties). Раньше жил
// режимом внутри «Персон» (PillSwitch «Персоны | Специальности»); переключатель убран,
// вход — пункт «Специальности» меню аватара. Вкладки в таббаре у раздела нет (TABLESS),
// но верхняя навигация остаётся: HubHeader рисуется здесь, как в KnowledgePage.
//
// Экраны и под-адреса те же, что были: витрина списка (#/specialties), визитка роли
// (#/specialties/{roleKey}), настройка роли (#/specialties/{roleKey}/edit, только админу).
// Роутер под-адресов — PersonasSpecialties, здесь только состояние, история и шапка.

import { useCallback, useEffect, useState } from 'react';
import { ChevronLeft } from 'lucide-react';
import type { AuthState } from '../../types';
import type { HubTabValue } from '../../components/HubTabs';
import { HubHeader } from '../../components/HubHeader';
import { PageCanvas } from '../../components/ui/PageCanvas';
import { C, FONT, FS, SP } from '../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { IconButton } from '../../components/ui/IconButton';
import { useIsMobile } from '../../lib/breakpoints';
import { useMe } from '../../lib/defaultPersona';
import { useSpecialtyCatalog } from '../../lib/specialties';
import { parseHash, navPush, navReplace, type NavSnapshot } from '../../lib/nav';
import { PersonasSpecialties } from './PersonasSpecialties';
import { PillSwitch } from '../../components/ui/PillSwitch';
import { WorkflowTemplatesAdminPanel } from '../workflowTemplates/WorkflowTemplatesAdminPanel';

type ViewMode = 'list' | 'role' | 'edit' | 'create';
type Section = 'specialties' | 'workflows';

const SECTION_OPTIONS: { value: Section; label: string }[] = [
  { value: 'specialties', label: 'Специальности' },
  { value: 'workflows', label: 'Процессы фичи' },
];

export function SpecialtiesPage({ auth, onLogout, onHubTab }: {
  auth: AuthState;
  onLogout: () => void;
  onHubTab: (t: HubTabValue) => void;
}) {
  const isMobile = useIsMobile();
  const me = useMe();
  const isAdmin = me.role === 'admin';
  // Раздел «Процессы фичи» — только админу; локальное состояние, адреса не трогает.
  const [section, setSection] = useState<Section>('specialties');

  // Стартовое положение — из адреса: #/specialties/{roleKey}[/edit]
  const [roleKey, setRoleKey] = useState<string | null>(() => {
    const t = parseHash();
    return t?.screen === 'specialties' ? (t.specialtyKey ?? null) : null;
  });
  const [viewMode, setViewMode] = useState<ViewMode>(() => {
    const t = parseHash();
    if (t?.screen !== 'specialties') return 'list';
    if (t.specialtyCreate) return 'create';
    if (!t.specialtyKey) return 'list';
    return t.specialtyEdit ? 'edit' : 'role';
  });

  // Переключатель разделов живёт только на витрине: в форме создания/правки его
  // тап размонтировал бы SpecialtyCustomForm в обход подтверждения черновика.
  const showSectionSwitch = isAdmin && viewMode === 'list' && !roleKey;
  const showWorkflows = showSectionSwitch && section === 'workflows';

  // Прямой заход по .../edit не-админом — даунгрейд до визитки (серверная правка
  // и без того закрыта, но экран формы показывать незачем). me приезжает асинхронно,
  // поэтому проверка живёт в эффекте, а не только в стартовом состоянии.
  useEffect(() => {
    if (me.loaded && !isAdmin && (viewMode === 'edit' || viewMode === 'create')) {
      setViewMode(roleKey ? 'role' : 'list');
      if (roleKey) navReplace(snapshot(roleKey, 'role'));
    }
  }, [viewMode, me.loaded, isAdmin, roleKey]);

  // Возврат/вперёд браузера: положение раздела восстанавливается из снимка истории.
  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      const s = e.state as NavSnapshot | null;
      if (s?.screen !== 'specialties') return;
      setRoleKey(s.specialty ?? null);
      setViewMode(s.specialtyCreate ? 'create'
        : !s.specialty ? 'list' : (s.specialtyEdit ? 'edit' : 'role'));
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // Строка специальности с мобильного сегмента персон (Х7): ключ приехал через
  // sessionStorage — при монтировании открываем визитку этой роли
  useEffect(() => {
    let pending: string | null = null;
    try {
      pending = sessionStorage.getItem('cc_pending_specialty');
      if (pending) sessionStorage.removeItem('cc_pending_specialty');
    } catch { /* хранилище недоступно — откроется корень раздела */ }
    if (pending) { setRoleKey(pending); setViewMode('role'); }
  }, []);

  const goList = useCallback(() => {
    setRoleKey(null); setViewMode('list');
    navPush(snapshot(null, 'list'));
  }, []);
  const goRole = useCallback((key: string) => {
    setRoleKey(key); setViewMode('role');
    navPush(snapshot(key, 'role'));
  }, []);
  const goEdit = useCallback((key: string) => {
    setRoleKey(key); setViewMode('edit');
    navPush(snapshot(key, 'edit'));
  }, []);
  // #/specialties/new — создание специальности-данных (только админ)
  const goCreate = useCallback(() => {
    setRoleKey(null); setViewMode('create');
    navPush(snapshot(null, 'create'));
  }, []);

  // Подпись мобильной шапки экрана: имя открытой роли (на визитке и в форме тулбар
  // текста не рисует — там его негде разместить), иначе имя раздела.
  const catalog = useSpecialtyCatalog();
  const roleLabel = roleKey
    ? catalog?.find(r => r.key === roleKey)?.label ?? null
    : null;

  return (
    <PageCanvas style={{ height: '100%' }}>
      <HubHeader value="specialties" onTab={onHubTab} auth={auth} onLogout={onLogout} />
      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        {isMobile && (
          <div style={{
            flex: 'none', display: 'flex', alignItems: 'center', gap: SP.sm,
            padding: `${SP.sm}px ${SP.md}px`, borderBottom: `1px solid ${C.borderLight}`,
          }}>
            {/* Кнопка «Назад» — только у визитки роли. У форм (edit/create) своя
                «Назад» в тулбаре с подтверждением черновика: вторая кнопка в шапке
                обходила бы его и молча теряла правки. */}
            {roleKey && viewMode === 'role' && (
              <IconButton onClick={goList} title="Назад" size="lg">
                <ChevronLeft size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
              </IconButton>
            )}
            <div style={{
              fontFamily: FONT.serif, fontSize: FS.md, fontWeight: 600,
              color: C.textHeading, overflow: 'hidden', textOverflow: 'ellipsis',
              whiteSpace: 'nowrap', flex: 1, minWidth: 0,
            }}>
              {viewMode === 'create' ? 'Новая специальность' : (roleLabel ?? 'Специальности')}
            </div>
          </div>
        )}
        {showSectionSwitch && (
          <div style={{ flex: 'none', padding: `${SP.sm}px ${SP.md}px`, display: 'flex' }}>
            <PillSwitch<Section> value={section} onChange={setSection} options={SECTION_OPTIONS} isMobile={isMobile} />
          </div>
        )}
        {showWorkflows && !roleKey ? (
          <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
            <WorkflowTemplatesAdminPanel />
          </div>
        ) : (
        <div style={{ flex: 1, minHeight: 0 }}>
          <PersonasSpecialties
            roleKey={roleKey}
            viewMode={viewMode}
            isMobile={isMobile}
            onNavigateList={goList}
            onNavigateRole={goRole}
            onNavigateEdit={goEdit}
            onNavigateCreate={goCreate}
          />
        </div>
        )}
      </div>
    </PageCanvas>
  );
}

// Снимок навигации раздела — одна точка сборки: адрес (#/specialties/…) собирает
// toHash из lib/nav по этим же полям.
function snapshot(key: string | null, mode: ViewMode): NavSnapshot {
  if (mode === 'create') return { screen: 'specialties', specialtyCreate: true };
  return { screen: 'specialties', specialty: key, specialtyEdit: mode === 'edit' };
}
