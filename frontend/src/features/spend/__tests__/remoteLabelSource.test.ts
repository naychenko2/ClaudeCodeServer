// Подписи моделей на /#/spend — ОДНА точка (QA-дефект 4780ccb2).
//
// Подсистема «Расходы» собрана отдельным MF-remote (modules/spend): относительный
// импорт lib/models означает ВТОРУЮ копию стора в remote-чанке, а _models/_providers
// копию не наполняет (loadModels зовёт только хост) — метки раздела падали бы в
// откат «сырой id» («qwen-4-500k» вместо «Qwen 4 · 500K»), хотя чат хоста (тот же
// каталог) подписывал модель иначе. Точка подписи одна — кит (aihome_shell/kit →
// instance стора lib/models хоста); экраны дополнительно подписаны на emit
// каталога через useModels(): хостовский /api/models мог приехать позже рендера.
//
// Сторож — по исходникам: в рантайме vitest алиас кита делает оба пути одним
// модулем, различить их можно только по тексту импорта. Мутация «вернуть
// относительный импорт lib/models» или «убрать useModels» красит этот файл.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const DIR = resolve(HERE, '..'); // features/spend

// Все .ts/.tsx исходники фичи (без тестов)
function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = resolve(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== '__tests__') out.push(...sources(p));
    } else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) {
      out.push(p);
    }
  }
  return out;
}

describe('spend-remote: подписи моделей — один источник (дефект 4780ccb2)', () => {
  it('ни один файл фичи не импортирует lib/models относительно — только через кит', () => {
    const offenders = sources(DIR).filter(p =>
      /from '\.\.+(\/[\w.-]+)*\/lib\/models'/.test(readFileSync(p, 'utf8')));
    expect(
      offenders.map(p => p.slice(DIR.length + 1)),
      'относительный импорт lib/models — вторая копия стора в remote-чанке (наполняет только хост)',
    ).toEqual([]);
  });

  it('экраны меток берут modelLabel из кита и подписаны на каталог (useModels)', () => {
    for (const f of ['SpendOverview.tsx', 'SpendAnalysis.tsx']) {
      const src = readFileSync(resolve(DIR, f), 'utf8');
      expect(src, `${f}: кит не импортируется — метка уедет во вторую копию стора`)
        .toMatch(/from 'aihome_shell\/kit'/);
      expect(src, `${f}: modelLabel не из кита`)
        .toMatch(/import \{[^}]*\bmodelLabel\b[^}]*\} from 'aihome_shell\/kit'/);
      // useModels(): догрузка /api/models хоста позже первого рендера обязана
      // ре-рендерить метки по emit стора, иначе на экране останется сырец
      expect(src, `${f}: нет подписки useModels() — поздний каталог не отрендерится`)
        .toMatch(/\buseModels\(\)/);
    }
  });
});