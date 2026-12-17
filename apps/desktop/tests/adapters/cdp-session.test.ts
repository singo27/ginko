/**
 * CDP 会话单测（`cdp-session.ts`）：生命周期、受控原生 UI 守卫、写闸门结清、鼠标与键盘输入。
 *
 * 这里用假 `webContents.debugger` 直接灌 CDP 事件并断言精确派发的 CDP 命令，
 * 覆盖全部分支而不起真实 Electron 窗口。
 */
import type { WebContents } from 'electron'
import { describe, expect, it } from 'vitest'
import { GinkoError } from '@ginko/browser-core'
import { CdpSession } from '../../src/adapters/electron/cdp-session'

type DebuggerMessageListener = (event: unknown, method: string, params: unknown) => void
type DebuggerDetachListener = (event: unknown, reason: string) => void

type FakeOptions = {
  attachError?: Error
  onSendCommand?: (method: string, params: Record<string, unknown>) => Promise<unknown> | unknown
}

function fakeWebContents(options: FakeOptions = {}) {
  const messages: DebuggerMessageListener[] = []
  const detaches: DebuggerDetachListener[] = []
  const commands: Array<{ method: string; params: Record<string, unknown>; sessionId?: string }> = []
  let attachCalls = 0
  let detachCalls = 0
  const debuggerSession = {
    attach: () => {
      attachCalls += 1
      if (options.attachError !== undefined) throw options.attachError
    },
    detach: () => {
      detachCalls += 1
    },
    on: (event: string, listener: DebuggerMessageListener | DebuggerDetachListener) => {
      if (event === 'message') messages.push(listener as DebuggerMessageListener)
      if (event === 'detach') detaches.push(listener as DebuggerDetachListener)
    },
    removeListener: (event: string, listener: DebuggerMessageListener | DebuggerDetachListener) => {
      if (event === 'message') {
        const idx = messages.indexOf(listener as DebuggerMessageListener)
        if (idx >= 0) messages.splice(idx, 1)
      }
      if (event === 'detach') {
        const idx = detaches.indexOf(listener as DebuggerDetachListener)
        if (idx >= 0) detaches.splice(idx, 1)
      }
    },
    sendCommand: async (method: string, params: Record<string, unknown> = {}, sessionId?: string) => {
      commands.push(sessionId !== undefined ? { method, params, sessionId } : { method, params })
      if (options.onSendCommand !== undefined) {
        return await options.onSendCommand(method, params)
      }
      return {}
    },
  }
  return {
    webContents: { debugger: debuggerSession } as unknown as WebContents,
    commands,
    emit: (method: string, params: unknown) => {
      for (const listener of [...messages]) listener({}, method, params)
    },
    emitDetach: (reason: string) => {
      for (const listener of [...detaches]) listener({}, reason)
    },
    listenerCount: () => messages.length,
    detachListenerCount: () => detaches.length,
    getAttachCalls: () => attachCalls,
    getDetachCalls: () => detachCalls,
  }
}

async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

describe('CdpSession 生命周期与附着状态', () => {
  it('attach 幂等，detach 清理监听并释放 debugger，外部 detach 触发 onDetach', async () => {
    const fake = fakeWebContents()
    const detachedReasons: string[] = []
    const session = new CdpSession(fake.webContents, {
      onDetach: (reason) => detachedReasons.push(reason),
    })

    session.attach()
    session.attach()
    expect(session.isAttached).toBe(true)
    expect(fake.getAttachCalls()).toBe(1)
    expect(fake.detachListenerCount()).toBe(1)

    session.enableControlledGuards(() => {})
    expect(fake.listenerCount()).toBe(1)

    await session.detach()
    expect(session.isAttached).toBe(false)
    expect(fake.getDetachCalls()).toBe(1)
    expect(fake.listenerCount()).toBe(0)
    expect(fake.detachListenerCount()).toBe(0)

    // 再次 attach 后模拟外部断开
    session.attach()
    fake.emitDetach('target_closed')
    expect(session.isAttached).toBe(false)
    expect(detachedReasons).toEqual(['target_closed'])
  })

  it('attach 失败或未 attach 发送命令均抛 STAGE_UNAVAILABLE', async () => {
    const failingFake = fakeWebContents({ attachError: new Error('already attached') })
    const failingSession = new CdpSession(failingFake.webContents)
    expect(() => failingSession.attach()).toThrowError(GinkoError)
    try {
      failingSession.attach()
    } catch (error) {
      expect(error).toBeInstanceOf(GinkoError)
      expect((error as GinkoError).code).toBe('STAGE_UNAVAILABLE')
    }

    const unattached = new CdpSession(fakeWebContents().webContents)
    await expect(unattached.hover(10, 20)).rejects.toMatchObject({ code: 'STAGE_UNAVAILABLE' })
  })
})

describe('CdpSession 受控标签原生 UI 守卫', () => {
  it('Page.javascriptDialogOpening 自动按取消 dismiss 并上报 dialog_dismissed', async () => {
    const fake = fakeWebContents()
    const session = new CdpSession(fake.webContents)
    session.attach()

    const events: Array<{ type: string; detail: unknown }> = []
    session.enableControlledGuards((type, detail) => events.push({ type, detail }))
    await flush()

    // 开启守卫时先启用 Page 域并拦截文件选择器
    expect(fake.commands.map((item) => item.method)).toEqual(
      expect.arrayContaining(['Page.enable', 'Page.setInterceptFileChooserDialog']),
    )

    const params = { type: 'alert', message: '单元测试夹具' }
    fake.emit('Page.javascriptDialogOpening', params)
    await flush()

    expect(fake.commands).toContainEqual({
      method: 'Page.handleJavaScriptDialog',
      params: { accept: false },
    })
    expect(events).toEqual([{ type: 'dialog_dismissed', detail: params }])
  })

  it('Page.fileChooserOpened 保持拦截开启并持续上报 file_chooser（防二次绕过）', async () => {
    const fake = fakeWebContents()
    const session = new CdpSession(fake.webContents)
    session.attach()

    const events: Array<{ type: string; detail: unknown }> = []
    session.enableControlledGuards((type, detail) => events.push({ type, detail }))
    await flush()

    const params = { backendNodeId: 7, mode: 'selectSingle' }
    fake.emit('Page.fileChooserOpened', params)
    fake.emit('Page.fileChooserOpened', { backendNodeId: 8, mode: 'selectSingle' })
    await flush()

    expect(fake.commands).not.toContainEqual({
      method: 'Page.setInterceptFileChooserDialog',
      params: { enabled: false },
    })
    expect(events).toHaveLength(2)
  })

  it('beginDrain 期间新到达的 Fetch.requestPaused 立即 failRequest 且全部 settle', async () => {
    const fake = fakeWebContents()
    const session = new CdpSession(fake.webContents)
    session.attach()

    let releaseHandler!: () => void
    await session.enableRequestInterception(
      () =>
        new Promise<'hold'>((resolve) => {
          releaseHandler = () => resolve('hold')
        }),
    )

    fake.emit('Fetch.requestPaused', {
      requestId: 'req-1',
      request: { url: 'https://shop.example/api/write', method: 'POST' },
      resourceType: 'Fetch',
    })
    session.beginDrain()
    fake.emit('Fetch.requestPaused', {
      requestId: 'req-2',
      request: { url: 'https://shop.example/api/write2', method: 'POST' },
      resourceType: 'Fetch',
    })
    releaseHandler()
    const settled = await session.settlePendingWrites(500)
    expect(settled).toBe(true)
    expect(fake.commands).toContainEqual({
      method: 'Fetch.failRequest',
      params: { requestId: 'req-1', errorReason: 'BlockedByClient' },
    })
    expect(fake.commands).toContainEqual({
      method: 'Fetch.failRequest',
      params: { requestId: 'req-2', errorReason: 'BlockedByClient' },
    })
  })

  it('重复开启守卫不重复挂监听', async () => {
    const fake = fakeWebContents()
    const session = new CdpSession(fake.webContents)
    session.attach()

    session.enableControlledGuards(() => {})
    session.enableControlledGuards(() => {})
    await flush()

    expect(fake.listenerCount()).toBe(1)
  })

  it('未 attach 时启用守卫不发送任何 CDP 命令（失败即关闭，不抛到调用方）', async () => {
    const fake = fakeWebContents()
    const session = new CdpSession(fake.webContents)
    session.enableControlledGuards(() => {})
    await flush()

    expect(session.isAttached).toBe(false)
    expect(fake.commands).toEqual([])
  })
})

describe('CdpSession 鼠标输入（hover / click）', () => {
  it('hover 发送精确的 mouseMoved 事件', async () => {
    const fake = fakeWebContents()
    const session = new CdpSession(fake.webContents)
    session.attach()

    await session.hover(120, 240)

    expect(fake.commands).toEqual([
      {
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mouseMoved', x: 120, y: 240, button: 'none', clickCount: 0 },
      },
    ])
  })

  it('click 默认单击发送 mouseMoved + 1 次 mousePressed/mouseReleased', async () => {
    const fake = fakeWebContents()
    const session = new CdpSession(fake.webContents)
    session.attach()

    await session.click(50, 80)

    expect(fake.commands).toEqual([
      {
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mouseMoved', x: 50, y: 80, button: 'none', clickCount: 0 },
      },
      {
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mousePressed', x: 50, y: 80, button: 'left', buttons: 1, clickCount: 1 },
      },
      {
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mouseReleased', x: 50, y: 80, button: 'left', buttons: 0, clickCount: 1 },
      },
    ])
  })

  it('click(x, y, 2) 发送 clickCount=1 再 clickCount=2 的完整双击序列', async () => {
    const fake = fakeWebContents()
    const session = new CdpSession(fake.webContents)
    session.attach()

    await session.click(300, 150, 2)

    expect(fake.commands).toEqual([
      {
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mouseMoved', x: 300, y: 150, button: 'none', clickCount: 0 },
      },
      {
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mousePressed', x: 300, y: 150, button: 'left', buttons: 1, clickCount: 1 },
      },
      {
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mouseReleased', x: 300, y: 150, button: 'left', buttons: 0, clickCount: 1 },
      },
      {
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mousePressed', x: 300, y: 150, button: 'left', buttons: 1, clickCount: 2 },
      },
      {
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mouseReleased', x: 300, y: 150, button: 'left', buttons: 0, clickCount: 2 },
      },
    ])
  })

  it('click 非法 clickCount 抛 INVALID_INPUT 且不发命令', async () => {
    const fake = fakeWebContents()
    const session = new CdpSession(fake.webContents)
    session.attach()

    for (const invalidCount of [0, -1, 1.5, Number.NaN]) {
      await expect(session.click(10, 10, invalidCount)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    }
    expect(fake.commands).toEqual([])
  })
})

describe('CdpSession 键盘输入（press 单键、组合键与非法拦截）', () => {
  it('单键支持既有命名键、导航编辑键与可打印单字符', async () => {
    const cases: Array<{
      input: string
      key: string
      code: string
      vk: number
      text?: string
    }> = [
      { input: 'Enter', key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
      { input: 'Tab', key: 'Tab', code: 'Tab', vk: 9 },
      { input: 'Escape', key: 'Escape', code: 'Escape', vk: 27 },
      { input: 'Backspace', key: 'Backspace', code: 'Backspace', vk: 8 },
      { input: 'ArrowUp', key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
      { input: 'ArrowDown', key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
      { input: 'ArrowLeft', key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
      { input: 'ArrowRight', key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
      { input: 'Space', key: ' ', code: 'Space', vk: 32, text: ' ' },
      { input: 'Delete', key: 'Delete', code: 'Delete', vk: 46 },
      { input: 'Home', key: 'Home', code: 'Home', vk: 36 },
      { input: 'End', key: 'End', code: 'End', vk: 35 },
      { input: 'PageUp', key: 'PageUp', code: 'PageUp', vk: 33 },
      { input: 'PageDown', key: 'PageDown', code: 'PageDown', vk: 34 },
      { input: 'a', key: 'a', code: 'KeyA', vk: 65, text: 'a' },
      { input: 'Z', key: 'Z', code: 'KeyZ', vk: 90, text: 'Z' },
      { input: '0', key: '0', code: 'Digit0', vk: 48, text: '0' },
      { input: '9', key: '9', code: 'Digit9', vk: 57, text: '9' },
      { input: '/', key: '/', code: 'Slash', vk: 191, text: '/' },
      { input: '+', key: '+', code: 'Equal', vk: 187, text: '+' },
    ]

    for (const item of cases) {
      const fake = fakeWebContents()
      const session = new CdpSession(fake.webContents)
      session.attach()

      await session.press(item.input)

      expect(fake.commands).toEqual([
        {
          method: 'Input.dispatchKeyEvent',
          params: {
            type: 'keyDown',
            key: item.key,
            code: item.code,
            windowsVirtualKeyCode: item.vk,
            nativeVirtualKeyCode: item.vk,
            modifiers: 0,
            ...(item.text !== undefined ? { text: item.text } : {}),
          },
        },
        {
          method: 'Input.dispatchKeyEvent',
          params: {
            type: 'keyUp',
            key: item.key,
            code: item.code,
            windowsVirtualKeyCode: item.vk,
            nativeVirtualKeyCode: item.vk,
            modifiers: 0,
          },
        },
      ])
    }
  })

  it('Control+a 按位掩码 modifiers=2 派发且不携带 text', async () => {
    const fake = fakeWebContents()
    const session = new CdpSession(fake.webContents)
    session.attach()

    await session.press('Control+a')

    expect(fake.commands).toEqual([
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyDown',
          key: 'Control',
          code: 'ControlLeft',
          windowsVirtualKeyCode: 17,
          nativeVirtualKeyCode: 17,
          modifiers: 2,
        },
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyDown',
          key: 'a',
          code: 'KeyA',
          windowsVirtualKeyCode: 65,
          nativeVirtualKeyCode: 65,
          modifiers: 2,
        },
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyUp',
          key: 'a',
          code: 'KeyA',
          windowsVirtualKeyCode: 65,
          nativeVirtualKeyCode: 65,
          modifiers: 2,
        },
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyUp',
          key: 'Control',
          code: 'ControlLeft',
          windowsVirtualKeyCode: 17,
          nativeVirtualKeyCode: 17,
          modifiers: 0,
        },
      },
    ])
  })

  it('Meta+a / Shift+Tab / Alt+ArrowLeft 各自计算正确位掩码（4 / 8 / 1）', async () => {
    const fake = fakeWebContents()
    const session = new CdpSession(fake.webContents)
    session.attach()

    await session.press('Meta+a')
    expect(fake.commands).toEqual([
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyDown',
          key: 'Meta',
          code: 'MetaLeft',
          windowsVirtualKeyCode: 91,
          nativeVirtualKeyCode: 91,
          modifiers: 4,
        },
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyDown',
          key: 'a',
          code: 'KeyA',
          windowsVirtualKeyCode: 65,
          nativeVirtualKeyCode: 65,
          modifiers: 4,
          ...(process.platform === 'darwin' ? { commands: ['selectAll'] } : {}),
        },
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyUp',
          key: 'a',
          code: 'KeyA',
          windowsVirtualKeyCode: 65,
          nativeVirtualKeyCode: 65,
          modifiers: 4,
        },
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyUp',
          key: 'Meta',
          code: 'MetaLeft',
          windowsVirtualKeyCode: 91,
          nativeVirtualKeyCode: 91,
          modifiers: 0,
        },
      },
    ])

    fake.commands.length = 0
    await session.press('Shift+Tab')
    expect(fake.commands).toEqual([
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyDown',
          key: 'Shift',
          code: 'ShiftLeft',
          windowsVirtualKeyCode: 16,
          nativeVirtualKeyCode: 16,
          modifiers: 8,
        },
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyDown',
          key: 'Tab',
          code: 'Tab',
          windowsVirtualKeyCode: 9,
          nativeVirtualKeyCode: 9,
          modifiers: 8,
        },
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyUp',
          key: 'Tab',
          code: 'Tab',
          windowsVirtualKeyCode: 9,
          nativeVirtualKeyCode: 9,
          modifiers: 8,
        },
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyUp',
          key: 'Shift',
          code: 'ShiftLeft',
          windowsVirtualKeyCode: 16,
          nativeVirtualKeyCode: 16,
          modifiers: 0,
        },
      },
    ])

    fake.commands.length = 0
    await session.press('Alt+ArrowLeft')
    expect(fake.commands).toEqual([
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyDown',
          key: 'Alt',
          code: 'AltLeft',
          windowsVirtualKeyCode: 18,
          nativeVirtualKeyCode: 18,
          modifiers: 1,
        },
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyDown',
          key: 'ArrowLeft',
          code: 'ArrowLeft',
          windowsVirtualKeyCode: 37,
          nativeVirtualKeyCode: 37,
          modifiers: 1,
        },
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyUp',
          key: 'ArrowLeft',
          code: 'ArrowLeft',
          windowsVirtualKeyCode: 37,
          nativeVirtualKeyCode: 37,
          modifiers: 1,
        },
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyUp',
          key: 'Alt',
          code: 'AltLeft',
          windowsVirtualKeyCode: 18,
          nativeVirtualKeyCode: 18,
          modifiers: 0,
        },
      },
    ])
  })

  it('Control+Shift+z 叠加位掩码（2 → 10）并按 LIFO 逆序释放修饰键', async () => {
    const fake = fakeWebContents()
    const session = new CdpSession(fake.webContents)
    session.attach()

    await session.press('Control+Shift+z')

    expect(fake.commands).toEqual([
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyDown',
          key: 'Control',
          code: 'ControlLeft',
          windowsVirtualKeyCode: 17,
          nativeVirtualKeyCode: 17,
          modifiers: 2,
        },
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyDown',
          key: 'Shift',
          code: 'ShiftLeft',
          windowsVirtualKeyCode: 16,
          nativeVirtualKeyCode: 16,
          modifiers: 10,
        },
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyDown',
          key: 'Z',
          code: 'KeyZ',
          windowsVirtualKeyCode: 90,
          nativeVirtualKeyCode: 90,
          modifiers: 10,
        },
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyUp',
          key: 'Z',
          code: 'KeyZ',
          windowsVirtualKeyCode: 90,
          nativeVirtualKeyCode: 90,
          modifiers: 10,
        },
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyUp',
          key: 'Shift',
          code: 'ShiftLeft',
          windowsVirtualKeyCode: 16,
          nativeVirtualKeyCode: 16,
          modifiers: 2,
        },
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyUp',
          key: 'Control',
          code: 'ControlLeft',
          windowsVirtualKeyCode: 17,
          nativeVirtualKeyCode: 17,
          modifiers: 0,
        },
      },
    ])
  })

  it('Shift+a 生成大写字符 text 且 Control++ 支持字面量加号', async () => {
    const fake = fakeWebContents()
    const session = new CdpSession(fake.webContents)
    session.attach()

    await session.press('Shift+a')
    expect(fake.commands[1]).toEqual({
      method: 'Input.dispatchKeyEvent',
      params: {
        type: 'keyDown',
        key: 'A',
        code: 'KeyA',
        windowsVirtualKeyCode: 65,
        nativeVirtualKeyCode: 65,
        modifiers: 8,
        text: 'A',
      },
    })

    fake.commands.length = 0
    await session.press('Control++')
    expect(fake.commands[1]).toEqual({
      method: 'Input.dispatchKeyEvent',
      params: {
        type: 'keyDown',
        key: '+',
        code: 'Equal',
        windowsVirtualKeyCode: 187,
        nativeVirtualKeyCode: 187,
        modifiers: 2,
      },
    })
  })

  it('组合键主键派发失败时仍按逆序释放已按下的修饰键并向上抛原错', async () => {
    let callIndex = 0
    const fake = fakeWebContents({
      onSendCommand: () => {
        callIndex += 1
        if (callIndex === 2) throw new Error('main key failed')
        return {}
      },
    })
    const session = new CdpSession(fake.webContents)
    session.attach()

    await expect(session.press('Control+a')).rejects.toMatchObject({ code: 'STAGE_UNAVAILABLE' })
    expect(
      fake.commands.map((c) => `${String(c.params.type)}:${String(c.params.key)}:${String(c.params.modifiers)}`),
    ).toEqual(['keyDown:Control:2', 'keyDown:a:2', 'keyUp:Control:0'])
  })

  it('非法或空按键规格全部拒收并抛 INVALID_INPUT，不发送任何 CDP 命令', async () => {
    const fake = fakeWebContents()
    const session = new CdpSession(fake.webContents)
    session.attach()

    const invalidSpecs = [
      '',
      '   ',
      'UnknownKey',
      '中',
      'Control',
      'Control+Shift',
      'Control+',
      '+a',
      'Control++a',
      '++',
      'Control+Control+a',
      'Foo+a',
      'toString+a',
      '__proto__',
    ]

    for (const spec of invalidSpecs) {
      await expect(session.press(spec)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    }
    expect(fake.commands).toEqual([])
  })

  it('跨源 OOPIF flattened 子目标会话解析与按 sessionId 投递鼠标/滚轮输入，detach 时清理监听', async () => {
    const fake = fakeWebContents({
      onSendCommand: (method) => {
        if (method === 'Target.setAutoAttach') {
          fake.emit('Target.attachedToTarget', {
            sessionId: 'sid_oopif_1',
            targetInfo: { targetId: 'tgt_1', type: 'iframe', url: 'http://localhost:4100/panel' },
          })
        }
        return {}
      },
    })
    const session = new CdpSession(fake.webContents)
    session.attach()

    const sid = await session.resolveSubframeSessionId({
      url: 'http://localhost:4100/panel',
      origin: 'http://localhost:4100',
      topFrameRect: { x: 100, y: 80, width: 300, height: 200 },
    })
    expect(sid).toBe('sid_oopif_1')
    await session.click(40, 20, 1, sid)
    await session.scroll(40, 20, 120, sid)

    const dispatched = fake.commands.filter((c) => c.sessionId === 'sid_oopif_1')
    expect(dispatched.filter((c) => c.method === 'Target.setAutoAttach')).toHaveLength(1)
    expect(
      dispatched
        .filter((c) => c.method === 'Input.dispatchMouseEvent')
        .map((c) => `${c.method}:${String(c.params.type)}`),
    ).toEqual([
      'Input.dispatchMouseEvent:mouseMoved',
      'Input.dispatchMouseEvent:mousePressed',
      'Input.dispatchMouseEvent:mouseReleased',
      'Input.dispatchMouseEvent:mouseWheel',
    ])

    await session.detach()
    expect(fake.listenerCount()).toBe(0)
  })

  it('外部 detach 彻底清理全部 debugger 监听并 settle 挂起请求，滚动页多 OOPIF 按视口坐标正确消歧', async () => {
    const fake = fakeWebContents({
      onSendCommand: (method, params) => {
        if (method === 'Target.setAutoAttach') {
          fake.emit('Target.attachedToTarget', {
            sessionId: 'sid_top',
            targetInfo: { targetId: 'tgt_top', type: 'iframe', url: 'https://pay.test/card' },
          })
          fake.emit('Target.attachedToTarget', {
            sessionId: 'sid_scrolled',
            targetInfo: { targetId: 'tgt_scrolled', type: 'iframe', url: 'https://pay.test/card' },
          })
        }
        if (method === 'Page.getLayoutMetrics') {
          return { cssLayoutViewport: { pageX: 0, pageY: 1000 } }
        }
        if (method === 'DOM.getFrameOwner') {
          return { backendNodeId: params.frameId === 'tgt_top' ? 1 : 2 }
        }
        if (method === 'DOM.getBoxModel') {
          // 文档坐标：tgt_top 在 y=100（滚动 1000 后视口 y=-900），tgt_scrolled 在 y=1100（滚动后视口 y=100）
          return { model: { content: params.backendNodeId === 1 ? [50, 100] : [50, 1100] } }
        }
        return {}
      },
    })
    const detachReasons: string[] = []
    const session = new CdpSession(fake.webContents, { onDetach: (reason) => detachReasons.push(reason) })
    session.attach()
    session.enableControlledGuards(() => {})

    const sid = await session.resolveSubframeSessionId({
      url: 'https://pay.test/card',
      origin: 'https://pay.test',
      topFrameRect: { x: 50, y: 100, width: 300, height: 200 },
    })
    expect(sid).toBe('sid_scrolled')

    // 挂起一个写请求后触发外部 detach：所有监听器必须归零且 pendingWrites 立即 settle
    await session.enableRequestInterception(async () => 'hold')
    fake.emit('Fetch.requestPaused', {
      requestId: 'req_hold_1',
      request: { url: 'https://api.test/pay', method: 'POST' },
      resourceType: 'Fetch',
    })
    await Promise.resolve()
    expect(session.pausedRequestCount).toBe(1)

    const settlePromise = session.settlePendingWrites(2_000)
    fake.emitDetach('target_closed')
    expect(await settlePromise).toBe(true)
    expect(detachReasons).toEqual(['target_closed'])
    expect(fake.listenerCount()).toBe(0)
    expect(session.pausedRequestCount).toBe(0)
  })
})
