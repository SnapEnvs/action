import { apiOrigin } from '../client.mjs'

const categories = ['performance', 'accessibility', 'seo', 'best-practices']

const grantPattern = /^snft_[A-Za-z0-9_-]{43}$/
const previewPath = /^\/[a-zA-Z0-9._~/-]*$/
const internalPath = /^\/__snapenvs(?:\/|$)/

export function previewCookie(origin, cookie) {
  const secure = origin.protocol === 'https:'
  const name = secure ? '__Host-SnapEnvsPreview' : 'SNAPENVS_PREVIEW'
  const [key, value, extra] = String(cookie).split('=')
  const expectedCookie = key === name && extra === undefined
  if (!expectedCookie || !grantPattern.test(value)) throw new Error('Invalid preview grant.')
  // Set a host-only cookie, never a global request header or a secret in a URL.
  return { name, value, url: origin.href, path: '/', secure, httpOnly: true, sameSite: 'Lax' }
}

export function routeUrls(origin, routes) {
  const validCount = Array.isArray(routes) && routes.length > 0 && routes.length <= 10
  if (!validCount || new Set(routes).size !== routes.length) throw new Error('Invalid route count.')
  return routes.map((path) => {
    const validPath = typeof path === 'string' && path.length <= 151 && previewPath.test(path)
    if (!validPath || path.includes('//') || internalPath.test(path))
      throw new Error('Invalid preview route.')
    const url = new URL(path, origin)
    if (url.origin !== origin.origin || url.pathname !== path)
      throw new Error('Invalid preview route.')
    return url
  })
}

export function pageScores(url, lhr) {
  const loaded = lhr && !lhr.runtimeError && lhr.audits?.['http-status-code']?.score === 1
  const expectedPage =
    loaded && lhr.mainDocumentUrl === url.href && lhr.finalDisplayedUrl === url.href
  if (!expectedPage) throw new Error('The expected preview page was not loaded.')
  const [performance, accessibility, seo, bestPractices] = categories.map((id) => {
    const value = lhr.categories?.[id]?.score
    if (!Number.isFinite(value) || value < 0 || value > 1)
      throw new Error('Missing Lighthouse score.')
    return Math.round(100 * value)
  })
  return { route: url.pathname, scores: { performance, accessibility, seo, bestPractices } }
}

export async function auditPreview({ previewUrl, applicationCookie, routes }) {
  const origin = new URL(apiOrigin(previewUrl))
  const cookie = previewCookie(origin, applicationCookie)
  const urls = routeUrls(origin, routes)
  const { default: lighthouse } = await import('lighthouse')
  const { default: puppeteer } = await import('puppeteer-core')
  const browser = await puppeteer.launch({
    channel: 'chrome',
    pipe: true,
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  })
  const pages = []
  try {
    for (const url of urls) {
      const context = await browser.createBrowserContext()
      try {
        await context.setCookie(cookie)
        const page = await context.newPage()
        await page.setRequestInterception(true)
        page.on('request', (request) => {
          const target = new URL(request.url())
          const topLevel = request.isNavigationRequest() && request.frame() === page.mainFrame()
          if (
            target.protocol !== 'about:' &&
            target.origin !== origin.origin &&
            (topLevel || target.hostname === origin.hostname)
          )
            return request.abort()
          return request.continue()
        })
        const flags = { logLevel: 'silent', onlyCategories: categories, disableStorageReset: true }
        const result = await lighthouse(url.href, flags, undefined, page)
        pages.push(pageScores(url, result?.lhr))
      } finally {
        await context.close()
      }
    }
    return { pages }
  } finally {
    await browser.close()
  }
}
