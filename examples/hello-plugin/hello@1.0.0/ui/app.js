;(function () {
  const portalBtn = document.getElementById('portal-btn')
  const portalMenu = document.getElementById('portal-menu')
  const bridgeStatus = document.getElementById('bridge-status')
  const pingBtn = document.getElementById('ping-btn')
  const pingOutput = document.getElementById('ping-output')
  const tabButtons = Array.from(document.querySelectorAll('.hello-tab[data-panel]'))

  let menuOpen = false
  let currentSessionId = ''

  // 为了与测试断言 document.querySelector('[data-testid="package-portal-menu"]') === null 对齐，
  // 关闭态从 DOM 卸载并在打开态重新挂载。
  const menuParent = portalMenu ? portalMenu.parentNode : null
  if (portalMenu && menuParent) {
    menuParent.removeChild(portalMenu)
    portalMenu.hidden = false
  }

  if (portalBtn && portalMenu && menuParent) {
    portalBtn.addEventListener('click', function (event) {
      event.stopPropagation()
      menuOpen = !menuOpen
      if (menuOpen) {
        menuParent.appendChild(portalMenu)
        portalBtn.setAttribute('aria-expanded', 'true')
      } else if (portalMenu.parentNode === menuParent) {
        menuParent.removeChild(portalMenu)
        portalBtn.setAttribute('aria-expanded', 'false')
      }
    })
  }

  document.addEventListener('click', function () {
    if (menuOpen && portalMenu && menuParent && portalMenu.parentNode === menuParent) {
      menuOpen = false
      menuParent.removeChild(portalMenu)
      if (portalBtn) portalBtn.setAttribute('aria-expanded', 'false')
    }
  })

  const bridge = window.ginkoPlugin

  if (portalMenu) {
    portalMenu.addEventListener('click', function (event) {
      const target = event.target && event.target.closest ? event.target.closest('[data-url]') : null
      if (!target) return
      const url = target.getAttribute('data-url')
      if (url && bridge && typeof bridge.invoke === 'function') {
        const payload = currentSessionId
          ? { sessionId: currentSessionId, url: url, activate: true }
          : { url: url, activate: true }
        bridge.invoke('tab_open', payload).catch(function () {})
      }
      if (menuOpen && menuParent && portalMenu.parentNode === menuParent) {
        menuOpen = false
        menuParent.removeChild(portalMenu)
        if (portalBtn) portalBtn.setAttribute('aria-expanded', 'false')
      }
    })
  }

  function applyActivePanel(panelId) {
    for (const btn of tabButtons) {
      const active = btn.getAttribute('data-panel') === panelId
      btn.classList.toggle('is-active', active)
      btn.setAttribute('aria-selected', active ? 'true' : 'false')
    }
  }

  for (const btn of tabButtons) {
    btn.addEventListener('click', function () {
      const panelId = btn.getAttribute('data-panel') || 'overview'
      applyActivePanel(panelId)
    })
  }

  function renderHostState(state) {
    const sessions = Array.isArray(state && state.sessions) ? state.sessions : []
    const count = sessions.length
    if (sessions.length > 0 && typeof sessions[0].id === 'string' && sessions[0].id !== '') {
      currentSessionId = sessions[0].id
    }
    if (bridgeStatus) bridgeStatus.textContent = '宿主窄桥已就绪 · 可见身份数：' + String(count)
    if (state && typeof state.activeRoute === 'string' && state.activeRoute !== '') {
      const hasTab = tabButtons.some(function (btn) {
        return btn.getAttribute('data-panel') === state.activeRoute
      })
      if (hasTab) applyActivePanel(state.activeRoute)
    }
  }

  if (bridge && typeof bridge.getHostState === 'function') {
    bridge
      .getHostState()
      .then(renderHostState)
      .catch(function () {
        if (bridgeStatus) bridgeStatus.textContent = '宿主窄桥连接异常'
      })
    if (typeof bridge.onHostState === 'function') {
      bridge.onHostState(renderHostState)
    }
  } else if (bridgeStatus) {
    bridgeStatus.textContent = '独立预览模式'
  }

  if (pingBtn && pingOutput) {
    pingBtn.addEventListener('click', function () {
      if (!bridge || typeof bridge.invoke !== 'function') {
        pingOutput.textContent = '无宿主窄桥'
        return
      }
      bridge
        .invoke('hello_ping', { message: 'from-ui' })
        .then(function (res) {
          pingOutput.textContent = JSON.stringify(res)
        })
        .catch(function (err) {
          pingOutput.textContent = String(err && err.message ? err.message : err)
        })
    })
  }
})()
