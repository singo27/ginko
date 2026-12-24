/**
 * Ginko 官方静态网页版插件商店（纯前端零特权桥，只读消费静态 catalog.json）。
 *
 * 安装按钮仅触发 `ginko://pkg/install?id=<id>&version=<ver>`，由本地 Ginko 主进程
 * 独立从内置官方源拉取、校验 Ed25519 签名并弹出原生权限确认弹窗（decisions/0064）。
 */
const params = new URLSearchParams(window.location.search)
const registryBase = (params.get('registry') || window.GINKO_REGISTRY_BASE || './v1').replace(/\/+$/, '')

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
      pkg.display.description.toLowerCase().includes(q)
    )
  })

  if (items.length === 0) {
    gridEl.innerHTML = '<div class="muted">没有找到匹配的官方插件。</div>'
    return
  }

  gridEl.innerHTML = items
    .map((pkg) => {
      const isComingSoon = pkg.display.comingSoon === true
      const portals = (pkg.display.portals || [])
        .map((p) => `<span class="chip">${escapeHtml(p.name)}</span>`)
        .join('')
      const installHref = deepLinkFor(pkg.id, pkg.latest)
      const versionTag = isComingSoon ? '' : `<span class="ver-tag">v${escapeHtml(pkg.latest)}</span>`
      const primaryAction = isComingSoon
        ? '<button type="button" class="btn" disabled>敬请期待</button>'
        : `<a class="btn btn-primary" href="${escapeHtml(installHref)}">安装到 Ginko</a>`
      return `
        <article class="card">
          <div class="card-head">
            <span class="badge accent-${escapeHtml(pkg.display.accent)}">${escapeHtml(pkg.display.shortBadge)}</span>
            <div>
              <div class="card-title">
                <span>${escapeHtml(pkg.display.name)}</span>
                ${versionTag}
              </div>
              <div class="mono muted small">${escapeHtml(pkg.id)}</div>
            </div>
          </div>
          <p class="card-desc">${escapeHtml(pkg.display.description)}</p>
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

function openDetail(pkg, triggerEl) {
  lastModalTrigger =
    triggerEl instanceof HTMLElement
      ? triggerEl
      : document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
  const isComingSoon = pkg.display.comingSoon === true
  const latestVer = pkg.versions.find((v) => v.version === pkg.latest) || pkg.versions[0]
  modalBadgeEl.className = `badge accent-${pkg.display.accent}`
  modalBadgeEl.textContent = pkg.display.shortBadge
  modalNameEl.textContent = pkg.display.name
  modalSubEl.textContent = isComingSoon
    ? `${pkg.id} · 敬请期待`
    : `${pkg.id}@${pkg.latest}${latestVer?.minAppVersion ? ` · 需 Ginko ≥ ${latestVer.minAppVersion}` : ''}`
  if (isComingSoon) {
    modalInstallLinkEl.removeAttribute('href')
    modalInstallLinkEl.textContent = '敬请期待'
    modalInstallLinkEl.className = 'btn btn-disabled'
    modalInstallLinkEl.setAttribute('aria-disabled', 'true')
  } else {
    modalInstallLinkEl.href = deepLinkFor(pkg.id, pkg.latest)
    modalInstallLinkEl.textContent = '安装到 Ginko'
    modalInstallLinkEl.className = 'btn btn-primary'
    modalInstallLinkEl.removeAttribute('aria-disabled')
  }

  const originsHtml = (latestVer?.summary?.origins || [])
    .map((o) => `<span class="chip mono">${escapeHtml(o)}</span>`)
    .join('')
  const permsHtml = (latestVer?.summary?.permissions || [])
    .map((p) => `<span class="chip mono">${escapeHtml(p)}</span>`)
    .join('')
  const portalsHtml = (pkg.display.portals || [])
    .map((p) => `<li><strong>${escapeHtml(p.name)}</strong> — <span class="muted">${escapeHtml(p.desc)}</span></li>`)
    .join('')

  modalBodyEl.innerHTML = `
    <div>${escapeHtml(pkg.display.description)}</div>
    <div>
      <div class="section-label">内置工作台入口</div>
      <ul style="margin:0;padding-left:18px">${portalsHtml || '<li class="muted">无</li>'}</ul>
    </div>
    <div>
      <div class="section-label">声明访问的平台站点（origins）</div>
      <div class="chips">${originsHtml || '<span class="muted">无</span>'}</div>
    </div>
    <div>
      <div class="section-label">页外驱动器权限</div>
      <div class="chips">${permsHtml || '<span class="muted">无额外驱动器权限</span>'}</div>
    </div>
    <div>
      <div class="section-label">更新日志（v${escapeHtml(pkg.latest)}）</div>
      <div class="muted">${escapeHtml(latestVer?.changelog || '官方签名正式版本')}</div>
    </div>
    <div class="mono muted small">dirSha256: ${escapeHtml(latestVer?.dirSha256 || '')}</div>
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
    showBanner(`无法加载官方商店目录（${registryBase}/catalog.json）：${err instanceof Error ? err.message : String(err)}`)
  }
}

void loadCatalog()
