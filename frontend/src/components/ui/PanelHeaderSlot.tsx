import { useContext, useEffect, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { PanelHeaderSlotContext } from './panelHeaderSlotContext';

// Слот контролов в шапке панели — единственный штатный способ положить кнопки,
// переключатели, поле поиска и прочее в шапку своего PanelShell.
//
// Панель объявляет контролы прямо у себя в JSX, а они телепортируются порталом
// в шапку карточки:
//
//   function MyPanel() {
//     const [view, setView] = useState('list');
//     return (
//       <>
//         <PanelHeaderSlot>
//           <IconButton size="sm" title="Обновить" onClick={reload}>…</IconButton>
//         </PanelHeaderSlot>
//         …контент…
//       </>
//     );
//   }
//
// Почему портал, а не проп: состояние контролов почти всегда живёт внутри панели
// (выбранный вид, режим выбора файлов, фильтры). Прокидывать готовый узел наружу
// и обратно — значит держать ReactNode в состоянии владельца и синхронизировать
// его эффектом; ровно так и разъехались когда-то «Изменения» (колбэк onToolbar)
// и «Задачи» (проп panelHeaderExtras + window-событие на кнопку).
//
// Правила:
// - один PanelHeaderSlot на каждую зону шапки (обычная / side="left" / pinned):
//   несколько слотов в одну зону встанут в порядке монтирования — порядок
//   неочевиден, лучше собрать всё в один;
// - слот ищет БЛИЖАЙШИЙ PanelShell вверх по дереву. Панель, вложенная в контент
//   другой панели, попадёт в шапку внешней — это осознанное поведение bare-режима,
//   но во вложенных списках-виджетах слот использовать не стоит;
// - шапки может не быть (мобильный стек, сайдбар без PanelShell). Тогда слот
//   молча ничего не рендерит — проверяй useHasPanelHeader() и рисуй вариант
//   контролов в теле панели;
// - restVisible достанется только оболочке PanelShell: ручные провайдеры шапки
//   (MobilePluginScreen, VideoCenter) статической зоны не имеют (elLeftStatic:
//   null) — портал там молча рендерит null, и предохранитель useHasPanelHeader()
//   этот случай НЕ покрывает (hasHeader там true). В dev-режиме на этом месте
//   срабатывает предупреждение в консоль (эффект в конце компонента).

export function PanelHeaderSlot({ children, side = 'right', pinned = false, restVisible = false }: {
  children: ReactNode;
  // 'left' — сразу за названием панели: место переключателей вида, которые
  // отвечают на вопрос «что показываем» и читаются как продолжение заголовка.
  // 'right' (по умолчанию) — общая группа действий панели.
  side?: 'left' | 'right';
  // true — контрол виден и в покое: портал едет в СТАТИЧЕСКУЮ левую зону (сразу
  // за названием панели), controlsFade PanelShell её не гаснет. Для чипа панели
  // (М1 docs/mockups/personas-rail: чип области виден всегда, скрыты только
  // поиск/фильтр — дефект 61dc32b2). Ряд нейтральных иконок так закреплять не
  // надо — шапка в покое должна оставаться чистой. Только оболочка PanelShell:
  // у ручного провайдера без elLeftStatic портал молча рендерит null (в dev
  // скажет предупреждение — см. эффект внизу).
  restVisible?: boolean;
  // true — контролы закреплены: видны всегда, а не только пока курсор на карточке.
  // Только для ГЛАВНОГО действия панели (одна залитая кнопка «+ …»); ряд
  // нейтральных иконок закреплять не надо — шапка в покое должна оставаться
  // чистой. Сильнее side и restVisible: закреплённая зона всегда справа.
  pinned?: boolean;
}) {
  const { hasHeader, el, elLeft, elLeftStatic, elPinned } = useContext(PanelHeaderSlotContext);
  const target = pinned ? elPinned : restVisible ? elLeftStatic : side === 'left' ? elLeft : el;
  // Dev-предохранитель (хвост A вердикта 1e3aeb02): restVisible без статической
  // зоны — API-ловушка для будущих потребителей. useHasPanelHeader() её не
  // ловит: у ручных провайдеров (MobilePluginScreen, VideoCenter) hasHeader
  // true, а elLeftStatic null, и портал молча рендерит null. Предупреждение
  // отложено таском и снимается cleanup'ом на следующем рендере: в настоящем
  // PanelShell зона приезжает через ref на кадр позже, и null при первом
  // рендере — норма (сигнал — только если зона так и не появилась).
  useEffect(() => {
    if (!import.meta.env.DEV || !restVisible || !hasHeader || elLeftStatic) return;
    const id = setTimeout(() => {
      console.warn('[panel-header-slot] restVisible без статической левой зоны '
        + '(elLeftStatic: null) — контролы не отрендерятся. restVisible работает '
        + 'только в оболочке PanelShell; у ручного провайдера шапки рисуй '
        + 'контролы в теле панели.');
    }, 0);
    return () => clearTimeout(id);
  }, [restVisible, hasHeader, elLeftStatic]);
  return target ? createPortal(children, target) : null;
}
