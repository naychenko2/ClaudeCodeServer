import js from '@eslint/js';
import tseslint from 'typescript-eslint';

// Граница независимого пакета (см. заметку «AI Home CLI — архитектурный разрез MVP», §7.5):
// cli/ не импортирует frontend/, backend/, чужие вертикали и не тянет библиотеки,
// которых в MVP быть не должно. SignalR разрешён с шага S3a: он и есть транспорт хаба.
const FOREIGN_IMPORTS = ['**/frontend/**', '**/backend/**', '**/mcp/**', '**/mcp-dify/**'];
const NOT_YET = ['@inquirer/*', 'react', 'react-dom', 'ink'];

export default tseslint.config(
  { ignores: ['dist/**'] },
  {
    files: ['**/*.{ts,js}'],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    rules: {
      // Префикс `_` = «намеренно не используется» — то же соглашение, что во фронте.
      '@typescript-eslint/no-unused-vars': ['error', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrorsIgnorePattern: '^_',
        destructuredArrayIgnorePattern: '^_',
      }],
      'no-restricted-imports': ['error', { patterns: [
        { group: FOREIGN_IMPORTS, message: 'cli/ — независимый npm-пакет: импорты из frontend/, backend/ и чужих вертикалей запрещены.' },
        { group: NOT_YET, message: 'S1 не тянет SignalR/React/Ink и prompt-библиотеки: только node:* и собственные модули.' },
      ] }],
    },
  },
  {
    // Санитизатор терминала по определению работает управляющими символами: его regex
    // и должны содержать \x1b/\x07/\x00 — правило no-control-regex здесь ловит не дефект.
    // Право распространяется и на общий модуль sanitize.ts (REPL и TUI, доработка CLI-TUI-9).
    files: ['src/terminal/renderer.ts', 'src/terminal/sanitize.ts'],
    rules: { 'no-control-regex': 'off' },
  },
  {
    files: ['**/*.test.ts', 'test/**'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [
        { group: FOREIGN_IMPORTS, message: 'Тесты cli/ тоже не берут frontend/ и backend/.' },
        { group: NOT_YET, message: 'Тесты cli/ не тянут React/Ink и prompt-библиотеки (SignalR разрешён с S3a).' },
      ] }],
    },
  },
);
