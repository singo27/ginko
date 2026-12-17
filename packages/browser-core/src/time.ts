/**
 * 时间来源抽象：所有领域逻辑通过注入 `Clock` 取时间，保证单测可确定性复现。
 * 自己的领域代码不得直接调用 `Date.now()`（除默认实现外）。
 */

export interface Clock {
  /** 当前毫秒时间戳（UTC epoch 毫秒）。 */
  now(): number
}

/** 系统时钟（生产环境默认注入）。 */
export const systemClock: Clock = {
  now: () => Date.now(),
}

/** 可手动推进的测试时钟（单测与确定性 E2E 使用）。 */
export class ManualClock implements Clock {
  private current: number

  constructor(startAt: number = 0) {
    this.current = startAt
  }

  now(): number {
    return this.current
  }

  /** 推进指定毫秒（必须为正数）。 */
  advance(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) throw new Error(`ManualClock.advance 非法值: ${ms}`)
    this.current += ms
  }

  /** 直接设置当前时间。 */
  set(ms: number): void {
    this.current = ms
  }
}
