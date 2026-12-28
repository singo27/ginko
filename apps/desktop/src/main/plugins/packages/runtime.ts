/**
 * 平台包组件图运行时（M2 D1 / P1）：把 `GraphResolution.active` 挂成一棵 Cordis 子 fiber。
 *
 * 权威出处：`docs/design/03-packages/packages.md` §10.4、
 * `docs/decisions/05-packages-rpa-and-data.md`。
 *
 * 设计约束：
 * - 一个包 id 只允许一个活跃版本；同版本重复 `start` 幂等，换版本先停旧；
 * - **按包 id 串行** `start` / `stop`：并发重复
 *   start 只会挂一棵 fiber，避免两棵子 fiber / 停包残留；
 * - 每个 active 节点的注册都包在 `ctx.effect` 里，`fiber.dispose()` 逆序撤销；
 * - 启动前校验 active 节点的 endpoint / script / source `provides` 在声明中存在（引用闭包，
 *   只对 active 集合检查：gated 未激活时允许声明暂缺）；
 * - 换版本启动失败时尝试恢复旧版本；恢复也失败则抛原错误（把恢复失败挂到 `cause`），
 *   不留下半套快照；
 * - inactive 节点绝不调用 registrar，但必须进快照（`inactiveNodes[{ componentId, reason }]`）；
 * - 快照同时投影工具派生（`tools` / `inactiveTools` / `toolIssues`）：只在 `loaded.declarations`
 *   存在时派生，且不注册任何能力；没有声明时三字段显式写 `[]`，便于壳层统一读取；
 * - 包内不执行任意 JS：registrar 由宿主提供，P1 可以是占位实现，但 effect 的真实清理由测试断言。
 */
import { FiberState, type Context, type Fiber, type Plugin } from '../../bedrock/api'
import { writeGateRulesFromEndpoints, type WriteGateRule } from '@ginko/control-plane'
import {
  resolveComponentGraph,
  type GraphIssue,
  type GraphResolution,
  type PackageComponent,
  type PlatformPackageManifest,
  type PlatformPackageSnapshot,
} from '@ginko/desktop-contracts'
import type { LoadedPackage } from './loader'
import { buildSnapshot, validateActiveProvidesClosure } from './runtime-graph'

/** 节点注册函数；返回 disposer 时由 `ctx.effect` 在停包时逆序调用。 */
export type PackageNodeRegistrar = (node: PackageComponent) => void | (() => void | Promise<void>)

/** 包快照（投影，不是第二套状态真源）；类型单一真源在 `@ginko/desktop-contracts`。 */
export type PackageSnapshot = PlatformPackageSnapshot

/** `start` 的结果：成功给快照，失败给图问题 / active 引用闭合问题。 */
export type PackageStartResult = { ok: true; snapshot: PackageSnapshot } | { ok: false; issues: readonly GraphIssue[] }

export type PackageRuntimeOptions = {
  /** 节点注册器；缺省为占位 no-op（P1 尚未有真实能力注册）。 */
  registrar?: PackageNodeRegistrar
}

type RunningPackage = {
  loaded: LoadedPackage
  snapshot: PackageSnapshot
  fiber: Fiber
  externalKeys: ReadonlySet<string>
}

/**
 * 把已解析的组件图包装成 Cordis 插件：`apply` 内按 `resolution.active` 的拓扑顺序逐个
 * `ctx.effect(() => registrar(node))`，因此 active 节点按依赖先、依赖者后注册；
 * 未激活节点不会被遍历。
 */
export function createPackagePlugin(
  manifest: PlatformPackageManifest,
  resolution: GraphResolution,
  registrar?: PackageNodeRegistrar,
  writeGateRules: readonly WriteGateRule[] = [],
): Plugin {
  return {
    name: `platform-package:${manifest.id}@${manifest.version}`,
    apply(ctx: Context) {
      if (writeGateRules.length > 0) {
        const writeGateSource = typeof ctx.get === 'function' ? ctx.get('writeGateSource') : undefined
        if (writeGateSource !== undefined) {
          writeGateSource.addRules(writeGateRules)
        }
      }
      for (const node of resolution.active) {
        ctx.effect(() => {
          const dispose = registrar?.(node)
          return dispose ?? (() => undefined)
        })
      }
    },
  }
}

/**
 * 平台包运行时：管理「包 id → 一棵子 fiber + 一份快照」。
 *
 * 构造参数可以是根 `Context`，也可以返回 `Context` 的工厂；测试用 `new Context()`，
 * 宿主用 `() => ctx` 让包 fiber 成为 packages 插件的子 fiber，从而在宿主卸载时自动回收。
 *
 * `start` / `stop` 按包 id 串行：同一 id 的并发调用排队执行，后到者看到前者的最终状态。
 */
export class PackageRuntime {
  private readonly getContext: () => Context
  private readonly registrar: PackageNodeRegistrar | undefined
  private readonly running = new Map<string, RunningPackage>()
  /** 每个包 id 的串行队列尾（已被 settle 吞掉错误，避免一次失败卡死后续调用）。 */
  private readonly queues = new Map<string, Promise<void>>()

  constructor(context: Context | (() => Context), options: PackageRuntimeOptions = {}) {
    this.getContext = typeof context === 'function' ? context : () => context
    this.registrar = options.registrar
  }

  /**
   * 启动一个包版本（按包 id 串行）。
   *
   * - 同 id 同 version + hash：幂等返回现有快照，不重复注册；
   * - 同 id 不同 version / hash：先停旧再起新；失败时尝试恢复旧版本，仍失败抛原错误；
   * - 解析失败（required 缺依赖、环、悬空等）或 active provides 引用闭合失败：
   *   返回 `{ ok: false, issues }`，不建 fiber；
   * - 子 fiber 启动抛错：dispose 已注册的 effect 后重新抛出，不写 snapshot。
   */
  async start(
    loaded: LoadedPackage,
    externalKeys: ReadonlySet<string> = new Set<string>(),
  ): Promise<PackageStartResult> {
    return this.enqueue(loaded.manifest.id, () => this.startUnlocked(loaded, externalKeys))
  }

  /** 停止一个包 id 的活跃版本；不存在时幂等返回（按包 id 串行）。 */
  async stop(id: string): Promise<void> {
    await this.enqueue(id, () => this.stopUnlocked(id))
  }

  /** 当前活跃包快照，按启动顺序返回。 */
  snapshot(): readonly PackageSnapshot[] {
    return [...this.running.values()].map((running) => running.snapshot)
  }

  /** 按包 id 读取当前已通过 I24 校验并处于运行态的包实体（供声明式三原语查白名单）。 */
  getRunning(id: string): LoadedPackage | undefined {
    return this.running.get(id)?.loaded
  }

  /**
   * 串行执行同一包 id 的操作：前一个 settle（成功或失败）后才会开始下一个。
   *
   * 队列尾只保留 settle 后的 Promise，避免调用方未处理的 rejection 泄漏；真正结果由 `work()`
   * 的返回值返回给各自调用方。
   */
  private enqueue<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(id) ?? Promise.resolve()
    const run = previous.then(work, work)
    const tail = run.then(
      () => undefined,
      () => undefined,
    )
    this.queues.set(id, tail)
    void tail.then(() => {
      if (this.queues.get(id) === tail) this.queues.delete(id)
    })
    return run
  }

  private async startUnlocked(loaded: LoadedPackage, externalKeys: ReadonlySet<string>): Promise<PackageStartResult> {
    const { manifest } = loaded
    const existing = this.running.get(manifest.id)
    if (
      existing !== undefined &&
      existing.loaded.manifest.version === manifest.version &&
      existing.loaded.hash === loaded.hash &&
      sameKeySet(existing.externalKeys, externalKeys)
    ) {
      return { ok: true, snapshot: existing.snapshot }
    }

    // 先解析新图并做 active provides 引用闭合，再动旧版本：新图不可用时旧版本保持运行。
    const resolution = resolveComponentGraph(manifest, externalKeys)
    if (resolution.issues.length > 0) {
      return { ok: false, issues: resolution.issues }
    }
    const closureIssues = validateActiveProvidesClosure(loaded, resolution)
    if (closureIssues.length > 0) {
      return { ok: false, issues: closureIssues }
    }

    if (existing === undefined) {
      const mounted = await this.mountPackage(loaded, resolution, externalKeys)
      this.running.set(manifest.id, mounted)
      return { ok: true, snapshot: mounted.snapshot }
    }

    // 换版本：先停旧再挂新。挂新失败时尝试恢复旧版本（不写半套快照）。
    await this.stopUnlocked(manifest.id)
    try {
      const mounted = await this.mountPackage(loaded, resolution, externalKeys)
      this.running.set(manifest.id, mounted)
      return { ok: true, snapshot: mounted.snapshot }
    } catch (error) {
      const restoreError = await this.restorePackage(existing)
      attachRestoreFailure(error, restoreError)
      throw error
    }
  }

  /** 停一个包 id 的活跃版本；已是停止态时幂等。 */
  private async stopUnlocked(id: string): Promise<void> {
    const running = this.running.get(id)
    if (running === undefined) return
    // 先移出注册面与快照，再等待 effect 逆序撤销；即使 dispose 慢，也不再报告 active。
    this.running.delete(id)
    await running.fiber.dispose()
  }

  /** 挂载一棵子 fiber；失败时回滚已注册 effect 并抛出，不写 running。 */
  private async mountPackage(
    loaded: LoadedPackage,
    resolution: GraphResolution,
    externalKeys: ReadonlySet<string>,
  ): Promise<RunningPackage> {
    const writeGateRules =
      loaded.declarations !== undefined
        ? writeGateRulesFromEndpoints(loaded.manifest.id, loaded.declarations.endpoints)
        : []
    const plugin = createPackagePlugin(loaded.manifest, resolution, this.registrar, writeGateRules)
    const fiber = this.getContext().plugin(plugin)
    try {
      await fiber.await()
    } catch (error) {
      await fiber.dispose().catch(() => undefined)
      throw error
    }

    if (fiber.state !== FiberState.ACTIVE) {
      await fiber.dispose().catch(() => undefined)
      throw new Error(
        `平台包 ${loaded.manifest.id}@${loaded.manifest.version} 子 fiber 未进入 ACTIVE（状态 ${fiber.state}）`,
      )
    }

    return {
      loaded,
      snapshot: buildSnapshot(loaded, resolution),
      fiber,
      externalKeys: new Set(externalKeys),
    }
  }

  /** 尝试把因换版本失败而被停掉的旧版本重新挂起来；返回恢复失败原因（成功返回 undefined）。 */
  private async restorePackage(previous: RunningPackage): Promise<unknown | undefined> {
    try {
      const resolution = resolveComponentGraph(previous.loaded.manifest, previous.externalKeys)
      if (resolution.issues.length > 0) {
        return new Error('旧版本组件图无法重新解析')
      }
      const closureIssues = validateActiveProvidesClosure(previous.loaded, resolution)
      if (closureIssues.length > 0) {
        return new Error('旧版本 active provides 引用闭合失败')
      }
      const mounted = await this.mountPackage(previous.loaded, resolution, previous.externalKeys)
      this.running.set(previous.loaded.manifest.id, mounted)
      return undefined
    } catch (error) {
      return error
    }
  }
}

/** 把恢复失败原因挂到被抛出的原错误上（不改变主错误标识，便于诊断「旧版本也没恢复」）。 */
function attachRestoreFailure(error: unknown, restoreError: unknown): void {
  if (restoreError === undefined || !(error instanceof Error)) return
  const target = error as { cause?: unknown }
  if (target.cause !== undefined) return
  try {
    target.cause = restoreError
  } catch {
    // 只读 cause 等极端情况下保留原错误为主因，不额外抛错。
  }
}

function sameKeySet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false
  for (const key of left) {
    if (!right.has(key)) return false
  }
  return true
}
