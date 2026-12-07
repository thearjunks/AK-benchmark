import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import nodemailer from 'nodemailer'
import ExcelJS from 'exceljs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { orderWebsites } from './website-order.mjs'
import { fetchWorkerArtifact } from './worker-artifact.mjs'
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net'
import { execFileSync } from 'node:child_process'

if (process.platform === 'win32') setDefaultAutoSelectFamilyAttemptTimeout(1500)
import { authPlugin } from './auth.mjs'
import { parseLegacyDesktopHistory, parseLegacyMobileHistory } from './legacy-history.mjs'

const CATEGORIES = ['performance', 'accessibility', 'best-practices', 'seo']
const SEVERITY_RANK = { Critical: 0, High: 1, Medium: 2, Low: 3 }
const STANDARD_URLS = [
  'https://www.stc.com.kw/en',
  'https://www.ooredoo.com.kw/en',
  'https://www.stc.com.sa/en/personal/home.html',
  'https://www.stc.com.bh/',
  'https://www.virginmobile.com.kw/en/',
  'https://www.kw.zain.com/en/shop'
]
const DEVICE_METRICS = ['performance', 'accessibility', 'bestPractices', 'seo']
const PAGE_SPEED_TIMEOUT_MS = 90_000
const LIGHTHOUSE_TIMEOUT_MS = 240_000
const AUTOMATION_BUDGET_MS = 20 * 60 * 1000
const PRIMARY_SCAN_CONCURRENCY = 2

export function classifyBatchFailures(failures = []) {
  return { tolerated: [...failures], blocking: [], canSend: true }
}

export function standardUrlIndex(value) {
  try {
    const normalized = new URL(value).href
    return STANDARD_URLS.findIndex(url => new URL(url).href === normalized)
  } catch { return -1 }
}

export function automationAuditPhases(urls = STANDARD_URLS) {
  const zainIndex = urls.findIndex(url => new URL(url).hostname.replace(/^www\./, '') === 'kw.zain.com')
  return {
    primaryIndices: urls.map((_, index) => index).filter(index => index !== zainIndex)
      .sort((a, b) => Number(new URL(urls[a]).hostname.includes('ooredoo.com.kw')) - Number(new URL(urls[b]).hostname.includes('ooredoo.com.kw'))),
    zainIndex
  }
}

export function automatedEmailPhases({ zainPageSpeedSucceeded, zainLighthouseSucceeded } = {}) {
  if (zainPageSpeedSucceeded) return ['daily']
  return zainLighthouseSucceeded ? ['initial', 'updated'] : ['initial']
}

export function shouldQueueScheduledRun(trigger, busy) {
  return trigger === 'scheduled' && busy
}

export function shouldSendSundayHistory(trigger, now, previousStatus) {
  const dateKey = historyDateKey(now)
  return ['scheduled', 'manual'].includes(trigger) && isKuwaitSunday(now) && previousStatus?.dateKey !== dateKey
}

export function automationAuditPlan(zainPageSpeedSucceeded = false) {
  const pageSpeedChecks = STANDARD_URLS.map(url => ({
    domain: new URL(url).hostname.replace(/^www\./, ''),
    provider: 'pagespeed',
    fallback: 'lighthouse'
  }))
  return zainPageSpeedSucceeded ? pageSpeedChecks : pageSpeedChecks
}

export function automationTimingPolicy() {
  return {
    pageSpeedTimeoutMs: PAGE_SPEED_TIMEOUT_MS,
    lighthouseTimeoutMs: LIGHTHOUSE_TIMEOUT_MS,
    batchBudgetMs: AUTOMATION_BUDGET_MS,
    primaryConcurrency: PRIMARY_SCAN_CONCURRENCY,
    providerAttempts: 1,
    siteAttempts: 1
  }
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length)
  let nextIndex = 0
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const resultIndex = nextIndex
      nextIndex += 1
      results[resultIndex] = await worker(items[resultIndex], resultIndex)
    }
  })
  await Promise.all(runners)
  return results
}

function cleanText(value = '') {
  return value
    .replace(/\[([^\]]+)]\([^)]+\)/g, '$1')
    .replace(/`/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function isLegacyWindowsLighthouseFailure(value) {
  return /AppData\\Local\\(?:Temp\\lighthouse\.|WebPulse\\lighthouse-profiles)/i.test(String(value || ''))
}

function escapeHtml(value = '') {
  return String(value).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' })[character])
}

function score(category) {
  const value = category?.score
  return typeof value === 'number' ? Math.round(value * 100) : null
}

function coreWebVitalsScore(result) {
  const fieldMetrics = result.loadingExperience?.metrics || result.originLoadingExperience?.metrics || {}
  const fieldKeys = ['LARGEST_CONTENTFUL_PAINT_MS', 'CUMULATIVE_LAYOUT_SHIFT_SCORE', 'INTERACTION_TO_NEXT_PAINT']
  const fieldValues = fieldKeys
    .map(key => fieldMetrics[key]?.category)
    .filter(Boolean)
    .map(category => category === 'FAST' ? 100 : category === 'AVERAGE' ? 50 : 0)

  if (fieldValues.length >= 2) {
    return { score: Math.round(fieldValues.reduce((sum, value) => sum + value, 0) / fieldValues.length), source: 'CrUX field data' }
  }

  const audits = result.lighthouseResult?.audits || {}
  const labValues = ['largest-contentful-paint', 'cumulative-layout-shift', 'total-blocking-time']
    .map(key => audits[key]?.score)
    .filter(value => typeof value === 'number')

  return {
    score: labValues.length ? Math.round(labValues.reduce((sum, value) => sum + value, 0) / labValues.length * 100) : null,
    source: 'Lighthouse lab data'
  }
}

function extractIssues(result, domain, device) {
  const lighthouse = result.lighthouseResult || {}
  const audits = lighthouse.audits || {}
  const categories = lighthouse.categories || {}
  const auditCategories = new Map()

  for (const [categoryId, category] of Object.entries(categories)) {
    const label = categoryId === 'best-practices' ? 'Best practices' : categoryId === 'seo' ? 'SEO' : categoryId[0].toUpperCase() + categoryId.slice(1)
    for (const ref of category.auditRefs || []) {
      if (!auditCategories.has(ref.id) || ref.weight > 0) auditCategories.set(ref.id, label)
    }
  }

  return [...auditCategories.entries()]
    .map(([id, category]) => {
      const audit = audits[id]
      if (!audit || typeof audit.score !== 'number' || audit.score >= 0.9 || ['manual', 'notApplicable', 'informative'].includes(audit.scoreDisplayMode)) return null
      const severity = audit.score <= 0.25 ? 'Critical' : audit.score <= 0.5 ? 'High' : audit.score <= 0.75 ? 'Medium' : 'Low'
      const savingsMs = Math.round(audit.details?.overallSavingsMs || 0)
      const gain = Math.max(1, Math.ceil((1 - audit.score) * 6))
      return {
        id: `${domain}-${device.toLowerCase()}-${id}`,
        site: domain,
        device,
        severity,
        title: cleanText(audit.title || id),
        category,
        detail: cleanText(audit.displayValue || audit.explanation || `Lighthouse audit score: ${Math.round(audit.score * 100)}/100.`),
        action: cleanText(audit.description || 'Review this Lighthouse audit and apply the recommended remediation.'),
        impact: savingsMs >= 100 ? `${(savingsMs / 1000).toFixed(1)}s` : `+${gain} ${gain === 1 ? 'pt' : 'pts'}`,
        savingsMs
      }
    })
    .filter(Boolean)
    .sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || b.savingsMs - a.savingsMs)
    .slice(0, 25)
    .map(({ savingsMs, ...issue }) => issue)
}

async function runPageSpeed(targetUrl, strategy, apiKey, categories) {
  const params = new URLSearchParams({ url: targetUrl, strategy, key: apiKey })
  for (const category of categories) params.append('category', category)

  const response = await fetch(`https://www.googleapis.com/pagespeedonline/v5/runPagespeed?${params}`, {
    signal: AbortSignal.timeout(PAGE_SPEED_TIMEOUT_MS)
  })
  const data = await response.json().catch(() => ({}))

  if (!response.ok) {
    const upstreamMessage = cleanText(data.error?.message || '')
    const error = new Error(response.status === 429
      ? 'Google PageSpeed quota is temporarily exceeded. Try again later or review the API key quota.'
      : upstreamMessage || `Google PageSpeed returned HTTP ${response.status}.`)
    error.status = response.status
    throw error
  }

  if (data.lighthouseResult?.runtimeError?.message) {
    const error = new Error(cleanText(data.lighthouseResult.runtimeError.message))
    error.code = 'PAGESPEED_RUNTIME_ERROR'
    throw error
  }
  return data
}

async function runPageSpeedWithRetry(targetUrl, strategy, apiKey, categories, attempts = 1, retryRuntimeErrors = false) {
  let lastError
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try { return await runPageSpeed(targetUrl, strategy, apiKey, categories) }
    catch (error) {
      lastError = error
      if ((!retryRuntimeErrors && error.code === 'PAGESPEED_RUNTIME_ERROR') || error.status === 429 || (error.status && error.status < 500) || attempt === attempts) throw error
      await new Promise(resolve => setTimeout(resolve, attempt * 2_000))
    }
  }
  throw lastError
}

async function runLighthouseFallback(targetUrl, strategy, throttlingMethod = 'simulate') {
  const { launch } = await import('chrome-launcher')
  let chrome
  let auditWorker
  let lighthouseTimer
  let userDataDir
  try {
    let chromePath = process.env.CHROME_PATH || undefined
    let chromeFlags = [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--ignore-certificate-errors', '--disable-extensions', '--disable-blink-features=AutomationControlled',
      '--window-size=1440,900'
    ]
    if (!chromePath && process.platform === 'linux') {
      const { default: chromium } = await import('@sparticuz/chromium')
      chromePath = await chromium.executablePath()
      chromeFlags = [...chromium.args, '--ignore-certificate-errors', '--window-size=1440,900']
    }
    // Keep Chrome profiles in the ignored runtime folder. Processes started by
    // restricted Windows launchers may only have read access to LOCALAPPDATA,
    // while the project runtime folder is guaranteed to be writable.
    const profileRoot = process.env.LIGHTHOUSE_PROFILE_ROOT
      ? path.resolve(process.env.LIGHTHOUSE_PROFILE_ROOT)
      : path.join(process.cwd(), 'work', 'lighthouse-profiles')
    userDataDir = path.join(profileRoot, randomUUID())
    await mkdir(userDataDir, { recursive: true })
    chrome = await launch({
      chromePath,
      chromeFlags,
      userDataDir,
      handleSIGINT: false
    })
    const mobile = strategy === 'mobile'
    const auditOptions = {
      port: chrome.port,
      output: 'json',
      logLevel: 'silent',
      onlyCategories: CATEGORIES,
      formFactor: mobile ? 'mobile' : 'desktop',
      throttlingMethod,
      maxWaitForLoad: 120_000,
      screenEmulation: mobile
        ? { mobile: true, width: 412, height: 823, deviceScaleFactor: 1.75, disabled: false }
        : { mobile: false, width: 1440, height: 900, deviceScaleFactor: 1, disabled: false }
    }
    const lighthouseRun = new Promise((resolve, reject) => {
      auditWorker = new Worker(path.join(process.cwd(), 'scripts', 'lighthouse-audit-thread.mjs'), {
        workerData: { url: targetUrl, options: auditOptions }, execArgv: []
      })
      auditWorker.once('message', message => message.error ? reject(new Error(message.error)) : resolve(message))
      auditWorker.once('error', reject)
      auditWorker.once('exit', code => reject(new Error(`Lighthouse worker exited before returning a result (code ${code}).`)))
    })
    const result = await Promise.race([
      lighthouseRun,
      new Promise((_, reject) => {
        const timeoutMs = throttlingMethod === 'devtools' ? 240_000 : LIGHTHOUSE_TIMEOUT_MS
        lighthouseTimer = setTimeout(() => reject(new Error(`Direct Lighthouse ${throttlingMethod} audit timed out after ${timeoutMs / 1000} seconds.`)), timeoutMs)
      })
    ])
    if (!result?.lhr) throw new Error('Lighthouse did not return an audit result.')
    if (result.lhr.runtimeError?.message) throw new Error(cleanText(result.lhr.runtimeError.message))
    return { lighthouseResult: result.lhr, auditSource: 'Direct Lighthouse fallback' }
  } finally {
    if (lighthouseTimer) clearTimeout(lighthouseTimer)
    if (auditWorker) await auditWorker.terminate().catch(() => {})
    try { chrome?.kill() } catch { /* audit result must not fail because profile cleanup is delayed */ }
    if (userDataDir) {
      await new Promise(resolve => setTimeout(resolve, 500))
      await rm(userDataDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }).catch(() => {})
    }
  }
}

async function runLighthouseWithRetry(targetUrl, strategy, attempts = 1, throttlingMethod = 'simulate') {
  let lastError
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try { return await runLighthouseFallback(targetUrl, strategy, throttlingMethod) }
    catch (error) {
      lastError = error
      if (attempt < attempts) await new Promise(resolve => setTimeout(resolve, attempt * 2_000))
    }
  }
  throw lastError
}

function hasAllAuditCategoryScores(result) {
  const categories = result?.lighthouseResult?.categories || {}
  return CATEGORIES.every(category => typeof categories[category]?.score === 'number')
}

async function runAuditByProvider(targetUrl, strategy, apiKey, provider, fallbackMode) {
  if (provider === 'pagespeed') {
    const result = await runPageSpeedWithRetry(targetUrl, strategy, apiKey, CATEGORIES, 1, false)
    if (!hasAllAuditCategoryScores(result)) throw new Error(`${strategy} PageSpeed response did not contain all four Lighthouse category scores.`)
    return { ...result, auditSource: 'Google PageSpeed Insights' }
  }
  if (provider === 'lighthouse' || provider === 'lighthouse-devtools') {
    const throttlingMethod = provider === 'lighthouse-devtools' ? 'devtools' : 'simulate'
    const result = await runLighthouseWithRetry(targetUrl, strategy, 1, throttlingMethod)
    if (!hasAllAuditCategoryScores(result)) throw new Error(`${strategy} Lighthouse result did not contain all four category scores.`)
    return result
  }
  return runAuditWithFallback(targetUrl, strategy, apiKey, fallbackMode)
}

async function runAuditWithFallback(targetUrl, strategy, apiKey, fallbackMode = 'direct') {
  const managedOnly = fallbackMode === 'managed'
  try {
    const result = await runPageSpeedWithRetry(targetUrl, strategy, apiKey, CATEGORIES, 1, managedOnly)
    if (!hasAllAuditCategoryScores(result)) throw new Error(`${strategy} response did not contain all four Lighthouse category scores.`)
    return { ...result, auditSource: managedOnly ? 'Google PageSpeed managed Lighthouse' : 'Google PageSpeed Insights' }
  } catch (pageSpeedError) {
    if (managedOnly) throw new Error(`Managed Lighthouse failed: ${cleanText(pageSpeedError.message)}`)
    try {
      const result = await runLighthouseWithRetry(targetUrl, strategy, 1)
      if (!hasAllAuditCategoryScores(result)) throw new Error(`${strategy} Lighthouse result did not contain all four category scores.`)
      return result
    } catch (lighthouseError) {
      throw new Error(`PageSpeed failed: ${cleanText(pageSpeedError.message)} Lighthouse fallback failed: ${cleanText(lighthouseError.message)}`)
    }
  }
}

async function analyzeWebsite(targetUrl, apiKey, fallbackMode = 'direct', provider = 'fallback', requestedDevices = ['mobile', 'desktop']) {
  const target = new URL(targetUrl)
  if (!['http:', 'https:'].includes(target.protocol)) throw new Error('Only HTTP and HTTPS website URLs are supported.')
  const devices = requestedDevices.filter(device => ['mobile', 'desktop'].includes(device))
  if (!devices.length) throw new Error('No device audit was requested.')
  const settle = async strategy => {
    try { return { status: 'fulfilled', value: await runAuditByProvider(target.href, strategy, apiKey, provider, fallbackMode) } }
    catch (reason) { return { status: 'rejected', reason } }
  }
  const settled = {}
  if (provider.startsWith('lighthouse') && fallbackMode === 'direct') {
    // A single local Chrome audit is materially more reliable on Windows than
    // competing Mobile/Desktop Lighthouse processes.
    for (const device of devices) settled[device] = await settle(device)
  } else {
    const results = await Promise.all(devices.map(settle))
    devices.forEach((device, index) => { settled[device] = results[index] })
  }
  const notRequested = device => ({ status: 'rejected', reason: new Error(`${device} was not requested in this provider pass.`) })
  const mobileResult = settled.mobile || notRequested('Mobile')
  const desktopResult = settled.desktop || notRequested('Web')
  const mobile = mobileResult.status === 'fulfilled' ? mobileResult.value : null
  const desktop = desktopResult.status === 'fulfilled' ? desktopResult.value : null
  if (!mobile && !desktop) throw new Error(`Mobile: ${mobileResult.reason?.message || 'scan failed'}. Web: ${desktopResult.reason?.message || 'scan failed'}.`)
  const mobileCategories = mobile?.lighthouseResult?.categories || {}
  const desktopCategories = desktop?.lighthouseResult?.categories || {}
  const mobilePerformance = score(mobileCategories.performance)
  const desktopPerformance = score(desktopCategories.performance)
  const deviceScores = {
    mobile: {
      performance: mobilePerformance,
      accessibility: score(mobileCategories.accessibility),
      bestPractices: score(mobileCategories['best-practices']),
      seo: score(mobileCategories.seo)
    },
    desktop: {
      performance: desktopPerformance,
      accessibility: score(desktopCategories.accessibility),
      bestPractices: score(desktopCategories['best-practices']),
      seo: score(desktopCategories.seo)
    }
  }
  const categoryAverage = key => {
    const values = [deviceScores.mobile[key], deviceScores.desktop[key]].filter(value => typeof value === 'number')
    return values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : null
  }
  const coreWebVitals = coreWebVitalsScore(mobile || desktop)
  const scores = {
    performance: categoryAverage('performance'), seo: categoryAverage('seo'),
    accessibility: categoryAverage('accessibility'), bestPractices: categoryAverage('bestPractices'),
    coreWebVitals: coreWebVitals.score, mobile: mobilePerformance, desktop: desktopPerformance
  }
  const validScores = Object.values(scores).filter(value => typeof value === 'number')
  const overall = validScores.length ? Math.round(validScores.reduce((sum, value) => sum + value, 0) / validScores.length) : null
  const primaryResult = mobile || desktop
  const domain = new URL(primaryResult.lighthouseResult?.finalUrl || target.href).hostname.replace(/^www\./, '')
  return {
    site: {
      id: domain, domain, url: primaryResult.lighthouseResult?.finalUrl || target.href, overall, scores, deviceScores,
      scannedAt: new Date().toISOString(),
      sourceFetchTime: primaryResult.lighthouseResult?.fetchTime || null,
      status: overall >= 90 ? 'Excellent' : overall >= 75 ? 'Good' : overall >= 50 ? 'Needs work' : 'Poor',
      coreWebVitalsSource: coreWebVitals.source,
      lighthouseVersion: primaryResult.lighthouseResult?.lighthouseVersion || null,
      coverage: { mobile: Boolean(mobile), desktop: Boolean(desktop) },
      auditSources: {
        mobile: mobile?.auditSource || null,
        desktop: desktop?.auditSource || null
      },
      scanWarning: !mobile ? `Mobile scan failed: ${mobileResult.reason?.message || 'unknown error'}` : !desktop ? `Web scan failed: ${desktopResult.reason?.message || 'unknown error'}` : null,
      color: null
    },
    issues: [
      ...(mobile ? extractIssues(mobile, domain, 'Mobile') : []),
      ...(desktop ? extractIssues(desktop, domain, 'Web') : [])
    ].sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])
  }
}

function hasCompleteScoreMatrix(site) {
  return site?.coverage?.mobile && site?.coverage?.desktop && ['mobile', 'desktop'].every(device =>
    DEVICE_METRICS.every(metric => typeof site.deviceScores?.[device]?.[metric] === 'number'))
}

function zeroScoreSite(standardUrl, index) {
  const domain = new URL(standardUrl).hostname.replace(/^www\./, '')
  const zeroDevice = () => ({ performance: 0, accessibility: 0, bestPractices: 0, seo: 0 })
  return {
    id: `pending-${index}-${domain}`,
    domain,
    url: standardUrl,
    standardUrl,
    overall: 0,
    scores: { performance: 0, seo: 0, accessibility: 0, bestPractices: 0, coreWebVitals: 0, mobile: 0, desktop: 0 },
    deviceScores: { mobile: zeroDevice(), desktop: zeroDevice() },
    scannedAt: null,
    sourceFetchTime: null,
    status: 'Pending',
    coverage: { mobile: false, desktop: false },
    auditSources: { mobile: null, desktop: null },
    scanWarning: null,
    pending: true,
    color: null
  }
}

function workerScore(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > 100) throw new Error(`Lighthouse worker returned an invalid ${label} score.`)
  return value
}

function hasCompleteDeviceScores(site, device) {
  return site?.coverage?.[device] === true && DEVICE_METRICS.every(metric => typeof site.deviceScores?.[device]?.[metric] === 'number')
}

function isAcceptedWorkerFinalUrl(value, expectedUrl) {
  const final = new URL(value)
  const expected = new URL(expectedUrl)
  const finalHost = final.hostname.replace(/^www\./, '')
  const expectedHost = expected.hostname.replace(/^www\./, '')
  if (finalHost !== expectedHost) return false
  const route = `${final.pathname}${final.search}`
  if (!/(?:error|login|signin|auth)[=_/-]?/i.test(route)) return true
  // Zain adds this query after rendering the public shop in automated Chrome.
  // Accept only this exact same-path and same-domain redirect.
  return expectedHost === 'kw.zain.com' && final.pathname === expected.pathname && final.search === '?error=login_required'
}

function workerPayloadToAnalysis(payload, expectedUrl) {
  if (!payload?.ok || new URL(payload.url).href !== new URL(expectedUrl).href) throw new Error('Lighthouse worker returned a mismatched URL.')
  const expectedHost = new URL(expectedUrl).hostname.replace(/^www\./, '')
  const devices = {}
  let finalUrl = expectedUrl
  let sourceFetchTime = null
  let lighthouseVersion = null
  let coreWebVitals = null

  for (const device of ['mobile', 'desktop']) {
    const result = payload.devices?.[device]
    if (!result) continue
    const final = new URL(result?.finalUrl || '')
    if (final.hostname.replace(/^www\./, '') !== expectedHost || !isAcceptedWorkerFinalUrl(final.href, expectedUrl)) {
      throw new Error(`Lighthouse worker reached an invalid ${device} final URL.`)
    }
    devices[device] = {
      performance: workerScore(result.scores?.performance, `${device} Performance`),
      accessibility: workerScore(result.scores?.accessibility, `${device} Accessibility`),
      bestPractices: workerScore(result.scores?.bestPractices, `${device} Best Practices`),
      seo: workerScore(result.scores?.seo, `${device} SEO`)
    }
    finalUrl = result.finalUrl
    sourceFetchTime ||= result.fetchTime || null
    lighthouseVersion ||= result.lighthouseVersion || null
    coreWebVitals ??= Number.isInteger(result.coreWebVitals) ? result.coreWebVitals : null
  }

  if (!Object.keys(devices).length) throw new Error('Lighthouse worker did not return a usable Mobile or Web result.')

  const categoryAverage = key => {
    const values = ['mobile', 'desktop'].map(device => devices[device]?.[key]).filter(value => typeof value === 'number')
    return values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : null
  }
  const scores = {
    performance: categoryAverage('performance'), seo: categoryAverage('seo'),
    accessibility: categoryAverage('accessibility'), bestPractices: categoryAverage('bestPractices'),
    coreWebVitals, mobile: devices.mobile?.performance ?? null, desktop: devices.desktop?.performance ?? null
  }
  const validScores = Object.values(scores).filter(value => typeof value === 'number')
  const overall = Math.round(validScores.reduce((sum, value) => sum + value, 0) / validScores.length)
  const domain = new URL(finalUrl).hostname.replace(/^www\./, '')
  const issues = ['mobile', 'desktop'].flatMap(device => (payload.devices?.[device]?.issues || []).slice(0, 25).map((issue, index) => ({
    id: `${domain}-${device}-worker-${index}`,
    site: domain,
    device: device === 'mobile' ? 'Mobile' : 'Web',
    severity: ['Critical', 'High', 'Medium', 'Low'].includes(issue.severity) ? issue.severity : 'Low',
    title: cleanText(String(issue.title || 'Lighthouse finding')),
    category: cleanText(String(issue.category || 'Performance')),
    detail: cleanText(String(issue.detail || 'Review this Lighthouse finding.')),
    action: cleanText(String(issue.action || 'Apply the Lighthouse recommendation.')),
    impact: cleanText(String(issue.impact || '+1 pt'))
  })))

  return {
    site: {
      id: domain, domain, url: finalUrl, overall, scores, deviceScores: devices,
      scannedAt: new Date().toISOString(), sourceFetchTime,
      status: overall >= 90 ? 'Excellent' : overall >= 75 ? 'Good' : overall >= 50 ? 'Needs work' : 'Poor',
      coreWebVitalsSource: coreWebVitals === null ? null : 'GitHub Lighthouse lab data',
      lighthouseVersion, coverage: { mobile: Boolean(devices.mobile), desktop: Boolean(devices.desktop) },
      auditSources: {
        mobile: devices.mobile ? 'GitHub Actions Lighthouse' : null,
        desktop: devices.desktop ? 'GitHub Actions Lighthouse' : null
      },
      scanWarning: payload.errors ? Object.entries(payload.errors).map(([device, message]) => `${device}: ${cleanText(message)}`).join(' | ') : null,
      color: null
    },
    issues: issues.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])
  }
}

export function mergeAuditAnalyses(primary, fallback, expectedUrl) {
  if (!primary) return fallback
  if (!fallback) return primary
  const expected = new URL(expectedUrl)
  const domain = expected.hostname.replace(/^www\./, '')
  const selected = {}
  for (const device of ['mobile', 'desktop']) {
    selected[device] = hasCompleteDeviceScores(primary.site, device) ? primary : fallback
  }
  const deviceScores = {
    mobile: selected.mobile.site?.deviceScores?.mobile || {},
    desktop: selected.desktop.site?.deviceScores?.desktop || {}
  }
  const coverage = {
    mobile: hasCompleteDeviceScores(selected.mobile.site, 'mobile'),
    desktop: hasCompleteDeviceScores(selected.desktop.site, 'desktop')
  }
  const categoryAverage = key => {
    const values = ['mobile', 'desktop'].map(device => deviceScores[device]?.[key]).filter(value => typeof value === 'number')
    return values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : null
  }
  const coreWebVitals = selected.mobile.site?.scores?.coreWebVitals ?? selected.desktop.site?.scores?.coreWebVitals ?? null
  const scores = {
    performance: categoryAverage('performance'),
    seo: categoryAverage('seo'),
    accessibility: categoryAverage('accessibility'),
    bestPractices: categoryAverage('bestPractices'),
    coreWebVitals,
    mobile: deviceScores.mobile?.performance ?? null,
    desktop: deviceScores.desktop?.performance ?? null
  }
  const validScores = Object.values(scores).filter(value => typeof value === 'number')
  const overall = validScores.length ? Math.round(validScores.reduce((sum, value) => sum + value, 0) / validScores.length) : null
  const selectedIssues = ['mobile', 'desktop'].flatMap(device => {
    const label = device === 'mobile' ? 'Mobile' : 'Web'
    return (selected[device].issues || []).filter(issue => issue.device === label)
  })
  const missing = ['mobile', 'desktop'].filter(device => !coverage[device])
  return {
    site: {
      ...primary.site,
      id: domain,
      domain,
      url: expected.href,
      overall,
      scores,
      deviceScores,
      coverage,
      auditSources: {
        mobile: selected.mobile.site?.auditSources?.mobile || null,
        desktop: selected.desktop.site?.auditSources?.desktop || null
      },
      sourceFetchTime: selected.mobile.site?.sourceFetchTime || selected.desktop.site?.sourceFetchTime || null,
      lighthouseVersion: selected.mobile.site?.lighthouseVersion || selected.desktop.site?.lighthouseVersion || null,
      coreWebVitalsSource: selected.mobile.site?.coreWebVitalsSource || selected.desktop.site?.coreWebVitalsSource || null,
      status: overall >= 90 ? 'Excellent' : overall >= 75 ? 'Good' : overall >= 50 ? 'Needs work' : 'Poor',
      scanWarning: missing.length ? `${missing.join(' and ')} score columns are incomplete.` : null
    },
    issues: selectedIssues.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])
  }
}

function pageSpeedPlugin(apiKey, fallbackMode) {
  const handler = async (req, res, next) => {
    if (req.method !== 'POST' || req.url?.split('?')[0] !== '/api/analyze') return next()

    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    if (!apiKey) {
      res.statusCode = 503
      return res.end(JSON.stringify({ error: 'Google PageSpeed API key is not configured.' }))
    }

    try {
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (body.length > 8_192) throw new Error('Request is too large.')
      }
      const parsed = JSON.parse(body || '{}')
      if (typeof parsed.url !== 'string' || !parsed.url.trim()) {
        res.statusCode = 400
        return res.end(JSON.stringify({ error: 'Website URL is required.' }))
      }
      res.end(JSON.stringify(await analyzeWebsite(parsed.url, apiKey, fallbackMode)))
    } catch (error) {
      res.statusCode = error.status && error.status >= 400 && error.status < 600 ? error.status : 500
      res.end(JSON.stringify({ error: cleanText(error.message) || 'Website analysis failed.' }))
    }
  }

  return {
    name: 'pagespeed-api',
    configureServer(server) { server.middlewares.use(handler) },
    configurePreviewServer(server) { server.middlewares.use(handler) }
  }
}

function createGmailTransporter(config) {
  return config.user && config.password ? nodemailer.createTransport({
    host: 'smtp.gmail.com', port: 587, secure: false,
    auth: { user: config.user, pass: config.password.replace(/\s/g, '') },
    connectionTimeout: 20_000,
    greetingTimeout: 20_000,
    socketTimeout: 30_000
  }) : null
}

export function buildMatrixEmail(sites) {
  sites = orderWebsites(sites)
  const emailMetrics = [['performance', 'Performance'], ['accessibility', 'Accessibility'], ['bestPractices', 'Best practices'], ['seo', 'SEO']]
  const scoreStyle = value => {
    if (typeof value !== 'number') return 'background:#f4f4f5;color:#8b9296'
    if (value >= 90) return 'background:#e8f7f2;color:#007956'
    if (value >= 75) return 'background:#f0e7f6;color:#4f008c'
    if (value >= 60) return 'background:#fff3df;color:#a55e00'
    return 'background:#ffedf1;color:#c80025'
  }
  const groups = Array.from({ length: Math.ceil(sites.length / 3) }, (_, index) => sites.slice(index * 3, index * 3 + 3))
  const renderGroup = (group, groupIndex) => {
    const siteHeaders = group.map(site => {
      const unavailable = site.auditUnavailable === true || (site.pending === true && !site.coverage?.mobile && !site.coverage?.desktop)
      const overall = unavailable && !site.coverage?.mobile && !site.coverage?.desktop ? 'N/A' : (site.overall ?? '—')
      const availability = unavailable
        ? `<div style="font-size:9px;color:#c80025;margin-top:4px">${site.pending ? 'Extended audit pending' : 'Partial or unavailable this run'}</div>`
        : ''
      return `<th style="padding:12px;border-left:1px solid #e5e6e8;text-align:left;min-width:190px"><div style="font-size:13px;color:#1d252d">${escapeHtml(site.domain)}</div><div style="font-size:11px;color:#7d858a;margin-top:3px">Overall score <strong style="float:right;font-size:22px;color:#4f008c">${escapeHtml(overall)}</strong></div>${availability}</th>`
    }).join('')
    const rows = emailMetrics.map(([key, label]) => `<tr>
      <td style="padding:13px 12px;border-top:1px solid #e5e6e8;font-size:12px;font-weight:700;color:#1d252d">${escapeHtml(label)}<div style="font-size:9px;font-weight:400;color:#8b9296;margin-top:3px">0–100 score</div></td>
      ${group.map(site => {
        const mobile = site.coverage?.mobile === false ? null : site.deviceScores?.mobile?.[key]
        const web = site.coverage?.desktop === false ? null : site.deviceScores?.desktop?.[key]
        return `<td style="padding:8px;border-left:1px solid #e5e6e8;border-top:1px solid #e5e6e8"><table role="presentation" style="width:100%;border-spacing:5px 0"><tr><td style="${scoreStyle(mobile)};padding:10px;border-radius:7px;font-size:10px">Mobile <strong style="float:right;font-size:17px">${escapeHtml(mobile ?? '—')}</strong></td><td style="${scoreStyle(web)};padding:10px;border-radius:7px;font-size:10px">Web <strong style="float:right;font-size:17px">${escapeHtml(web ?? '—')}</strong></td></tr></table></td>`
      }).join('')}
    </tr>`).join('')
    return `<div style="margin-top:${groupIndex ? '16px' : '0'};border:1px solid #e1e2e4;border-radius:10px;overflow:hidden"><div style="height:30px;line-height:30px;padding:0 12px;background:#f4eff8;color:#4f008c;font-size:10px;font-weight:700;letter-spacing:.7px;text-transform:uppercase">Websites ${groupIndex * 3 + 1}–${groupIndex * 3 + group.length}</div><div style="overflow-x:auto"><table style="width:100%;min-width:760px;border-collapse:collapse"><thead><tr style="background:#fafafa"><th style="padding:12px;text-align:left;color:#737c81;font-size:10px;width:150px">Audit category</th>${siteHeaders}</tr></thead><tbody>${rows}</tbody></table></div></div>`
  }
  const generatedAt = new Date().toLocaleString('en-GB', { timeZone: 'Asia/Kuwait', dateStyle: 'medium', timeStyle: 'short' })
  const html = `<div style="font-family:Arial,sans-serif;color:#1d252d;max-width:900px;margin:auto;background:#f7f7f8;padding:20px"><div style="background:#fff;border:1px solid #dedfe1;border-radius:12px;overflow:hidden"><div style="padding:20px;border-bottom:1px solid #e5e6e8"><div style="font-size:10px;letter-spacing:1px;font-weight:700;color:#4f008c;text-transform:uppercase">Score comparison</div><div style="font-size:20px;font-weight:700;margin-top:5px">Mobile and Web benchmark matrix</div><div style="font-size:11px;color:#7d858a;margin-top:5px">${sites.length} websites · grouped three per section</div></div><div style="padding:16px">${groups.map(renderGroup).join('')}</div><div style="padding:12px 20px;border-top:1px solid #e5e6e8;font-size:9px;color:#8b9296">Generated ${escapeHtml(generatedAt)} Kuwait time · Google PageSpeed Insights</div></div></div>`
  const text = `Mobile and Web benchmark matrix\n\n${sites.map(site => {
    const unavailable = site.auditUnavailable || (site.pending && !site.coverage?.mobile && !site.coverage?.desktop)
    const overall = unavailable && !site.coverage?.mobile && !site.coverage?.desktop ? 'N/A' : (site.overall ?? '—')
    const availability = unavailable ? (site.pending ? ' (extended audit pending)' : ' (partial or unavailable this run)') : ''
    return [`${site.domain} — Overall ${overall}${availability}`, ...emailMetrics.map(([key, label]) => `${label}: Mobile ${site.coverage?.mobile === false ? 'N/A' : (site.deviceScores?.mobile?.[key] ?? '—')} | Web ${site.coverage?.desktop === false ? 'N/A' : (site.deviceScores?.desktop?.[key] ?? '—')}`)].join('\n')
  }).join('\n\n')}`
  return { html, text }
}

async function sendMatrixEmail(transporter, config, recipients, sites, options = {}) {
  const { html, text } = buildMatrixEmail(sites)
  return transporter.sendMail({
    from: `STC Website Benchmark <${config.user}>`, to: recipients,
    subject: options.subject || `Mobile and Web benchmark matrix — ${sites.length} ${sites.length === 1 ? 'website' : 'websites'}`,
    text, html
  })
}

function historyDateKey(value) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kuwait', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date(value)).map(part => [part.type, part.value]))
  return `${parts.year}-${parts.month}-${parts.day}`
}

export function filterHistoryByDateRange(history, dateFrom = '', dateTo = '') {
  const validDate = value => !value || /^\d{4}-\d{2}-\d{2}$/.test(value)
  if (!validDate(dateFrom) || !validDate(dateTo)) throw new Error('Use valid From and To dates.')
  if (dateFrom && dateTo && dateFrom > dateTo) throw new Error('The From date must be before the To date.')
  return history.filter(record => {
    const date = historyDateKey(record.checkedAt)
    return (!dateFrom || date >= dateFrom) && (!dateTo || date <= dateTo)
  })
}

export function buildHistoryEmail(history) {
  const emailMetrics = [['seo', 'SEO'], ['bestPractices', 'Best practices'], ['accessibility', 'Accessibility'], ['performance', 'Performance'], ['overall', 'Overall']]
  const scoreClass = value => typeof value !== 'number' ? 'missing' : value >= 90 ? 'great' : value >= 75 ? 'good' : value >= 60 ? 'warn' : 'bad'
  const domainColors = ['#ff375e', '#8736c5', '#00a1df', '#4f008c', '#c5003e', '#d71920']
  const dateKey = historyDateKey
  const orderedDomains = orderWebsites(STANDARD_URLS.map(url => new URL(url).hostname.replace(/^www\./, '')))
  const extraDomains = [...new Set(history.map(record => record.domain))].filter(domain => !orderedDomains.includes(domain))
  const domains = [...orderedDomains, ...extraDomains]
  const dates = [...new Set(history.map(record => dateKey(record.checkedAt)))].sort()
  const latest = new Map()
  for (const record of [...history].sort((a, b) => new Date(a.checkedAt) - new Date(b.checkedAt))) {
    latest.set(`${dateKey(record.checkedAt)}|${record.domain}|${record.device}`, record)
  }
  const groups = Array.from({ length: Math.ceil(domains.length / 3) }, (_, index) => domains.slice(index * 3, index * 3 + 3))
  const displayDate = value => new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(`${value}T12:00:00Z`))
  const checkedAt = value => {
    const record = typeof value === 'object' ? value : { checkedAt: value }
    return record?.dateOnly ? `${displayDate(dateKey(record.checkedAt))} (imported date only)` : new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kuwait', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit'
    }).format(new Date(record.checkedAt))
  }
  const domainHeaders = domains.map((domain, index) => `<th class="domain" colspan="12" style="background:${domainColors[index % domainColors.length]}">${escapeHtml(domain)}<small>${escapeHtml(WEBSITE_META[domain]?.name || domain)}</small></th>`).join('')
  const deviceHeaders = domains.map((domain, index) => `<th class="device" colspan="5" style="background:${domainColors[index % domainColors.length]}">Mobile</th><th class="device" colspan="5" style="background:${domainColors[index % domainColors.length]}">Desktop</th><th class="device" colspan="2" style="background:${domainColors[index % domainColors.length]}">Audit details</th>`).join('')
  const metricHeaders = domains.map(() => `${['Mobile', 'Desktop'].map(() => emailMetrics.map(([, label]) => `<th>${escapeHtml(label)}</th>`).join('')).join('')}<th>Checked date &amp; time</th><th>Source URL</th>`).join('')
  const dataRows = dates.map(date => `<tr><th class="date">${escapeHtml(displayDate(date))}</th>${domains.map(domain => {
    const deviceCells = ['Mobile', 'Web'].map(device => {
      const record = latest.get(`${date}|${domain}|${device}`)
      return emailMetrics.map(([key]) => `<td class="score ${scoreClass(record?.[key])}">${escapeHtml(record?.[key] ?? 'N/A')}</td>`).join('')
    }).join('')
    const records = ['Mobile', 'Web'].map(device => latest.get(`${date}|${domain}|${device}`)).filter(Boolean).sort((a, b) => new Date(b.checkedAt) - new Date(a.checkedAt))
    const record = records[0]
    const audit = record ? `<td class="checked">${escapeHtml(checkedAt(record))}</td><td class="url"><a href="${escapeHtml(record.url || '')}">${escapeHtml(record.url || '')}</a></td>` : '<td class="missing">N/A</td><td class="missing">N/A</td>'
    return `${deviceCells}${audit}`
  }).join('')}</tr>`).join('')
  const generatedAt = new Date().toLocaleString('en-GB', { timeZone: 'Asia/Kuwait', dateStyle: 'medium', timeStyle: 'short' })
  const periodLabel = dates.length === 1 ? displayDate(dates[0]) : dates.length ? `${displayDate(dates[0])} to ${displayDate(dates.at(-1))}` : 'No dates'
  const mobileCount = history.filter(record => record.device === 'Mobile').length
  const webCount = history.filter(record => record.device === 'Web').length
  const latestDate = history.reduce((latestValue, record) => !latestValue || new Date(record.checkedAt) > new Date(latestValue) ? record.checkedAt : latestValue, null)
  const html = `<style>.wrap{font-family:Arial,sans-serif;color:#111827;background:#f7f7f8;padding:16px}.card{background:#fff;border:1px solid #dfe2e5;border-radius:12px;overflow:hidden}.head{padding:18px 20px}.eyebrow{font-size:10px;letter-spacing:1px;font-weight:700;color:#4f008c;text-transform:uppercase}.head h1{font-size:20px;margin:5px 0}.head p{font-size:10px;color:#778087;margin:0}.kpis{width:100%;border-collapse:collapse;border-top:1px solid #e2e4e6}.kpis td{padding:10px 12px;border-right:1px solid #e2e4e6}.kpis td:last-child{border-right:0}.kpis span{display:block;font-size:8px;color:#788187}.kpis b{display:block;font-size:18px;margin:4px 0}.kpis small{font-size:8px;color:#899196}.section{padding:15px}.section h2{font-size:15px;margin:3px 0}.section p{font-size:9px;color:#7b8489}.scroll{overflow-x:auto;border:1px solid #dfe2e4}.matrix{border-collapse:collapse;min-width:4200px;width:100%}.matrix th,.matrix td{border:1px solid #dde1e3;text-align:center;padding:7px 6px;font-size:9px}.matrix .datehead{background:#1d252d;color:#fff;min-width:90px}.matrix .domain{color:#fff;font-size:11px;padding:10px}.matrix .domain small{display:block;font-size:8px;margin-top:2px}.matrix .device{color:#fff;border-top-color:rgba(255,255,255,.5)}.matrix thead tr:nth-child(3) th{background:#fff1f4;min-width:56px}.matrix .date{background:#f6f7f8;white-space:nowrap}.score{font-weight:700}.great{background:#e8f7f2;color:#007956}.good{background:#f0e7f6;color:#4f008c}.warn{background:#fff3df;color:#a55e00}.bad{background:#ffedf1;color:#c80025}.missing{background:#f1f2f3;color:#8a9298}.checked{color:#737c81;white-space:nowrap}.url{text-align:left!important;min-width:180px}.url a{color:#4f008c;text-decoration:none}.foot{padding:11px 20px;border-top:1px solid #e5e6e8;font-size:8px;color:#8b9296}</style><div class="wrap"><div class="card"><div class="head"><div class="eyebrow">Score history</div><h1>Website Score History Report</h1><p>${escapeHtml(periodLabel)} · Six-website Mobile and Desktop scores. The filtered Excel workbook is attached.</p></div><table class="kpis" role="presentation"><tr><td><span>History records</span><b>${history.length}</b><small>Imported and automatic rows</small></td><td><span>Websites tracked</span><b>${domains.length}</b><small>Ordered competitor set</small></td><td><span>Mobile records</span><b>${mobileCount}</b><small>Automatic Mobile</small></td><td><span>Web records</span><b>${webCount}</b><small>Imported and automatic Desktop</small></td><td><span>Latest history</span><b style="font-size:11px">${latestDate ? escapeHtml(checkedAt(latestDate)) : 'N/A'}</b><small>Asia/Kuwait time</small></td></tr></table><div class="section"><div class="eyebrow">Excel-style score archive</div><h2>Six-website history comparison</h2><p>Each row is one Kuwait calendar date. Scroll horizontally to compare every domain.</p><div class="scroll"><table class="matrix"><thead><tr><th class="datehead" rowspan="3">Date</th>${domainHeaders}</tr><tr>${deviceHeaders}</tr><tr>${metricHeaders}</tr></thead><tbody>${dataRows}</tbody></table></div></div><div class="foot">Generated ${escapeHtml(generatedAt)} Kuwait time · Saved benchmark history</div></div></div>`
  const text = `Website Score History Report\n\n${dates.map(date => `${displayDate(date)}\n${domains.map(domain => ['Mobile', 'Web'].map(device => { const record = latest.get(`${date}|${domain}|${device}`); return `${domain} ${device === 'Web' ? 'Desktop' : device}: ${emailMetrics.map(([key, label]) => `${label} ${record?.[key] ?? 'N/A'}`).join(' | ')}` }).join('\n')).join('\n')}`).join('\n\n')}`
  return { html, text, dates, domains, periodLabel }
}

async function sendHistoryEmail(transporter, config, recipients, history) {
  const { html, text, dates, domains, periodLabel } = buildHistoryEmail(history)
  if (!dates.length || !domains.length) throw new Error('No score history is available to send.')
  const workbook = await buildHistoryWorkbook(history)
  return transporter.sendMail({
    from: `STC Website Benchmark <${config.user}>`, to: recipients,
    subject: `Website Score History Report — ${periodLabel}`,
    text, html,
    attachments: [{
      filename: `website-benchmark-history-${new Date().toISOString().slice(0, 10)}.xlsx`,
      content: Buffer.from(workbook),
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    }]
  })
}

export function buildSundayHistoryEmail(history, now = Date.now()) {
  const selectedHistory = filterPreviousKuwaitDays(history, now, 15)
  const dateKeys = previousKuwaitDateKeys(now, 15)
  const periodLabel = `${dateKeys[0]} to ${dateKeys.at(-1)}`
  const historyReport = selectedHistory.length ? buildHistoryEmail(selectedHistory) : null
  const historyHtml = selectedHistory.length
    ? historyReport.html
    : `<div style="font-family:Arial,sans-serif;max-width:900px;margin:16px auto;padding:18px;border:1px solid #dedfe1;border-radius:12px"><h2 style="margin:0 0 6px">Previous 15 days</h2><p style="margin:0;color:#7d858a">No saved history was available for ${escapeHtml(periodLabel)}.</p></div>`
  return {
    subject: `Sunday Website Score History — Previous 15 Days — ${new Date(now).toLocaleDateString('en-GB', { timeZone: 'Asia/Kuwait' })}`,
    text: `Website Score History — Previous 15 days (${periodLabel})\n\n${selectedHistory.length ? historyReport.text : 'No saved history was available for this period.'}`,
    html: historyHtml,
    selectedHistory,
    dateKeys,
    periodLabel
  }
}

async function sendSundayHistoryEmail(transporter, config, recipients, history, now = Date.now()) {
  const report = buildSundayHistoryEmail(history, now)
  const attachments = report.selectedHistory.length ? [{
    filename: `website-benchmark-history-previous-15-days-${new Date(now).toISOString().slice(0, 10)}.xlsx`,
    content: Buffer.from(await buildHistoryWorkbook(report.selectedHistory)),
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  }] : []
  return transporter.sendMail({
    from: `STC Website Benchmark <${config.user}>`, to: recipients,
    subject: report.subject, text: report.text, html: report.html, attachments
  })
}

function emailReportPlugin(config) {
  const configured = Boolean(config.user && config.password)
  const transporter = createGmailTransporter(config)

  const handler = async (req, res, next) => {
    const path = req.url?.split('?')[0]
    if (req.method === 'GET' && path === '/api/email-status') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      let verified = false
      let errorType = null
      if (configured) {
        try { await transporter.verify(); verified = true } catch (error) {
          verified = false
          errorType = error.code || (error.responseCode ? `SMTP_${error.responseCode}` : 'CONNECTION_FAILED')
        }
      }
      return res.end(JSON.stringify({ configured, verified, sender: configured ? config.user : null, errorType }))
    }
    if (req.method !== 'POST' || path !== '/api/email-report') return next()

    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    if (!configured) {
      res.statusCode = 503
      return res.end(JSON.stringify({ error: 'Gmail SMTP is not configured.' }))
    }

    try {
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (body.length > 100_000) throw new Error('Email report is too large.')
      }
      const { recipient, sites = [] } = JSON.parse(body || '{}')
      const recipients = String(recipient || '').split(',').map(value => value.trim()).filter(Boolean)
      if (!recipients.length || recipients.some(value => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))) throw new Error('Enter valid recipient email addresses.')
      if (!Array.isArray(sites) || !sites.length) throw new Error('Run at least one website scan before sending a report.')

      await sendMatrixEmail(transporter, config, recipients, sites)
      res.end(JSON.stringify({ sent: true, recipients }))
    } catch (error) {
      res.statusCode = 500
      const authError = ['EAUTH', '535'].some(code => String(error.code || error.responseCode || '').includes(code))
      res.end(JSON.stringify({ error: authError ? 'Gmail rejected the App Password. Generate a new App Password and update .env.local.' : cleanText(error.message) || 'Email delivery failed.' }))
    }
  }

  return {
    name: 'email-report-api',
    configureServer(server) { server.middlewares.use(handler) },
    configurePreviewServer(server) { server.middlewares.use(handler) }
  }
}

const REPORTING_SCHEDULE_VERSION = 4

export function shouldCatchUpDailyReport(settings, state, now = Date.now()) {
  if (settings.enabled === false) return false
  const [hour, minute] = /^([01]\d|2[0-3]):([0-5]\d)$/.test(settings.time) ? settings.time.split(':').map(Number) : [10, 0]
  const local = new Date(now + 3 * 60 * 60 * 1000)
  const due = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), hour - 3, minute)
  const attempted = Date.parse(state.lastAttemptAt || '')
  // One attempt per Kuwait calendar day; never manufacture missed historical scores.
  return now >= due && (!Number.isFinite(attempted) || attempted < due)
}

function nextKuwaitRun(time = '10:00', now = Date.now()) {
  const [hour, minute] = /^([01]\d|2[0-3]):([0-5]\d)$/.test(time) ? time.split(':').map(Number) : [10, 0]
  const kuwaitNow = new Date(now + 3 * 60 * 60 * 1000)
  let next = Date.UTC(kuwaitNow.getUTCFullYear(), kuwaitNow.getUTCMonth(), kuwaitNow.getUTCDate(), hour - 3, minute, 0)
  if (next <= now) next += 24 * 60 * 60 * 1000
  return new Date(next).toISOString()
}

export function isKuwaitSunday(now = Date.now()) {
  const value = typeof now === 'number' ? now : new Date(now).getTime()
  return new Date(value + 3 * 60 * 60 * 1000).getUTCDay() === 0
}

export function previousKuwaitDateKeys(now = Date.now(), count = 15) {
  const value = typeof now === 'number' ? now : new Date(now).getTime()
  const kuwaitNow = new Date(value + 3 * 60 * 60 * 1000)
  let cursor = Date.UTC(kuwaitNow.getUTCFullYear(), kuwaitNow.getUTCMonth(), kuwaitNow.getUTCDate())
  const dates = []
  while (dates.length < count) {
    cursor -= 24 * 60 * 60 * 1000
    dates.push(new Date(cursor).toISOString().slice(0, 10))
  }
  return dates.reverse()
}

export function filterPreviousKuwaitDays(history, now = Date.now(), count = 15) {
  const included = new Set(previousKuwaitDateKeys(now, count))
  return history.filter(record => included.has(historyDateKey(record.checkedAt)))
}

export function nextSundayHistoryRun(time = '10:00', now = Date.now()) {
  const [hour, minute] = /^([01]\d|2[0-3]):([0-5]\d)$/.test(time) ? time.split(':').map(Number) : [10, 0]
  const value = typeof now === 'number' ? now : new Date(now).getTime()
  const kuwaitNow = new Date(value + 3 * 60 * 60 * 1000)
  const daysUntilSunday = (7 - kuwaitNow.getUTCDay()) % 7
  let next = Date.UTC(kuwaitNow.getUTCFullYear(), kuwaitNow.getUTCMonth(), kuwaitNow.getUTCDate() + daysUntilSunday, hour - 3, minute, 0)
  if (next <= value) next += 7 * 24 * 60 * 60 * 1000
  return new Date(next).toISOString()
}

async function readJson(file, fallback) {
  try { return { ...fallback, ...JSON.parse(await readFile(file, 'utf8')) } } catch { return fallback }
}

async function writeJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true })
  await atomicWriteFile(file, JSON.stringify(value, null, 2), 'utf8')
}

async function atomicWriteFile(file, data, encoding) {
  const temporaryFile = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temporaryFile, data, encoding)
    try {
      await rename(temporaryFile, file)
    } catch (error) {
      if (!['EPERM', 'EACCES', 'EEXIST'].includes(error.code)) throw error
      // OneDrive can briefly lock the destination and reject an atomic rename
      // on Windows. State writes are already serialized, so an in-place
      // overwrite is the safe fallback and must not abort an audit run.
      await writeFile(file, data, encoding)
    }
  } finally {
    await rm(temporaryFile, { force: true }).catch(() => {})
  }
}

async function readLegacyHistory() {
  const desktopFile = path.join(process.cwd(), 'data', 'legacy-desktop-history-2026.csv')
  const mobileFile = path.join(process.cwd(), 'data', 'legacy-mobile-history-2026.csv')
  const [desktopSource, mobileSource] = await Promise.all([
    readFile(desktopFile, 'utf8'),
    readFile(mobileFile, 'utf8')
  ])
  return [...parseLegacyDesktopHistory(desktopSource), ...parseLegacyMobileHistory(mobileSource)]
}

const WEBSITE_META = {
  'stc.com.kw': { name: 'STC Kuwait', page: 'Homepage', sheet: 'STC KW' },
  'kw.zain.com': { name: 'Zain Kuwait', page: 'Shop', sheet: 'Zain KW' },
  'ooredoo.com.kw': { name: 'Ooredoo Kuwait', page: 'Homepage', sheet: 'Ooredoo KW' },
  'stc.com.sa': { name: 'STC Saudi Arabia', page: 'Personal homepage', sheet: 'STC KSA' },
  'stc.com.bh': { name: 'STC Bahrain', page: 'Homepage', sheet: 'STC BH' },
  'virgin.com': { name: 'Virgin', page: 'Homepage', sheet: 'Virgin' },
  'virginmobile.com.kw': { name: 'Virgin Mobile Kuwait', page: 'Homepage', sheet: 'Virgin Mobile KW' }
}

export function historyRecordsForSite(site) {
  if (!site?.domain || !site?.scannedAt) return []
  const meta = WEBSITE_META[site.domain] || { name: site.domain, page: new URL(site.url || `https://${site.domain}`).pathname || '/', sheet: site.domain }
  return [['mobile', 'Mobile'], ['desktop', 'Web']].map(([deviceKey, deviceLabel]) => {
    if (site.coverage?.[deviceKey] !== true) return null
    const scores = site.deviceScores?.[deviceKey] || {}
    const scoreValues = DEVICE_METRICS.map(metric => scores[metric]).filter(value => typeof value === 'number')
    if (scoreValues.length !== DEVICE_METRICS.length) return null
    const checkedAt = new Date(site.scannedAt).toISOString()
    return {
      id: `${site.domain}-${deviceKey}-${checkedAt}`,
      domain: site.domain,
      website: meta.name,
      page: meta.page,
      url: site.standardUrl || site.url,
      device: deviceLabel,
      checkedAt,
      seo: scores.seo,
      bestPractices: scores.bestPractices,
      accessibility: scores.accessibility,
      performance: scores.performance,
      overall: Math.round(scoreValues.reduce((sum, value) => sum + value, 0) / scoreValues.length),
      source: 'Google PageSpeed Insights'
    }
  }).filter(Boolean)
}

function mergeHistory(current, records) {
  const byId = new Map((Array.isArray(current) ? current : []).map(record => [record.id, record]))
  for (const record of records) byId.set(record.id, record)
  return [...byId.values()].sort((a, b) => new Date(b.checkedAt) - new Date(a.checkedAt))
}

export async function buildHistoryWorkbook(history) {
  const workbook = new ExcelJS.Workbook()
  workbook.creator = 'STC Website Benchmark'
  workbook.created = new Date()
  const purple = '4F008C'
  const coral = 'FF375E'
  const dark = '1D252D'
  const orderedDomains = orderWebsites(STANDARD_URLS.map(url => new URL(url).hostname.replace(/^www\./, '')))
  const extraDomains = [...new Set(history.map(record => record.domain))].filter(domain => !orderedDomains.includes(domain))
  const domainOrder = [...orderedDomains, ...extraDomains]
  const orderIndex = new Map(domainOrder.map((domain, index) => [domain, index]))
  const rows = [...history].sort((a, b) => (orderIndex.get(a.domain) ?? 999) - (orderIndex.get(b.domain) ?? 999) || new Date(b.checkedAt) - new Date(a.checkedAt) || a.device.localeCompare(b.device))

  const applyHeader = row => {
    row.height = 24
    row.eachCell(cell => {
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 }
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${purple}` } }
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true }
      cell.border = { bottom: { style: 'thin', color: { argb: `FF${coral}` } } }
    })
  }
  const applyScoreStyle = (cell, value) => {
    const fill = value >= 90 ? 'E8F7F2' : value >= 75 ? 'F0E7F6' : value >= 60 ? 'FFF3DF' : 'FFEDF1'
    const font = value >= 90 ? '007956' : value >= 75 ? purple : value >= 60 ? 'A55E00' : 'C80025'
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${fill}` } }
    cell.font = { bold: true, color: { argb: `FF${font}` } }
    cell.alignment = { horizontal: 'center' }
  }

  const comparison = workbook.addWorksheet('Score Comparison', {
    views: [{ state: 'frozen', xSplit: 1, ySplit: 3, showGridLines: false }]
  })
  const metricColumns = [
    ['SEO', 'seo'],
    ['Best Practices', 'bestPractices'],
    ['Accessibility', 'accessibility'],
    ['Performance', 'performance'],
    ['Overall', 'overall']
  ]
  const devices = [['Mobile', 'Mobile'], ['Desktop', 'Web']]
  const auditDetailColumns = ['Checked date & time', 'Source URL']
  const groupColors = ['4F008C', '00A9CE', 'F57C00', 'FF375E', '7F35B2', '1D252D', '00857A', '6F777C']
  const comparisonDomains = domainOrder.filter(domain => WEBSITE_META[domain] || rows.some(record => record.domain === domain))
  const comparisonGroupWidth = devices.length * metricColumns.length + auditDetailColumns.length
  const totalComparisonColumns = 1 + comparisonDomains.length * comparisonGroupWidth
  const kuwaitDateKey = value => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kuwait', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(new Date(value)).map(part => [part.type, part.value]))
    return `${parts.year}-${parts.month}-${parts.day}`
  }
  const latestByDateDomainDevice = new Map()
  for (const record of [...rows].sort((a, b) => new Date(a.checkedAt) - new Date(b.checkedAt))) {
    latestByDateDomainDevice.set(`${kuwaitDateKey(record.checkedAt)}|${record.domain}|${record.device}`, record)
  }
  const comparisonDates = [...new Set(rows.map(record => kuwaitDateKey(record.checkedAt)))].sort()

  comparison.mergeCells(1, 1, 3, 1)
  comparison.getCell(1, 1).value = 'Date'
  comparison.getCell(1, 1).font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 }
  comparison.getCell(1, 1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${dark}` } }
  comparison.getCell(1, 1).alignment = { vertical: 'middle', horizontal: 'center' }
  comparison.getCell(1, 1).border = { bottom: { style: 'thin', color: { argb: `FF${coral}` } }, right: { style: 'medium', color: { argb: 'FFFFFFFF' } } }

  comparisonDomains.forEach((domain, domainIndex) => {
    const meta = WEBSITE_META[domain] || { name: domain }
    const groupStart = 2 + domainIndex * comparisonGroupWidth
    const groupEnd = groupStart + comparisonGroupWidth - 1
    const color = groupColors[domainIndex % groupColors.length]
    comparison.mergeCells(1, groupStart, 1, groupEnd)
    const websiteCell = comparison.getCell(1, groupStart)
    websiteCell.value = meta.name
    websiteCell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 12 }
    websiteCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${color}` } }
    websiteCell.alignment = { vertical: 'middle', horizontal: 'center' }
    websiteCell.border = { right: { style: 'medium', color: { argb: 'FFFFFFFF' } } }

    devices.forEach(([displayDevice], deviceIndex) => {
      const deviceStart = groupStart + deviceIndex * metricColumns.length
      const deviceEnd = deviceStart + metricColumns.length - 1
      comparison.mergeCells(2, deviceStart, 2, deviceEnd)
      const deviceCell = comparison.getCell(2, deviceStart)
      deviceCell.value = displayDevice
      deviceCell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 }
      deviceCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${color}` } }
      deviceCell.alignment = { vertical: 'middle', horizontal: 'center' }
      deviceCell.border = { top: { style: 'thin', color: { argb: 'FFFFFFFF' } }, right: { style: 'medium', color: { argb: 'FFFFFFFF' } } }
      metricColumns.forEach(([label], metricIndex) => {
        const cell = comparison.getCell(3, deviceStart + metricIndex)
        cell.value = label
        cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 9 }
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${color}` } }
        cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true }
        cell.border = {
          bottom: { style: 'thin', color: { argb: `FF${coral}` } },
          right: metricIndex === metricColumns.length - 1 ? { style: 'medium', color: { argb: 'FFFFFFFF' } } : { style: 'thin', color: { argb: 'FFD9D9D9' } }
        }
      })
    })
    const detailStart = groupStart + devices.length * metricColumns.length
    const detailEnd = detailStart + auditDetailColumns.length - 1
    comparison.mergeCells(2, detailStart, 2, detailEnd)
    const detailCell = comparison.getCell(2, detailStart)
    detailCell.value = 'Audit details'
    detailCell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 }
    detailCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${color}` } }
    detailCell.alignment = { vertical: 'middle', horizontal: 'center' }
    detailCell.border = { top: { style: 'thin', color: { argb: 'FFFFFFFF' } }, right: { style: 'medium', color: { argb: 'FFFFFFFF' } } }
    auditDetailColumns.forEach((label, detailIndex) => {
      const cell = comparison.getCell(3, detailStart + detailIndex)
      cell.value = label
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 9 }
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${color}` } }
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true }
      cell.border = {
        bottom: { style: 'thin', color: { argb: `FF${coral}` } },
        right: detailIndex === auditDetailColumns.length - 1 ? { style: 'medium', color: { argb: 'FFFFFFFF' } } : { style: 'thin', color: { argb: 'FFD9D9D9' } }
      }
    })
  })
  comparison.getRow(1).height = 25
  comparison.getRow(2).height = 22
  comparison.getRow(3).height = 32

  comparisonDates.forEach(dateKey => {
    const row = comparison.addRow([])
    row.getCell(1).value = new Date(`${dateKey}T12:00:00Z`)
    row.getCell(1).numFmt = 'd-mmm-yyyy'
    row.getCell(1).font = { bold: true, color: { argb: `FF${dark}` } }
    row.getCell(1).alignment = { horizontal: 'center' }
    row.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F3F4' } }
    row.getCell(1).border = { bottom: { style: 'thin', color: { argb: 'FFD9D9D9' } }, right: { style: 'medium', color: { argb: 'FFB8BDC0' } } }

    comparisonDomains.forEach((domain, domainIndex) => {
      const groupStart = 2 + domainIndex * comparisonGroupWidth
      const auditRecords = devices
        .map(([, historyDevice]) => latestByDateDomainDevice.get(`${dateKey}|${domain}|${historyDevice}`))
        .filter(Boolean)
        .sort((a, b) => new Date(b.checkedAt) - new Date(a.checkedAt))
      devices.forEach(([, historyDevice], deviceIndex) => {
        const record = latestByDateDomainDevice.get(`${dateKey}|${domain}|${historyDevice}`)
        const startColumn = groupStart + deviceIndex * metricColumns.length
        metricColumns.forEach(([, metricKey], metricIndex) => {
          const cell = row.getCell(startColumn + metricIndex)
          const value = record?.[metricKey]
          if (typeof value === 'number') {
            cell.value = value
            applyScoreStyle(cell, value)
          } else {
            cell.value = 'N/A'
            cell.font = { italic: true, color: { argb: 'FF7D858A' } }
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F3F4' } }
            cell.alignment = { horizontal: 'center' }
          }
          cell.border = {
            bottom: { style: 'thin', color: { argb: 'FFD9D9D9' } },
            right: metricIndex === metricColumns.length - 1 ? { style: 'medium', color: { argb: 'FFB8BDC0' } } : { style: 'thin', color: { argb: 'FFE5E6E8' } }
          }
        })
      })
      const auditRecord = auditRecords[0]
      const detailStart = groupStart + devices.length * metricColumns.length
      const checkedCell = row.getCell(detailStart)
      const sourceCell = row.getCell(detailStart + 1)
      if (auditRecord) {
        checkedCell.value = auditRecord.dateOnly ? `${dateKey} (imported date only)` : new Date(auditRecord.checkedAt)
        if (!auditRecord.dateOnly) checkedCell.numFmt = 'd-mmm-yyyy h:mm AM/PM'
        sourceCell.value = auditRecord.url || ''
      } else {
        checkedCell.value = 'N/A'
        sourceCell.value = 'N/A'
        checkedCell.font = { italic: true, color: { argb: 'FF7D858A' } }
        sourceCell.font = { italic: true, color: { argb: 'FF7D858A' } }
      }
      for (const cell of [checkedCell, sourceCell]) {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF7F7F8' } }
        cell.alignment = { horizontal: cell === checkedCell ? 'center' : 'left', vertical: 'middle' }
        cell.border = { bottom: { style: 'thin', color: { argb: 'FFD9D9D9' } }, right: { style: cell === sourceCell ? 'medium' : 'thin', color: { argb: 'FFB8BDC0' } } }
      }
    })
  })
  if (!comparisonDates.length) {
    comparison.mergeCells(4, 1, 4, Math.max(1, totalComparisonColumns))
    comparison.getCell(4, 1).value = 'No completed scan history yet.'
    comparison.getCell(4, 1).font = { italic: true, color: { argb: 'FF7D858A' } }
    comparison.getCell(4, 1).alignment = { horizontal: 'center' }
  }
  comparison.getColumn(1).width = 15
  comparisonDomains.forEach((domain, domainIndex) => {
    const groupStart = 2 + domainIndex * comparisonGroupWidth
    for (let column = groupStart; column < groupStart + devices.length * metricColumns.length; column += 1) comparison.getColumn(column).width = 14
    comparison.getColumn(groupStart + devices.length * metricColumns.length).width = 28
    comparison.getColumn(groupStart + devices.length * metricColumns.length + 1).width = 48
  })
  comparison.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 }
  comparison.headerFooter.oddFooter = '&LSTC Website Benchmark&CPage &P of &N&RGenerated in Kuwait time'

  const summary = workbook.addWorksheet('All History', { views: [{ state: 'frozen', ySplit: 4 }] })
  summary.mergeCells('A1:J1')
  summary.getCell('A1').value = 'Website Benchmark Score History'
  summary.getCell('A1').font = { bold: true, size: 18, color: { argb: 'FFFFFFFF' } }
  summary.getCell('A1').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${purple}` } }
  summary.getCell('A1').alignment = { vertical: 'middle' }
  summary.getRow(1).height = 34
  summary.mergeCells('A2:J2')
  summary.getCell('A2').value = `Generated ${new Date().toLocaleString('en-GB', { timeZone: 'Asia/Kuwait' })} · Asia/Kuwait · ${rows.length} history records`
  summary.getCell('A2').font = { size: 9, color: { argb: 'FF6F777C' } }
  const summaryHeaders = ['Website', 'Page', 'Device', 'Checked date & time', 'SEO', 'Best Practices', 'Accessibility', 'Performance', 'Overall', 'Source URL']
  summary.getRow(4).values = summaryHeaders
  applyHeader(summary.getRow(4))
  rows.forEach(record => {
    const canonicalWebsite = WEBSITE_META[record.domain]?.name || record.website || record.domain
    const canonicalPage = WEBSITE_META[record.domain]?.page || record.page
    const row = summary.addRow([canonicalWebsite, canonicalPage, record.device, record.dateOnly ? `${historyDateKey(record.checkedAt)} (imported date only)` : new Date(record.checkedAt), record.seo, record.bestPractices, record.accessibility, record.performance, record.overall, record.url])
    if (!record.dateOnly) row.getCell(4).numFmt = 'd-mmm-yyyy h:mm AM/PM'
    for (let column = 5; column <= 9; column += 1) applyScoreStyle(row.getCell(column), row.getCell(column).value)
  })
  summary.autoFilter = { from: 'A4', to: 'J4' }
  summary.columns = [{ width: 22 }, { width: 22 }, { width: 12 }, { width: 23 }, { width: 10 }, { width: 16 }, { width: 15 }, { width: 14 }, { width: 11 }, { width: 42 }]

  for (const domain of domainOrder) {
    const meta = WEBSITE_META[domain] || { name: domain, page: '/', sheet: domain.slice(0, 18) }
    for (const device of ['Mobile', 'Web']) {
      const sheet = workbook.addWorksheet(`${meta.sheet} ${device}`.slice(0, 31), { views: [{ state: 'frozen', ySplit: 4 }] })
      sheet.mergeCells('A1:F1')
      sheet.getCell('A1').value = `${meta.name} ${device} Page — ${meta.page}`
      sheet.getCell('A1').font = { bold: true, size: 15, color: { argb: 'FFFFFFFF' } }
      sheet.getCell('A1').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${purple}` } }
      sheet.getRow(1).height = 30
      sheet.getRow(3).values = ['Date', 'SEO', 'Best Practices', 'Accessibility', 'Performance', 'Overall']
      applyHeader(sheet.getRow(3))
      const deviceRows = rows.filter(record => record.domain === domain && record.device === device).sort((a, b) => new Date(a.checkedAt) - new Date(b.checkedAt))
      deviceRows.forEach(record => {
        const row = sheet.addRow([new Date(record.checkedAt), record.seo, record.bestPractices, record.accessibility, record.performance, record.overall])
        row.getCell(1).numFmt = record.dateOnly ? 'd-mmm-yyyy' : 'd-mmm-yyyy h:mm AM/PM'
        for (let column = 2; column <= 6; column += 1) applyScoreStyle(row.getCell(column), row.getCell(column).value)
      })
      if (!deviceRows.length) {
        sheet.mergeCells('A4:F4')
        sheet.getCell('A4').value = 'No completed scan history yet.'
        sheet.getCell('A4').font = { italic: true, color: { argb: 'FF7D858A' } }
        sheet.getCell('A4').alignment = { horizontal: 'center' }
      }
      sheet.autoFilter = { from: 'A3', to: 'F3' }
      sheet.columns = [{ width: 24 }, { width: 11 }, { width: 17 }, { width: 16 }, { width: 15 }, { width: 12 }]
    }
  }
  return workbook.xlsx.writeBuffer()
}

function automationPlugin(apiKey, emailConfig, deploymentConfig = {}) {
  const bundledStateFile = path.join(process.cwd(), 'work', 'benchmark-automation-state.json')
  const isHostedRuntime = (process.env.NODE_ENV === 'production' || Boolean(process.env.PORT)) && process.env.HOME
  const defaultRuntimeDir = isHostedRuntime
    ? path.join(process.env.HOME, '.webpulse-benchmark')
    : path.join(process.cwd(), 'work')
  const runtimeDir = process.env.BENCHMARK_DATA_DIR || defaultRuntimeDir
  const stateFile = path.join(runtimeDir, 'benchmark-automation-state.json')
  const settingsFile = path.join(runtimeDir, 'benchmark-email-settings.json')
  const historyBackupFile = path.join(runtimeDir, 'website-benchmark-score-history.xlsx')
  const transporter = createGmailTransporter(emailConfig)
  let timer = null
  let running = null
  let individualRunning = null
  let queuedScheduledRun = false
  let state = {
    status: 'idle', standardUrls: STANDARD_URLS, sites: [], issues: [], progress: [], history: [],
    lastAttemptAt: null, lastCompletedAt: null, nextRunAt: nextKuwaitRun('10:00'),
    error: null, emailStatus: null, historyEmailStatus: null, nextHistoryEmailAt: null
  }
  let settings = {
    recipients: deploymentConfig.recipients || [], schedule: 'Daily summary', time: deploymentConfig.time || '10:00', day: 'Sunday', enabled: true,
    autoSendAfterCheck: deploymentConfig.autoSendAfterCheck === true, reportType: 'benchmark', weeklyHistoryEnabled: true,
    historyWorkingDays: 15, reportingScheduleVersion: REPORTING_SCHEDULE_VERSION, monthlyHistoryEnabled: false
  }
  let initialized = false
  let initializationError = null
  const workerRepository = String(deploymentConfig.lighthouseWorkerRepository || '')
  const workerConfigured = /^[\w.-]+\/[\w.-]+$/.test(workerRepository) && Boolean(deploymentConfig.githubActionsToken && deploymentConfig.publicAppUrl && (deploymentConfig.lighthouseCallbackToken || deploymentConfig.localGithubFallback))
  const pendingWorkerRuns = new Map()
  let stateWriteQueue = Promise.resolve()
  let historyWriteQueue = Promise.resolve()

  const persistState = () => {
    const snapshot = JSON.parse(JSON.stringify(state))
    stateWriteQueue = stateWriteQueue.catch(() => {}).then(() => writeJson(stateFile, snapshot))
    return stateWriteQueue
  }
  const persistSettings = () => writeJson(settingsFile, settings)
  const persistHistoryBackup = () => {
    const historySnapshot = JSON.parse(JSON.stringify(state.history || []))
    historyWriteQueue = historyWriteQueue.catch(() => {}).then(async () => {
      await mkdir(path.dirname(historyBackupFile), { recursive: true })
      await atomicWriteFile(historyBackupFile, Buffer.from(await buildHistoryWorkbook(historySnapshot)))
    })
    return historyWriteQueue
  }

  function verifyWorkerSignature(body, signature) {
    const expected = `sha256=${createHmac('sha256', deploymentConfig.lighthouseCallbackToken).update(body).digest('hex')}`
    const supplied = String(signature || '')
    return supplied.length === expected.length && timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))
  }

  async function runGitHubLighthouse(url, timeoutMs = 9 * 60 * 1000) {
    if (!workerConfigured) throw new Error('GitHub Lighthouse worker is not configured.')
    const requestId = randomUUID()
    let resolveRun
    let rejectRun
    const result = new Promise((resolve, reject) => { resolveRun = resolve; rejectRun = reject })
    result.catch(() => {}) // Dispatch and artifact retrieval may still be in flight at the deadline.
    let lastDeliveryError = ''
    const timer = setTimeout(() => {
      pendingWorkerRuns.delete(requestId)
      rejectRun(new Error(`GitHub Lighthouse worker timed out after ${Math.ceil(timeoutMs / 60_000)} minutes.${lastDeliveryError ? ` ${lastDeliveryError}` : ''}`))
    }, timeoutMs)
    pendingWorkerRuns.set(requestId, { url: new URL(url).href, resolve: resolveRun, reject: rejectRun, timer })

    // Local runs retrieve authenticated artifacts; the worker only accepts the
    // production callback origin, never a workstation's localhost address.
    const callbackUrl = new URL('/api/lighthouse-worker/callback', deploymentConfig.localGithubFallback ? 'https://bench.stcdigitalhub.com' : deploymentConfig.publicAppUrl).href
    let response
    try {
      response = await fetch(`https://api.github.com/repos/${workerRepository}/actions/workflows/lighthouse-worker.yml/dispatches`, {
        method: 'POST',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${deploymentConfig.githubActionsToken}`,
          'Content-Type': 'application/json',
          'X-GitHub-Api-Version': '2022-11-28'
        },
        body: JSON.stringify({
          ref: deploymentConfig.lighthouseWorkerRef || 'main',
          inputs: { request_id: requestId, url: new URL(url).href, callback_url: callbackUrl }
        }),
        signal: AbortSignal.timeout(15000)
      })
    } catch (error) {
      clearTimeout(timer)
      pendingWorkerRuns.delete(requestId)
      throw error
    }
    if (!response.ok) {
      clearTimeout(timer)
      pendingWorkerRuns.delete(requestId)
      throw new Error(`GitHub Lighthouse worker dispatch failed with HTTP ${response.status}.`)
    }
    const poll = async () => {
      while (pendingWorkerRuns.has(requestId)) {
        await new Promise(resolve => setTimeout(resolve, 15000))
        if (!pendingWorkerRuns.has(requestId)) return
        try {
          const payload = await fetchWorkerArtifact({ repository: workerRepository, githubToken: deploymentConfig.githubActionsToken, callbackToken: deploymentConfig.lighthouseCallbackToken, requestId, url, localAuthenticatedRef: deploymentConfig.localGithubFallback ? deploymentConfig.lighthouseWorkerRef : undefined })
          if (!payload || !pendingWorkerRuns.has(requestId)) continue
          clearTimeout(timer)
          pendingWorkerRuns.delete(requestId)
          if (payload.ok) resolveRun(payload)
          else rejectRun(new Error(cleanText(payload.error || 'Lighthouse could not capture either device.')))
        } catch (error) { lastDeliveryError = cleanText(error.message) }
      }
    }
    poll().catch(error => { lastDeliveryError = cleanText(error.message) })
    try { return workerPayloadToAnalysis(await result, url) }
    finally { clearTimeout(timer); pendingWorkerRuns.delete(requestId) }
  }

  async function deliverHistoryReport(recipients, trigger, selectedHistory = state.history) {
    if (!Array.isArray(selectedHistory) || !selectedHistory.length) throw new Error('No score history is available to send.')
    if (!recipients.length) throw new Error('No saved recipients.')
    if (!transporter) throw new Error('Gmail is not configured.')
    await transporter.verify()
    await sendHistoryEmail(transporter, emailConfig, recipients, selectedHistory)
    state.historyEmailStatus = { status: 'sent', trigger, sentAt: new Date().toISOString(), recipients: recipients.length }
    await persistState()
  }

  async function initialize() {
    const bundledState = await readJson(bundledStateFile, state)
    state = await readJson(stateFile, bundledState)
    const legacyHistory = await readLegacyHistory()
    const resumeInterruptedRun = state.status === 'running'
    const interruptedIndividualRun = state.individualRun?.status === 'running'
    const persistedSettings = await readJson(settingsFile, {})
    settings = { ...settings, ...persistedSettings }
    if (settings.reportingScheduleVersion !== REPORTING_SCHEDULE_VERSION) {
      settings.day = 'Sunday'
      settings.weeklyHistoryEnabled = true
      settings.historyWorkingDays = 15
      settings.monthlyHistoryEnabled = false
      settings.autoSendAfterCheck = true
      settings.reportingScheduleVersion = REPORTING_SCHEDULE_VERSION
    }
    settings.time = '10:00'
    if (!settings.recipients.length && deploymentConfig.recipients?.length) settings.recipients = deploymentConfig.recipients
    settings.enabled = settings.enabled !== false
    settings.autoSendAfterCheck = settings.autoSendAfterCheck !== false
    settings.weeklyHistoryEnabled = settings.weeklyHistoryEnabled !== false
    settings.monthlyHistoryEnabled = false
    settings.reportType = settings.reportType === 'history' ? 'history' : 'benchmark'
    state.standardUrls = STANDARD_URLS
    // Do not keep showing failures produced by either retired Windows profile
    // location. Those messages describe earlier runs and cannot recur with the
    // writable runtime profiles used by the current implementation.
    if (isLegacyWindowsLighthouseFailure(state.error)) {
      state.status = 'idle'
      state.error = null
      state.individualRun = null
      state.progress = (state.progress || []).map(item =>
        item?.status === 'failed' && isLegacyWindowsLighthouseFailure(item.message)
          ? { ...item, status: 'queued', attempt: 0, message: null }
          : item
      )
      state.emailStatus = { status: 'skipped', message: 'Previous local Lighthouse startup failure was cleared. Run a fresh score check when ready.' }
    } else if (interruptedIndividualRun) {
      state.individualRun = {
        ...state.individualRun,
        status: 'failed',
        updatedAt: new Date().toISOString(),
        error: 'The individual score check was interrupted when the local application restarted. Run it again when ready.'
      }
    }
    state.history = mergeHistory(legacyHistory, Array.isArray(state.history) ? state.history : [])
    const seedSites = [...(Array.isArray(state.sites) ? state.sites : []), ...(state.progress || []).map(item => item.latestSite).filter(Boolean)]
    state.history = mergeHistory(state.history, seedSites.flatMap(historyRecordsForSite))
    // Preserve the retired website in history, but never relabel its scores.
    if (state.sites?.some(site => site?.domain === 'virgin.com') || state.progress?.some(item => item?.domain === 'virgin.com')) {
      const index = STANDARD_URLS.indexOf('https://www.virginmobile.com.kw/en/')
      const url = STANDARD_URLS[index]
      const site = { ...zeroScoreSite(url, index), pending: false, auditUnavailable: true, scanWarning: 'Website URL changed. Run Check Score Now to capture Virgin Mobile Kuwait scores.' }
      state.sites[index] = site
      state.progress[index] = { url, domain: site.domain, status: 'queued', attempt: 0, checkedAt: null, overall: null, latestSite: site, message: site.scanWarning }
      state.issues = (state.issues || []).filter(issue => issue.site !== 'virgin.com')
    }
    state.nextRunAt = nextKuwaitRun(settings.time)
    state.nextHistoryEmailAt = nextSundayHistoryRun(settings.time)
    await persistState()
    await persistSettings()
    await persistHistoryBackup()
    initialized = true
    initializationError = null
    scheduleNextRun()
    if (isHostedRuntime && shouldCatchUpDailyReport(settings, state)) {
      console.info('Recovering missed daily benchmark schedule after startup.')
      runAutomation('scheduled').catch(error => console.error('Daily catch-up failed:', error.message))
    } else if (resumeInterruptedRun) runAutomation('recovery').catch(() => {})
  }

  function scheduleNextRun() {
    if (timer) clearTimeout(timer)
    if (settings.enabled === false) {
      state.nextRunAt = null
      persistState().catch(() => {})
      return
    }
    const nextRunAt = nextKuwaitRun(settings.time)
    state.nextRunAt = nextRunAt
    state.nextHistoryEmailAt = nextSundayHistoryRun(settings.time)
    persistState().catch(() => {})
    timer = setTimeout(() => {
      runAutomation('scheduled').finally(scheduleNextRun)
    }, Math.max(1_000, new Date(nextRunAt).getTime() - Date.now()))
  }

  async function runAutomation(trigger) {
    if (running || individualRunning) {
      const activeRun = running || individualRunning
      if (!shouldQueueScheduledRun(trigger, true)) return activeRun
      queuedScheduledRun = true
      return activeRun.then(() => {
        if (!queuedScheduledRun) return state
        queuedScheduledRun = false
        return runAutomation('scheduled')
      })
    }
    running = (async () => {
      const stagedIssues = []
      const primaryFailures = []
      const resetSites = STANDARD_URLS.map(zeroScoreSite)
      const { zainIndex, primaryIndices } = automationAuditPhases()
      const startedAt = Date.now()
      const deadlineAt = startedAt + AUTOMATION_BUDGET_MS
      state = {
        ...state, status: 'running', trigger, lastAttemptAt: new Date().toISOString(),
        deadlineAt: new Date(deadlineAt).toISOString(), automationBudgetMinutes: AUTOMATION_BUDGET_MS / 60_000,
        phase: 'primary-audits', error: null, warning: null, emailStatus: null, individualRun: null, sites: resetSites, issues: [],
        progress: STANDARD_URLS.map((url, index) => ({
          url,
          domain: resetSites[index].domain,
          status: 'queued',
          attempt: 0,
          overall: 0,
          checkedAt: null,
          message: index === zainIndex ? 'Runs last with Google PageSpeed Insights.' : null,
          latestSite: resetSites[index]
        }))
      }
      await persistState()
      const recipients = Array.isArray(settings.recipients) ? settings.recipients.filter(Boolean) : []
      const shouldSendEmail = trigger === 'scheduled' || (trigger === 'manual' && settings.autoSendAfterCheck)

      const scanSite = async (index, provider = 'pagespeed', seedAnalysis = null) => {
        const url = STANDARD_URLS[index]
        const domain = new URL(url).hostname.replace(/^www\./, '')
        const maxAttempts = 1
        let result = null
        let partialResult = seedAnalysis
        let lastError = null
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          state.progress[index] = {
            ...state.progress[index], status: 'scanning', attempt, provider,
            message: provider.startsWith('lighthouse')
              ? `Lighthouse ${provider === 'lighthouse-devtools' ? 'devtools recovery' : 'fallback'} is in progress.`
              : 'Google PageSpeed Insights audit in progress.'
          }
          await persistState()
          try {
            const auditDeadline = index === zainIndex ? deadlineAt : deadlineAt - 7 * 60 * 1000
            const remainingMs = auditDeadline - Date.now()
            if (remainingMs <= 0) throw new Error(index === zainIndex ? 'The 20-minute automation time limit was reached.' : 'Primary audit time limit reached; remaining time is reserved for Zain.')
            let budgetTimer
            const missingDevices = ['mobile', 'desktop'].filter(device => !hasCompleteDeviceScores(partialResult?.site, device))
            const candidate = await Promise.race([
              provider.startsWith('lighthouse') && workerConfigured
                ? runGitHubLighthouse(url, Math.min(9 * 60 * 1000, remainingMs))
                : analyzeWebsite(url, apiKey, deploymentConfig.lighthouseFallbackMode, provider, missingDevices),
              new Promise((_, reject) => { budgetTimer = setTimeout(() => reject(new Error(index === zainIndex ? 'The 20-minute automation time limit was reached.' : 'Primary audit time limit reached; remaining time is reserved for Zain.')), remainingMs) })
            ]).finally(() => clearTimeout(budgetTimer))
            partialResult = mergeAuditAnalyses(partialResult, candidate, url)
            if (hasCompleteScoreMatrix(partialResult.site)) {
              result = partialResult
              break
            }
            lastError = new Error(partialResult.site.scanWarning || 'Mobile or Web score columns are incomplete.')
          } catch (error) { lastError = error }
        }
        if (result) {
          result.site.standardUrl = url
          result.site.scannedAt = new Date().toISOString()
          stagedIssues.push(...result.issues)
          state.history = mergeHistory(state.history, historyRecordsForSite(result.site))
          state.sites[index] = result.site
          state.issues = [...stagedIssues]
          state.progress[index] = { ...state.progress[index], domain, status: 'complete', overall: result.site.overall, checkedAt: result.site.scannedAt, latestSite: result.site, message: null }
          await persistState()
          await persistHistoryBackup()
          return { success: true, index, domain, site: result.site, analysis: result }
        }

        const message = cleanText(lastError?.message || 'Score check failed.')
        const resetSite = zeroScoreSite(url, index)
        const failedSite = partialResult?.site ? {
          ...resetSite, ...partialResult.site, domain, url, standardUrl: url,
          status: 'Unavailable', pending: false, auditUnavailable: true, scanWarning: message,
          deviceScores: {
            mobile: hasCompleteDeviceScores(partialResult.site, 'mobile') ? partialResult.site.deviceScores.mobile : resetSite.deviceScores.mobile,
            desktop: hasCompleteDeviceScores(partialResult.site, 'desktop') ? partialResult.site.deviceScores.desktop : resetSite.deviceScores.desktop
          },
          coverage: {
            mobile: hasCompleteDeviceScores(partialResult.site, 'mobile'),
            desktop: hasCompleteDeviceScores(partialResult.site, 'desktop')
          }
        } : { ...resetSite, status: 'Unavailable', pending: false, auditUnavailable: true, scanWarning: message }
        state.sites[index] = failedSite
        if (partialResult?.issues?.length) {
          stagedIssues.push(...partialResult.issues)
          state.issues = [...stagedIssues]
        }
        state.history = mergeHistory(state.history, historyRecordsForSite(failedSite))
        state.progress[index] = { ...state.progress[index], status: 'failed', message, latestSite: failedSite }
        await persistState()
        await persistHistoryBackup()
        return { success: false, index, domain, message, site: failedSite, analysis: partialResult }
      }

      const deliverPhaseReport = async (sites, phase, sentAt) => {
        if (!shouldSendEmail) return { status: 'skipped', message: 'Auto-Send Email is disabled for this manual score check.' }
        if (!recipients.length || !transporter) return { status: 'skipped', message: recipients.length ? 'Gmail is not configured.' : 'No saved recipients.' }
        try {
          await transporter.verify()
          const subject = phase === 'initial'
            ? 'Mobile and Web benchmark report — Zain unavailable in PageSpeed'
            : phase === 'updated'
              ? 'Updated Mobile and Web benchmark report — Zain Lighthouse scores included'
              : 'Daily Mobile and Web benchmark report'
          await sendMatrixEmail(transporter, emailConfig, recipients, sites, { subject })
          return { status: 'sent', phase, sentAt: new Date().toISOString(), recipients: recipients.length }
        } catch (error) {
          return { status: 'failed', phase, message: cleanText(error.message || 'Email delivery failed.') }
        }
      }

      const deliverSundayHistoryReport = async sentAt => {
        if (!settings.weeklyHistoryEnabled || !shouldSendSundayHistory(trigger, sentAt, state.historyEmailStatus)) return null
        if (!recipients.length || !transporter) return { status: 'skipped', message: recipients.length ? 'Gmail is not configured.' : 'No saved recipients.' }
        try {
          await transporter.verify()
          const selectedHistory = filterPreviousKuwaitDays(state.history || [], sentAt, 15)
          await sendSundayHistoryEmail(transporter, emailConfig, recipients, state.history || [], sentAt)
          return {
            status: 'sent', trigger: 'weekly-sunday', sentAt: new Date().toISOString(), dateKey: historyDateKey(sentAt),
            recipients: recipients.length, records: selectedHistory.length, calendarDays: 15
          }
        } catch (error) {
          return { status: 'failed', trigger: 'weekly-sunday', message: cleanText(error.message || 'Sunday history email failed.') }
        }
      }

      try {
        const pageSpeedOutcomes = await mapWithConcurrency(
          primaryIndices,
          PRIMARY_SCAN_CONCURRENCY,
          index => scanSite(index, 'pagespeed')
        )
        const fallbackIndices = pageSpeedOutcomes.filter(outcome => !outcome.success).map(outcome => outcome.index)
        if (fallbackIndices.length) {
          state.phase = 'primary-lighthouse-fallback'
          await persistState()
        }
        const lighthouseOutcomes = await mapWithConcurrency(
          fallbackIndices,
          workerConfigured ? Math.max(1, fallbackIndices.length) : PRIMARY_SCAN_CONCURRENCY,
          index => {
            const pageSpeedOutcome = pageSpeedOutcomes.find(outcome => outcome.index === index)
            return scanSite(index, 'lighthouse', pageSpeedOutcome?.analysis)
          }
        )
        const fallbackByIndex = new Map(lighthouseOutcomes.map(outcome => [outcome.index, outcome]))
        const afterFallback = pageSpeedOutcomes.map(outcome => fallbackByIndex.get(outcome.index) || outcome)
        const recoveryIndices = afterFallback.filter(outcome => !outcome.success).map(outcome => outcome.index)
        if (recoveryIndices.length) {
          state.phase = 'primary-pagespeed-recovery'
          await persistState()
        }
        const recoveryOutcomes = await mapWithConcurrency(
          recoveryIndices,
          PRIMARY_SCAN_CONCURRENCY,
          index => {
            const previousOutcome = afterFallback.find(outcome => outcome.index === index)
            return scanSite(index, 'pagespeed', previousOutcome?.analysis)
          }
        )
        const recoveryByIndex = new Map(recoveryOutcomes.map(outcome => [outcome.index, outcome]))
        const afterPageSpeedRecovery = afterFallback.map(outcome => recoveryByIndex.get(outcome.index) || outcome)
        const finalFallbackIndices = afterPageSpeedRecovery.filter(outcome => !outcome.success && !workerConfigured && Date.now() < deadlineAt - 7 * 60 * 1000).map(outcome => outcome.index)
        if (finalFallbackIndices.length) {
          state.phase = 'primary-lighthouse-recovery'
          await persistState()
        }
        const finalFallbackOutcomes = await mapWithConcurrency(
          finalFallbackIndices,
          workerConfigured ? Math.max(1, finalFallbackIndices.length) : PRIMARY_SCAN_CONCURRENCY,
          index => {
            const previousOutcome = afterPageSpeedRecovery.find(outcome => outcome.index === index)
            return scanSite(index, 'lighthouse-devtools', previousOutcome?.analysis)
          }
        )
        const finalFallbackByIndex = new Map(finalFallbackOutcomes.map(outcome => [outcome.index, outcome]))
        const primaryOutcomes = afterPageSpeedRecovery.map(outcome => finalFallbackByIndex.get(outcome.index) || outcome)
        primaryFailures.push(...primaryOutcomes.filter(outcome => !outcome.success))

        state.phase = 'zain-pagespeed'
        await persistState()
        const zainPageSpeedOutcome = await scanSite(zainIndex, 'pagespeed')
        const pageSpeedCompletedAt = new Date().toISOString()
        let zainLighthouseOutcome = null
        let firstDelivery
        let finalEmailStatus
        if (zainPageSpeedOutcome.success) {
          firstDelivery = await deliverPhaseReport([...state.sites], 'daily', pageSpeedCompletedAt)
          finalEmailStatus = { ...firstDelivery, zainPageSpeed: 'complete', zainUpdate: 'not-required' }
        } else {
          state.phase = 'initial-report'
          await persistState()
          firstDelivery = await deliverPhaseReport(state.sites.filter((_, index) => index !== zainIndex), 'initial', pageSpeedCompletedAt)
          state.emailStatus = { ...firstDelivery, zainPageSpeed: 'failed', zainUpdate: 'pending' }
          state.phase = 'zain-lighthouse-retry'
          await persistState()
          zainLighthouseOutcome = await scanSite(zainIndex, 'lighthouse', zainPageSpeedOutcome.analysis)
          if (zainLighthouseOutcome.success) {
            const updatedDelivery = await deliverPhaseReport([...state.sites], 'updated', new Date().toISOString())
            finalEmailStatus = { ...updatedDelivery, initialStatus: firstDelivery.status, zainPageSpeed: 'failed', zainUpdate: updatedDelivery.status }
          } else {
            finalEmailStatus = { ...firstDelivery, zainPageSpeed: 'failed', zainUpdate: 'not-sent', zainError: zainLighthouseOutcome.message }
          }
        }
        const completedAt = new Date().toISOString()
        state.historyEmailStatus = await deliverSundayHistoryReport(completedAt)
        const finalZainFailure = zainPageSpeedOutcome.success || zainLighthouseOutcome?.success
          ? []
          : [zainLighthouseOutcome || zainPageSpeedOutcome]
        const allFailures = [...primaryFailures, ...finalZainFailure]
        state = {
          ...state,
          status: 'completed',
          phase: 'completed',
          issues: stagedIssues,
          lastCompletedAt: completedAt,
          durationSeconds: Math.round((Date.now() - startedAt) / 1000),
          error: null,
          warning: allFailures.length
            ? allFailures.map(failure => `${failure.domain}: unavailable for this run; available scores were retained.`).join(' | ')
            : null,
          emailStatus: finalEmailStatus
        }
        await persistState()
      } catch (error) {
        state = { ...state, status: 'failed', phase: 'failed', error: cleanText(error.message), emailStatus: { status: 'failed', message: 'The automated two-phase reporting process did not complete.' } }
        await persistState()
      } finally { running = null }
      return state
    })()
    return running
  }

  async function runIndividualAutomation(url, canSendEmail) {
    if (running || individualRunning) throw new Error('Another score check is already running.')
    const index = standardUrlIndex(url)
    if (index < 0) throw new Error('Choose one of the six standard website URLs.')
    const standardUrl = STANDARD_URLS[index]
    const domain = new URL(standardUrl).hostname.replace(/^www\./, '')
    individualRunning = (async () => {
      const startedAt = new Date().toISOString()
      const zeroSite = zeroScoreSite(standardUrl, index)
      state.sites[index] = zeroSite
      state.issues = state.issues.filter(issue => issue.site !== domain)
      state.progress[index] = { url: standardUrl, domain, status: 'scanning', attempt: 1, overall: 0, checkedAt: null, latestSite: zeroSite }
      state.individualRun = { url: standardUrl, domain, status: 'running', startedAt, updatedAt: startedAt, error: null }
      await persistState()
      let partialResult
      try {
        let result
        let lastError
        const canUseWorker = workerConfigured
        for (let attempt = 1; attempt <= (canUseWorker ? 1 : 2); attempt += 1) {
          state.progress[index] = { ...state.progress[index], status: 'scanning', attempt }
          await persistState()
          try {
            const missingDevices = ['mobile', 'desktop'].filter(device => !hasCompleteDeviceScores(partialResult?.site, device))
            const candidate = await analyzeWebsite(standardUrl, apiKey, deploymentConfig.lighthouseFallbackMode, canUseWorker ? 'pagespeed' : 'fallback', missingDevices)
            partialResult = mergeAuditAnalyses(partialResult, candidate, standardUrl)
            if (hasCompleteScoreMatrix(partialResult.site)) {
              result = partialResult
              break
            }
            lastError = new Error(partialResult.site.scanWarning || 'Mobile or Web score columns are incomplete.')
          } catch (error) { lastError = error }
        }
        if (!result && canUseWorker) {
          state.progress[index] = { ...state.progress[index], message: 'Waiting for GitHub Actions Lighthouse.' }
          await persistState()
          try {
            const workerResult = await runGitHubLighthouse(standardUrl)
            result = mergeAuditAnalyses(partialResult, workerResult, standardUrl)
            if (!hasCompleteScoreMatrix(result.site)) {
              partialResult = result
              result = null
              lastError = new Error('PageSpeed and Lighthouse did not complete both Mobile and Web score columns.')
            }
          } catch (error) { lastError = error }
        }
        if (!result) throw lastError || new Error('Score check failed.')

        result.site.standardUrl = standardUrl
        result.site.scannedAt = new Date().toISOString()
        state.sites[index] = result.site
        state.issues = [...state.issues.filter(issue => issue.site !== domain), ...result.issues]
        state.history = mergeHistory(state.history, historyRecordsForSite(result.site))
        state.progress[index] = { ...state.progress[index], status: 'complete', overall: result.site.overall, checkedAt: result.site.scannedAt, latestSite: result.site, message: null }
        const completedAt = new Date().toISOString()
        state.individualRun = { url: standardUrl, domain, status: 'completed', startedAt, completedAt, updatedAt: completedAt, error: null }

        if (STANDARD_URLS.every((item, siteIndex) => state.progress[siteIndex]?.status === 'complete' && hasCompleteScoreMatrix(state.sites[siteIndex]))) {
          state.status = 'completed'
          state.lastCompletedAt = completedAt
          state.error = null
          if (settings.autoSendAfterCheck && canSendEmail) {
            const recipients = Array.isArray(settings.recipients) ? settings.recipients.filter(Boolean) : []
            if (recipients.length && transporter) {
              try {
                await transporter.verify()
                await sendMatrixEmail(transporter, emailConfig, recipients, state.sites)
                state.emailStatus = { status: 'sent', sentAt: completedAt, recipients: recipients.length }
              } catch (error) { state.emailStatus = { status: 'failed', message: cleanText(error.message || 'Email delivery failed.') } }
            } else state.emailStatus = { status: 'skipped', message: recipients.length ? 'Gmail is not configured.' : 'No saved recipients.' }
          } else state.emailStatus = { status: 'skipped', message: 'Website score check completed. Use Send report now if needed.' }
        } else {
          const remainingFailures = state.progress.filter(item => item?.status === 'failed').map(item => `${item.domain}: ${item.message || 'Score check failed.'}`)
          state.status = 'failed'
          state.error = remainingFailures.join(' | ') || 'One or more website score columns are incomplete.'
          state.emailStatus = { status: 'blocked', message: 'Email not sent because the complete score matrix was not available.' }
        }
        await persistState()
        await persistHistoryBackup()
      } catch (error) {
        const failedAt = new Date().toISOString()
        const message = cleanText(error.message || 'Score check failed.')
        if (partialResult?.site) {
          partialResult.site.standardUrl = standardUrl
          partialResult.site.pending = false
          partialResult.site.auditUnavailable = true
          partialResult.site.scanWarning = message
          state.sites[index] = partialResult.site
          state.issues = [...state.issues.filter(issue => issue.site !== domain), ...partialResult.issues]
          state.history = mergeHistory(state.history, historyRecordsForSite(partialResult.site))
          await persistHistoryBackup()
        } else {
          state.sites[index] = { ...zeroSite, pending: false, auditUnavailable: true, scanWarning: message }
        }
        state.progress[index] = { ...state.progress[index], status: 'failed', overall: partialResult?.site?.overall ?? 0, checkedAt: partialResult?.site?.scannedAt || null, latestSite: state.sites[index], message }
        state.individualRun = { url: standardUrl, domain, status: 'failed', startedAt, failedAt, updatedAt: failedAt, error: message }
        state.status = 'failed'
        state.error = `${domain}: ${message}`
        state.emailStatus = { status: 'blocked', message: 'Email not sent because the complete score matrix was not available.' }
        await persistState()
      } finally { individualRunning = null }
    })()
    return individualRunning
  }

  const handler = async (req, res, next) => {
    const requestPath = req.url?.split('?')[0]
    res.setHeader('Cache-Control', 'no-store')
    if (req.method === 'POST' && requestPath === '/api/lighthouse-worker/callback') {
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (body.length > 250_000) {
          res.statusCode = 413
          return res.end(JSON.stringify({ error: 'Worker callback is too large.' }))
        }
      }
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      if (!workerConfigured || !deploymentConfig.lighthouseCallbackToken || !verifyWorkerSignature(body, req.headers['x-benchmark-signature'])) {
        res.statusCode = 401
        return res.end(JSON.stringify({ error: 'Invalid worker signature.' }))
      }
      let payload
      try { payload = JSON.parse(body) } catch {
        res.statusCode = 400
        return res.end(JSON.stringify({ error: 'Invalid worker callback JSON.' }))
      }
      const pending = pendingWorkerRuns.get(String(payload.requestId || ''))
      if (!pending) {
        res.statusCode = 202
        return res.end(JSON.stringify({ accepted: false, reason: 'Worker request is no longer active.' }))
      }
      clearTimeout(pending.timer)
      pendingWorkerRuns.delete(payload.requestId)
      if (payload.ok === true && payload.url === pending.url) pending.resolve(payload)
      else pending.reject(new Error(cleanText(payload.error || 'GitHub Lighthouse worker failed.')))
      res.statusCode = 202
      return res.end(JSON.stringify({ accepted: true }))
    }
    if (req.method === 'GET' && requestPath === '/api/health') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.statusCode = initialized ? 200 : 503
      return res.end(JSON.stringify({
        status: initialized ? 'ok' : 'starting', runtime: 'node', initialized,
        pageSpeedConfigured: Boolean(apiKey), emailConfigured: Boolean(transporter),
        authConfigured: deploymentConfig.authConfigured === true,
        lighthouseFallbackMode: deploymentConfig.lighthouseFallbackMode,
        lighthouseWorkerConfigured: workerConfigured,
        crossSourceDeviceMerge: true,
        schedulerEnabled: true, persistence: initialized ? 'writable' : 'pending',
        reportingScheduleVersion: settings.reportingScheduleVersion,
        scheduledOverlapPolicy: 'queue',
        reportTime: settings.time,
        nextRunAt: state.nextRunAt,
        nextSundayHistoryEmailAt: state.nextHistoryEmailAt,
        sundayHistoryDays: settings.historyWorkingDays,
        historyCount: state.history?.length || 0,
        error: initializationError
      }))
    }
    if (req.method === 'GET' && requestPath === '/api/automation-state') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      const { history, ...publicState } = state
      return res.end(JSON.stringify({ ...publicState, historyCount: history?.length || 0 }))
    }
    if (req.method === 'GET' && requestPath === '/api/history') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      return res.end(JSON.stringify({ history: state.history || [], total: state.history?.length || 0 }))
    }
    if (req.method === 'GET' && requestPath === '/api/history.xlsx') {
      try {
        const workbook = await buildHistoryWorkbook(state.history || [])
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        res.setHeader('Content-Disposition', `attachment; filename="website-benchmark-history-${new Date().toISOString().slice(0, 10)}.xlsx"`)
        res.setHeader('Content-Length', workbook.byteLength)
        return res.end(Buffer.from(workbook))
      } catch (error) {
        res.statusCode = 500
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        return res.end(JSON.stringify({ error: cleanText(error.message || 'Unable to generate Excel history.') }))
      }
    }
    if (req.method === 'GET' && requestPath === '/api/email-settings') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      return res.end(JSON.stringify({ ...settings, nextWeeklyHistoryRunAt: state.nextHistoryEmailAt }))
    }
    if (req.method === 'POST' && requestPath === '/api/email-settings') {
      try {
        let body = ''
        for await (const chunk of req) body += chunk
        const next = JSON.parse(body || '{}')
        const recipients = Array.isArray(next.recipients) ? [...new Set(next.recipients.map(value => String(value).trim().toLowerCase()).filter(value => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)))] : []
        settings = {
          ...settings,
          ...next,
          schedule: 'Daily summary',
          time: '10:00',
          day: 'Sunday',
          recipients,
          autoSendAfterCheck: next.autoSendAfterCheck === undefined ? settings.autoSendAfterCheck : next.autoSendAfterCheck === true,
          reportType: next.reportType === undefined ? settings.reportType : next.reportType === 'history' ? 'history' : 'benchmark',
          weeklyHistoryEnabled: next.weeklyHistoryEnabled === undefined ? settings.weeklyHistoryEnabled : next.weeklyHistoryEnabled !== false,
          historyWorkingDays: 15,
          reportingScheduleVersion: REPORTING_SCHEDULE_VERSION,
          monthlyHistoryEnabled: false
        }
        await persistSettings()
        scheduleNextRun()
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        return res.end(JSON.stringify({ ...settings, nextWeeklyHistoryRunAt: state.nextHistoryEmailAt }))
      } catch (error) {
        res.statusCode = 400
        return res.end(JSON.stringify({ error: cleanText(error.message) }))
      }
    }
    if (req.method === 'POST' && requestPath === '/api/automation/run') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      if (running || individualRunning) {
        res.statusCode = 409
        return res.end(JSON.stringify({ error: 'Another score check is already running.' }))
      }
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (body.length > 2048) { res.statusCode = 413; return res.end(JSON.stringify({ error: 'Request is too large.' })) }
      }
      let options
      try { options = JSON.parse(body || '{}') } catch { res.statusCode = 400; return res.end(JSON.stringify({ error: 'Invalid score check options.' })) }
      const canSendEmail = options.sendEmail !== false && (req.benchmarkUser?.role === 'admin' || req.benchmarkPermissions?.canSendEmail === true)
      runAutomation(canSendEmail ? 'manual' : 'manual-no-email').catch(() => {})
      res.statusCode = 202
      return res.end(JSON.stringify({ started: true }))
    }
    if (req.method === 'POST' && requestPath === '/api/automation/run-one') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      if (running || individualRunning) {
        res.statusCode = 409
        return res.end(JSON.stringify({ error: 'Another score check is already running.' }))
      }
      try {
        let body = ''
        for await (const chunk of req) {
          body += chunk
          if (body.length > 2_048) throw new Error('Request is too large.')
        }
        const { url, sendEmail } = JSON.parse(body || '{}')
        if (standardUrlIndex(url) < 0) throw new Error('Choose one of the six standard website URLs.')
        const canSendEmail = sendEmail !== false && (req.benchmarkUser?.role === 'admin' || req.benchmarkPermissions?.canSendEmail === true)
        runIndividualAutomation(url, canSendEmail).catch(() => {})
        res.statusCode = 202
        return res.end(JSON.stringify({ started: true, url: new URL(url).href }))
      } catch (error) {
        res.statusCode = 400
        return res.end(JSON.stringify({ error: cleanText(error.message || 'Unable to start the website score check.') }))
      }
    }
    if (req.method === 'POST' && requestPath === '/api/history-email-report') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      try {
        let body = ''
        for await (const chunk of req) {
          body += chunk
          if (body.length > 100_000) throw new Error('Email request is too large.')
        }
        const parsed = JSON.parse(body || '{}')
        const recipients = String(parsed.recipient || '').split(',').map(value => value.trim()).filter(Boolean)
        if (!recipients.length || recipients.some(value => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))) throw new Error('Enter valid recipient email addresses.')
        const selectedHistory = filterHistoryByDateRange(state.history || [], parsed.dateFrom, parsed.dateTo)
        if (!selectedHistory.length) throw new Error('No score history is available in the selected date range.')
        await deliverHistoryReport(recipients, 'manual', selectedHistory)
        return res.end(JSON.stringify({ sent: true, reportType: 'history', recipients, dateFrom: parsed.dateFrom || null, dateTo: parsed.dateTo || null, records: selectedHistory.length }))
      } catch (error) {
        res.statusCode = /valid recipient|too large|From date/i.test(error.message || '') ? 400 : /not configured/i.test(error.message || '') ? 503 : /No score history/i.test(error.message || '') ? 404 : 500
        const authError = ['EAUTH', '535'].some(code => String(error.code || error.responseCode || '').includes(code))
        return res.end(JSON.stringify({ error: authError ? 'Gmail rejected the App Password. Generate a new App Password and update .env.local.' : cleanText(error.message) || 'Score History Report delivery failed.' }))
      }
    }
    return next()
  }

  const configure = server => {
    server.middlewares.use(handler)
    initialize().catch(error => {
      initializationError = cleanText(error.message)
      state = { ...state, status: 'failed', error: initializationError }
    })
    server.httpServer?.once('close', () => {
      if (timer) clearTimeout(timer)
      for (const pending of pendingWorkerRuns.values()) { clearTimeout(pending.timer); pending.reject(new Error('Application stopped before Lighthouse worker completed.')) }
      pendingWorkerRuns.clear()
    })
  }
  return { name: 'daily-benchmark-automation', configureServer: configure, configurePreviewServer: configure }
}

function publicSnapshotPlugin() {
  return {
    name: 'public-benchmark-snapshot',
    apply: 'build',
    async generateBundle() {
      const saved = await readJson(path.join(process.cwd(), 'work', 'benchmark-automation-state.json'), {})
      const history = mergeHistory(await readLegacyHistory(), Array.isArray(saved.history) ? saved.history : [])
      const { history: ignoredHistory, ...publicState } = saved
      this.emitFile({
        type: 'asset',
        fileName: 'benchmark-automation-state.json',
        source: JSON.stringify({ ...publicState, historyCount: history.length, hostingMode: 'static-snapshot' })
      })
      this.emitFile({ type: 'asset', fileName: 'benchmark-history.json', source: JSON.stringify({ history, total: history.length }) })
      const workbook = Buffer.from(await buildHistoryWorkbook(history))
      this.emitFile({ type: 'asset', fileName: 'website-benchmark-score-history.xlsx', source: workbook })
      this.emitFile({ type: 'asset', fileName: 'benchmark-history-workbook.json', source: JSON.stringify({ base64: workbook.toString('base64') }) })
    }
  }
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const localGithubFallback = mode === 'development' && env.LOCAL_GITHUB_FALLBACK === 'true'
  let githubActionsToken = env.GITHUB_ACTIONS_TOKEN || process.env.GITHUB_ACTIONS_TOKEN
  if (localGithubFallback && !githubActionsToken) {
    try {
      const credential = execFileSync('git', ['credential', 'fill'], { input: 'protocol=https\nhost=github.com\n\n', encoding: 'utf8', windowsHide: true, timeout: 10000, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' } })
      githubActionsToken = credential.split('\n').find(line => line.startsWith('password='))?.slice(9).trim()
    } catch { console.warn('Local GitHub fallback is unavailable. Check the existing GitHub sign-in.') }
  }
  const fallbackMode = String(env.LIGHTHOUSE_FALLBACK_MODE || process.env.LIGHTHOUSE_FALLBACK_MODE || (mode === 'production' ? 'managed' : 'direct')).toLowerCase()
  const emailConfig = { user: env.SMTP_USER, password: env.SMTP_APP_PASSWORD }
  const accessConfig = {
    adminEmail: env.ADMIN_EMAIL || env.SMTP_USER,
    adminUsername: env.ADMIN_USERNAME || 'admin',
    adminPassword: env.ADMIN_PASSWORD,
    publicAppUrl: env.PUBLIC_APP_URL,
    notificationsEnabled: String(env.ACCESS_EMAIL_NOTIFICATIONS || 'true').toLowerCase() !== 'false',
    smtpUser: env.SMTP_USER,
    smtpPassword: env.SMTP_APP_PASSWORD
  }
  const deploymentConfig = {
    recipients: [...new Set(String(env.EMAIL_RECIPIENTS || '').split(',').map(value => value.trim().toLowerCase()).filter(value => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)))],
    time: /^([01]\d|2[0-3]):([0-5]\d)$/.test(env.REPORT_TIME || '') ? env.REPORT_TIME : '10:00',
    autoSendAfterCheck: String(env.AUTO_SEND_AFTER_CHECK || 'true').toLowerCase() === 'true',
    authConfigured: Boolean(env.ADMIN_PASSWORD && (env.ADMIN_EMAIL || env.SMTP_USER)),
    lighthouseFallbackMode: fallbackMode === 'managed' ? 'managed' : 'direct',
    githubActionsToken,
    localGithubFallback,
    lighthouseCallbackToken: env.LIGHTHOUSE_CALLBACK_TOKEN || process.env.LIGHTHOUSE_CALLBACK_TOKEN,
    lighthouseWorkerRepository: env.LIGHTHOUSE_WORKER_REPOSITORY || process.env.LIGHTHOUSE_WORKER_REPOSITORY || 'thearjunks/AK-benchmark',
    lighthouseWorkerRef: env.LIGHTHOUSE_WORKER_REF || process.env.LIGHTHOUSE_WORKER_REF || 'main',
    publicAppUrl: env.PUBLIC_APP_URL || process.env.PUBLIC_APP_URL || (localGithubFallback ? 'https://bench.stcdigitalhub.com' : undefined)
  }
  return {
    server: {
      watch: { ignored: ['**/work/lighthouse-profiles/**'] }
    },
    preview: {
      allowedHosts: ['bench.stcdigitalhub.com']
    },
    plugins: [
      authPlugin(accessConfig),
      react(),
      pageSpeedPlugin(env.GOOGLE_PAGESPEED_API_KEY, deploymentConfig.lighthouseFallbackMode),
      emailReportPlugin(emailConfig),
      automationPlugin(env.GOOGLE_PAGESPEED_API_KEY, emailConfig, deploymentConfig),
      ...(String(env.STATIC_SNAPSHOT_EXPORT || '').toLowerCase() === 'true' ? [publicSnapshotPlugin()] : [])
    ]
  }
})
