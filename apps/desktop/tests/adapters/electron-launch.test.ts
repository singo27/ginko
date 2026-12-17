import { describe, expect, it } from 'vitest'
import {
  assertAllowedElectronFlag,
  buildElectronSpawnSpec,
  resolvePlatformElectronFlags,
  sanitizeElectronEnv,
  splitCliArgs,
} from '../../scripts/electron-launch.mjs'

describe('electron-launch 启动参数与环境组装', () => {
  it('sanitizeElectronEnv 剥离 ELECTRON_RUN_AS_NODE 并合并覆盖项', () => {
    const raw: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      ELECTRON_RUN_AS_NODE: '1',
      GINKO_USER_DATA_DIR: '/tmp/a',
    }
    const clean = sanitizeElectronEnv(raw, { GINKO_BENCH: '1' })
    expect('ELECTRON_RUN_AS_NODE' in clean).toBe(false)
    expect(clean.PATH).toBe('/usr/bin')
    expect(clean.GINKO_BENCH).toBe('1')
    expect(raw.ELECTRON_RUN_AS_NODE).toBe('1')
  })

  it('splitCliArgs 将前置 --* 旗标与应用参数按 -- 分隔切开', () => {
    const split = splitCliArgs(['--ozone-platform=x11', '--disable-gpu', 'open-profile', '--', '--app-only-flag'])
    expect(split.electronFlags).toEqual(['--ozone-platform=x11', '--disable-gpu'])
    expect(split.appArgs).toEqual(['open-profile', '--app-only-flag'])
  })

  it('Linux Wayland 会话默认前置 --use-angle=opengl 并排在 appPath 之前', () => {
    const spec = buildElectronSpawnSpec({
      appPath: '/repo/apps/desktop',
      platform: 'linux',
      env: { XDG_SESSION_TYPE: 'wayland' },
      rawArgv: ['--enable-logging', '--', '--profile=shop-a'],
    })
    expect(spec.args).toEqual(['--use-angle=opengl', '--enable-logging', '/repo/apps/desktop', '--profile=shop-a'])
  })

  it('GINKO_OZONE_PLATFORM 或 ELECTRON_OZONE_PLATFORM_HINT=x11 转为 --ozone-platform=x11 且不加 Wayland ANGLE 默认', () => {
    const byGinkoEnv = buildElectronSpawnSpec({
      appPath: '/repo/apps/desktop',
      platform: 'linux',
      env: { XDG_SESSION_TYPE: 'wayland', GINKO_OZONE_PLATFORM: 'x11' },
    })
    expect(byGinkoEnv.args).toEqual(['--ozone-platform=x11', '/repo/apps/desktop'])

    const byElectronHint = buildElectronSpawnSpec({
      appPath: '/repo/apps/desktop',
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0', ELECTRON_OZONE_PLATFORM_HINT: 'x11' },
    })
    expect(byElectronHint.args).toEqual(['--ozone-platform=x11', '/repo/apps/desktop'])
  })

  it('用户显式传入 --ozone-platform 或 GPU 后端旗标时不覆盖用户选择', () => {
    expect(
      resolvePlatformElectronFlags({
        platform: 'linux',
        env: { XDG_SESSION_TYPE: 'wayland', GINKO_OZONE_PLATFORM: 'x11' },
        userFlags: ['--ozone-platform=wayland', '--use-angle=vulkan'],
      }),
    ).toEqual([])

    expect(
      resolvePlatformElectronFlags({
        platform: 'linux',
        env: { XDG_SESSION_TYPE: 'wayland' },
        userFlags: ['--disable-gpu'],
      }),
    ).toEqual([])
  })

  it('headless 模式注入 Chromium --headless（不注入会 SIGSEGV 的 --ozone-platform=headless），macOS/Windows 不注入 Linux 旗标', () => {
    const headlessSpec = buildElectronSpawnSpec({
      appPath: '/repo/apps/desktop',
      platform: 'linux',
      env: { XDG_SESSION_TYPE: 'wayland' },
      headless: true,
    })
    expect(headlessSpec.args).toEqual(['--headless', '/repo/apps/desktop'])

    const macSpec = buildElectronSpawnSpec({
      appPath: '/repo/apps/desktop',
      platform: 'darwin',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
    })
    expect(macSpec.args).toEqual(['/repo/apps/desktop'])
  })

  it('拦截违反安全不变量 I12 / S5 的高危 Chromium 旗标', () => {
    expect(() => assertAllowedElectronFlag('--remote-debugging-port=9222')).toThrow(/I12\/S5/)
    expect(() => assertAllowedElectronFlag('--remote-debugging-pipe')).toThrow(/I12\/S5/)
    expect(() => assertAllowedElectronFlag('--disable-web-security')).toThrow(/I12\/S5/)
    expect(() => assertAllowedElectronFlag('--ignore-certificate-errors')).toThrow(/I12\/S5/)
    expect(() => assertAllowedElectronFlag('--gpu-launcher=/bin/sh')).toThrow(/I12\/S5/)
  })
})
