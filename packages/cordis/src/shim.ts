/**
 * Inlined helpers from `cosmokit` (MIT, Copyright (c) 2020-present Shigma)
 * and `@standard-schema/spec` (MIT, Copyright (c) 2024 Colin McDonnell, Fabian Hiller, David Blass)
 * actually used by Cordis 4.x. Runtime of `defineProperty` / `isNullable` /
 * `hyphenate` matches upstream cosmokit; `StandardSchemaV1` is types only.
 */

/** String/symbol keyed dictionary type. */
export type Dict<T = any, K extends string | symbol = string> = { [key in K]: T }
/** Wrap a value in `Promise`, preserving the resolved type of existing promises. */
export type Promisify<T> = Promise<T extends Promise<infer S> ? S : T>
/** Accept a value or promise unless the value type is already promise-like. */
export type Awaitable<T> = [T] extends [Promise<unknown>] ? T : T | Promise<T>
/** Recursively readonly data returned by a volatile config reference. */
export type VolatileSnapshot<T> = T extends object ? { readonly [K in keyof T]: VolatileSnapshot<T[K]> } : T
/** A stable reference; keep the reference, or capture its value for one operation only. */
export interface Volatile<T> {
  get(): VolatileSnapshot<T>
}

/** Return true when a value is `null` or `undefined`. */
export function isNullable(value: any): value is null | undefined | void {
  return value === null || value === undefined
}

/** Define a non-enumerable writable property with a typed key. */
export function defineProperty<T, K extends keyof T>(object: T, key: K, value: T[K]): T
/** Define a non-enumerable writable property with an arbitrary key. */
export function defineProperty<T, K extends keyof any>(object: T, key: K, value: any): T
/** Define a non-enumerable writable property and return the object. */
export function defineProperty<T, K extends keyof any>(object: T, key: K, value: any) {
  return Object.defineProperty(object, key, { writable: true, value, enumerable: false })
}

/** Convert text to dash-delimited parameter case (cosmokit `paramCase` / `hyphenate`). */
export function hyphenate(source: string) {
  const output: number[] = []
  let state = 0
  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i)
    if (code >= 65 && code <= 90) {
      if (state === 1) {
        const next = source.charCodeAt(i + 1)
        if (next >= 97 && next <= 122) output.push(45)
        output.push(code + 32)
      } else {
        if (state !== 0) output.push(45)
        output.push(code + 32)
      }
      state = 1
    } else if (code >= 97 && code <= 122) {
      output.push(code)
      state = 2
    } else if (code === 45 || code === 95) {
      if (state !== 0) output.push(45)
      state = 0
    } else {
      output.push(code)
    }
  }
  return String.fromCharCode(...output)
}

/** The Standard Schema interface (types only; no runtime). */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly '~standard': StandardSchemaV1.Props<Input, Output>
}

export namespace StandardSchemaV1 {
  export interface Props<Input = unknown, Output = Input> {
    readonly version: 1
    readonly vendor: string
    readonly validate: (value: unknown) => Result<Output> | Promise<Result<Output>>
    readonly types?: { readonly input: Input; readonly output: Output } | undefined
  }
  export type Result<Output> = SuccessResult<Output> | FailureResult
  export interface SuccessResult<Output> {
    readonly value: Output
    readonly issues?: undefined
  }
  export interface FailureResult {
    readonly issues: ReadonlyArray<Issue>
  }
  export interface Issue {
    readonly message: string
    readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined
  }
}
