// Общие данные вариантов JSVision. Снимок каталога — ide-minimal-data.js,
// собранный из прод-стора 2026-11-29: 69 проектов, 2108 чатов всего;
// 37 чатов принадлежат удалённым проектам, поэтому в каталоге доступны 2071.
// Тексты ленты ниже — демонстрационные сценарии, а не содержимое чужих переписок.
(() => {
  const raw = window.CLI_TUI_DATA;
  if (!raw) throw new Error('Сначала подключите ide-minimal-data.js');

  const toChats = (project, rows) => rows.map(([title, updatedAt], index) => ({
    id: `${project}-${index}`,
    project,
    title,
    updatedAt,
  }));
  const projects = [
    { name: raw.personal.name, personal: true, chats: toChats(raw.personal.name, raw.personal.chats) },
    ...raw.projects.map(([name, rows]) => ({ name, personal: false, chats: toChats(name, rows) })),
  ].map(project => ({
    ...project,
    chats: [...project.chats].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
  }));
  projects.sort((a, b) => {
    if (a.personal) return -1;
    if (b.personal) return 1;
    return (b.chats[0]?.updatedAt ?? '').localeCompare(a.chats[0]?.updatedAt ?? '');
  });

  // «Недавних» нет и в данных (CLI-W2-3): порядок чатов — один, по updatedAt внутри
  // проекта; отдельного снимка «последних чатов всех проектов» потребитель не читает.
  const allChats = projects.flatMap(project => project.chats);
  const aiHome = projects.find(project => project.name === 'AI Home');
  const initialChat = aiHome.chats[0];

  const baseFeed = [
    {
      kind: 'user',
      author: 'Вы',
      time: '16:42',
      text: 'Переезжаем на JSVision. Нужен не другой скин, а интерфейс, который использует окна, команды и фокус библиотеки.',
    },
    {
      kind: 'assistant',
      author: 'Майя',
      time: '16:43',
      text: 'Собрала три структуры на одном снимке каталога. В A два закреплённых окна и SplitView. В B одно окно: разговор, очередь и контекст живут во вкладках. В C окна свободно перекрываются, двигаются и раскрываются на весь Desktop.',
    },
    {
      kind: 'tool',
      text: 'Read  frontend/src/lib/design.ts\nRead  frontend/src/lib/theme.css\nRead  components/application/menu-bar.html',
      status: '3 файла · 2,8 с',
    },
    {
      kind: 'assistant',
      author: 'Майя',
      time: '16:44',
      text: 'Фокус и выбор больше не одно состояние: «>» показывает, куда пойдёт Enter, а «●» — что уже открыто. Нижняя строка меняется вместе с областью: в списке она открывает пункт, в композере отправляет, во время потока ставит реплику в очередь.',
    },
    {
      kind: 'user',
      author: 'Вы',
      time: '16:45',
      text: 'Проверь не только широкий кадр. На 80 и 50 колонках всё равно должно быть понятно, где я и как вернуться.',
    },
    {
      kind: 'assistant',
      author: 'Майя',
      time: '16:46',
      text: 'На 80 колонках сохраняется основной рабочий контур, а вторичный контекст уходит во вкладку или окно. На 50 остаётся одна активная поверхность. Навигатор открывается как Dialog в A и B; в C Alt+1…Alt+3 переключают развёрнутые окна. Ни один путь не зависит от мыши.',
    },
    {
      kind: 'tool',
      text: 'Read  docs/mockups/cli-tui-proto/ide-turbo.html\nGrep  statusItem|menuBar|SplitView|TabView\nPlaywright  120×40 · 80×24 · 50×24',
      status: 'проверка геометрии',
    },
    {
      kind: 'assistant',
      author: 'Майя',
      time: '16:47',
      text: 'Длинная реплика нужна для проверки переноса по terminal cells, а не по JS length. Кириллица, CJK 日本語の文章, emoji 🧭 и неразрывный_идентификатор_который_должен_переноситься_без_горизонтального_переполнения остаются внутри Scroller. ESC-последовательности в тексте не исполняются.',
    },
  ];

  const streamFeed = [
    ...baseFeed,
    {
      kind: 'assistant',
      author: 'Майя',
      time: '16:48',
      streaming: true,
      text: 'Сейчас пересобираю статус-строку через команды текущего контекста: один и тот же обработчик получают клавиша, пункт меню и клик по StatusItem…',
    },
  ];

  window.JV_DATA = Object.freeze({
    generatedAt: raw.generatedAt,
    projects,
    allChats,
    initialProject: aiHome.name,
    initialChatId: initialChat.id,
    feeds: {
      chat: baseFeed,
      stream: streamFeed,
      permission: baseFeed,
      queue: baseFeed,
      error: [...baseFeed, { kind: 'error', text: 'Соединение потеряно между кусками ответа. Нажмите «Повторить» — неотправленный черновик сохранён.' }],
      empty: [],
      loading: [],
    },
    queue: [
      { id: 'q1', project: 'AI Home', chat: initialChat.title, text: 'Сравни SplitView и плавающие окна на 50 колонках', added: '16:44' },
      { id: 'q2', project: 'AI Home', chat: initialChat.title, text: 'После выбора макета подготовь спецификацию палитры по ролям JSVision', added: '16:45' },
    ],
    commands: [
      { id: 'new', label: 'Новый чат', hint: 'Ctrl+N' },
      { id: 'search', label: 'Найти проект или чат', hint: 'Ctrl+K' },
      { id: 'queue', label: 'Очередь сообщений', hint: 'Ctrl+U' },
      { id: 'theme', label: 'Переключить тему', hint: 'Ctrl+T' },
      { id: 'help', label: 'Справка по текущему контексту', hint: 'F1' },
    ],
  });
})();
