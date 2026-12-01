'use strict'
// Тесты чистой логики обновления. electron/main.js здесь НЕ загружается:
// вне запущенного Electron модуль 'electron' недоступен. Поэтому вся логика,
// которую нужно проверить, вынесена в ../update-utils.js.
// Запуск: cd electron && node --test
const test = require('node:test')
const assert = require('node:assert/strict')

const utils = require('../update-utils')

const {
  MANUAL_DOWNLOAD_URL,
  getStageTitle,
  classifyUpdateError,
  buildDiagnostics,
  formatDiagnosticsText,
  formatBytes,
  formatDateTimeRu,
  isProgramFilesPath,
  isValidVersion,
  describeWritable,
} = utils

function makeError(message, code) {
  const error = new Error(message)
  if (code) error.code = code
  return error
}

test('экспортирует фиксированный URL ручной загрузки', () => {
  assert.equal(MANUAL_DOWNLOAD_URL, 'https://github.com/IgorLamakin/ast-email/releases/latest')
})

test('getStageTitle: подписи этапов и безопасный default', () => {
  assert.equal(getStageTitle('check'), 'Проверка обновлений')
  assert.equal(getStageTitle('download'), 'Загрузка обновления')
  assert.equal(getStageTitle('install'), 'Установка обновления')
  assert.equal(getStageTitle('unknown-stage'), 'Обновление приложения')
  assert.equal(getStageTitle(null), 'Обновление приложения')
})

test('classifyUpdateError: EACCES -> нет прав на запись, этап сохраняется', () => {
  const result = classifyUpdateError(makeError('spawn EACCES', 'EACCES'), 'install')
  assert.equal(result.stage, 'install')
  assert.equal(result.code, 'EACCES')
  assert.match(result.hint, /прав/)
  assert.match(result.hint, /администратор/)
  assert.equal(result.message, 'spawn EACCES')
})

test('classifyUpdateError: EACCES определяется и по тексту ошибки без code', () => {
  const result = classifyUpdateError(makeError('Error: EACCES: permission denied, mkdir "C:\\Program Files\\AST"'))
  assert.match(result.hint, /прав/)
})

test('classifyUpdateError: EBUSY (файл занят) тоже про права', () => {
  const result = classifyUpdateError(makeError('resource busy', 'EBUSY'), 'download')
  assert.equal(result.stage, 'download')
  assert.match(result.hint, /прав/)
})

test('classifyUpdateError: ENOSPC -> мало места', () => {
  const result = classifyUpdateError(makeError('no space left on device', 'ENOSPC'), 'download')
  assert.equal(result.code, 'ENOSPC')
  assert.match(result.hint, /места/)
})

test('classifyUpdateError: ENOTFOUND -> нет связи с GitHub', () => {
  const result = classifyUpdateError(makeError('getaddrinfo ENOTFOUND github.com', 'ENOTFOUND'), 'check')
  assert.match(result.hint, /связи/)
  assert.match(result.hint, /интернет/)
})

test('classifyUpdateError: chromium net::ERR_INTERNET_DISCONNECTED -> сеть', () => {
  const result = classifyUpdateError(makeError('net::ERR_INTERNET_DISCONNECTED'), 'download')
  assert.equal(result.code, 'NET::ERR_INTERNET_DISCONNECTED')
  assert.match(result.hint, /связи/)
})

test('classifyUpdateError: ошибка скачивания feed -> некорректные данные релиза', () => {
  const result = classifyUpdateError(makeError('Cannot find channel latest', 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND'), 'check')
  assert.equal(result.code, 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND')
  assert.match(result.hint, /релиз/)
})

test('classifyUpdateError: неверная подпись -> предложить скачать заново', () => {
  const result = classifyUpdateError(makeError('sha512 checksum mismatch', 'ERR_UPDATER_INVALID_SIGNATURE'), 'download')
  assert.match(result.hint, /поврежд/)
})

test('classifyUpdateError: свой код ERR_UPDATER_DOWNLOAD_STALLED -> загрузка прервалась', () => {
  const result = classifyUpdateError(makeError('Download stalled', 'ERR_UPDATER_DOWNLOAD_STALLED'), 'download')
  assert.match(result.hint, /прервалась/)
  assert.match(result.hint, /Повторить/)
})

test('classifyUpdateError: установка не применилась -> админ/Program Files', () => {
  const result = classifyUpdateError(makeError('Update install was not applied', 'ERR_UPDATER_INSTALL_NOT_APPLIED'), 'install')
  assert.match(result.hint, /администратор/)
  assert.match(result.hint, /Program Files/)
})

test('classifyUpdateError: неизвестная ошибка -> общий совет со ручной загрузкой', () => {
  const result = classifyUpdateError(makeError('Unexpected failure'), 'download')
  assert.equal(result.stage, 'download')
  assert.equal(result.code, 'UNKNOWN')
  assert.match(result.hint, /вручную/)
})

test('classifyUpdateError: принимает строку и null', () => {
  const fromString = classifyUpdateError('boom', 'check')
  assert.equal(fromString.stage, 'check')
  assert.equal(fromString.message, 'boom')
  const fromNull = classifyUpdateError(null, 'check')
  assert.equal(fromNull.code, 'UNKNOWN')
  assert.ok(fromNull.message.length > 0)
})

test('classifyUpdateError: этап берётся из err.stage и из объекта-опций', () => {
  const error = makeError('failed')
  error.stage = 'download'
  assert.equal(classifyUpdateError(error).stage, 'download')
  assert.equal(classifyUpdateError(error, { stage: 'install' }).stage, 'install')
  assert.equal(classifyUpdateError(makeError('x'), 'bad-stage').stage, '')
})

test('buildDiagnostics: полный набор полей и понятная ошибка', () => {
  const now = new Date(2026, 11, 1, 12, 34, 56)
  const diag = buildDiagnostics({
    currentVersion: '2.7.1',
    installDir: 'C:\\Program Files\\AST Email Templates',
    writable: false,
    errorStage: 'install',
    error: makeError('spawn EACCES', 'EACCES'),
    platform: 'win32',
    releaseChannel: 'latest',
    freeDiskBytes: 12.5 * 1024 * 1024 * 1024,
    appUpdateYml: 'owner: IgorLamakin\nrepo: ast-email\nprovider: github',
    osVersion: 'Windows_NT 10.0.19045',
    now,
  })
  assert.equal(diag.currentVersion, '2.7.1')
  assert.equal(diag.installDir, 'C:\\Program Files\\AST Email Templates')
  assert.equal(diag.writable, false)
  assert.equal(diag.installInProgramFiles, true)
  assert.equal(diag.error.stage, 'install')
  assert.equal(diag.error.code, 'EACCES')
  assert.match(diag.error.hint, /прав/)
  assert.equal(diag.generatedAtText, '01.12.2026 12:34:56')
  assert.equal(diag.releaseChannel, 'latest')
  assert.equal(diag.freeDiskBytes, 12.5 * 1024 * 1024 * 1024)
  assert.ok(Number.isNaN(new Date(diag.generatedAt).getTime()) === false)
})

test('buildDiagnostics: без ошибки и с неизвестными значениями', () => {
  const diag = buildDiagnostics({ currentVersion: '2.7.1' })
  assert.equal(diag.error, null)
  assert.equal(diag.writable, null)
  assert.equal(diag.freeDiskBytes, null)
  assert.equal(diag.installDir, 'неизвестно')
  assert.equal(diag.appUpdateYml, 'не найден')
  assert.equal(diag.platform, 'unknown')
  assert.equal(diag.releaseChannel, 'latest')
  assert.equal(diag.installInProgramFiles, false)
})

test('buildDiagnostics: writable=null не превращается в false', () => {
  const diag = buildDiagnostics({ writable: null, freeDiskBytes: null })
  assert.equal(diag.writable, null)
  assert.equal(formatDiagnosticsText(diag).includes('Запись в папку установки: не определена'), true)
})

test('formatDiagnosticsText: содержит все данные для поддержки', () => {
  const diag = buildDiagnostics({
    currentVersion: '2.7.1',
    installDir: 'C:\\Program Files\\AST Email Templates',
    writable: false,
    errorStage: 'install',
    error: makeError('spawn EACCES', 'EACCES'),
    platform: 'win32',
    freeDiskBytes: 12.5 * 1024 * 1024 * 1024,
    appUpdateYml: 'owner: IgorLamakin\nrepo: ast-email',
    osVersion: 'Windows_NT 10.0.19045',
    now: new Date(2026, 11, 1, 12, 34, 56),
  })
  const text = formatDiagnosticsText(diag)
  assert.match(text, /Версия приложения: 2\.7\.1/)
  assert.match(text, /Папка установки: C:\\Program Files\\AST Email Templates/)
  assert.match(text, /Запись в папку установки: ЗАПРЕЩЕНА/)
  assert.match(text, /Установка в Program Files: да/)
  assert.match(text, /Свободно на диске: 12,5 ГБ/)
  assert.match(text, /Дата диагностики: 01\.12\.2026 12:34:56/)
  assert.match(text, /Этап ошибки: Установка обновления \(install\)/)
  assert.match(text, /Код ошибки: EACCES/)
  assert.match(text, /Что делать:/)
  assert.match(text, /Ручная загрузка: https:\/\/github\.com\/IgorLamakin\/ast-email\/releases\/latest/)
  assert.match(text, /app-update\.yml:/)
  assert.match(text, /owner: IgorLamakin/)
})

test('formatDiagnosticsText: без ошибки пишет, что ошибок нет', () => {
  const text = formatDiagnosticsText(buildDiagnostics({ currentVersion: '2.7.1', platform: 'win32' }))
  assert.match(text, /Ошибок обновления не зафиксировано/)
  assert.match(text, /Свободно на диске: неизвестно/)
})

test('formatDiagnosticsText: длинный app-update.yml обрезается', () => {
  const diag = buildDiagnostics({ appUpdateYml: 'x'.repeat(5000) })
  const text = formatDiagnosticsText(diag)
  assert.ok(text.length < 5000 + 2000)
  assert.match(text, /обрезано/)
})

test('formatBytes: понятные единицы', () => {
  assert.equal(formatBytes(0), '0 Б')
  assert.equal(formatBytes(512), '512 Б')
  assert.equal(formatBytes(2048), '2 КБ')
  assert.equal(formatBytes(135 * 1024 * 1024), '135 МБ')
  assert.equal(formatBytes(12.5 * 1024 * 1024 * 1024), '12,5 ГБ')
  assert.equal(formatBytes(null), 'неизвестно')
  assert.equal(formatBytes(-5), 'неизвестно')
})

test('formatDateTimeRu: детерминированный формат для поддержки', () => {
  assert.equal(formatDateTimeRu(new Date(2026, 11, 1, 12, 34, 56)), '01.12.2026 12:34:56')
  assert.equal(formatDateTimeRu(new Date(2026, 0, 9, 5, 4, 3)), '09.01.2026 05:04:03')
  assert.equal(formatDateTimeRu('not-a-date'), 'неизвестно')
})

test('isProgramFilesPath: Program Files и x86, регистр и подпапки', () => {
  const env = { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' }
  assert.equal(isProgramFilesPath('C:\\Program Files', env), true)
  assert.equal(isProgramFilesPath('C:\\Program Files\\AST Email Templates', env), true)
  assert.equal(isProgramFilesPath('c:\\program files\\ast email templates', env), true)
  assert.equal(isProgramFilesPath('C:\\Program Files (x86)\\AST Email Templates', env), true)
  assert.equal(isProgramFilesPath('C:/Program Files/AST Email Templates', env), true)
  assert.equal(isProgramFilesPath('C:\\Program Files\\AST Email Templates\\', env), true)
})

test('isProgramFilesPath: не путает с другими папками', () => {
  const env = { ProgramFiles: 'C:\\Program Files' }
  assert.equal(isProgramFilesPath('C:\\ProgramData\\AST', env), false)
  assert.equal(isProgramFilesPath('C:\\Program FilesOld\\AST', env), false)
  assert.equal(isProgramFilesPath('C:\\Users\\user\\AppData\\Local\\Programs\\AST', env), false)
  assert.equal(isProgramFilesPath('', env), false)
  assert.equal(isProgramFilesPath(null, env), false)
})

test('isValidVersion: принимает версии, отклоняет мусор из IPC', () => {
  assert.equal(isValidVersion('2.7.1'), true)
  assert.equal(isValidVersion('2.7.10'), true)
  assert.equal(isValidVersion('2.7.1-beta.1'), true)
  assert.equal(isValidVersion('2.7'), false)
  assert.equal(isValidVersion('v2.7.1'), false)
  assert.equal(isValidVersion('2.7.1 '), false)
  assert.equal(isValidVersion(''), false)
  assert.equal(isValidVersion(null), false)
  assert.equal(isValidVersion(undefined), false)
  assert.equal(isValidVersion(271), false)
  assert.equal(isValidVersion('../../etc/passwd'), false)
  assert.equal(isValidVersion('<script>alert(1)</script>'), false)
  assert.equal(isValidVersion('2.7.1'.repeat(20)), false)
})

test('describeWritable: три состояния', () => {
  assert.equal(describeWritable(true), 'разрешена')
  assert.match(describeWritable(false), /ЗАПРЕЩЕНА/)
  assert.equal(describeWritable(null), 'не определена')
})
