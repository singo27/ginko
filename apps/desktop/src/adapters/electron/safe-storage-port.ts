/**
 * Electron `safeStorage` 薄适配端口（隔离 main 底座服务与 Electron 运行时依赖）。
 */
import { safeStorage } from 'electron'
import type { SafeStoragePort } from '../../main/password-vault'

export function createElectronSafeStoragePort(): SafeStoragePort {
  return {
    isAsyncEncryptionAvailable: () => safeStorage.isAsyncEncryptionAvailable(),
    encryptStringAsync: (plainText) => safeStorage.encryptStringAsync(plainText),
    decryptStringAsync: (encrypted) => safeStorage.decryptStringAsync(encrypted),
  }
}
