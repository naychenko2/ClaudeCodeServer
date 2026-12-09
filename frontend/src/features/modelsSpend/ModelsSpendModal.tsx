import { useCallback, useEffect, useMemo, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { Modal } from '../../components/ui';
import { MobileToolbarHeader } from '../../components/Toolbar';
import { useIsMobile } from '../../lib/breakpoints';
import { C, FONT, FS, MODAL_W, SP, Z } from '../../lib/design';
import { api } from '../../lib/api';
import { useModels } from '../../lib/models';
import { useProviderData, type TierKey } from '../../lib/modelProvidersShared';
import { consumeOpenRequest, consumeDraftRequest, subscribeModelProvidersNav } from '../../lib/modelProvidersNav';
import { reloadPresetSettings, saveLayer, useSaveState } from '../../lib/presets';
import type { LayerReducer } from '../../lib/presets';
import { QuotasTab } from './QuotasTab';
import { SlotsTab } from './SlotsTab';
import { ApplyTab } from './ApplyTab';
import { ChainsTab } from './ChainsTab';
import type { BalanceChipData } from './BalanceChip';

// Раздел «Модели и расход» (редизайн v4): одна модалка с четырьмя вкладками —
// Расход / Модели / Применение / Цепочки. Названия короткие: полоса вкладок
// обязана влезать в ширину модалки без горизонтального скролла. Первым идёт «Расход»:
// раздел открывают чаще всего ради денег. Решение владельца 24.08.2026: «Особые
// правила» переехали из этой модалки в раздел «Персоны» (вкладка «Специальности»
// центральной зоны) — модалка осталась про деньги и маршруты. Третий слой
// «Пользователю…» — admin-only на «Цепочках». Прежние «Использование» и «Поставщики
// моделей» растворены здесь: квоты — в последней вкладке, слоты/применение — в
// первых трёх. Локальное состояние модалки — только вкладка и контекст
// пользователя; слои настроек живут в модульном сторе presets.ts
// (useSpecialtySettings + useSaveState), write-стор ключует scope+userId.

export type ModelsSpendTab = 'quotas' | 'slots' | 'apply' | 'chains';
type TabKey = ModelsSpendTab;
type Scope = 'global' | 'owner' | 'user';

// Подпись группы мобильной секции (каркас Г, .cap): капсом, приглушённо
function Cap({ children }: { children: ReactNode }) {
  return (
    <div style={{
      fontSize: FS.xxs, fontWeight: 700, letterSpacing: '0.06em', textTransform: 'uppercase',
      color: C.textMuted, padding: `${SP.lg}px 0 ${SP.xs}px`,
    }}>
      {children}
    </div>
  );
}

export function ModelsSpendModal({ balances, initialTab = 'quotas', onClose }: {
  balances?: BalanceChipData[];
  // «Применение» — из редактора картинок, где рисование не настроено
  initialTab?: ModelsSpendTab;
  onClose: () => void;
}) {
  const isMobile = useIsMobile();
  // Стартовая вкладка — «Расход»: с ним приходят чаще, чем с настройкой моделей.
  // Диплинки (эффект ниже) перекрывают этот дефолт после маунта.
  const [tab, setTab] = useState<TabKey>(initialTab);

  // Роль и контекст уровня «Модели по умолчанию»: null = общие (админ) или свои (не-админ)
  const [me, setMe] = useState<Awaited<ReturnType<typeof api.auth.me>> | null>(null);
  const isAdmin = me?.role === 'admin';
  const [contextUserId, setContextUserId] = useState<string | null>(null);
  const data = useProviderData(isAdmin, contextUserId);
  const models = useModels();

  // Флаг «надо начать черновик новой цепочки» (A2): requestNewPreset() из панели выбора
  // модели — переключаемся на вкладку слотов и просим SlotsTab раскрыть первую карточку.
  const [pendingDraft, setPendingDraft] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api.auth.me().then(d => { if (!cancelled) setMe(d); }).catch(() => { if (!cancelled) setMe(null); });
    return () => { cancelled = true; };
  }, []);

  // Диплинк «Собрать цепочку…» (requestNewPreset из панелей выбора модели):
  // открываем раздел прямо на вкладке «Модели» (перекрывая стартовый «Расход»)
  // и просим начать черновик.
  // Тот же разбор — и при маунте (запрос пришёл до открытия), и по событию, когда модалка
  // уже открыта (диплинк #/models из уведомления поверх открытого раздела).
  useEffect(() => {
    const take = () => {
      const requested = consumeOpenRequest();
      if (requested) setTab(requested);
      if (consumeDraftRequest()) { setTab('slots'); setPendingDraft(true); }
    };
    take();
    return subscribeModelProvidersNav(take);
  }, []);

  // Балансы внешних сервисов (fal/glif/Yandex). Открыли из UsageWidget — prop
  // `balances` приходит уже с таймером POLL_MS, свой фетч дал бы stale-данные и
  // двойную нагрузку. Открыли из HubHeader/WorkspacePage без prop — добываем
  // сами при маунте (та же логика, что в UsageWidget).
  const [selfBalances, setSelfBalances] = useState<BalanceChipData[]>([]);
  useEffect(() => {
    if (balances !== undefined) return;
    let cancelled = false;
    api.fal.account(7)
      .then(d => {
        if (cancelled || !d.enabled || typeof d.balance !== 'number') return;
        setSelfBalances(prev => [...prev.filter(b => b.key !== 'fal'), { key: 'fal', label: 'fal.ai', value: d.balance! }]);
      })
      .catch(() => {});
    api.yandex.account(30)
      .then(d => {
        const v = d.account?.balance ? parseFloat(d.account.balance) : NaN;
        if (cancelled || !d.enabled || isNaN(v)) return;
        setSelfBalances(prev => [...prev.filter(b => b.key !== 'yandex'),
          { key: 'yandex', label: 'Yandex Cloud', value: v, rub: (d.account?.currency ?? 'RUB') === 'RUB' }]);
      })
      .catch(() => {});
    api.glif.account()
      .then(d => {
        if (cancelled || !d.enabled || typeof d.balance !== 'number') return;
        setSelfBalances(prev => [...prev.filter(b => b.key !== 'glif'), { key: 'glif', label: 'glif', value: d.balance!, credits: true }]);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [balances]);

  // Слои настроек специальностей и пресетов — из модульного стора presets.ts.
  // Снимок settings вкладки читают сами (useSpecialtySettings в точках записи —
  // структурный запрет, чтобы ни одна точка записи не получала слой снаружи).
  // saving/resetting/error — write-стор: флаги операций и баннер ошибки модалки.
  const { savingScope, savingUserId, settingsError } = useSaveState();

  // Запись слоя: редьюсерная семантика (стор сам считает next из текущего снимка).
  // Обёртка стабильна через useCallback, чтобы вкладки не перерисовывались на каждом
  // маунте модалки. ADR-012 снял owner/user-слои: userId больше не нужен, запись всегда
  // идёт в общий слой (PUT /specialties/settings/global, admin-only).
  const onSaveLayer = useCallback(
    (_scope: Scope, reducer: LayerReducer): Promise<void> =>
      saveLayer('global', reducer, null),
    [],
  );

  const onReloadSettings = useCallback((): void => { reloadPresetSettings(); }, []);

  const tierModels = useMemo<Record<TierKey, string>>(() => ({
    strong: data.effectiveTierModel('strong'),
    medium: data.effectiveTierModel('medium'),
    weak: data.effectiveTierModel('weak'),
  }), [data]);

  const ollamaModel = data.info?.model ?? undefined;
  const ollamaProvider = data.info?.provider;

  const tabs: { key: TabKey; label: string }[] = [
    { key: 'quotas', label: 'Расход' },
    { key: 'slots', label: 'Модели' },
    { key: 'apply', label: 'Применение' },
    { key: 'chains', label: 'Цепочки' },
  ];

  const tabBtnStyle = (active: boolean): CSSProperties => ({
    font: 'inherit', fontFamily: FONT.sans, fontSize: FS.base, fontWeight: 600,
    color: active ? C.accent : C.textSecondary, background: 'transparent',
    border: 'none', borderBottom: `2px solid ${active ? C.accent : 'transparent'}`,
    padding: '10px 12px', cursor: 'pointer', whiteSpace: 'nowrap', flexShrink: 0,
  });

  // Мобильная ветка (screens-hub.md «providers»): вкладки модалки становятся
  // группами одного экрана — подпись группы плюс содержимое прежней вкладки.
  // Выбор модели остаётся внутри SlotsTab (селект Ф1).
  if (isMobile) {
    return (
      <div style={{
        position: 'fixed', inset: 0, zIndex: Z.modal, background: C.bgMain,
        display: 'flex', flexDirection: 'column',
      }}>
        <MobileToolbarHeader title="Поставщики моделей" onBack={onClose} backLabel="Назад" />
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: `0 ${SP.lg}px ${SP.xxl}px` }}>
          <Cap>Расход</Cap>
          <QuotasTab balances={balances ?? selfBalances} onClose={onClose} />
          <Cap>Модели</Cap>
          <SlotsTab
            isAdmin={isAdmin}
            meUserId={me?.userId ?? null}
            data={data}
            contextUserId={contextUserId}
            onContextUserId={setContextUserId}
            models={models}
            tierModels={tierModels}
            ollamaModel={ollamaModel}
            ollamaProvider={ollamaProvider}
            savingScope={savingScope}
            savingUserId={savingUserId}
            onSaveLayer={onSaveLayer}
            pendingDraft={pendingDraft}
            onPendingDraftConsumed={() => setPendingDraft(false)}
          />
          <Cap>Применение</Cap>
          <ApplyTab
            isAdmin={isAdmin}
            data={data}
            models={models}
            tierModels={tierModels}
            savingScope={savingScope}
            onSaveLayer={onSaveLayer}
          />
          <Cap>Цепочки</Cap>
          <ChainsTab
            isAdmin={isAdmin}
            contextUserId={contextUserId}
            savingScope={savingScope}
            onSaveLayer={onSaveLayer}
            onReloadSettings={onReloadSettings}
            models={models}
            tierModels={tierModels}
            ollamaModel={ollamaModel}
            ollamaProvider={ollamaProvider}
          />
        </div>
      </div>
    );
  }

  return (
    <Modal title="Модели и расход" width={MODAL_W.wide} onClose={onClose}>
      <div style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        {/* Полоса вкладок */}
        <div style={{
          display: 'flex', gap: 2, borderBottom: `1px solid ${C.borderLight}`,
          overflowX: 'auto', flexShrink: 0, margin: '0 -4px',
        }}>
          {tabs.map(t => (
            <button key={t.key} type="button" style={tabBtnStyle(tab === t.key)} onClick={() => setTab(t.key)}>
              {t.label}
            </button>
          ))}
        </div>

        {settingsError && tab !== 'quotas' && (
          <div style={{ margin: '10px 0 0', padding: '7px 10px', borderRadius: 8, fontSize: FS.sm,
            color: C.dangerText, background: C.dangerBg, border: `1px solid ${C.dangerBorder}` }}>
            {settingsError}
          </div>
        )}

        {/* Тело активной вкладки */}
        <div style={{ paddingTop: 12 }}>
          {tab === 'quotas' && <QuotasTab balances={balances ?? selfBalances} onClose={onClose} />}
          {tab === 'slots' && (
            <SlotsTab
              isAdmin={isAdmin}
              meUserId={me?.userId ?? null}
              data={data}
              contextUserId={contextUserId}
              onContextUserId={setContextUserId}
              models={models}
              tierModels={tierModels}
              ollamaModel={ollamaModel}
              ollamaProvider={ollamaProvider}
              savingScope={savingScope}
              savingUserId={savingUserId}
              onSaveLayer={onSaveLayer}
              pendingDraft={pendingDraft}
              onPendingDraftConsumed={() => setPendingDraft(false)}
            />
          )}
          {tab === 'apply' && (
            <ApplyTab
              isAdmin={isAdmin}
              data={data}
              models={models}
              tierModels={tierModels}
              savingScope={savingScope}
              onSaveLayer={onSaveLayer}
            />
          )}
          {tab === 'chains' && (
            <ChainsTab
              isAdmin={isAdmin}
              contextUserId={contextUserId}
              savingScope={savingScope}
              onSaveLayer={onSaveLayer}
              onReloadSettings={onReloadSettings}
              models={models}
              tierModels={tierModels}
              ollamaModel={ollamaModel}
              ollamaProvider={ollamaProvider}
            />
          )}
        </div>
      </div>
    </Modal>
  );
}
