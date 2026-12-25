/**
 * Fail-closed guard for Electron `safeStorage` encryption backend.
 * Adapted from BotArk's safeStorageGuard with support for both sync and async Electron APIs.
 */

export interface SafeStorageLike {
  isEncryptionAvailable?: () => boolean
  isAsyncEncryptionAvailable?: () => Promise<boolean>
  getSelectedStorageBackend?: () => string
  encryptString?: (plainText: string) => Buffer
  decryptString?: (encrypted: Buffer) => string
  encryptStringAsync?: (plainText: string) => Promise<Buffer>
  decryptStringAsync?: (encrypted: Buffer) => Promise<{ result: string } | string>
}

export function isLinuxBasicTextBackend(ss?: SafeStorageLike | null): boolean {
  try {
    return ss?.getSelectedStorageBackend?.() === 'basic_text'
  } catch {
    return false
  }
}

export function linuxBasicTextUnavailableMessage(): string {
  return (
    '系统密钥环（如 gnome-keyring 或 KWallet）未运行或未解锁，MuseIsle 不会以明文保存凭据。' +
    '请安装并解锁系统密钥环后重试。'
  )
}

export function keychainUnavailableMessage(): string {
  return '系统钥匙串不可用，请解锁后重试；MuseIsle 不会以明文保存凭据'
}

/** Underlying backend availability (allows decrypting previously stored ciphertexts). */
export async function isSafeStorageBackendAvailable(ss?: SafeStorageLike | null): Promise<boolean> {
  if (!ss) return false
  try {
    if (typeof ss.isAsyncEncryptionAvailable === 'function') {
      return Boolean(await ss.isAsyncEncryptionAvailable())
    }
    return Boolean(ss.isEncryptionAvailable?.())
  } catch {
    return false
  }
}

/** Fail-closed write availability: Linux `basic_text` uses a hardcoded key and is never acceptable. */
export async function isSafeStorageEncryptionAvailable(
  ss?: SafeStorageLike | null
): Promise<boolean> {
  return !isLinuxBasicTextBackend(ss) && (await isSafeStorageBackendAvailable(ss))
}

export function rejectLinuxBasicTextBackend(ss?: SafeStorageLike | null): void {
  if (isLinuxBasicTextBackend(ss)) {
    throw new Error(linuxBasicTextUnavailableMessage())
  }
}

export async function encryptWithSafeStorage(
  ss: SafeStorageLike | null | undefined,
  plaintext: string
): Promise<Buffer> {
  rejectLinuxBasicTextBackend(ss)
  const available = await isSafeStorageEncryptionAvailable(ss)
  if (!available || !ss) {
    throw new Error(keychainUnavailableMessage())
  }
  if (typeof ss.encryptStringAsync === 'function') {
    return await ss.encryptStringAsync(plaintext)
  }
  if (typeof ss.encryptString === 'function') {
    return ss.encryptString(plaintext)
  }
  throw new Error(keychainUnavailableMessage())
}

export async function decryptWithSafeStorage(
  ss: SafeStorageLike | null | undefined,
  encrypted: Buffer
): Promise<string> {
  const available = await isSafeStorageBackendAvailable(ss)
  if (!available || !ss) {
    throw new Error(keychainUnavailableMessage())
  }
  if (typeof ss.decryptStringAsync === 'function') {
    const decrypted = await ss.decryptStringAsync(encrypted)
    return typeof decrypted === 'string' ? decrypted : decrypted.result
  }
  if (typeof ss.decryptString === 'function') {
    return ss.decryptString(encrypted)
  }
  throw new Error(keychainUnavailableMessage())
}
