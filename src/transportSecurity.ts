const TEST_MODE_KEY = 'sa-chat.insecure-lan-test-mode'
const DEV_BUILD = typeof import.meta !== 'undefined' && typeof import.meta.env !== 'undefined'
  ? Boolean(import.meta.env.DEV)
  : false

export function isInsecureLanTestModeSupported(devBuild = DEV_BUILD) {
  return Boolean(devBuild)
}

export function isPrivateLanHost(hostname = window.location.hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host === '::1' || host.endsWith('.localhost') || host.endsWith('.local')) return true
  if (host.includes(':')) return host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:')
  const octets = host.split('.').map(Number)
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return false
  return octets[0] === 10 || octets[0] === 127 || (octets[0] === 169 && octets[1] === 254) ||
    (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) || (octets[0] === 192 && octets[1] === 168)
}

export function isInsecureLanTestModeEnabled(devBuild = DEV_BUILD) {
  if (!isInsecureLanTestModeSupported(devBuild) || window.isSecureContext || !isPrivateLanHost()) return false
  try { return sessionStorage.getItem(TEST_MODE_KEY) === 'enabled' }
  catch { return false }
}

export function isSecureOrTestContext(devBuild = DEV_BUILD) {
  return Boolean(window.isSecureContext || isInsecureLanTestModeEnabled(devBuild))
}

export function enableInsecureLanTestMode(devBuild = DEV_BUILD) {
  if (!isInsecureLanTestModeSupported(devBuild) || window.isSecureContext || !isPrivateLanHost()) return false
  try { sessionStorage.setItem(TEST_MODE_KEY, 'enabled'); return true }
  catch { return false }
}

export function clearInsecureLanTestMode() {
  try { sessionStorage.removeItem(TEST_MODE_KEY) } catch { /* storage may be blocked */ }
}
