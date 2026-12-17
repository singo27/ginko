const SVG_NS = 'http://www.w3.org/2000/svg'

function createCheckIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('class', 'engine-option-check')
  svg.setAttribute('width', '13')
  svg.setAttribute('height', '13')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2.2')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  const poly = document.createElementNS(SVG_NS, 'polyline')
  poly.setAttribute('points', '20 6 9 17 4 12')
  svg.append(poly)
  return svg
}

/**
 * 内置新标签起始页前端脚本（运行在零特权普通网页世界）。
 * 职责：银杏扇展首屏/点击动画控制、自定义搜索引擎选择器、搜索提交与同源 CSRF 偏好写回。
 */
function initStartPage(): void {
  const form = document.getElementById('search-form')
  const picker = document.getElementById('engine-picker')
  const select = document.getElementById('search-engine')
  const trigger = document.getElementById('engine-trigger')
  const triggerLabel = trigger?.querySelector('.engine-trigger-label') ?? null
  const menu = document.getElementById('engine-menu')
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

  const syncEngineUi = (): void => {
    const selected = select.selectedOptions[0]
    const label = readLabel(selected)
    if (triggerLabel instanceof HTMLElement && label !== '') {
      triggerLabel.textContent = label
    }
    input.placeholder = label === '' || select.value === 'custom' ? '在搜索引擎中搜索…' : `在 ${label} 中搜索…`
    if (menu instanceof HTMLElement) {
      for (const item of menu.querySelectorAll<HTMLButtonElement>('.engine-option')) {
        item.setAttribute('aria-selected', item.dataset.value === select.value ? 'true' : 'false')
      }
    }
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

  if (picker instanceof HTMLElement && trigger instanceof HTMLButtonElement && menu instanceof HTMLElement) {
    let optionButtons: HTMLButtonElement[] = []
    let activeIndex = -1
    let isOpen = false

    const setActiveIndex = (nextIndex: number, focusOption = false): void => {
      if (optionButtons.length === 0) {
        activeIndex = -1
        return
      }
      const normalized = ((nextIndex % optionButtons.length) + optionButtons.length) % optionButtons.length
      activeIndex = normalized
      optionButtons.forEach((btn, idx) => {
        btn.classList.toggle('is-active', idx === normalized)
      })
      if (focusOption) {
        optionButtons[normalized]?.focus({ preventScroll: true })
      }
    }

    const closeMenu = (restoreTriggerFocus = false): void => {
      if (!isOpen) return
      isOpen = false
      menu.hidden = true
      trigger.setAttribute('aria-expanded', 'false')
      activeIndex = -1
      for (const btn of optionButtons) btn.classList.remove('is-active')
      if (restoreTriggerFocus) {
        trigger.focus()
      }
    }

    const commitEngine = (nextValue: string): void => {
      const changed = select.value !== nextValue
      if (changed) {
        select.value = nextValue
        for (const opt of select.options) {
          opt.selected = opt.value === nextValue
        }
      }
      closeMenu(false)
      syncEngineUi()
      input.focus()
      if (changed) {
        persistEngineChange()
      }
    }

    const buildMenu = (): void => {
      menu.replaceChildren()
      optionButtons = Array.from(select.options).map((option, index) => {
        const label = readLabel(option)
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'engine-option'
        btn.setAttribute('role', 'option')
        btn.setAttribute('aria-selected', option.value === select.value ? 'true' : 'false')
        btn.dataset.value = option.value
        const span = document.createElement('span')
        span.className = 'engine-option-label'
        span.textContent = label
        btn.append(span, createCheckIcon())
        btn.addEventListener('pointerenter', () => {
          setActiveIndex(index, false)
        })
        btn.addEventListener('click', () => {
          commitEngine(option.value)
        })
        return btn
      })
      menu.append(...optionButtons)
    }

    const openMenu = (preferredIndex?: number): void => {
      if (optionButtons.length === 0) return
      isOpen = true
      menu.hidden = false
      trigger.setAttribute('aria-expanded', 'true')
      const selectedIndex = optionButtons.findIndex((btn) => btn.dataset.value === select.value)
      const targetIndex = preferredIndex ?? (selectedIndex >= 0 ? selectedIndex : 0)
      setActiveIndex(targetIndex, true)
    }

    buildMenu()

    trigger.addEventListener('click', () => {
      if (isOpen) {
        closeMenu(false)
      } else {
        openMenu()
      }
    })

    trigger.addEventListener('keydown', (event: KeyboardEvent) => {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        openMenu()
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        openMenu(optionButtons.length - 1)
      }
    })

    menu.addEventListener('keydown', (event: KeyboardEvent) => {
      if (!isOpen) return
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setActiveIndex(activeIndex + 1, true)
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        setActiveIndex(activeIndex - 1, true)
      } else if (event.key === 'Home') {
        event.preventDefault()
        setActiveIndex(0, true)
      } else if (event.key === 'End') {
        event.preventDefault()
        setActiveIndex(optionButtons.length - 1, true)
      } else if (event.key === 'Escape') {
        event.preventDefault()
        closeMenu(true)
      } else if (event.key === 'Tab') {
        closeMenu(false)
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        const activeBtn = activeIndex >= 0 ? optionButtons[activeIndex] : undefined
        const value = activeBtn?.dataset.value
        if (value !== undefined) {
          commitEngine(value)
        }
      }
    })

    document.addEventListener('pointerdown', (event: PointerEvent) => {
      if (!isOpen) return
      if (event.target instanceof Node && !picker.contains(event.target)) {
        closeMenu(false)
      }
    })

    window.addEventListener('blur', () => {
      closeMenu(false)
    })
  }

  select.addEventListener('change', () => {
    syncEngineUi()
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

  syncEngineUi()
}

initStartPage()
export {}
