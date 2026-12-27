(() => {
  'use strict';

  const TOKEN = document.querySelector('meta[name="app-token"]')?.content || '';
  const SIDES = ['left', 'right'];
  const SIDE_LABEL = { left: '左侧', right: '右侧' };
  const MIN_PER_SIDE = 1;
  const MAX_PER_SIDE = 9;
  const DEFAULT_PER_SIDE = 4;
  const GRID_SHAPES = {
    1: [1, 1],
    2: [2, 1],
    3: [3, 1],
    4: [2, 2],
    5: [3, 2],
    6: [3, 2],
    7: [4, 2],
    8: [4, 2],
    9: [3, 3],
  };
  const TILE_ICON_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<rect x="3.5" y="4.5" width="17" height="15" rx="2"></rect>' +
    '<circle cx="8.5" cy="9.5" r="1.4"></circle>' +
    '<path d="m4.5 17 4.7-4.5 3.2 3 2.3-2.2 4.8 4.2"></path>' +
    '</svg>';

  const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

  const state = {
    left: null,
    right: null,
    pairs: [],
    index: 0,
    perSide: DEFAULT_PER_SIDE,
    renderSeq: 0,
    loadSeq: { left: 0, right: 0 },
    wheelAccum: 0,
    wheelLast: 0,
    wheelLockUntil: 0,
    pickBusy: { left: false, right: false },
    errors: { left: null, right: null },
    siblings: { left: null, right: null },
    siblingSeq: { left: 0, right: 0 },
    refreshing: false,
    settingsSeq: 0,
    toastTimer: null,
  };

  let els = null;
  let panes = null;

  function $(id) {
    return document.getElementById(id);
  }

  function pad2(value) {
    return String(value).padStart(2, '0');
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) {
      const value = bytes / 1024;
      return `${value.toFixed(value < 10 ? 1 : 0)} KB`;
    }
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  async function api(path, { method = 'GET', body } = {}) {
    const headers = { 'X-App-Token': TOKEN };
    const options = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetch(path, options);
    } catch (_) {
      throw new Error('无法连接本地服务，请重新启动工具');
    }
    let data = null;
    try {
      data = await response.json();
    } catch (_) {
      data = null;
    }
    if (!response.ok) {
      throw new Error(data?.error || `请求失败（${response.status}）`);
    }
    return data;
  }

  function init() {
    els = {
      leftPath: $('leftPath'),
      rightPath: $('rightPath'),
      leftLoad: $('leftLoad'),
      rightLoad: $('rightLoad'),
      leftPick: $('leftPick'),
      rightPick: $('rightPick'),
      leftCard: $('leftCard'),
      rightCard: $('rightCard'),
      leftFolderName: $('leftFolderName'),
      rightFolderName: $('rightFolderName'),
      leftMsg: $('leftMsg'),
      rightMsg: $('rightMsg'),
      swapBtn: $('swapBtn'),
      refreshBtn: $('refreshBtn'),
      exitBtn: $('exitBtn'),
      pairStatus: $('pairStatus'),
      pairStatusText: $('pairStatusText'),
      welcome: $('welcome'),
      compare: $('compare'),
      dock: $('dock'),
      prevBtn: $('prevBtn'),
      nextBtn: $('nextBtn'),
      pageCurrent: $('pageCurrent'),
      pageTotal: $('pageTotal'),
      pageSlider: $('pageSlider'),
      dockHint: $('dockHint'),
      countOptions: $('countOptions'),
      countBtns: Array.from(document.querySelectorAll('.count-btn')),
      demoBtn: $('demoBtn'),
      toast: $('toast'),
      exitOverlay: $('exitOverlay'),
    };

    for (const side of SIDES) {
      els[`${side}SiblingBtn`] = $(`${side}SiblingBtn`);
      els[`${side}SiblingMenu`] = $(`${side}SiblingMenu`);
      els[`${side}PrevFolder`] = $(`${side}PrevFolder`);
      els[`${side}NextFolder`] = $(`${side}NextFolder`);
    }

    panes = {};
    for (const side of SIDES) {
      const root = document.querySelector(`.pane[data-side="${side}"]`);
      panes[side] = {
        root,
        file: root.querySelector('[data-role="file"]'),
        meta: root.querySelector('[data-role="meta"]'),
        grid: root.querySelector('[data-role="grid"]'),
        loading: root.querySelector('[data-role="loading"]'),
      };
    }

    bindEvents();
    updateCountButtons();
    updateSummary();
    showWelcome();
    window.setTimeout(() => {
      if (!els.leftPath.value) els.leftPath.focus();
    }, 80);
    loadSettings();

    // 支持通过 URL 参数 ?left=<原图目录>&right=<译文目录>（或启动参数 --left/--right）预填并自动载入
    const urlParams = new URLSearchParams(window.location.search);
    const initLeft = urlParams.get('left') || '';
    const initRight = urlParams.get('right') || '';
    if (initLeft || initRight) {
      if (initLeft) els.leftPath.value = initLeft;
      if (initRight) els.rightPath.value = initRight;
      loadBoth(initLeft, initRight, { toastErrors: true });
    }
  }

  function bindEvents() {
    for (const side of SIDES) {
      const input = els[`${side}Path`];
      const loadBtn = els[`${side}Load`];
      const pickBtn = els[`${side}Pick`];

      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          loadFolder(side);
        }
      });

      input.addEventListener('paste', () => {
        window.setTimeout(() => {
          if (input.value.trim()) loadFolder(side);
        }, 30);
      });

      input.addEventListener('input', () => {
        closeAllMenus();
        updateSiblingControls(side);
      });

      loadBtn.addEventListener('click', () => loadFolder(side));
      pickBtn.addEventListener('click', () => chooseFolder(side));
      els[`${side}SiblingBtn`].addEventListener('click', (event) => {
        event.stopPropagation();
        toggleSiblingMenu(side);
      });
      els[`${side}PrevFolder`].addEventListener('click', () => stepSibling(side, -1));
      els[`${side}NextFolder`].addEventListener('click', () => stepSibling(side, 1));
    }

    document.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target || !target.closest('.path-field')) closeAllMenus();
    });

    els.swapBtn.addEventListener('click', swapSides);
    els.refreshBtn.addEventListener('click', refreshAll);
    els.exitBtn.addEventListener('click', exitApp);
    els.demoBtn.addEventListener('click', loadDemo);
    els.prevBtn.addEventListener('click', () => goToBatch(currentBatch() - 1, -1));
    els.nextBtn.addEventListener('click', () => goToBatch(currentBatch() + 1, 1));

    els.pageSlider.addEventListener('input', () => {
      const targetBatch = Number(els.pageSlider.value);
      const direction = Math.sign(targetBatch - currentBatch());
      goToBatch(targetBatch, direction);
    });

    for (const btn of els.countBtns) {
      btn.addEventListener('click', () => changePerSide(Number(btn.dataset.count)));
    }

    els.compare.addEventListener('wheel', onWheel, { passive: false });
    document.addEventListener('keydown', onKeyDown);
  }

  /* ---------- settings: pages per side ---------- */

  async function loadSettings() {
    const seq = ++state.settingsSeq;
    try {
      const data = await api('/api/settings');
      if (seq !== state.settingsSeq) return;
      const count = data?.per_side;
      if (
        Number.isInteger(count) &&
        count >= MIN_PER_SIDE &&
        count <= MAX_PER_SIDE &&
        count !== state.perSide
      ) {
        applyPerSide(count, { persist: false, animate: false });
      } else {
        updateCountButtons();
      }
    } catch (_) {
      updateCountButtons();
    }
  }

  function updateCountButtons() {
    for (const btn of els.countBtns) {
      const value = Number(btn.dataset.count);
      const active = value === state.perSide;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
  }

  function applyPerSide(
    count,
    { persist = false, animate = false, direction = 0, render = true } = {}
  ) {
    const next = Number(count);
    if (!Number.isInteger(next) || next < MIN_PER_SIDE || next > MAX_PER_SIDE) return;
    const changed = next !== state.perSide;
    if (!changed) {
      updateCountButtons();
      return;
    }

    const previousStart = state.index;
    state.perSide = next;

    if (state.pairs.length) {
      const lastBatchStart = Math.floor((state.pairs.length - 1) / next) * next;
      state.index = Math.min(Math.floor(previousStart / next) * next, lastBatchStart);
    } else {
      state.index = 0;
    }

    updateCountButtons();

    if (state.pairs.length && render) {
      updateDock();
      renderBatch(direction, { animate });
    }
    if (persist) savePerSide(next);
  }

  function changePerSide(count) {
    if (!Number.isInteger(count) || count < MIN_PER_SIDE || count > MAX_PER_SIDE) return;
    if (count === state.perSide) return;
    applyPerSide(count, { persist: true, animate: false });
  }

  async function savePerSide(count) {
    const seq = ++state.settingsSeq;
    try {
      await api('/api/settings', { method: 'POST', body: { per_side: count } });
    } catch (_) {
      if (seq === state.settingsSeq) {
        showToast('每侧页数已切换，但未能保存到本机设置', 'warning');
      }
    }
  }

  /* ---------- sibling folders: dropdown & up/down ---------- */

  function cleanInputPath(raw) {
    return String(raw || '').trim().replace(/^["']|["']$/g, '');
  }

  function samePath(a, b) {
    if (!a || !b) return false;
    return a === b || a.toLowerCase() === b.toLowerCase();
  }

  function isCardLoading(side) {
    return els[`${side}Card`].classList.contains('is-loading');
  }

  function siblingMatchesInput(side) {
    const siblings = state.siblings[side];
    if (!siblings) return false;
    return samePath(siblings.current, cleanInputPath(els[`${side}Path`].value));
  }

  function setSiblings(side, siblings) {
    state.siblings[side] =
      siblings && Array.isArray(siblings.folders) && siblings.folders.length
        ? siblings
        : null;
    renderSiblingMenu(side);
    updateSiblingControls(side);
  }

  function closeAllMenus() {
    for (const side of SIDES) {
      els[`${side}SiblingMenu`].hidden = true;
      els[`${side}SiblingBtn`].setAttribute('aria-expanded', 'false');
    }
  }

  function updateSiblingControls(side) {
    const menuBtn = els[`${side}SiblingBtn`];
    const prevBtn = els[`${side}PrevFolder`];
    const nextBtn = els[`${side}NextFolder`];
    const siblings = state.siblings[side];
    const loading = isCardLoading(side);
    const matches = siblingMatchesInput(side);
    const folders = siblings?.folders || [];
    const index = matches ? siblings.index : -1;

    menuBtn.disabled = loading;
    prevBtn.disabled = loading || !matches || index <= 0;
    nextBtn.disabled = loading || !matches || index >= folders.length - 1;
    menuBtn.title =
      matches && folders.length
        ? `选择同级文件夹（共 ${folders.length} 个）`
        : '选择同级文件夹';
    menuBtn.setAttribute('aria-label', `选择${SIDE_LABEL[side]}同级文件夹`);

    if (matches && index > 0) {
      const name = folders[index - 1].name;
      prevBtn.title = `上一个同级文件夹：${name}`;
      prevBtn.setAttribute('aria-label', `${SIDE_LABEL[side]}上一个同级文件夹：${name}`);
    } else {
      prevBtn.title = '已是第一个同级文件夹';
      prevBtn.setAttribute('aria-label', `${SIDE_LABEL[side]}已是第一个同级文件夹`);
    }

    if (matches && index < folders.length - 1) {
      const name = folders[index + 1].name;
      nextBtn.title = `下一个同级文件夹：${name}`;
      nextBtn.setAttribute('aria-label', `${SIDE_LABEL[side]}下一个同级文件夹：${name}`);
    } else {
      nextBtn.title = '已是最后一个同级文件夹';
      nextBtn.setAttribute('aria-label', `${SIDE_LABEL[side]}已是最后一个同级文件夹`);
    }
  }

  function renderSiblingMenu(side) {
    const menu = els[`${side}SiblingMenu`];
    const siblings = state.siblings[side];
    const fragment = document.createDocumentFragment();

    if (siblings) {
      const head = document.createElement('div');
      head.className = 'sibling-menu-head';
      head.textContent = `同级文件夹 · ${siblings.parent}`;
      head.title = siblings.parent;
      fragment.appendChild(head);

      siblings.folders.forEach((folder, index) => {
        const option = document.createElement('button');
        option.type = 'button';
        option.className = 'sibling-option';
        const current = index === siblings.index;
        if (current) option.classList.add('is-current');
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', String(current));
        option.title = folder.path;

        const name = document.createElement('span');
        name.className = 'sibling-option-name';
        name.textContent = folder.name;
        const check = document.createElement('span');
        check.className = 'sibling-option-check';
        check.textContent = current ? '✓' : '';
        option.append(name, check);

        option.addEventListener('click', () => {
          closeAllMenus();
          if (index !== siblings.index) switchSibling(side, index);
        });
        fragment.appendChild(option);
      });
    }

    menu.replaceChildren(fragment);
    menu.hidden = true;
    els[`${side}SiblingBtn`].setAttribute('aria-expanded', 'false');
  }

  function focusSiblingOption(side, mode = 'current') {
    const options = Array.from(
      els[`${side}SiblingMenu`].querySelectorAll('.sibling-option')
    );
    if (!options.length) return;
    let target = options.findIndex((item) => item.classList.contains('is-current'));
    if (mode === 'first') target = 0;
    if (mode === 'last') target = options.length - 1;
    if (target < 0) target = 0;
    options[target].focus();
  }

  function moveSiblingFocus(side, delta) {
    const options = Array.from(
      els[`${side}SiblingMenu`].querySelectorAll('.sibling-option')
    );
    if (!options.length) return;
    const current = options.indexOf(document.activeElement);
    const next =
      current < 0
        ? delta > 0
          ? 0
          : options.length - 1
        : (current + delta + options.length) % options.length;
    options[next].focus();
  }

  async function toggleSiblingMenu(side) {
    const menu = els[`${side}SiblingMenu`];
    const wasOpen = !menu.hidden;
    closeAllMenus();
    if (wasOpen) return;

    const raw = els[`${side}Path`].value.trim();
    if (!raw) {
      showToast('请先输入或选择当前文件夹路径', 'warning');
      return;
    }

    const cached = state.siblings[side];
    if (cached && samePath(cached.current, cleanInputPath(raw))) {
      renderSiblingMenu(side);
      menu.hidden = false;
      els[`${side}SiblingBtn`].setAttribute('aria-expanded', 'true');
      focusSiblingOption(side, 'current');
      return;
    }

    const seq = ++state.siblingSeq[side];
    els[`${side}SiblingBtn`].disabled = true;
    try {
      const data = await api('/api/siblings', { method: 'POST', body: { path: raw } });
      if (seq !== state.siblingSeq[side]) return;
      els[`${side}Path`].value = data.current;
      setSiblings(side, data);
      renderSiblingMenu(side);
      menu.hidden = false;
      els[`${side}SiblingBtn`].setAttribute('aria-expanded', 'true');
      focusSiblingOption(side, 'current');
    } catch (error) {
      if (seq === state.siblingSeq[side]) {
        showToast(error.message || '读取同级文件夹失败', 'error');
      }
    } finally {
      if (seq === state.siblingSeq[side]) {
        els[`${side}SiblingBtn`].disabled = false;
        updateSiblingControls(side);
      }
    }
  }

  function switchSibling(side, index) {
    const siblings = state.siblings[side];
    const folder = siblings?.folders?.[index];
    if (!folder) return;
    els[`${side}Path`].value = folder.path;
    closeAllMenus();
    loadFolder(side, { force: true });
  }

  function stepSibling(side, delta) {
    const siblings = state.siblings[side];
    if (!siblings || !siblingMatchesInput(side)) return;
    const target = siblings.index + delta;
    if (target < 0 || target >= siblings.folders.length) return;
    switchSibling(side, target);
  }

  /* ---------- folder loading ---------- */

  async function loadFolder(side, { force = false } = {}) {
    const input = els[`${side}Path`];
    const raw = input.value.trim();

    if (!raw) {
      state.loadSeq[side] += 1;
      state[side] = null;
      setCardIdle(side);
      rebuildPairs();
      return false;
    }

    const existing = state[side];
    const stripped = raw.replace(/^["']|["']$/g, '');
    if (
      !force &&
      existing &&
      (existing.path === stripped || existing.path.toLowerCase() === stripped.toLowerCase())
    ) {
      return true;
    }

    const seq = ++state.loadSeq[side];
    setCardLoading(side);

    try {
      const data = await api('/api/scan', { method: 'POST', body: { path: raw } });
      if (seq !== state.loadSeq[side]) return false;
      state[side] = data;
      input.value = data.path;
      setCardSuccess(side, data);
      const summary = rebuildPairs({ preserveKey: false });
      warnIfNoCommon(summary);
      return true;
    } catch (error) {
      if (seq !== state.loadSeq[side]) return false;
      state[side] = null;
      setCardError(side, error.message || '读取文件夹失败');
      rebuildPairs({ preserveKey: false });
      return false;
    }
  }

  async function loadBoth(
    rawLeft,
    rawRight,
    { preserveKey = false, successMessage = '', toastErrors = true } = {}
  ) {
    const raw = { left: (rawLeft || '').trim(), right: (rawRight || '').trim() };
    const seqs = {};

    for (const side of SIDES) {
      seqs[side] = ++state.loadSeq[side];
      if (raw[side]) {
        setCardLoading(side);
      } else {
        state[side] = null;
        setCardIdle(side);
      }
    }

    const results = await Promise.allSettled(
      SIDES.map(async (side) => {
        if (!raw[side]) return null;
        return api('/api/scan', { method: 'POST', body: { path: raw[side] } });
      })
    );

    const errors = [];
    results.forEach((result, index) => {
      const side = SIDES[index];
      if (seqs[side] !== state.loadSeq[side]) return;
      if (result.status === 'fulfilled') {
        if (!result.value) return;
        const data = result.value;
        state[side] = data;
        els[`${side}Path`].value = data.path;
        setCardSuccess(side, data);
      } else {
        const message = result.reason?.message || '读取文件夹失败';
        state[side] = null;
        setCardError(side, message);
        errors.push(`${SIDE_LABEL[side]}：${message}`);
      }
    });

    const summary = rebuildPairs({ preserveKey });
    warnIfNoCommon(summary);

    if (errors.length && toastErrors) {
      showToast(errors.join('；'), 'error');
    } else if (!errors.length && successMessage) {
      showToast(successMessage);
    }
    return errors.length === 0;
  }

  function warnIfNoCommon(summary) {
    if (
      summary &&
      state.left &&
      state.right &&
      summary.total > 0 &&
      summary.common === 0
    ) {
      showToast('两个文件夹里没有同名图片，请检查文件名', 'warning');
    }
  }

  async function chooseFolder(side) {
    if (state.pickBusy[side]) return;
    const pickBtn = els[`${side}Pick`];
    state.pickBusy[side] = true;
    pickBtn.disabled = true;

    const initial = (state[side]?.path || els[`${side}Path`].value || '').trim();
    try {
      const result = await api('/api/pick-folder', {
        method: 'POST',
        body: { initial },
      });
      if (result.path) {
        els[`${side}Path`].value = result.path;
        await loadFolder(side, { force: true });
      }
    } catch (error) {
      showToast(error.message || '无法打开文件夹选择窗口', 'error');
    } finally {
      state.pickBusy[side] = false;
      pickBtn.disabled = false;
    }
  }

  function swapSides() {
    const leftValue = els.leftPath.value;
    els.leftPath.value = els.rightPath.value;
    els.rightPath.value = leftValue;

    [state.left, state.right] = [state.right, state.left];
    [state.errors.left, state.errors.right] = [state.errors.right, state.errors.left];
    state.loadSeq.left += 1;
    state.loadSeq.right += 1;
    closeAllMenus();

    for (const side of SIDES) {
      if (state[side]) setCardSuccess(side, state[side]);
      else if (state.errors[side]) setCardError(side, state.errors[side]);
      else setCardIdle(side);
    }

    if (state.pairs.length || state.left || state.right) {
      rebuildPairs({ preserveKey: true });
    }
    if (
      els.leftPath.value.trim() ||
      els.rightPath.value.trim() ||
      state.pairs.length
    ) {
      showToast('已交换左右两侧');
    }
  }

  async function refreshAll() {
    if (state.refreshing) return;
    const leftRaw = state.left?.path || els.leftPath.value.trim();
    const rightRaw = state.right?.path || els.rightPath.value.trim();
    if (!leftRaw && !rightRaw) {
      showToast('还没有可刷新的文件夹', 'warning');
      return;
    }

    state.refreshing = true;
    els.refreshBtn.disabled = true;
    try {
      await loadBoth(leftRaw, rightRaw, {
        preserveKey: true,
        successMessage: '已重新读取文件夹',
        toastErrors: true,
      });
    } finally {
      state.refreshing = false;
      els.refreshBtn.disabled = false;
    }
  }

  async function loadDemo() {
    els.demoBtn.disabled = true;
    try {
      const demo = await api('/api/demo');
      els.leftPath.value = demo.left;
      els.rightPath.value = demo.right;
      const ok = await loadBoth(demo.left, demo.right, {
        preserveKey: false,
        toastErrors: true,
      });
      if (ok) showToast(`已载入示例图集，共 ${state.pairs.length} 组图片`);
    } catch (error) {
      showToast(error.message || '示例图集载入失败', 'error');
    } finally {
      els.demoBtn.disabled = false;
    }
  }

  /* ---------- card states ---------- */

  function setCardClass(side, className) {
    const card = els[`${side}Card`];
    card.classList.remove('is-loaded', 'is-error', 'is-loading');
    if (className) card.classList.add(`is-${className}`);
  }

  function setCardIdle(side) {
    state.errors[side] = null;
    setCardClass(side, '');
    els[`${side}FolderName`].textContent = '未导入';
    els[`${side}FolderName`].title = '';
    els[`${side}Msg`].textContent = '等待选择文件夹';
    els[`${side}Msg`].title = '';
    els[`${side}Path`].title = '';
    els[`${side}Path`].removeAttribute('aria-invalid');
    setSiblings(side, null);
  }

  function setCardLoading(side) {
    state.errors[side] = null;
    setCardClass(side, 'loading');
    els[`${side}FolderName`].textContent = '读取中…';
    els[`${side}FolderName`].title = '';
    els[`${side}Msg`].textContent = '正在读取文件夹…';
    els[`${side}Msg`].title = '';
    els[`${side}Path`].title = '';
    els[`${side}Path`].removeAttribute('aria-invalid');
    updateSiblingControls(side);
  }

  function setCardSuccess(side, data) {
    state.errors[side] = null;
    setCardClass(side, 'loaded');
    els[`${side}FolderName`].textContent = data.name || '已导入';
    els[`${side}FolderName`].title = data.path;
    const warnings = Array.isArray(data.warnings) ? data.warnings : [];
    let message = `已读取 ${data.count} 张图片`;
    if (warnings.length) {
      message += ` · ${warnings.length} 个重名文件已忽略`;
    }
    els[`${side}Msg`].textContent = message;
    els[`${side}Msg`].title = warnings.length ? warnings.join('\n') : data.path;
    els[`${side}Path`].title = data.path;
    els[`${side}Path`].removeAttribute('aria-invalid');
    setSiblings(side, data.siblings || null);
  }

  function setCardError(side, message) {
    state.errors[side] = message;
    setCardClass(side, 'error');
    els[`${side}FolderName`].textContent = '读取失败';
    els[`${side}FolderName`].title = message;
    els[`${side}Msg`].textContent = message;
    els[`${side}Msg`].title = message;
    els[`${side}Path`].title = message;
    els[`${side}Path`].setAttribute('aria-invalid', 'true');
    setSiblings(side, null);
  }

  /* ---------- pairing & summary ---------- */

  function rebuildPairs({ preserveKey = false } = {}) {
    const previousKey = state.pairs[state.index]?.key ?? null;
    const map = new Map();

    for (const file of state.left?.files || []) {
      map.set(file.key, { key: file.key, left: file, right: null });
    }
    for (const file of state.right?.files || []) {
      const existing = map.get(file.key);
      if (existing) existing.right = file;
      else map.set(file.key, { key: file.key, left: null, right: file });
    }

    const pairs = Array.from(map.values()).sort(
      (a, b) => collator.compare(a.key, b.key) || a.key.localeCompare(b.key)
    );
    const common = pairs.reduce(
      (count, pair) => count + (pair.left && pair.right ? 1 : 0),
      0
    );
    const summary = {
      total: pairs.length,
      common,
      missing: pairs.length - common,
    };

    state.pairs = pairs;

    if (!pairs.length) {
      state.index = 0;
      updateSummary();
      showWelcome();
      return summary;
    }

    let anchorIndex = 0;
    if (preserveKey && previousKey !== null) {
      const found = pairs.findIndex((pair) => pair.key === previousKey);
      anchorIndex = found >= 0 ? found : Math.min(state.index, pairs.length - 1);
    }
    const lastBatchStart = Math.floor((pairs.length - 1) / state.perSide) * state.perSide;
    state.index = Math.min(
      Math.floor(anchorIndex / state.perSide) * state.perSide,
      lastBatchStart
    );

    updateSummary();
    showCompare();
    updateDock();
    renderBatch(0, { animate: false });
    return summary;
  }

  function updateSummary() {
    const { left, right } = state;
    let text = '等待导入';
    let tone = 'idle';

    if (left || right) {
      if (!left) {
        if (state.errors.left) {
          text = `左侧读取失败 · 右侧 ${right.count} 张`;
          tone = 'warn';
        } else {
          text = `右侧 ${right.count} 张 · 等待左侧`;
          tone = 'idle';
        }
      } else if (!right) {
        if (state.errors.right) {
          text = `左侧 ${left.count} 张 · 右侧读取失败`;
          tone = 'warn';
        } else {
          text = `左侧 ${left.count} 张 · 等待右侧`;
          tone = 'idle';
        }
      } else {
        const total = state.pairs.length;
        const common = state.pairs.reduce(
          (count, pair) => count + (pair.left && pair.right ? 1 : 0),
          0
        );
        const missing = total - common;
        if (missing === 0 && total > 0) {
          text = `${common} 组已配对`;
          tone = 'ok';
        } else if (common === 0) {
          text = `没有同名图片 · 共 ${total} 张`;
          tone = 'warn';
        } else {
          text = `共同 ${common} 组 · 缺图 ${missing} 组`;
          tone = 'warn';
        }
      }
    }

    els.pairStatus.dataset.tone = tone;
    els.pairStatusText.textContent = text;
  }

  /* ---------- batch viewer ---------- */

  function showWelcome() {
    state.renderSeq += 1;
    els.welcome.hidden = false;
    els.compare.hidden = true;
    els.dock.hidden = true;
  }

  function showCompare() {
    els.welcome.hidden = true;
    els.compare.hidden = false;
    els.dock.hidden = false;
  }

  function currentBatch() {
    return Math.floor(state.index / state.perSide);
  }

  function getBatchCount() {
    return Math.max(1, Math.ceil(state.pairs.length / state.perSide));
  }

  function updateDock() {
    const total = state.pairs.length;
    const per = state.perSide;
    const batchCount = getBatchCount();
    const batch = Math.min(batchCount - 1, currentBatch());
    const startNo = state.index + 1;
    const endNo = Math.min(state.index + per, total);

    els.pageCurrent.textContent =
      startNo === endNo ? pad2(startNo) : `${pad2(startNo)}–${pad2(endNo)}`;
    els.pageTotal.textContent = pad2(total);
    els.pageSlider.max = String(Math.max(0, batchCount - 1));
    els.pageSlider.value = String(batch);
    els.pageSlider.disabled = batchCount <= 1;

    const progress = batchCount <= 1 ? 100 : (batch / (batchCount - 1)) * 100;
    els.pageSlider.style.setProperty('--progress', `${progress}%`);
    els.prevBtn.disabled = batch <= 0;
    els.nextBtn.disabled = batch >= batchCount - 1;
    els.dockHint.textContent = `第 ${batch + 1} / ${batchCount} 批 · 滚轮 / ↑ ↓ 切换下一批`;
  }

  function goToBatch(target, direction = 0) {
    if (!state.pairs.length) return false;
    const batchCount = getBatchCount();
    const nextBatch = Math.max(0, Math.min(batchCount - 1, target));
    const nextIndex = nextBatch * state.perSide;
    if (nextIndex === state.index) return false;
    state.index = nextIndex;
    updateDock();
    renderBatch(direction, { animate: true });
    return true;
  }

  function preloadImage(url) {
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer) window.clearTimeout(timer);
        resolve(result);
      };
      const image = new Image();
      image.decoding = 'async';
      image.onload = () =>
        finish({
          ok: true,
          width: image.naturalWidth,
          height: image.naturalHeight,
        });
      image.onerror = () => finish({ ok: false });
      timer = window.setTimeout(() => finish({ ok: false }), 15000);
      image.src = url;
    });
  }

  async function renderBatch(direction = 0, { animate = true } = {}) {
    if (!state.pairs.length) return;
    const seq = ++state.renderSeq;
    const per = state.perSide;
    const slots = [];
    const tasks = [];
    const hasImages = { left: false, right: false };

    for (let slot = 0; slot < per; slot += 1) {
      const pair = state.pairs[state.index + slot] || null;
      const item = { slot, pair, results: {} };
      slots.push(item);
      if (!pair) continue;

      for (const side of SIDES) {
        const file = pair[side];
        if (!file) {
          item.results[side] = { status: 'missing', file: null };
          continue;
        }
        hasImages[side] = true;
        tasks.push(
          preloadImage(file.url).then((loaded) => {
            item.results[side] = {
              status: loaded.ok ? 'ok' : 'error',
              file,
              ...loaded,
            };
          })
        );
      }
    }

    for (const side of SIDES) {
      setPaneLoading(side, hasImages[side]);
    }

    await Promise.all(tasks);
    if (seq !== state.renderSeq) return;

    for (const side of SIDES) {
      setPaneLoading(side, false);
    }
    commitBatch(slots, { animate, direction });
    preloadNextBatch();
  }

  function setPaneLoading(side, loading) {
    panes[side].loading.hidden = !loading;
  }

  function createTileState(kind, title, note) {
    const box = document.createElement('div');
    box.className = 'tile-state';
    const icon = document.createElement('div');
    icon.className = 'tile-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = TILE_ICON_SVG;
    const titleEl = document.createElement('div');
    titleEl.className = 'tile-title';
    titleEl.textContent = title;
    const noteEl = document.createElement('div');
    noteEl.className = 'tile-note';
    noteEl.textContent = note;
    box.append(icon, titleEl, noteEl);
    return box;
  }

  function createTile(item, side, pageNo) {
    const tile = document.createElement('div');
    tile.className = 'page-tile';
    tile.dataset.page = String(pageNo);

    const media = document.createElement('div');
    media.className = 'tile-media';
    const caption = document.createElement('div');
    caption.className = 'tile-caption';
    const capIndex = document.createElement('span');
    capIndex.className = 'tile-index';
    const capName = document.createElement('span');
    capName.className = 'tile-name';
    caption.append(capIndex, capName);

    if (!item.pair) {
      tile.classList.add('is-empty');
      capIndex.textContent = '—';
      const mark = document.createElement('span');
      mark.textContent = '—';
      media.appendChild(mark);
      tile.append(media, caption);
      tile.setAttribute('aria-hidden', 'true');
      return tile;
    }

    const pair = item.pair;
    const file = pair[side];
    const otherSide = side === 'left' ? 'right' : 'left';
    const otherFile = pair[otherSide];
    const result = item.results[side];
    capIndex.textContent = pad2(pageNo);

    if (!file) {
      tile.classList.add('is-missing');
      media.appendChild(
        createTileState('missing', `缺少“${pair.key}”`, `${SIDE_LABEL[side]}无同名图`)
      );
      capName.textContent = '无同名文件';
      tile.title = `第 ${pageNo} 页 · ${SIDE_LABEL[side]}缺少“${pair.key}”`;
      tile.append(media, caption);
      return tile;
    }

    if (!result || result.status !== 'ok') {
      tile.classList.add('is-error');
      media.appendChild(createTileState('error', '图片读取失败', file.name));
      capName.textContent = file.name;
      tile.title = `第 ${pageNo} 页 · ${file.name} 读取失败`;
      tile.append(media, caption);
      return tile;
    }

    const image = document.createElement('img');
    image.src = file.url;
    image.alt = `${SIDE_LABEL[side]}第 ${pageNo} 页：${file.name}`;
    image.draggable = false;
    media.appendChild(image);
    capName.textContent = file.name;

    const exclusive = !otherFile;
    if (exclusive) {
      tile.classList.add('is-exclusive');
      const badge = document.createElement('span');
      badge.className = 'tile-badge';
      badge.textContent = `仅${SIDE_LABEL[side]}有图`;
      media.appendChild(badge);
    }

    tile.title =
      `第 ${pageNo} 页 · ${file.name} · ${result.width} × ${result.height} · ${formatBytes(file.size)}` +
      (exclusive ? ` · 仅${SIDE_LABEL[side]}有图` : '');
    tile.append(media, caption);
    return tile;
  }

  function updatePaneHeader(side, slots, { firstNo, lastNo, per }) {
    const pane = panes[side];
    if (per === 1) {
      const item = slots[0];
      const file = item?.pair?.[side];
      const result = item?.results?.[side];
      if (!file) {
        pane.file.textContent = '—';
        pane.file.title = '';
        pane.meta.textContent = '无同名文件';
      } else if (result?.status === 'ok') {
        pane.file.textContent = file.name;
        pane.file.title = file.name;
        pane.meta.textContent = `${result.width} × ${result.height} · ${formatBytes(file.size)}`;
      } else {
        pane.file.textContent = file.name;
        pane.file.title = file.name;
        pane.meta.textContent = '读取失败';
      }
      return;
    }

    pane.file.textContent =
      firstNo === lastNo ? `第 ${firstNo} 张` : `第 ${firstNo}–${lastNo} 张`;
    pane.file.title = '';
    pane.meta.textContent = `每侧 ${per} 张`;
  }

  function commitBatch(slots, { animate = true, direction = 0 } = {}) {
    const per = state.perSide;
    const [cols, rows] = GRID_SHAPES[per] || [1, 1];
    const total = state.pairs.length;
    const firstNo = state.index + 1;
    const lastNo = Math.min(state.index + per, total);

    for (const side of SIDES) {
      const pane = panes[side];
      const grid = pane.grid;
      grid.dataset.count = String(per);
      grid.classList.toggle('single', per === 1);
      grid.style.setProperty('--cols', String(cols));
      grid.style.setProperty('--rows', String(rows));

      const fragment = document.createDocumentFragment();
      slots.forEach((item, slot) => {
        fragment.appendChild(createTile(item, side, state.index + slot + 1));
      });
      grid.replaceChildren(fragment);
      updatePaneHeader(side, slots, { firstNo, lastNo, per });
      if (animate) animateGrid(grid, direction);
    }
  }

  function animateGrid(grid, direction) {
    if (!direction || typeof grid.animate !== 'function') return;
    if (
      window.matchMedia &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      return;
    }
    const offset = direction > 0 ? 24 : -24;
    grid.animate(
      [
        { transform: `translateX(${offset}px)`, opacity: 0.25 },
        { transform: 'translateX(0)', opacity: 1 },
      ],
      { duration: 180, easing: 'cubic-bezier(0.2, 0.75, 0.25, 1)' }
    );
  }

  function preloadNextBatch() {
    const nextStart = state.index + state.perSide;
    if (nextStart >= state.pairs.length) return;
    const end = Math.min(nextStart + state.perSide, state.pairs.length);
    for (let i = nextStart; i < end; i += 1) {
      const pair = state.pairs[i];
      for (const side of SIDES) {
        if (!pair[side]) continue;
        const image = new Image();
        image.src = pair[side].url;
      }
    }
  }

  /* ---------- wheel & keyboard ---------- */

  function onWheel(event) {
    if (!state.pairs.length) return;
    if (event.ctrlKey) return;
    if (Math.abs(event.deltaY) < Math.abs(event.deltaX)) return;

    event.preventDefault();
    const now = performance.now();
    if (now < state.wheelLockUntil) return;
    if (now - state.wheelLast > 180) state.wheelAccum = 0;
    state.wheelLast = now;

    const mode = event.deltaMode;
    const scaled = event.deltaY * (mode === 2 ? 100 : 1);
    state.wheelAccum += scaled;
    const threshold = mode === 1 ? 1 : 36;

    if (Math.abs(state.wheelAccum) >= threshold) {
      const direction = state.wheelAccum > 0 ? 1 : -1;
      state.wheelAccum = 0;
      state.wheelLockUntil = now + 260;
      goToBatch(currentBatch() + direction, direction);
    }
  }

  function onKeyDown(event) {
    if (event.key === 'F5') {
      event.preventDefault();
      closeAllMenus();
      refreshAll();
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;

    const openSide = SIDES.find(
      (side) => !els[`${side}SiblingMenu`].hidden
    );
    if (openSide) {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeAllMenus();
        els[`${openSide}SiblingBtn`].focus();
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        moveSiblingFocus(openSide, 1);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        moveSiblingFocus(openSide, -1);
        return;
      }
      if (event.key === 'Home') {
        event.preventDefault();
        focusSiblingOption(openSide, 'first');
        return;
      }
      if (event.key === 'End') {
        event.preventDefault();
        focusSiblingOption(openSide, 'last');
        return;
      }
      if (event.key === 'Enter' || event.key === ' ') return;
      if (
        ['ArrowLeft', 'ArrowRight', 'PageDown', 'PageUp'].includes(event.key)
      ) {
        return;
      }
    }

    const target = event.target instanceof Element ? event.target : null;
    const isTyping = Boolean(
      target &&
        (target.matches('input[type="text"], textarea') ||
          target.isContentEditable)
    );
    if (isTyping) return;
    if (!state.pairs.length) return;

    const isButtonLike = Boolean(target && target.closest('button, a, input, select'));
    if (event.key === ' ' && isButtonLike) return;

    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowRight':
      case 'PageDown':
      case ' ':
        event.preventDefault();
        goToBatch(currentBatch() + 1, 1);
        break;
      case 'ArrowUp':
      case 'ArrowLeft':
      case 'PageUp':
        event.preventDefault();
        goToBatch(currentBatch() - 1, -1);
        break;
      case 'Home':
        event.preventDefault();
        goToBatch(0, -1);
        break;
      case 'End':
        event.preventDefault();
        goToBatch(getBatchCount() - 1, 1);
        break;
      default:
        break;
    }
  }

  /* ---------- toast & exit ---------- */

  function showToast(message, kind = 'info') {
    els.toast.textContent = message;
    els.toast.dataset.kind = kind;
    els.toast.classList.add('is-visible');
    window.clearTimeout(state.toastTimer);
    state.toastTimer = window.setTimeout(() => {
      els.toast.classList.remove('is-visible');
    }, 2800);
  }

  async function exitApp() {
    els.exitBtn.disabled = true;
    try {
      await api('/api/shutdown', { method: 'POST', body: {} });
    } catch (_) {
      // 服务可能已经退出，直接显示退出提示。
    }
    els.exitOverlay.hidden = false;
    window.setTimeout(() => {
      try {
        window.close();
      } catch (_) {
        // 浏览器不允许脚本关闭窗口时，保留退出提示即可。
      }
    }, 80);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
