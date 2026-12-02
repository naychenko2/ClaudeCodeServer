/* Общий runtime браузерных макетов JSVision. Никаких сетевых вызовов и сборки. */
(() => {
  const D = window.JV_DATA;
  if (!D) throw new Error('Сначала подключите ide-jv-data.js');

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  const lines = (char, count = 80) => Array.from({ length: count }, () => char).join('\n');
  const rule = char => char.repeat(260);
  const hot = label => esc(label).replace(/~([^~])~/g, '<span class="accelerator">$1</span>');
  const plain = label => label.replaceAll('~', '');
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const shortDate = iso => iso ? `${iso.slice(8, 10)}.${iso.slice(5, 7)}` : '';

  function dialogShell(title, body, options = {}) {
    const close = options.close === false ? '' : '<button class="window-control" data-action="close-modal" aria-label="Закрыть диалог">[×]</button>';
    return `<section class="jv-window dialog-window is-active" data-dialog="true" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="window-surface">
        <div class="window-title"><span class="frame-cap">╔═</span><span class="frame-fill">${rule('═')}</span><span class="frame-caption"> ${esc(title)} </span><span class="frame-fill">${rule('═')}</span>${close}<span class="frame-cap">═╗</span></div>
        <div class="window-middle"><div class="window-side">${lines('║')}</div><div class="window-content">${body}</div><div class="window-side">${lines('║')}</div></div>
        <div class="window-bottom"><span class="frame-cap">╚═</span><span class="frame-fill">${rule('═')}</span><span class="frame-cap">═╝</span></div>
      </div>
    </section>`;
  }

  function windowShell(id, title, number, content, options = {}) {
    const shadow = options.shadow ? `<div class="window-shadow" aria-hidden="true">${lines('░'.repeat(160), 60)}</div>` : '';
    return `<section id="${id}" class="jv-window ${options.className ?? ''}" data-window="${options.window ?? id}" data-title="${esc(title)}" data-number="${number}" style="${options.style ?? ''}">${shadow}<div class="window-surface">
      <div class="window-title" data-drag-title="${options.window ?? id}"></div>
      <div class="window-middle"><div class="window-side"></div><div class="window-content">${content}</div><div class="window-side"></div></div>
      <div class="window-bottom"></div>
    </div></section>`;
  }

  function navMarkup() {
    return `<div id="navPanel" class="nav-panel" data-area="projects">
      <div class="filter-box"><label for="filterInput">Фильтр <span class="accelerator">Ctrl+F</span></label><input id="filterInput" class="text-input" data-area="filter" placeholder="Проект или чат…" autocomplete="off"></div>
      <section class="nav-section" aria-label="Проекты"><h2 class="section-heading"><span>Проекты</span><span class="count-badge" data-project-count></span></h2>
        <div class="list-with-scroll"><div id="projectList" class="item-list" role="listbox" tabindex="0" aria-label="Проекты" data-list-container="projects" data-area="projects"></div>${scrollMarkup('projects')}</div><div id="projectIndicator" class="list-indicator"></div>
      </section>
      <section class="nav-section" aria-label="Чаты выбранного проекта"><h2 class="section-heading"><span id="chatListTitle">Чаты</span><span class="count-badge" data-chat-count></span></h2>
        <div class="list-with-scroll"><div id="chatList" class="item-list" role="listbox" tabindex="0" aria-label="Чаты" data-list-container="chats" data-area="chats"></div>${scrollMarkup('chats')}</div><div id="chatIndicator" class="list-indicator"></div>
      </section>
    </div>`;
  }

  function scrollMarkup(kind) {
    return `<div class="scroll-rail" data-scroll="${kind}"><button class="scroll-arrow" data-scroll-step="-1" data-scroll-kind="${kind}" aria-label="Прокрутить вверх">▲</button><div class="scroll-track"><span class="scroll-track-fill" aria-hidden="true">${lines('░')}</span><button class="scroll-thumb" data-scroll-kind="${kind}" aria-label="Позиция списка">█</button></div><button class="scroll-arrow" data-scroll-step="1" data-scroll-kind="${kind}" aria-label="Прокрутить вниз">▼</button></div>`;
  }

  function chatMarkup() {
    return `<div class="chat-content">
      <div class="feed-shell"><div id="feed" class="feed" tabindex="0" data-area="feed" aria-label="Лента разговора"><div id="feedContent"></div></div>${scrollMarkup('feed')}</div>
      <button class="jv-command new-answer" data-action="latest" hidden>↓ Новый ответ</button>
      <!-- Живая строка текущего шага (CLI-W2-5): одна строка над композером, вне ленты.
           В демо источник — сценарий; в живом клиенте — snapshot.activity. -->
      <p class="activity-line" data-activity aria-live="polite"></p>
      <div class="composer-zone"><form id="composer" class="composer"><label for="composerInput" class="prompt-label">› Сообщение</label><textarea id="composerInput" class="composer-input" data-area="composer" placeholder="Сообщение…  / — команды" aria-label="Сообщение"></textarea><div class="composer-actions"><button id="sendButton" class="jv-command is-default" type="submit"><span class="label-long">Отправить </span>Enter</button><button id="interruptButton" class="jv-command" type="button" data-command="stop">Стоп Esc</button></div></form></div>
    </div>`;
  }

  function queueMarkup() {
    return `<div class="queue-grid" data-area="queue"><p class="queue-summary" data-queue-summary></p><div class="queue-row header" role="row"><span class="queue-cell">№</span><span class="queue-cell">Сообщение</span><span class="queue-cell optional-col">Добавлено</span><span class="queue-cell">Действия</span></div><div data-queue-items></div></div>`;
  }

  function contextMarkup() {
    return `<div class="context-page" data-area="context"><h2>Контекст хода</h2><dl><dt>Проект</dt><dd data-context="project"></dd><dt>Чат</dt><dd data-context="chat"></dd><dt>Собеседник</dt><dd data-context="persona"></dd><dt>Модель</dt><dd data-context="model"></dd><dt>Режим</dt><dd data-context="mode"></dd><dt>Состояние</dt><dd data-context="state"></dd><dt>Очередь</dt><dd data-context="queue"></dd><dt>Снимок</dt><dd data-context="snapshot"></dd></dl><p class="context-note">Контекст — живое описание выбранного хода, а не вторая лента. На узком экране эта поверхность открывается через Alt+3 или вкладку.</p><h2>Доставка потока</h2><p class="context-note"><span class="progress-fill">██████████░░░░░</span> <span class="progress-track">получено событий: 12</span>\nSignalR → snapshot → один Scroller. Лента не хранит вторую копию сообщений.</p></div>`;
  }

  class JVApp {
    constructor(variant) {
      this.variant = variant;
      this.terminal = $('#terminal');
      this.state = {
        scenario: 'chat', projectName: D.initialProject, chatId: D.initialChatId, newChat: false,
        filter: '', focused: { projects: 0, chats: 0, search: 0, commands: 0 }, offset: { projects: 0, chats: 0 },
        selectedByProject: new Map(), focusArea: 'composer', menu: -1, menuFocus: 0,
        modal: null, previousFocus: null, searchQuery: '', commandQuery: '',
        queue: D.queue.map(item => ({ ...item })), extraFeed: [], activeTab: 0,
        activeWindow: 'chat', z: 1, zoomed: null, notice: '',
        positions: {},
      };
      this.cell = { width: 8, height: 20 };
      this.drag = null;
      this.build();
      this.bind();
      this.resetWindowPositions();
      this.renderAll();
      requestAnimationFrame(() => {
        this.measure();
        this.renderLists();
        this.updateFeedScroll();
        $('#composerInput').focus({ preventScroll: true });
      });
    }

    build() {
      const nav = navMarkup();
      const chat = chatMarkup();
      let desktop;
      if (this.variant === 'a') {
        desktop = `<div id="desktop" class="jv-desktop desktop-a">${windowShell('navWindow', '1 · Проекты и чаты', 1, nav, { window: 'nav' })}<button class="splitter" data-splitter="a" aria-label="Ширина навигатора; стрелки влево и вправо меняют размер">│\n▓\n│</button>${windowShell('chatWindow', '2 · Разговор', 2, chat, { window: 'chat' })}</div>`;
      } else if (this.variant === 'b') {
        const workspace = `<div class="workspace-split">${nav}<button class="splitter" data-splitter="b" aria-label="Ширина навигатора; стрелки влево и вправо меняют размер">│\n▓\n│</button><section class="workspace" aria-label="Рабочие вкладки"><div class="tab-strip" role="tablist" tabindex="0" data-area="tabs" aria-label="Страницы разговора"><button class="tab" role="tab" data-tab="0" aria-selected="true">~Р~азговор</button><button class="tab" role="tab" data-tab="1" aria-selected="false">~О~чередь <span data-tab-queue>(2)</span></button><button class="tab" role="tab" data-tab="2" aria-selected="false">~К~онтекст</button></div><div class="tab-page" data-page="0" role="tabpanel">${chat}</div><div class="tab-page" data-page="1" role="tabpanel" hidden>${queueMarkup()}</div><div class="tab-page" data-page="2" role="tabpanel" hidden>${contextMarkup()}</div></section></div>`;
        desktop = `<div id="desktop" class="jv-desktop desktop-b">${windowShell('mainWindow', 'AI Home · Рабочая область', 1, workspace, { window: 'main', className: 'is-active' })}</div>`;
      } else {
        desktop = `<div id="desktop" class="jv-desktop desktop-c"><div class="desktop-pattern" aria-hidden="true">${lines('·  ·  ·  ·  ·  ·  ·  ·  ·  ·  ·  ·  ·  ·  ·  ·  ·  ·  ·  ·  ·  ·  ·  ·  ·  ·  ·  ·', 50)}</div>${windowShell('navWindow', '1 · Проекты и чаты', 1, nav, { window: 'nav', shadow: true })}${windowShell('chatWindow', '2 · Разговор', 2, chat, { window: 'chat', shadow: true })}${windowShell('contextWindow', '3 · Контекст', 3, contextMarkup(), { window: 'context', shadow: true })}</div>`;
      }
      this.terminal.innerHTML = `<nav id="menuBar" class="menu-bar" aria-label="Главное меню"></nav>${desktop}<footer id="statusBar" class="status-line" aria-label="Команды текущего контекста"></footer><div id="overlayRoot" class="overlay-root"></div>`;
    }

    bind() {
      $('#scenarioSelect').addEventListener('change', event => this.setScenario(event.target.value));
      $$('[data-size]').forEach(button => button.addEventListener('click', () => this.setSize(button.dataset.size)));
      $('#themeButton').addEventListener('click', () => this.execute('theme'));
      $('#paletteSelect')?.addEventListener('change', event => {
        document.documentElement.dataset.palette = event.target.value;
        this.state.notice = `Схема: ${event.target.selectedOptions[0].textContent} · состояние макета сохранено`;
        this.renderStatus();
      });
      $('#composer').addEventListener('submit', event => { event.preventDefault(); this.send(); });
      this.terminal.addEventListener('click', event => this.onClick(event));
      this.terminal.addEventListener('dblclick', event => this.onDoubleClick(event));
      this.terminal.addEventListener('input', event => this.onInput(event));
      this.terminal.addEventListener('focusin', event => this.onFocus(event));
      this.terminal.addEventListener('keydown', event => this.onLocalKey(event));
      this.terminal.addEventListener('wheel', event => this.onWheel(event), { passive: false });
      this.terminal.addEventListener('pointerdown', event => this.onPointerDown(event));
      this.terminal.addEventListener('pointermove', event => this.onPointerMove(event));
      this.terminal.addEventListener('pointerup', event => this.onPointerUp(event));
      this.terminal.addEventListener('pointercancel', event => this.onPointerUp(event));
      $('#feed').addEventListener('scroll', () => this.updateFeedScroll());
      document.addEventListener('keydown', event => this.onKey(event));
    }

    measure() {
      const probe = document.createElement('span');
      probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre';
      probe.textContent = '0';
      this.terminal.append(probe);
      this.cell.width = probe.getBoundingClientRect().width || 8;
      probe.remove();
    }

    menus() {
      const working = this.state.scenario === 'stream';
      const desktop = this.variant === 'c';
      return [
        { title: '~П~роект', items: [
          { label: '~Н~овый чат', command: 'new', hint: 'Ctrl+N' },
          { label: 'На~с~тройки чата', command: 'settings', hint: 'Ctrl+E' },
          { label: 'На~й~ти проект или чат', command: 'search', hint: 'Ctrl+K' },
          { label: '~О~чередь сообщений', command: 'queue', hint: 'Ctrl+U' },
          { separator: true },
          { label: 'Прервать ~х~од', command: 'stop', hint: 'Esc', disabled: !working },
          { label: '~В~ыход', command: 'exit', hint: 'Alt+X' },
        ] },
        { title: '~В~ид', items: [
          { label: '~П~роекты и чаты', command: 'navigator', hint: 'Alt+1' },
          { label: '~Р~азговор', command: 'chat', hint: 'Alt+2' },
          { label: '~К~онтекст', command: 'context', hint: 'Alt+3' },
          { separator: true },
          ...(desktop ? [
            { label: 'Плит~к~ой', command: 'tile', hint: 'Ctrl+F5' },
            { label: 'Кас~к~адом', command: 'cascade', hint: 'Ctrl+F6' },
            { label: 'Развернуть / восстановить', command: 'zoom', hint: 'F5' },
          ] : this.variant === 'b' ? [] : [{ label: 'Сбросить ширину панели', command: 'reset-split', hint: 'F5' }]),
          { label: 'Сменить ~т~ему', command: 'theme', hint: 'Ctrl+T' },
        ] },
        { title: 'По~м~ощь', items: [
          { label: '~С~правка по контексту', command: 'help', hint: 'F1' },
          { label: '~К~оманды', command: 'commands' },
        ] },
      ];
    }

    renderAll() {
      this.renderMenuBar();
      this.renderLists();
      this.renderFeed();
      this.renderActivity();
      this.renderQueue();
      this.renderContext();
      this.renderStatus();
      this.renderTabs();
      this.paintWindows();
      this.updateCommandAvailability();
      $('#scenarioSelect').value = this.state.scenario;
    }

    updateCommandAvailability() {
      const input = $('#composerInput');
      if ($('#sendButton')) $('#sendButton').disabled = !input.value.trim() || this.state.scenario === 'loading';
      if ($('#interruptButton')) $('#interruptButton').disabled = this.state.scenario !== 'stream';
    }

    renderMenuBar() {
      const menus = this.menus();
      $('#menuBar').innerHTML = menus.map((menu, index) => `<button class="menu-title" data-menu="${index}" aria-haspopup="menu" aria-expanded="${this.state.menu === index}">${hot(menu.title)}</button>`).join('') + `<span class="menu-context" id="headerContext">${esc(this.state.projectName)} / ${esc(this.selectedChat()?.title ?? 'Новый чат')}</span>`;
      $$('.tab', this.terminal).forEach(tab => {
        const index = Number(tab.dataset.tab);
        tab.innerHTML = index === 1 ? `${hot('~О~чередь')} <span data-tab-queue>(${this.state.queue.length})</span>` : hot(index === 0 ? '~Р~азговор' : '~К~онтекст');
      });
      $('#themeButton').textContent = document.documentElement.dataset.theme === 'dark' ? 'Светлая тема' : 'Тёмная тема';
      $('#themeButton').setAttribute('aria-pressed', document.documentElement.dataset.theme === 'light' ? 'true' : 'false');
    }

    project() { return D.projects.find(project => project.name === this.state.projectName) ?? D.projects[0]; }
    selectedChat() { return this.state.newChat ? null : this.project().chats.find(chat => chat.id === this.state.chatId) ?? null; }
    filteredProjects() {
      const query = this.state.filter.trim().toLocaleLowerCase('ru');
      if (!query) return D.projects;
      return D.projects.filter(project => project.name.toLocaleLowerCase('ru').includes(query) || project.chats.some(chat => chat.title.toLocaleLowerCase('ru').includes(query)));
    }
    filteredChats() {
      const query = this.state.filter.trim().toLocaleLowerCase('ru');
      const chats = this.project().chats;
      return query ? chats.filter(chat => chat.title.toLocaleLowerCase('ru').includes(query)) : chats;
    }
    pageSize(kind) {
      const element = kind === 'projects' ? $('#projectList') : $('#chatList');
      return Math.max(1, Math.floor((element?.clientHeight ?? 160) / 20));
    }

    renderLists() {
      if (!$('#projectList')) return;
      this.renderList('projects');
      this.renderList('chats');
      $('[data-project-count]').textContent = String(D.projects.length - 1);
      $('[data-chat-count]').textContent = String(this.project().chats.length);
      $('#chatListTitle').textContent = this.project().name;
      if ($('#filterInput').value !== this.state.filter) $('#filterInput').value = this.state.filter;
    }

    renderList(kind) {
      const projects = kind === 'projects';
      const items = projects ? this.filteredProjects() : this.filteredChats();
      const list = projects ? $('#projectList') : $('#chatList');
      const indicator = projects ? $('#projectIndicator') : $('#chatIndicator');
      if (!list) return;
      const size = this.pageSize(kind);
      this.state.focused[kind] = clamp(this.state.focused[kind], 0, Math.max(0, items.length - 1));
      this.state.offset[kind] = clamp(this.state.offset[kind], 0, Math.max(0, items.length - size));
      if (this.state.focused[kind] < this.state.offset[kind]) this.state.offset[kind] = this.state.focused[kind];
      if (this.state.focused[kind] >= this.state.offset[kind] + size) this.state.offset[kind] = this.state.focused[kind] - size + 1;
      const start = this.state.offset[kind];
      const visible = items.slice(start, start + size);
      const selectedId = projects ? this.state.projectName : this.state.chatId;
      list.innerHTML = visible.length ? visible.map((item, row) => {
        const index = start + row;
        const id = projects ? item.name : item.id;
        const focused = index === this.state.focused[kind];
        const selected = id === selectedId && !(this.state.newChat && !projects);
        const marker = focused && selected ? '>●' : focused ? '>' : selected ? '●' : ' ';
        const title = projects ? `${item.name}, чатов: ${item.chats.length}` : item.title;
        return `<button id="${kind}-option-${index}" class="list-item ${focused ? 'is-focused' : ''} ${selected ? 'is-selected' : ''}" role="option" aria-selected="${selected}" aria-label="${esc(title)}" title="${esc(title)}" tabindex="-1" data-list="${kind}" data-index="${index}"><span class="item-glyph">${marker}</span><span class="item-label">${esc(projects ? item.name : item.title)}</span><span class="item-meta">${projects ? item.chats.length : shortDate(item.updatedAt)}</span></button>`;
      }).join('') : `<div class="empty-list">Ничего не найдено.<br><button class="jv-command" data-action="clear-filter">Очистить фильтр</button></div>`;
      list.setAttribute('aria-activedescendant', `${kind}-option-${this.state.focused[kind]}`);
      indicator.textContent = items.length ? `${start + 1}–${Math.min(start + size, items.length)} из ${items.length} · ↑↓ PgDn` : '0 из 0 · очистите фильтр';
      this.updateListScroll(kind);
    }

    updateListScroll(kind) {
      const items = kind === 'projects' ? this.filteredProjects() : this.filteredChats();
      const rail = $(`[data-scroll="${kind}"]`, this.terminal);
      if (!rail) return;
      const track = $('.scroll-track', rail);
      const thumb = $('.scroll-thumb', rail);
      const size = this.pageSize(kind);
      const ratio = items.length ? Math.min(1, size / items.length) : 1;
      const trackHeight = track.clientHeight || 100;
      const thumbHeight = Math.max(20, trackHeight * ratio);
      const maxOffset = Math.max(1, items.length - size);
      const top = (trackHeight - thumbHeight) * (this.state.offset[kind] / maxOffset);
      thumb.style.height = `${thumbHeight}px`;
      thumb.style.top = `${top}px`;
      thumb.disabled = items.length <= size;
      $$('[data-scroll-step]', rail).forEach(button => { button.disabled = items.length <= size; });
    }

    currentFeed() {
      if (this.state.newChat || this.state.scenario === 'empty') return [];
      if (this.state.scenario === 'loading') return [];
      return [...(D.feeds[this.state.scenario] ?? D.feeds.chat), ...this.state.extraFeed];
    }

    renderFeed() {
      const feed = $('#feed');
      const oldDistance = feed ? feed.scrollHeight - feed.scrollTop - feed.clientHeight : 0;
      const items = this.currentFeed();
      let html;
      if (this.state.scenario === 'loading') {
        html = '<div class="loading-line"><span class="spinner">◐</span> Читаю снимок разговора… Действия появятся после загрузки.</div>';
      } else if (!items.length) {
        html = `<div class="empty-chat"><h1>${this.state.newChat ? 'Новый чат' : 'В разговоре пока пусто'}</h1><p>Напишите первое сообщение в Memo ниже. Enter отправит. Терминал не различает Shift+Enter и Enter, поэтому отдельной клавиши переноса строки нет; Ctrl+K найдёт существующий чат.</p><button class="jv-command is-default" data-action="focus-composer">Начать сообщение</button></div>`;
      } else {
        html = items.map(item => {
          if (item.kind === 'tool') return `<div class="tool-event">✓ ${esc(item.text)}\n<span class="tool-status">${esc(item.status)}</span></div>`;
          if (item.kind === 'error') return `<div class="error-event">Ошибка: ${esc(item.text)} <button class="jv-command" data-command="repeat">Повторить</button></div>`;
          return `<article class="message ${item.kind}"><div class="message-meta">${item.kind === 'user' ? '›' : '│'} ${esc(item.author)} · ${esc(item.time)}</div><p>${esc(item.text)}${item.streaming ? '<span class="stream-cursor"> ▌</span>' : ''}</p></article>`;
        }).join('');
      }
      $('#feedContent').innerHTML = html;
      requestAnimationFrame(() => {
        if (oldDistance > 40 && this.state.scenario === 'stream') {
          feed.scrollTop = Math.max(0, feed.scrollHeight - feed.clientHeight - oldDistance);
          $('.new-answer', this.terminal).hidden = false;
        } else {
          feed.scrollTop = feed.scrollHeight;
          $('.new-answer', this.terminal).hidden = true;
        }
        this.updateFeedScroll();
      });
      const title = this.selectedChat()?.title ?? 'Новый чат';
      const chatWindow = $('#chatWindow');
      if (chatWindow) chatWindow.dataset.title = `2 · Разговор — ${title}`;
      const mainWindow = $('#mainWindow');
      if (mainWindow) mainWindow.dataset.title = `${this.state.projectName} · ${title}`;
    }

    updateFeedScroll() {
      const feed = $('#feed');
      const rail = $('[data-scroll="feed"]', this.terminal);
      if (!feed || !rail) return;
      const track = $('.scroll-track', rail);
      const thumb = $('.scroll-thumb', rail);
      const trackHeight = track.clientHeight || 100;
      const ratio = feed.scrollHeight ? Math.min(1, feed.clientHeight / feed.scrollHeight) : 1;
      const thumbHeight = Math.max(20, trackHeight * ratio);
      const max = Math.max(1, feed.scrollHeight - feed.clientHeight);
      thumb.style.height = `${thumbHeight}px`;
      thumb.style.top = `${(trackHeight - thumbHeight) * (feed.scrollTop / max)}px`;
      thumb.disabled = feed.scrollHeight <= feed.clientHeight;
      $$('[data-scroll-step]', rail).forEach(button => { button.disabled = feed.scrollHeight <= feed.clientHeight; });
    }

    /**
     * Текст живой строки шага: в демо — по сценарию; в живом клиенте — ровно из
     * snapshot.activity (фазы и имя называет кадр контроллера, имени у tool_result нет).
     * Вне хода строка пустая: «текущего шага» за пределами хода не бывает.
     */
    activityText() {
      if (this.state.scenario === 'stream') return '⠹ Размышление…';
      if (this.state.scenario === 'permission') return '⠹ Инструмент: Read…';
      return '';
    }

    renderActivity() {
      const line = this.activityText();
      $$('[data-activity]', this.terminal).forEach(node => { node.textContent = line; });
    }

    renderQueue() {
      $$('[data-queue-summary]', this.terminal).forEach(node => { node.textContent = this.state.queue.length ? `Ожидают отправки: ${this.state.queue.length}. Enter в композере во время хода добавляет сюда, а не запускает параллельный ход.` : 'Очередь пуста. Во время работы модели Enter в композере поставит сообщение сюда.'; });
      $$('[data-queue-items]', this.terminal).forEach(container => {
        container.innerHTML = this.state.queue.length ? this.state.queue.map((item, index) => `<div class="queue-row" role="row"><span class="queue-cell">${index + 1}</span><span class="queue-cell wrap" title="${esc(item.text)}">${esc(item.text)}</span><span class="queue-cell optional-col">${esc(item.added)}</span><span class="queue-cell queue-actions"><button class="jv-command" data-queue-restore="${index}" aria-label="Вернуть сообщение ${index + 1} в ввод">↩</button><button class="jv-command" data-queue-remove="${index}" aria-label="Удалить сообщение ${index + 1} из очереди">×</button></span></div>`).join('') : '<div class="empty-list">Очередь пуста</div>';
      });
      $$('[data-tab-queue]', this.terminal).forEach(node => { node.textContent = `(${this.state.queue.length})`; });
    }

    renderContext() {
      // Настройки чата (CLI-W2-5): собеседник/модель/режим — здесь же, где состояние.
      // В демо значения фиксированы; в живом клиенте их несёт тот же снимник и DTO,
      // что видит реестр команд.
      const settings = this.state.newChat ? { persona: '—', model: '— (до первого хода)', mode: '— (умолчание сервера)' } : { persona: 'Кира · kira', model: 'claude-sonnet-5-5', mode: 'acceptEdits · авто-правки' };
      const values = {
        project: this.state.projectName,
        chat: this.selectedChat()?.title ?? 'Новый чат',
        persona: settings.persona,
        model: settings.model,
        mode: settings.mode,
        state: this.activityText() || (this.state.scenario === 'stream' ? 'Модель отвечает · Enter ставит в очередь' : this.state.scenario === 'permission' ? 'Ждёт решения по инструменту' : this.state.scenario === 'error' ? 'Ошибка соединения · черновик сохранён' : this.state.scenario === 'loading' ? 'Загрузка снимка' : 'Готов к сообщению'),
        queue: `${this.state.queue.length} сообщ.`,
        snapshot: D.generatedAt,
      };
      Object.entries(values).forEach(([key, value]) => $$(`[data-context="${key}"]`, this.terminal).forEach(node => { node.textContent = value; }));
    }

    statusModel() {
      const working = this.state.scenario === 'stream';
      const common = { key: 'F1', label: 'Справка', command: 'help' };
      const models = {
        projects: [{ key: '↑↓', label: 'Выбор', command: 'focus-projects' }, { key: 'Enter', label: 'Открыть', command: 'activate-project' }, { key: 'Ctrl+F', label: 'Фильтр', command: 'filter' }, common],
        chats: [{ key: '↑↓', label: 'Выбор', command: 'focus-chats' }, { key: 'Enter', label: 'Открыть', command: 'activate-chat' }, { key: 'Ctrl+K', label: 'Поиск', command: 'search' }, common],
        filter: [{ key: 'Enter', label: 'К списку', command: 'focus-projects' }, { key: 'Esc', label: 'Очистить', command: 'clear-filter' }, common],
        feed: [{ key: 'PgUp/Dn', label: 'Листать', command: 'focus-feed' }, { key: 'End', label: 'Вниз', command: 'latest' }, { key: 'Ctrl+K', label: 'Поиск', command: 'search' }, common],
        composer: working ? [{ key: 'Enter', label: 'В очередь', command: 'focus-composer' }, { key: 'Esc', label: 'Стоп', command: 'stop' }, { key: 'Ctrl+U', label: 'Очередь', command: 'queue' }, common] : [{ key: 'Enter', label: 'Отправить', command: 'focus-composer' }, { key: 'Ctrl+K', label: 'Поиск', command: 'search' }, common],
        tabs: [{ key: 'Ctrl+PgUp/Dn', label: 'Вкладки', command: 'next-tab' }, { key: 'Alt+Р/О/К', label: 'Вкладки', command: 'next-tab' }, common],
        queue: [{ key: 'Ctrl+U', label: 'Очередь', command: 'queue' }, { key: 'Alt+2', label: 'Разговор', command: 'chat' }, common],
        context: [{ key: 'Alt+2', label: 'Разговор', command: 'chat' }, { key: 'Alt+1', label: 'Навигатор', command: 'navigator' }, common],
        nav: this.variant === 'b' ? [{ key: 'Alt+2', label: 'Разговор', command: 'chat' }, common] : [{ key: 'Alt+2', label: 'Разговор', command: 'chat' }, { key: 'F6', label: 'Следующее окно', command: 'next-window' }, common],
        desktop: [{ key: 'Alt+1…3', label: 'Окна', command: 'next-window' }, { key: 'F5', label: 'Развернуть', command: 'zoom' }, { key: 'Ctrl+F5', label: 'Плиткой', command: 'tile' }, common],
        permission: [{ key: 'y', label: 'Один раз', command: 'allow' }, { key: 'n', label: 'Отклонить', command: 'deny' }, { key: 'Enter', label: 'Отклонить', command: 'deny' }],
        menu: [{ key: '←→', label: 'Меню', command: 'menu-next' }, { key: 'Enter', label: 'Выполнить', command: 'menu-activate' }, { key: 'Esc', label: 'Закрыть', command: 'close-menu' }],
      };
      const area = this.state.menu >= 0 ? 'menu' : this.state.scenario === 'permission' ? 'permission' : this.state.focusArea;
      return models[area] ?? models.composer;
    }

    renderStatus() {
      const items = this.statusModel();
      $('#statusBar').innerHTML = `<div class="status-commands">${items.map(item => `<button class="status-command" data-command="${item.command}"><span class="key">${esc(item.key)}</span> ${esc(item.label)}</button>`).join('')}</div><span class="status-passive" id="statusText">${esc(this.state.notice || `${this.state.projectName} · ${this.state.queue.length} в очереди · ${D.allChats.length} чатов`)}</span>`;
    }

    renderTabs() {
      if (this.variant !== 'b') return;
      $$('.tab', this.terminal).forEach(tab => {
        const active = Number(tab.dataset.tab) === this.state.activeTab;
        tab.setAttribute('aria-selected', String(active));
        tab.tabIndex = active ? 0 : -1;
      });
      $$('.tab-page', this.terminal).forEach(page => { page.hidden = Number(page.dataset.page) !== this.state.activeTab; });
    }

    paintWindows() {
      $$('.jv-window[data-window]', this.terminal).forEach(win => {
        const key = win.dataset.window;
        const active = this.variant === 'c' ? key === this.state.activeWindow : this.variant === 'a' ? (key === 'nav' ? ['projects', 'chats', 'filter', 'nav'].includes(this.state.focusArea) : !['projects', 'chats', 'filter', 'nav'].includes(this.state.focusArea)) : true;
        win.classList.toggle('is-active', active);
        win.classList.toggle('is-zoomed', this.state.zoomed === key || (document.body.dataset.cols === '50' && this.variant === 'c'));
        const double = active;
        const h = double ? '═' : '─';
        const v = double ? '║' : '│';
        const controls = this.variant === 'c' ? `<button class="window-control" data-window-action="zoom" data-window-target="${key}" aria-label="Развернуть или восстановить ${esc(win.dataset.title)}">[${this.state.zoomed === key ? '↙' : '↗'}]</button>` : '';
        $('.window-title', win).innerHTML = `<span class="frame-cap">${double ? '╔' : '┌'}${h}</span><span class="frame-fill">${rule(h)}</span><span class="frame-caption"> ${esc(win.dataset.title)} </span><span class="frame-fill">${rule(h)}</span><span class="window-number">[${win.dataset.number}]</span>${controls}<span class="frame-cap">${h}${double ? '╗' : '┐'}</span>`;
        $('.window-bottom', win).innerHTML = `<span class="frame-cap">${double ? '╚' : '└'}${h}</span><span class="frame-fill">${rule(h)}</span><span class="frame-cap">${h}${double ? '╝' : '┘'}</span>`;
        $$('.window-side', win).forEach(side => { side.textContent = lines(v); });
      });
      if (this.variant === 'c') {
        Object.entries(this.state.positions).forEach(([key, position]) => {
          const win = $(`[data-window="${key}"]`, this.terminal);
          if (!win) return;
          ['x', 'y', 'w', 'h', 'z'].forEach(prop => win.style.setProperty(`--${prop}`, position[prop]));
        });
      }
    }

    openMenu(index) {
      this.closeModal(false);
      this.state.menu = index;
      this.state.menuFocus = 0;
      this.renderMenuBar();
      this.renderMenuPopup();
      this.renderStatus();
    }

    renderMenuPopup() {
      if (this.state.menu < 0) { $('#overlayRoot').innerHTML = ''; return; }
      const menu = this.menus()[this.state.menu];
      const title = $(`[data-menu="${this.state.menu}"]`, this.terminal);
      const x = Math.round((title?.offsetLeft ?? 0) / this.cell.width);
      let focusable = 0;
      const body = menu.items.map((item, index) => {
        if (item.separator) return `<div class="menu-separator" role="separator">├${rule('─')}</div>`;
        const focused = index === this.state.menuFocus;
        if (focused) focusable = index;
        return `<button class="menu-item ${focused ? 'is-focused' : ''}" role="menuitem" data-menu-item="${index}" data-command="${item.command}" ${item.disabled ? 'disabled' : ''}><span>${hot(item.label)}</span><span class="hint">${esc(item.hint ?? '')}</span></button>`;
      }).join('');
      $('#overlayRoot').innerHTML = `<div class="menu-popup" role="menu" aria-label="${esc(plain(menu.title))}" style="--menu-x:${x}">${body}<div class="window-shadow" aria-hidden="true">${lines('░'.repeat(80), 20)}</div></div>`;
      this.state.menuFocus = focusable;
    }

    closeMenu(restore = true) {
      if (this.state.menu < 0) return;
      this.state.menu = -1;
      $('#overlayRoot').innerHTML = '';
      this.renderMenuBar();
      this.renderStatus();
      if (restore) this.restoreFocus();
    }

    openModal(type, options = {}) {
      this.closeMenu(false);
      const savedFocus = this.state.previousFocus;
      if (this.state.modal) this.closeModal(false);
      this.state.previousFocus = savedFocus ?? document.activeElement;
      this.state.modal = { type, ...options };
      this.state.searchQuery = type === 'search' ? (options.query ?? '') : this.state.searchQuery;
      this.state.commandQuery = type === 'commands' ? '' : this.state.commandQuery;
      this.state.focused.search = 0;
      this.state.focused.commands = 0;
      this.renderModal();
      this.renderStatus();
    }

    renderModal() {
      const modal = this.state.modal;
      if (!modal) { $('#overlayRoot').innerHTML = ''; return; }
      let title = '';
      let body = '';
      if (modal.type === 'permission') {
        title = 'Разрешение инструмента';
        body = `<div class="permission-title">Инструмент просит доступ · только этот запуск</div><p class="dialog-copy">Bash хочет выполнить команду в проекте AI Home. «Разрешить один раз» не создаёт постоянного правила.</p><pre class="permission-command">npm run lint:design
каталог: /home/an/Sources/ClaudeCodeServer/frontend</pre><div class="dialog-actions"><div class="push-button"><button id="allowButton" class="push-face" data-command="allow">${hot('~y~ Разрешить один раз')}</button><span class="push-shadow">${rule('▀')}</span></div><div class="push-button is-default"><button id="denyButton" class="push-face" data-command="deny">${hot('~n~ Отклонить Enter')}</button><span class="push-shadow">${rule('▀')}</span></div></div>`;
      } else if (modal.type === 'search') {
        title = 'Глобальный поиск';
        body = `<div class="dialog-form"><label for="searchAllInput">Имя проекта или чата</label><input id="searchAllInput" class="text-input" value="${esc(this.state.searchQuery)}" placeholder="Например: раскладка встреч" autocomplete="off"></div><p class="dialog-copy" id="searchAllHint"></p><div id="searchAllList" class="search-results" role="listbox" aria-label="Результаты поиска"></div><p class="dialog-copy">↑↓ — выбор · Enter / двойной клик — открыть · Esc — назад</p>`;
      } else if (modal.type === 'commands') {
        title = 'Команды';
        body = `<div class="dialog-form"><label for="commandInput">Что сделать</label><input id="commandInput" class="text-input" value="${esc(this.state.commandQuery)}" placeholder="новый, поиск, очередь…" autocomplete="off"></div><div id="commandList" class="search-results" role="listbox" aria-label="Команды"></div><p class="dialog-copy">↑↓ — выбор · Enter — выполнить · Esc — вернуть «/» в поле</p>`;
      } else if (modal.type === 'queue') {
        title = 'Очередь сообщений';
        body = queueMarkup() + '<p class="dialog-copy">↩ — вернуть текст в Memo · × — убрать из локальной демо-очереди · Esc — закрыть</p>';
      } else if (modal.type === 'help') {
        title = 'Справка по текущему контексту';
        body = `<dl class="help-grid">${this.helpRows().map(([key, text]) => `<dt>${esc(key)}</dt><dd>${esc(text)}</dd>`).join('')}</dl><p class="dialog-copy">Меню, StatusItem и клавиша вызывают одну именованную команду. В монохроме маркеры &gt; и ● сохраняют разницу между фокусом и выбором.</p>`;
      } else if (modal.type === 'exit') {
        title = 'Выйти из прототипа';
        body = '<p class="dialog-copy">Это остановит только локальный браузерный сценарий. Серверный ход в настоящем клиенте при выходе не останавливается.</p><div class="dialog-actions"><div class="push-button is-default"><button class="push-face" data-action="close-modal">Остаться</button><span class="push-shadow">' + rule('▀') + '</span></div><div class="push-button"><button class="push-face" data-command="confirm-exit">Завершить демо</button><span class="push-shadow">' + rule('▀') + '</span></div></div>';
      } else if (modal.type === 'navigator') {
        title = 'Проекты и чаты';
        body = '<div id="navigatorDialogHost" style="height:calc(16 * var(--cell-h))"></div><p class="dialog-copy">Enter — открыть · Esc — вернуться к разговору</p>';
      } else if (modal.type === 'settings') {
        // Диалог настроек (CLI-W2-5): текущее состояние открытого чата и действия.
        // Каждое действие — существующая команда; в демо они названы, а не исполняются.
        title = 'Настройки чата';
        body = `<dl class="help-grid"><dt>Собеседник</dt><dd>Кира · kira</dd><dt>Модель</dt><dd>claude-sonnet-5-5</dd><dt>Режим</dt><dd>acceptEdits · авто-правки</dd></dl><p class="dialog-copy">Смена — только существующие команды: /persona · /model · /mode. Создание — /new без флагов: умолчание режима остаётся серверному правилу. Опасный режим подписан: bypass · без ограничений · опасно.</p><p class="dialog-copy">Esc — закрыть без действия: прежний выбор не меняется.</p>`;
      }
      $('#overlayRoot').innerHTML = `<div class="modal-layer" data-modal="${modal.type}">${dialogShell(title, body, { close: modal.type !== 'permission' })}</div>`;
      if (modal.type === 'navigator') {
        const nav = $('#navPanel');
        this.state.navHome = { parent: nav.parentNode, next: nav.nextSibling };
        $('#navigatorDialogHost').append(nav);
        this.renderLists();
      }
      if (modal.type === 'search') this.renderSearchResults();
      if (modal.type === 'commands') this.renderCommandResults();
      if (modal.type === 'queue') this.renderQueue();
      requestAnimationFrame(() => {
        const target = modal.type === 'permission' ? $('#denyButton') : modal.type === 'search' ? $('#searchAllInput') : modal.type === 'commands' ? $('#commandInput') : modal.type === 'navigator' ? $('#projectList') : $('.dialog-window [data-action="close-modal"]', this.terminal);
        target?.focus({ preventScroll: true });
      });
    }

    closeModal(restore = true) {
      if (!this.state.modal) return;
      const type = this.state.modal.type;
      if (type === 'navigator' && this.state.navHome) {
        const { parent, next } = this.state.navHome;
        parent.insertBefore($('#navPanel'), next);
        this.state.navHome = null;
      }
      this.state.modal = null;
      if (this.state.scenario === 'permission' && type !== 'permission') this.state.scenario = 'chat';
      $('#overlayRoot').innerHTML = '';
      $('#scenarioSelect').value = this.state.scenario;
      this.renderStatus();
      if (restore) this.restoreFocus();
    }

    restoreFocus() {
      const previous = this.state.previousFocus;
      this.state.previousFocus = null;
      if (previous?.isConnected && !previous.closest('[hidden]')) previous.focus({ preventScroll: true });
      else $('#composerInput')?.focus({ preventScroll: true });
    }

    renderSearchResults() {
      const query = this.state.searchQuery.trim().toLocaleLowerCase('ru');
      const results = (query ? D.allChats.filter(chat => `${chat.project} ${chat.title}`.toLocaleLowerCase('ru').includes(query)) : [...D.allChats].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))).slice(0, 40);
      this.searchResults = results;
      this.state.focused.search = clamp(this.state.focused.search, 0, Math.max(0, results.length - 1));
      $('#searchAllHint').textContent = `${results.length} из ${D.allChats.length} · поиск по всем проектам`;
      $('#searchAllList').innerHTML = results.length ? results.map((chat, index) => `<button class="list-item ${index === this.state.focused.search ? 'is-focused' : ''}" role="option" aria-selected="${index === this.state.focused.search}" data-search-index="${index}" title="${esc(chat.title)}"><span class="item-glyph">${index === this.state.focused.search ? '>' : ' '}</span><span class="item-label">${esc(chat.title)}</span><span class="item-meta">${esc(chat.project)}</span></button>`).join('') : '<div class="empty-list">Ничего не найдено. Измените запрос или очистите его.</div>';
    }

    commandResults() {
      const query = this.state.commandQuery.trim().replace(/^\//, '').toLocaleLowerCase('ru');
      return D.commands.filter(command => command.label.toLocaleLowerCase('ru').includes(query));
    }

    renderCommandResults() {
      const results = this.commandResults();
      this.state.focused.commands = clamp(this.state.focused.commands, 0, Math.max(0, results.length - 1));
      $('#commandList').innerHTML = results.length ? results.map((command, index) => `<button class="list-item ${index === this.state.focused.commands ? 'is-focused' : ''}" role="option" aria-selected="${index === this.state.focused.commands}" data-command-index="${index}"><span class="item-glyph">${index === this.state.focused.commands ? '>' : ' '}</span><span class="item-label">${esc(command.label)}</span><span class="item-meta">${esc(command.hint)}</span></button>`).join('') : '<div class="empty-list">Такой команды нет. Попробуйте «поиск» или «очередь».</div>';
    }

    helpRows() {
      const base = [['F10 / Alt+П, В, М', 'открыть меню'], ['Tab / Shift+Tab', 'следующая / предыдущая область'], ['Ctrl+K', 'глобальный поиск'], ['Ctrl+U', 'очередь сообщений'], ['Ctrl+T', 'сменить тему без потери состояния'], ['Esc', 'закрыть слой; во время хода — остановить']];
      if (['projects', 'chats', 'nav', 'filter'].includes(this.state.focusArea)) return [['↑↓ / PgUp / PgDn', 'двигать фокус, не меняя выбор'], ['Enter / двойной клик', 'открыть выбранный пункт'], ['← →', 'проекты ↔ чаты'], ...base];
      if (this.variant === 'c') return [['Alt+1…3', 'активировать окно'], ['F6 / Shift+F6', 'следующее / предыдущее окно'], ['F5', 'развернуть / восстановить'], ['Ctrl+F5 / Ctrl+F6', 'плитка / каскад'], ['Drag', 'заголовок двигает окно'], ...base];
      if (this.variant === 'b') return [['Ctrl+PgUp / PgDn', 'переключить вкладку'], ['Alt+Р / О / К', 'разговор / очередь / контекст'], ['← → на ▓', 'изменить ширину навигатора'], ...base];
      return [['Alt+1 / Alt+2', 'навигатор / разговор'], ['← → на ▓', 'изменить ширину навигатора'], ['Enter в Memo', 'отправить; во время хода — в очередь'], ...base];
    }

    setScenario(scenario) {
      this.closeMenu(false);
      if (this.state.modal?.type !== 'navigator') this.closeModal(false);
      this.state.scenario = scenario;
      this.state.newChat = scenario === 'empty' ? this.state.newChat : false;
      this.state.extraFeed = [];
      this.state.notice = scenario === 'stream' ? 'Модель отвечает · новые реплики не выполняются параллельно' : '';
      this.renderAll();
      if (scenario === 'permission') this.openModal('permission');
      if (scenario === 'queue' && this.variant === 'b') this.selectTab(1);
      $('#composerInput')?.focus({ preventScroll: true });
    }

    setSize(size) {
      this.closeMenu(false);
      document.body.dataset.cols = size;
      $$('[data-size]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.size === size)));
      $('[data-size-label]').textContent = `${size}×${size === '120' ? '40' : '24'}`;
      this.resetWindowPositions();
      if (size === '50' && this.variant === 'c') this.state.activeWindow = 'chat';
      if (size !== '50' && this.state.modal?.type === 'navigator') this.closeModal();
      requestAnimationFrame(() => { this.renderLists(); this.updateFeedScroll(); this.paintWindows(); });
    }

    resetWindowPositions() {
      const wide = document.body.dataset.cols !== '80';
      const navWidth = this.variant === 'a' ? (wide ? 34 : 27) : (wide ? 32 : 26);
      document.body.style.setProperty('--nav-w', navWidth);
      this.state.positions = wide ? {
        nav: { x: 1, y: 1, w: 35, h: 29, z: 1 }, chat: { x: 29, y: 3, w: 73, h: 31, z: 2 }, context: { x: 91, y: 1, w: 28, h: 18, z: 3 },
      } : {
        nav: { x: 1, y: 1, w: 28, h: 19, z: 1 }, chat: { x: 20, y: 3, w: 58, h: 18, z: 2 }, context: { x: 48, y: 2, w: 30, h: 17, z: 3 },
      };
      this.state.activeWindow = this.variant === 'c' ? 'chat' : this.state.activeWindow;
      this.state.z = 4;
    }

    selectProject(index) {
      const items = this.filteredProjects();
      const project = items[index];
      if (!project) return;
      if (this.state.projectName && this.state.chatId) this.state.selectedByProject.set(this.state.projectName, this.state.chatId);
      this.state.projectName = project.name;
      this.state.chatId = this.state.selectedByProject.get(project.name) ?? project.chats[0]?.id ?? null;
      this.state.newChat = false;
      this.state.scenario = 'chat';
      this.state.extraFeed = [];
      this.state.focused.chats = Math.max(0, project.chats.findIndex(chat => chat.id === this.state.chatId));
      this.state.offset.chats = Math.max(0, this.state.focused.chats - this.pageSize('chats') + 1);
      this.renderAll();
      $('#chatList')?.focus({ preventScroll: true });
    }

    selectChat(index) {
      const chat = this.filteredChats()[index];
      if (!chat) return;
      this.state.chatId = chat.id;
      this.state.newChat = false;
      this.state.scenario = 'chat';
      this.state.extraFeed = [];
      this.renderAll();
      if (this.state.modal?.type === 'navigator') this.closeModal(false);
      if (this.variant === 'c') this.raiseWindow('chat', false);
      $('#composerInput')?.focus({ preventScroll: true });
    }

    openGlobalChat(chat) {
      if (!chat) return;
      this.state.projectName = chat.project;
      this.state.chatId = chat.id;
      this.state.newChat = false;
      this.state.filter = '';
      this.state.focused.projects = Math.max(0, D.projects.findIndex(project => project.name === chat.project));
      this.state.focused.chats = Math.max(0, this.project().chats.findIndex(item => item.id === chat.id));
      this.state.offset.projects = Math.max(0, this.state.focused.projects - 2);
      this.state.offset.chats = Math.max(0, this.state.focused.chats - 2);
      this.closeModal(false);
      this.state.scenario = 'chat';
      this.state.extraFeed = [];
      this.renderAll();
      if (this.variant === 'c') this.raiseWindow('chat', false);
      $('#composerInput').focus({ preventScroll: true });
    }

    selectTab(index) {
      if (this.variant !== 'b') return;
      this.state.activeTab = clamp(index, 0, 2);
      this.renderTabs();
      this.renderMenuBar();
      this.state.focusArea = this.state.activeTab === 0 ? 'composer' : this.state.activeTab === 1 ? 'queue' : 'context';
      this.renderStatus();
    }

    raiseWindow(key, focus = true) {
      if (this.variant !== 'c') return;
      this.state.activeWindow = key;
      const position = this.state.positions[key];
      if (position) position.z = ++this.state.z;
      this.state.focusArea = key === 'nav' ? 'nav' : key === 'context' ? 'context' : 'composer';
      this.paintWindows();
      this.renderStatus();
      if (focus) {
        const target = key === 'nav' ? $('#projectList') : key === 'context' ? $('.context-page', $('#contextWindow')) : $('#composerInput');
        target?.focus({ preventScroll: true });
      }
    }

    zoomWindow(key = this.state.activeWindow) {
      if (this.variant !== 'c') { this.resetWindowPositions(); this.paintWindows(); return; }
      this.state.zoomed = this.state.zoomed === key ? null : key;
      this.raiseWindow(key);
    }

    arrange(mode) {
      if (this.variant !== 'c') return;
      const desktop = $('#desktop');
      const width = Math.round(desktop.clientWidth / this.cell.width);
      const height = Math.round(desktop.clientHeight / 20);
      const keys = ['nav', 'chat', 'context'];
      if (mode === 'tile') {
        const w = Math.max(16, Math.floor(width / 3));
        keys.forEach((key, index) => Object.assign(this.state.positions[key], { x: index * w, y: 0, w: index === 2 ? width - 2 * w : w, h: height, z: index + 1 }));
      } else {
        keys.forEach((key, index) => Object.assign(this.state.positions[key], { x: 2 + index * 4, y: 1 + index * 2, w: Math.max(20, width - 12 - index * 4), h: Math.max(8, height - 5 - index * 2), z: index + 1 }));
      }
      this.state.zoomed = null;
      this.paintWindows();
    }

    execute(command) {
      if (!command) return;
      const keepMenu = ['menu-next', 'menu-activate', 'close-menu'];
      if (!keepMenu.includes(command) && this.state.menu >= 0) this.closeMenu(false);
      switch (command) {
        case 'new': this.closeModal(false); this.state.newChat = true; this.state.scenario = 'empty'; this.state.extraFeed = []; this.renderAll(); $('#composerInput').focus(); break;
        case 'settings': this.openModal('settings'); break;
        case 'search': this.openModal('search'); break;
        case 'commands': this.openModal('commands'); break;
        case 'queue': this.variant === 'b' ? (this.closeModal(false), this.selectTab(1)) : this.openModal('queue'); break;
        case 'help': this.openModal('help'); break;
        case 'theme': document.documentElement.dataset.theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'; this.renderMenuBar(); break;
        case 'stop': if (this.state.scenario === 'stream') { this.state.scenario = 'chat'; this.state.extraFeed.push({ kind: 'tool', text: 'Ход остановлен по Esc. Неотправленная очередь сохранена.', status: 'остановлено пользователем' }); this.state.notice = 'Ход остановлен'; this.renderAll(); } break;
        case 'repeat': this.closeModal(false); this.setScenario('stream'); break;
        case 'exit': this.openModal('exit'); break;
        case 'confirm-exit': this.closeModal(false); this.state.newChat = true; this.state.scenario = 'empty'; this.state.notice = 'Локальное демо завершено; серверный ход не затронут'; this.renderAll(); break;
        case 'navigator': this.variant === 'c' ? this.raiseWindow('nav') : document.body.dataset.cols === '50' ? this.openModal('navigator') : ($('#projectList').focus()); break;
        case 'chat': if (this.variant === 'b') this.selectTab(0); if (this.variant === 'c') this.raiseWindow('chat', false); $('#composerInput').focus(); break;
        case 'context': this.variant === 'b' ? this.selectTab(2) : this.variant === 'c' ? this.raiseWindow('context') : this.openModal('help'); break;
        case 'zoom': this.zoomWindow(); break;
        case 'tile': this.arrange('tile'); break;
        case 'cascade': this.arrange('cascade'); break;
        case 'reset-split': this.resetWindowPositions(); this.paintWindows(); break;
        case 'next-window': this.cycleWindow(1); break;
        case 'prev-window': this.cycleWindow(-1); break;
        case 'filter': this.variant === 'c' ? this.raiseWindow('nav', false) : null; $('#filterInput').focus(); break;
        case 'clear-filter': this.state.filter = ''; this.renderLists(); $('#filterInput').focus(); break;
        case 'focus-projects': $('#projectList').focus(); break;
        case 'focus-chats': $('#chatList').focus(); break;
        case 'activate-project': this.selectProject(this.state.focused.projects); break;
        case 'activate-chat': this.selectChat(this.state.focused.chats); break;
        case 'focus-composer': if (this.variant === 'b') this.selectTab(0); $('#composerInput').focus(); break;
        case 'focus-feed': $('#feed').focus(); break;
        case 'latest': $('#feed').scrollTop = $('#feed').scrollHeight; $('.new-answer', this.terminal).hidden = true; break;
        case 'next-tab': this.selectTab((this.state.activeTab + 1) % 3); break;
        case 'open-tab': (this.state.activeTab === 0 ? $('#composerInput') : this.state.activeTab === 1 ? $('.queue-grid') : $('.context-page'))?.focus(); break;
        case 'allow': this.answerPermission(true); break;
        case 'deny': this.answerPermission(false); break;
        case 'menu-next': this.openMenu((this.state.menu + 1) % this.menus().length); break;
        case 'menu-activate': { const item = this.menus()[this.state.menu]?.items[this.state.menuFocus]; if (item && !item.disabled) this.execute(item.command); break; }
        case 'close-menu': this.closeMenu(); break;
      }
    }

    answerPermission(allow) {
      this.closeModal(false);
      this.state.scenario = 'chat';
      this.state.extraFeed = [{ kind: 'tool', text: allow ? 'Разрешено один раз: npm run lint:design' : 'Разрешение отклонено. Команда не запускалась.', status: allow ? 'ответ завершён; постоянное правило не создано' : 'ответ завершён без инструмента' }];
      this.state.notice = allow ? 'Разрешено один раз' : 'Отклонено · ответ завершён без инструмента';
      this.renderAll();
      $('#composerInput').focus();
    }

    send() {
      const input = $('#composerInput');
      const text = input.value.trim();
      if (!text) return;
      if (text === '/queue') { input.value = ''; this.execute('queue'); return; }
      if (text.startsWith('/')) { input.value = ''; this.openModal('commands', { query: text }); this.state.commandQuery = text; this.renderModal(); return; }
      if (this.state.scenario === 'stream') {
        this.state.queue.push({ id: `q${Date.now()}`, project: this.state.projectName, chat: this.selectedChat()?.title ?? 'Новый чат', text, added: 'сейчас' });
        this.state.notice = `Не выполняется: в очереди ${this.state.queue.length}`;
      } else {
        this.state.extraFeed.push({ kind: 'user', author: 'Вы', time: 'сейчас', text }, { kind: 'assistant', author: 'Майя', time: 'сейчас', text: 'Сообщение добавлено в демо-ленту. В живом клиенте здесь тот же ChatSessionController и поток snapshot; второго канала отправки у макета нет.' });
        this.state.newChat = false;
        this.state.scenario = 'chat';
        this.state.notice = 'Сообщение отправлено в локальную демо-ленту';
      }
      input.value = '';
      this.renderAll();
      input.focus();
    }

    cycleWindow(direction) {
      if (this.variant !== 'c') { this.execute(direction > 0 ? 'chat' : 'navigator'); return; }
      const keys = ['nav', 'chat', 'context'];
      const index = keys.indexOf(this.state.activeWindow);
      this.raiseWindow(keys[(index + direction + keys.length) % keys.length]);
    }

    onClick(event) {
      const target = event.target.closest('button, [data-action]');
      if (!target || !this.terminal.contains(target)) return;
      if (target.dataset.menu !== undefined) { this.state.menu === Number(target.dataset.menu) ? this.closeMenu(false) : this.openMenu(Number(target.dataset.menu)); return; }
      if (target.dataset.list) {
        const kind = target.dataset.list;
        this.state.focused[kind] = Number(target.dataset.index);
        this.renderList(kind);
        $(kind === 'projects' ? '#projectList' : '#chatList').focus({ preventScroll: true });
        return;
      }
      if (target.dataset.searchIndex !== undefined) { this.state.focused.search = Number(target.dataset.searchIndex); this.renderSearchResults(); return; }
      if (target.dataset.commandIndex !== undefined) { const command = this.commandResults()[Number(target.dataset.commandIndex)]; if (command) this.execute(command.id); return; }
      if (target.dataset.tab !== undefined) { this.selectTab(Number(target.dataset.tab)); return; }
      if (target.dataset.scrollStep) { this.scrollBy(target.dataset.scrollKind, Number(target.dataset.scrollStep)); return; }
      if (target.dataset.queueRemove !== undefined) { this.state.queue.splice(Number(target.dataset.queueRemove), 1); this.renderQueue(); this.renderContext(); this.renderStatus(); return; }
      if (target.dataset.queueRestore !== undefined) { const [item] = this.state.queue.splice(Number(target.dataset.queueRestore), 1); if (item) { this.closeModal(false); if (this.variant === 'b') this.selectTab(0); $('#composerInput').value = item.text; this.renderQueue(); this.updateCommandAvailability(); $('#composerInput').focus(); } return; }
      if (target.dataset.windowAction === 'zoom') { this.zoomWindow(target.dataset.windowTarget); return; }
      const action = target.dataset.action;
      if (action === 'close-modal') { this.closeModal(); return; }
      if (action === 'clear-filter') { this.execute('clear-filter'); return; }
      if (action === 'focus-composer') { this.execute('focus-composer'); return; }
      if (action === 'latest') { this.execute('latest'); return; }
      if (target.dataset.command) this.execute(target.dataset.command);
    }

    onDoubleClick(event) {
      const item = event.target.closest('[data-list]');
      if (item) item.dataset.list === 'projects' ? this.selectProject(Number(item.dataset.index)) : this.selectChat(Number(item.dataset.index));
      const result = event.target.closest('[data-search-index]');
      if (result) this.openGlobalChat(this.searchResults[Number(result.dataset.searchIndex)]);
    }

    onInput(event) {
      if (event.target.id === 'filterInput') { this.state.filter = event.target.value; this.state.focused.projects = 0; this.state.focused.chats = 0; this.state.offset.projects = 0; this.state.offset.chats = 0; this.renderLists(); }
      if (event.target.id === 'searchAllInput') { this.state.searchQuery = event.target.value; this.state.focused.search = 0; this.renderSearchResults(); }
      if (event.target.id === 'commandInput') { this.state.commandQuery = event.target.value; this.state.focused.commands = 0; this.renderCommandResults(); }
      if (event.target.id === 'composerInput') this.updateCommandAvailability();
    }

    onFocus(event) {
      if (event.target.closest('.status-line, .menu-bar, .menu-popup')) return;
      const area = event.target.dataset.area ?? event.target.closest('[data-area]')?.dataset.area;
      if (area) this.state.focusArea = area;
      else if (event.target.closest('.tab-strip')) this.state.focusArea = 'tabs';
      else if (event.target.closest('[data-window="nav"]')) this.state.focusArea = 'nav';
      this.renderStatus();
      this.paintWindows();
    }

    onLocalKey(event) {
      const list = event.target.closest('[data-list-container]');
      if (list && !event.ctrlKey && !event.altKey) {
        const kind = list.dataset.listContainer;
        const items = kind === 'projects' ? this.filteredProjects() : this.filteredChats();
        const size = this.pageSize(kind);
        let next = this.state.focused[kind];
        if (event.key === 'ArrowDown') next += 1;
        else if (event.key === 'ArrowUp') next -= 1;
        else if (event.key === 'PageDown') next += size;
        else if (event.key === 'PageUp') next -= size;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = items.length - 1;
        else if (event.key === 'Enter') { event.preventDefault(); kind === 'projects' ? this.selectProject(next) : this.selectChat(next); return; }
        else if (event.key === 'ArrowRight' && kind === 'projects') { event.preventDefault(); $('#chatList').focus(); return; }
        else if (event.key === 'ArrowLeft' && kind === 'chats') { event.preventDefault(); $('#projectList').focus(); return; }
        else return;
        event.preventDefault();
        this.state.focused[kind] = clamp(next, 0, Math.max(0, items.length - 1));
        this.renderList(kind);
        return;
      }
      if (event.target.id === 'composerInput') {
        // В живом @jsvision Shift+Enter неотличим от Enter: вариант B не моделирует перенос, которого нет в терминале.
        if (event.key === 'Enter' && (this.variant === 'b' || !event.shiftKey)) { event.preventDefault(); this.send(); }
        return;
      }
      if (event.target.id === 'filterInput' && event.key === 'Enter') { event.preventDefault(); $('#projectList').focus(); return; }
      if (event.target.id === 'feed') {
        const feed = event.target;
        if (event.key === 'PageDown' || event.key === 'PageUp') { event.preventDefault(); feed.scrollTop += (event.key === 'PageDown' ? 1 : -1) * Math.max(20, feed.clientHeight - 20); }
        else if (event.key === 'Home' || event.key === 'End') { event.preventDefault(); feed.scrollTop = event.key === 'Home' ? 0 : feed.scrollHeight; }
        else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); feed.scrollTop += event.key === 'ArrowDown' ? 20 : -20; }
        return;
      }
      if (event.target.closest('.tab-strip')) {
        if (['ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown'].includes(event.key)) { event.preventDefault(); this.selectTab((this.state.activeTab + (['ArrowRight', 'PageDown'].includes(event.key) ? 1 : 2)) % 3); }
        if (event.key === 'Enter') { event.preventDefault(); this.execute('open-tab'); }
        return;
      }
      if (event.target.closest('.splitter') && ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
        event.preventDefault(); this.resizeSplit(event.key === 'ArrowRight' ? 1 : -1); return;
      }
      if (event.target.id === 'searchAllInput' && ['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) {
        event.preventDefault();
        if (event.key === 'Enter') this.openGlobalChat(this.searchResults[this.state.focused.search]);
        else { this.state.focused.search = clamp(this.state.focused.search + (event.key === 'ArrowDown' ? 1 : -1), 0, Math.max(0, this.searchResults.length - 1)); this.renderSearchResults(); }
        return;
      }
      if (event.target.id === 'commandInput' && ['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) {
        event.preventDefault();
        const results = this.commandResults();
        if (event.key === 'Enter') { const command = results[this.state.focused.commands]; if (command) this.execute(command.id); }
        else { this.state.focused.commands = clamp(this.state.focused.commands + (event.key === 'ArrowDown' ? 1 : -1), 0, Math.max(0, results.length - 1)); this.renderCommandResults(); }
      }
    }

    onKey(event) {
      const key = event.key.toLocaleLowerCase('ru');
      if (this.state.menu >= 0) {
        const menu = this.menus()[this.state.menu];
        if (event.key === 'Escape') { event.preventDefault(); this.closeMenu(); return; }
        if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') { event.preventDefault(); this.openMenu((this.state.menu + (event.key === 'ArrowRight' ? 1 : -1) + this.menus().length) % this.menus().length); return; }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          const enabled = menu.items.map((item, index) => ({ item, index })).filter(({ item }) => !item.separator && !item.disabled);
          const current = enabled.findIndex(({ index }) => index === this.state.menuFocus);
          const next = enabled[(current + (event.key === 'ArrowDown' ? 1 : -1) + enabled.length) % enabled.length];
          this.state.menuFocus = next.index; this.renderMenuPopup(); return;
        }
        if (event.key === 'Enter') { event.preventDefault(); this.execute('menu-activate'); return; }
        const match = menu.items.findIndex(item => !item.separator && !item.disabled && item.label?.match(/~([^~])~/)?.[1].toLocaleLowerCase('ru') === key);
        if (match >= 0 && key.length === 1) { event.preventDefault(); this.state.menuFocus = match; this.execute(menu.items[match].command); return; }
        if (!event.altKey && key !== 'f10') return;
      }
      if (this.state.modal) {
        if (event.key === 'Tab') { this.trapTab(event); return; }
        if (this.state.modal.type === 'permission') {
          if (key === 'y') { event.preventDefault(); this.answerPermission(true); return; }
          if (key === 'n' || event.key === 'Enter' || event.key === 'Escape') { event.preventDefault(); this.answerPermission(false); return; }
        }
        if (event.key === 'Escape') { event.preventDefault(); this.closeModal(); return; }
        if (!event.altKey && !event.ctrlKey && event.key !== 'F1') return;
      }
      if (event.key === 'F10') { event.preventDefault(); this.state.menu >= 0 ? this.closeMenu() : this.openMenu(0); return; }
      if (event.altKey && ['п', 'в', 'м'].includes(key)) { event.preventDefault(); this.openMenu({ п: 0, в: 1, м: 2 }[key]); return; }
      if (event.altKey && ['1', '2', '3'].includes(key)) { event.preventDefault(); this.execute({ 1: 'navigator', 2: 'chat', 3: 'context' }[key]); return; }
      if (event.altKey && key === 'x') { event.preventDefault(); this.execute('exit'); return; }
      if (event.altKey && this.variant === 'b' && ['р', 'о', 'к'].includes(key)) { event.preventDefault(); this.selectTab({ р: 0, о: 1, к: 2 }[key]); return; }
      if (event.ctrlKey && key === 'k') { event.preventDefault(); this.execute('search'); return; }
      if (event.ctrlKey && key === 'u') { event.preventDefault(); this.execute('queue'); return; }
      if (event.ctrlKey && key === 'n') { event.preventDefault(); this.execute('new'); return; }
      if (event.ctrlKey && key === 't') { event.preventDefault(); this.execute('theme'); return; }
      if (event.ctrlKey && key === 'f') { event.preventDefault(); this.execute('filter'); return; }
      if (event.ctrlKey && event.key === 'F5') { event.preventDefault(); if (this.variant !== 'b') this.execute(this.variant === 'c' ? 'tile' : 'reset-split'); return; }
      if (event.ctrlKey && event.key === 'F6') { event.preventDefault(); if (this.variant !== 'b') this.execute('cascade'); return; }
      if (event.key === 'F5') { event.preventDefault(); if (this.variant !== 'b') this.execute('zoom'); return; }
      if (event.key === 'F6') { event.preventDefault(); if (this.variant !== 'b') this.execute(event.shiftKey ? 'prev-window' : 'next-window'); return; }
      if (event.key === 'F1') { event.preventDefault(); this.execute('help'); return; }
      if (event.key === 'Escape') {
        if (this.state.scenario === 'stream') { event.preventDefault(); this.execute('stop'); }
        else if (document.activeElement?.id === 'filterInput' && this.state.filter) { event.preventDefault(); this.execute('clear-filter'); }
        else if (document.activeElement?.id === 'composerInput' && $('#composerInput').value) { event.preventDefault(); $('#composerInput').value = ''; }
        return;
      }
      if (event.key === '?' && document.activeElement?.id === 'composerInput' && !$('#composerInput').value) { event.preventDefault(); this.execute('help'); return; }
      if (event.key === '/' && !event.ctrlKey && !event.altKey) {
        if (document.activeElement?.id === 'composerInput' && !$('#composerInput').value) { event.preventDefault(); this.execute('commands'); }
        else if (!['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)) { event.preventDefault(); this.execute('search'); }
        return;
      }
      if (event.ctrlKey && key === 'c') {
        const active = document.activeElement;
        const hasSelection = (active?.selectionStart ?? 0) !== (active?.selectionEnd ?? 0) || String(getSelection()).length > 0;
        if (!hasSelection) { event.preventDefault(); this.execute(this.state.scenario === 'stream' ? 'stop' : 'clear-filter'); }
      }
    }

    trapTab(event) {
      const dialog = $('.dialog-window', this.terminal);
      if (!dialog) return;
      const controls = $$('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), [tabindex="0"]', dialog).filter(node => node.getClientRects().length);
      if (!controls.length) return;
      const current = controls.indexOf(document.activeElement);
      const next = event.shiftKey ? (current <= 0 ? controls.length - 1 : current - 1) : (current + 1) % controls.length;
      event.preventDefault(); controls[next].focus();
    }

    onWheel(event) {
      const list = event.target.closest('[data-list-container]');
      if (list) {
        event.preventDefault();
        const kind = list.dataset.listContainer;
        const items = kind === 'projects' ? this.filteredProjects() : this.filteredChats();
        this.state.focused[kind] = clamp(this.state.focused[kind] + (event.deltaY > 0 ? 3 : -3), 0, Math.max(0, items.length - 1));
        this.renderList(kind);
      }
    }

    scrollBy(kind, direction) {
      if (kind === 'feed') { const feed = $('#feed'); feed.scrollTop += direction * Math.max(20, feed.clientHeight - 20); return; }
      const items = kind === 'projects' ? this.filteredProjects() : this.filteredChats();
      this.state.focused[kind] = clamp(this.state.focused[kind] + direction * this.pageSize(kind), 0, Math.max(0, items.length - 1));
      this.renderList(kind);
    }

    resizeSplit(delta) {
      const current = Number(document.body.style.getPropertyValue('--nav-w')) || 32;
      document.body.style.setProperty('--nav-w', clamp(current + delta, 20, 42));
      requestAnimationFrame(() => this.renderLists());
    }

    onPointerDown(event) {
      const splitter = event.target.closest('.splitter');
      if (splitter) {
        event.preventDefault(); splitter.setPointerCapture(event.pointerId);
        this.drag = { type: 'split', pointerId: event.pointerId, startX: event.clientX, startWidth: Number(document.body.style.getPropertyValue('--nav-w')) || 32, element: splitter };
        splitter.classList.add('is-dragging'); return;
      }
      if (this.variant !== 'c') return;
      const title = event.target.closest('[data-drag-title]');
      if (!title || event.target.closest('button')) return;
      const key = title.dataset.dragTitle;
      this.raiseWindow(key, false);
      if (document.body.dataset.cols === '50' || this.state.zoomed === key) return;
      event.preventDefault(); title.setPointerCapture(event.pointerId);
      const position = this.state.positions[key];
      this.drag = { type: 'window', key, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, x: position.x, y: position.y, element: title };
    }

    onPointerMove(event) {
      if (!this.drag || this.drag.pointerId !== event.pointerId) return;
      if (this.drag.type === 'split') {
        const next = this.drag.startWidth + Math.round((event.clientX - this.drag.startX) / this.cell.width);
        document.body.style.setProperty('--nav-w', clamp(next, 20, 42));
        this.renderLists();
      } else {
        const desktop = $('#desktop');
        const position = this.state.positions[this.drag.key];
        const maxX = Math.max(0, Math.floor(desktop.clientWidth / this.cell.width) - 8);
        const maxY = Math.max(0, Math.floor(desktop.clientHeight / 20) - 3);
        position.x = clamp(this.drag.x + Math.round((event.clientX - this.drag.startX) / this.cell.width), 0, maxX);
        position.y = clamp(this.drag.y + Math.round((event.clientY - this.drag.startY) / 20), 0, maxY);
        this.paintWindows();
      }
    }

    onPointerUp(event) {
      if (!this.drag || this.drag.pointerId !== event.pointerId) return;
      this.drag.element?.classList.remove('is-dragging');
      this.drag = null;
      this.renderLists();
    }
  }

  window.JVMockup = { mount: variant => new JVApp(variant) };
})();
