import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const publicDir = path.join(rootDir, 'public')
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function readPngHeader(filePath) {
  const buf = fs.readFileSync(filePath)
  assert.ok(buf.length > 24, `${filePath} must be larger than PNG header`)
  assert.ok(buf.subarray(0, 8).equals(PNG_SIGNATURE), `${filePath} must have a valid PNG signature`)
  assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR', `${filePath} must start with IHDR chunk`)
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    bytes: buf.length,
  }
}

test('PWA-02: site.webmanifest exists, parses cleanly, and declares required standalone identity', () => {
  const manifestPath = path.join(publicDir, 'site.webmanifest')
  assert.ok(fs.existsSync(manifestPath), 'public/site.webmanifest must exist')

  const raw = fs.readFileSync(manifestPath, 'utf8')
  const manifest = JSON.parse(raw)

  assert.equal(manifest.id, '/')
  assert.equal(manifest.name, 'SA Chat')
  assert.equal(manifest.short_name, 'SA Chat')
  assert.equal(typeof manifest.description, 'string')
  assert.ok(manifest.description.length > 0)
  assert.equal(manifest.start_url, '/')
  assert.equal(manifest.scope, '/')
  assert.equal(manifest.display, 'standalone')
  assert.equal(manifest.orientation, 'any')
  assert.match(manifest.theme_color, /^#[0-9a-fA-F]{6}$/)
  assert.match(manifest.background_color, /^#[0-9a-fA-F]{6}$/)
  assert.equal(manifest.prefer_related_applications, false)
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 3)

  const icon192 = manifest.icons.find((i) => i.src === '/icons/icon-192.png')
  assert.ok(icon192, 'manifest must declare /icons/icon-192.png')
  assert.equal(icon192.sizes, '192x192')
  assert.equal(icon192.type, 'image/png')
  assert.equal(icon192.purpose, 'any')

  const icon512 = manifest.icons.find((i) => i.src === '/icons/icon-512.png')
  assert.ok(icon512, 'manifest must declare /icons/icon-512.png')
  assert.equal(icon512.sizes, '512x512')
  assert.equal(icon512.type, 'image/png')
  assert.equal(icon512.purpose, 'any')

  const maskable = manifest.icons.find((i) => i.src === '/icons/icon-512-maskable.png')
  assert.ok(maskable, 'manifest must declare /icons/icon-512-maskable.png')
  assert.equal(maskable.sizes, '512x512')
  assert.equal(maskable.type, 'image/png')
  assert.equal(maskable.purpose, 'maskable')
})

test('PWA-02: PNG icons and favicon assets exist with genuine binary headers and exact dimensions', () => {
  const expectedPngs = [
    ['icons/icon-192.png', 192, 192],
    ['icons/icon-512.png', 512, 512],
    ['icons/icon-512-maskable.png', 512, 512],
    ['icons/apple-touch-icon.png', 180, 180],
  ]
  for (const [relPath, expectedW, expectedH] of expectedPngs) {
    const fullPath = path.join(publicDir, relPath)
    assert.ok(fs.existsSync(fullPath), `${relPath} must exist`)
    const info = readPngHeader(fullPath)
    assert.equal(info.width, expectedW, `${relPath} width must be ${expectedW}`)
    assert.equal(info.height, expectedH, `${relPath} height must be ${expectedH}`)
  }

  const masterSvgPath = path.join(publicDir, 'icons/icon-master.svg')
  assert.ok(fs.existsSync(masterSvgPath), 'public/icons/icon-master.svg must exist')
  assert.match(fs.readFileSync(masterSvgPath, 'utf8'), /<svg[\s\S]*viewBox="0 0 512 512"/)

  const faviconSvgPath = path.join(publicDir, 'favicon.svg')
  assert.ok(fs.existsSync(faviconSvgPath), 'public/favicon.svg must exist')
  assert.match(fs.readFileSync(faviconSvgPath, 'utf8'), /<svg[\s\S]*viewBox="0 0 64 64"/)

  const faviconIcoPath = path.join(publicDir, 'favicon.ico')
  assert.ok(fs.existsSync(faviconIcoPath), 'public/favicon.ico must exist')
  const ico = fs.readFileSync(faviconIcoPath)
  assert.equal(ico.readUInt16LE(0), 0, 'ICO reserved header must be 0')
  assert.equal(ico.readUInt16LE(2), 1, 'ICO type header must be 1')
  assert.ok(ico.readUInt16LE(4) >= 2, 'ICO must embed multiple icon sizes')
})

test('PWA-02: index.html links manifest, favicons, Apple touch icon, and mobile web-app metadata', () => {
  const html = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8')
  assert.match(html, /viewport-fit=cover/)
  assert.match(html, /<link rel="manifest" href="\/site\.webmanifest"\s*\/>/)
  assert.match(html, /<link rel="icon" type="image\/svg\+xml" href="\/favicon\.svg"\s*\/>/)
  assert.match(html, /<link rel="icon" type="image\/x-icon" href="\/favicon\.ico"/)
  assert.match(html, /<link rel="apple-touch-icon" sizes="180x180" href="\/icons\/apple-touch-icon\.png"\s*\/>/)
  assert.match(html, /<meta name="mobile-web-app-capable" content="yes"\s*\/>/)
  assert.match(html, /<meta name="apple-mobile-web-app-capable" content="yes"\s*\/>/)
  assert.match(html, /<meta name="apple-mobile-web-app-title" content="SA Chat"\s*\/>/)
  assert.match(html, /<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent"\s*\/>/)
})

test('PWA-02: Nginx configs serve /site.webmanifest with manifest MIME, no-cache, 404 fallback, and security headers', () => {
  for (const rel of ['ops/nginx/prod.conf', 'nginx.conf']) {
    const conf = fs.readFileSync(path.join(rootDir, rel), 'utf8')
    const idx = conf.indexOf('location = /site.webmanifest')
    assert.ok(idx > -1, `${rel} must define exact-match location = /site.webmanifest`)
    const block = conf.slice(idx, idx + 600)
    assert.match(block, /try_files \$uri =404;/)
    assert.match(block, /default_type application\/manifest\+json;/)
    assert.match(block, /Cache-Control "no-cache" always;/)
    assert.match(block, /X-Content-Type-Options nosniff always;/)
    assert.match(block, /Referrer-Policy no-referrer always;/)
    assert.match(block, /X-Frame-Options DENY always;/)
    assert.match(block, /Content-Security-Policy \$sa_csp_policy always;/)
  }
})

test('PWA-02: existing public/sw.js remains present and push-only without Matrix API caching', () => {
  const swPath = path.join(publicDir, 'sw.js')
  assert.ok(fs.existsSync(swPath), 'public/sw.js must remain present')
  const sw = fs.readFileSync(swPath, 'utf8')
  assert.match(sw, /self\.addEventListener\('push'/)
  assert.match(sw, /self\.addEventListener\('notificationclick'/)
  assert.doesNotMatch(sw, /self\.addEventListener\('fetch'/)
})
