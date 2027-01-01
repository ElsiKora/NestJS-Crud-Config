import type { CipherGCM, DecipherGCM, ScryptOptions } from "node:crypto";

import type { OnModuleDestroy } from "@nestjs/common";
import type { IConfigOptions } from "@shared/interface/config/options.interface";

import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";

import { Inject, Injectable, Optional } from "@nestjs/common";
import { CRYPTO_CONSTANT } from "@shared/constant/crypto.constant";
import { TOKEN_CONSTANT } from "@shared/constant/token.constant";
import { LRUCache } from "lru-cache";

// Half of the four threads libuv starts by default
const MAXIMUM_CONCURRENT_DERIVATIONS: number = 2;

// The stored value holds no derivation parameters, so these must never change: another cost derives another key and no
// stored secret opens. They are the scrypt defaults of Node.js that every earlier version used, the memory limit included.
const SCRYPT_BLOCK_SIZE: number = 8;
const SCRYPT_COST: number = 16_384;
const SCRYPT_MAXIMUM_MEMORY: number = 33_554_432;
const SCRYPT_PARALLELIZATION: number = 1;

const SCRYPT_OPTIONS: ScryptOptions = {
 blockSize: SCRYPT_BLOCK_SIZE,
 cost: SCRYPT_COST,
 maxmem: SCRYPT_MAXIMUM_MEMORY,
 parallelization: SCRYPT_PARALLELIZATION,
};

/**
 * Utility class for encrypting and decrypting configuration values
 * Uses AES-256-GCM for encryption with authentication
 * @see {@link https://elsikora.com/docs/nestjs-crud-config/core-concepts/encryption | Core Concepts - Encryption}
 * @see {@link https://elsikora.com/docs/nestjs-crud-config/api-reference/utilities/crypto-utility | API Reference - CryptoUtility}
 */
@Injectable()
export class CryptoUtility implements OnModuleDestroy {
 private static activeDerivations: number = 0;

 private static readonly DERIVATION_QUEUE: Array<() => void> = [];

 private currentEncryptionKey: string | undefined;

 private readonly DERIVED_KEY_CACHE: LRUCache<string, Buffer> | undefined;

 private isDestroyed: boolean = false;

 public constructor(@Inject(TOKEN_CONSTANT.CONFIG_OPTIONS) @Optional() options?: IConfigOptions) {
  const maximumEntries: number = options?.encryptionOptions?.derivedKeyCacheMaxEntries ?? 0;

  if (maximumEntries < 0 || !Number.isSafeInteger(maximumEntries)) {
   throw new RangeError("derivedKeyCacheMaxEntries must be a non-negative safe integer");
  }

  if (maximumEntries > 0) {
   this.DERIVED_KEY_CACHE = new LRUCache<string, Buffer>({
    dispose: (value: Buffer): void => {
     value.fill(0);
    },
    max: maximumEntries,
   });
  }
 }

 /**
  * Waits for one of the derivation slots, in call order.
  * The slots are shared by every instance, because all of them use the one libuv thread pool of the process.
  * Each loaded copy of this module counts for itself, so every worker thread has its own slots.
  * @returns {Promise<void>} Resolves when the caller holds a slot, which it must release
  */
 private static async acquireDerivationSlot(): Promise<void> {
  if (this.activeDerivations < MAXIMUM_CONCURRENT_DERIVATIONS) {
   this.activeDerivations += 1;

   return;
  }

  // The releasing derivation hands its slot over, so the count does not change here
  await new Promise<void>((resolve: () => void) => {
   this.DERIVATION_QUEUE.push(resolve);
  });
 }

 /** Hands the slot of a finished derivation to the longest waiting one, or frees it. */
 private static releaseDerivationSlot(): void {
  const next: (() => void) | undefined = this.DERIVATION_QUEUE.shift();

  if (next) {
   next();
  } else {
   this.activeDerivations -= 1;
  }
 }

 /**
  * Decrypts a value encrypted with AES-256-GCM.
  * The key is derived with asynchronous scrypt, so derivation runs on the libuv thread pool and
  * does not block the event loop.
  * @param {string} encryptedValue - The encrypted value in format: salt:iv:authTag:encryptedData (base64 encoded)
  * @param {string} encryptionKey - The encryption key
  * @returns {Promise<string>} Decrypted value
  * @throws {Error} If decryption fails or authentication fails; the original error is kept as `cause`
  */
 public async decrypt(encryptedValue: string, encryptionKey: string): Promise<string> {
  let uncachedKey: Buffer | undefined;

  try {
   const combined: Buffer = Buffer.from(encryptedValue, "base64");
   const salt: Buffer = combined.subarray(0, CRYPTO_CONSTANT.SALT_LENGTH);

   const iv: Buffer = combined.subarray(
    CRYPTO_CONSTANT.SALT_LENGTH,
    CRYPTO_CONSTANT.SALT_LENGTH + CRYPTO_CONSTANT.IV_LENGTH,
   );

   const authTag: Buffer = combined.subarray(
    CRYPTO_CONSTANT.SALT_LENGTH + CRYPTO_CONSTANT.IV_LENGTH,
    CRYPTO_CONSTANT.SALT_LENGTH + CRYPTO_CONSTANT.IV_LENGTH + CRYPTO_CONSTANT.TAG_LENGTH,
   );

   const encrypted: Buffer = combined.subarray(
    CRYPTO_CONSTANT.SALT_LENGTH + CRYPTO_CONSTANT.IV_LENGTH + CRYPTO_CONSTANT.TAG_LENGTH,
   );
   const saltIdentity: string = salt.toString("base64");

   // A cached key is used without any await until decryption ends: the cache zeroes the keys it
   // evicts, and a concurrent decryption could otherwise evict this key while it is still in use.
   const cachedKey: Buffer | undefined =
    encryptionKey === this.currentEncryptionKey
     ? this.DERIVED_KEY_CACHE?.peek(saltIdentity)
     : undefined;

   let key: Buffer;

   if (cachedKey) {
    key = cachedKey;
   } else {
    uncachedKey = await this.deriveKey(encryptionKey, salt);
    key = uncachedKey;
   }

   const decipher: DecipherGCM = createDecipheriv(
    CRYPTO_CONSTANT.ALGORITHM,
    key,
    iv,
   ) as DecipherGCM;

   decipher.setAuthTag(authTag);

   const decrypted: Buffer = Buffer.concat([decipher.update(encrypted), decipher.final()]);

   // A decryption that was still pending when the module closed must not refill the cleared cache
   if (this.DERIVED_KEY_CACHE && !this.isDestroyed) {
    if (encryptionKey !== this.currentEncryptionKey) {
     this.clearKeys();
     this.currentEncryptionKey = encryptionKey;
    }

    if (cachedKey) {
     this.DERIVED_KEY_CACHE.get(saltIdentity);
    } else {
     this.DERIVED_KEY_CACHE.set(saltIdentity, key);
     uncachedKey = undefined;
    }
   }

   return decrypted.toString("utf8");
  } catch (error: unknown) {
   const decryptionError: { cause?: unknown } & Error = new Error(
    `Failed to decrypt value: ${error instanceof Error ? error.message : "Unknown error"}`,
   );
   decryptionError.cause = error;

   throw decryptionError;
  } finally {
   uncachedKey?.fill(0);
  }
 }

 /**
  * Encrypts a value using AES-256-GCM.
  * The key is derived with asynchronous scrypt, so derivation does not block the event loop.
  * @param {string} value - The value to encrypt
  * @param {string} encryptionKey - The encryption key
  * @returns {Promise<string>} Encrypted value in format: salt:iv:authTag:encryptedData (base64 encoded)
  */
 public async encrypt(value: string, encryptionKey: string): Promise<string> {
  const salt: Buffer = randomBytes(CRYPTO_CONSTANT.SALT_LENGTH);
  const key: Buffer = await this.deriveKey(encryptionKey, salt);

  try {
   const iv: Buffer = randomBytes(CRYPTO_CONSTANT.IV_LENGTH);
   const cipher: CipherGCM = createCipheriv(CRYPTO_CONSTANT.ALGORITHM, key, iv) as CipherGCM;
   const encrypted: Buffer = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
   const authTag: Buffer = cipher.getAuthTag();
   const combined: Buffer = Buffer.concat([salt, iv, authTag, encrypted]);

   return combined.toString("base64");
  } finally {
   key.fill(0);
  }
 }

 /**
  * Validates if a string is a valid encrypted value
  * @param {string} value - The value to check
  * @returns {boolean} True if the value appears to be encrypted
  */
 public isEncryptedValue(value: string): boolean {
  try {
   const decoded: Buffer = Buffer.from(value, "base64");

   return (
    decoded.length >=
    CRYPTO_CONSTANT.SALT_LENGTH + CRYPTO_CONSTANT.IV_LENGTH + CRYPTO_CONSTANT.TAG_LENGTH + 1
   );
  } catch {
   return false;
  }
 }

 /** Releases retained derived keys when the owning Nest module closes. */
 public onModuleDestroy(): void {
  this.isDestroyed = true;
  this.clearKeys();
 }

 /** Drops every retained derived key, which the cache zeroes on disposal. */
 private clearKeys(): void {
  this.DERIVED_KEY_CACHE?.clear();
  this.currentEncryptionKey = undefined;
 }

 /**
  * Derives an AES key from the master key and a salt with promisified asynchronous scrypt.
  * Uses the fixed parameters of the stored value format: `SCRYPT_OPTIONS` and a 32-byte key.
  * At most two derivations run at once; the rest wait. Database logins and name lookups
  * need the same thread pool, and a section with many encrypted values would otherwise occupy all of it.
  * @param {string} encryptionKey - The master encryption key
  * @param {Buffer} salt - The per-value salt
  * @returns {Promise<Buffer>} The derived key, owned by the caller
  */
 private async deriveKey(encryptionKey: string, salt: Buffer): Promise<Buffer> {
  await CryptoUtility.acquireDerivationSlot();

  try {
   return await new Promise<Buffer>(
    (resolve: (key: Buffer) => void, reject: (error: Error) => void) => {
     scrypt(
      encryptionKey,
      salt,
      CRYPTO_CONSTANT.KEY_LENGTH,
      SCRYPT_OPTIONS,
      (error: Error | null, key: Buffer) => {
       if (error) {
        reject(error);
       } else {
        resolve(key);
       }
      },
     );
    },
   );
  } finally {
   CryptoUtility.releaseDerivationSlot();
  }
 }
}
