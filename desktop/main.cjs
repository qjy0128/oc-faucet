/**
 * OC Faucet 桌面应用主进程（Electron）。
 *
 * 职责：
 *   1. 起/停后台的 Bridge（OpenCode + 本机转发口）
 *   2. 提供窗口与托盘
 *   3. 通过受限 IPC 把状态给渲染进程，把固定动作接回来
 *
 * 安全约定：渲染进程永远不能指定任意命令；密钥只经 oc:get-api-key / oc:set-api-key
 * 这一对通道显式读改（用户已确认的有意取舍），状态推送里不携带。
 * 它能做的只有下面 IPC_CHANNELS 里列出的那几件事。
 */
const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, shell, dialog } = require('electron');
const path = require('node:path');
const { createUpdater } = require('./updater.cjs');

// 应用只能保留一个进程。Windows 上从快捷方式重复打开时，第二个进程给出明确提示后退出。
// requestSingleInstanceLock 必须在 app.whenReady() 之前调用，才能拦截启动阶段的重复进程。
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  // 等 Electron ready 后再弹窗，确保 Windows 上的提示可靠显示。
  app.whenReady().then(() => {
    dialog.showErrorBox('OC Faucet', '当前软件已在运行中');
    app.quit();
  });
} else {
  app.on('second-instance', () => {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
}

/** 允许的 IPC 通道。只有这些会被接。 */
const IPC_CHANNELS = [
  'oc:state',
  'oc:refresh',
  'oc:probe',
  'oc:probe-one',
  'oc:import',
  'oc:uninstall',
  'oc:install-target',
  'oc:uninstall-target',
  'oc:set-model-context-window',
  'oc:set-model-blocked',
  'oc:check-opencode',
  'oc:check-opencode-update',
  'oc:apply-opencode-update',
  'oc:open-opencode-install',
  'oc:get-api-key',
  'oc:set-api-key',
  'oc:settings',
  'oc:save-settings',
  'oc:set-upstream-mode',
  'oc:lan-access',
  'oc:lan-info',
  'oc:open-zcode-config',
  'oc:open-log',
  'oc:restart',
  'oc:stop',
  // 应用更新（检查/下载/安装都在主进程，界面只收状态和按固定按钮）
  'oc:update-state',
  'oc:check-update',
  'oc:download-update',
  'oc:cancel-update',
  'oc:open-release-page',
  'oc:show-downloaded-file',
];

let win = null;
let tray = null;
let bridge = null;
let updater = null;
let quitting = false;
let autoUpdateChecked = false;

/** 动态 import ESM 的编排层（主进程是 CJS，桥是 ESM） */
async function loadBridge() {
  const url = pathToFileURL(path.join(__dirname, '..', 'src', 'main.js')).href;
  const { Bridge } = await import(url);
  return new Bridge({ log: (line) => console.log('[oc]', line) });
}

function pathToFileURL(p) {
  return require('node:url').pathToFileURL(p);
}

/**
 * 窗口（重新）打开时，服务若没在跑（上次停过 / 启动失败过），自动后台拉起。
 * 幂等：starting / ready 一律跳过；体检不自动跑（要花额度），拉起目录即可用。
 */
async function ensureServiceRunning() {
  if (!bridge || !bridge.snapshot) return;
  let snap;
  try {
    snap = bridge.snapshot();
  } catch {
    return;
  }
  if (snap.phase !== 'idle' && snap.phase !== 'error') return;
  console.log('[oc] 服务未在运行，自动后台启动');
  try {
    await bridge.start();
    await bridge.refresh?.().catch(() => {});
    pushState();
  } catch (error) {
    console.error('[oc] 自动启动服务失败：', error);
    pushState();
  }
}

/** macOS 的 Dock 图标：Electron 直跑不会自动用 icon.png，得显式设（其它平台用打包配置，跳过） */
function setDockIcon() {
  if (process.platform !== 'darwin' || !app.dock) return;
  try {
    const icon = nativeImage.createFromPath(path.join(__dirname, 'icon.png'));
    if (!icon.isEmpty()) app.dock.setIcon(icon);
  } catch {
    /* Dock 图标设不上不影响功能 */
  }
}

function createWindow() {
  const hideWindowMenu = process.platform !== 'darwin';
  win = new BrowserWindow({
    width: 1040,
    height: 700,
    minWidth: 820,
    minHeight: 560,
    title: 'OC Faucet',
    backgroundColor: '#0f1115',
    autoHideMenuBar: hideWindowMenu,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  // Windows / Linux 不显示 Electron 默认的 File/Edit/View/Window 窗口内菜单栏；macOS 保留顶部系统菜单以支持复制粘贴等快捷键
  if (hideWindowMenu) {
    win.setMenuBarVisibility(false);
    win.removeMenu();
  }
  win.loadFile(path.join(__dirname, 'index.html'));
  win.on('close', (event) => {
    // 关窗口 ≠ 退出：继续在托盘里跑，否则已接入工具里的模型会断。
    if (!quitting) {
      event.preventDefault();
      win.hide();
    }
  });
  return win;
}

function createTray() {
  const iconPath = path.join(__dirname, 'trayTemplate.png');
  let image = nativeImage.createFromPath(iconPath);
  if (image.isEmpty()) image = nativeImage.createEmpty();
  tray = new Tray(image);
  tray.setToolTip('OC Faucet');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '打开控制面板', click: () => { win?.show(); win?.focus(); } },
      { type: 'separator' },
      {
        label: '退出',
        click: async () => {
          quitting = true;
          try {
            await bridge?.stop({ uninstall: true });
          } catch (error) {
            console.error('[oc] 退出时清理失败：', error);
          }
          app.exit(0);
        },
      },
    ]),
  );
  tray.on('click', () => { win?.show(); win?.focus(); });
}

/** 广播状态给窗口 */
function pushState() {
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.send('oc:state', bridge.snapshot());
  } catch {
    /* 窗口可能正好在关 */
  }
}

/** 组装更新器：版本比较、24 小时节流、下载校验、启动安装器都在这里面做 */
function setupUpdater() {
  updater = createUpdater({
    currentVersion: app.getVersion(),
    stateFile: path.join(app.getPath('userData'), 'update-state.json'),
    downloadDir: app.getPath('downloads'),
    openPath: (file) => shell.openPath(file),
    onState: pushUpdateState,
  });
}

let lastUpdatePushAt = 0;
let lastUpdateStatus = null;

/** 下载进度的推送会一截一截地来：非终态在 150ms 内只发一帧，终态永远直达 */
function pushUpdateState(state) {
  if (!win || win.isDestroyed()) return;
  const now = Date.now();
  const terminal = ['available', 'ready', 'error'].includes(state.status);
  if (!terminal && state.status === lastUpdateStatus && now - lastUpdatePushAt < 150) return;
  lastUpdateStatus = state.status;
  lastUpdatePushAt = now;
  try {
    win.webContents.send('oc:update-state', state);
  } catch {
    /* 窗口可能正好在关 */
  }
}

function registerIpc() {
  // 渲染进程主动要状态时先实读一遍各目标配置再回快照（pushState 是推送通道，不动）
  ipcMain.handle('oc:state', async () => {
    await Promise.all([
      bridge.listTargetStates(),
      bridge.checkOpencodeEnv(),
    ]);
    return bridge.snapshot();
  });

  ipcMain.handle('oc:refresh', async () => {
    const models = await bridge.refresh();
    pushState();
    return { models: models.length };
  });

  ipcMain.handle('oc:probe', async (_e, { force } = {}) => {
    // 体检期间定时推状态，让界面能看到进度
    const timer = setInterval(pushState, 400);
    try {
      const results = await bridge.probe({ force: Boolean(force) });
      const summary = results.reduce((acc, r) => {
        acc[r.verdict] = (acc[r.verdict] ?? 0) + 1;
        return acc;
      }, {});
      return { summary, results: results.map((r) => ({ id: r.model.id, verdict: r.verdict, note: r.note })) };
    } finally {
      clearInterval(timer);
      pushState();
    }
  });

  ipcMain.handle('oc:probe-one', async (_e, { id }) => {
    // 桥自己负责忽略缓存、更新判定，界面只要结果
    return bridge.probeOne(id);
  });

  ipcMain.handle('oc:import', async () => {
    const result = await bridge.import();
    pushState();
    return result;
  });

  ipcMain.handle('oc:uninstall', async () => {
    const result = await bridge.uninstall();
    pushState();
    return result;
  });

  ipcMain.handle('oc:install-target', async (_e, payload) => {
    // 兼容两种调用：老形状直接传 id，新形状传 { id, modelIds }
    const id = typeof payload === 'string' ? payload : payload?.id;
    const modelIds = typeof payload === 'object' && payload ? payload.modelIds : undefined;
    const result = await bridge.installTarget(id, { modelIds });
    pushState();
    return result;
  });

  ipcMain.handle('oc:uninstall-target', async (_e, id) => {
    const result = await bridge.uninstallTarget(id);
    pushState();
    return result;
  });

  ipcMain.handle('oc:set-model-context-window', async (_e, { id, value } = {}) => {
    const result = await bridge.setModelContextWindow(id, value);
    pushState();
    return result;
  });

  ipcMain.handle('oc:set-model-blocked', async (_e, { id, blocked } = {}) => {
    const result = await bridge.setModelBlocked(id, blocked !== false);
    pushState();
    return result;
  });

  ipcMain.handle('oc:check-opencode', async () => {
    const status = await bridge.checkOpencodeEnv({ force: true });
    pushState();
    return status;
  });

  // OpenCode 更新：手动检测（对照 npm）与确认后的升级（官方 upgrade + 重启服务）
  ipcMain.handle('oc:check-opencode-update', async () => {
    const result = await bridge.checkOpencodeUpdate();
    pushState();
    return result;
  });

  ipcMain.handle('oc:apply-opencode-update', async () => {
    const result = await bridge.upgradeOpencodeNow();
    pushState();
    return result;
  });

  ipcMain.handle('oc:open-opencode-install', async () => {
    await shell.openExternal('https://opencode.ai');
    return { url: 'https://opencode.ai', opened: true };
  });

  // 密钥只在界面显式读改时经这一对通道走，状态推送里不携带
  ipcMain.handle('oc:get-api-key', async () => ({ key: await bridge.getApiKey() }));

  ipcMain.handle('oc:set-api-key', async (_e, key) => {
    const result = await bridge.setApiKey(key);
    // 换密钥会级联重写已写入的目标，把最新状态推给界面
    pushState();
    return result;
  });

  ipcMain.handle('oc:settings', () => bridge.readSettings());

  ipcMain.handle('oc:save-settings', async (_e, patch) => {
    const next = await bridge.saveSettings(patch);
    return next;
  });

  // 切换上游方案（内嵌 ⇄ 伪装）：切换在桥里热完成，转发口不动
  ipcMain.handle('oc:set-upstream-mode', async (_e, mode) => {
    const result = await bridge.setUpstreamMode(mode);
    pushState();
    return result;
  });

  // 路由器广播：开/关转发口对局域网开放（同一端口热重绑）
  ipcMain.handle('oc:lan-access', async (_e, enabled) => {
    const result = await bridge.setLanAccess(enabled);
    pushState();
    return result;
  });

  // 局域网接入信息（地址、密钥、模型 id）：面板弹窗用
  ipcMain.handle('oc:lan-info', async () => bridge.lanInfo());

  ipcMain.handle('oc:open-zcode-config', async () => {
    const file = bridge.zcodeConfigPath();
    shell.showItemInFolder(file);
    return { file };
  });

  ipcMain.handle('oc:open-log', async () => {
    shell.showItemInFolder(bridge.requestsLogPath());
    return { file: bridge.requestsLogPath() };
  });

  ipcMain.handle('oc:restart', async () => {
    // 只重启转发口和 OpenCode，窗口不动；各接入工具的配置也不动
    const snapshot = await bridge.restart();
    pushState();
    return snapshot;
  });

  ipcMain.handle('oc:stop', async () => {
    // 正常停止：先摘掉各接入目标里我们写入的配置，再关转发口和 OpenCode。
    // 窗口留着——托盘应用里点「重启服务」就能再拉起来，之后按需重新写入。
    await bridge.stop({ uninstall: true });
    pushState();
    return bridge.snapshot();
  });

  // —— 应用更新：界面只能查询、点按钮，不能指定任何 URL 或路径 ——

  ipcMain.handle('oc:update-state', () => updater.getState());

  // 手动检查绕过 24 小时节流；失败把中文原因抛给界面（preload 会剥 IPC 的壳）
  ipcMain.handle('oc:check-update', async () => {
    await updater.checkForUpdates({ manual: true });
    return updater.getState();
  });

  ipcMain.handle('oc:download-update', () => updater.downloadAndOpen());

  ipcMain.handle('oc:cancel-update', () => updater.cancelDownload());

  // 打开发布页 / 定位已下载的安装包：地址和路径都来自主进程刚查到的状态，界面传不了
  ipcMain.handle('oc:open-release-page', () => {
    const { releaseUrl } = updater.getState();
    if (releaseUrl) shell.openExternal(releaseUrl);
    return { opened: Boolean(releaseUrl) };
  });

  ipcMain.handle('oc:show-downloaded-file', () => {
    const { filePath } = updater.getState();
    if (filePath) shell.showItemInFolder(filePath);
    return { file: filePath ?? null };
  });
}

app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) return;
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null);
  }
  setDockIcon();
  setupUpdater();
  createWindow();
  createTray();
  registerIpc();

  // 首次窗口加载完成后查一轮更新（24 小时内只自动查一次）；失败只记日志，不打扰启动
  win.webContents.on('did-finish-load', () => {
    if (autoUpdateChecked) return;
    autoUpdateChecked = true;
    updater
      .checkForUpdates()
      .catch((error) => console.error('[oc] 自动检查更新失败：', error.message));
  });

  try {
    bridge = await loadBridge();
    // 打开窗口后先立刻检查一次本机 OpenCode 安装与运行情况，不等服务启动完成
    await bridge.checkOpencodeEnv({ force: true });
    // 先给界面一个"正在启动"的状态，避免窗口白屏
    pushState();
    await bridge.start();
    await bridge.checkOpencodeEnv({ force: true });
    pushState();

    // 启动后自动跑一轮：拉目录 → 体检
    await bridge.refresh();
    pushState();
    await bridge.probe({ force: false });
    pushState();
  } catch (error) {
    console.error('[oc] 启动失败：', error);
    pushState();
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else { win?.show(); win?.focus(); }
    // 重开窗口时服务可能没在跑（上次停过/启动失败）：自动后台拉起，
    // 避免接入工具因为没人监听端口而集体失灵
    void ensureServiceRunning();
  });
});

app.on('window-all-closed', () => {
  // 托盘应用：关窗口不退出
});

app.on('before-quit', async (event) => {
  if (quitting) return;
  quitting = true;
  event.preventDefault();
  updater?.cancelDownload();
  try {
    await bridge?.stop({ uninstall: true });
  } catch (error) {
    console.error('[oc] 退出清理失败：', error);
  }
  app.exit(0);
});
