const { app, BrowserWindow, ipcMain, session, Menu, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');
const { initASR, feedAudio, stopRecognition, destroyASR } = require('./lib/asr');
const { loadLexicon, analyzeText } = require('./lib/lexicon');
const { sendFeedback, sendReport, testConnection } = require('./lib/ai-feedback');

// 覆盖应用显示名称（菜单栏、Dock、任务栏、窗口标题）
app.setName('宇宙无敌表达训练');

let mainWindow;
let settingsWindow;
let promptEditorWindow;
let asrReady = false;

// Custom prompt 文件路径
function getCustomPromptPath() {
  return path.join(app.getPath('userData'), 'custom-prompt.json');
}

function loadCustomPrompt() {
  const p = getCustomPromptPath();
  if (fs.existsSync(p)) {
    try { return JSON.parse(fs.readFileSync(p, 'utf-8')); } catch(e) { return null; }
  }
  return null;
}

function saveCustomPrompt(data) {
  fs.writeFileSync(getCustomPromptPath(), JSON.stringify(data, null, 2));
}

// 各 Provider 的默认配置
const DEFAULT_PROVIDER_CONFIGS = {
  openai: { apiKey: '', model: 'gpt-4o-mini' },
  deepseek: { apiKey: '', model: 'deepseek-chat' },
  ollama: { ollamaUrl: 'http://localhost:11434', model: 'qwen2.5:7b' },
  custom: { apiKey: '', baseUrl: '', model: '' }
};

// 设置文件路径
function getSettingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function loadSettings() {
  const settingsPath = getSettingsPath();
  if (fs.existsSync(settingsPath)) {
    const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));

    // 解密所有 provider 的敏感字段
    if (raw.providers && safeStorage.isEncryptionAvailable()) {
      for (const provider of Object.keys(raw.providers)) {
        const providerConfig = raw.providers[provider];

        // 解密 apiKey
        if (providerConfig._apiKeyEncrypted && providerConfig.apiKey) {
          try {
            const buffer = Buffer.from(providerConfig.apiKey, 'base64');
            providerConfig.apiKey = safeStorage.decryptString(buffer);
          } catch (error) {
            console.error(`[Settings] 解密 ${provider} API Key 失败:`, error);
            providerConfig.apiKey = ''; // 解密失败则清空
          }
          delete providerConfig._apiKeyEncrypted; // 移除标记
        }

        // 解密 custom baseUrl
        if (providerConfig._baseUrlEncrypted && providerConfig.baseUrl) {
          try {
            const buffer = Buffer.from(providerConfig.baseUrl, 'base64');
            providerConfig.baseUrl = safeStorage.decryptString(buffer);
          } catch (error) {
            console.error(`[Settings] 解密 custom baseUrl 失败:`, error);
            providerConfig.baseUrl = '';
          }
          delete providerConfig._baseUrlEncrypted;
        }
      }
    }

    // 兼容旧版扁平结构 → 迁移到 per-provider 结构
    if (!raw.providers) {
      const migrated = {
        provider: raw.provider || 'deepseek',
        providers: {
          openai: { ...DEFAULT_PROVIDER_CONFIGS.openai },
          deepseek: { ...DEFAULT_PROVIDER_CONFIGS.deepseek },
          ollama: { ...DEFAULT_PROVIDER_CONFIGS.ollama },
          custom: { ...DEFAULT_PROVIDER_CONFIGS.custom }
        }
      };
      // 将旧字段迁移到对应 provider
      const p = migrated.provider;
      if (raw.apiKey) migrated.providers[p].apiKey = raw.apiKey;
      if (raw.model) migrated.providers[p].model = raw.model;
      if (raw.ollamaUrl) migrated.providers.ollama.ollamaUrl = raw.ollamaUrl;
      if (raw.customEndpoint) migrated.providers.custom.baseUrl = raw.customEndpoint;
      if (raw.customModel) migrated.providers.custom.model = raw.customModel;
      saveSettings(migrated); // 保存时会自动加密
      return migrated;
    }
    // 确保每个 provider 都有完整的默认字段
    for (const key of Object.keys(DEFAULT_PROVIDER_CONFIGS)) {
      if (!raw.providers[key]) {
        raw.providers[key] = { ...DEFAULT_PROVIDER_CONFIGS[key] };
      } else {
        raw.providers[key] = { ...DEFAULT_PROVIDER_CONFIGS[key], ...raw.providers[key] };
      }
    }
    return raw;
  }
  return {
    provider: 'deepseek',
    providers: JSON.parse(JSON.stringify(DEFAULT_PROVIDER_CONFIGS))
  };
}

function saveSettings(settings) {
  const settingsPath = getSettingsPath();

  // 深拷贝,避免修改原对象
  const settingsToSave = JSON.parse(JSON.stringify(settings));

  // 加密所有 provider 的敏感字段
  if (settingsToSave.providers && safeStorage.isEncryptionAvailable()) {
    for (const provider of Object.keys(settingsToSave.providers)) {
      const providerConfig = settingsToSave.providers[provider];

      // 加密 apiKey
      if (providerConfig.apiKey && providerConfig.apiKey.trim()) {
        try {
          const encrypted = safeStorage.encryptString(providerConfig.apiKey);
          providerConfig.apiKey = encrypted.toString('base64');
          providerConfig._apiKeyEncrypted = true; // 标记已加密
        } catch (error) {
          console.error(`[Settings] 加密 ${provider} API Key 失败:`, error);
          // 加密失败则保持明文(降级处理)
        }
      }

      // 加密 custom provider 的 baseUrl (也包含敏感信息)
      if (provider === 'custom' && providerConfig.baseUrl && providerConfig.baseUrl.trim()) {
        try {
          const encrypted = safeStorage.encryptString(providerConfig.baseUrl);
          providerConfig.baseUrl = encrypted.toString('base64');
          providerConfig._baseUrlEncrypted = true;
        } catch (error) {
          console.error(`[Settings] 加密 custom baseUrl 失败:`, error);
        }
      }
    }
  }

  fs.writeFileSync(settingsPath, JSON.stringify(settingsToSave, null, 2));
  console.log('[Settings] 配置已保存(API Key 已加密)');
}

/** 获取当前选中 provider 的配置 */
function getCurrentProviderSettings(settings) {
  const config = settings.providers[settings.provider];
  return config || DEFAULT_PROVIDER_CONFIGS[settings.provider] || {};
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    backgroundColor: '#000000',
    title: '宇宙无敌表达训练',
    titleBarStyle: 'hiddenInset',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));
  mainWindow.setFullScreenable(true);

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function createPromptEditorWindow() {
  if (promptEditorWindow) {
    promptEditorWindow.focus();
    return;
  }

  promptEditorWindow = new BrowserWindow({
    width: 720,
    height: 700,
    resizable: true,
    backgroundColor: '#1a1a1a',
    titleBarStyle: 'hiddenInset',
    parent: mainWindow,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  promptEditorWindow.loadFile(path.join(__dirname, 'src', 'prompt-editor.html'));

  promptEditorWindow.on('closed', () => {
    promptEditorWindow = null;
  });
}

function createSettingsWindow() {
  if (settingsWindow) {
    settingsWindow.focus();
    return;
  }

  settingsWindow = new BrowserWindow({
    width: 600,
    height: 500,
    resizable: false,
    backgroundColor: '#1a1a1a',
    titleBarStyle: 'hiddenInset',
    parent: mainWindow,
    modal: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  settingsWindow.loadFile(path.join(__dirname, 'src', 'settings.html'));

  settingsWindow.on('closed', () => {
    settingsWindow = null;
  });
}

// App lifecycle
app.whenReady().then(() => {
  // macOS 需要显式创建应用菜单，否则菜单栏显示默认的 "Electron"
  // Windows/Linux 上此菜单同样适用，macOS 专属角色（hide/hideOthers）会自动生效
  const appMenuTemplate = [
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' }
      ]
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' }
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(appMenuTemplate));

  // 加载词库
  loadLexicon();

  createMainWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// 应用退出前清理 ASR 资源
app.on('before-quit', () => {
  console.log('[App] 应用退出,清理 ASR 资源...');
  destroyASR();
});

// IPC Handlers

/**
 * IPC 错误边界包装器
 * 统一捕获异常,防止渲染进程卡死
 * @param {Function} handler - IPC handler 函数
 * @returns {Function} - 包装后的 handler
 */
function wrapIPCHandler(handler) {
  return async (event, ...args) => {
    try {
      const result = await handler(event, ...args);
      // 如果 handler 已经返回了 { success: boolean } 格式,直接返回
      if (result && typeof result === 'object' && 'success' in result) {
        return result;
      }
      // 否则包装成成功响应
      return { success: true, data: result };
    } catch (error) {
      console.error('[IPC Error]', error);

      // 如果是结构化错误(如模型缺失),传递完整的 details
      const response = {
        success: false,
        error: error.message || '未知错误',
        code: error.code, // 错误代码(如 'model_files_missing')
        stack: process.env.NODE_ENV === 'development' ? error.stack : undefined
      };

      // 传递额外的错误详情(如下载链接、缺失文件列表)
      if (error.details) {
        Object.assign(response, error.details);
      }

      return response;
    }
  };
}

// 设置相关
ipcMain.handle('get-settings', wrapIPCHandler(() => {
  return loadSettings();
}));

ipcMain.handle('save-settings', wrapIPCHandler((event, settings) => {
  saveSettings(settings);
  return { success: true };
}));

ipcMain.handle('open-settings', wrapIPCHandler(() => {
  createSettingsWindow();
  return { success: true };
}));

// Prompt编辑器相关
ipcMain.handle('open-prompt-editor', wrapIPCHandler(() => {
  createPromptEditorWindow();
  return { success: true };
}));

ipcMain.handle('get-custom-prompt', wrapIPCHandler(() => {
  return loadCustomPrompt();
}));

ipcMain.handle('save-custom-prompt', wrapIPCHandler((event, data) => {
  saveCustomPrompt(data);
  return { success: true };
}));

ipcMain.handle('close-current-window', wrapIPCHandler((event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win) win.close();
  return { success: true };
}));

// 语音识别相关 - Web Audio方案
ipcMain.handle('init-asr', wrapIPCHandler(async () => {
  await initASR();
  asrReady = true;
  return { success: true };
}));

// 接收渲染进程发来的音频数据
ipcMain.handle('feed-audio', wrapIPCHandler((event, samplesArray) => {
  if (!asrReady) {
    return { success: false, error: 'ASR 未就绪' };
  }
  const samples = new Float32Array(samplesArray);
  const result = feedAudio(samples);
  return { success: true, data: result }; // { text, isFinal } or null
}));

ipcMain.handle('stop-asr', wrapIPCHandler(() => {
  const finalText = stopRecognition();
  asrReady = false;
  return { success: true, finalText };
}));

// LLM 连通性测试
ipcMain.handle('test-llm-connection', wrapIPCHandler(async (event, settings) => {
  const providerConfig = getCurrentProviderSettings(settings);
  return await testConnection({ ...settings, ...providerConfig });
}));

// 词库分析
ipcMain.handle('analyze-text', wrapIPCHandler((event, text) => {
  return analyzeText(text);
}));

// 文件保存
ipcMain.handle('save-file', wrapIPCHandler(async (event, content, filename) => {
  const { dialog } = require('electron');
  const result = await dialog.showSaveDialog(mainWindow, {
    title: '保存报告',
    defaultPath: path.join(app.getPath('desktop'), filename),
    filters: [{ name: 'Markdown', extensions: ['md'] }]
  });

  if (!result.canceled && result.filePath) {
    fs.writeFileSync(result.filePath, content, 'utf-8');
    return { success: true, path: result.filePath };
  }
  return { success: false, error: '用户取消保存' };
}));

// AI反馈（传入customPrompt）
ipcMain.handle('get-realtime-feedback', wrapIPCHandler(async (event, text) => {
  const settings = loadSettings();
  const providerConfig = getCurrentProviderSettings(settings);
  const customPrompt = loadCustomPrompt();
  const feedback = await sendFeedback(text, { ...settings, ...providerConfig }, customPrompt);
  return { success: true, feedback };
}));

ipcMain.handle('get-final-report', wrapIPCHandler(async (event, { fullText, stats }) => {
  const settings = loadSettings();
  const providerConfig = getCurrentProviderSettings(settings);
  const customPrompt = loadCustomPrompt();
  const report = await sendReport(fullText, stats, { ...settings, ...providerConfig }, customPrompt);
  return { success: true, report };
}));
