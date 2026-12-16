/**
 * 控制面板的前端逻辑。
 *
 * 同一份代码跑在两个壳子里：
 *   - 浏览器（npm run web）：window.oc 由 web/web-client.js 用 fetch 实现
 *   - Electron（npm run desktop）：window.oc 由 preload 用 IPC 实现
 *
 * 这里没有任何 Node 能力，也拿不到密钥，只能通过 window.oc 那组方法干活。
 */

const byId = (id) => document.getElementById(id);

let snapshot = { models: [], hiddenModels: [], blockedModels: [], phase: 'starting', progress: null };
/** 方案切换进行中：两个按钮都先禁用，免得连点 */
let switchingMode = false;
let probingAll = false;
let restarting = false;
let openRowId = null;
const testingIds = new Set();
const blockingIds = new Set();
const contextWindowDrafts = new Map();
// 原生下拉框展开期间暂停重建模型列表，否则轮询快照会把菜单直接销毁
let openContextSelectModelId = null;
let openContextSelectTimer = null;
let pendingListRender = false;
let hiddenExpanded = false;
let opencodeInstallPromptShown = false;
let opencodeWarningDismissed = false;
let lastOpencodeInstalled = null;
let lastOpencodeExternalRunning = null;
let checkingOpencode = false;
// 目标勾选区：当前展开的是哪个目标、勾了哪些模型（轮询重画时要保住）
let openTargetPickerId = null;
const targetPickerDraft = new Map();
const actionVersions = new Map();
const noticeErrors = new Map();
let noticeSequence = 0;
let transientNotice = null;
let currentNoticeScope = null;
let latestStateRequest = 0;
let stateRevision = 0;
let webDisconnected = false;
let expectedWebStop = false;

/* ------------------------------------------------------------------ */
/* 极小的 DOM 工具                                                     */
/* ------------------------------------------------------------------ */

/** 建一个元素，顺手设好类名和文本 */
function h(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className || '';
  if (arguments.length > 2 && text !== undefined) node.textContent = text;
  return node;
}

const NS = 'http://www.w3.org/2000/svg';

/** 画一个小图标：只支持本项目用到的那几个形状 */
function glyph(name) {
  const svg = document.createElementNS(NS, 'svg');
  for (const [key, value] of Object.entries({
    viewBox: '0 0 20 20',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.6',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  })) {
    svg.setAttribute(key, value);
  }

  const shapes = {
    // 展开箭头
    chevron: ['M8 5l5 5-5 5'],
    // 单条重测：一个回旋箭头
    again: ['M16 10a6 6 0 1 1-1.8-4.3', 'M16 3v4h-4'],
    // 复制：两个叠着的圆角方块
    copy: [
      'M8 7.5h5.5A1.5 1.5 0 0 1 15 9v5.5a1.5 1.5 0 0 1-1.5 1.5H8A1.5 1.5 0 0 1 6.5 14.5V9A1.5 1.5 0 0 1 8 7.5z',
      'M11 7.5V5A1.5 1.5 0 0 0 9.5 3.5H5A1.5 1.5 0 0 0 3.5 5v4.5A1.5 1.5 0 0 0 5 11h1.5',
    ],
    // 空状态：一艘小船的轮廓
    boat: ['M3 12h14l-2.5 4.5h-9z', 'M6 12V6.5h8V12', 'M10 6.5V3.5'],
  };

  for (const d of shapes[name] ?? []) {
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}

/* ------------------------------------------------------------------ */
/* 文案                                                                */
/* ------------------------------------------------------------------ */

function verdictKey(model) {
  if (model.verdict === 'tool') return 'ok';
  if (model.verdict === 'chat') return 'chat';
  if (model.verdict === 'failed') return 'fail';
  return 'wait';
}

function verdictText(model) {
  switch (verdictKey(model)) {
    case 'ok':
      return '可用';
    case 'chat':
      return '只能聊天';
    case 'fail':
      return '不可用';
    default:
      return '待检测';
  }
}

const usable = (model) => model.verdict === 'tool' || model.verdict === 'chat';

function isServiceReadySnapshot(next = snapshot) {
  if (!next || typeof next !== 'object') return false;
  return next.phase === 'ready' && !next.error && !next.errorCode && next.upstream?.ready !== false;
}

function isUpstreamNotReadyMessage(message) {
  const text = String(message ?? '');
  return /还没起来|尚未启动|未就绪|正在启动|正在重启|已停止|意外退出|已断开|not_ready|upstream_not_ready|runtime_missing|upstream_disconnected|probe_busy|context_window_busy/i.test(text);
}

function humanMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  if (ms < 1000) return `${Math.round(ms)} 毫秒`;
  return `${(ms / 1000).toFixed(1)} 秒`;
}

function humanAgo(ts) {
  if (!Number.isFinite(ts)) return '';
  const gap = Date.now() - ts;
  if (gap < 60_000) return '刚刚';
  if (gap < 3_600_000) return `${Math.round(gap / 60_000)} 分钟前`;
  if (gap < 86_400_000) return `${Math.round(gap / 3_600_000)} 小时前`;
  return `${Math.round(gap / 86_400_000)} 天前`;
}

/** 原生 <dialog> 的开关要给老环境留兜底（局域网弹窗和更新弹窗共用） */
function openModal(dialog) {
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
}

function closeModal(dialog) {
  if (typeof dialog.close === 'function') dialog.close();
  else dialog.removeAttribute('open');
}

/** 耗时列：这次真测过就给耗时，只是从缓存恢复就给判定时间 */
function timingText(model) {
  if (verdictKey(model) === 'wait') return '—';
  const prefix = model.cached ? '缓存判定' : '最近检测';
  const duration = humanMs(model.elapsedMs);
  if (duration) return `${prefix} · ${duration}`;
  const ago = humanAgo(model.checkedAt);
  return ago ? `${prefix} · ${ago}` : '—';
}

/** 推理档位名 → 界面上的中文名（请求体里填的还是英文原名） */
const EFFORT_NAMES = {
  none: '关闭',
  minimal: '最小',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最高',
};

/**
 * 模型能调的推理档位（排除「关闭」档）。
 * 快照里的 supportedEfforts 本来就是按强度从低到高排好的；老快照没这个字段就当没有。
 */
function effortLevels(model) {
  return (model.supportedEfforts ?? []).filter((e) => e !== 'none');
}

/* ------------------------------------------------------------------ */
/* 主题                                                                */
/* ------------------------------------------------------------------ */

const THEME_KEY = 'oc-faucet-theme';
const THEMES = ['system', 'light', 'dark'];

function setTheme(choice) {
  const picked = THEMES.includes(choice) ? choice : 'system';
  if (picked === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = picked;

  for (const name of THEMES) {
    const button = byId(`theme-${name}`);
    if (button) button.setAttribute('aria-pressed', String(name === picked));
  }
  try {
    localStorage.setItem(THEME_KEY, picked);
  } catch {
    /* 隐私模式写不进去，不影响使用 */
  }
}

function initTheme() {
  let saved = 'system';
  try {
    saved = localStorage.getItem(THEME_KEY) || 'system';
  } catch {
    /* 读不到就跟随系统 */
  }
  setTheme(saved);
  for (const name of THEMES) {
    byId(`theme-${name}`)?.addEventListener('click', () => setTheme(name));
  }
}

/* ------------------------------------------------------------------ */
/* 提示条                                                              */
/* ------------------------------------------------------------------ */

let noteTimer = null;

function beginAction(scope) {
  const version = (actionVersions.get(scope) ?? 0) + 1;
  actionVersions.set(scope, version);
  return {
    scope,
    version,
    startedAt: Date.now(),
    startedWhenReady: isServiceReadySnapshot(snapshot),
  };
}

function renderNotice() {
  const bar = byId('notice-bar');
  const node = byId('notice');
  const dismiss = byId('notice-dismiss');
  const latestEntry = [...noticeErrors.entries()].sort((a, b) => b[1].sequence - a[1].sequence)[0];
  const visible = latestEntry ? latestEntry[1] : transientNotice;
  currentNoticeScope = latestEntry ? latestEntry[0] : null;
  if (!visible) {
    bar.hidden = true;
    node.hidden = true;
    node.className = 'notice';
    node.textContent = '';
    dismiss.hidden = true;
    return;
  }
  node.textContent = visible.message;
  node.className = `notice${visible.kind ? ` is-${visible.kind}` : ''}`;
  bar.hidden = false;
  node.hidden = false;
  dismiss.hidden = false;
}

function dismissNotice() {
  if (currentNoticeScope) {
    noticeErrors.delete(currentNoticeScope);
    currentNoticeScope = null;
  } else {
    clearTimeout(noteTimer);
    noteTimer = null;
    transientNotice = null;
  }
  renderNotice();
}

/** 错误按动作归属；成功只清该动作的旧错误，旧请求结果不能盖过新操作。 */
function note(message, kind = '', action = null) {
  if (action && actionVersions.get(action.scope) !== action.version) return;

  if (!message) {
    if (action) noticeErrors.delete(action.scope);
    else transientNotice = null;
    renderNotice();
    return;
  }

  clearTimeout(noteTimer);
  noteTimer = null;

  if (kind === 'error' || kind === 'warning') {
    const scope = action?.scope ?? 'global';
    const upstreamNotReady = isUpstreamNotReadyMessage(message);
    const missingUsableModels = /还没有可用的模型|至少要选一个可用模型/.test(String(message ?? ''));
    noticeErrors.set(scope, {
      message,
      kind,
      startedAt: action?.startedAt ?? Date.now(),
      upstreamNotReady,
      missingUsableModels,
      targetLanAccess: action?.targetLanAccess,
      targetMode: action?.targetMode,
      hadWritten: action?.hadWritten,
      modelBaselines: action?.modelBaselines ? new Map(action.modelBaselines) : null,
      failedModelIds: action?.failedModelIds ? new Set(action.failedModelIds) : new Set(),
      expectedFailed: Number(action?.expectedFailed) || 0,
      recoveredCount: 0,
      sequence: ++noticeSequence,
    });
    transientNotice = null;
    renderNotice();
    return;
  }

  if (kind === 'ok' && action) noticeErrors.delete(action.scope);
  if (noticeErrors.size) {
    transientNotice = null;
    renderNotice();
    return;
  }

  const sequence = ++noticeSequence;
  transientNotice = { message, kind, sequence };
  renderNotice();
  if (kind !== 'warning') {
    noteTimer = setTimeout(() => {
      if (transientNotice?.sequence !== sequence) return;
      transientNotice = null;
      renderNotice();
    }, 6000);
  }
}

function clearNotice(scope) {
  noticeErrors.delete(scope);
  renderNotice();
}

/* ------------------------------------------------------------------ */
/* 剪贴板                                                              */
/* ------------------------------------------------------------------ */

/**
 * 复制一段文本，返回到底复制上没有。
 * 优先走剪贴板 API；不可用或被拒绝时退回老办法：
 * 藏一个只读 textarea，全选后 execCommand('copy')。
 */
async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* 权限被拒之类，落去下面的老办法再试一次 */
    }
  }
  const area = h('textarea', 'visually-hidden');
  area.value = text;
  area.readOnly = true;
  document.body.append(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  area.remove();
  return ok;
}

/** 复制完在按钮上闪一下结果：成功变绿「已复制」、失败变红「复制失败」，1.4 秒后还原 */
function flashCopied(btn, ok) {
  const label = btn.querySelector('span') ?? btn;
  // 原始文案只记第一次，连点时别被「已复制」覆盖掉
  btn._label ??= label.textContent;
  clearTimeout(btn._timer);
  btn.classList.toggle('is-copied', ok);
  btn.classList.toggle('is-failed', !ok);
  label.textContent = ok ? '已复制' : '复制失败';
  btn._timer = setTimeout(() => {
    btn.classList.remove('is-copied', 'is-failed');
    label.textContent = btn._label;
  }, 1400);
}

/** 一个小号「复制」按钮；拦住点击事件，别触发所在行的展开/收起 */
function copyButton(text) {
  const btn = h('button', 'copy-btn');
  btn.type = 'button';
  btn.append(glyph('copy'), h('span', '', '复制'));
  btn.addEventListener('click', async (event) => {
    event.stopPropagation();
    flashCopied(btn, await copyText(text));
  });
  return btn;
}

/* ------------------------------------------------------------------ */
/* 渲染                                                                */
/* ------------------------------------------------------------------ */

function isBusy() {
  if (snapshot.phase === 'probing') return true;
  return snapshot.phase === 'starting' && !snapshot.error && !snapshot.errorCode;
}

function renderTop() {
  const chip = byId('chip');
  const text = byId('chip-text');
  const total = snapshot.models.length;
  const good = snapshot.models.filter(usable).length;

  let state = 'busy';
  let label = '正在启动';
  if (webDisconnected || snapshot.error || snapshot.errorCode || snapshot.phase === 'idle' || (snapshot.phase === 'ready' && snapshot.upstream?.ready === false)) {
    state = 'error';
    label = webDisconnected ? '面板连接已断开' : snapshot.phase === 'idle' ? '已停止' : snapshot.errorCode === 'upstream_disconnected' ? '上游已断开' : '出错了';
  } else if (snapshot.phase === 'probing') {
    label = snapshot.progress?.total
      ? `检测中 ${snapshot.progress.done}/${snapshot.progress.total}`
      : '检测中';
  } else if (snapshot.phase === 'ready') {
    state = good ? 'ready' : 'ready';
    label = good ? `可用 ${good} 个` : '还没可用模型';
  } else if (snapshot.phase === 'idle') {
    state = 'error';
    label = '已停止';
  }

  chip.dataset.state = state;
  text.textContent = label;
  byId('n-total').textContent = String(total);
  byId('n-usable').textContent = String(good);
  byId('n-pending').textContent = String(snapshot.models.filter((m) => verdictKey(m) === 'wait').length);
}

function renderActions() {
  const locked = isBusy();
  const probeLocked = locked || probingAll || testingIds.size > 0;
  byId('act-read').disabled = locked;
  byId('act-test').disabled = probeLocked || !snapshot.models.length;
  byId('act-retest').disabled = probeLocked || !snapshot.models.length;

  // 服务控制：忙的时候不许动；已经停了就只剩「重启服务」（等于再拉起来）
  const stopped = snapshot.phase === 'idle';
  byId('act-restart').disabled = locked || restarting;
  byId('act-stop').disabled = locked || stopped;
}

function renderStatus() {
  const bar = byId('statusbar');
  const lead = byId('status-text');
  const progress = byId('status-progress');
  const help = byId('status-help');
  const errorCode = snapshot.errorCode ?? '';
  const disconnected = errorCode === 'upstream_disconnected' || (snapshot.phase === 'ready' && snapshot.upstream?.ready === false);

  let state = 'busy';
  let text = '正在启动隔离的 OpenCode';
  if (webDisconnected) {
    state = 'error';
    text = '网页面板与本机服务断开';
  } else if (snapshot.error || errorCode || disconnected) {
    state = 'error';
    text = snapshot.error
      ? `出错了：${snapshot.error}`
      : disconnected
        ? '上游连接已断开'
        : '服务没有启动成功';
  } else if (snapshot.phase === 'probing') {
    text = '正在逐个检测模型';
  } else if (snapshot.phase === 'ready') {
    state = 'ready';
    text = '已就绪';
  } else if (snapshot.phase === 'idle') {
    state = 'error';
    text = '已停止';
  }

  let guidance = '';
  if (webDisconnected) {
    guidance = '正在自动重试连接；如果长时间无法恢复，请从终端重新打开控制面板地址。';
  } else if (snapshot.phase === 'idle' && !snapshot.error && !errorCode) {
    guidance = '服务已停止。点“启动服务”重新运行。';
  } else if (errorCode === 'runtime_missing') {
    guidance = snapshot.mode === 'masquerade'
      ? '伪装方案的内置运行组件无法启动。请检查或重新安装应用，再查看请求日志后重试。'
      : '没有找到可运行的 OpenCode。安装或修复 OpenCode 后点“重试服务”；也可以切到伪装方案。';
  } else if (errorCode === 'upstream_not_ready') {
    guidance = '上游启动未就绪。查看请求日志，处理原因后点“重试服务”。';
  } else if (disconnected) {
    guidance = '上游运行中断开。查看请求日志后点“重试服务”；重试会先确认是否中断正在进行的请求。';
  } else if (snapshot.error || errorCode) {
    guidance = '查看请求日志了解原因，处理后点“重试服务”。';
  }

  bar.dataset.state = state;
  lead.textContent = text;
  help.textContent = guidance;
  help.hidden = !guidance;
  const restart = byId('act-restart');
  restart.textContent = webDisconnected ? '连接中断' : snapshot.phase === 'idle' ? '启动服务' : (snapshot.error || errorCode || disconnected) ? '重试服务' : '重启服务';
  restart.title = snapshot.phase === 'idle' ? '重新启动转发口和上游' : '重启转发口和上游（会先确认正在进行的请求是否中断）';

  if (snapshot.phase === 'probing' && snapshot.progress?.total) {
    progress.hidden = false;
    progress.textContent = `${snapshot.progress.done} / ${snapshot.progress.total}`;
  } else {
    progress.hidden = true;
  }

  byId('fact-endpoint').textContent = snapshot.port ? `127.0.0.1:${snapshot.port}` : '尚未启动';
  // 转发口没起来时没有地址可复制
  byId('act-copy-endpoint').disabled = !snapshot.port;
}

/** 状态栏的方案切换（内嵌/伪装）：选中态跟快照走，切换期间禁用 */
function renderMode() {
  const mode = snapshot.mode === 'masquerade' ? 'masquerade' : 'embedded';
  byId('mode-embedded').setAttribute('aria-pressed', String(mode === 'embedded'));
  byId('mode-masquerade').setAttribute('aria-pressed', String(mode === 'masquerade'));
  const busy = switchingMode || isBusy() || probingAll || testingIds.size > 0;
  byId('mode-embedded').disabled = busy;
  byId('mode-masquerade').disabled = busy;
}

/** 状态栏的「路由器广播 / 局域网配置」：状态跟快照走 */
function renderLan() {
  const on = snapshot.lanAccess === true;
  byId('act-lan').setAttribute('aria-pressed', String(on));
  byId('act-lan').textContent = on ? '路由器广播 · 开' : '路由器广播';
  // 配置入口只在开着时有意义（关着的时候本机地址就够了）
  byId('act-lan-info').hidden = !on;
}

const ORDER = { ok: 0, chat: 1, wait: 2, fail: 3 };

function renderList() {
  if (openContextSelectModelId) {
    pendingListRender = true;
    return;
  }
  pendingListRender = false;
  const scroller = byId('list');
  const keep = scroller.scrollTop;
  const focusedInput = document.activeElement?.classList?.contains('context-window-input')
    ? document.activeElement
    : null;
  const focusedModelId = focusedInput?.dataset.modelId;
  const selection = focusedInput
    ? [focusedInput.selectionStart, focusedInput.selectionEnd, focusedInput.selectionDirection]
    : null;
  const focusedSelect = document.activeElement?.classList?.contains('context-window-select')
    ? document.activeElement
    : null;
  const focusedSelectModelId = focusedSelect?.dataset.modelId;
  const box = byId('rows');
  const frag = document.createDocumentFragment();

  const models = [...snapshot.models].sort(
    (a, b) => ORDER[verdictKey(a)] - ORDER[verdictKey(b)] || a.name.localeCompare(b.name),
  );

  for (const model of models) {
    const open = openRowId === model.id;
    const row = h('div', 'row' + (open ? ' is-open' : ''));
    const main = h('div', 'row-main');

    // 单独重测
    const retest = h('button', 'icon-btn');
    retest.type = 'button';
    retest.title = '只重测这一个';
    retest.setAttribute('aria-label', `只重测 ${model.name}`);
    const spinning = testingIds.has(model.id);
    if (spinning) retest.classList.add('is-spinning');
    retest.disabled = isBusy() || probingAll || spinning;
    retest.append(glyph('again'));
    retest.addEventListener('click', (event) => {
      event.stopPropagation();
      retestOne(model.id);
    });

    // 名字 + 展开箭头
    const nameBox = h('button', 'model-name');
    nameBox.type = 'button';
    nameBox.setAttribute('aria-expanded', String(open));
    const chevron = glyph('chevron');
    chevron.classList.add('chevron');
    nameBox.append(chevron, h('span', 'label', model.name));
    nameBox.addEventListener('click', (event) => {
      event.stopPropagation();
      toggle(model.id);
    });

    // 模型列两行：上面显示名（点开详情），下面完整 Model ID 小字 + 复制按钮
    const cell = h('div', 'model-cell');
    const idLine = h('div', 'model-id-line');
    idLine.append(h('span', 'model-id', model.id), copyButton(model.id));
    cell.append(nameBox, idLine);

    // 能力标签
    const tags = h('div', 'tags');
    if (model.reasoning) tags.append(h('span', 'tag', '推理'));
    // 推理档位：排除「关闭」档后的中文名用 · 连起来（如「低·高」）；没档位的模型不显示
    const levels = effortLevels(model);
    if (levels.length) {
      const tag = h('span', 'tag', levels.map((e) => EFFORT_NAMES[e] ?? e).join('·'));
      tag.dataset.kind = 'effort';
      tag.title = `推理档位，请求里填英文名：${levels.join(' / ')}`;
      tags.append(tag);
    }
    if (model.images) {
      const t = h('span', 'tag', '图片');
      t.dataset.kind = 'vision';
      tags.append(t);
    }
    if (!tags.childElementCount) tags.append(h('span', 'tag-none', '仅文本'));
    if (Number.isFinite(model.cooldownUntil) && model.cooldownUntil > Date.now()) {
      const mins = Math.max(1, Math.ceil((model.cooldownUntil - Date.now()) / 60000));
      const coolTag = h('span', 'tag tag-cool', `冷却 ${mins} 分`);
      coolTag.title = model.cooldownReason
        ? `上游限流/异常保护冷却中：${model.cooldownReason}`
        : '上游限流/异常保护冷却中，到期前自动在本地熔断';
      tags.append(coolTag);
    }

    // 状态
    const state = h('span', 'state');
    state.dataset.state = spinning ? 'wait' : verdictKey(model);
    state.append(h('span', 'dot'), h('span', '', spinning ? '检测中…' : verdictText(model)));
    // 悬停看上游原始报错：「不可用 / 只能聊天」这类结论太短，原因在 note 里
    if (!spinning && model.note && verdictKey(model) !== 'ok') state.title = stripNotePrefixes(model.note);

    // 耗时
    const timing = h('span', 'timing', timingText(model));

    // 操作：按模型 ID 屏蔽并隐藏（需二次确认）
    const ops = h('div', 'row-ops');
    const blockBtn = h('button', 'mini row-block-btn', blockingIds.has(model.id) ? '屏蔽中…' : '屏蔽');
    blockBtn.type = 'button';
    blockBtn.title = `屏蔽并隐藏 ${model.id}`;
    blockBtn.setAttribute('aria-label', `屏蔽 ${model.name}`);
    blockBtn.disabled = blockingIds.has(model.id);
    blockBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      return blockModelById(model.id, model.name);
    });
    ops.append(blockBtn);

    main.append(retest, cell, tags, state, timing, ops);
    row.append(main);

    if (open) row.append(detailBlock(model));

    main.addEventListener('click', () => toggle(model.id));
    frag.append(row);
  }

  if (!models.length) frag.append(emptyBlock());

  box.replaceChildren(frag);
  scroller.scrollTop = keep;

  // 轮询会重画模型列表；正在输入时恢复焦点和光标，避免每 1.5 秒打断一次。
  if (focusedModelId) {
    const replacement = [...box.querySelectorAll('.context-window-input')]
      .find((input) => input.dataset.modelId === focusedModelId);
    if (replacement) {
      replacement.focus({ preventScroll: true });
      if (selection?.[0] !== null && selection?.[1] !== null) {
        replacement.setSelectionRange(selection[0], selection[1], selection[2] ?? 'none');
      }
    }
  } else if (focusedSelectModelId) {
    const replacement = [...box.querySelectorAll('.context-window-select')]
      .find((select) => select.dataset.modelId === focusedSelectModelId);
    replacement?.focus({ preventScroll: true });
  }
}

function toggle(id) {
  openRowId = openRowId === id ? null : id;
  renderList();
}

/**
 * 剥掉 note 上层叠的流程性前缀（「体检失败：」「模型这次报错了：」等），
 * 只留真正有信息量的上游原文。前缀由多层代码各自拼接，展示时统一剥干净。
 */
function stripNotePrefixes(note) {
  let text = String(note ?? '');
  for (;;) {
    const next = text
      .replace(/^体检失败[:：]\s*/, '')
      .replace(/^模型这次报错了[:：]\s*/, '')
      .replace(/^上游说明[:：]\s*/, '')
      .replace(/^上游返回错误[:：]\s*/, '');
    if (next === text) return text;
    text = next;
  }
}

function detailBlock(model) {
  const wrap = h('div', 'row-detail');

  // 失败/聊天的原因放最顶上——用户展开就是为了看它，别让它沉到详情最底部
  const verdict = verdictKey(model);
  if (verdict !== 'ok' && model.note) {
    const label = verdict === 'chat' ? '判定说明' : '失败原因';
    wrap.append(h('p', 'detail-note', `${label}：${stripNotePrefixes(model.note)}`));
  }

  const grid = h('div', 'detail-grid');
  const field = (key, value) => {
    const cell = h('div');
    cell.append(h('span', 'k', key), h('span', 'v', value));
    grid.append(cell);
  };

  field('完整 ID', model.id);
  field('供应商', model.providerID);
  field('当前生效窗口', contextWindowText(model.contextWindow));
  field('上游原值', upstreamContextWindowText(model.upstreamContextWindow));
  const customWindow = Number.isSafeInteger(model.contextWindowOverride)
    ? `已设置 ${contextWindowText(model.contextWindowOverride)}`
    : '使用上游默认值';
  field(
    '自定义设置',
    model.contextWindowPending ? `${customWindow} · 等待同步，请重试保存或恢复默认` : customWindow,
  );
  const inputs = [model.images && '图片', model.video && '视频', model.pdf && 'PDF'].filter(Boolean);
  field('输入能力', inputs.join('、') || '仅文本');
  field('判定来源', model.cached ? '上次检测留下的缓存' : '本次实际检测');
  if (model.checkedAt) field('判定时间', new Date(model.checkedAt).toLocaleString('zh-CN'));

  wrap.append(grid);

  wrap.append(contextWindowEditor(model));

  // 推理参数片段：两种请求格式各一段可复制；没档位的模型整块不显示
  const efforts = effortBlock(model);
  if (efforts) wrap.append(efforts);

  const tools = h('div', 'detail-actions');
  const again = h('button', '', '只重测这一个');
  again.type = 'button';
  again.disabled = isBusy() || probingAll || testingIds.has(model.id);
  again.addEventListener('click', (event) => {
    event.stopPropagation();
    retestOne(model.id);
  });
  const blockDetail = h('button', 'btn-danger-ghost', blockingIds.has(model.id) ? '屏蔽中…' : '屏蔽此模型');
  blockDetail.type = 'button';
  blockDetail.disabled = blockingIds.has(model.id);
  blockDetail.addEventListener('click', (event) => {
    event.stopPropagation();
    return blockModelById(model.id, model.name);
  });
  tools.append(again, blockDetail);
  wrap.append(tools);

  return wrap;
}

function contextWindowText(value) {
  return Number.isSafeInteger(value) && value > 0 ? `${value.toLocaleString()} tokens` : '未声明';
}

/** 勾选框显示接入工具实际会拿到的窗口，口径与 Bridge #modelsForTarget 一致。 */
function targetWindowText(model, target) {
  const hasOverride = Number.isSafeInteger(model.contextWindowOverride) && model.contextWindowOverride > 0;
  let value = Number.isSafeInteger(model.contextWindowEffective) && model.contextWindowEffective > 0
    ? model.contextWindowEffective
    : hasOverride ? model.contextWindowOverride : model.contextWindow;
  if (!hasOverride && target?.preserveContextWindow !== true) {
    const cap = Number.isSafeInteger(snapshot.targetContextCap) && snapshot.targetContextCap > 0
      ? snapshot.targetContextCap
      : null;
    if (cap && Number.isFinite(value) && value > cap) value = cap;
  }
  return Number.isSafeInteger(value) && value > 0 ? `${value.toLocaleString()} tokens` : '窗口未申报';
}

function upstreamContextWindowText(value) {
  if (value === null || value === undefined) return '未声明';
  if (Number.isSafeInteger(value) && value > 0) return `${value.toLocaleString()} tokens`;
  if (typeof value === 'string') return value ? `上游原值：${value}` : '上游给了空值';
  if (typeof value === 'number' && Number.isFinite(value)) return `上游原值：${value}`;
  try {
    return `上游原值：${JSON.stringify(value)}`;
  } catch {
    return '上游原值无法显示';
  }
}

/** 档位下拉的预设窗口。口径与 parseContextWindow 一致：k=1,000、m=1,000,000（十进制）。 */
const WINDOW_PRESETS = [
  { value: 128000, label: '128k' },
  { value: 256000, label: '256k' },
  { value: 512000, label: '512k' },
  { value: 1000000, label: '1m' },
];

/** 展开详情里的上下文窗口编辑器；草稿单独保存，轮询快照不会覆盖用户输入。 */
function contextWindowEditor(model) {
  let draft = contextWindowDrafts.get(model.id);
  if (!draft) {
    draft = {
      value: Number.isSafeInteger(model.contextWindowOverride) ? String(model.contextWindowOverride) : '',
      error: '',
      saving: false,
      dirty: false,
      preset: null,
    };
    contextWindowDrafts.set(model.id, draft);
  }
  if (!draft.dirty && !draft.saving) {
    draft.value = Number.isSafeInteger(model.contextWindowOverride) ? String(model.contextWindowOverride) : '';
  }

  const editor = h('section', 'context-window-editor');
  editor.append(h('div', 'context-window-title', '调整上下文窗口'));

  const label = h('label', 'context-window-label');
  const inputId = `context-window-${encodeURIComponent(model.id)}`;
  const current = Number.isSafeInteger(model.contextWindowOverride) ? model.contextWindowOverride : null;

  // 档位下拉：默认 / 预设几档 / 自定义（自定义时才出现输入框）。口径与
  // parseContextWindow 一致（k=1,000、m=1,000,000，十进制）。
  const select = h('select', 'context-window-select');
  select.id = `${inputId}-preset`;
  select.dataset.modelId = model.id;
  // 保存中锁下拉：草稿在途被删重建的话，此刻切档会写到过期对象上、随后被回填覆盖
  select.disabled = draft.saving;
  for (const [value, text] of [
    ['default', '默认'],
    ...WINDOW_PRESETS.map((preset) => [String(preset.value), preset.label]),
    ['custom', '自定义'],
  ]) {
    const option = h('option', '', text);
    option.value = value;
    select.append(option);
  }
  const currentPreset = current == null
    ? 'default'
    : (WINDOW_PRESETS.some((preset) => preset.value === current) ? String(current) : 'custom');
  select.value = draft.dirty && draft.preset ? draft.preset : currentPreset;
  const markSelectOpen = () => {
    openContextSelectModelId = model.id;
    clearTimeout(openContextSelectTimer);
    // 兜底：极端情况下原生菜单关闭事件没有送达，避免列表永远停更
    openContextSelectTimer = setTimeout(() => {
      if (openContextSelectModelId !== model.id) return;
      openContextSelectModelId = null;
      flushPendingListRender();
    }, 60_000);
  };
  const closeSelect = () => {
    if (openContextSelectModelId !== model.id) return;
    openContextSelectModelId = null;
    clearTimeout(openContextSelectTimer);
    openContextSelectTimer = null;
    flushPendingListRender();
  };
  const flushPendingListRender = () => {
    if (!pendingListRender) return;
    pendingListRender = false;
    renderList();
  };
  select.addEventListener('mousedown', markSelectOpen);
  select.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      closeSelect();
      return;
    }
    if (['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(event.key)) {
      markSelectOpen();
    }
  });
  select.addEventListener('blur', closeSelect);

  const input = h('input', 'context-window-input');
  input.id = inputId;
  input.dataset.modelId = model.id;
  input.type = 'text';
  input.inputMode = 'decimal';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.disabled = draft.saving;
  input.value = draft.value;
  input.placeholder = '例如 200k 或 1m';
  input.hidden = select.value !== 'custom';
  input.setAttribute('aria-describedby', `${inputId}-hint ${inputId}-error`);
  label.htmlFor = inputId;
  label.append(h('span', '', '上下文窗口大小'), select, input);

  const hint = h('p', 'context-window-hint', '选档位立刻生效；切「自定义」后输入 token 数，可写整数、200k 或 1m（1m = 1,000,000）。');
  hint.id = `${inputId}-hint`;
  const error = h('p', 'context-window-error', draft.error);
  error.id = `${inputId}-error`;
  error.setAttribute('role', 'alert');
  error.hidden = !draft.error;

  const actions = h('div', 'context-window-actions');
  const save = h('button', 'mini', draft.saving ? '正在保存…' : '保存');
  save.type = 'button';
  save.disabled = draft.saving || isBusy() || select.value !== 'custom' || !parseContextWindow(draft.value);
  save.addEventListener('click', () => saveContextWindow(model.id));
  const restore = h('button', 'mini', draft.saving ? '正在保存…' : '恢复默认');
  restore.type = 'button';
  restore.disabled = draft.saving || isBusy() || model.contextWindowOverride == null;
  restore.addEventListener('click', () => saveContextWindow(model.id, null));
  actions.append(save, restore);

  select.addEventListener('change', () => {
    openContextSelectModelId = null;
    clearTimeout(openContextSelectTimer);
    openContextSelectTimer = null;
    pendingListRender = false;
    if (select.value === 'custom') {
      // 自定义：亮出输入框，预填当前生效值方便微调；之后的输入走原有保存按钮链路。
      // 注意草稿要写 Map 里那份——预设保存成功后草稿会被删除重建，闭包这份可能已过期。
      let live = contextWindowDrafts.get(model.id);
      if (!live) {
        live = {
          value: current == null ? '' : String(current),
          error: '',
          saving: false,
          dirty: true,
          preset: 'custom',
        };
        contextWindowDrafts.set(model.id, live);
      } else {
        live.dirty = true;
        live.preset = 'custom';
        if (!live.value) live.value = current == null ? '' : String(current);
      }
      renderList();
      const box = document.getElementById('rows');
      const fresh = [...box.querySelectorAll('.context-window-input')]
        .find((el) => el.dataset.modelId === model.id);
      fresh?.focus({ preventScroll: true });
      return;
    }
    // 默认 / 预设：选择即保存（默认 = 恢复上游自带窗口）。返回 promise 让测试能等完
    return saveContextWindow(model.id, select.value === 'default' ? null : Number(select.value));
  });

  input.addEventListener('input', () => {
    draft.value = input.value;
    draft.error = '';
    draft.dirty = true;
    draft.preset = 'custom';
    error.hidden = true;
    save.disabled = draft.saving || isBusy() || !parseContextWindow(draft.value);
  });

  editor.append(label, hint, error, actions);
  return editor;
}

/** 解析 1m / 200k / 整数，并确保最终是正的安全整数。 */
function parseContextWindow(raw) {
  const match = String(raw).trim().match(/^(\d+(?:\.\d+)?)\s*([kKmM])?$/);
  if (!match) return null;
  const unit = match[2]?.toLowerCase();
  const multiplier = unit === 'm' ? 1_000_000 : unit === 'k' ? 1_000 : 1;
  const value = Number(match[1]) * multiplier;
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

async function saveContextWindow(id, value) {
  const draft = contextWindowDrafts.get(id);
  if (!draft || draft.saving) return;

  let nextValue = value;
  const action = beginAction(`context-window:${id}`);
  if (typeof value === 'number') {
    // 档位下拉直接给的预设值，不再过文本解析
    nextValue = Number.isSafeInteger(value) && value > 0 ? value : null;
  } else if (value !== null) {
    nextValue = parseContextWindow(draft.value);
    if (nextValue === null) {
      draft.error = '请输入大于 0 的整数 token 数，例如 200k 或 1m（1m = 1,000,000）。';
      renderList();
      return;
    }
  }

  draft.saving = true;
  draft.error = '';
  renderList();
  try {
    await window.oc.setModelContextWindow(id, nextValue);
  } catch (error) {
    draft.saving = false;
    draft.error = `保存失败：${error?.message ?? error}`;
    note(draft.error, 'error', action);
    renderList();
    return;
  }

  contextWindowDrafts.delete(id);
  let next;
  try {
    next = await window.oc.getState();
    if (!next) throw new Error('没有读到更新后的状态');
    applySnapshot(next);
  } catch (error) {
    render();
    note(`已保存，但暂时没能读取新状态：${error?.message ?? error}；稍后会自动刷新`, 'error', action);
    return;
  }
  render();
  const updatedModel = snapshot.models?.find((model) => model.id === id);
  if (updatedModel?.contextWindowPending) {
    note('窗口设置已记录，但还没全部同步；请重试保存或恢复默认', 'error', action);
  } else if (snapshot.mode === 'masquerade') {
    note(value === null ? '已恢复上游默认上下文窗口' : '上下文窗口已保存到本机并同步到接入工具（伪装模式无需 OpenCode 配置）', 'ok', action);
  } else {
    note(value === null ? '已恢复上游默认上下文窗口' : '上下文窗口已保存', 'ok', action);
  }
}

/**
 * 展开详情里的「推理参数」区：Anthropic 与 OpenAI 两种请求格式的可复制片段。
 * 片段里示范的档位取该模型的默认档，默认档为空时用第一个非「关闭」档；
 * 没有档位的模型（不支持推理，或只有「关闭」档）返回 null，整块不显示。
 */
function effortBlock(model) {
  const levels = effortLevels(model);
  if (!levels.length) return null;
  const effort = model.defaultEffort && model.defaultEffort !== 'none' ? model.defaultEffort : levels[0];

  const block = h('div', 'effort-block');
  block.append(h('div', 'effort-title', '推理参数'));
  block.append(
    h('p', 'effort-hint', `片段粘进请求体即可；示范档位是 ${effort}，可换成：${levels.join(' / ')}`),
  );

  const snippet = (label, code) => {
    const box = h('div', 'snippet');
    const head = h('div', 'snippet-head');
    head.append(h('span', 'snippet-label', label), copyButton(code));
    box.append(head, h('code', 'snippet-code', code));
    block.append(box);
  };

  snippet('Anthropic 格式', `"thinking": {"type": "enabled"}, "output_config": {"effort": "${effort}"}`);
  // 模型支持关掉思考时才附关闭写法
  if (model.canDisableThinking) snippet('Anthropic 格式 · 关闭思考', `"thinking": {"type": "disabled"}`);
  snippet('OpenAI 格式', `"reasoning_effort": "${effort}"`);
  return block;
}

function emptyBlock() {
  const box = h('div', 'empty');
  box.append(glyph('boat'));

  if (snapshot.error) {
    box.append(h('h3', '', '模型服务没起来'), h('p', '', '看底部的错误信息，处理完再刷新这个页面。'));
  } else if (snapshot.phase === 'ready' && (snapshot.hiddenModels?.length ?? 0) > 0) {
    box.append(h('h3', '', '模型已全部隐藏'), h('p', '', '可在列表最下方的「隐藏的模型」中展开并恢复显示。'));
  } else if (snapshot.phase === 'ready') {
    box.append(h('h3', '', '没找到免费模型'), h('p', '', '点上面的「读取模型」重新拉一次目录。'));
  } else if (snapshot.phase === 'idle') {
    box.append(h('h3', '', '模型服务已停止'), h('p', '', '点底部「启动服务」重新运行。'));
  } else {
    const detail = snapshot.mode === 'masquerade'
      ? '伪装方案准备好后，模型会出现在这里。'
      : '隔离的 OpenCode 起来后，模型会出现在这里。';
    box.append(h('h3', '', '正在准备模型服务'), h('p', '', detail));
  }
  return box;
}

/** 渲染列表底部的可折叠「隐藏的模型」区域 */
function renderHiddenList() {
  const hiddenModels = Array.isArray(snapshot.hiddenModels) ? snapshot.hiddenModels : [];
  const count = hiddenModels.length;

  byId('hidden-toggle-label').textContent = `隐藏的模型 (${count})`;
  byId('hidden-toggle-hint').textContent = hiddenExpanded ? '点击收起' : count ? '点击展开或恢复' : '点击可按 ID 屏蔽';
  byId('hidden-toggle').setAttribute('aria-expanded', String(hiddenExpanded));

  const panel = byId('hidden-panel');
  panel.hidden = !hiddenExpanded;
  if (!hiddenExpanded) return;

  const box = byId('hidden-rows');
  const frag = document.createDocumentFragment();
  if (!count) {
    frag.append(h('div', 'hidden-empty', '当前没有被屏蔽的模型；可在上方输入模型 ID 或在模型列表右侧点「屏蔽」。'));
  } else {
    const sorted = [...hiddenModels].sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id));
    for (const model of sorted) {
      const item = h('div', 'hidden-item');
      const meta = h('div', 'hidden-item-meta');
      // 只显示模型名称：列表里的映射 ID 是我们内部写进各工具的标识，
      // 用户看到的工具菜单里并不会出现它，摆在这里只会添乱。
      meta.append(h('span', 'hidden-item-name', model.name || model.id));
      if (model.inCatalog === false) meta.append(h('span', 'hidden-item-id', '手动规则 · 当前目录未返回'));
      const restore = h('button', 'mini', blockingIds.has(model.id) ? '恢复中…' : '恢复显示');
      restore.type = 'button';
      restore.disabled = blockingIds.has(model.id);
      restore.addEventListener('click', () => unblockModelById(model.id));
      item.append(meta, restore);
      frag.append(item);
    }
  }
  box.replaceChildren(frag);
}

/** 渲染顶部 OpenCode 安装与运行状态提示，并在首次未安装时弹窗指引 */
function renderOpencodeBanner() {
  const banner = byId('opencode-banner');
  const title = byId('opencode-banner-title');
  const desc = byId('opencode-banner-desc');
  const installBtn = byId('opencode-banner-install');
  const switchBtn = byId('opencode-banner-switch');
  const retryBtn = byId('opencode-banner-retry');
  const dismissBtn = byId('opencode-banner-dismiss');

  const oc = snapshot.opencode;
  if (!oc || typeof oc !== 'object') {
    banner.hidden = true;
    return;
  }

  const installed = oc.installed === true;
  const externalRunning = oc.externalRunning === true;
  if (lastOpencodeInstalled === false && installed) {
    const dialog = byId('opencode-install-dialog');
    if (dialog.open || dialog.hasAttribute?.('open')) closeModal(dialog);
  }
  if (lastOpencodeExternalRunning === false && externalRunning) {
    opencodeWarningDismissed = false;
  }
  lastOpencodeInstalled = installed;
  lastOpencodeExternalRunning = externalRunning;

  retryBtn.disabled = checkingOpencode;
  retryBtn.textContent = checkingOpencode ? '检测中…' : '重新检测';

  if (!installed) {
    banner.className = 'opencode-banner is-error';
    banner.hidden = false;
    title.textContent = '未检测到本机 OpenCode';
    desc.textContent = snapshot.mode === 'masquerade'
      ? `未在本机找到 OpenCode（桌面端或 CLI）。当前正在使用「伪装」方案；如需使用「内嵌」方案，请安装 OpenCode（${oc.installUrl || 'https://opencode.ai'}）。`
      : '未在本机找到 OpenCode（桌面端或 CLI）。内嵌方案需要依赖 OpenCode 运行；请安装后点「重新检测」，或切换到「伪装」方案直接使用。';
    installBtn.hidden = false;
    switchBtn.hidden = snapshot.mode === 'masquerade';
    dismissBtn.hidden = true;

    if (!opencodeInstallPromptShown && snapshot.mode !== 'masquerade') {
      opencodeInstallPromptShown = true;
      openModal(byId('opencode-install-dialog'));
    }
    return;
  }

  // 只装了桌面版、没有 CLI：内嵌方案起不来（要的是 CLI 可执行文件），
  // 别再笼统说「已安装」——那会让人以为切内嵌没问题，切了才报错
  if (oc.cliInstalled !== true && oc.appInstalled === true) {
    banner.className = 'opencode-banner is-warning';
    banner.hidden = false;
    title.textContent = '检测到 OpenCode 桌面版，但内嵌方案还需要 CLI 版';
    desc.textContent = snapshot.mode === 'masquerade'
      ? '当前「伪装」方案不受影响，可继续使用。想用「内嵌」方案的话，请再安装 CLI 版（Windows 在 PowerShell 执行 irm https://opencode.ai/install.ps1 | iex，或 npm i -g @opencode/cli），装好点「重新检测」。'
      : '内嵌方案要拉起 OpenCode CLI 子进程，桌面版代替不了。请在 PowerShell 执行 irm https://opencode.ai/install.ps1 | iex（或 npm i -g @opencode/cli）安装 CLI 后点「重新检测」，或先切换到「伪装」方案直接使用。';
    installBtn.hidden = false;
    switchBtn.hidden = snapshot.mode === 'masquerade';
    dismissBtn.hidden = false;
    return;
  }

  if (!externalRunning) {
    if (opencodeWarningDismissed) {
      banner.hidden = true;
      return;
    }
    banner.className = 'opencode-banner is-info';
    banner.hidden = false;
    title.textContent = '已安装 OpenCode（外部未打开，不影响正常测模与转发）';
    desc.textContent = snapshot.mode === 'masquerade'
      ? '当前使用「伪装」方案，内置 Bun 侧车可直接转发，无需打开外部 OpenCode（CLI 命令行与桌面版均可）。仅在登录/刷新账号或对照排查时再启动。'
      : isServiceReadySnapshot(snapshot)
        ? '内嵌方案会在后台自动运行独立隔离的 OpenCode 子进程，不打开外部 OpenCode（CLI 命令行与桌面版均可）也能正常测模与转发。仅在登录/刷新账号（配合「复用本机 OpenCode 登录态」）或人工对照排查时需要外部打开。'
        : '日常测模与转发由后台自动拉起的隔离进程完成，无需提前打开外部 OpenCode（CLI 命令行与桌面版均可）。仅在登录/刷新账号或人工对照排查时需要外部打开。';
    installBtn.hidden = true;
    switchBtn.hidden = true;
    dismissBtn.hidden = false;
    return;
  }

  banner.hidden = true;
}

/* ------------------------------------------------------------------ */
/* 密钥位：打码/显示/复制/编辑。密钥只经显式请求拿到，快照里永远没有。      */
/* ------------------------------------------------------------------ */

const KEY_MASK = '●●●●●●';
let apiKey = null; // 显式拉来的明文密钥；null = 还没拉到
let keyShown = false; // true = 明文显示
let keyEditing = false; // true = 编辑态（输入框 + 保存/取消）

function renderKey() {
  const loaded = typeof apiKey === 'string' && apiKey.length > 0;
  const text = byId('fact-key');
  const input = byId('key-input');

  text.hidden = keyEditing;
  text.textContent = keyShown && loaded ? apiKey : KEY_MASK;
  input.hidden = !keyEditing;
  if (keyEditing) input.value = apiKey ?? '';

  const show = byId('act-key-show');
  show.hidden = keyEditing;
  show.disabled = !loaded;
  (show.querySelector('span') ?? show).textContent = keyShown ? '隐藏' : '显示';

  const copy = byId('act-key-copy');
  copy.hidden = keyEditing;
  copy.disabled = !loaded;
  const edit = byId('act-key-edit');
  edit.hidden = keyEditing;
  edit.disabled = !loaded;
  byId('act-key-save').hidden = !keyEditing;
  byId('act-key-cancel').hidden = !keyEditing;
}

/** 密钥不进快照，页面起来后显式拉一次 */
async function loadApiKey() {
  const action = beginAction('key:read');
  const res = await call('读取密钥', () => window.oc.getApiKey(), action);
  if (res && typeof res.key === 'string') {
    apiKey = res.key;
    renderKey();
    note('', 'ok', action);
  }
}

async function saveApiKey() {
  const action = beginAction('key:save');
  const key = byId('key-input').value;
  const result = await call('保存密钥', () => window.oc.setApiKey(key), action);
  // 失败也可能是「密钥已保存、同步目标失败」（500），所以成败都回拉一次真实值
  const readAction = beginAction('key:read');
  const fresh = await call('读取密钥', () => window.oc.getApiKey(), readAction);
  if (fresh && typeof fresh.key === 'string') {
    apiKey = fresh.key;
    note('', 'ok', readAction);
  }
  if (!result) {
    // 错误文案刚才已弹出（含重试指引）；留在编辑态，改完再点保存即可
    renderKey();
    return;
  }
  keyEditing = false;
  keyShown = false;
  renderKey();
  note('已保存，已写入的目标已同步新密钥', 'ok', action);
  await refreshSnapshot();
}

/* ------------------------------------------------------------------ */
/* 「一键接入」目标区：注册表里每个目标一行，状态来自快照的目标缓存实读      */
/* ------------------------------------------------------------------ */

function renderTargets() {
  const box = byId('targets');
  const frag = document.createDocumentFragment();
  // 快照刚起来时 targets 可能是空数组（状态缓存还没实读过），属正常，先不画行
  const targets = Array.isArray(snapshot.targets) ? snapshot.targets : [];
  const usableCount = snapshot.models.filter(usable).length;
  const locked = isBusy();

  for (const target of targets) {
    const row = h('div', 'target-row');

    const name = h('div', 'target-name');
    name.append(h('span', 'target-label', target.label));

    // 状态文字：没安装 > 已写入 > 未写入
    const status = h('span', 'target-status');
    if (!target.detected) {
      status.textContent = '未检测到安装';
    } else if (target.written) {
      status.textContent = `已写入 ${target.models?.length ?? 0} 个`;
      status.classList.add('is-written');
    } else {
      status.textContent = '未写入';
    }

    const actions = h('div', 'target-actions');
    // 写入：沿用原大按钮的可用性逻辑——没可用模型或服务忙时置灰；已写入也允许重写（幂等）
    const install = h('button', 'mini', '写入');
    install.type = 'button';
    install.disabled = locked || !target.detected || !usableCount;
    install.title = !target.detected
      ? '没检测到这个工具的安装'
      : !usableCount
        ? '还没有可用模型，先点上面「检测全部」'
        : '';
    install.addEventListener('click', () => {
      // 支持选模型的目标：先展开勾选区，不直接写
      if (target.selectsModels) toggleTargetPicker(target);
      else installTarget(target);
    });
    // 移除：只有「当前已写入」才有东西可摘
    const uninstall = h('button', 'mini', '移除');
    uninstall.type = 'button';
    uninstall.disabled = locked || !target.detected || !target.written;
    uninstall.title = !target.detected ? '没检测到这个工具的安装' : '';
    uninstall.addEventListener('click', () => uninstallTarget(target));
    actions.append(install, uninstall);

    row.append(name, status, actions);
    frag.append(row);
    if (openTargetPickerId === target.id) frag.append(targetPicker(target, usableCount, locked));
  }

  box.replaceChildren(frag);
}

/** 这个目标当前可勾选的模型（体检能用的那几个） */
function pickableModels(target) {
  const usableModels = (snapshot.models ?? []).filter(usable);
  const written = Array.isArray(target.models) ? target.models : [];
  // 已写入的按原顺序排前面，没写过的排在后面——重开勾选区时看得见现状
  const writtenFirst = written.map((id) => usableModels.find((model) => model.id === id)).filter(Boolean);
  const rest = usableModels.filter((model) => !written.includes(model.id));
  return [...writtenFirst, ...rest];
}

function savedTargetSelection(target, models) {
  if (Array.isArray(target.selectedModelIds)) return new Set(target.selectedModelIds);
  if (target.written && Array.isArray(target.models) && target.models.length) return new Set(target.models);
  return new Set(models.map((model) => model.id));
}

function toggleTargetPicker(target) {
  if (openTargetPickerId === target.id) {
    openTargetPickerId = null;
    renderTargets();
    return;
  }
  const models = pickableModels(target);
  const selected = savedTargetSelection(target, models);
  targetPickerDraft.set(target.id, new Set(selected));
  openTargetPickerId = target.id;
  renderTargets();
}

/** 勾选区：列出可用模型，确认后才写入 */
function targetPicker(target, usableCount, locked) {
  const box = h('div', 'target-picker');
  const models = pickableModels(target);
  let selection = targetPickerDraft.get(target.id);
  if (!selection) {
    selection = savedTargetSelection(target, models);
    targetPickerDraft.set(target.id, selection);
  }
  const checked = new Set(models.filter((model) => selection.has(model.id)).map((model) => model.id));
  box.append(h('div', 'target-picker-title', `选哪几个模型写进 ${target.label}（共 ${models.length} 个可勾）`));

  if (!usableCount) box.append(h('p', 'target-picker-note', '还没有可用模型，先点上面「检测全部」。'));
  const savedSelection = Array.isArray(target.selectedModelIds)
    ? target.selectedModelIds
    : target.written && Array.isArray(target.models) ? target.models : [];
  const unavailableSaved = savedSelection.filter((id) => !models.some((model) => model.id === id));
  if (unavailableSaved.length) {
    const message = checked.size
      ? `${unavailableSaved.length} 个已选模型暂不可用；其他模型不会自动替代。`
      : '已保存的模型当前都不可用；不会自动改选其他模型，请重测或手动选择。';
    const noteNode = h('p', 'target-picker-note is-warning', message);
    box.append(noteNode);
  }

  const list = h('div', 'target-picker-list');
  for (const model of models) {
    const label = h('label', 'target-picker-item');
    const box2 = h('input', 'target-picker-check');
    box2.type = 'checkbox';
    box2.checked = checked.has(model.id);
    box2.addEventListener('change', () => {
      if (box2.checked) {
        checked.add(model.id);
        selection.add(model.id);
      } else {
        checked.delete(model.id);
        selection.delete(model.id);
      }
      const confirm = box.querySelector('.target-picker-confirm');
      if (confirm) confirm.disabled = locked || checked.size === 0;
    });
    const windowText = targetWindowText(model, target);
    label.append(box2, h('span', 'target-picker-name', model.name || model.id), h('span', 'target-picker-window', windowText));
    list.append(label);
  }
  box.append(list);

  const actions = h('div', 'target-picker-actions');
  const confirm = h('button', 'mini target-picker-confirm', '确认写入');
  confirm.type = 'button';
  confirm.disabled = locked || checked.size === 0;
  confirm.addEventListener('click', () => installTarget(target, [...checked]));
  const cancel = h('button', 'mini', '取消');
  cancel.type = 'button';
  cancel.addEventListener('click', () => {
    openTargetPickerId = null;
    renderTargets();
  });
  actions.append(confirm, cancel);
  box.append(actions);
  return box;
}

function render() {
  renderOpencodeBanner();
  renderTop();
  renderActions();
  renderList();
  renderHiddenList();
  renderTargets();
  renderStatus();
  renderMode();
  renderLan();
}

/** 根据新状态清除已经恢复或不再适用的错误提示，避免弹窗/横幅一直卡着不消失。 */
function reconcileNoticeErrors(next) {
  const nextModels = Array.isArray(next.models) ? next.models : [];
  const hiddenModels = Array.isArray(next.hiddenModels) ? next.hiddenModels : [];
  const visibleIds = new Set(nextModels.map((item) => item?.id).filter(Boolean));
  const hiddenIds = new Set(hiddenModels.map((item) => item?.id).filter(Boolean));
  const serviceReady = isServiceReadySnapshot(next);

  for (const [scope, failure] of [...noticeErrors.entries()]) {
    if (scope.startsWith('probe:model:')) {
      const modelId = scope.slice('probe:model:'.length);
      const model = nextModels.find((item) => item.id === modelId);
      const blockedOrRemoved = hiddenIds.has(modelId) || (next.phase === 'ready' && nextModels.length > 0 && !visibleIds.has(modelId));
      const upgraded = Boolean(model && usable(model) && Number.isFinite(model.checkedAt) && model.checkedAt > failure.startedAt);
      if (blockedOrRemoved || (failure.upstreamNotReady && serviceReady) || upgraded) {
        clearNotice(scope);
      }
      continue;
    }

    if (scope.startsWith('context-window:')) {
      const modelId = scope.slice('context-window:'.length);
      if (hiddenIds.has(modelId) || (failure.upstreamNotReady && serviceReady)) {
        clearNotice(scope);
      }
      continue;
    }

    if (scope === 'models:refresh') {
      if (serviceReady && (failure.upstreamNotReady || nextModels.length > 0)) {
        clearNotice(scope);
      }
      continue;
    }

    if (scope === 'service:restart') {
      if (serviceReady) clearNotice(scope);
      continue;
    }

    if (scope === 'service:stop') {
      if (next.phase === 'idle' || serviceReady) clearNotice(scope);
      continue;
    }

    if (scope === 'service:mode-switch') {
      if (serviceReady && (!failure.targetMode || next.mode === failure.targetMode)) {
        clearNotice(scope);
      }
      continue;
    }

    if (scope === 'network:lan-access') {
      if ((typeof failure.targetLanAccess === 'boolean' && next.lanAccess === failure.targetLanAccess)
        || (failure.upstreamNotReady && serviceReady)) {
        clearNotice(scope);
      }
      continue;
    }

    if (scope.startsWith('target:install:')) {
      const targetId = scope.slice('target:install:'.length);
      const target = Array.isArray(next.targets) ? next.targets.find((item) => item.id === targetId) : null;
      if ((failure.upstreamNotReady && serviceReady)
        || (failure.missingUsableModels && nextModels.some(usable))
        || (!failure.hadWritten && target?.written === true)) {
        clearNotice(scope);
      }
      continue;
    }

    if (scope.startsWith('target:uninstall:')) {
      const targetId = scope.slice('target:uninstall:'.length);
      const target = Array.isArray(next.targets) ? next.targets.find((item) => item.id === targetId) : null;
      if ((failure.upstreamNotReady && serviceReady) || (failure.hadWritten && target && target.written === false)) {
        clearNotice(scope);
      }
      continue;
    }

    if (scope === 'probe:all') {
      if ((failure.upstreamNotReady && serviceReady) || (failure.expectedFailed === 0 && serviceReady && nextModels.some(usable))) {
        clearNotice('probe:all');
      }
      continue;
    }

    if (scope !== 'connection:web' && !scope.startsWith('service:mode-pending:') && failure.upstreamNotReady && serviceReady) {
      clearNotice(scope);
    }
  }

  const aggregate = noticeErrors.get('probe:all');
  if (aggregate?.expectedFailed > 0) {
    for (const model of nextModels) {
      if (model?.verdict === 'failed') aggregate.failedModelIds.add(model.id);
    }
    let blockedRemoved = 0;
    for (const modelId of [...aggregate.failedModelIds]) {
      if (hiddenIds.has(modelId)) {
        aggregate.failedModelIds.delete(modelId);
        blockedRemoved += 1;
      }
    }
    if (blockedRemoved > 0) {
      aggregate.expectedFailed = Math.max(0, aggregate.expectedFailed - blockedRemoved);
    }
    let recoveredNow = 0;
    for (const modelId of [...aggregate.failedModelIds]) {
      const model = nextModels.find((item) => item.id === modelId);
      if (!model) continue;
      const baseline = aggregate.modelBaselines?.get(modelId);
      const newerCheck = Number.isFinite(model.checkedAt) && (!baseline || !Number.isFinite(baseline.checkedAt) || model.checkedAt > baseline.checkedAt);
      const verdictChanged = !baseline || model.verdict !== baseline.verdict;
      if (!newerCheck && !verdictChanged) continue;
      aggregate.modelBaselines?.set(modelId, { checkedAt: model.checkedAt, verdict: model.verdict });
      if (usable(model)) {
        aggregate.failedModelIds.delete(modelId);
        aggregate.recoveredCount += 1;
        recoveredNow += 1;
      }
    }
    if (aggregate.failedModelIds.size === 0 && aggregate.recoveredCount >= aggregate.expectedFailed) {
      clearNotice('probe:all');
    } else if (recoveredNow > 0 || blockedRemoved > 0) {
      const remaining = Math.max(aggregate.failedModelIds.size, aggregate.expectedFailed - aggregate.recoveredCount);
      aggregate.message = aggregate.recoveredCount > 0
        ? `检测结果已更新：${aggregate.recoveredCount} 个模型已恢复，仍有 ${remaining} 个不可用。`
        : `检测结果已更新：仍有 ${remaining} 个模型不可用。`;
      aggregate.kind = 'warning';
      aggregate.sequence = ++noticeSequence;
      renderNotice();
    }
  }
}

/** 状态快照是某次模型判定成功的唯一可靠信号；旧快照不能清除新错误。 */
function applySnapshot(next) {
  if (!next || typeof next !== 'object') return false;

  reconcileNoticeErrors(next);

  clearNotice('state:refresh');
  if (window.oc.panelShell === 'web') {
    webDisconnected = false;
    clearNotice('connection:web');
  }
  if (next.phase === 'ready' && !next.error && !next.errorCode) {
    clearNotice('service:mode-pending:embedded');
    clearNotice('service:mode-pending:masquerade');
  }
  snapshot = next;
  stateRevision += 1;
  renderOpencodeUpdateHint(next.opencodeUpdate);
  render();
  return true;
}

/** 设置区「自动检查 OpenCode 更新」后面的版本状态小字；状态语义见 src/opencode-update.js */
function renderOpencodeUpdateHint(update) {
  const el = byId('opencode-version');
  if (!el) return;
  if (!update || typeof update !== 'object' || !update.version) {
    el.textContent = '';
    return;
  }
  const suffix = {
    checking: ' · 检测中…',
    latest: ' · 已是最新',
    available: update.latest ? ` · 可更新到 v${update.latest}` : ' · 有新版',
    upgrading: update.latest ? ` → v${update.latest} · 升级中…` : ' · 升级中…',
    upgraded: ' · 已升级',
    error: ' · 检查失败，稍后再试',
    off: ' · 自动检查已关',
    'manual-path': ' · 手动指定路径，不代你升级',
  }[update.status] ?? '';
  el.textContent = `（v${update.version}${suffix}）`;
}

/**
 * 「检测 OpenCode 更新」按钮：检测 → 已是最新直接提示 / 有新版先确认 → 确认后
 * 升级（官方 opencode upgrade）并自动重启服务。
 * 反馈就放在按钮旁边（版本小字）和按钮文字上，不等顶部提示条——它有存活错误时
 * 会吞掉成功提示，而且 6 秒就消失，当不了进行中状态的载体。
 */
async function checkOpencodeUpdateFlow(event) {
  const button = event?.currentTarget ?? byId('act-opencode-update');
  const hint = byId('opencode-version');
  const idleLabel = button.textContent;
  const action = beginAction('opencode:update');
  const runLocked = async (label, fn) => {
    button.disabled = true;
    button.textContent = label;
    try {
      return await fn();
    } finally {
      button.disabled = false;
      button.textContent = idleLabel;
    }
  };

  hint.textContent = '（检测中…）';
  const result = await runLocked('检测中…', () => call('检测 OpenCode 更新', () => window.oc.checkOpencodeUpdate(), action));
  await refreshSnapshot();
  if (!result) {
    hint.textContent = '';
    return;
  }
  if (result.status === 'latest') {
    hint.textContent = `（v${result.current} · 已是最新）`;
    note(`OpenCode 已是最新（v${result.current}）`, 'ok', action);
    return;
  }
  if (result.status === 'manual-path') {
    hint.textContent = `（v${result.current} · 手动指定路径，不代你升级）`;
    note(`当前 v${result.current}，最新 v${result.latest}。OpenCode 路径是你手动指定的（OCF_OPENCODE_PATH），请自行更新。`, 'error', action);
    return;
  }
  if (result.status !== 'available') {
    hint.textContent = '（检查失败，稍后再试）';
    note(`没查成 OpenCode 版本（本机 ${result.current ?? '？'}，最新 ${result.latest ?? '？'}），请稍后再试。`, 'error', action);
    return;
  }

  hint.textContent = `（v${result.current} · 可更新到 v${result.latest}）`;
  const yes = typeof window.confirm === 'function'
    ? window.confirm(`当前为 ${result.current} 版本，是否更新为 ${result.latest} 版本？\n\n升级用官方 opencode upgrade 完成，结束后会自动重启服务（端口、密钥和已写入的工具配置都不变）。`)
    : true;
  if (!yes) {
    note(`已取消：OpenCode 留在 v${result.current}（可更新到 v${result.latest}）`, '', action);
    return;
  }

  hint.textContent = `（v${result.current} → v${result.latest} · 升级中…）`;
  const applied = await runLocked('更新中…', () => call('升级 OpenCode', () => window.oc.applyOpencodeUpdate(), action));
  await refreshSnapshot();
  if (!applied) return;
  hint.textContent = `（v${applied.version ?? result.latest} · 已升级）`;
  note(`OpenCode 已更新到 v${applied.version ?? result.latest}，服务已用新版本重启`, 'ok', action);
}

function handleWebConnectionError(error) {
  if (error) {
    if (expectedWebStop) return;
    webDisconnected = true;
    note('网页面板与本机服务断开，正在自动重试连接。', 'error', beginAction('connection:web'));
  } else {
    webDisconnected = false;
    clearNotice('connection:web');
  }
  renderStatus();
  renderTop();
}

function receiveSnapshot(next) {
  applySnapshot(next);
}

/* ------------------------------------------------------------------ */
/* 动作                                                                */
/* ------------------------------------------------------------------ */

async function call(label, fn, action = beginAction(`action:${label}`)) {
  try {
    return await fn();
  } catch (error) {
    note(`${label}失败：${error?.message ?? error}`, 'error', action);
    return null;
  }
}

/** 做完动作立刻回读一次状态，不用等下一轮轮询 */
async function refreshSnapshot() {
  const request = ++latestStateRequest;
  const revision = stateRevision;
  const action = beginAction('state:refresh');
  try {
    const next = await window.oc.getState();
    if (!next) throw new Error('没有读到状态');
    if (request !== latestStateRequest || revision !== stateRevision) return;
    applySnapshot(next);
  } catch (error) {
    if (request !== latestStateRequest || revision !== stateRevision) return;
    note(`刷新状态失败：${error?.message ?? error}`, 'error', action);
  }
}

async function readModels() {
  const action = beginAction('models:refresh');
  note('正在读取模型目录…', '', action);
  const result = await call('读取', () => window.oc.refresh(), action);
  if (!result) return;
  note(`读到 ${result.models} 个免费模型`, 'ok', action);
  await refreshSnapshot();
}

async function testAll(force) {
  if (probingAll || testingIds.size > 0 || isBusy()) return;
  const action = beginAction('probe:all');
  action.modelBaselines = new Map(snapshot.models.map((model) => [model.id, {
    checkedAt: model.checkedAt,
    verdict: model.verdict,
  }]));
  probingAll = true;
  renderActions();
  renderList();
  note(force ? '正在强制重测，会消耗多一些免费额度…' : '正在检测，会消耗少量免费额度…', '', action);
  try {
    const result = await call('检测', () => window.oc.probe({ force: Boolean(force) }), action);
    if (!result) return;
    const summary = result.summary ?? {};
    const tool = Number(summary.tool) || 0;
    const chat = Number(summary.chat) || 0;
    const failed = Number(summary.failed) || 0;
    const total = Number(result.total) || tool + chat + failed;
    action.expectedFailed = failed;
    action.failedModelIds = new Set(
      Array.isArray(result.results)
        ? result.results.filter((item) => item.verdict === 'failed').map((item) => item.id)
        : snapshot.models.filter((model) => model.verdict === 'failed').map((model) => model.id),
    );
    const bits = [];
    if (tool) bits.push(`能用工具 ${tool}`);
    if (chat) bits.push(`只能聊天 ${chat}`);
    if (failed) bits.push(`不可用 ${failed}`);
    const summaryText = bits.join('、') || '没有模型返回判定';
    const detail = '这只代表本轮检测结果，之后可能变化。';
    const message = total > 0 && failed === total
      ? `检测完成，但这一轮没有可用模型：${summaryText}。${detail}`
      : `检测完成：${summaryText}。${detail}`;
    const kind = total === 0 || failed === total ? 'error' : failed > 0 ? 'warning' : 'ok';
    note(message, kind, action);
    await refreshSnapshot();
  } finally {
    probingAll = false;
    renderActions();
    renderList();
  }
}

async function retestOne(id) {
  if (probingAll || isBusy() || testingIds.has(id)) return;
  const action = beginAction(`probe:model:${id}`);
  testingIds.add(id);
  renderActions();
  renderList();
  note(`正在重测 ${id}…`, '', action);
  try {
    const result = await call('重测', () => window.oc.probeOne(id), action);
    if (result) {
      const failed = result.verdict === 'failed';
      const chatOnly = result.verdict === 'chat';
      note(
        failed ? `${id} 重测完成，但仍不可用。` : chatOnly ? `${id} 有响应，但目前只能聊天。` : `${id} 重测完成：可用。`,
        failed ? 'error' : 'ok',
        action,
      );
    }
    await refreshSnapshot();
  } finally {
    testingIds.delete(id);
    renderActions();
    renderList();
  }
}

async function blockModelById(rawId, displayName = '') {
  const id = String(rawId ?? '').trim();
  if (!id) {
    note('请输入要屏蔽的模型 ID（例如 opencode/glm-5.3-flash-free）。', 'error', beginAction('models:block'));
    return false;
  }
  if (/\s/.test(id)) {
    note('模型 ID 不能包含空格。', 'error', beginAction('models:block'));
    return false;
  }
  const label = displayName && displayName !== id ? `${displayName}（${id}）` : id;
  const yes = window.confirm(
    `确定要屏蔽并隐藏模型「${label}」吗？\n\n屏蔽后该模型将从列表隐藏，后续重新读取模型目录时也会自动隐藏，并从转发目录与已写入工具配置中移除。你随时可以在列表最下方的「隐藏的模型」中恢复显示。`,
  );
  if (!yes) return false;
  if (blockingIds.has(id)) return false;

  const action = beginAction(`models:block:${id}`);
  blockingIds.add(id);
  renderList();
  renderHiddenList();
  try {
    const result = await call('屏蔽模型', () => window.oc.setModelBlocked(id, true), action);
    if (!result) return false;
    if (openRowId === id) openRowId = null;
    clearNotice(`probe:model:${id}`);
    clearNotice(`context-window:${id}`);
    byId('hidden-id-input').value = '';
    clearNotice('models:block');
    note(`已屏蔽并隐藏模型 ${result.id ?? id}`, 'ok', action);
    await refreshSnapshot();
    return true;
  } finally {
    blockingIds.delete(id);
    renderList();
    renderHiddenList();
  }
}

async function unblockModelById(id) {
  const normalized = String(id ?? '').trim();
  if (!normalized || blockingIds.has(normalized)) return false;
  const action = beginAction(`models:unblock:${normalized}`);
  blockingIds.add(normalized);
  renderHiddenList();
  try {
    const result = await call('恢复显示', () => window.oc.setModelBlocked(normalized, false), action);
    if (!result) return false;
    note(`已恢复显示模型 ${normalized}`, 'ok', action);
    await refreshSnapshot();
    return true;
  } finally {
    blockingIds.delete(normalized);
    renderList();
    renderHiddenList();
  }
}

async function checkOpencodeNow() {
  if (checkingOpencode || typeof window.oc.checkOpencodeEnv !== 'function') return null;
  const action = beginAction('opencode:check');
  checkingOpencode = true;
  renderOpencodeBanner();
  try {
    const status = await call('检测 OpenCode 状态', () => window.oc.checkOpencodeEnv(), action);
    if (!status) return null;
    if (status.installed) {
      const dialog = byId('opencode-install-dialog');
      if (dialog.open || dialog.hasAttribute?.('open')) closeModal(dialog);
      opencodeWarningDismissed = false;
    }
    await refreshSnapshot();
    if (!status.installed) {
      note(`仍未检测到本机 OpenCode，请访问 ${status.installUrl || 'https://opencode.ai'} 安装或切换伪装方案。`, 'warning', action);
    } else if (status.externalRunning) {
      note('已检测到本机 OpenCode 已安装并处于运行状态。', 'ok', action);
    } else if (snapshot.errorCode === 'runtime_missing') {
      note('已检测到本机 OpenCode 安装，点下方「重试服务」即可启动。', 'ok', action);
    } else {
      note('已检测到本机 OpenCode（CLI 命令行与桌面版均可）。当前外部未打开，日常测模与转发由后台隔离实例或侧车完成，仅登录账号或对照排查时需打开。', 'ok', action);
    }
    return status;
  } finally {
    checkingOpencode = false;
    renderOpencodeBanner();
  }
}

async function openOpencodeInstall() {
  const action = beginAction('opencode:install');
  const result = typeof window.oc.openOpencodeInstall === 'function'
    ? await call('打开 OpenCode 官网', () => window.oc.openOpencodeInstall(), action)
    : { url: 'https://opencode.ai', opened: false };
  if (!result) return;
  const url = result.url || 'https://opencode.ai';
  if (result.opened === false) {
    const openedPopup = typeof window.open === 'function' ? window.open(url, '_blank', 'noopener,noreferrer') : null;
    if (!openedPopup) {
      note(`请在浏览器打开安装页面：${url}`, 'ok', action);
      return;
    }
  }
  note(`已打开 OpenCode 官方安装页面：${url}`, 'ok', action);
}

/** 写入提示：写入了几个、有让位的（撞了用户手写条目）要说一声 */
async function installTarget(target, modelIds) {
  const action = beginAction(`target:install:${target.id}`);
  action.hadWritten = target?.written === true;
  const result = await call('写入', () => window.oc.installTarget(target.id, modelIds), action);
  if (!result) return;
  openTargetPickerId = null;
  const added = result.added ?? 0;
  // skipped 各目标形状不一（个数或 id 数组），统一成个数
  const skipped = Array.isArray(result.skipped) ? result.skipped.length : (result.skipped ?? 0);
  const bits = [];
  bits.push(
    result.changed === false
      ? `${target.label} 里已经是最新的（${added} 个模型）`
      : `已把 ${added} 个模型写进 ${target.label}`,
  );
  if (skipped > 0) bits.push(`${skipped} 个模型和你手写的条目重名，已让位、没动你的`);
  if (result.disabledBuiltins) bits.push(`顺手摘掉了 ${result.disabledBuiltins} 个借来的模型名`);
  if (result.changed !== false && target.id === 'zcode') bits.push('重启 ZCode 生效');
  if (result.changed !== false && target.id === 'magpie') bits.push('如 Magpie 正在运行，重启或刷新配置后生效');
  note(bits.join('，'), 'ok', action);
  await refreshSnapshot();
}

async function uninstallTarget(target) {
  const yes = window.confirm(
    `确定把 OC Faucet 从 ${target.label} 里移除吗？\n\n只会删掉 OC Faucet 自己写入的内容，你手动加的其它配置不受影响。`,
  );
  if (!yes) return;
  const action = beginAction(`target:uninstall:${target.id}`);
  action.hadWritten = target?.written === true;
  const result = await call('移除', () => window.oc.uninstallTarget(target.id), action);
  if (!result) return;
  note(`已从 ${target.label} 移除 ${result.removed ?? 0} 个模型`, 'ok', action);
  await refreshSnapshot();
}

/** 切换上游方案（内嵌 ⇄ 伪装）：转发口、密钥、已写入的工具配置都不动 */
async function switchUpstreamMode(mode) {
  if (switchingMode) return;
  if ((snapshot.mode === 'masquerade' ? 'masquerade' : 'embedded') === mode) return;
  const action = beginAction('service:mode-switch');
  action.targetMode = mode;
  switchingMode = true;
  renderMode();
  note(mode === 'masquerade' ? '正在切换到伪装方案（启动 Bun 侧车）…' : '正在切换到内嵌方案…', '', action);
  let result;
  try {
    result = await call('切换方案', () => window.oc.setUpstreamMode(mode), action);
  } finally {
    switchingMode = false;
    renderMode();
  }
  await refreshSnapshot();
  if (result) {
    if (result.requiresStart === true) {
      clearNotice(`service:mode-pending:${mode === 'masquerade' ? 'embedded' : 'masquerade'}`);
      note(mode === 'masquerade' ? '已保存伪装方案。服务当前未运行，点“启动服务”后生效。' : '已保存内嵌方案。服务当前未运行，点“启动服务”后生效。', 'ok', action);
      const pending = beginAction(`service:mode-pending:${mode}`);
      note('服务未运行，当前选择的方案要等启动服务后才会生效。', 'warning', pending);
    } else {
      clearNotice('service:mode-pending:embedded');
      clearNotice('service:mode-pending:masquerade');
      note(mode === 'masquerade' ? '已切到伪装方案（内置 Bun 侧车直连 zen 免费池）' : '已切到内嵌方案（隔离 OpenCode）', 'ok', action);
    }
  }
}

/** 路由器广播：开 = 转发口对局域网开放（热重绑，端口/密钥不变） */
async function toggleLanAccess() {
  const action = beginAction('network:lan-access');
  const enable = !(snapshot.lanAccess === true);
  action.targetLanAccess = enable;
  note(enable ? '正在开启路由器广播…' : '正在关闭路由器广播…', '', action);
  const result = await call('切换局域网访问', () => window.oc.setLanAccess(enable), action);
  await refreshSnapshot();
  if (!result) return;
  note(enable ? '路由器广播已开启：局域网设备可凭密钥接入' : '路由器广播已关闭：转发口回到只听本机', 'ok', action);
  if (enable) showLanConfig();
}

/** 局域网配置弹窗：地址、密钥、教程（模型 id 点一下就复制） */
async function showLanConfig() {
  const action = beginAction('network:lan-info');
  const info = await call('局域网配置', () => window.oc.lanInfo(), action);
  if (!info) return;
  note('', 'ok', action);
  const box = byId('lan-addresses');
  box.replaceChildren();
  const addresses = info.addresses?.length ? info.addresses : [];
  if (!addresses.length) {
    box.append(h('span', 'hint', '（没找到局域网地址——设备可能没联网）'));
  }
  for (const entry of addresses) {
    const item = h('button', 'lan-url', `http://${entry.address}:${info.port}`);
    item.type = 'button';
    item.title = '点一下复制';
    item.addEventListener('click', () => {
      navigator.clipboard?.writeText(`http://${entry.address}:${info.port}`).catch(() => {});
      item.classList.add('is-copied');
      setTimeout(() => item.classList.remove('is-copied'), 1200);
    });
    box.append(item);
  }
  byId('lan-key').textContent = info.apiKey ?? '（读不到）';

  const models = byId('lan-models');
  models.replaceChildren();
  for (const id of (info.modelIds ?? []).slice(0, 8)) {
    const chip = h('code', 'lan-model-id', id);
    chip.title = '点一下复制模型 ID';
    chip.addEventListener('click', () => {
      navigator.clipboard?.writeText(id).catch(() => {});
      chip.classList.add('is-copied');
      setTimeout(() => chip.classList.remove('is-copied'), 1200);
    });
    models.append(chip);
  }
  if ((info.modelIds ?? []).length > 8) {
    models.append(h('span', 'hint', ` 等共 ${info.modelIds.length} 个（其余见模型清单）`));
  }

  openModal(byId('lan-dialog'));
}

/** 重启服务：只重启转发口和 OpenCode，控制面板不关；各接入工具的配置不动 */
async function restartService() {
  if (restarting) return;
  const stopped = snapshot.phase === 'idle';
  if (!stopped) {
    const yes = window.confirm(
      '重启会把转发口和上游先关掉再拉起来，正在进行的请求会中断。\n\n各接入工具里已写入的配置不会被改动。继续吗？',
    );
    if (!yes) return;
  }
  const action = beginAction('service:restart');
  restarting = true;
  renderActions();
  note(stopped ? '正在启动服务…' : '正在重启服务…', '', action);
  try {
    const next = await call(stopped ? '启动服务' : '重启', () => window.oc.restart(), action);
    if (!next) {
      await refreshSnapshot();
      return;
    }
    applySnapshot(next);
    if (next.phase === 'ready' && !next.error && !next.errorCode) {
      clearNotice(`service:mode-pending:${next.mode === 'masquerade' ? 'masquerade' : 'embedded'}`);
    }
    note(next.port ? `服务已就绪，转发口 127.0.0.1:${next.port}` : '服务已启动', 'ok', action);
  } finally {
    restarting = false;
    renderActions();
  }
}

/** 关闭服务：停掉转发口和 OpenCode；关停前会把写入各接入工具的配置一并摘除 */
async function stopService() {
  // Web 版关的是整个进程（面板也一起没），桌面版只停服务、窗口还留着
  const where =
    window.oc.panelShell === 'web'
      ? '\n\n这个 Web 面板也会跟着退出，之后要回终端重新启动。'
      : '\n\n窗口会留着，随时可以点「重启服务」再拉起来。';
  const yes = window.confirm(
    `关闭后转发口会停掉，写入各接入工具的 OC Faucet 配置会被一并摘除。${where}\n\n之后重新启动，在「一键接入」区按需再写入即可。继续吗？`,
  );
  if (!yes) return;
  const action = beginAction('service:stop');
  note('正在关闭服务…', '', action);
  const result = await call('关闭', () => window.oc.stop(), action);
  if (!result) return;

  if (result.stopping) {
    // Web 版：服务连面板一起退出，这个页面不会再收到状态了
    expectedWebStop = true;
    applySnapshot({ ...snapshot, phase: 'idle', error: null, errorCode: null, progress: null, port: null, upstream: { ready: false, baseUrl: null } });
    note('服务已关闭，这个面板也停了，可以直接关掉页面。', 'ok', action);
    return;
  }

  // 桌面版：窗口留着，转发口停了，随时可以点「重启服务」再拉起来
  applySnapshot(result);
  note('服务已关闭。点「启动服务」可以再拉起来。', 'ok', action);
}

async function whereIs(which) {
  const action = beginAction(`path:${which}`);
  const result = await call(
    '查看路径',
    () => (which === 'config' ? window.oc.openZcodeConfig() : window.oc.openLog()),
    action,
  );
  if (!result) return;
  // opened === false 表示这个壳子打不开访达（浏览器版），那就把路径给人自己复制
  note(result.opened === false ? `路径：${result.file}` : `已打开：${result.file}`, 'ok', action);
}

async function loadSettings() {
  const action = beginAction('settings:read');
  const s = await call('读取设置', () => window.oc.getSettings(), action);
  if (!s) return;
  byId('cfg-concurrency').value = s.probeConcurrency;
  byId('cfg-ttl').value = s.probeTtlMinutes;
  byId('cfg-concurrency').setAttribute('aria-invalid', 'false');
  byId('cfg-ttl').setAttribute('aria-invalid', 'false');
  byId('cfg-share-auth').checked = Boolean(s.shareOpencodeAuth);
  byId('cfg-opencode-update').checked = s.opencodeAutoUpdate !== false;
  note('', 'ok', action);
}

/** OpenCode 自动更新开关：单独保存，立即生效（下一轮巡检按新开关走） */
async function toggleOpencodeUpdate() {
  const checkbox = byId('cfg-opencode-update');
  const next = Boolean(checkbox.checked);
  const action = beginAction('settings:opencode-update');
  const saved = await call('保存 OpenCode 自动更新开关', () => window.oc.saveSettings({ opencodeAutoUpdate: next }), action);
  if (!saved) {
    checkbox.checked = !next;
    return;
  }
  note(
    saved.opencodeAutoUpdate !== false
      ? '已开启自动检查：每 24 小时对照一次最新版，发现新版只提示，升级经「检测 OpenCode 更新」确认。'
      : '已关闭自动检查：OpenCode 保持当前版本，仍可随时点「检测 OpenCode 更新」手动查。',
    'ok',
    action,
  );
}

async function saveSettings() {
  const concurrencyInput = byId('cfg-concurrency');
  const ttlInput = byId('cfg-ttl');
  const probeConcurrency = Number(concurrencyInput.value);
  const probeTtlMinutes = Number(ttlInput.value);
  const invalidConcurrency = !Number.isInteger(probeConcurrency) || probeConcurrency < 1 || probeConcurrency > 6;
  const invalidTtl = !Number.isFinite(probeTtlMinutes) || probeTtlMinutes <= 0;
  const action = beginAction('settings:save');

  concurrencyInput.setAttribute('aria-invalid', String(invalidConcurrency));
  ttlInput.setAttribute('aria-invalid', String(invalidTtl));
  if (invalidConcurrency || invalidTtl) {
    const problem = invalidConcurrency && invalidTtl
      ? '检测并发必须是 1–6 的整数，判定有效期必须是大于 0 的有限数字。'
      : invalidConcurrency
        ? '检测并发必须是 1–6 的整数。'
        : '判定有效期必须是大于 0 的有限数字。';
    note(`设置无效：${problem}`, 'error', action);
    return;
  }

  const saved = await call('保存设置', () => window.oc.saveSettings({ probeConcurrency, probeTtlMinutes }), action);
  if (!saved) return;
  clearNotice('settings:read');
  if (Number.isInteger(saved.probeConcurrency)) concurrencyInput.value = saved.probeConcurrency;
  if (Number.isFinite(saved.probeTtlMinutes) && saved.probeTtlMinutes > 0) ttlInput.value = saved.probeTtlMinutes;
  concurrencyInput.setAttribute('aria-invalid', 'false');
  ttlInput.setAttribute('aria-invalid', 'false');
  note('设置已保存', 'ok', action);
}

async function toggleShareAuth() {
  const checkbox = byId('cfg-share-auth');
  const next = Boolean(checkbox.checked);
  const action = beginAction('settings:share-auth');
  if (next && typeof window.confirm === 'function') {
    const yes = window.confirm(
      '确认开启「复用本机 OpenCode 登录态」吗？\n\n' +
      '开启后仅从本机 OpenCode 认证中同步 opencode 官方通道账号（绝不读取或复制任何第三方付费 API Key）。\n' +
      '提示：与本机共享账号后会按同一账号统计免费额度，部分场景需要“重启”服务后完全生效。'
    );
    if (!yes) {
      checkbox.checked = false;
      note('已取消开启登录态复用', '', action);
      return;
    }
  }
  const saved = await call('保存登录态共享设置', () => window.oc.saveSettings({ shareOpencodeAuth: next }), action);
  if (!saved) {
    checkbox.checked = !next;
    return;
  }
  clearNotice('settings:read');
  const active = Boolean(saved.shareOpencodeAuth);
  checkbox.checked = active;
  const needsRestart = snapshot.mode === 'embedded' && snapshot.phase === 'ready';
  note(
    active
      ? (needsRestart ? '已开启复用本机 OpenCode 登录态（仅 opencode 账号）；内嵌模式请点顶部“重启”后生效' : '已开启复用本机 OpenCode 登录态（仅 opencode 账号）')
      : (needsRestart ? '已关闭登录态复用并恢复隔离；内嵌模式请点顶部“重启”后生效' : '已关闭登录态复用并恢复隔离'),
    'ok',
    action
  );
}

/* ------------------------------------------------------------------ */
/* 应用更新（桌面壳专属；Web 壳没有这组接口，相关入口一开始就是藏着的）  */
/* ------------------------------------------------------------------ */

const updateSupported = typeof window.oc.getUpdateState === 'function';
let updateState = null;
/** 上一帧更新状态：用来分辨「新发现新版」和「取消下载/检查失败退回确认态」 */
let lastUpdateUiStatus = null;

function humanBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 || value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

function openUpdateDialog() {
  openModal(byId('update-dialog'));
}

function closeUpdateDialog() {
  closeModal(byId('update-dialog'));
}

/** 按主进程推来的更新状态重画弹窗。自动弹出的时机：发现新版、下载结束（无论成败）。 */
function renderUpdateDialog(state) {
  const dialog = byId('update-dialog');
  const title = byId('update-title');
  const lead = byId('update-lead');
  const notesBox = byId('update-notes-box');
  const notes = byId('update-notes');
  const progress = byId('update-progress');
  const fill = byId('update-progress-fill');
  const progressText = byId('update-progress-text');
  const error = byId('update-error');
  const later = byId('update-later');
  const confirm = byId('update-confirm');
  const cancel = byId('update-cancel');
  const retry = byId('update-retry');
  const openNotes = byId('update-open-notes');
  const showFile = byId('update-show-file');

  const show = (node, visible) => {
    node.hidden = !visible;
  };

  const previous = lastUpdateUiStatus;
  lastUpdateUiStatus = state.status;

  if (state.status === 'available') {
    title.textContent = '发现新版本';
    lead.textContent = `当前 ${state.currentVersion} → 新版 ${state.latestVersion}。点「立即更新」会把安装包下载到系统的「下载」文件夹（${state.assetName}），下好后自动启动安装。`;
    notes.textContent = state.releaseNotes?.trim() || '（这次发布没有写更新说明）';
    show(notesBox, true);
    show(progress, false);
    show(error, false);
    show(later, true);
    show(openNotes, true);
    show(showFile, false);
    show(retry, false);
    show(cancel, false);
    confirm.disabled = false;
    show(confirm, true);
    // 真正新发现时才自动弹；取消下载、检查失败退回确认态时不追着用户弹
    if (!dialog.open && previous !== 'downloading' && previous !== 'available') openUpdateDialog();
    return;
  }

  // 下载中 / 下载结束：只更新已经打开的弹窗，不追着用户弹
  if (state.status === 'downloading') {
    const total = state.totalBytes;
    const done = humanBytes(state.downloadedBytes);
    const percent = total > 0 ? Math.min(100, Math.round((state.downloadedBytes / total) * 100)) : null;
    fill.style.width = percent === null ? '100%' : `${percent}%`;
    progressText.textContent = percent === null
      ? `正在下载… ${done}`
      : `正在下载… ${percent}%（${done} / ${humanBytes(total)}）`;
    title.textContent = '正在下载新版本';
    lead.textContent = `新版 ${state.latestVersion} 下载到「下载」文件夹，完成后自动启动安装。`;
    show(notesBox, false);
    show(progress, true);
    show(error, false);
    show(later, false);
    show(openNotes, false);
    show(showFile, false);
    show(retry, false);
    show(cancel, true);
    show(confirm, false);
    return;
  }

  if (state.status === 'ready') {
    title.textContent = state.launched ? '安装包已启动' : '安装包已就绪';
    lead.textContent = state.launched
      ? `新版 ${state.latestVersion} 的安装包已放入「下载」文件夹并尝试启动安装。按系统提示完成安装即可，本应用不需要先退出。`
      : `新版 ${state.latestVersion} 的安装包已放入「下载」文件夹，但系统没有自动打开它。可以点下面按钮定位文件，双击手动安装。`;
    show(notesBox, false);
    show(progress, false);
    show(error, false);
    show(later, true);
    later.textContent = '关闭';
    show(openNotes, false);
    show(showFile, true);
    show(retry, false);
    show(cancel, false);
    show(confirm, false);
    openUpdateDialog();
    return;
  }

  if (state.status === 'error') {
    title.textContent = '下载失败';
    lead.textContent = `新版 ${state.latestVersion} 没有下载成功，网络恢复后可以重试，或直接去发布页手动下载。`;
    error.textContent = state.error ?? '';
    show(notesBox, false);
    show(progress, false);
    show(error, Boolean(state.error));
    show(later, true);
    later.textContent = '关闭';
    show(openNotes, true);
    show(showFile, false);
    show(retry, true);
    show(cancel, false);
    show(confirm, false);
    openUpdateDialog();
    return;
  }

  // 其它状态（空闲 / 检查中 / 已最新）：弹窗若还开着就收掉
  if (dialog.open) {
    later.textContent = '稍后再说';
    closeUpdateDialog();
  }
}

function receiveUpdateState(state) {
  if (!state || typeof state !== 'object') return;
  updateState = state;
  if (state.status !== 'error') {
    clearNotice('update:download');
  }
  if (state.status === 'available' || state.status === 'up-to-date' || state.status === 'ready') {
    clearNotice('update:check');
  }
  const version = byId('app-version');
  if (state.currentVersion) {
    // 就地反馈：结论直接缀在版本号后面——顶部 note 会被存活错误吞掉、且 6 秒即逝
    const suffix = state.status === 'up-to-date'
      ? ' · 已是最新'
      : state.status === 'available' && state.latestVersion
        ? ` · 有新版 v${state.latestVersion}`
        : '';
    version.textContent = `版本 ${state.currentVersion}${suffix}`;
  }
  renderUpdateDialog(state);
}

async function startUpdateDownload() {
  byId('update-confirm').disabled = true;
  await call('下载更新', () => window.oc.downloadUpdate(), beginAction('update:download'));
  // 结果经 oc:update-state 推送回来重画弹窗；这里不用再处理
}

async function checkForUpdates() {
  const button = byId('act-check-update');
  const idleLabel = button.textContent;
  const version = byId('app-version');
  const baseVersion = version.textContent;
  button.disabled = true;
  button.textContent = '检测中…';
  const action = beginAction('update:check');
  try {
    // 更新器抛出的错误已自带完整的「检查更新失败：…」中文文案，
    // 不走 call 的自动前缀——那会叠成两遍「检查更新失败：」
    const state = await window.oc.checkForUpdates();
    if (state.status === 'up-to-date') note(`已是最新版本（${state.currentVersion}）`, 'ok', action);
    // 发现新版本时弹窗会由状态推送自动打开，版本 hint 也会就地标「有新版」
  } catch (error) {
    version.textContent = `${baseVersion} · 检查失败，稍后再试`;
    note(String(error?.message ?? error), 'error', action);
  } finally {
    button.disabled = false;
    button.textContent = idleLabel;
  }
}

function wireUpdate() {
  byId('update-later').addEventListener('click', () => {
    byId('update-later').textContent = '稍后再说';
    byId('update-error').hidden = true;
    clearNotice('update:download');
    closeUpdateDialog();
  });
  byId('update-confirm').addEventListener('click', startUpdateDownload);
  byId('update-cancel').addEventListener('click', () => {
    window.oc.cancelUpdate();
  });
  byId('update-retry').addEventListener('click', () => {
    window.oc.downloadUpdate().catch(() => {});
  });
  byId('update-open-notes').addEventListener('click', () => {
    window.oc.openReleasePage().catch(() => {});
  });
  byId('update-show-file').addEventListener('click', () => {
    window.oc.showDownloadedFile().catch(() => {});
  });
  byId('update-dialog').addEventListener('cancel', (event) => {
    // Esc / 点击背景关闭弹窗：下载不被打断，状态推送来了会照常更新
    event.preventDefault();
    byId('update-later').textContent = '稍后再说';
    byId('update-error').hidden = true;
    clearNotice('update:download');
    closeUpdateDialog();
  });
  byId('act-check-update').addEventListener('click', checkForUpdates);
}

function initUpdate() {
  if (!updateSupported) return;
  byId('app-version').hidden = false;
  byId('act-check-update').hidden = false;
  wireUpdate();
  window.oc.onUpdateState(receiveUpdateState);
  window.oc
    .getUpdateState()
    .then((state) => receiveUpdateState(state))
    .catch(() => {});
}

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

function wire() {
  byId('act-read').addEventListener('click', readModels);
  byId('act-test').addEventListener('click', () => testAll(false));
  byId('act-retest').addEventListener('click', () => testAll(true));
  byId('notice-dismiss').addEventListener('click', dismissNotice);
  byId('hidden-toggle').addEventListener('click', () => {
    hiddenExpanded = !hiddenExpanded;
    renderHiddenList();
  });
  byId('hidden-add-btn').addEventListener('click', () => blockModelById(byId('hidden-id-input').value));
  byId('hidden-id-input').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') return blockModelById(byId('hidden-id-input').value);
  });
  byId('opencode-banner-install').addEventListener('click', openOpencodeInstall);
  byId('opencode-banner-switch').addEventListener('click', () => switchUpstreamMode('masquerade'));
  byId('opencode-banner-retry').addEventListener('click', checkOpencodeNow);
  byId('opencode-banner-dismiss').addEventListener('click', () => {
    opencodeWarningDismissed = true;
    renderOpencodeBanner();
  });
  byId('opencode-install-open').addEventListener('click', openOpencodeInstall);
  byId('opencode-install-retry').addEventListener('click', checkOpencodeNow);
  byId('opencode-install-switch').addEventListener('click', async () => {
    closeModal(byId('opencode-install-dialog'));
    await switchUpstreamMode('masquerade');
  });
  byId('opencode-install-later').addEventListener('click', () => {
    closeModal(byId('opencode-install-dialog'));
  });
  byId('opencode-install-dialog').addEventListener('cancel', (event) => {
    event.preventDefault();
    closeModal(byId('opencode-install-dialog'));
  });
  byId('act-config-path').addEventListener('click', () => whereIs('config'));
  byId('act-log-path').addEventListener('click', () => whereIs('log'));
  byId('act-restart').addEventListener('click', restartService);
  byId('act-stop').addEventListener('click', stopService);
  byId('mode-embedded').addEventListener('click', () => switchUpstreamMode('embedded'));
  byId('mode-masquerade').addEventListener('click', () => switchUpstreamMode('masquerade'));
  byId('act-lan').addEventListener('click', toggleLanAccess);
  byId('act-lan-info').addEventListener('click', showLanConfig);
  byId('lan-close').addEventListener('click', () => {
    clearNotice('network:lan-info');
    closeModal(byId('lan-dialog'));
  });
  byId('cfg-save').addEventListener('click', saveSettings);
  for (const cfgId of ['cfg-concurrency', 'cfg-ttl']) {
    byId(cfgId).addEventListener('input', (event) => {
      event.currentTarget.setAttribute('aria-invalid', 'false');
      clearNotice('settings:save');
    });
  }
  byId('cfg-share-auth').addEventListener('change', toggleShareAuth);
  byId('cfg-opencode-update').addEventListener('change', toggleOpencodeUpdate);
  byId('act-opencode-update').addEventListener('click', checkOpencodeUpdateFlow);

  // 状态栏的 BaseURL 复制；转发口没起来时按钮是灰的，走不到这里
  byId('act-copy-endpoint').addEventListener('click', async (event) => {
    if (!snapshot.port) return;
    flashCopied(event.currentTarget, await copyText(`http://127.0.0.1:${snapshot.port}`));
  });

  // 密钥位：显示/打码切换、复制明文、编辑保存
  byId('act-key-show').addEventListener('click', () => {
    keyShown = !keyShown;
    renderKey();
  });
  byId('act-key-copy').addEventListener('click', async (event) => {
    if (!apiKey) return;
    flashCopied(event.currentTarget, await copyText(apiKey));
  });
  byId('act-key-edit').addEventListener('click', () => {
    keyEditing = true;
    renderKey();
    byId('key-input').focus?.();
  });
  byId('act-key-save').addEventListener('click', saveApiKey);
  byId('act-key-cancel').addEventListener('click', () => {
    keyEditing = false;
    clearNotice('key:save');
    renderKey();
  });
  byId('key-input').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') saveApiKey();
    if (event.key === 'Escape') {
      keyEditing = false;
      clearNotice('key:save');
      renderKey();
    }
  });
}

function start() {
  initTheme();
  wire();
  initUpdate();
  renderKey(); // 密钥还没拉到：先画打码态，按钮置灰

  window.oc.onState(receiveSnapshot, handleWebConnectionError);

  // 桌面壳的 onState 只是被动收主进程推送（动作后才发），闲置时外部手改目标配置
  // 不会反映上来；Web 壳的 onState 自己就在 1.5s 轮询（web/web-client.js），不用补。
  // 所以只有非 Web 壳在这里起同样的轮询；页面藏起来就停表，回前台再续，别在后台空转。
  if (window.oc.panelShell !== 'web') {
    let pollTimer = null;
    const startPolling = () => {
      if (pollTimer === null) pollTimer = setInterval(refreshSnapshot, 1500);
    };
    const stopPolling = () => {
      clearInterval(pollTimer);
      pollTimer = null;
    };
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stopPolling();
      else startPolling();
    });
    startPolling();
  }

  refreshSnapshot().then(loadSettings).then(loadApiKey);
}

document.addEventListener('DOMContentLoaded', start);
