// Раздел хаба «Специальности» (#/specialties): студия специальностей
// (SpecialtiesStudioPage) под шапкой хаба — вместо старой витрины SpecialtiesPage.
// Действующие адреса сохранены (веха интеграции, задача cac65e3b):
// • #/specialties — витрина студии;
// • #/specialties/{roleKey} — студия с открытым профилем роли; выбор строки
//   обновляет адрес, «назад/вперёд» восстанавливает роль из снимка;
// • #/specialties/{roleKey}/edit и #/specialties/new — формы настройки роли и
//   создания специальности-данных остаются на старом SpecialtiesPage: в шаге
//   студии они не переписывались, адрес не должен умирать.
import { useCallback, useEffect, useState } from 'react';
import type { AuthState } from '../../types';
import type { HubTabValue } from '../../components/HubTabs';
import { HubHeader } from '../../components/HubHeader';
import { PageCanvas } from '../../components/ui/PageCanvas';
import { navPush, parseHash, type NavSnapshot } from '../../lib/nav';
import { SpecialtiesPage } from '../../features/personas/SpecialtiesPage';
import { SpecialtiesStudioPage } from './SpecialtiesStudioPage';

// Под-адрес уходит на старые формы (настройка роли, создание записи)
const isLegacy = (t: NavSnapshot | null): boolean =>
  !!t && t.screen === 'specialties' && Boolean(t.specialtyEdit || t.specialtyCreate);

export function SpecialtiesStudioScreen({ auth, onLogout, onHubTab }: {
  auth: AuthState;
  onLogout: () => void;
  onHubTab: (t: HubTabValue) => void;
}) {
  const [legacy, setLegacy] = useState(() => isLegacy(parseHash()));
  const [selectedKey, setSelectedKey] = useState<string | null>(() => {
    const t = parseHash();
    return t?.screen === 'specialties' ? (t.specialtyKey ?? null) : null;
  });
  // Перемонтирование витрины — только при смене адреса извне (popstate, ручная
  // вставка URL): клик по строке сам ведёт выбор внутри студии и адрес не трогает.
  const [addressStamp, setAddressStamp] = useState(0);

  // «Назад/вперёд» и внешняя смена URL: под-адрес .../edit|/new переключает
  // раздел на старые формы, остальные адреса — на студию; снимок восстанавливает роль.
  useEffect(() => {
    const sync = (t: NavSnapshot | null, bump: boolean) => {
      if (!t || t.screen !== 'specialties') return;
      setLegacy(isLegacy(t));
      setSelectedKey(t.specialty ?? null);
      if (bump) setAddressStamp(s => s + 1);
    };
    const onPop = (e: PopStateEvent) => sync(e.state as NavSnapshot | null, true);
    // navPush/navReplace пишут через pushState и hashchange не диспатчат —
    // сюда попадают только внешние источники (ручной ввод, якорные ссылки).
    // Адрес разбирается в HashTarget (поле specialtyKey) — приводим к снимку (specialty)
    const onHash = () => {
      const t = parseHash();
      sync(t && t.screen === 'specialties'
        ? { screen: 'specialties', specialty: t.specialtyKey ?? null, specialtyEdit: t.specialtyEdit, specialtyCreate: t.specialtyCreate }
        : t, true);
    };
    window.addEventListener('popstate', onPop);
    window.addEventListener('hashchange', onHash);
    return () => {
      window.removeEventListener('popstate', onPop);
      window.removeEventListener('hashchange', onHash);
    };
  }, []);

  // Выбор строки обновляет адрес: «назад» браузера вернётся к прежней роли
  const onSelectKey = (key: string | null) => {
    setSelectedKey(key);
    navPush(key ? { screen: 'specialties', specialty: key } : { screen: 'specialties' });
  };

  // Вход в ОБЩУЮ правку роли (вердикт 2b2205d7, п.2): настройка роли живёт в
  // старой форме SpecialtiesPage (#/specialties/{key}/edit), адрес не умирает;
  // legacy включаем сразу — navPush не диспатчит hashchange, синхронизация
  // эффектом его не поймает
  const openRoleEdit = useCallback((key: string) => {
    navPush({ screen: 'specialties', specialty: key, specialtyEdit: true });
    setLegacy(true);
  }, []);

  // Переход в «Персоны» (сегменты области мобильного ящика, шаг H): реальный
  // переключает хост хаба, студия через navPush адрес бы лишь переписала
  const openPersonas = useCallback(() => { onHubTab('personas'); }, [onHubTab]);

  // Вход в СОЗДАНИЕ специальности (#/specialties/new): в мастере кнопка жила в
  // витрине (SpecialtyListView, onCreate) — в студии её не было вовсе
  // (остаток 3e17a8a0, возврат QA-2). Тот же приём, что openRoleEdit:
  // legacy включаем сразу — navPush не диспатчит hashchange
  const openCreate = useCallback(() => {
    navPush({ screen: 'specialties', specialtyCreate: true });
    setLegacy(true);
  }, []);

  if (legacy) {
    return <SpecialtiesPage auth={auth} onLogout={onLogout} onHubTab={onHubTab} />;
  }
  return (
    <PageCanvas style={{ height: '100%' }}>
      <HubHeader value="specialties" onTab={onHubTab} auth={auth} onLogout={onLogout} />
      <SpecialtiesStudioPage
        key={addressStamp}
        initialKey={selectedKey}
        onSelectKey={onSelectKey}
        onEditRole={openRoleEdit}
        onCreateSpecialty={openCreate}
        onOpenPersonas={openPersonas}
      />
    </PageCanvas>
  );
}