'use strict'
// Статические проверки связки update.html <-> preload.js <-> main.js и сборки
// electron-builder. main.js здесь НЕ загружается (модуль electron вне
// приложения недоступен) - файлы читаются как текст. Цель: не дать каналам
// окна обновления «отвязаться» от белого списка preload или от IPC-обработчиков.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const electronDir = path.join(__dirname, '..')

function readFile(name) {
  return fs.readFileSync(path.join(electronDir, name), 'utf8')
}

test('сборка electron-builder включает update-utils.js и скрипт тестов', () => {
  const pkg = JSON.parse(readFile('package.json'))
  // Файл обязателен в files: main.js требует его при старте, а files - белый
  // список, всё остальное в asar не попадает.
  assert.ok(pkg.build.files.includes('update-utils.js'), 'update-utils.js должен быть в build.files')
  assert.equal(pkg.scripts.test, 'node --test')
  // Версия не должна меняться этой задачей.
  assert.equal(pkg.version, '2.7.1')
})

test('все IPC-каналы окна обновления разрешены в preload и обработаны в main', () => {
  const html = readFile('update.html')
  const preload = readFile('preload.js')
  const main = readFile('main.js')

  const invokeChannels = [...html.matchAll(/ast\.invoke\(\s*'([^']+)'/g)].map((m) => m[1])
  const listenChannels = [...html.matchAll(/ast\.on\(\s*'([^']+)'/g)].map((m) => m[1])

  assert.ok(invokeChannels.length > 0, 'update.html должен вызывать IPC-каналы')
  for (const channel of invokeChannels) {
    assert.ok(preload.includes("'" + channel + "'"), 'канал "' + channel + '" отсутствует в белом списке preload.js')
    assert.ok(main.includes("ipcMain.handle('" + channel + "'"), 'нет ipcMain.handle для "' + channel + '"')
  }
  for (const channel of listenChannels) {
    assert.ok(preload.includes("'" + channel + "'"), 'канал прослушивания "' + channel + '" отсутствует в preload.js')
  }

  // Ручная загрузка и диагностика обязательны как запасной путь.
  assert.ok(invokeChannels.includes('update:open-manual'))
  assert.ok(invokeChannels.includes('update:copy-diagnostics'))
  // update:get-diagnostics используется для получения объекта диагностики
  // (окно берёт готовый текст через copy), но канал должен быть доступен.
  assert.ok(preload.includes("'update:get-diagnostics'"))
  assert.ok(main.includes("ipcMain.handle('update:get-diagnostics'"))
})

test('в окнах не включён nodeIntegration, openExternal вызывается только с фиксированным URL', () => {
  for (const name of ['main.js', 'preload.js']) {
    const source = readFile(name)
    assert.ok(!/nodeIntegration\s*:\s*true/.test(source), name + ': nodeIntegration не должен включаться')
  }
  const main = readFile('main.js')
  const externalCalls = [...main.matchAll(/shell\.openExternal\(([^)]*)\)/g)].map((m) => m[1].trim())
  assert.ok(externalCalls.length > 0, 'должна быть ручная загрузка через shell.openExternal')
  for (const arg of externalCalls) {
    assert.equal(arg, 'MANUAL_DOWNLOAD_URL', 'openExternal должен принимать только фиксированный URL')
  }
})

test('main.js пишет в журнал этап и stack ошибки обновления', () => {
  const main = readFile('main.js')
  assert.match(main, /logUpdate\('stack:/, 'в журнал должен попадать stack ошибки')
  assert.match(main, /logUpdate\('FAILED stage=/, 'в журнал должен попадать этап ошибки')
  // Падающая проверка обновлений раньше давала unhandled rejection: промис
  // checkForUpdates обязан ожидаться через await.
  assert.match(main, /await autoUpdater\.checkForUpdates\(\)/)
})

test('диагностика содержит запись в папку установки, место на диске и ошибку', () => {
  const main = readFile('main.js')
  assert.match(main, /freeDiskBytes/)
  assert.match(main, /writable: installDirWritable/)
  assert.match(main, /readAppUpdateYml\(\)/)
  const utils = require('../update-utils')
  const text = utils.formatDiagnosticsText(utils.buildDiagnostics({
    currentVersion: '2.7.1',
    installDir: 'C:\\Program Files\\AST Email Templates',
    writable: false,
    platform: 'win32',
    freeDiskBytes: 1024 * 1024 * 1024,
    errorStage: 'install',
    error: Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }),
    appUpdateYml: 'owner: IgorLamakin',
  }))
  assert.match(text, /Запись в папку установки: ЗАПРЕЩЕНА/)
  assert.match(text, /Свободно на диске: 1 ГБ/)
  assert.match(text, /Код ошибки: EACCES/)
})
