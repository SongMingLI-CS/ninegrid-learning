// Run after npm run build with playwright-core available to Node.
// Serve only the built UI and a guest-mode status stub inside the browser context.
// No running database, account, provider or external site is used.
const { resolve, sep, extname } = require('node:path')
const root = resolve(__dirname, '../dist')
const origin = 'http://127.0.0.1:8123'
const mime = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp',
  '.woff2': 'font/woff2', '.ico': 'image/x-icon',
}

async function serveGuest(route, errors) {
  const request = route.request()
  const url = new URL(request.url())
  if (url.origin === origin && request.method() === 'GET') {
    if (url.pathname === '/api/status') {
      return route.fulfill({ json: { accounts: false, configured: false } })
    }
    const file = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1))
    const path = resolve(root, file)
    if (path.startsWith(root + sep) && mime[extname(path)]) {
      try {
        return await route.fulfill({ body: await readFile(path), contentType: mime[extname(path)] })
      } catch (error) {
        errors.push(error.message)
      }
    }
  }
  errors.push('unexpected request: ' + request.method() + ' ' + url.pathname)
  return route.abort()
}

const assert = require('node:assert/strict')
const { devices, chromium, webkit } = require('playwright-core')
const { readFile } = require('node:fs/promises')

const profiles = ['Pixel 7', 'Galaxy Tab S4', 'iPhone 14', 'iPad Pro 11']

async function checkSize(page, size, preset) {
  await page.waitForFunction(({ width, height }) =>
    innerWidth === width && Math.abs(innerHeight - height) <= 1, size)
  const state = await page.evaluate(() => ({
    userAgent: navigator.userAgent,
    ratio: devicePixelRatio,
    overflow: document.documentElement.scrollWidth - innerWidth,
    taps: window.trustedTaps,
  }))
  assert.equal(state.userAgent, preset.userAgent)
  assert.equal(state.ratio, preset.deviceScaleFactor)
  assert(state.overflow <= 1, JSON.stringify(state))
  // WebKit on Windows can report zero maxTouchPoints even with touch enabled.
  assert(state.taps > 0, 'no trusted touchstart reached the page')
  return state.taps
}

async function run(name) {
  const { defaultBrowserType, ...preset } = devices[name]
  const landscape = devices[name + ' landscape'].viewport
  const engine = { chromium, webkit }[defaultBrowserType]
  const browser = await engine.launch({
    headless: true,
    ...(engine === chromium ? {
      executablePath: process.env.CHROME_BIN,
      args: ['--disable-background-networking', '--no-proxy-server',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    } : {}),
  })
  try {
    const context = await browser.newContext({
      ...preset, locale: 'zh-CN', reducedMotion: 'reduce', serviceWorkers: 'block',
    })
    const errors = []
    await context.addInitScript(() => {
      window.trustedTaps = 0
      addEventListener('touchstart', event => {
        if (event.isTrusted) window.trustedTaps++
      }, { capture: true, passive: true })
    })
    const page = await context.newPage()
    page.on('pageerror', e => errors.push(e.message))
    const rotate = async size => {
      await page.setViewportSize(size)
      return checkSize(page, size, preset)
    }
    await context.route('**/*', route => serveGuest(route, errors))
    await page.goto(origin)
    const open = page.getByRole('button', { name: '搜索任务', exact: true })
    const rows = page.locator('.mission-row')
    await page.waitForFunction(() => {
      const r = document.querySelector('.mission-active')?.getBoundingClientRect()
      const b = document.querySelector('.mission-scroll')?.getBoundingClientRect()
      return r && b && r.top >= Math.max(0, b.top) - 1 && r.bottom <= Math.min(innerHeight, b.bottom) + 1
    })
    assert.equal(await rows.count(), 15)
    const progress = () => page.evaluate(() =>
      JSON.parse(localStorage.getItem('ninegrid.learning.v1'))?.progress)
    await page.waitForFunction(() => localStorage.getItem('ninegrid.learning.v1') !== null)
    const before = await progress()
    assert(before)
    await open.tap()
    const search = page.getByRole('dialog', { name: '搜索任务' })
    const input = search.getByRole('combobox', { name: '搜索关键词' })
    await search.getByLabel('任务状态').selectOption('locked')
    await search.getByLabel('任务路线').selectOption('branch')
    await input.fill('广播')
    await rotate({ ...preset.viewport, height: preset.viewport.height - 240 })
    await input.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true })
    assert(await search.isVisible())
    assert(await input.evaluate(el => document.activeElement === el))
    await rotate(preset.viewport)
    const option = search.getByRole('listbox').getByRole('option').first()
    const title = await option.locator('strong').innerText()
    await option.tap()
    await page.waitForFunction(label => {
      const el = document.activeElement
      return el?.matches('.mission-active.mission-locked') &&
        el.querySelector('strong')?.textContent === label
    }, title)
    for (const size of [preset.viewport, landscape, preset.viewport]) {
      await rotate(size)
      assert.equal(await page.locator('.detail-title').innerText(), title)
      assert(await page.getByLabel('行动记录与撤离证据').isDisabled())
      assert.equal(await page.locator('.lesson-workspace').count(), 0)
      assert.deepEqual(await progress(), before)
    }
    await open.tap()
    await search.getByRole('button', { name: '关闭任务搜索' }).tap()
    await search.waitFor({ state: 'hidden' })
    const taps = await checkSize(page, preset.viewport, preset)
    await page.reload()
    await open.waitFor()
    assert.deepEqual(await progress(), before)
    // A quota failure must be visible without replacing the existing guest archive.
    await page.addInitScript(() => {
      const original = Storage.prototype.setItem
      Storage.prototype.setItem = function (key, value) {
        if (key === 'ninegrid.learning.v1') throw new DOMException('Storage full', 'QuotaExceededError')
        return original.call(this, key, value)
      }
    })
    await page.reload()
    await page.locator('.storage-warning').filter({ hasText: '自动保存失败' }).waitFor()
    assert.deepEqual(await progress(), before)
    await context.close()
    assert.deepEqual(errors, [])
    console.log('PASS', name, defaultBrowserType, browser.version(), JSON.stringify({
      portrait: preset.viewport, landscape, dpr: preset.deviceScaleFactor, taps,
    }))
  } finally {
    await browser.close()
  }
}

async function main() {
  for (const name of profiles) await run(name)
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
