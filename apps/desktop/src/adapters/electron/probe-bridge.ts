/**
 * 探针桥门面：协调 `probe-transport`、`probe-snapshot-cache`、`probe-oopif-mask` 与 `probe-wait`（决策 0058 / 0059）。
 */
import type { WebContents } from 'electron'
import type {
  ProbeFindTextResult,
  ProbeReadResult,
  ProbeResolveResult,
  ProbeSensitiveRects,
  ProbeSnapshot,
  ProbeWaitCheckResult,
} from '@ginko/desktop-contracts'
import {
  checkProbeDiscardSafe,
  collectSensitiveRects,
  findProbeText,
  resolveProbeRef,
  selectProbeOption,
  verifyProbeValue,
  type ProbeResolveOptions,
} from './probe-oopif-mask'
import { ProbeSnapshotCache } from './probe-snapshot-cache'
import { ProbeTransport, type ProbeTransportOptions } from './probe-transport'
import { runProbeWaitCheck } from './probe-wait'

export type { ProbeResolveOptions }
export type ProbeBridgeOptions = ProbeTransportOptions

export class ProbeBridge {
  private readonly transport: ProbeTransport
  private readonly snapshotCache: ProbeSnapshotCache

  constructor(options: ProbeBridgeOptions) {
    this.transport = new ProbeTransport(options)
    this.snapshotCache = new ProbeSnapshotCache(this.transport)
  }

  snapshot(
    webContents: WebContents,
    options?: {
      maxNodes?: number
      maxChars?: number
      mode?: 'interactive' | 'full'
      rootRef?: string
      maxDepth?: number
      sinceSnapshotId?: string
    },
  ): Promise<ProbeSnapshot> {
    return this.snapshotCache.snapshot(webContents, options)
  }

  read(webContents: WebContents, options?: { mode?: 'text' | 'outline'; maxChars?: number }): Promise<ProbeReadResult> {
    return this.snapshotCache.read(webContents, options)
  }

  setControlled(webContents: WebContents, controlled: boolean): Promise<void> {
    return this.transport.setControlled(webContents, controlled)
  }

  sensitiveRects(webContents: WebContents): Promise<ProbeSensitiveRects> {
    return collectSensitiveRects(this.transport, webContents)
  }

  resolve(webContents: WebContents, ref: string, options?: boolean | ProbeResolveOptions): Promise<ProbeResolveResult> {
    return resolveProbeRef(this.transport, webContents, ref, options)
  }

  findText(webContents: WebContents, query: string): Promise<ProbeFindTextResult> {
    return findProbeText(this.transport, webContents, query)
  }

  waitCheck(
    webContents: WebContents,
    input: {
      text?: string
      textGone?: string
      selector?: string
      selectorGone?: string
      refGone?: string
    },
    options?: { timeoutMs?: number; observeMs?: number },
  ): Promise<ProbeWaitCheckResult> {
    return runProbeWaitCheck(this.transport, webContents, input, options)
  }

  verifyValue(webContents: WebContents, ref: string, expected: string): Promise<ProbeWaitCheckResult> {
    return verifyProbeValue(this.transport, webContents, ref, expected)
  }

  selectOption(webContents: WebContents, ref: string, value: string): Promise<ProbeWaitCheckResult> {
    return selectProbeOption(this.transport, webContents, ref, value)
  }

  checkDiscardSafe(webContents: WebContents): Promise<boolean> {
    return checkProbeDiscardSafe(this.transport, webContents)
  }

  ping(webContents: WebContents): Promise<string> {
    return this.transport.ping(webContents)
  }

  dispose(): void {
    this.snapshotCache.dispose()
    this.transport.dispose()
  }
}
