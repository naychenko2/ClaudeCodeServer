import { useEffect, useState } from 'react';
import { Plus } from 'lucide-react';
import type { AuthState, KnowledgeBaseSummary } from '../../types';
import type { HubTabValue } from '../../components/HubTabs';
import { HubHeader } from '../../components/HubHeader';
import { MobileToolbarHeader } from '../../components/Toolbar';
import { C, FONT, FS, ISLAND, R, SHADOW, SP, FAB_CLEAR_PAD } from '../../lib/design';
import { useKnowledge, useKnowledgeConfigured, ensureKnowledgeLoaded, bumpKnowledge } from '../../lib/knowledge';
import { api } from '../../lib/api';
import { parseHash, navPush, navReplace, getNav, type NavSnapshot } from '../../lib/nav';
import { IslandScaffold, ConfirmDialog, EmptyState, IconField } from '../../components/ui';
import { PageCanvas } from '../../components/ui/PageCanvas';
import { useIsMobile } from '../../lib/breakpoints';
import { PanelZone } from '../../pages/workspace/PanelZone';
import { knowledgePanels } from '../../pages/workspace/panelStackState';
import { KNOWLEDGE_KEYS } from '../../pages/workspace/panelCatalog';
import { KnowledgeList, KnowledgeEmptyState } from './KnowledgeList';
import { KnowledgeView } from './KnowledgeView';
import { NewKnowledgeBaseDialog } from './NewKnowledgeBaseDialog';
import { AddDocumentDialog } from './AddDocumentDialog';
import { IconSearch, IconPlus } from './shared';

export function KnowledgePage({ auth, onLogout, onHubTab }: {
  auth: AuthState;
  onLogout: () => void;
  onHubTab: (t: HubTabValue) => void;
}) {
  const isMobile = useIsMobile();
  const items = useKnowledge();
  const configured = useKnowledgeConfigured();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [mobileView, setMobileView] = useState<'list' | 'item'>('list');
  const [newDialog, setNewDialog] = useState(false);
  const [addDocFor, setAddDocFor] = useState<KnowledgeBaseSummary | null>(null);
  const [deleteKb, setDeleteKb] = useState<KnowledgeBaseSummary | null>(null);

  // Раздел живёт на рельсе панелей: ширина, сворачивание и раскладка — в состоянии
  // зон (прежние sidebarMode и общая на все разделы ширина больше не нужны)

  // Загрузка списка для мобильного скелета: стор знаний не различает «ещё не
  // загружено» и «пусто», а скелет 72 нужен именно до первого ответа
  const [loading, setLoading] = useState(true);
  useEffect(() => { void ensureKnowledgeLoaded().finally(() => setLoading(false)); }, []);

  // Диплинк #/knowledge/{id}
  useEffect(() => {
    const t = parseHash();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- диплинк из хэша #/knowledge/{id} при монтировании
    if (t?.screen === 'knowledge' && t.knowledgeId) { setSelectedId(t.knowledgeId); setMobileView('item'); }
  }, []);

  // Открытие базы по id из ленты активности (событие knowledge_changed в командном
  // центре): pending в sessionStorage + событие cc-open-knowledge (канал как у заметок).
  // При монтировании после switchHubTab id подхватывается сразу через consume().
  useEffect(() => {
    const consume = () => {
      const id = sessionStorage.getItem('cc_pending_knowledge');
      if (id) {
        sessionStorage.removeItem('cc_pending_knowledge');
        setSelectedId(id); setMobileView('item');
        navPush({ screen: 'knowledge', knowledge: id });
      }
    };
    consume();
    window.addEventListener('cc-open-knowledge', consume);
    return () => window.removeEventListener('cc-open-knowledge', consume);
  }, []);

  // Back/forward браузера внутри вкладки «Знания»
  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      const s = e.state as NavSnapshot | null;
      if (s?.screen === 'knowledge') {
        setSelectedId(s.knowledge ?? null);
        setMobileView(s.knowledge ? 'item' : 'list');
      }
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // Удалённую из списка базу (с другого устройства) — снимаем выбор
  useEffect(() => {
    if (selectedId && !items.some(i => i.id === selectedId)) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- защита от залипания на удалённой базе знаний
      setSelectedId(null); setMobileView('list');
    }
  }, [items, selectedId]);

  const filtered = filter.trim()
    ? items.filter(i => i.title.toLowerCase().includes(filter.trim().toLowerCase()))
    : items;
  const selected = selectedId ? items.find(i => i.id === selectedId) ?? null : null;

  const selectKb = (id: string) => {
    setSelectedId(id); setMobileView('item'); navPush({ screen: 'knowledge', knowledge: id });
  };
  const clearKb = () => {
    setSelectedId(null); setMobileView('list');
    if (getNav()?.knowledge) navReplace({ screen: 'knowledge' });
  };

  const onAddDocument = (kb: KnowledgeBaseSummary) => setAddDocFor(kb);
  const doDelete = async () => {
    if (!deleteKb) return;
    const id = deleteKb.id;
    setDeleteKb(null);
    try { await api.knowledgeBases.remove(id); }
    catch { return; }
    bumpKnowledge();
    if (selectedId === id) clearKb();
  };

  // --- Сайдбар: управление (фильтр + «Новая») + список ---
  const sidebarControls = (
    <div style={{ padding: '10px 10px 9px', borderBottom: `1px solid ${C.border}`, display: 'flex', flexDirection: 'column', gap: 8, flex: 'none' }}>
      <div style={{
        display: 'flex', alignItems: 'center', gap: 6, background: C.bgWhite, border: `1px solid ${C.border}`,
        borderRadius: R.md, height: 30, padding: '0 8px', color: C.textMuted,
      }}>
        <IconSearch size={15} />
        <input type="search" autoComplete="off" value={filter} onChange={e => setFilter(e.target.value)} placeholder="Поиск…"
          style={{ flex: 1, minWidth: 0, border: 'none', outline: 'none', background: 'transparent', fontFamily: FONT.sans, fontSize: 12.5, color: C.textHeading }} />
      </div>
      <button onClick={() => setNewDialog(true)} style={{ ...newBtn, flex: 1, justifyContent: 'center' }}>
        <IconPlus size={16} />Новая
      </button>
    </div>
  );

  const sidebar = (
    <>
      {sidebarControls}
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', paddingBottom: FAB_CLEAR_PAD }}>
        <KnowledgeList
          items={filtered}
          selectedId={selectedId}
          isMobile={isMobile}
          onSelect={selectKb}
          onAddDocument={onAddDocument}
          onDelete={setDeleteKb}
        />
      </div>
    </>
  );

  // Панель рельсы «Базы» — тот же контент, что и в мобильном сайдбаре; заголовок
  // рисует PanelShell
  const zonePanels = {
    knowledgeList: (
      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', background: C.bgWhite }}>
        {sidebar}
      </div>
    ),
  };

  const centerPane = selected
    ? <KnowledgeView key={selected.id} kb={selected} isMobile={isMobile}
        onBack={clearKb} onAddDocument={onAddDocument} onDelete={setDeleteKb} />
    : <KnowledgeEmptyState configured={configured} isMobile={isMobile} onNew={() => setNewDialog(true)} />;

  // --- Dify не настроен — весь раздел недоступен ---
  if (!configured) {
    return (
      <PageCanvas>
        {/* Мобильная шапка 56 с «назад» вместо шапки хаба (хаб Г: у вложенных
            экранов второго эшелона шапка с «назад», а не шапка раздела) */}
        {isMobile
          ? <MobileToolbarHeader title="Знания" onBack={() => onHubTab('more')} backLabel="Назад в «Ещё»" />
          : <HubHeader value="knowledge" onTab={onHubTab} auth={auth} onLogout={onLogout} />}
        <div style={{ flex: 1, minHeight: 0 }}><KnowledgeEmptyState configured={false} isMobile={isMobile} onNew={() => setNewDialog(true)} /></div>
      </PageCanvas>
    );
  }

  // Мобильный список (хаб Г, screens-hub.md «Знания»): шапка 56 с «назад»,
  // инлайн-поиск 44, базы строками 72, главная кнопка «+ База» 48. Метка
  // «ошибка синка» не рисуется: у KnowledgeBaseSummary нет полей синка,
  // а новых ручек постановка не разрешает (см. отчёт к задаче).
  const mobileList = (
    <div style={{ position: 'relative', height: '100%', display: 'flex', flexDirection: 'column', background: C.bgPanel }}>
      <MobileToolbarHeader title="Знания" onBack={() => onHubTab('more')} backLabel="Назад в «Ещё»" />
      <div style={{ padding: `${SP.sm}px ${SP.lg}px`, flexShrink: 0 }}>
        <IconField
          icon={<IconSearch size={16} />}
          value={filter}
          onChange={setFilter}
          placeholder="Поиск по базам…"
          isMobile
        />
      </div>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', paddingBottom: 88 }}>
        {loading ? (
          <MobileKbSkeleton />
        ) : items.length === 0 ? (
          <KnowledgeEmptyState configured isMobile onNew={() => setNewDialog(true)} />
        ) : filtered.length === 0 ? (
          <div style={{ padding: SP.lg }}>
            <EmptyState
              compact
              icon={<IconSearch size={18} />}
              title="Ничего не найдено"
              subtitle={`По запросу «${filter.trim()}» баз нет.`}
            />
          </div>
        ) : (
          <KnowledgeList
            items={filtered}
            selectedId={selectedId}
            isMobile
            onSelect={selectKb}
            onAddDocument={onAddDocument}
            onDelete={setDeleteKb}
          />
        )}
      </div>
      {/* Главная кнопка 48 над таббаром (таббар монтирует App соседним блоком —
          низ страницы совпадает с его верхом) */}
      <button type="button" onClick={() => setNewDialog(true)} style={kbFabStyle}>
        <Plus size={18} strokeWidth={2} />База
      </button>
    </div>
  );

  const body = isMobile ? (
    (mobileView === 'list' || !selected)
      ? mobileList
      : <div style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>{centerPane}</div>
  ) : (
    // Десктоп: рельса панелей по краям | центр на холсте (как в «Заметках»:
    // контент лежит полупрозрачным листом прямо на дудл-фоне страницы)
    <IslandScaffold
      left={<PanelZone side="left" panelStack={knowledgePanels} allowedKeys={KNOWLEDGE_KEYS} panels={zonePanels} />}
      right={<PanelZone side="right" panelStack={knowledgePanels} allowedKeys={KNOWLEDGE_KEYS} panels={zonePanels} />}
      centerBare
      center={
        // Лист в тон ответу Claude в чате — фон страницы просвечивает, но не мешает
        <div style={{ flex: 1, minWidth: 0, minHeight: 0, background: C.msgBg, borderRadius: ISLAND.radius, overflow: 'hidden' }}>{centerPane}</div>
      }
    />
  );

  return (
    <PageCanvas>
      {/* Мобильная шапка живёт внутри mobileList (у вида базы — своя, у KnowledgeView) */}
      {!isMobile && <HubHeader value="knowledge" onTab={onHubTab} auth={auth} onLogout={onLogout} />}
      <div style={{ flex: 1, minHeight: 0 }}>
        {body}
      </div>

      {newDialog && (
        <NewKnowledgeBaseDialog
          onClose={() => setNewDialog(false)}
          onCreated={id => { setNewDialog(false); selectKb(id); }}
        />
      )}
      {addDocFor && (
        <AddDocumentDialog
          kb={addDocFor}
          onClose={() => setAddDocFor(null)}
          onAdded={() => setAddDocFor(null)}
        />
      )}
      {deleteKb && (
        <ConfirmDialog
          title={`Удалить базу «${deleteKb.title}»?`}
          subtitle={<>Будут безвозвратно удалены все документы базы. Действие необратимо.</>}
          confirmLabel="Удалить"
          confirmVariant="danger"
          onConfirm={doDelete}
          onCancel={() => setDeleteKb(null)}
        />
      )}
    </PageCanvas>
  );
}

const newBtn: React.CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 5, background: C.accent, color: C.onAccent,
  border: 'none', borderRadius: R.md, padding: '7px 12px', fontSize: 13, fontWeight: 500,
  cursor: 'pointer', fontFamily: FONT.sans, flex: 'none',
};

// Главная кнопка «+ База» 48 (макет hub.html#knowledge: fab над таббаром).
// Низ страницы совпадает с верхом таббара (таббар монтирует App соседним
// блоком), поэтому достаточно отступа SP.md от низа.
const kbFabStyle: React.CSSProperties = {
  position: 'absolute', right: SP.lg, bottom: SP.md,
  display: 'flex', alignItems: 'center', gap: SP.sm, height: 48, padding: `0 ${SP.lg}px`,
  borderRadius: R.xxl, border: 'none', background: C.accent, color: C.onAccent,
  fontFamily: FONT.sans, fontSize: FS.md, fontWeight: 600, cursor: 'pointer',
  boxShadow: SHADOW.fab,
};

// Скелет мобильного списка: три строки 72 (плитка 44 + две строки текста)
function MobileKbSkeleton() {
  return (
    <div style={{ padding: '8px 8px 20px' }} aria-busy="true" aria-label="Загрузка баз">
      {[0, 1, 2].map(i => (
        <div key={i} style={{
          display: 'flex', alignItems: 'center', gap: SP.md, minHeight: 72,
          padding: `${SP.sm}px 10px`, marginBottom: 2,
        }}>
          <div style={{ width: 44, height: 44, borderRadius: R.md, background: C.bgSelected, flexShrink: 0 }} />
          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ height: 13, width: '55%', borderRadius: R.sm, background: C.bgSelected }} />
            <div style={{ height: 11, width: '35%', borderRadius: R.sm, background: C.bgSelected }} />
          </div>
        </div>
      ))}
    </div>
  );
}
