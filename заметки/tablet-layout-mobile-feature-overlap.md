# Пересечение с фичей «Мобильный интерфейс» — планшетная раскладка (13.12.2026)

Снимок 13.12.2026, 13:23 MSK (10:23 UTC), `master` = `d0dc28f14`. Шаг `c7cff397` (волна 1).
Полная карта с файлами и ссылками — [docs/tablet-layout-mobile-feature-overlap.md](../docs/tablet-layout-mobile-feature-overlap.md).

## Главное

- Эпик «Мобильный интерфейс» (`b1bbcf43`) **открыт**: все 23 шага итерации 2 закрыты, но в
  `master` не влиты. Осталось: сведение веток, приёмка, финал, мерж.
- **На :80 и dev кода M2 нет.** Ни одна `feature/b1bb-m2-*` не влита в `master`;
  `feature/b1bb-m2-base` (`b55f257be`) — промежуточная база, в ней ещё нет `B3`, `W2T`, `W3`,
  `E2д2`, `E2x`, `NAMES`, `SELFNAV`.
- **Фронт :80 и dev — один бандл** (`index.html` `979b80a7…`, `index-ZFy13qUb.js` `c35e0acf…`),
  собран с одних исходников. Расходится только бэкенд. Разное поведение на планшете разными
  сборками **не объясняется**. См. [[Актуальность бандлов на :80 и dev — планшетная раскладка (13.12.2026)]].
- **Фич-флагов у мобильной фичи нет.** «K6» — контракт, не тумблер.

## Что уже на :80 / dev (влито в master)

| Волна | Мерж |
|---|---|
| Планшетный адаптив | `8a6b509d8` (16.08), `03a13b83c` (22.08) |
| Мобильная волна 1 (`feat/mobile-unified-ui`) | `2d9455fed` (09.12) |
| Мобильная волна 2 (`feat/mobile-wave2`) | `d0430d07e` (10.12) |
| Единая шапка рельса (`feat/mobile-rail-single-header`) | `b0e7a49b0` (10.12) |
| R-МОБ-1…8 (`feat/mobile-fixes`) | `13360ed81` (12.12) |
| Тач-цели 40, вход в настройки проекта | `cf84b590e`, `ff722b138` (15.11) |

## Что только в ветках (M2, итерация 2)

`feature/b1bb-m2-*`: S0/S1/B1–B3, E1/E2 (+E2д2/E2x), W1L/C/P/V/X, W2F/M/D/T/G/O/I/A/V, W3,
FEED, FIX1, NAMES/NAMES2, SELFNAV, хвосты. База `b55f257be`, план `153d5a83`.

## Пересечение файлов

- **Меняет M2:** `App.tsx`, `DesktopWorkspace.tsx`, `WorkspacePage.tsx`, `ChatsPage.tsx`,
  `useSessionPanels.tsx`; хвосты — ещё `ChatHeaderBar.tsx`, `ChatCard.tsx`, `lib/tabStack.ts`.
- **Не меняет M2:** `breakpoints.ts`, `PanelZone.tsx`, `HubHeader.tsx`, `HubTabs.tsx`,
  `ui/PillSwitch.tsx`, `ProjectGitBar.tsx`.
- Новые абстракции только в M2: `mobilePanels.ts`, `MobilePanelSheet.tsx`,
  `mobilePanelBodies.tsx`, `mobileBodies/*`, `panelSheetState.ts`, `chatReturn.ts`, `selfNav.ts`.

## Критерий «наше / незавершённая фича»

1. Воспроизводится на :80/dev на master-бандле → **наше**, чиним.
2. Только на сборке `feature/b1bb-m2-*` → **фича**, не чиним, докладываем в `b1bbcf43`.
3. Первопричина в M2-абстракции (список выше) или в потоке `useSessionPanels`/K1–K6 → **фича**.
4. Первопричина в `breakpoints`/`PanelZone`/`HubHeader`/`HubTabs`/`PillSwitch`/`ProjectGitBar`
   → **наше** (M2 их не трогает).
5. Серая зона (`App`/`DesktopWorkspace`/`WorkspacePage`/`ChatsPage`/`useSessionPanels`):
   на master-бандле — наше, но патч минимальный и помеченный; перестройка кода M2 — стоп и доклад.
6. Не доказано, что код есть в `master`, — значит не наше.

## Оговорки

- База M2 отстаёт от `master` (волна 3 сборок): при сведении нужен `merge`, не fast-forward.
- Коммит шапки чата `e94c689ed` уже в `master` (мерж персон) — вопрос эпика «ждать мерж персон?»
  устарел; решение о мерже M2 остаётся за Андреем.
- `App.tsx` — третья фича, которая его правит (было: M2-E2д и персоны). Держать правку узкой.
