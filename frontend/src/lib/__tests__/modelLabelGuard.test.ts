// И2 сторож: подпись модели для человека во фронте собирается только в lib/models.ts.
// Сканирует исходники components/, features/, pages/ (не тесты): вывод имени модели
// мимо lib/models.ts — сырой t.model записи расхода, поле Name каталога (m.name),
// option.label, .displayName в контексте модели — краснит этот тест. Образец —
// pages/workspace/panelConsumers.test.ts (сторож по исходникам).
// Мутация «вывести option.label напрямую в ModelPicker.tsx» → первый тест краснеет;
// после отката — зелёный. Список allow-list и причины — ниже; протухшая строка
// (сниппета на указанной линии больше нет) краснит второй тест: список не гниёт.
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Корень src/: отсюда скан трёх каталогов-потребителей. Хвостовой слэш у
// fileURLToPath для каталога остаётся — срезаем, иначе slice(SRC.length + 1) в
// scanFile откусывает первый символ относительного пути.
const SRC = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/+$/, '');
const SCAN_DIRS = ['components', 'features', 'pages'];

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== '__tests__' && name !== '__mocks__') sources(p, out);
      continue;
    }
    if (/\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name) && !name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

// Сборщики lib/models.ts (nodeName — про разрез «модель» делегирует им же): строка,
// передающая поле в них, — вход в единственную точку сборки, а не вывод мимо неё.
const ASSEMBLER = /modelRowLabel\(|modelNameFor\(|modelLabel\(|nodeName\(/;

// Комментарии не выводят подписей: // до конца строки, строки блочных комментариев
// (/*, *, */) и инлайновые /* ... */ вырезаются.
function codeOf(line: string): string {
  const t = line.trim();
  if (t.startsWith('//') || t.startsWith('/*') || t.startsWith('*') || t.startsWith('*/')) return '';
  return line.replace(/\/\/.*$/, '').replace(/\/\*.*?\*\//g, '');
}

interface Violation { file: string; line: number; pattern: string; text: string; }

function scanFile(abs: string): Violation[] {
  const rel = abs.slice(SRC.length + 1);
  const out: Violation[] = [];
  readFileSync(abs, 'utf8').split('\n').forEach((raw, i) => {
    const line = codeOf(raw);
    if (!line) return;
    const hit = (pattern: string) => out.push({ file: rel, line: i + 1, pattern, text: line.trim() });
    // 1. ModelOption.label напрямую (мутация: option.label в строке ModelPicker.tsx)
    if (/\boption\.label\b/.test(line)) hit('option.label');
    // 2. Сырая модель записи расхода вне modelLabel()
    if (/\bt\.model\b/.test(line) && !/modelLabel\(t\.model/.test(line)) hit('t.model');
    // 3. Поле Name каталога в контексте модели — если не передано сборщику
    if (/\bm\.name\b/.test(line) && /model/i.test(line) && !ASSEMBLER.test(line)) hit('m.name');
    // 4. .displayName в контексте модели — если не передано сборщику
    if (/\.displayName\b/.test(line) && /model/i.test(line) && !ASSEMBLER.test(line)) hit('displayName');
  });
  return out;
}

// Allow-list: у каждой строки — причина. file+line — место, snippet — содержание
// строки; нарушение считается покрытым, если все три совпали.
const ALLOW: { file: string; line: number; snippet: string; reason: string }[] = [
  {
    file: 'components/ModelPicker.tsx', line: 78,
    snippet: 'option.value ? modelNameFor(option.value, options) : option.label',
    reason: 'пункт «По умолчанию» (value ""): его подпись собирает defaultModelOption (lib/models.ts), строка берёт её как есть — это не подпись модели',
  },
  {
    file: 'components/ImageGenNote.tsx', line: 34,
    snippet: 'place.model)?.displayName',
    reason: 'модели генерации картинок (каталог площадки ImageGeneration, не /api/models): displayName — поле того каталога, lib/models.ts о нём не знает',
  },
  {
    file: 'features/modelsSpend/ImageGenSection.tsx', line: 277,
    snippet: 'm.id === model)?.displayName',
    reason: 'модели генерации картинок (каталог площадки ImageGeneration, не /api/models): то же, что у ImageGenNote',
  },
  {
    file: 'features/modelsSpend/QuotasTab.tsx', line: 1120,
    snippet: '${m.name} (с ${m.cliVersion}',
    reason: 'модели опроса CLI-провайдера (/models/claude-cli, newModels): у опроса нет поля Name каталога, подпись опроса и есть имя',
  },
  {
    file: 'features/personas/PersonaWizard.tsx', line: 319,
    snippet: "setTierMedium(t.model ?? '')",
    reason: 't.model — значение формы (назначение тир-слота), а не подпись для человека',
  },
  {
    file: 'features/personas/PersonaWizard.tsx', line: 1050,
    snippet: 'model: t.model,',
    reason: 't.model — значение формы (тело сохранения), а не подпись для человека',
  },
  {
    file: 'pages/personas/wizard/PersonaWizard.tsx', line: 231,
    snippet: "tierMedium: t.model ?? '',",
    reason: 't.model — значение формы (назначение тир-слота), а не подпись для человека',
  },
  {
    file: 'pages/personas/wizard/steps/StartStep.tsx', line: 173,
    snippet: 'model: t.model,',
    reason: 't.model — значение формы (тело сохранения), а не подпись для человека',
  },
];

describe('И2 сторож: подписи моделей не выводятся мимо lib/models.ts', () => {
  it('в components/, features/, pages/ нет прямого вывода имени модели вне allow-list', () => {
    const files = SCAN_DIRS.flatMap(d => sources(join(SRC, d)));
    const violations = files.flatMap(scanFile);
    const rogue = violations.filter(v =>
      !ALLOW.some(a => a.file === v.file && a.line === v.line && v.text.includes(a.snippet)));
    expect(rogue.map(v => `${v.file}:${v.line} [${v.pattern}] ${v.text}`)).toEqual([]);
  });

  it('allow-list не протух: каждая запись по-прежнему стоит на своей строке', () => {
    const stale = ALLOW.filter(a => {
      const line = readFileSync(join(SRC, a.file), 'utf8').split('\n')[a.line - 1] ?? '';
      return !line.includes(a.snippet);
    });
    expect(stale.map(a => `${a.file}:${a.line} — ${a.reason}`)).toEqual([]);
  });
});