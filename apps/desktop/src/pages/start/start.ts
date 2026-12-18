/**
 * 内置新标签起始页前端脚本（运行在零特权普通网页世界）。
 * 职责：银杏扇展首屏/点击动画控制、原生 Customizable `<select>` 占位词联动、搜索提交与同源 CSRF 偏好写回。
 */
function initStartPage(): void {
  const form = document.getElementById('search-form')
  const select = document.getElementById('search-engine')
  const input = document.getElementById('search-input')
  const emblem = document.getElementById('brand-emblem')
  const reducedMotion =
    typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null
  const prefersReduced = (): boolean => Boolean(reducedMotion && reducedMotion.matches)

  if (emblem instanceof HTMLButtonElement) {
    let introTimer = 0
    let introPlayed = false
    const playAnimation = (): void => {
      if (introTimer !== 0) {
        window.clearTimeout(introTimer)
        introTimer = 0
      }
      if (prefersReduced()) {
        emblem.classList.remove('is-pending-intro', 'is-animating')
        return
      }
      emblem.classList.remove('is-pending-intro', 'is-animating')
      void emblem.getBoundingClientRect()
      emblem.classList.add('is-animating')
    }
    emblem.addEventListener('animationend', (event: AnimationEvent) => {
      if (event.target instanceof Element && event.target.classList.contains('emblem-main')) {
        emblem.classList.remove('is-animating')
      }
    })
    emblem.addEventListener('click', (event: MouseEvent) => {
      playAnimation()
      if (event.detail > 0 && input instanceof HTMLInputElement) {
        input.focus()
      }
    })
    if (emblem.dataset.autoAnimate === '1') {
      const isViewportReady = (): boolean =>
        document.visibilityState === 'visible' && window.innerWidth > 0 && window.innerHeight > 0
      const tryStartIntro = (): void => {
        if (introPlayed) return
        if (prefersReduced()) {
          introPlayed = true
          emblem.classList.remove('is-pending-intro')
          return
        }
        if (!isViewportReady()) return
        introPlayed = true
        document.removeEventListener('visibilitychange', tryStartIntro)
        window.removeEventListener('resize', tryStartIntro)
        window.requestAnimationFrame(() => {
          introTimer = window.setTimeout(() => {
            introTimer = 0
            playAnimation()
          }, 60)
        })
      }
      document.addEventListener('visibilitychange', tryStartIntro)
      window.addEventListener('resize', tryStartIntro)
      tryStartIntro()
      window.setTimeout(() => {
        if (!introPlayed && introTimer === 0) {
          introPlayed = true
          document.removeEventListener('visibilitychange', tryStartIntro)
          window.removeEventListener('resize', tryStartIntro)
          emblem.classList.remove('is-pending-intro')
        }
      }, 2400)
    }
  }

  if (
    !(form instanceof HTMLFormElement) ||
    !(select instanceof HTMLSelectElement) ||
    !(input instanceof HTMLInputElement)
  ) {
    return
  }

  const session = form.dataset.session ?? ''
  const token = form.dataset.token ?? ''
  const readLabel = (option: HTMLOptionElement | undefined): string =>
    option ? (option.dataset.label ?? option.textContent ?? '').trim() : ''

  const syncEnginePlaceholder = (): void => {
    const selected = select.selectedOptions[0]
    const label = readLabel(selected)
    input.placeholder = label === '' || select.value === 'custom' ? '在搜索引擎中搜索…' : `在 ${label} 中搜索…`
  }

  const persistEngineChange = (): void => {
    if (select.value === 'custom' || session === 'preview') return
    void fetch('/search-engine', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-ginko-start-token': token,
      },
      body: JSON.stringify({ session, engine: select.value }),
      keepalive: true,
    }).catch(() => {})
  }

  select.addEventListener('change', () => {
    syncEnginePlaceholder()
    input.focus()
    persistEngineChange()
  })

  form.addEventListener('submit', (event: SubmitEvent) => {
    event.preventDefault()
    const query = input.value.trim()
    if (query === '') {
      input.focus()
      return
    }
    // 不用原生 form 跳转：CSP `form-action 'self'` 在 Chromium 会连带着拦截
    // `/search` 302 到搜索引擎 https 页，Enter / 提交按钮因此看起来像没反应。
    const params = new URLSearchParams({
      session,
      engine: select.value,
      q: query,
    })
    window.location.assign(`/search?${params.toString()}`)
  })

  syncEnginePlaceholder()
}

initStartPage()
export {}
