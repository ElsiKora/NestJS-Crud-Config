import type { ScryptOptions } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { createCipheriv, createDecipheriv, randomBytes, scrypt, scryptSync } from "node:crypto";
import { inspect } from "node:util";
import { Test } from "@nestjs/testing";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { TOKEN_CONSTANT } from "../../../../src/shared/constant/token.constant";
import { CryptoUtility } from "../../../../src/shared/utility/crypto.utility";

// Every key the utility derives, in call order, so tests can check that buffers are zeroed.
const derivedKeys = vi.hoisted((): Array<Buffer> => []);

vi.mock("node:crypto", async (importOriginal) => {
 const actual = await importOriginal<typeof import("node:crypto")>();
 const recordingScrypt = (
  password: string,
  salt: Buffer,
  keyLength: number,
  options: ScryptOptions,
  callback: (error: Error | null, key: Buffer) => void,
 ): void => {
  actual.scrypt(password, salt, keyLength, options, (error: Error | null, key: Buffer) => {
   if (key) derivedKeys.push(key);
   callback(error, key);
  });
 };
 return { ...actual, scrypt: vi.fn(recordingScrypt), scryptSync: vi.fn(actual.scryptSync) };
});

/**
 * Replaces scrypt with a cheap derivation (the salt itself) that completes after a delay, so
 * capacity and concurrency tests control the expensive KDF while still running real AES-GCM.
 * @param {(index: number) => number} delayFor Delay in milliseconds for the n-th derivation
 */
function useSaltAsDerivedKey(delayFor: (index: number) => number = () => 0): void {
 let calls = 0;
 vi.mocked(scrypt).mockImplementation(((
  _password: string,
  salt: Buffer,
  _keyLength: number,
  _options: ScryptOptions,
  callback: (error: Error | null, key: Buffer) => void,
 ) => {
  const key = Buffer.from(salt);
  derivedKeys.push(key);
  setTimeout(() => callback(null, key), delayFor(calls++));
 }) as never);
}

const SCRYPT_OPTIONS = { blockSize: 8, cost: 16_384, maxmem: 33_554_432, parallelization: 1 };
const CHANGED_DEFAULTS = { blockSize: 4, cost: 1024, maxmem: 1024, parallelization: 2 };

// Produced by the unmodified 4.0.0 implementation with salt=0x01 and iv=0x02.
const legacyCiphertext =
 "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQECAgICAgICAgICAgICAgICsIYcoM5yqm82ci8Dt67ddwshX839pWg9YvwYzYJ3ggSkof4=";

function seal(value: string, key: Buffer, salt: Buffer): string {
 const iv = randomBytes(16);
 const cipher = createCipheriv("aes-256-gcm", key, iv);
 const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
 return Buffer.concat([salt, iv, cipher.getAuthTag(), ciphertext]).toString("base64");
}

describe("CryptoUtility", () => {
 let cryptoUtility: CryptoUtility;
 const testKey = "test-encryption-key-32-chars-long";
 const testValue = "This is a test value to encrypt";

 beforeEach(() => {
  cryptoUtility = new CryptoUtility({ encryptionOptions: { derivedKeyCacheMaxEntries: 128 } });
 });

 afterEach(() => {
  cryptoUtility.onModuleDestroy();
  vi.mocked(scrypt).mockReset();
  vi.mocked(scryptSync).mockClear();
  derivedKeys.length = 0;
 });

 describe("encrypt", () => {
  it("should encrypt a value", async () => {
   const encrypted = await cryptoUtility.encrypt(testValue, testKey);

   expect(encrypted).toBeTruthy();
   expect(encrypted).not.toBe(testValue);
   expect(typeof encrypted).toBe("string");
  });

  it("should produce different encrypted values for same input", async () => {
   const encrypted1 = await cryptoUtility.encrypt(testValue, testKey);
   const encrypted2 = await cryptoUtility.encrypt(testValue, testKey);

   expect(encrypted1).not.toBe(encrypted2);
  });

  it("should handle empty values", async () => {
   const encrypted = await cryptoUtility.encrypt("", testKey);

   expect(encrypted).toBeTruthy();
  });

  it("should handle unicode values", async () => {
   const unicodeValue = "测试值 🔐 тест";
   const encrypted = await cryptoUtility.encrypt(unicodeValue, testKey);

   expect(encrypted).toBeTruthy();
  });
 });

 describe("decrypt", () => {
  it("should decrypt an encrypted value", async () => {
   const encrypted = await cryptoUtility.encrypt(testValue, testKey);
   const decrypted = await cryptoUtility.decrypt(encrypted, testKey);

   expect(decrypted).toBe(testValue);
  });

  it("should handle empty encrypted values", async () => {
   const encrypted = await cryptoUtility.encrypt("", testKey);
   const decrypted = await cryptoUtility.decrypt(encrypted, testKey);

   expect(decrypted).toBe("");
  });

  it("should handle unicode values", async () => {
   const unicodeValue = "测试值 🔐 тест";
   const encrypted = await cryptoUtility.encrypt(unicodeValue, testKey);
   const decrypted = await cryptoUtility.decrypt(encrypted, testKey);

   expect(decrypted).toBe(unicodeValue);
  });

  it("should reject with wrong key", async () => {
   const encrypted = await cryptoUtility.encrypt(testValue, testKey);
   const wrongKey = "wrong-encryption-key-32-chars-lo";

   await expect(cryptoUtility.decrypt(encrypted, wrongKey)).rejects.toThrow(
    "Failed to decrypt value",
   );
  });

  it("should reject an invalid encrypted value", async () => {
   await expect(cryptoUtility.decrypt("invalid-encrypted-value", testKey)).rejects.toThrow(
    "Failed to decrypt value",
   );
  });

  it("should reject a corrupted encrypted value", async () => {
   const encrypted = await cryptoUtility.encrypt(testValue, testKey);
   const corrupted = encrypted.slice(0, -10) + "corrupted";

   await expect(cryptoUtility.decrypt(corrupted, testKey)).rejects.toThrow(
    "Failed to decrypt value",
   );
  });

  it("keeps the original error as cause", async () => {
   const error: unknown = await cryptoUtility
    .decrypt(legacyCiphertext, "wrong")
    .catch((rejection: unknown) => rejection);

   expect(error).toBeInstanceOf(Error);
   expect((error as Error).cause).toBeInstanceOf(Error);
   expect((error as Error).message).toBe(
    `Failed to decrypt value: ${((error as Error).cause as Error).message}`,
   );
  });

  it("names neither the stored value nor the encryption key in a failure or its cause", async () => {
   const wrongKey = "wrong-encryption-key-in-clear-text";

   for (const storedValue of [legacyCiphertext, "stored-value-that-is-not-encrypted"]) {
    const error: unknown = await cryptoUtility
     .decrypt(storedValue, wrongKey)
     .catch((rejection: unknown) => rejection);
    const printed: string = inspect(error, { depth: null, showHidden: true });

    expect(error).toBeInstanceOf(Error);
    expect(printed).not.toContain(wrongKey);
    expect(printed).not.toContain(storedValue);
    expect(printed).not.toContain("<Buffer");
   }
  });

  it("keeps a failed key derivation as cause", async () => {
   const derivationError = new Error("scrypt failed");
   vi.mocked(scrypt).mockImplementationOnce(((
    _password: string,
    _salt: Buffer,
    _keyLength: number,
    _options: ScryptOptions,
    callback: (error: Error | null, key?: Buffer) => void,
   ) => {
    setImmediate(() => callback(derivationError));
   }) as never);

   await expect(cryptoUtility.decrypt(legacyCiphertext, testKey)).rejects.toMatchObject({
    cause: derivationError,
    message: "Failed to decrypt value: scrypt failed",
   });
  });
 });

 describe("asynchronous key derivation", () => {
  it("derives keys with asynchronous scrypt and never with scryptSync", async () => {
   const encrypted = await cryptoUtility.encrypt(testValue, testKey);
   expect(await cryptoUtility.decrypt(encrypted, testKey)).toBe(testValue);

   expect(scrypt).toHaveBeenCalledTimes(2);
   expect(scryptSync).not.toHaveBeenCalled();
  });

  it("returns a pending promise and leaves the event loop free while a key is derived", async () => {
   let isTimerRun = false;
   const timer = new Promise<void>((resolve) =>
    setImmediate(() => {
     isTimerRun = true;
     resolve();
    }),
   );
   const decryption = cryptoUtility.decrypt(legacyCiphertext, testKey);

   expect(decryption).toBeInstanceOf(Promise);
   await timer;
   expect(isTimerRun).toBe(true);
   expect(await decryption).toBe("legacy config value");
  });

  describe("concurrent derivations", () => {
   type Derivation = { finish: (error?: Error) => void; salt: number };

   /** Holds every derivation until the test finishes it; the derived key is the salt itself. */
   function holdDerivations(): Array<Derivation> {
    const started: Array<Derivation> = [];
    vi.mocked(scrypt).mockImplementation(((
     _password: string,
     salt: Buffer,
     _keyLength: number,
     _options: ScryptOptions,
     callback: (error: Error | null, key?: Buffer) => void,
    ) => {
     const key = Buffer.from(salt);
     started.push({
      finish: (error) => (error ? callback(error) : callback(null, key)),
      salt: salt[0]!,
     });
    }) as never);
    return started;
   }

   const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
   const ciphertextOf = (index: number): string => {
    const salt = Buffer.alloc(32, index);
    return seal(`value ${index}`, salt, salt);
   };

   it("runs two derivations at a time, in call order, across instances and both directions", async () => {
    const started = holdDerivations();
    const other = new CryptoUtility();
    const results = [
     cryptoUtility.decrypt(ciphertextOf(1), testKey),
     other.decrypt(ciphertextOf(2), testKey),
     cryptoUtility.decrypt(ciphertextOf(3), testKey),
     other.decrypt(ciphertextOf(4), testKey),
     other.encrypt(testValue, testKey),
    ];

    await settle();
    expect(started.map(({ salt }) => salt)).toEqual([1, 2]);

    started[1]!.finish();
    await settle();
    expect(started.map(({ salt }) => salt)).toEqual([1, 2, 3]);

    started[0]!.finish();
    started[2]!.finish();
    await settle();
    expect(started).toHaveLength(5);
    expect(started[3]!.salt).toBe(4);

    started[3]!.finish();
    started[4]!.finish();
    expect((await Promise.all(results)).slice(0, 4)).toEqual([
     "value 1",
     "value 2",
     "value 3",
     "value 4",
    ]);
   });

   it("starts a waiting derivation in the asynchronous context of its own caller", async () => {
    const context = new AsyncLocalStorage<string>();
    const startedIn: Array<string | undefined> = [];
    const started = holdDerivations();
    const hold = vi.mocked(scrypt).getMockImplementation()!;
    vi.mocked(scrypt).mockImplementation(((...parameters: Parameters<typeof hold>) => {
     startedIn.push(context.getStore());
     hold(...parameters);
    }) as never);
    const act = (name: string, run: () => Promise<unknown>): Promise<string | undefined> =>
     context.run(name, async () => {
      await run();
      return context.getStore();
     });
    const names = ["read 1", "read 2", "read 3", "write"];
    const results = names.map((name, index) =>
     act(name, () =>
      name === "write"
       ? cryptoUtility.encrypt(testValue, testKey)
       : cryptoUtility.decrypt(ciphertextOf(index + 1), testKey),
     ),
    );

    for (let finished = 0; finished < names.length; finished++) {
     await settle();
     started[finished]!.finish();
    }

    expect(await Promise.all(results)).toEqual(names);
    expect(startedIn).toEqual(names);
   });

   it("frees the slot of a derivation that fails or cannot start", async () => {
    const started = holdDerivations();
    const failing = [1, 2].map((index) => cryptoUtility.decrypt(ciphertextOf(index), testKey));
    const waiting = cryptoUtility.decrypt(ciphertextOf(3), testKey);
    const outcomes = Promise.allSettled([...failing, waiting]);

    await settle();
    started[0]!.finish(new Error("scrypt failed"));
    started[1]!.finish(new Error("scrypt failed"));
    await settle();
    started[2]!.finish();
    expect((await outcomes).map(({ status }) => status)).toEqual([
     "rejected",
     "rejected",
     "fulfilled",
    ]);

    // scrypt throws at the call itself for a key that is not a string
    vi.mocked(scrypt).mockReset();
    const unusable = await Promise.allSettled(
     Array.from({ length: 5 }, () => cryptoUtility.encrypt(testValue, undefined as never)),
    );
    expect(unusable.every(({ status }) => status === "rejected")).toBe(true);
    expect(await cryptoUtility.decrypt(legacyCiphertext, testKey)).toBe("legacy config value");

    // A failure that freed its slot twice would let more than two run now
    const startedLater = holdDerivations();
    const later = Array.from({ length: 6 }, (_, index) =>
     cryptoUtility.decrypt(ciphertextOf(index + 10), testKey),
    );
    for (let finished = 0; finished < later.length; finished++) {
     await settle();
     expect(startedLater).toHaveLength(Math.min(finished + 2, later.length));
     startedLater[finished]!.finish();
    }
    expect(await Promise.all(later)).toHaveLength(6);
   });
  });
 });

 describe("isEncryptedValue", () => {
  it("should return true for encrypted values", async () => {
   const encrypted = await cryptoUtility.encrypt(testValue, testKey);

   expect(cryptoUtility.isEncryptedValue(encrypted)).toBe(true);
  });

  it("should return false for non-encrypted values", () => {
   expect(cryptoUtility.isEncryptedValue("plain text")).toBe(false);
   expect(cryptoUtility.isEncryptedValue("")).toBe(false);
   expect(cryptoUtility.isEncryptedValue("123")).toBe(false);
  });

  it("should return false for invalid base64", () => {
   expect(cryptoUtility.isEncryptedValue("not-base64!@#$%")).toBe(false);
  });

  it("should return false for short base64 values", () => {
   const shortBase64 = Buffer.from("short").toString("base64");
   expect(cryptoUtility.isEncryptedValue(shortBase64)).toBe(false);
  });
 });

 describe("round-trip encryption/decryption", () => {
  it("should handle various data types", async () => {
   const testCases = [
    "simple string",
    "string with spaces",
    "string\nwith\nnewlines",
    "string\twith\ttabs",
    JSON.stringify({ key: "value", nested: { data: true } }),
    "1234567890",
    "special chars: !@#$%^&*()_+-=[]{}|;':\",./<>?",
   ];

   for (const testCase of testCases) {
    const encrypted = await cryptoUtility.encrypt(testCase, testKey);
    const decrypted = await cryptoUtility.decrypt(encrypted, testKey);
    expect(decrypted).toBe(testCase);
   }
  });

  it("should handle large values", async () => {
   const largeValue = "x".repeat(10000);
   const encrypted = await cryptoUtility.encrypt(largeValue, testKey);
   const decrypted = await cryptoUtility.decrypt(encrypted, testKey);

   expect(decrypted).toBe(largeValue);
  });
 });

 describe("derived keys", () => {
  it.each([undefined, 0])(
   "does not retain keys when the cache bound is %s",
   async (maximumEntries) => {
    const utility = new CryptoUtility({
     encryptionOptions: { derivedKeyCacheMaxEntries: maximumEntries },
    });
    try {
     expect(await utility.decrypt(legacyCiphertext, testKey)).toBe("legacy config value");
     expect(await utility.decrypt(legacyCiphertext, testKey)).toBe("legacy config value");
     expect(scrypt).toHaveBeenCalledTimes(2);
     expect(derivedKeys.every((key) => key.every((byte) => byte === 0))).toBe(true);
    } finally {
     utility.onModuleDestroy();
    }
   },
  );

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
   "rejects an invalid cache bound (%s)",
   (maximumEntries) => {
    expect(
     () => new CryptoUtility({ encryptionOptions: { derivedKeyCacheMaxEntries: maximumEntries } }),
    ).toThrow(RangeError);
   },
  );

  it("reuses derivation after successful decryption, while encryption alone does not prime it", async () => {
   const encrypted = await cryptoUtility.encrypt(testValue, testKey);
   const encryptionDerivedKey = derivedKeys[0]!;
   expect(encryptionDerivedKey.every((byte) => byte === 0)).toBe(true);
   expect(scrypt).toHaveBeenCalledTimes(1);

   expect(await cryptoUtility.decrypt(encrypted, testKey)).toBe(testValue);
   expect(await cryptoUtility.decrypt(encrypted, testKey)).toBe(testValue);
   expect(scrypt).toHaveBeenCalledTimes(2);
  });

  it("decrypts the current ciphertext even when the master key and salt are unchanged", async () => {
   const salt = Buffer.alloc(32, 1);
   const key = scryptSync(testKey, salt, 32);
   const updatedCiphertext = seal("updated config value", key, salt);
   key.fill(0);

   expect(await cryptoUtility.decrypt(legacyCiphertext, testKey)).toBe("legacy config value");
   expect(await cryptoUtility.decrypt(updatedCiphertext, testKey)).toBe("updated config value");
   expect(scrypt).toHaveBeenCalledTimes(1);
  });

  it.each([48, 64])(
   "authenticates ciphertext on a warm cache when byte %i is corrupted",
   async (offset) => {
    expect(await cryptoUtility.decrypt(legacyCiphertext, testKey)).toBe("legacy config value");
    const corrupted = Buffer.from(legacyCiphertext, "base64");
    corrupted[offset] = corrupted[offset]! ^ 1;

    await expect(cryptoUtility.decrypt(corrupted.toString("base64"), testKey)).rejects.toThrow(
     "Failed to decrypt value",
    );
    expect(await cryptoUtility.decrypt(legacyCiphertext, testKey)).toBe("legacy config value");
    expect(scrypt).toHaveBeenCalledTimes(1);
   },
  );

  it("does not retain failed derivations or replace the warm cache on a wrong master key", async () => {
   await cryptoUtility.decrypt(legacyCiphertext, testKey);
   const retainedKey = derivedKeys[0]!;

   for (let attempt = 0; attempt < 2; attempt += 1) {
    await expect(cryptoUtility.decrypt(legacyCiphertext, "wrong-master-key")).rejects.toThrow(
     "Failed to decrypt value",
    );
    const rejectedKey = derivedKeys.at(-1)!;
    expect(rejectedKey.every((byte) => byte === 0)).toBe(true);
   }

   expect(retainedKey.some((byte) => byte !== 0)).toBe(true);
   expect(await cryptoUtility.decrypt(legacyCiphertext, testKey)).toBe("legacy config value");
   expect(scrypt).toHaveBeenCalledTimes(3);
  });

  it("clears and zeroes old derived keys only after authenticating a different master key", async () => {
   const otherMasterKey = "another-master-key";
   const salt = Buffer.alloc(32, 1);
   const key = scryptSync(otherMasterKey, salt, 32);
   const otherCiphertext = seal("new master key value", key, salt);
   key.fill(0);

   await cryptoUtility.decrypt(legacyCiphertext, testKey);
   const oldKey = derivedKeys[0]!;
   expect(await cryptoUtility.decrypt(otherCiphertext, otherMasterKey)).toBe(
    "new master key value",
   );
   expect(oldKey.every((byte) => byte === 0)).toBe(true);
   expect(await cryptoUtility.decrypt(otherCiphertext, otherMasterKey)).toBe(
    "new master key value",
   );
   expect(scrypt).toHaveBeenCalledTimes(2);

   const replacementKey = derivedKeys[1]!;
   expect(await cryptoUtility.decrypt(legacyCiphertext, testKey)).toBe("legacy config value");
   expect(replacementKey.every((byte) => byte === 0)).toBe(true);
   expect(scrypt).toHaveBeenCalledTimes(3);
  });

  it("keeps at most 128 keys, evicts the least recently authenticated salt, and zeroes evicted buffers", async () => {
   useSaltAsDerivedKey();
   const ciphertexts = Array.from({ length: 129 }, (_, index) => {
    const salt = Buffer.alloc(32, index + 1);
    return seal(`value ${index}`, salt, salt);
   });

   for (let index = 0; index < 128; index += 1) {
    expect(await cryptoUtility.decrypt(ciphertexts[index]!, testKey)).toBe(`value ${index}`);
   }
   const firstKey = derivedKeys[0]!;
   const secondKey = derivedKeys[1]!;
   expect(await cryptoUtility.decrypt(ciphertexts[0]!, testKey)).toBe("value 0");

   const corruptedSecond = Buffer.from(ciphertexts[1]!, "base64");
   corruptedSecond[48] = corruptedSecond[48]! ^ 1;
   await expect(
    cryptoUtility.decrypt(corruptedSecond.toString("base64"), testKey),
   ).rejects.toThrow();

   expect(await cryptoUtility.decrypt(ciphertexts[128]!, testKey)).toBe("value 128");
   expect(secondKey.every((byte) => byte === 0)).toBe(true);
   expect(firstKey.some((byte) => byte !== 0)).toBe(true);
   expect(await cryptoUtility.decrypt(ciphertexts[0]!, testKey)).toBe("value 0");
   expect(scrypt).toHaveBeenCalledTimes(129);
   expect(await cryptoUtility.decrypt(ciphertexts[1]!, testKey)).toBe("value 1");
   expect(scrypt).toHaveBeenCalledTimes(130);
  });

  it("never uses a cached key that a concurrent decryption evicted and zeroed (cache size 1)", async () => {
   const utility = new CryptoUtility({ encryptionOptions: { derivedKeyCacheMaxEntries: 1 } });
   // Derivations finish out of order, so cache hits, misses and evictions interleave
   useSaltAsDerivedKey((index) => (index * 7) % 5);
   const ciphertexts = Array.from({ length: 8 }, (_, index) => {
    const salt = Buffer.alloc(32, index + 1);
    return { ciphertext: seal(`value ${index}`, salt, salt), value: `value ${index}` };
   });

   try {
    // Warm the single cache slot, then race hits on it against misses that evict it
    expect(await utility.decrypt(ciphertexts[0]!.ciphertext, testKey)).toBe("value 0");
    const reads = Array.from({ length: 200 }, (_, index) => ciphertexts[(index * 3) % 8]!);

    const results = await Promise.allSettled(
     reads.map(({ ciphertext }) => utility.decrypt(ciphertext, testKey)),
    );

    expect(results.map((result) => result.status === "fulfilled" && result.value)).toEqual(
     reads.map(({ value }) => value),
    );
    // Evictions did happen and zeroed what they dropped
    expect(derivedKeys.filter((key) => key.every((byte) => byte === 0)).length).toBeGreaterThan(0);
   } finally {
    utility.onModuleDestroy();
   }
  });

  it("zeroes retained keys through the native Nest module destruction hook", async () => {
   const module = await Test.createTestingModule({
    providers: [
     CryptoUtility,
     {
      provide: TOKEN_CONSTANT.CONFIG_OPTIONS,
      useValue: { encryptionOptions: { derivedKeyCacheMaxEntries: 128 } },
     },
    ],
   }).compile();
   try {
    expect(await module.get(CryptoUtility).decrypt(legacyCiphertext, testKey)).toBe(
     "legacy config value",
    );
    const retainedKey = derivedKeys[0]!;
    expect(retainedKey.some((byte) => byte !== 0)).toBe(true);
    await module.close();
    expect(retainedKey.every((byte) => byte === 0)).toBe(true);
   } finally {
    await module.close();
   }
  });

  it("retains no key of a decryption that finishes after the module closed", async () => {
   const pending = Promise.all(
    Array.from({ length: 3 }, () => cryptoUtility.decrypt(legacyCiphertext, testKey)),
   );
   cryptoUtility.onModuleDestroy();

   expect(await pending).toEqual(Array(3).fill("legacy config value"));
   expect(derivedKeys).toHaveLength(3);
   expect(derivedKeys.every((key) => key.every((byte) => byte === 0))).toBe(true);
  });

  it("opens a value stored by an earlier version when Node.js changes its scrypt defaults", async () => {
   const actual = await vi.importActual<typeof import("node:crypto")>("node:crypto");
   vi.mocked(scrypt).mockImplementation(((
    password: string,
    salt: Buffer,
    keyLength: number,
    options: ScryptOptions,
    callback: (error: Error | null, key: Buffer) => void,
   ) => {
    actual.scrypt(password, salt, keyLength, { ...CHANGED_DEFAULTS, ...options }, callback);
   }) as never);

   expect(await cryptoUtility.decrypt(legacyCiphertext, testKey)).toBe("legacy config value");
  });

  it("preserves the legacy encrypted-value layout and scrypt parameters in both directions", async () => {
   expect(await cryptoUtility.decrypt(legacyCiphertext, testKey)).toBe("legacy config value");
   expect(scrypt).toHaveBeenLastCalledWith(
    testKey,
    Buffer.alloc(32, 1),
    32,
    SCRYPT_OPTIONS,
    expect.any(Function),
   );

   const combined = Buffer.from(await cryptoUtility.encrypt(testValue, testKey), "base64");
   expect(scrypt).toHaveBeenLastCalledWith(
    testKey,
    combined.subarray(0, 32),
    32,
    SCRYPT_OPTIONS,
    expect.any(Function),
   );
   const key = scryptSync(testKey, combined.subarray(0, 32), 32);
   const decipher = createDecipheriv("aes-256-gcm", key, combined.subarray(32, 48));
   decipher.setAuthTag(combined.subarray(48, 64));
   expect(
    Buffer.concat([decipher.update(combined.subarray(64)), decipher.final()]).toString("utf8"),
   ).toBe(testValue);
   key.fill(0);
  });
 });
});
