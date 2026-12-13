// R-МОБ-4 (задача df90c2af, фича b1bbcf43): гейт — мобильный путь не подменяется
// десктопным поп-апом. Второй пункт системной защиты из аудита 42c0477a: автодетект
// в Menu (R-МОБ-3, fa934df6e) закрывает ~80 мест, но не ловит кастомные оверлеи —
// этот файл ставит статический гейт, чтобы класс не вернулся.
//
// Подход — как у прецедента mobileTargets.test.tsx: чтение файлов текстом (node:fs),
// без AST-зависимостей и без запуска приложения.
//
// Что гейт ловит:
//   Правило A — `<Menu … isMobile={false}>` в любом .tsx: ручное отключение мобильного
//     вида. После R-МОБ-3 Menu сам детектит через useIsMobile (Menu.tsx:119), проп не
//     нужен; явный false — регрессия.
//   Правило C (R-МОБ-5) — проп isMobile, который файл ПРОБРАСЫВАЕТ в `<Menu isMobile={x}>`,
//     не имеет явного `false` по умолчанию (`isMobile = false` в деструктуризации,
//     `x = isMobile ?? false`): для Menu undefined — автодетект, а подставленный false
//     превращал его в «десктоп» (дефект 48f310bf).
//   Правило B — кастомный поповер ВНЕ components/ui/: файл содержит createPortal( или
//     position:'fixed', либо position:'absolute' с поповер-подобным именем файла
//     (Popover|Popup|HoverCard|Palette|Picker|Menu), и при этом в файле НЕТ мобильной
//     ветки (isMobile / useIsMobile).
//
// Чего гейт НЕ ловит (честно):
//   - рантайм-ветки: isMobile, пришедший от родителя, или решение внутри useEffect;
//   - чистые absolute-карточки без fixed-подложки и без поповер-подобного имени файла
//     (dropdown в потоке диалога под другим именем не попадёт под правило);
//   - поповеры внутри components/ui/ — сам kit отвечает за мобильные ветки;
//   - тестовый код: *.test.* и каталоги __tests__ не сканируются.
//
// Allow-list: файл → причина. Новый файл без причины — тест красный; список правится
// осознанно. Устаревшая запись (файл перестал попадать под правила или обзавёлся
// мобильной веткой) — тоже красный: запись надо убрать, а не копить мусор.

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

// frontend/src — три уровня вверх от components/ui/__tests__/
// (URL-резолв оставляет хвостовой слэш — срезаем, иначе rel() откусит лишний символ)
const SRC = fileURLToPath(new URL('../../..', import.meta.url)).replace(/\/+$/, '');

// — Allow-list: файл (относительно frontend/src) → почему поповер допустим —

const ALLOW: Record<string, string> = {
  // — правило B: fixed/portal вне components/ui/ без мобильной ветки —
  'components/artifacts/PlanSection.tsx':
    'поповер оглавления (fixed-подложка + absolute-карточка); панель живёт в десктопном воркспейсе (PanelZone → useSessionPanels), у мобила отдельная раскладка',
  'components/generation/GenerationPanel.tsx':
    'createPortal — подъём z-index (raised-узел в body), не поповер',
  'components/MarkdownViewer.tsx':
    'тултип картинки/ссылки по координатам hover (портал в hover.x/y) — на мобиле hover нет',
  'components/MermaidDiagram.tsx':
    'fixed — полноэкранное view схемы (inset:0, затемнение): полноэкранный вид допустим и на мобиле, это не поповер у кнопки',
  'components/RoutePicker.tsx':
    'выпадашка шага цепочки; используется в PresetOptions → ChainStepsEditor (редактор шаблонов workflow) — десктопный сценарий',
  'components/UpdatePrompt.tsx':
    'fixed — нижний баннер-уведомление о обновлении (bottom:24, по центру): уведомление, не поповер',
  'features/files/PersonalFilesPanel.tsx':
    'портал — полноэкранный просмотрщик файла (fixed inset:0): полноэкранный вид, не поповер',
  'features/notes/wiki/WikiUnifiedChrome.tsx':
    'fixed — боковой drawer вики во всю высоту с подложкой: drawer — допустимый мобильный паттерн',
  'features/personas/GroupParticipantsPopover.tsx':
    'открытый дефект аудита e856b4ed (шапка группового чата, «+» в стеке аватаров): убрать запись из списка, когда дефект будет исправлен',
  'features/personas/PersonaEditFab.tsx':
    'fixed — позиция FAB-кнопки (left:20, bottom с safe-area): это placement плавающей кнопки, не поповер',
  'features/projects/ProjectPalette.tsx':
    'палитра проектов открывается из ProjectRail — десктопный воркспейс (DesktopWorkspace)',
  'features/projects/ProjectRail.tsx':
    'рельса проектов живёт в десктопном воркспейсе (DesktopWorkspace); порталы — drag-призрак и контекстное меню рельсы',
  'features/tasks/board/BoardColumnsDialog.tsx':
    'редактор колонок доски — центрированный модальный диалог (fixed inset:0 + центрирование): модалка — допустимый мобильный паттерн',
  'features/tasks/DueDatePicker.tsx':
    'открытый дефект аудита d44f530d п.2 (календарь срока — fixed-поповер у чипа в мобильных диалогах): убрать запись из списка, когда дефект будет исправлен',
  'features/tasks/TaskHoverCard.tsx':
    'hover-карточка задачи — на мобиле hover нет (десктопное взаимодействие)',
  'features/video/VideoFloat.tsx':
    'плавающее окно видео (App.tsx, floatingVideo) — десктопный сценарий',
  'features/video/VideoStageFrame.tsx':
    'оверлей сцены видео — полноэкранный stage-клип, не поповер',
  'pages/HandsFreePage.tsx':
    'hands-free — полноэкранная страница (портал, fixed inset:0), не поповер',
  // — правило по поповер-подобным именам (absolute + имя) —
  'features/imageEditor/thread/CharacterPhotosPicker.tsx':
    'ложное срабатывание по имени: absolute — бейджи на фото (угловые наложения), не поповер',
  'features/tasks/ExecutorPicker.tsx':
    'выпадашка исполнителя — absolute в потоке диалога (top:100%, left/right:0); диалог сам мобильный (NewTaskDialog зовёт useIsMobile)',
};

// — обход дерева frontend/src: только .tsx, без тестов и __tests__ —

function walkTsx(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      if (name === '__tests__' || name === 'node_modules') continue;
      walkTsx(p, out);
    } else if (name.endsWith('.tsx') && !/\.test\.|\.spec\./.test(name)) {
      out.push(p);
    }
  }
  return out;
}

const rel = (p: string): string => p.slice(SRC.length + 1);

// Снять комментарии, чтобы закомментированный код не давал ложных срабатываний;
// «://» в URL не трогаем (символ перед // — двоеточие)
const stripComments = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

// — правило A: теги <Menu …> с явным isMobile={false} —

// Вырезаем полный тег <Menu …>: от '<Menu' до первой '>' на нулевой глубине
// фигурных скобок (стрелочные колбэки в пропсах содержат '>' внутри {})
function menuTags(src: string): string[] {
  const out: string[] = [];
  const re = /<Menu(?=[\s/>])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    let depth = 0;
    let end = -1;
    for (let i = m.index + 5; i < src.length; i++) {
      const ch = src[i];
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      else if (ch === '>' && depth === 0) { end = i; break; }
    }
    out.push(end === -1 ? src.slice(m.index) : src.slice(m.index, end + 1));
  }
  return out;
}

// — правило B: маркеры поповера и мобильная ветка —

const POPOVER_NAME = /Popover|Popup|HoverCard|Palette|Picker|Menu/i;

function popoverMarkers(src: string, baseName: string): string[] {
  const hits: string[] = [];
  if (src.includes('createPortal(')) hits.push('createPortal');
  if (/position:\s*['"]fixed['"]/.test(src)) hits.push("position:'fixed'");
  if (POPOVER_NAME.test(baseName) && /position:\s*['"]absolute['"]/.test(src)) {
    hits.push("position:'absolute' + поповер-подобное имя");
  }
  return hits;
}

const hasMobileBranch = (src: string): boolean => /useIsMobile|\bisMobile\b/.test(src);

// — правило C: false по умолчанию в пробросе в Menu —

// Идентификаторы, переданные в Menu как isMobile={ident}
function menuForwardedIdents(src: string): string[] {
  const out: string[] = [];
  for (const tag of menuTags(src)) {
    const m = /\bisMobile=\{\s*([A-Za-z_$][\w$]*)\s*\}/.exec(tag);
    if (m && m[1] !== 'true' && m[1] !== 'false') out.push(m[1]);
  }
  return out;
}

// Явный false по умолчанию у проброшенного идентификатора: `ident = false` (параметр
// или деструктуризация) либо `ident = … isMobile ?? false`
export function hasFalseDefault(src: string, ident: string): boolean {
  const esc = ident.replace(/\$/g, '\\$');
  return new RegExp(`\\b${esc}\\s*=\\s*false\\b(?!\\s*[=;])`).test(src)
    || new RegExp(`\\b${esc}\\s*=\\s*[\\w.]*isMobile\\s*\\?\\?\\s*false\\b`).test(src);
}

// — тест —

describe('R-МОБ-4 гейт: мобильный путь не подменяется десктопным поп-апом', () => {
  const files = walkTsx(SRC);

  // Снимок нарушений до фильтра allow-list — общий для трёх тестов
  const ruleAViolations = (f: string): string[] => {
    const src = stripComments(readFileSync(f, 'utf8'));
    return menuTags(src).filter(tag => /isMobile=\{false\}/.test(tag)).map(() => rel(f));
  };
  const ruleBViolations = (f: string): string[] => {
    const r = rel(f);
    if (r.startsWith('components/ui/')) return [];
    const src = stripComments(readFileSync(f, 'utf8'));
    const markers = popoverMarkers(src, basename(f));
    if (markers.length === 0 || hasMobileBranch(src)) return [];
    return [`${r} [${markers.join(', ')}]`];
  };

  it('скан вообще что-то нашёл (защита от пустого прохода)', () => {
    // Если обход сломался (пустой SRC, фильтр режет всё) — гейт молча зелёный.
    // Минимальная страховка: файлов много, и в дереве есть заведомый поповер.
    expect(files.length, 'найдено .tsx в frontend/src').toBeGreaterThan(100);
    expect(files.some(f => rel(f) === 'features/personas/GroupParticipantsPopover.tsx'),
      'GroupParticipantsPopover в обходе').toBe(true);
  });

  it('правило A: нигде нет <Menu isMobile={false}> — ручное отключение мобильного вида', () => {
    const violations = files.flatMap(ruleAViolations).filter(v => !(v in ALLOW));
    expect(violations,
      'Menu с явным isMobile={false}: после R-МОБ-3 меню само детектит (Menu.tsx:119). ' +
      'Убери проп или добавь файл в ALLOW с причиной').toEqual([]);
  });

  it('правило C: проп isMobile, проброшенный в <Menu>, не получает false по умолчанию', () => {
    const violations = files.flatMap(f => {
      const src = stripComments(readFileSync(f, 'utf8'));
      return menuForwardedIdents(src).filter(id => hasFalseDefault(src, id)).map(id => `${rel(f)} [${id}]`);
    }).filter(v => !(v.split(' [')[0] in ALLOW));
    expect(violations,
      'isMobile уходит в <Menu>, но по умолчанию равен false: для Menu undefined = автодетект, ' +
      'а false делает шторку десктопной. Убери `= false` / `?? false` и пробрасывай как есть').toEqual([]);
  });

  it('правило C ловит: самотест распознавателя на синтетических исходниках', () => {
    const bad1 = 'function X({ a, isMobile = false }) { return <Menu onClose={f} isMobile={isMobile}><MenuItem/></Menu>; }';
    const bad2 = 'function X({ isMobile }) { const mobile = isMobile ?? false; return <Menu isMobile={mobile}/>; }';
    const ok = 'function X({ isMobile }) { return <Menu isMobile={isMobile}/>; }';
    for (const [src, hit] of [[bad1, true], [bad2, true], [ok, false]] as const) {
      const hits = menuForwardedIdents(src).filter(id => hasFalseDefault(src, id));
      expect(hits.length > 0, src).toBe(hit);
    }
  });

  it('правило B: кастомные поповеры вне components/ui/ — только с мобильной веткой или в ALLOW', () => {
    const violations = files.flatMap(ruleBViolations).filter(v => !(v.split(' [')[0] in ALLOW));
    expect(violations,
      'новый поповер без мобильной ветки: добавь useIsMobile/MobileSheet или запись в ALLOW с причиной').toEqual([]);
  });

  it('allow-list не устарел: каждая запись ещё попадает под правило', () => {
    const matched = new Set<string>();
    for (const f of files) {
      for (const v of ruleAViolations(f)) matched.add(v);
      for (const v of ruleBViolations(f)) matched.add(v.split(' [')[0]);
    }
    const stale = Object.keys(ALLOW).filter(k => !matched.has(k));
    expect(stale,
      'запись в ALLOW больше не срабатывает (файл починен, удалён или переименован) — убери её из списка').toEqual([]);
  });
});