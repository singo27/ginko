/**
 * Ginko 官方静态网页版插件商店（纯前端零特权桥，只读消费静态 catalog.json）。
 *
 * 安装按钮仅触发 `ginko://pkg/install?id=<id>&version=<ver>`，由本地 Ginko 主进程
 * 独立从内置官方源拉取、校验 Ed25519 签名并弹出原生权限确认弹窗（decisions/0064）。
 */
/**
 * 锁定 `?registry=` 参数必须与当前页面严格同源（阻断外部钓鱼目录伪造展示）；
 * 非法 URL、跨源或非 http(s) 协议一律回退至默认 `./v1`。
 */
function resolveSafeRegistryBase(rawParam, pageHref = window.location.href) {
  const fallback = './v1'
  const candidate = typeof rawParam === 'string' && rawParam.trim() !== '' ? rawParam.trim() : fallback
  let pageUrl
  try {
    pageUrl = new URL(pageHref)
  } catch {
    return fallback
  }
  let resolved
  try {
    resolved = new URL(candidate, pageUrl)
  } catch {
    return fallback
  }
  if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
    return fallback
  }
  if (resolved.username !== '' || resolved.password !== '') {
    return fallback
  }
  if (resolved.origin !== pageUrl.origin) {
    return fallback
  }
  return `${resolved.origin}${resolved.pathname}`.replace(/\/+$/, '')
}

const params = new URLSearchParams(window.location.search)
const registryBase = resolveSafeRegistryBase(params.get('registry') || window.GINKO_REGISTRY_BASE || './v1')
window.__ginkoStoreHelpers = { resolveSafeRegistryBase }

const gridEl = document.getElementById('package-grid')
const metaEl = document.getElementById('catalog-meta')
const bannerEl = document.getElementById('status-banner')
const searchEl = document.getElementById('search-input')
const catTabsEl = document.getElementById('category-tabs')
const urlHintEl = document.getElementById('registry-url-hint')
const modalEl = document.getElementById('detail-modal')
const modalBadgeEl = document.getElementById('modal-badge')
const modalNameEl = document.getElementById('modal-name')
const modalSubEl = document.getElementById('modal-sub')
const modalBodyEl = document.getElementById('modal-body')
const modalFooterHintEl = document.getElementById('modal-footer-hint')
const modalInstallLinkEl = document.getElementById('modal-install-link')
const modalCloseEl = document.getElementById('modal-close')

urlHintEl.textContent = `源：${registryBase}/catalog.json`

let catalog = null
let activeCategory = 'all'
let searchTerm = ''
let lastModalTrigger = null

modalEl.setAttribute('role', 'dialog')
modalEl.setAttribute('aria-modal', 'true')
modalEl.setAttribute('aria-labelledby', 'modal-name')
modalEl.setAttribute('aria-hidden', 'true')

const MODAL_FOCUSABLE_SELECTOR =
  'button:not([disabled]), a[href]:not([aria-disabled="true"]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
const ALLOWED_ACCENTS = new Set(['slate', 'orange', 'rose', 'indigo', 'emerald', 'amber', 'sky', 'violet'])
const SIMPLE_EMAIL_PATTERN = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/

function deepLinkFor(id, version) {
  const q = new URLSearchParams({ id, ...(version ? { version } : {}) })
  return `ginko://pkg/install?${q.toString()}`
}

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function safeAccent(accent) {
  return typeof accent === 'string' && ALLOWED_ACCENTS.has(accent) ? accent : 'slate'
}

/** 仅允许 http: / https: / mailto: 协议链接，拦截 javascript: / data: 等注入协议。 */
function safeExternalHref(rawUrl) {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:' && parsed.protocol !== 'mailto:') {
    return null
  }
  return parsed.href
}

/** 将 author.contact（支持 http/https/mailto 链接或邮箱）解析为安全外链，否则返回 null（仅作纯文本展示）。 */
function safeContactHref(rawContact) {
  if (typeof rawContact !== 'string') return null
  const trimmed = rawContact.trim()
  if (!trimmed) return null
  const direct = safeExternalHref(trimmed)
  if (direct) return direct
  if (SIMPLE_EMAIL_PATTERN.test(trimmed)) {
    return safeExternalHref(`mailto:${trimmed}`)
  }
  return null
}

function renderSafeLinkHtml(href, label) {
  const safeUrl = safeExternalHref(href)
  if (!safeUrl) return escapeHtml(label)
  const isMail = safeUrl.startsWith('mailto:')
  const extraAttrs = isMail ? '' : ' target="_blank" rel="noopener noreferrer"'
  return `<a class="author-link" href="${escapeHtml(safeUrl)}"${extraAttrs}>${escapeHtml(label)}</a>`
}

function isPrivatePackage(pkg) {
  return pkg?.access === 'private'
}

function isPrivateShowcase(pkg) {
  return isPrivatePackage(pkg) && (!Array.isArray(pkg?.versions) || pkg.versions.length === 0)
}

function renderAuthorSummaryHtml(author) {
  if (!author || typeof author !== 'object' || typeof author.name !== 'string' || !author.name.trim()) {
    return ''
  }
  const nameText = author.name.trim()
  const urlHref = safeExternalHref(author.url)
  const nameHtml = urlHref ? renderSafeLinkHtml(urlHref, nameText) : `<span>${escapeHtml(nameText)}</span>`
  return `<div class="card-author"><span>作者：${nameHtml}</span></div>`
}

function renderContactHtml(contact) {
  if (typeof contact !== 'string' || !contact.trim()) return ''
  const trimmed = contact.trim()
  const href = safeContactHref(trimmed)
  const displayText = trimmed.toLowerCase().startsWith('mailto:') ? trimmed.slice('mailto:'.length) : trimmed
  return href ? renderSafeLinkHtml(href, displayText) : `<span>${escapeHtml(trimmed)}</span>`
}

function resolveShowcaseActionHref(author) {
  if (!author || typeof author !== 'object') return null
  return safeContactHref(author.contact) || safeExternalHref(author.url)
}

function showBanner(message) {
  bannerEl.textContent = message
  bannerEl.classList.remove('hidden')
}

function hideBanner() {
  bannerEl.classList.add('hidden')
}

function renderGrid() {
  if (!catalog || !Array.isArray(catalog.packages)) {
    gridEl.innerHTML = ''
    return
  }
  const q = searchTerm.trim().toLowerCase()
  const items = catalog.packages.filter((pkg) => {
    if (activeCategory !== 'all' && pkg.display.category !== activeCategory) return false
    if (!q) return true
    return (
      pkg.id.toLowerCase().includes(q) ||
      pkg.display.name.toLowerCase().includes(q) ||
      pkg.display.description.toLowerCase().includes(q) ||
      (typeof pkg.author?.name === 'string' && pkg.author.name.toLowerCase().includes(q)) ||
      (typeof pkg.author?.id === 'string' && pkg.author.id.toLowerCase().includes(q))
    )
  })

  if (items.length === 0) {
    gridEl.innerHTML = '<div class="muted">没有找到匹配的官方插件。</div>'
    return
  }

  gridEl.innerHTML = items
    .map((pkg) => {
      const isComingSoon = pkg.display.comingSoon === true
      const showcase = isPrivateShowcase(pkg)
      const privatePkg = isPrivatePackage(pkg)
      const accent = safeAccent(pkg.display.accent)
      const portals = (pkg.display.portals || []).map((p) => `<span class="chip">${escapeHtml(p.name)}</span>`).join('')
      const versionTag = isComingSoon ? '' : `<span class="ver-tag">v${escapeHtml(pkg.latest)}</span>`
      const accessBadge = showcase
        ? '<span class="access-badge access-private" data-access="private-showcase">私有橱窗</span>'
        : privatePkg
          ? '<span class="access-badge access-private" data-access="private">私有</span>'
          : ''
      const versions = Array.isArray(pkg.versions) ? pkg.versions : []
      const latestVer = versions.find((v) => v.version === pkg.latest) || versions[0]
      const summary = latestVer?.summary || pkg.summary
      const hasCompanion = summary?.hasCompanion === true
      const companionBadge = hasCompanion
        ? '<span class="access-badge access-companion" data-companion-badge="true">含本地伴生进程</span>'
        : ''
      const authorHtml = renderAuthorSummaryHtml(pkg.author)

      let showcaseGuideHtml = ''
      let primaryAction = ''
      if (isComingSoon) {
        primaryAction = '<button type="button" class="btn" disabled>敬请期待</button>'
      } else if (showcase) {
        const contactHtml = renderContactHtml(pkg.author?.contact)
        const actionHref = resolveShowcaseActionHref(pkg.author)
        const contactLine = contactHtml ? `<div>联系方式：${contactHtml}</div>` : ''
        showcaseGuideHtml = `
          <div class="showcase-guide" data-showcase-guide="true">
            <div>私有分发插件，请在 Ginko 设置中配置对应私有订阅源后解锁安装。</div>
            ${contactLine}
          </div>
        `
        if (actionHref) {
          const isMail = actionHref.startsWith('mailto:')
          const extraAttrs = isMail ? '' : ' target="_blank" rel="noopener noreferrer"'
          primaryAction = `<a class="btn" href="${escapeHtml(actionHref)}"${extraAttrs}>联系作者获取</a>`
        } else {
          primaryAction = '<button type="button" class="btn" disabled>需私有源解锁</button>'
        }
      } else {
        const installHref = deepLinkFor(pkg.id, pkg.latest)
        primaryAction = `<a class="btn btn-primary" href="${escapeHtml(installHref)}">安装到 Ginko</a>`
      }

      return `
        <article class="card${showcase ? ' card-showcase' : ''}" data-package-id="${escapeHtml(pkg.id)}">
          <div class="card-head">
            <span class="badge accent-${accent}">${escapeHtml(pkg.display.shortBadge)}</span>
            <div>
              <div class="card-title">
                <span>${escapeHtml(pkg.display.name)}</span>
                ${versionTag}
                ${accessBadge}
                ${companionBadge}
              </div>
              <div class="mono muted small">${escapeHtml(pkg.id)}</div>
              ${authorHtml}
            </div>
          </div>
          <p class="card-desc">${escapeHtml(pkg.display.description)}</p>
          ${showcaseGuideHtml}
          <div class="chips">${portals}</div>
          <div class="card-actions">
            ${primaryAction}
            <button type="button" class="btn" data-detail="${escapeHtml(pkg.id)}">详情与权限</button>
          </div>
        </article>
      `
    })
    .join('')

  for (const btn of gridEl.querySelectorAll('[data-detail]')) {
    btn.addEventListener('click', () => {
      const pkg = catalog.packages.find((item) => item.id === btn.dataset.detail)
      if (pkg) openDetail(pkg, btn)
    })
  }
}

function closeDetail() {
  if (modalEl.classList.contains('hidden')) return
  modalEl.classList.add('hidden')
  modalEl.setAttribute('aria-hidden', 'true')
  const trigger = lastModalTrigger
  lastModalTrigger = null
  if (trigger && trigger.isConnected) {
    trigger.focus()
  }
}

function renderAuthorModalSection(author) {
  if (!author || typeof author !== 'object' || typeof author.name !== 'string' || !author.name.trim()) {
    return ''
  }
  const rows = [
    `<div><strong>${escapeHtml(author.name.trim())}</strong>${author.id ? ` <span class="mono muted small">(${escapeHtml(author.id)})</span>` : ''}</div>`,
  ]
  const urlHref = safeExternalHref(author.url)
  if (urlHref) {
    rows.push(`<div>主页：${renderSafeLinkHtml(urlHref, urlHref)}</div>`)
  }
  const contactHtml = renderContactHtml(author.contact)
  if (contactHtml) {
    rows.push(`<div>联系方式：${contactHtml}</div>`)
  }
  return `
    <div>
      <div class="section-label">作者与支持</div>
      <div class="author-meta-list">${rows.join('')}</div>
    </div>
  `
}

function openDetail(pkg, triggerEl) {
  lastModalTrigger =
    triggerEl instanceof HTMLElement
      ? triggerEl
      : document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
  const isComingSoon = pkg.display.comingSoon === true
  const showcase = isPrivateShowcase(pkg)
  const versions = Array.isArray(pkg.versions) ? pkg.versions : []
  const latestVer = versions.find((v) => v.version === pkg.latest) || versions[0]
  const summary = latestVer?.summary || pkg.summary

  modalBadgeEl.className = `badge accent-${safeAccent(pkg.display.accent)}`
  modalBadgeEl.textContent = pkg.display.shortBadge
  modalNameEl.textContent = pkg.display.name
  modalSubEl.textContent = isComingSoon
    ? `${pkg.id} · 敬请期待`
    : showcase
      ? `${pkg.id}@${pkg.latest} · 私有橱窗（需配置私有订阅源）`
      : `${pkg.id}@${pkg.latest}${latestVer?.minAppVersion ? ` · 需 Ginko ≥ ${latestVer.minAppVersion}` : ''}`

  if (isComingSoon) {
    if (modalFooterHintEl) modalFooterHintEl.textContent = '该插件正在筹备中，敬请期待'
    modalInstallLinkEl.removeAttribute('href')
    modalInstallLinkEl.removeAttribute('target')
    modalInstallLinkEl.removeAttribute('rel')
    modalInstallLinkEl.textContent = '敬请期待'
    modalInstallLinkEl.className = 'btn btn-disabled'
    modalInstallLinkEl.setAttribute('aria-disabled', 'true')
  } else if (showcase) {
    if (modalFooterHintEl) {
      modalFooterHintEl.textContent = '此插件为私有分发，请在 Ginko 设置中添加对应私有订阅源与凭据后安装'
    }
    const actionHref = resolveShowcaseActionHref(pkg.author)
    if (actionHref) {
      modalInstallLinkEl.href = actionHref
      if (actionHref.startsWith('mailto:')) {
        modalInstallLinkEl.removeAttribute('target')
        modalInstallLinkEl.removeAttribute('rel')
      } else {
        modalInstallLinkEl.setAttribute('target', '_blank')
        modalInstallLinkEl.setAttribute('rel', 'noopener noreferrer')
      }
      modalInstallLinkEl.textContent = '联系作者获取'
      modalInstallLinkEl.className = 'btn'
      modalInstallLinkEl.removeAttribute('aria-disabled')
    } else {
      modalInstallLinkEl.removeAttribute('href')
      modalInstallLinkEl.removeAttribute('target')
      modalInstallLinkEl.removeAttribute('rel')
      modalInstallLinkEl.textContent = '需私有源解锁'
      modalInstallLinkEl.className = 'btn btn-disabled'
      modalInstallLinkEl.setAttribute('aria-disabled', 'true')
    }
  } else {
    if (modalFooterHintEl) modalFooterHintEl.textContent = '点击安装后请在 Ginko 浏览器中核对权限并确认'
    modalInstallLinkEl.href = deepLinkFor(pkg.id, pkg.latest)
    modalInstallLinkEl.removeAttribute('target')
    modalInstallLinkEl.removeAttribute('rel')
    modalInstallLinkEl.textContent = '安装到 Ginko'
    modalInstallLinkEl.className = 'btn btn-primary'
    modalInstallLinkEl.removeAttribute('aria-disabled')
  }

  const originsHtml = (summary?.origins || []).map((o) => `<span class="chip mono">${escapeHtml(o)}</span>`).join('')
  const downloadHostsHtml = (summary?.downloadHosts || [])
    .map((h) => `<span class="chip mono">${escapeHtml(h)}</span>`)
    .join('')
  const portalsHtml = (pkg.display.portals || [])
    .map((p) => `<li><strong>${escapeHtml(p.name)}</strong> — <span class="muted">${escapeHtml(p.desc)}</span></li>`)
    .join('')
  const authorSectionHtml = renderAuthorModalSection(pkg.author)
  const companionNoticeHtml =
    summary?.hasCompanion === true
      ? `
      <div class="showcase-notice" data-companion-warning="true">
        <strong>安全提示：包含本地原生伴生进程</strong>
        <div>该官方签名插件包含本地后台可执行代码，将在当前操作系统用户账号权限下运行并可读写本地文件；浏览器站点访问仍受 Ginko 授权与只读三原语约束。</div>
      </div>
    `
      : ''
  const extendsSectionHtml = summary?.extendsPackage
    ? `
      <div>
        <div class="section-label">扩展目标主包</div>
        <div class="chips"><span class="chip mono">extends: ${escapeHtml(summary.extendsPackage)}</span></div>
      </div>
    `
    : ''
  const nativeRuntimeSectionHtml =
    summary?.hasNativeRuntimes === true
      ? `
      <div>
        <div class="section-label">原生运行时依赖</div>
        <div class="muted">安装时将由宿主代理按当前平台按需下载已签名二进制组件并逐文件校验 SHA-256。</div>
      </div>
    `
      : ''
  const showcaseNoticeHtml = showcase
    ? `
      <div class="showcase-notice">
        <strong>私有橱窗条目（不提供公开直接下载）</strong>
        <div>公开目录仅展示功能介绍与权限范围；获取访问凭据后，可在 Ginko「设置 → 插件商店」中配置私有订阅源解锁安装。</div>
      </div>
    `
    : ''
  const releaseSectionHtml = latestVer
    ? `
      <div>
        <div class="section-label">更新日志（v${escapeHtml(pkg.latest)}）</div>
        <div class="muted">${escapeHtml(latestVer.changelog || '官方签名正式版本')}</div>
      </div>
      <div class="mono muted small">dirSha256: ${escapeHtml(latestVer.dirSha256 || '')}</div>
    `
    : ''

  modalBodyEl.innerHTML = `
    ${showcaseNoticeHtml}
    ${companionNoticeHtml}
    <div>${escapeHtml(pkg.display.description)}</div>
    ${authorSectionHtml}
    ${extendsSectionHtml}
    ${nativeRuntimeSectionHtml}
    <div>
      <div class="section-label">内置工作台入口</div>
      <ul style="margin:0;padding-left:18px">${portalsHtml || '<li class="muted">无</li>'}</ul>
    </div>
    <div>
      <div class="section-label">声明访问的平台站点（origins）</div>
      <div class="chips">${originsHtml || '<span class="muted">无</span>'}</div>
    </div>
    ${
      downloadHostsHtml
        ? `<div><div class="section-label">下载白名单域名（downloadHosts）</div><div class="chips">${downloadHostsHtml}</div></div>`
        : ''
    }
    ${releaseSectionHtml}
  `
  modalEl.classList.remove('hidden')
  modalEl.setAttribute('aria-hidden', 'false')
  modalCloseEl.focus()
}

modalCloseEl.addEventListener('click', closeDetail)
modalEl.addEventListener('click', (event) => {
  if (event.target === modalEl) closeDetail()
})
document.addEventListener('keydown', (event) => {
  if (modalEl.classList.contains('hidden')) return
  if (event.key === 'Escape') {
    event.preventDefault()
    closeDetail()
    return
  }
  if (event.key === 'Tab') {
    const focusables = Array.from(modalEl.querySelectorAll(MODAL_FOCUSABLE_SELECTOR)).filter(
      (el) => el instanceof HTMLElement && el.offsetParent !== null,
    )
    if (focusables.length === 0) {
      event.preventDefault()
      return
    }
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    const active = document.activeElement
    if (event.shiftKey) {
      if (active === first || !modalEl.contains(active)) {
        event.preventDefault()
        last.focus()
      }
    } else if (active === last || !modalEl.contains(active)) {
      event.preventDefault()
      first.focus()
    }
  }
})

searchEl.addEventListener('input', () => {
  searchTerm = searchEl.value
  renderGrid()
})

catTabsEl.addEventListener('click', (event) => {
  const btn = event.target.closest('.cat')
  if (!btn) return
  activeCategory = btn.dataset.cat || 'all'
  for (const el of catTabsEl.querySelectorAll('.cat')) {
    el.classList.toggle('active', el === btn)
  }
  renderGrid()
})

async function loadCatalog() {
  try {
    const resp = await fetch(`${registryBase}/catalog.json`, { headers: { Accept: 'application/json' } })
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
    catalog = await resp.json()
    metaEl.textContent = `共 ${catalog.packages.length} 个官方插件 · seq #${catalog.seq}`
    hideBanner()
    renderGrid()
  } catch (err) {
    metaEl.textContent = '目录不可用'
    showBanner(
      `无法加载官方商店目录（${registryBase}/catalog.json）：${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

void loadCatalog()
