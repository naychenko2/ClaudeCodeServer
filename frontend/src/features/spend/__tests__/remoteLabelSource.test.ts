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
// Сторож — по исходникам фичи И по сборочному конфигу remote: в рантайме vitest
// алиас кита делает оба пути одним модулем, различить их можно только по тексту.
// Покрывает векторы возврата второй копии стора (миноры дельта-ревью 6ec16152):
//   (а) относительная ссылка на lib/models ИЛИ lib/shell-kit (кит реэкспортит стор —
//       его относительный импорт везёт копию в remote-чанк) в исходниках фичи:
//       статическая (import/export ... from), голая и динамическая import('...'),
//       в одинарных И двойных кавычках;
//   (б) алиас aihome_shell в modules/spend/vite.config.ts, вернувший кит на локальный
//       путь (конфиг был защищён только комментарием «алиас НЕ ставим»);
//   (в) remote не регистрирует aihome_shell через entry хоста '/remoteEntry.js'.
// Не ловится (вне доступных средств сторожа — исходники и конфиг): подмена кита
// плагином resolveId; последний рубеж — прогреп dist-артефакта remote на маркер
// стора после сборки (ревью прогонял это вручную).
// Мутации «вернуть относительный импорт (в т.ч. динамический)», «убрать useModels»,
// «вернуть алиас или сменить entry в конфиге remote» красят этот файл.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const DIR = resolve(HERE, '..'); // features/spend
// Четыре уровня вверх из __tests__: spend → features → src → frontend
const REMOTE_CFG = resolve(HERE, '../../../../modules/spend/vite.config.ts');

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

// Относительный спецификатор модулей стора: сам lib/models или кит lib/shell-kit.
const REL_STORE = String.raw`\.\.+(?:\/[\w.-]+)*\/lib\/(?:models|shell-kit)`;
// Статическая форма: import/export ... from '<rel>' и голая import '<rel>'
const staticRef = new RegExp(`\\b(?:from|import)\\b\\s*['"]${REL_STORE}['"]`);
// Динамическая форма: import('<rel>')
const dynamicRef = new RegExp(`\\bimport\\s*\\(\\s*['"]${REL_STORE}['"]\\s*\\)`);

describe('spend-remote: подписи моделей — один источник (дефект 4780ccb2)', () => {
  it('ни один файл фичи не ссылается на стор относительно — статически, голой и динамической формой, любыми кавычками', () => {
    const offenders = sources(DIR).filter(p => {
      const src = readFileSync(p, 'utf8');
      return staticRef.test(src) || dynamicRef.test(src);
    });
    expect(
      offenders.map(p => p.slice(DIR.length + 1)),
      'относительная ссылка на lib/models или lib/shell-kit — вторая копия стора в remote-чанке (наполняет только хост); точка импорта одна — "aihome_shell/kit"',
    ).toEqual([]);
  });

  it('экраны меток берут modelLabel из кита и подписаны на каталог (useModels)', () => {
    for (const f of ['SpendOverview.tsx', 'SpendAnalysis.tsx']) {
      const src = readFileSync(resolve(DIR, f), 'utf8');
      expect(src, `${f}: кит не импортируется — метка уедет во вторую копию стора`)
        .toMatch(/from ['"]aihome_shell\/kit['"]/);
      expect(src, `${f}: modelLabel не из кита`)
        .toMatch(/import \{[^}]*\bmodelLabel\b[^}]*\} from ['"]aihome_shell\/kit['"]/);
      // useModels(): догрузка /api/models хоста позже первого рендера обязана
      // ре-рендерить метки по emit стора, иначе на экране останется сырец
      expect(src, `${f}: нет подписки useModels() — поздний каталог не отрендерится`)
        .toMatch(/\buseModels\(\)/);
    }
  });

  it('modules/spend/vite.config.ts: remote зарегистрирован entry хоста, алиас aihome_shell отсутствует', () => {
    const cfg = readFileSync(REMOTE_CFG, 'utf8');
    expect(cfg, 'aihome_shell зарегистрирован не entry \'/remoteEntry.js\' хоста — точка резолва кита неизвестна, возможна вторая копия стора')
      .toMatch(/aihome_shell:\s*\{[^}]*entry:\s*['"]\/remoteEntry\.js['"]/);
    expect(cfg, 'появился алиас aihome_shell на локальный путь — кит резолвится в локальную копию стора, remote-чанк повезёт её')
      .not.toMatch(/alias\s*:\s*[\[{][^}\]]*aihome_shell/);
  });
});