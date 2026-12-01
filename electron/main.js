const { app, BrowserWindow, ipcMain, dialog, Menu, shell, clipboard } = require('electron')
const path = require('path')
const fs = require('fs')
const os = require('os')
const { spawn, execSync } = require('child_process')
const http = require('http')

// electron-updater (автообновление). Подключение обёрнуто в try/catch, чтобы
// приложение запускалось даже если npm-зависимость ещё не установлена
// (в таком случае обновления просто не проверяются - см. checkForUpdates).
let autoUpdater = null
try {
  autoUpdater = require('electron-updater').autoUpdater
} catch (e) {
  console.error('[Main] electron-updater not available:', e.message)
}

// Чистая логика обновления (классификация ошибок, текст диагностики).
// Подключаем защищённо: если файл вдруг не попал в собранный asar, приложение
// обязано запуститься и хотя бы показать причину + ручную загрузку.
let updateUtils = null
try {
  updateUtils = require('./update-utils')
} catch (e) {
  console.error('[Main] update-utils not available:', e && e.message ? e.message : e)
}

// Единственный разрешённый адрес для shell.openExternal. Жёстко зашит в код,
// а не приходит из данных обновления или рендерера (безопасность).
const MANUAL_DOWNLOAD_URL = (updateUtils && updateUtils.MANUAL_DOWNLOAD_URL) ||
  'https://github.com/IgorLamakin/ast-email/releases/latest'

const isDev = process.env.NODE_ENV === 'development'
const userDataPath = app.getPath('userData')
const settingsPath = path.join(userDataPath, 'settings.json')
const appDataPath = app.getPath('userData')
const dbPath = path.join(appDataPath, 'app.db')
const uploadPath = path.join(appDataPath, 'uploads')
const logPath = path.join(appDataPath, 'backend.log')

function logMain(msg) {
  try {
    fs.appendFileSync(logPath, `[Main] ${msg}\n`)
  } catch (e) {
    // если даже логирование не работает - не роняем приложение из-за этого
  }
  console.log(msg)
}

// Windows кэширует иконки ярлыков/панели задач. После обновления .exe она
// может ещё долго показывать старую оранжевую иконку. Один раз на версию
// просим оболочку перечитать иконки. Маркер не даёт делать это при каждом
// запуске.
function refreshIconCacheOnce() {
  if (process.platform !== 'win32') return
  const marker = path.join(userDataPath, 'icon-cache-2.5.8.flag')
  if (fs.existsSync(marker)) return
  try {
    const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'ie4uinit.exe')
    if (!fs.existsSync(exe)) return
    const child = spawn(exe, ['-show'], { detached: true, windowsHide: true, stdio: 'ignore' })
    child.unref()
    fs.writeFileSync(marker, new Date().toISOString())
    logMain('Icon cache refresh requested (once for 2.5.8)')
  } catch (e) {
    logMain(`Icon cache refresh failed: ${e.message}`)
  }
}

let mainWindow
let wizardWindow
let splashWindow
let backendProcess
let backendReady = false

// === AUTO UPDATE: состояние ===
let updateWindow = null
let updateInfo = null
let updateDownloading = false
let updateInstallRequested = false
// Дополнительное состояние. Раньше его не было, и после сбоя приложение
// «забывало», на каком этапе и почему обновление не удалось.
let updateStage = ''                 // 'check' | 'download' | 'install' | ''
let lastUpdateError = null           // { stage, code, message, hint, stack, at }
let updateDownloadedVersion = ''     // версия, скачанная и готовая к установке
let updateProgress = 0
let updateTotal = 0
let updateTransferred = 0
let updateBytesPerSecond = 0
let updateStalled = false            // watchdog зафиксировал зависшую загрузку
let updateCheckIsManual = false      // проверка запущена пользователем (не фоновая)
let installDirWritable = null        // null = ещё не проверяли

// Watchdog загрузки: если прогресса нет N минут - сообщаем причину и
// предлагаем ручную загрузку, а не держим окно в «Загрузка...» вечно.
const UPDATE_STALL_TIMEOUT_MS = 3 * 60 * 1000
let downloadWatchdogTimer = null
let downloadLastProgressAt = 0
let activeDownloadToken = null

// Маркер «запускали установку обновления». electron-updater на Windows
// запускает NSIS с ключом /S (silent): без прав администратора (Program Files)
// установка может завершиться молча, приложение закроется, а версия останется
// прежней. Маркер позволяет при следующем старте это распознать и объяснить.
const INSTALL_PENDING_MARKER = path.join(userDataPath, 'update-install-pending.json')
// Отдельный журнал обновлений: backend.log при каждом старте перезаписывается
// (см. startBackend), поэтому причина сбоя после перезапуска пропадала.
const updateLogPath = path.join(userDataPath, 'update.log')

function getSettings() {
  try {
    if (fs.existsSync(settingsPath)) {
      return JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
    }
  } catch (e) {
    console.error('Error reading settings:', e)
  }
  return null
}

function saveSettings(settings) {
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2))
}

// SMTP-пароль не должен попадать в логи/консоль. Раньше здесь логировался
// весь объект settings (включая smtp.password) при каждом старте и после
// мастера настройки - это утечка секрета в backend.log.
function redactSettings(settings) {
  if (!settings || typeof settings !== 'object') return settings
  try {
    const copy = JSON.parse(JSON.stringify(settings))
    if (copy.smtp && copy.smtp.password) copy.smtp.password = '***'
    return copy
  } catch (e) {
    return { error: 'settings are not serializable' }
  }
}

function findPython() {
  const candidates = ['py -3.12', 'py', 'python3.12', 'python3', 'python']
  for (const cmd of candidates) {
    try {
      execSync(`${cmd} --version`, { stdio: 'pipe' })
      console.log(`[Main] Found Python: ${cmd}`)
      return cmd
    } catch (e) {
      // try next
    }
  }
  console.error('[Main] No Python found!')
  return null
}

function startBackend() {
  const settings = getSettings()
  const backendPath = isDev
    ? path.join(__dirname, '..', 'backend')
    : path.join(process.resourcesPath, 'backend')
  const bundledBackend = isDev
    ? null
    : path.join(process.resourcesPath, 'backend-dist', 'ast-backend', 'ast-backend.exe')

  // Ensure log directory exists
  try {
    fs.mkdirSync(appDataPath, { recursive: true })
    fs.mkdirSync(uploadPath, { recursive: true })
  } catch (e) {
    console.error('[Main] Failed to create directories:', e)
  }

  fs.writeFileSync(logPath, `[Main] === Starting backend at ${new Date().toISOString()} ===\n`)
  fs.appendFileSync(logPath, `[Main] isDev: ${isDev}\n`)
  fs.appendFileSync(logPath, `[Main] __dirname: ${__dirname}\n`)
  fs.appendFileSync(logPath, `[Main] process.resourcesPath: ${process.resourcesPath}\n`)
  fs.appendFileSync(logPath, `[Main] Backend path: ${backendPath}\n`)
  fs.appendFileSync(logPath, `[Main] Backend exists: ${fs.existsSync(backendPath)}\n`)
  fs.appendFileSync(logPath, `[Main] main.py exists: ${fs.existsSync(path.join(backendPath, 'main.py'))}\n`)
  fs.appendFileSync(logPath, `[Main] Bundled backend: ${bundledBackend || '(not used in dev)'}\n`)
  fs.appendFileSync(logPath, `[Main] Bundled exists: ${bundledBackend ? fs.existsSync(bundledBackend) : false}\n`)
  fs.appendFileSync(logPath, `[Main] DB path: ${dbPath}\n`)
  fs.appendFileSync(logPath, `[Main] Upload path: ${uploadPath}\n`)
  fs.appendFileSync(logPath, `[Main] PATH: ${process.env.PATH}\n`)

  const env = {
    ...process.env,
    SMTP_HOST: settings?.smtp?.host || process.env.SMTP_HOST || '',
    SMTP_PORT: String(settings?.smtp?.port || process.env.SMTP_PORT || '587'),
    SMTP_USER: settings?.smtp?.user || process.env.SMTP_USER || '',
    SMTP_PASSWORD: settings?.smtp?.password || process.env.SMTP_PASSWORD || '',
    SMTP_FROM: settings?.smtp?.from || process.env.SMTP_FROM || '',
    APP_DB_PATH: dbPath,
    APP_UPLOAD_DIR: uploadPath,
  }

  // Production: backend — самостоятельный .exe (PyInstaller). Python на
  // компьютере пользователя не нужен.
  if (bundledBackend && fs.existsSync(bundledBackend)) {
    fs.appendFileSync(logPath, `[Main] Starting bundled backend: ${bundledBackend}\n`)
    try {
      backendProcess = spawn(bundledBackend, [], {
        cwd: path.dirname(bundledBackend),
        env,
        detached: false,
        windowsHide: true,
      })
    } catch (e) {
      fs.appendFileSync(logPath, `[Main] ERROR: cannot spawn bundled backend: ${e.message}\n`)
      dialog.showErrorBox('Ошибка запуска сервера', `Не удалось запустить встроенный backend:\n${e.message}\n\nЛог: ${logPath}`)
      return false
    }

    backendProcess.stdout.on('data', (data) => {
      fs.appendFileSync(logPath, `[STDOUT] ${data.toString()}`)
    })
    backendProcess.stderr.on('data', (data) => {
      fs.appendFileSync(logPath, `[STDERR] ${data.toString()}`)
    })
    backendProcess.on('error', (err) => {
      fs.appendFileSync(logPath, `[Main] Backend process error: ${err.message}\n`)
    })
    backendProcess.on('close', (code) => {
      fs.appendFileSync(logPath, `[Main] Backend exited with code ${code}\n`)
      backendProcess = null
    })
    fs.appendFileSync(logPath, `[Main] Bundled backend started (PID: ${backendProcess.pid})\n`)
    return true
  }

  if (!fs.existsSync(backendPath)) {
    const msg = `Backend folder not found: ${backendPath}`
    console.error('[Main]', msg)
    fs.appendFileSync(logPath, `[Main] ERROR: ${msg}\n`)
    dialog.showErrorBox('Ошибка запуска сервера', msg + '\n\nПереустановите приложение.')
    return false
  }

  const pythonCmd = findPython()
  if (!pythonCmd) {
    const msg = 'Python не найден. Установите Python 3.12 и убедитесь, что "py" доступен в PATH.'
    console.error('[Main]', msg)
    fs.appendFileSync(logPath, `[Main] ERROR: ${msg}\n`)
    dialog.showErrorBox('Ошибка запуска сервера', msg)
    return false
  }

  // Проверяем, установлен ли uvicorn для найденного Python. Раньше, если зависимостей
  // не было, приложение просто показывало диалог с просьбой установить их вручную
  // через консоль - это неприемлемо для обычного пользователя, который просто
  // дважды кликнул на установленный .exe. Теперь при первом запуске приложение
  // пытается доустановить недостающие пакеты само (нужен интернет на компьютере
  // пользователя - как и для любого обычного приложения при первой настройке).
  try {
    execSync(`${pythonCmd} -m uvicorn --version`, { stdio: 'pipe' })
    fs.appendFileSync(logPath, `[Main] uvicorn check: OK\n`)
  } catch (e) {
    fs.appendFileSync(logPath, `[Main] uvicorn not found, attempting automatic install of backend dependencies...\n`)
    updateSplash('Устанавливаем необходимые компоненты...', 'Первый запуск может занять пару минут')
    const reqPath = path.join(backendPath, 'requirements.txt')
    try {
      const installCmd = `${pythonCmd} -m pip install -r "${reqPath}"`
      fs.appendFileSync(logPath, `[Main] Running: ${installCmd}\n`)
      const output = execSync(installCmd, { stdio: 'pipe', timeout: 5 * 60 * 1000, maxBuffer: 20 * 1024 * 1024 })
      fs.appendFileSync(logPath, `[Main] pip install output:\n${output.toString()}\n`)
    } catch (installErr) {
      const details = (installErr.stdout ? installErr.stdout.toString() : '') + (installErr.stderr ? installErr.stderr.toString() : '')
      fs.appendFileSync(logPath, `[Main] ERROR: automatic dependency install failed:\n${details}\n`)
      const msg = `Не удалось автоматически установить необходимые компоненты (нужен доступ в интернет).\n\n` +
        `Попробуйте вручную выполнить в командной строке:\n${pythonCmd} -m pip install -r "${reqPath}"\n\n` +
        `Подробности в лог-файле: ${logPath}`
      dialog.showErrorBox('Ошибка установки компонентов', msg)
      return false
    }
    // Повторная проверка после установки
    try {
      execSync(`${pythonCmd} -m uvicorn --version`, { stdio: 'pipe' })
      fs.appendFileSync(logPath, `[Main] uvicorn check after install: OK\n`)
      updateSplash('Почти готово...', 'Запускаем приложение')
    } catch (e2) {
      const msg = `Компоненты установились, но uvicorn всё равно не найден для ${pythonCmd}. ` +
        `Возможно, потребуется перезапустить приложение.\n\nЛог: ${logPath}`
      dialog.showErrorBox('Ошибка запуска сервера', msg)
      return false
    }
  }

  const pythonParts = pythonCmd.split(' ')
  const pythonExe = pythonParts[0]
  const extraArgs = pythonParts.slice(1)

  fs.appendFileSync(logPath, `[Main] Starting backend with ${pythonCmd}\n`)
  fs.appendFileSync(logPath, `[Main] CWD: ${backendPath}\n`)

  backendProcess = spawn(pythonExe, [...extraArgs, '-m', 'uvicorn', 'main:root_app', '--host', '127.0.0.1', '--port', '8000'], {
    cwd: backendPath,
    env,
    detached: false,
    windowsHide: true,
  })

  backendProcess.stdout.on('data', (data) => {
    const line = data.toString()
    fs.appendFileSync(logPath, `[STDOUT] ${line}`)
  })

  backendProcess.stderr.on('data', (data) => {
    const line = data.toString()
    fs.appendFileSync(logPath, `[STDERR] ${line}`)
  })

  backendProcess.on('close', (code) => {
    fs.appendFileSync(logPath, `[Main] Backend exited with code ${code}\n`)
    backendProcess = null
  })

  fs.appendFileSync(logPath, `[Main] Backend process started (PID: ${backendProcess.pid})\n`)
  return true
}

function showSplash() {
  splashWindow = new BrowserWindow({
    width: 380,
    height: 220,
    frame: false,
    resizable: false,
    alwaysOnTop: true,
    backgroundColor: '#0f1720',
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: { nodeIntegration: false, contextIsolation: true },
  })
  splashWindow.loadFile(path.join(__dirname, 'splash.html'))
}

function updateSplash(title, subtitle) {
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.webContents.executeJavaScript(
      `window.setSplashText && window.setSplashText(${JSON.stringify(title)}, ${JSON.stringify(subtitle || '')})`
    ).catch(() => {})
  }
}

function closeSplash() {
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.close()
  }
  splashWindow = null
}

function stopBackend() {
  if (backendProcess) {
    try {
      backendProcess.kill()
    } catch (e) {
      console.error('[Main] Error killing backend:', e)
    }
    backendProcess = null
  }
}

function waitForBackend(maxAttempts = 120, delayMs = 1000) {
  return new Promise((resolve) => {
    let attempts = 0
    const check = () => {
      attempts++
      const req = http.get('http://127.0.0.1:8000/api/health', (res) => {
        if (res.statusCode === 200) {
          backendReady = true
          resolve(true)
        } else {
          if (attempts < maxAttempts) {
            setTimeout(check, delayMs)
          } else {
            resolve(false)
          }
        }
      })
      req.on('error', () => {
        if (attempts < maxAttempts) {
          setTimeout(check, delayMs)
        } else {
          resolve(false)
        }
      })
      req.setTimeout(2000, () => {
        req.destroy()
      })
    }
    check()
  })
}

// ========== AUTO UPDATE ==========
// Обновления распространяются через GitHub Releases (electron-updater +
// electron-builder). Важно для требования «всё сохраняется»: все личные данные
// (шаблоны, контакты, история, настройки, БД, загруженные файлы) живут в
// app.getPath('userData') и НЕ трогаются установщиком NSIS при обновлении -
// обновление перезаписывает только файлы программы в Program Files.
// deleteAppDataOnUninstall: false (см. package.json) дополнительно защищает
// данные даже при ручной деинсталляции.

function broadcastToRenderers(channel, payload) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (w && !w.isDestroyed()) {
      try {
        w.webContents.send(channel, payload)
      } catch (e) {
        // один из обработчиков окон сломался - не роняем приложение
      }
    }
  }
}

function getSkippedUpdateVersion() {
  const settings = getSettings()
  return (settings && settings.skipUpdateVersion) || ''
}

function setSkippedUpdateVersion(version) {
  const settings = getSettings() || {}
  settings.skipUpdateVersion = version
  saveSettings(settings)
}

// ----- вспомогательные функции диагностики обновления -----
// Всё, что нужно, чтобы ЛЮБОЙ сбой обновления заканчивался понятным текстом,
// кнопкой ручной загрузки и сведениями, которые можно отправить в поддержку.

function logUpdate(msg) {
  const line = '[' + new Date().toISOString() + '] ' + msg
  try {
    // Простая ротация: журнал не должен расти бесконечно, но историю
    // последнего сбоя терять нельзя - держим один предыдущий файл.
    try {
      if (fs.statSync(updateLogPath).size > 512 * 1024) {
        fs.renameSync(updateLogPath, updateLogPath + '.old')
      }
    } catch (e) { /* журнала ещё нет - это нормально */ }
    fs.appendFileSync(updateLogPath, line + '\n')
  } catch (e) {
    // Журнал не пишется - не повод ронять приложение.
  }
  logMain('[updater] ' + msg)
}

function getInstallDir() {
  try {
    const exe = app.getPath('exe')
    return exe ? path.dirname(exe) : ''
  } catch (e) {
    return ''
  }
}

// Проверяем РЕАЛЬНУЮ запись, а не только права: на Windows доступ к
// C:\Program Files без администратора может выглядеть разрешённым, но запись
// не пройдёт (или уйдёт в виртуализацию). Поэтому пробуем создать файл.
function probeInstallDirWritable(dir) {
  if (!dir || !fs.existsSync(dir)) return null
  const probe = path.join(dir, '.update-write-test-' + process.pid + '-' + Date.now() + '.tmp')
  try {
    fs.writeFileSync(probe, 'probe', { flag: 'wx' })
    return true
  } catch (e) {
    return false
  } finally {
    try { fs.unlinkSync(probe) } catch (e) { /* файл мог не создаться */ }
  }
}

function ensureInstallDirProbed() {
  if (installDirWritable === null) {
    installDirWritable = probeInstallDirWritable(getInstallDir())
    logUpdate('install dir writable=' + installDirWritable + ' (' + getInstallDir() + ')')
  }
  return installDirWritable
}

function getFreeDiskBytes(dir) {
  try {
    // Node 18.15+ (в Electron 31 - Node 20) умеет statfs. Если не получилось -
    // вернём null, диагностика не должна падать из-за этого.
    if (typeof fs.statfsSync === 'function') {
      const stats = fs.statfsSync(dir || userDataPath)
      const free = Number(stats.bavail) * Number(stats.bsize)
      return Number.isFinite(free) ? free : null
    }
  } catch (e) { /* нет доступа к диску */ }
  return null
}

function readAppUpdateYml() {
  const file = process.resourcesPath ? path.join(process.resourcesPath, 'app-update.yml') : ''
  try {
    if (!file || !fs.existsSync(file)) return 'не найден: ' + file
    return fs.readFileSync(file, 'utf8').trim()
  } catch (e) {
    return 'не удалось прочитать: ' + (e && e.message ? e.message : e)
  }
}

function getOsDescription() {
  try {
    return os.type() + ' ' + os.release() + ' (' + process.arch + ')'
  } catch (e) {
    return process.platform
  }
}

function classifyErrorSafe(err, stage) {
  if (updateUtils && typeof updateUtils.classifyUpdateError === 'function') {
    return updateUtils.classifyUpdateError(err, stage)
  }
  // Запасной вариант, если update-utils.js не попал в сборку: приложение всё
  // равно должно объяснить проблему и дать ручную загрузку.
  const message = err && err.message ? String(err.message) : String(err || 'Неизвестная ошибка обновления')
  return {
    stage: stage || '',
    code: (err && err.code) || 'UNKNOWN',
    message: message,
    hint: 'Не удалось обновить приложение автоматически. Скачайте установщик вручную.',
  }
}

// Единое состояние для окна обновления, личного кабинета (Profile.jsx) и
// фоновых проверок: все смотрят на один и тот же объект.
function buildUpdateStatusPayload() {
  if (updateDownloading) {
    return {
      state: 'downloading',
      version: updateInfo ? updateInfo.version : updateDownloadedVersion,
      progress: updateProgress,
      total: updateTotal,
      transferred: updateTransferred,
      bytesPerSecond: updateBytesPerSecond,
      stage: 'download',
    }
  }
  // Ошибка важнее «доступно обновление»: иначе после сбоя загрузки UI снова
  // показывал бы «Установить обновление» и причина сбоя терялась бы.
  if (lastUpdateError) {
    return {
      state: 'error',
      // message показывает личный кабинет (Profile.jsx): даём понятный совет.
      // Технические детали лежат в error.
      message: lastUpdateError.hint,
      version: updateInfo ? updateInfo.version : (updateDownloadedVersion || ''),
      error: {
        stage: lastUpdateError.stage,
        code: lastUpdateError.code,
        message: lastUpdateError.message,
        hint: lastUpdateError.hint,
      },
      writable: installDirWritable,
      installDir: getInstallDir(),
      manualDownloadUrl: MANUAL_DOWNLOAD_URL,
    }
  }
  if (updateDownloadedVersion) {
    return { state: 'downloaded', version: updateDownloadedVersion, stage: 'install' }
  }
  if (updateInfo) {
    return {
      state: 'available',
      version: updateInfo.version,
      releaseNotes: updateInfo.releaseNotes || '',
      writable: installDirWritable,
      installDir: getInstallDir(),
    }
  }
  return { state: 'none', version: app.getVersion() }
}

function buildUpdateWindowPayload() {
  const status = buildUpdateStatusPayload()
  return {
    ...status,
    currentVersion: app.getVersion(),
    stage: updateStage,
    releaseName: updateInfo ? (updateInfo.releaseName || 'v' + updateInfo.version) : '',
    releaseNotes: updateInfo ? (updateInfo.releaseNotes || '') : '',
    downloading: updateDownloading,
    progress: updateProgress,
    total: updateTotal,
    stalled: updateStalled,
    error: lastUpdateError ? {
      stage: lastUpdateError.stage,
      code: lastUpdateError.code,
      message: lastUpdateError.message,
      hint: lastUpdateError.hint,
      stack: lastUpdateError.stack ? String(lastUpdateError.stack).slice(0, 4000) : '',
    } : null,
    writable: installDirWritable,
    installDir: getInstallDir(),
    manualDownloadUrl: MANUAL_DOWNLOAD_URL,
    canInstall: Boolean(updateInfo) || Boolean(updateDownloadedVersion),
    canRetry: Boolean(updateInfo),
  }
}

function sendUpdateWindowState() {
  if (!updateWindow || updateWindow.isDestroyed()) return
  try {
    updateWindow.webContents.send('update:info', buildUpdateWindowPayload())
  } catch (e) {
    // окно могло закрыться в этот самый момент
  }
}

// Записывает ошибку обновления: в журнал (со stack), в состояние для UI и
// при необходимости открывает окно с объяснением и ручной загрузкой.
function recordUpdateError(stage, err, options) {
  const opts = options || {}
  const classified = classifyErrorSafe(err, stage)
  const at = Date.now()
  const stack = err && err.stack ? String(err.stack) : ''
  // electron-updater на одну и ту же ошибку присылает и событие 'error', и
  // reject промиса. Без схлопывания пользователь увидел бы два сообщения, а
  // окно могло открыться повторно.
  if (lastUpdateError && lastUpdateError.stage === classified.stage &&
      lastUpdateError.message === classified.message && at - lastUpdateError.at < 2000) {
    if (opts.showWindow) createUpdateWindow()
    return lastUpdateError
  }
  lastUpdateError = {
    stage: classified.stage || '',
    code: classified.code || 'UNKNOWN',
    message: classified.message,
    hint: opts.hintOverride || classified.hint,
    stack: stack,
    at: at,
  }
  updateStage = lastUpdateError.stage
  logUpdate('FAILED stage=' + (lastUpdateError.stage || '-') + ' code=' + lastUpdateError.code + ' message=' + lastUpdateError.message)
  if (stack) logUpdate('stack:\n' + stack)
  broadcastToRenderers('update:status', buildUpdateStatusPayload())
  if (opts.showWindow) createUpdateWindow()
  else sendUpdateWindowState()
  return lastUpdateError
}

function clearUpdateError() {
  if (!lastUpdateError) return
  lastUpdateError = null
  if (!updateInfo && !updateDownloading && !updateDownloadedVersion) updateStage = ''
  logUpdate('last update error cleared')
}

// ----- маркер неудачной установки -----
// Если установка обновления не применилась (нет прав на Program Files, окно
// UAC закрыли, антивирус заблокировал установщик), после перезапуска
// пользователь снова видит старую версию без объяснений. Маркер это исправляет.

function writePendingInstallMarker(targetVersion) {
  try {
    fs.writeFileSync(INSTALL_PENDING_MARKER, JSON.stringify({
      fromVersion: app.getVersion(),
      targetVersion: targetVersion || '',
      at: new Date().toISOString(),
      installDir: getInstallDir(),
      writable: installDirWritable,
    }, null, 2))
  } catch (e) {
    logUpdate('cannot write install marker: ' + (e && e.message ? e.message : e))
  }
}

function readPendingInstallMarker() {
  try {
    if (!fs.existsSync(INSTALL_PENDING_MARKER)) return null
    const raw = fs.readFileSync(INSTALL_PENDING_MARKER, 'utf8')
    const data = JSON.parse(raw)
    return data && typeof data === 'object' ? data : null
  } catch (e) {
    return null
  }
}

function clearPendingInstallMarker() {
  try {
    if (fs.existsSync(INSTALL_PENDING_MARKER)) fs.unlinkSync(INSTALL_PENDING_MARKER)
  } catch (e) { /* маркер не критичен */ }
}

function maybeShowPendingInstallFailure() {
  const pending = readPendingInstallMarker()
  if (!pending) return
  clearPendingInstallMarker()
  // Версия изменилась - установка применилась (или пользователь переустановил
  // вручную). Просто убираем маркер, ничего не показываем.
  if (!pending.fromVersion || app.getVersion() !== pending.fromVersion) {
    logUpdate('previous update install applied: ' + pending.fromVersion + ' -> ' + app.getVersion())
    return
  }
  logUpdate('update install was not applied: still v' + app.getVersion() + ', target v' + (pending.targetVersion || '?'))
  const hint = pending.writable === false
    ? 'Автоматическая установка не завершилась: приложению не хватило прав на запись в папку установки (обычно C:\\Program Files). Скачайте установщик вручную и запустите его от имени администратора — шаблоны, контакты и история сохранятся.'
    : 'Автоматическая установка не завершилась (возможно, окно UAC закрыли или установщик заблокировал антивирус). Скачайте установщик вручную — шаблоны, контакты и история сохранятся.'
  const installError = new Error('Update install was not applied')
  installError.code = 'ERR_UPDATER_INSTALL_NOT_APPLIED'
  recordUpdateError('install', installError, { showWindow: true, hintOverride: hint })
}

// ----- watchdog зависшей загрузки -----
// electron-updater сам не ограничивает время загрузки: если сеть/антивирус
// «подвесили» соединение, downloadUpdate не завершается никогда, окно висит
// на «Загрузка...», а кнопки заблокированы. Поэтому следим за прогрессом.

function createCancellationToken() {
  try {
    const updaterPath = require.resolve('electron-updater')
    // У electron-updater может быть своя (вложенная) версия
    // builder-util-runtime. Берём CancellationToken именно из неё, иначе
    // классы не совпадут и отмена не сработает.
    const runtimePath = require.resolve('builder-util-runtime', { paths: [path.dirname(updaterPath)] })
    const runtime = require(runtimePath)
    if (runtime && typeof runtime.CancellationToken === 'function') {
      return new runtime.CancellationToken()
    }
  } catch (e) {
    logUpdate('CancellationToken is not available: ' + (e && e.message ? e.message : e))
  }
  return null
}

function isCancellationError(err) {
  if (!err) return false
  if (err.name === 'CancellationError') return true
  if (typeof err.code === 'string' && /CANCEL/i.test(err.code)) return true
  return /cancel/i.test(String(err.message || ''))
}

function stopDownloadWatchdog() {
  if (downloadWatchdogTimer) {
    clearInterval(downloadWatchdogTimer)
    downloadWatchdogTimer = null
  }
}

function cancelActiveDownload() {
  if (!activeDownloadToken) {
    logUpdate('cannot cancel stalled download: no cancellation token')
    return
  }
  try {
    activeDownloadToken.cancel()
    logUpdate('stalled download cancelled')
  } catch (e) {
    logUpdate('cancel failed: ' + (e && e.message ? e.message : e))
  }
}

function startDownloadWatchdog() {
  stopDownloadWatchdog()
  downloadLastProgressAt = Date.now()
  updateStalled = false
  downloadWatchdogTimer = setInterval(() => {
    if (!updateDownloading) {
      stopDownloadWatchdog()
      return
    }
    const idleMs = Date.now() - downloadLastProgressAt
    if (idleMs < UPDATE_STALL_TIMEOUT_MS) return
    stopDownloadWatchdog()
    updateStalled = true
    logUpdate('download stalled: no progress for ' + Math.round(idleMs / 1000) + ' s')
    // Снимаем флаг загрузки ДО записи ошибки: иначе состояние для UI останется
    // «Загрузка…» и человек не увидит причину.
    updateDownloading = false
    updateInstallRequested = false
    const stallError = new Error('Download stalled: no progress for ' + Math.round(idleMs / 1000) + ' s')
    stallError.code = 'ERR_UPDATER_DOWNLOAD_STALLED'
    recordUpdateError('download', stallError, { showWindow: true })
    // Отменяем загрузку, чтобы окно не висело в «Загрузка...» и чтобы
    // «Повторить» начинало попытку заново (downloadUpdate сбрасывает свой
    // downloadPromise в finally).
    cancelActiveDownload()
  }, 15000)
  if (downloadWatchdogTimer && typeof downloadWatchdogTimer.unref === 'function') {
    downloadWatchdogTimer.unref()
  }
}

// Запускает скачанный установщик. Отдельная функция, потому что её вызывают
// и по кнопке после скачивания, и из события update-downloaded.
function applyDownloadedUpdate() {
  if (!autoUpdater) {
    return { ok: false, error: 'Автообновление недоступно. Скачайте установщик вручную.', canManual: true }
  }
  if (!updateDownloadedVersion) {
    return { ok: false, error: 'Обновление ещё не загружено.', canManual: true }
  }
  updateStage = 'install'
  // electron-updater на Windows запускает NSIS с ключом /S (silent). Если папка
  // установки недоступна на запись (Program Files), silent-установка может
  // завершиться молча. Пишем маркер, чтобы при следующем запуске показать
  // причину и ручную загрузку.
  writePendingInstallMarker(updateDownloadedVersion)
  // Без прав на запись silent-режим почти наверняка не сработает, поэтому
  // запускаем обычный установщик: он сам запросит UAC и покажет прогресс.
  const silent = installDirWritable !== false
  logUpdate('quitAndInstall v' + updateDownloadedVersion + ' (silent=' + silent + ', installDir=' + getInstallDir() + ', writable=' + installDirWritable + ')')
  stopBackend()
  try {
    autoUpdater.quitAndInstall(silent, true)
    return { ok: true }
  } catch (e) {
    clearPendingInstallMarker()
    const recorded = recordUpdateError('install', e, { showWindow: true })
    return { ok: false, error: recorded.hint, canManual: true, canRetry: true }
  }
}

function buildUpdateDiagnostics() {
  ensureInstallDirProbed()
  const installDir = getInstallDir()
  const errorInput = lastUpdateError ? {
    stage: lastUpdateError.stage,
    code: lastUpdateError.code,
    message: lastUpdateError.message,
    hint: lastUpdateError.hint,
    stack: lastUpdateError.stack,
  } : null
  if (updateUtils && typeof updateUtils.buildDiagnostics === 'function') {
    return updateUtils.buildDiagnostics({
      currentVersion: app.getVersion(),
      installDir: installDir,
      writable: installDirWritable,
      errorStage: lastUpdateError ? lastUpdateError.stage : '',
      error: errorInput,
      platform: process.platform,
      osVersion: getOsDescription(),
      releaseChannel: 'latest',
      freeDiskBytes: getFreeDiskBytes(installDir || userDataPath),
      appUpdateYml: readAppUpdateYml(),
      now: new Date(),
    })
  }
  return {
    generatedAt: new Date().toISOString(),
    currentVersion: app.getVersion(),
    installDir: installDir,
    writable: installDirWritable,
    error: errorInput,
    appUpdateYml: readAppUpdateYml(),
  }
}

function createUpdateWindow() {
  if (updateWindow && !updateWindow.isDestroyed()) {
    try {
      if (updateWindow.isMinimized && updateWindow.isMinimized()) updateWindow.restore()
      updateWindow.show()
      updateWindow.focus()
    } catch (e) { /* ignore */ }
    // Окно могло быть открыто в состоянии ошибки - всегда отдаём актуальное
    // состояние, иначе в нём останется устаревший текст.
    sendUpdateWindowState()
    return updateWindow
  }
  updateWindow = new BrowserWindow({
    width: 620,
    height: 780,
    minWidth: 560,
    minHeight: 640,
    resizable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    title: 'Обновление приложения',
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
    },
    icon: path.join(__dirname, 'icon.png'),
  })
  if (updateWindow.removeMenu) updateWindow.removeMenu()

  updateWindow.loadFile(path.join(__dirname, 'update.html'))

  updateWindow.webContents.once('did-finish-load', () => {
    sendUpdateWindowState()
  })

  updateWindow.on('closed', () => {
    updateWindow = null
  })

  return updateWindow
}

// Проверка обновлений. Раньше вызов autoUpdater.checkForUpdates() не ждал
// промис: ошибка проверки давала unhandled rejection, а в UI не попадала
// вовсе (окно обновления открывалось только по событию update-available).
async function checkForUpdates(manual) {
  if (isDev || !autoUpdater) {
    const reason = isDev ? 'dev mode' : 'electron-updater not installed'
    logUpdate('check skipped (' + reason + ')')
    if (manual) {
      const unavailableError = new Error('Auto-updater is not available')
      unavailableError.code = 'ERR_UPDATER_UNAVAILABLE'
      recordUpdateError('check', unavailableError, { showWindow: true })
    }
    return { ok: false, reason: reason }
  }
  updateCheckIsManual = Boolean(manual)
  updateStage = 'check'
  logUpdate('checking for updates... (manual=' + Boolean(manual) + ')')
  try {
    // Сами решаем, когда качать (иначе electron-updater загрузил бы обновление
    // сразу без спроса) - скачивание начинается только после нажатия «Установить».
    autoUpdater.autoDownload = false
    // Если пользователь вышел из приложения с уже скачанным обновлением -
    // доводим установку до конца при выходе.
    autoUpdater.autoInstallOnAppQuit = true
    if (!autoUpdater.logger || !autoUpdater.logger.__astLogger) {
      autoUpdater.logger = {
        __astLogger: true,
        info: (m) => logUpdate('INFO ' + m),
        warn: (m) => logUpdate('WARN ' + m),
        // Полный stack ошибки electron-updater отдаёт вторым аргументом
        // события 'error', а в логгер попадает только строка - stack пишет
        // recordUpdateError.
        error: (m) => logUpdate('ERROR ' + m),
        debug: (m) => logUpdate('DEBUG ' + m),
      }
    }
    const result = await autoUpdater.checkForUpdates()
    if (!result) logUpdate('check returned no result (updater inactive)')
    if (!updateInfo && !lastUpdateError) updateStage = ''
    return { ok: true, checked: Boolean(result) }
  } catch (e) {
    // Промис и событие 'error' приходят одновременно - recordUpdateError
    // схлопывает дубликат и не показывает пользователю два текста.
    const recorded = recordUpdateError('check', e, { showWindow: Boolean(manual) })
    return { ok: false, error: recorded.hint }
  } finally {
    updateCheckIsManual = false
  }
}

// Скачивание обновления с watchdog и понятной ошибкой на любом сбое.
async function installUpdate() {
  if (!autoUpdater) {
    const unavailableError = new Error('Auto-updater is not available')
    unavailableError.code = 'ERR_UPDATER_UNAVAILABLE'
    const recorded = recordUpdateError('check', unavailableError, { showWindow: false })
    return { ok: false, error: recorded.hint, canManual: true }
  }
  // Установщик уже скачан (например, приложение перезапускали) - не качаем
  // 135 МБ заново, а сразу применяем.
  if (updateDownloadedVersion) return applyDownloadedUpdate()
  if (!updateInfo) {
    // Раньше здесь возвращалось «Нет доступных обновлений» даже если проверка
    // просто не выполнялась. Теперь сначала проверяем сами.
    logUpdate('install requested without updateInfo - checking first')
    await checkForUpdates(true)
    if (!updateInfo) {
      const message = lastUpdateError
        ? lastUpdateError.hint
        : 'Обновление не найдено. Нажмите «Проверить обновления» ещё раз.'
      return { ok: false, error: message, canManual: true, canRetry: true }
    }
  }
  updateInstallRequested = true
  updateDownloading = true
  updateStalled = false
  updateProgress = 0
  updateTotal = 0
  updateTransferred = 0
  updateBytesPerSecond = 0
  updateStage = 'download'
  clearUpdateError()
  logUpdate('start download v' + updateInfo.version + ' (installDir=' + getInstallDir() + ', writable=' + installDirWritable + ')')
  broadcastToRenderers('update:status', buildUpdateStatusPayload())
  sendUpdateWindowState()
  startDownloadWatchdog()
  activeDownloadToken = createCancellationToken()
  try {
    if (activeDownloadToken) await autoUpdater.downloadUpdate(activeDownloadToken)
    else await autoUpdater.downloadUpdate()
    return { ok: true }
  } catch (e) {
    stopDownloadWatchdog()
    updateDownloading = false
    updateInstallRequested = false
    if (updateStalled) {
      // Причину уже записал watchdog («нет прогресса»), дублировать не нужно.
      return {
        ok: false,
        error: lastUpdateError ? lastUpdateError.hint : 'Загрузка обновления прервалась.',
        canManual: true,
        canRetry: true,
      }
    }
    if (isCancellationError(e)) logUpdate('download cancelled: ' + (e && e.message ? e.message : e))
    const recorded = recordUpdateError('download', e, { showWindow: true })
    return { ok: false, error: recorded.hint, canManual: true, canRetry: true }
  } finally {
    activeDownloadToken = null
  }
}

// ----- события electron-updater -----
if (autoUpdater) {
  autoUpdater.on('update-available', (info) => {
    updateInfo = { ...info, releaseNotes: info.releaseNotes || '' }
    updateDownloadedVersion = ''
    updateStalled = false
    updateStage = ''
    clearUpdateError()
    logUpdate('update available v' + info.version)
    broadcastToRenderers('update:status', buildUpdateStatusPayload())

    // Окно с «Установить/Пропустить» при старте показываем только если НЕ была
    // пропущена именно эта версия (пропущенную всегда можно поставить из
    // личного кабинета - там кнопка остаётся).
    if (getSkippedUpdateVersion() === info.version) {
      logUpdate('v' + info.version + ' was skipped by user - no start dialog')
      sendUpdateWindowState()
      return
    }
    createUpdateWindow()
  })

  autoUpdater.on('update-not-available', () => {
    updateInfo = null
    updateDownloadedVersion = ''
    updateStage = ''
    clearUpdateError()
    logUpdate('nothing new (current v' + app.getVersion() + ')')
    broadcastToRenderers('update:status', buildUpdateStatusPayload())
    sendUpdateWindowState()
  })

  autoUpdater.on('download-progress', (p) => {
    // Отмечаем время прогресса для watchdog: пока данные идут - загрузка жива.
    downloadLastProgressAt = Date.now()
    const total = p && p.total > 0 ? p.total : 0
    updateTotal = total
    updateTransferred = p && p.transferred ? p.transferred : 0
    updateBytesPerSecond = p && p.bytesPerSecond ? p.bytesPerSecond : 0
    updateProgress = total > 0 ? Math.round((updateTransferred / total) * 100) : 0
    broadcastToRenderers('update:status', buildUpdateStatusPayload())
  })

  autoUpdater.on('update-downloaded', (info) => {
    updateDownloading = false
    updateStalled = false
    updateProgress = 100
    updateDownloadedVersion = (info && info.version) || (updateInfo && updateInfo.version) || ''
    stopDownloadWatchdog()
    logUpdate('downloaded v' + updateDownloadedVersion)
    broadcastToRenderers('update:status', buildUpdateStatusPayload())
    sendUpdateWindowState()
    if (updateInstallRequested) {
      updateInstallRequested = false
      applyDownloadedUpdate()
    }
  })

  autoUpdater.on('error', (err, context) => {
    // electron-updater вторым аргументом отдаёт контекст с полным stack -
    // пишем его в журнал, чтобы сбой можно было разобрать.
    if (context) logUpdate('electron-updater context: ' + String(context).split('\n')[0])
    // Этап определяем по нашему состоянию: идёт загрузка, запущена установка,
    // иначе это проверка обновлений.
    const stage = updateDownloading
      ? 'download'
      : ((updateInstallRequested || updateDownloadedVersion) ? 'install' : 'check')
    if (stage === 'download') {
      // Останавливаем загрузку ДО записи ошибки: иначе buildUpdateStatusPayload
      // увидит updateDownloading=true и покажет «Загрузка…» вместо причины.
      stopDownloadWatchdog()
      updateDownloading = false
      updateInstallRequested = false
    }
    recordUpdateError(stage, err, { showWindow: stage !== 'check' || updateCheckIsManual })
  })
}

// ----- IPC для фронтенда (личный кабинет -> проверить/установить) -----
ipcMain.handle('update:get-status', () => {
  ensureInstallDirProbed()
  const payload = buildUpdateStatusPayload()
  return {
    ...payload,
    supported: Boolean(autoUpdater) && !isDev,
    currentVersion: app.getVersion(),
    stage: updateStage,
    installDir: getInstallDir(),
    writable: installDirWritable,
    manualDownloadUrl: MANUAL_DOWNLOAD_URL,
    lastError: lastUpdateError ? {
      stage: lastUpdateError.stage,
      code: lastUpdateError.code,
      message: lastUpdateError.message,
      hint: lastUpdateError.hint,
    } : null,
  }
})

ipcMain.handle('update:check', async () => {
  return await checkForUpdates(true)
})

ipcMain.handle('update:install', async () => {
  return await installUpdate()
})

ipcMain.handle('update:skip', (event, version) => {
  // version приходит из рендерера: принимаем только похожее на версию, чтобы
  // нельзя было записать в settings произвольную строку.
  if (updateUtils && typeof updateUtils.isValidVersion === 'function' && updateUtils.isValidVersion(version)) {
    setSkippedUpdateVersion(version)
  } else if (version) {
    logUpdate('skip requested with invalid version - ignored: ' + String(version).slice(0, 40))
  }
  if (updateWindow && !updateWindow.isDestroyed()) updateWindow.close()
  return true
})

// Ручная загрузка установщика. URL строго фиксированный (MANUAL_DOWNLOAD_URL):
// из рендерера нельзя передать произвольную ссылку, поэтому openExternal не
// может быть использован как «открыть что угодно».
ipcMain.handle('update:open-manual', async () => {
  try {
    await shell.openExternal(MANUAL_DOWNLOAD_URL)
    logUpdate('manual download page opened: ' + MANUAL_DOWNLOAD_URL)
    return { ok: true, url: MANUAL_DOWNLOAD_URL }
  } catch (e) {
    logUpdate('openExternal failed: ' + (e && e.message ? e.message : e))
    return { ok: false, error: 'Не удалось открыть браузер. Откройте вручную: ' + MANUAL_DOWNLOAD_URL }
  }
})

// Сведения для поддержки: версия, путь установки, права на запись, место на
// диске, ОС, этап/код/текст последней ошибки и app-update.yml.
ipcMain.handle('update:get-diagnostics', () => {
  try {
    return buildUpdateDiagnostics()
  } catch (e) {
    logUpdate('build diagnostics failed: ' + (e && e.message ? e.message : e))
    return { currentVersion: app.getVersion(), installDir: getInstallDir(), error: 'diagnostics failed' }
  }
})

ipcMain.handle('update:copy-diagnostics', () => {
  try {
    const diagnostics = buildUpdateDiagnostics()
    const text = updateUtils && typeof updateUtils.formatDiagnosticsText === 'function'
      ? updateUtils.formatDiagnosticsText(diagnostics)
      : JSON.stringify(diagnostics, null, 2)
    clipboard.writeText(text)
    logUpdate('diagnostics copied to clipboard')
    return { ok: true, text: text }
  } catch (e) {
    logUpdate('copy diagnostics failed: ' + (e && e.message ? e.message : e))
    return { ok: false, error: 'Не удалось скопировать сведения. Попробуйте ещё раз.' }
  }
})

function createWizardWindow() {
  wizardWindow = new BrowserWindow({
    width: 900,
    height: 700,
    resizable: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
    },
    icon: path.join(__dirname, 'icon.png'),
  })

  const wizardHtml = path.join(__dirname, 'wizard.html')
  wizardWindow.loadFile(wizardHtml)

  // Open DevTools in development
  if (isDev) {
    wizardWindow.webContents.openDevTools()
  }

  wizardWindow.on('closed', () => {
    wizardWindow = null
  })
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1000,
    minHeight: 700,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
    },
    icon: path.join(__dirname, 'icon.png'),
    show: false,
  })

 if (isDev) {
   console.log('[Main] Loading dev URL: http://localhost:3000')
   mainWindow.loadURL('http://localhost:3000')
 } else {
   const indexPath = path.join(__dirname, 'frontend', 'dist', 'index.html')
   console.log('[Main] Loading file:', indexPath)
   console.log('[Main] File exists:', fs.existsSync(indexPath))
   mainWindow.loadFile(indexPath)
 }

  mainWindow.once('ready-to-show', () => {
    mainWindow.show()
  })

  if (isDev) {
    mainWindow.webContents.openDevTools()
  }

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

ipcMain.handle('get-settings', () => {
  return getSettings()
})

ipcMain.handle('save-settings', (event, settings) => {
  saveSettings(settings)
  return true
})

ipcMain.handle('wizard-complete', (event, settings) => {
  logMain(`wizard-complete called with settings: ${JSON.stringify(redactSettings(settings))}`)
  saveSettings(settings)
  // Раньше здесь сначала закрывалось окно мастера (wizardWindow.close()), а
  // основное окно создавалось только через 1 секунду в setTimeout. Но в момент
  // между закрытием мастера и появлением основного окна открытых окон становилось
  // РОВНО НОЛЬ - а на это событие ('window-all-closed', см. ниже) приложение
  // реагирует полным завершением процесса (это нормально для десктоп-приложений
  // Windows, если не предотвратить намеренно). Именно поэтому после нажатия
  // "Готово" ничего не происходило - весь процесс Electron успевал закрыться
  // раньше, чем срабатывал отложенный createMainWindow().
  //
  // Исправление: создаём основное окно СРАЗУ и закрываем окно мастера только
  // после того, как основное окно реально готово показаться - открытых окон
  // никогда не становится 0, и приложение не завершается само по себе.
  createMainWindow()
  if (mainWindow) {
    mainWindow.once('ready-to-show', () => {
      if (wizardWindow) {
        wizardWindow.close()
      }
    })
  } else if (wizardWindow) {
    wizardWindow.close()
  }
  return true
})

app.whenReady().then(async () => {
  // Стандартное меню Electron (File/Edit/View/Window/Help) предназначено для
  // отладки самого Electron и не нужно в готовом десктоп-приложении для конечного
  // пользователя - оно только путает и выглядит "не как настоящая программа".
  Menu.setApplicationMenu(null)
  refreshIconCacheOnce()

  // Заранее (до скачивания) выясняем, можно ли писать в папку установки.
  // Если приложение стоит в Program Files, прав может не хватить - тогда в UI
  // сразу показываем баннер и кнопку ручной загрузки, не дожидаясь сбоя.
  ensureInstallDirProbed()

  showSplash()
  const settings = getSettings()
  logMain(`whenReady: settings = ${JSON.stringify(redactSettings(settings))}`)
  if (!settings || !settings.setupComplete) {
    logMain('Decision: FIRST RUN (setupComplete is not true) -> will show WIZARD')
    const started = startBackend()
    if (!started) {
      closeSplash()
      dialog.showErrorBox(
        'Ошибка запуска сервера',
        `Не удалось запустить сервер. Проверьте:\n1. Python 3.12 установлен\n2. Зависимости бэкенда установлены\n3. Папка backend существует\n\nЛог: ${logPath}`
      )
      app.quit()
      return
    }
    logMain('Waiting for backend to be ready...')
    const ready = await waitForBackend(120, 1000)
    closeSplash()
    if (ready) {
      logMain('Backend is ready. Opening WIZARD window.')
      createWizardWindow()
    } else {
      logMain('ERROR: Backend failed to respond in time. Opening WIZARD anyway.')
      // Окно создаём ДО showErrorBox: showErrorBox - блокирующий модальный
      // диалог, и пока он висит, открытых BrowserWindow было бы 0 - тот же
      // паттерн, что уже вызывал баг с преждевременным app.quit() по
      // window-all-closed (см. wizard-complete handler ниже).
      createWizardWindow()
      dialog.showErrorBox(
        'Сервер не отвечает',
        'Сервер запущен, но не отвечает. Возможно, порт 8000 занят.\n\nПопробуйте:\n1. Перезагрузить компьютер\n2. Или запустить backend вручную:\n   cd backend && py -3.12 -m uvicorn main:root_app --host 127.0.0.1 --port 8000'
      )
    }
  } else {
    logMain('Decision: setupComplete=true -> will show MAIN WINDOW directly (skipping wizard)')
    const started = startBackend()
    const ready = started && await waitForBackend(120, 1000)
    closeSplash()
    if (ready) {
      logMain('Backend is ready. Opening MAIN window.')
      createMainWindow()
      // Если в прошлый раз установка обновления не применилась (например, не
      // хватило прав на Program Files), покажем причину и кнопку ручной
      // загрузки. Через задержку - чтобы окно успело открыться.
      setTimeout(() => maybeShowPendingInstallFailure(), 1500)
      // Проверяем наличие обновлений в фоне (после открытия окна) - приложение
      // спокойно откроется, а если найдена новая версия - покажется диалог с
      // описанием изменений и кнопками «Установить / Пропустить».
      setTimeout(() => checkForUpdates(false), 3000)
    } else {
      logMain('ERROR: Backend failed to respond in time. Opening MAIN window anyway.')
      // См. комментарий у аналогичной ветки WIZARD выше: окно создаём до
      // блокирующего showErrorBox, чтобы не было момента с 0 открытых окон.
      createMainWindow()
      dialog.showErrorBox(
        'Сервер не отвечает',
        `Сервер запущен, но не отвечает. Попробуйте перезапустить приложение.\n\nЛог: ${logPath}`
      )
    }
  }
})

app.on('window-all-closed', () => {
  stopBackend()
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    const settings = getSettings()
    if (!settings || !settings.setupComplete) {
      startBackend()
      setTimeout(() => {
        createWizardWindow()
      }, 5000)
    } else {
      startBackend()
      setTimeout(() => {
        createMainWindow()
      }, 5000)
    }
  }
})

app.on('before-quit', () => {
  stopBackend()
  // autoInstallOnAppQuit=true: electron-updater попробует молча доустановить
  // скачанное обновление при выходе. Ставим маркер, чтобы при следующем
  // запуске понять, применилось ли оно, и не оставить пользователя без
  // объяснения, если установка не удалась.
  if (updateDownloadedVersion && !updateInstallRequested) {
    writePendingInstallMarker(updateDownloadedVersion)
  }
})
