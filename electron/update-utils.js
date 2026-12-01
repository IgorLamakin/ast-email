'use strict'
// Чистая логика автообновления: никакого Electron, fs и сети, чтобы её можно
// было покрыть обычными node-тестами (electron/main.js в тестах не грузится -
// модуль 'electron' вне запущенного приложения недоступен).
//
// Почему так: раньше ошибка обновления доходила до пользователя только как
// строка err.message. Этап (проверка / загрузка / установка), код ошибки и
// stack терялись, а ошибка этапа «проверка» вообще не показывалась в UI,
// потому что окно обновления открывалось только по событию update-available.
// Из-за этого разобрать сбой на чужой машине было невозможно.

// Единственный разрешённый адрес ручной загрузки. Зашит в код, а не приходит
// из update-метаданных или рендерера: shell.openExternal не должен уметь
// открыть произвольную ссылку (безопасность).
const MANUAL_DOWNLOAD_URL = 'https://github.com/IgorLamakin/ast-email/releases/latest'

// Этап обновления. Именно этого поля не хватало в логах: по сообщению
// «Cannot check for updates» нельзя было понять, что сломалось.
const STAGE_TITLES = Object.freeze({
  check: 'Проверка обновлений',
  download: 'Загрузка обновления',
  install: 'Установка обновления',
})

const DEFAULT_HINT = 'Не удалось обновить приложение автоматически. Скачайте установщик вручную кнопкой ниже — шаблоны, контакты и история отправок сохранятся.'

// Коды ошибок Node/Chromium/electron-updater, которые реально встречаются на
// Windows. Наборы нужны, чтобы дать пользователю не «ошибка», а конкретное
// действие.
const PERMISSION_CODES = new Set(['EACCES', 'EPERM', 'EBUSY', 'EROFS', 'ERROR_ACCESS_DENIED', 'UNKNOWN'])
const DISK_CODES = new Set(['ENOSPC', 'EDQUOT'])
const NETWORK_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT',
  'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'EHOSTDOWN', 'ENOTCONN', 'EPIPE', 'EPROTO',
])
const SIGNATURE_CODES = new Set(['ERR_UPDATER_INVALID_SIGNATURE'])
const METADATA_CODES = new Set([
  'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND',
  'ERR_UPDATER_LATEST_VERSION_NOT_FOUND',
  'ERR_UPDATER_INVALID_RELEASE_FEED',
  'ERR_UPDATER_INVALID_UPDATE_INFO',
  'ERR_UPDATER_INVALID_VERSION',
  'ERR_UPDATER_INVALID_CHANNEL',
  'ERR_UPDATER_INVALID_PROVIDER_CONFIGURATION',
  'ERR_UPDATER_UNSUPPORTED_PROVIDER',
  'ERR_UPDATER_NO_FILES_PROVIDED',
  'ERR_UPDATER_NO_CHECKSUM',
  'ERR_UPDATER_NO_PUBLISHED_VERSIONS',
  'ERR_UPDATER_ASSET_NOT_FOUND',
  'ERR_UPDATER_RELEASE_NOT_FOUND',
  'ERR_UPDATER_BLOCKMAP_FILE_NOT_FOUND',
])
// Свои коды (не из electron-updater) - ситуации, которые мы распознаём сами.
const STALLED_CODE = 'ERR_UPDATER_DOWNLOAD_STALLED'
const INSTALL_NOT_APPLIED_CODE = 'ERR_UPDATER_INSTALL_NOT_APPLIED'
const UNAVAILABLE_CODE = 'ERR_UPDATER_UNAVAILABLE'

function getStageTitle(stage) {
  return STAGE_TITLES[stage] || 'Обновление приложения'
}

function normalizeStage(stage) {
  return typeof stage === 'string' && Object.prototype.hasOwnProperty.call(STAGE_TITLES, stage) ? stage : ''
}

// Версия приходит из рендерера (update:skip) - принимаем только похожее на
// semver, чтобы нельзя было записать в настройки произвольную строку.
const VERSION_RE = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z][0-9A-Za-z.-]{0,30})?$/

function isValidVersion(value) {
  return typeof value === 'string' && value.length <= 64 && VERSION_RE.test(value)
}

function extractErrorCode(err) {
  if (!err || typeof err !== 'object') return ''
  const raw = err.code != null ? err.code : err.errno
  if (typeof raw === 'string' && raw.trim()) return raw.trim().toUpperCase()
  if (typeof raw === 'number') return String(raw)
  return ''
}

function extractMessage(err) {
  if (err == null) return ''
  if (typeof err === 'string') return err
  if (typeof err.message === 'string' && err.message) return err.message
  try {
    return String(err)
  } catch (e) {
    return ''
  }
}

function extractCodeFromMessage(message) {
  if (!message) return ''
  // Сначала net::ERR_*: иначе общая регулярка ERR_[A-Z0-9_]+ съест код
  // Chromium и мы потеряем префикс NET::.
  const net = message.match(/net::(ERR_[A-Z0-9_]+)/)
  if (net) return 'NET::' + net[1]
  const updater = message.match(/ERR_[A-Z0-9_]+/)
  if (updater) return updater[0]
  return ''
}

function isNetworkMessage(message) {
  if (!message) return false
  return /net::ERR_|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ENETDOWN|EHOSTDOWN|ENOTCONN|EPROTO|socket hang up|getaddrinfo/i.test(message)
}

function isCertificateMessage(message) {
  if (!message) return false
  return /net::ERR_CERT_|net::ERR_SSL_|CERT_[A-Z_]|certificate|сертификат/i.test(message)
}

function isPermissionMessage(message) {
  if (!message) return false
  return /EACCES|EPERM|EBUSY|access is denied|permission denied|отказано в доступе|нет доступа/i.test(message)
}

/**
 * Разбирает ошибку обновления в понятную пользователю форму.
 * @param {*} err ошибка (Error, строка, объект с code/message)
 * @param {string|{stage?:string}} [stageOrOptions] этап, на котором произошёл сбой
 * @returns {{stage:string, code:string, message:string, hint:string}}
 */
function classifyUpdateError(err, stageOrOptions) {
  let stage = ''
  if (typeof stageOrOptions === 'string') {
    stage = normalizeStage(stageOrOptions)
  } else if (stageOrOptions && typeof stageOrOptions === 'object') {
    stage = normalizeStage(stageOrOptions.stage) || normalizeStage(err && err.stage)
  }
  if (!stage && err && typeof err === 'object') stage = normalizeStage(err.stage)

  const code = extractErrorCode(err) || extractCodeFromMessage(extractMessage(err))
  const message = extractMessage(err) || 'Неизвестная ошибка обновления'
  let hint = DEFAULT_HINT

  // Порядок проверок важен: ENOSPC/EACCES могут встречаться при загрузке во
  // временную папку не меньше, чем при установке, поэтому причина важнее этапа.
  if (code === STALLED_CODE) {
    hint = 'Загрузка обновления прервалась: сервер перестал присылать данные. Проверьте интернет, антивирус или прокси и нажмите «Повторить». Если не поможет — скачайте установщик вручную.'
  } else if (code === INSTALL_NOT_APPLIED_CODE) {
    hint = 'Автоматическая установка не завершилась: приложению не хватило прав на запись в папку установки (обычно C:\\Program Files) либо установщик был заблокирован. Скачайте установщик вручную и запустите его от имени администратора — данные сохранятся.'
  } else if (code === UNAVAILABLE_CODE) {
    hint = 'Автообновление недоступно в этой сборке приложения. Скачайте установщик вручную кнопкой ниже.'
  } else if (PERMISSION_CODES.has(code) || (!DISK_CODES.has(code) && isPermissionMessage(message))) {
    hint = 'Нет прав на запись в папку установки. Приложение, скорее всего, установлено в Program Files: скачайте установщик вручную и запустите его от имени администратора.'
  } else if (DISK_CODES.has(code)) {
    hint = 'На диске недостаточно свободного места. Освободите место и повторите попытку или скачайте установщик вручную.'
  } else if (SIGNATURE_CODES.has(code) || /signature|sha512|checksum|подпис|контрольн(ая|ой) сумм/i.test(message)) {
    hint = 'Загруженный установщик повреждён или не прошёл проверку подписи. Скачайте установщик вручную заново — данные сохранятся.'
  } else if (isCertificateMessage(message)) {
    hint = 'Не удалось установить защищённое соединение с GitHub. Проверьте дату и время на компьютере, а также антивирус/прокси. Можно скачать установщик вручную.'
  } else if (NETWORK_CODES.has(code) || isNetworkMessage(message)) {
    hint = 'Нет связи с сервером обновлений GitHub. Проверьте интернет, прокси или антивирус. Если не поможет — скачайте установщик вручную.'
  } else if (METADATA_CODES.has(code)) {
    hint = 'Сервер обновлений вернул некорректные данные о релизе. Скачайте установщик вручную.'
  } else if (code === 'ERR_UPDATER_OLD_FILE_NOT_FOUND' || code === 'ERR_UPDATER_ZIP_FILE_NOT_FOUND' || code === 'ENOENT') {
    hint = 'Не найден файл обновления (возможно, его удалил антивирус). Скачайте установщик вручную.'
  } else if (code === 'ERR_UPDATER_WEB_INSTALLER_DISABLED') {
    hint = 'Автообновление этой сборки отключено. Скачайте установщик вручную кнопкой ниже.'
  }

  return { stage: stage || '', code: code || 'UNKNOWN', message, hint }
}

function normalizePathForCompare(value) {
  return String(value == null ? '' : value).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
}

/**
 * Установлено ли приложение в Program Files / Program Files (x86) — там для
 * записи нужны права администратора, и silent-установка обновления может
 * молча не примениться.
 */
function isProgramFilesPath(installDir, env) {
  const dir = normalizePathForCompare(installDir)
  if (!dir) return false
  const environment = env || {}
  const roots = [
    environment.ProgramFiles,
    environment['ProgramFiles(x86)'],
    environment.ProgramW6432,
    'C:\\Program Files',
    'C:\\Program Files (x86)',
  ]
  for (const root of roots) {
    const prefix = normalizePathForCompare(root)
    if (!prefix) continue
    if (dir === prefix || dir.indexOf(prefix + '\\') === 0) return true
  }
  return false
}

function formatBytes(bytes) {
  const value = Number(bytes)
  if (bytes == null || !Number.isFinite(value) || value < 0) return 'неизвестно'
  const units = [
    { label: 'ТБ', size: 1024 * 1024 * 1024 * 1024 },
    { label: 'ГБ', size: 1024 * 1024 * 1024 },
    { label: 'МБ', size: 1024 * 1024 },
    { label: 'КБ', size: 1024 },
  ]
  for (const unit of units) {
    if (value >= unit.size) {
      const rounded = Math.round((value / unit.size) * 10) / 10
      return String(rounded).replace('.', ',') + ' ' + unit.label
    }
  }
  return Math.round(value) + ' Б'
}

function formatDateTimeRu(value) {
  const date = value instanceof Date ? value : new Date(value || Date.now())
  if (!date || Number.isNaN(date.getTime())) return 'неизвестно'
  const pad = (num) => String(num).padStart(2, '0')
  return pad(date.getDate()) + '.' + pad(date.getMonth() + 1) + '.' + date.getFullYear() +
    ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds())
}

function truncateText(value, limit) {
  const text = String(value == null ? '' : value)
  if (text.length <= limit) return text
  return text.slice(0, limit) + '\n… (обрезано, всего ' + text.length + ' символов)'
}

function describeWritable(writable) {
  if (writable === true) return 'разрешена'
  if (writable === false) return 'ЗАПРЕЩЕНА (нужны права администратора)'
  return 'не определена'
}

/**
 * Собирает объект диагностики для кнопки «Скопировать сведения для поддержки».
 * Все поля приводятся к строкам/числам, чтобы JSON был предсказуемым.
 */
function buildDiagnostics(input) {
  const data = input || {}
  const now = data.now instanceof Date ? data.now : new Date(data.now || Date.now())
  let error = null
  if (data.error) {
    const source = data.error
    const classified = classifyUpdateError(source, data.errorStage || (source && source.stage))
    error = {
      stage: classified.stage,
      code: classified.code,
      message: classified.message,
      hint: classified.hint,
      stack: typeof source.stack === 'string' ? truncateText(source.stack, 4000) : '',
    }
  }
  const installDir = data.installDir ? String(data.installDir) : 'неизвестно'
  return {
    generatedAt: now.toISOString(),
    generatedAtText: formatDateTimeRu(now),
    currentVersion: data.currentVersion ? String(data.currentVersion) : 'неизвестно',
    installDir,
    writable: data.writable === true ? true : data.writable === false ? false : null,
    installInProgramFiles: isProgramFilesPath(installDir),
    freeDiskBytes: Number.isFinite(Number(data.freeDiskBytes)) ? Number(data.freeDiskBytes) : null,
    platform: String(data.platform || 'unknown'),
    osVersion: data.osVersion ? String(data.osVersion) : '',
    releaseChannel: data.releaseChannel ? String(data.releaseChannel) : 'latest',
    error,
    appUpdateYml: typeof data.appUpdateYml === 'string' && data.appUpdateYml ? data.appUpdateYml : 'не найден',
  }
}

/**
 * Текст для буфера обмена: его пользователь пришлёт в поддержку, поэтому
 * подписи на русском, а технические значения — как есть.
 */
function formatDiagnosticsText(diagnostics) {
  const diag = diagnostics || {}
  const lines = []
  lines.push('Сведения об обновлении AST Email Templates')
  lines.push('Дата диагностики: ' + (diag.generatedAtText || formatDateTimeRu(diag.generatedAt)))
  lines.push('Версия приложения: ' + (diag.currentVersion || 'неизвестно'))
  lines.push('Папка установки: ' + (diag.installDir || 'неизвестно'))
  lines.push('Запись в папку установки: ' + describeWritable(diag.writable))
  if (diag.installInProgramFiles) lines.push('Установка в Program Files: да (для обновления нужны права администратора)')
  lines.push('Свободно на диске: ' + formatBytes(diag.freeDiskBytes))
  lines.push('ОС: ' + [diag.platform, diag.osVersion].filter(Boolean).join(' '))
  lines.push('Канал обновления: ' + (diag.releaseChannel || 'latest'))
  lines.push('Ручная загрузка: ' + MANUAL_DOWNLOAD_URL)
  if (diag.error) {
    const stage = diag.error.stage ? getStageTitle(diag.error.stage) + ' (' + diag.error.stage + ')' : 'не определён'
    lines.push('Этап ошибки: ' + stage)
    lines.push('Код ошибки: ' + (diag.error.code || 'UNKNOWN'))
    lines.push('Текст ошибки: ' + (diag.error.message || 'неизвестно'))
    lines.push('Что делать: ' + (diag.error.hint || DEFAULT_HINT))
    if (diag.error.stack) {
      lines.push('Стек ошибки:')
      lines.push(diag.error.stack)
    }
  } else {
    lines.push('Ошибок обновления не зафиксировано.')
  }
  lines.push('app-update.yml:')
  lines.push(truncateText(diag.appUpdateYml || 'не найден', 1200))
  return lines.join('\n')
}

module.exports = {
  MANUAL_DOWNLOAD_URL,
  STAGE_TITLES,
  DEFAULT_HINT,
  getStageTitle,
  classifyUpdateError,
  buildDiagnostics,
  formatDiagnosticsText,
  formatBytes,
  formatDateTimeRu,
  isProgramFilesPath,
  isValidVersion,
  describeWritable,
}
