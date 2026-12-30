import { ApiFunctionTransactionScope, ApiServiceBase } from "@elsikora/nestjs-crud-automator";
import { InternalServerErrorException, NotFoundException } from "@nestjs/common";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CrudConfigService } from "../../../../src/modules/config/config.service";
import { IConfigData } from "../../../../src/modules/config/data";
import { IConfigSection } from "../../../../src/modules/config/section";
import { IConfigOptions } from "../../../../src/shared/interface/config";
import { CryptoUtility } from "../../../../src/shared/utility";
import { DataSource } from "typeorm";

describe("CrudConfigService", () => {
 let service: CrudConfigService;
 let sectionService: ApiServiceBase<IConfigSection>;
 let dataService: ApiServiceBase<IConfigData>;
 let cacheManager: any;
 let configOptions: IConfigOptions;
 let cryptoUtility: CryptoUtility;
 let dataSource: DataSource;

 const mockSection: IConfigSection = {
  id: "section-1",
  name: "test-section",
  description: "Test section",
  createdAt: new Date(),
  updatedAt: new Date(),
 };

 const mockConfigData: IConfigData = {
  id: "data-1",
  name: "test-config",
  value: "test-value",
  environment: "default",
  description: "Test config",
  isEncrypted: false,
  section: mockSection,
  createdAt: new Date(),
  updatedAt: new Date(),
 };

 beforeEach(async () => {
  vi.clearAllMocks();

  sectionService = {
   get: vi.fn().mockResolvedValue(mockSection),
   getList: vi.fn(),
   create: vi.fn().mockResolvedValue(mockSection),
   update: vi.fn(),
   delete: vi.fn(),
  } as any;

  dataService = {
   get: vi.fn().mockResolvedValue(mockConfigData),
   getMany: vi.fn().mockResolvedValue([mockConfigData]),
   getList: vi.fn().mockResolvedValue({ items: [mockConfigData], total: 1 }),
   create: vi.fn().mockResolvedValue(mockConfigData),
   update: vi.fn().mockResolvedValue(mockConfigData),
   delete: vi.fn().mockResolvedValue(undefined),
  } as any;

  cacheManager = {
   get: vi.fn(),
   set: vi.fn(),
   del: vi.fn(),
   wrap: vi.fn(),
  } as any;

  cryptoUtility = {
   encrypt: vi.fn(),
   decrypt: vi.fn(),
   isEncryptedValue: vi.fn(),
  } as any;

  // TypeORM counts the open transaction and its savepoints in transactionDepth; Automator 5.4+ reads it
  const queryRunner = {
   transactionDepth: 0,
   connect: vi.fn(),
   startTransaction: vi.fn(async () => {
    queryRunner.transactionDepth += 1;
   }),
   commitTransaction: vi.fn(async () => {
    queryRunner.transactionDepth -= 1;
   }),
   rollbackTransaction: vi.fn(async () => {
    queryRunner.transactionDepth -= 1;
   }),
   release: vi.fn(),
   manager: {
    getRepository: vi.fn().mockReturnValue({}),
   },
  };

  dataSource = {
   createQueryRunner: vi.fn().mockReturnValue(queryRunner),
   // Automator reads the driver type to queue SQLite transactions
   options: { type: "postgres" },
  } as any;

  configOptions = {
   environment: "test",
   shouldAutoCreateSections: false,
   cacheOptions: {
    isEnabled: true,
    maxCacheItems: 100,
    maxCacheTTL: 3600000,
   },
   encryptionOptions: {
    isEnabled: false,
    encryptionKey: "test-encryption-key-32-chars-long",
   },
  };

  service = new CrudConfigService(
   sectionService,
   dataService,
   cacheManager,
   configOptions,
   dataSource,
   cryptoUtility,
  );
 });

 describe("get", () => {
  it("should get configuration value", async () => {
   const result = await service.get({
    section: "test-section",
    name: "test-config",
   });

   expect(result).toEqual(mockConfigData);
   expect(dataService.getMany).toHaveBeenCalledTimes(1);
   expect(sectionService.get).not.toHaveBeenCalled();
   expect(dataService.get).not.toHaveBeenCalled();
  });

  it.each([
   ["no row matches", []],
   [
    "sections of one name both hold the value",
    [mockConfigData, { ...mockConfigData, id: "data-2" }],
   ],
  ])("should read the section first when %s", async (_case: string, rows: Array<IConfigData>) => {
   vi.mocked(dataService.getMany).mockResolvedValueOnce(rows);

   const result = await service.get({ name: "test-config", section: "test-section" });

   expect(result).toEqual(mockConfigData);
   expect(sectionService.get).toHaveBeenCalledWith({ where: { name: "test-section" } });
   expect(dataService.get).toHaveBeenCalledTimes(1);
  });

  it("should use cache when enabled", async () => {
   vi.mocked(cacheManager.get).mockResolvedValueOnce(mockConfigData);

   const result = await service.get({
    section: "test-section",
    name: "test-config",
    useCache: true,
   });

   expect(result).toEqual(mockConfigData);
   expect(cacheManager.get).toHaveBeenCalledWith(
    'crud-config:value:["test-section","test-config","test"]',
   );
   expect(dataService.getMany).not.toHaveBeenCalled();
  });

  it("should decrypt encrypted values", async () => {
   const encryptedValue = "encrypted-value";
   const decryptedValue = "decrypted-value";
   const encryptedData = { ...mockConfigData, value: encryptedValue, isEncrypted: true };

   vi.mocked(dataService.getMany).mockResolvedValueOnce([encryptedData]);
   vi.mocked(cryptoUtility.decrypt).mockResolvedValue(decryptedValue);

   configOptions.encryptionOptions!.isEnabled = true;

   const result = await service.get({
    section: "test-section",
    name: "test-config",
   });

   expect(result.value).toBe(decryptedValue);
   expect(cryptoUtility.decrypt).toHaveBeenCalledWith(
    encryptedValue,
    configOptions.encryptionOptions!.encryptionKey,
   );
  });

  it("should throw error when decryption key is missing", async () => {
   const encryptedData = { ...mockConfigData, isEncrypted: true };
   vi.mocked(dataService.getMany).mockResolvedValueOnce([encryptedData]);

   configOptions.encryptionOptions!.encryptionKey = undefined as any;

   const error: unknown = await service
    .get({
     section: "test-section",
     name: "test-config",
    })
    .catch((rejection: unknown) => rejection);

   expect(error).toBeInstanceOf(InternalServerErrorException);
   expect((error as Error).cause).toBeUndefined();
  });

  it("should keep the crypto error as cause of a decryption error", async () => {
   const decryptionError = new Error("Failed to decrypt value: bad tag");
   vi.mocked(dataService.getMany).mockResolvedValueOnce([{ ...mockConfigData, isEncrypted: true }]);
   vi.mocked(cryptoUtility.decrypt).mockRejectedValueOnce(decryptionError);

   const error: unknown = await service
    .get({
     section: "test-section",
     name: "test-config",
    })
    .catch((rejection: unknown) => rejection);

   expect(error).toBeInstanceOf(InternalServerErrorException);
   expect(error).toMatchObject({
    cause: decryptionError,
    message: "CONFIGDATA_DECRYPTION_ERROR",
    status: 500,
   });
   expect((error as InternalServerErrorException).getResponse()).toEqual({
    error: "Internal Server Error",
    message: "CONFIGDATA_DECRYPTION_ERROR",
    statusCode: 500,
   });
  });

  it("should keep the original error as cause of a fetching error", async () => {
   const databaseError = new Error("Database error");
   vi.mocked(dataService.getMany).mockRejectedValueOnce(databaseError);

   await expect(
    service.get({
     section: "test-section",
     name: "test-config",
    }),
   ).rejects.toMatchObject({
    cause: databaseError,
    message: "CONFIGDATA_FETCHING_ERROR",
    status: 500,
   });
  });

  it("should throw error when CryptoUtility is not available", async () => {
   const encryptedData = { ...mockConfigData, isEncrypted: true };
   vi.mocked(dataService.getMany).mockResolvedValueOnce([encryptedData]);

   service = new CrudConfigService(
    sectionService,
    dataService,
    cacheManager,
    configOptions,
    dataSource,
    undefined,
   );

   await expect(
    service.get({
     section: "test-section",
     name: "test-config",
    }),
   ).rejects.toThrow(InternalServerErrorException);
  });

  it("should not auto-create section when shouldAutoCreateSections is enabled", async () => {
   configOptions.shouldAutoCreateSections = true;
   vi.mocked(dataService.getMany).mockResolvedValueOnce([]);
   vi.mocked(sectionService.get).mockRejectedValueOnce(new NotFoundException());

   await expect(
    service.get({
     section: "new-section",
     name: "test-config",
    }),
   ).rejects.toThrow(NotFoundException);

   expect(sectionService.create).not.toHaveBeenCalled();
  });

  it("should not auto-create section when shouldAutoCreateSections is disabled", async () => {
   configOptions.shouldAutoCreateSections = false;
   vi.mocked(dataService.getMany).mockResolvedValueOnce([]);
   vi.mocked(sectionService.get).mockRejectedValueOnce(new NotFoundException());

   await expect(
    service.get({
     section: "new-section",
     name: "test-config",
    }),
   ).rejects.toThrow(NotFoundException);

   expect(sectionService.create).not.toHaveBeenCalled();
  });

  it("should handle custom environment", async () => {
   await service.get({
    section: "test-section",
    name: "test-config",
    environment: "production",
   });

   expect(dataService.getMany).toHaveBeenCalledWith(
    expect.objectContaining({
     where: expect.objectContaining({
      environment: "production",
     }),
    }),
   );
  });

  it("should run service calls in the provided event manager scope", async () => {
   const eventManager = {
    getRepository: vi.fn(),
   } as any;
   const scopeSpy = vi
    .spyOn(ApiFunctionTransactionScope, "runWithEntityManager")
    .mockImplementation(async (_entityManager, callback) => await callback());

   await service.get({
    eventManager,
    section: "test-section",
    name: "test-config",
   });

   expect(scopeSpy).toHaveBeenCalledWith(eventManager, expect.any(Function));
   scopeSpy.mockRestore();
  });

  it("should load section info when requested", async () => {
   await service.get({
    section: "test-section",
    name: "test-config",
    shouldLoadSectionInfo: true,
   });

   expect(dataService.getMany).toHaveBeenCalledWith(
    expect.objectContaining({
     relations: { section: true },
    }),
   );
  });
 });

 describe("set", () => {
  it("should create new configuration", async () => {
   vi.mocked(dataService.get).mockRejectedValueOnce(new NotFoundException());

   const result = await service.set({
    section: "test-section",
    name: "new-config",
    value: "new-value",
    description: "New config",
   });

   expect(result).toEqual(mockConfigData);
   expect(dataService.create).toHaveBeenCalled();
   expect(cacheManager.del).toHaveBeenCalledTimes(2);
  });

  it("should update existing configuration", async () => {
   const result = await service.set({
    section: "test-section",
    name: "test-config",
    value: "updated-value",
   });

   expect(result).toEqual(mockConfigData);
   expect(dataService.update).toHaveBeenCalled();
   expect(cacheManager.del).toHaveBeenCalledTimes(2);
  });

  it("should encrypt value when encryption is enabled", async () => {
   const encryptedValue = "encrypted-value";
   vi.mocked(cryptoUtility.encrypt).mockResolvedValue(encryptedValue);

   configOptions.encryptionOptions!.isEnabled = true;

   await service.set({
    section: "test-section",
    name: "test-config",
    value: "plain-value",
   });

   expect(cryptoUtility.encrypt).toHaveBeenCalledWith(
    "plain-value",
    configOptions.encryptionOptions!.encryptionKey,
   );
   expect(dataService.update).toHaveBeenCalledWith(
    { id: "data-1" },
    expect.objectContaining({
     value: encryptedValue,
     isEncrypted: true,
    }),
   );
  });

  it("should throw error when encryption key is missing", async () => {
   configOptions.encryptionOptions!.isEnabled = true;
   configOptions.encryptionOptions!.encryptionKey = undefined as any;

   await expect(
    service.set({
     section: "test-section",
     name: "test-config",
     value: "test-value",
    }),
   ).rejects.toThrow(InternalServerErrorException);
  });

  it("should throw error when CryptoUtility is not available", async () => {
   configOptions.encryptionOptions!.isEnabled = true;

   service = new CrudConfigService(
    sectionService,
    dataService,
    cacheManager,
    configOptions,
    dataSource,
    undefined,
   );

   await expect(
    service.set({
     section: "test-section",
     name: "test-config",
     value: "test-value",
    }),
   ).rejects.toThrow(InternalServerErrorException);
  });

  it("should handle encryption errors", async () => {
   configOptions.encryptionOptions!.isEnabled = true;
   const encryptionError = new Error("Encryption failed");
   vi.mocked(cryptoUtility.encrypt).mockRejectedValue(encryptionError);

   await expect(
    service.set({
     section: "test-section",
     name: "test-config",
     value: "test-value",
    }),
   ).rejects.toMatchObject({
    cause: encryptionError,
    message: "CONFIGDATA_ENCRYPTION_ERROR",
    status: 500,
   });
   expect(dataService.update).not.toHaveBeenCalled();
   expect(dataService.create).not.toHaveBeenCalled();
  });

  it("should create transaction when eventManager is not provided", async () => {
   const queryRunner = dataSource.createQueryRunner();
   const scopeSpy = vi.spyOn(ApiFunctionTransactionScope, "runWithDataSource");

   await service.set({
    section: "test-section",
    name: "test-config",
    value: "test-value",
   });

   expect(scopeSpy).toHaveBeenCalledWith(
    dataSource,
    { name: "crud-config-set" },
    expect.any(Function),
   );
   expect(dataSource.createQueryRunner).toHaveBeenCalled();
   expect(queryRunner.connect).toHaveBeenCalled();
   expect(queryRunner.startTransaction).toHaveBeenCalled();
   expect(queryRunner.commitTransaction).toHaveBeenCalled();
   expect(queryRunner.release).toHaveBeenCalled();
   scopeSpy.mockRestore();
  });

  it("should join an active Automator owner without opening a nested transaction", async () => {
   await ApiFunctionTransactionScope.runWithDataSource(
    dataSource,
    { name: "test-config-owner" },
    async (entityManager): Promise<void> => {
     await service.set({
      eventManager: entityManager,
      name: "test-config",
      section: "test-section",
      value: "updated-value",
     });
    },
   );

   expect(dataSource.createQueryRunner).toHaveBeenCalledTimes(1);
   expect(dataService.update).toHaveBeenCalledTimes(1);
  });

  it("should auto-create section when shouldAutoCreateSections is enabled", async () => {
   configOptions.shouldAutoCreateSections = true;
   vi.mocked(sectionService.get).mockRejectedValueOnce(new NotFoundException());

   await service.set({
    section: "new-section",
    name: "test-config",
    value: "test-value",
   });

   expect(sectionService.create).toHaveBeenCalledWith({ name: "new-section" });
  });

  it("should not auto-create section when shouldAutoCreateSections is disabled", async () => {
   configOptions.shouldAutoCreateSections = false;
   vi.mocked(sectionService.get).mockRejectedValueOnce(new NotFoundException());

   await expect(
    service.set({
     section: "new-section",
     name: "test-config",
     value: "test-value",
    }),
   ).rejects.toThrow(NotFoundException);

   expect(sectionService.create).not.toHaveBeenCalled();
  });

  it("should drop the value and the list cache entries", async () => {
   await service.set({
    section: "test-section",
    name: "test-config",
    value: "test-value",
   });

   expect(cacheManager.del).toHaveBeenCalledWith(
    'crud-config:value:["test-section","test-config","test"]',
   );
   expect(cacheManager.del).toHaveBeenCalledWith('crud-config:list:["test-section","test"]');
  });

  it("should keep the original error as cause of the set fallback", async () => {
   const databaseError = new Error("Database error");
   vi.mocked(dataService.get).mockRejectedValueOnce(databaseError);

   await expect(
    service.set({
     section: "test-section",
     name: "test-config",
     value: "test-value",
    }),
   ).rejects.toMatchObject({
    cause: databaseError,
    message: "CONFIGDATA_CREATING_ERROR",
    status: 500,
   });
  });

  it("should rollback transaction on error", async () => {
   const queryRunner = dataSource.createQueryRunner();
   vi.mocked(dataService.get).mockRejectedValueOnce(new Error("Database error"));

   await expect(
    service.set({
     section: "test-section",
     name: "test-config",
     value: "test-value",
    }),
   ).rejects.toThrow(InternalServerErrorException);

   expect(queryRunner.rollbackTransaction).toHaveBeenCalled();
   expect(queryRunner.release).toHaveBeenCalled();
  });
 });

 describe("delete", () => {
  it("should delete configuration", async () => {
   await service.delete({
    section: "test-section",
    name: "test-config",
   });

   expect(dataService.delete).toHaveBeenCalledWith({ id: "data-1" });
   expect(cacheManager.del).toHaveBeenCalledTimes(2);
  });

  it("should not auto-create section when shouldAutoCreateSections is enabled", async () => {
   configOptions.shouldAutoCreateSections = true;
   vi.mocked(sectionService.get).mockRejectedValueOnce(new NotFoundException());

   await expect(
    service.delete({
     section: "new-section",
     name: "test-config",
    }),
   ).rejects.toThrow(NotFoundException);

   expect(sectionService.create).not.toHaveBeenCalled();
  });

  it("should use custom environment", async () => {
   await service.delete({
    section: "test-section",
    name: "test-config",
    environment: "production",
   });

   expect(dataService.get).toHaveBeenCalledWith(
    expect.objectContaining({
     where: expect.objectContaining({
      environment: "production",
     }),
    }),
   );
  });

  it("should handle not found errors", async () => {
   vi.mocked(sectionService.get).mockRejectedValueOnce(new NotFoundException());

   await expect(
    service.delete({
     section: "non-existent",
     name: "test-config",
    }),
   ).rejects.toThrow(NotFoundException);
  });

  it("should handle generic errors", async () => {
   const databaseError = new Error("Database error");
   vi.mocked(dataService.delete).mockRejectedValueOnce(databaseError);

   const error: unknown = await service
    .delete({
     section: "test-section",
     name: "test-config",
    })
    .catch((rejection: unknown) => rejection);

   expect(error).toBeInstanceOf(InternalServerErrorException);
   expect(error).toMatchObject({
    cause: databaseError,
    message: "CONFIGDATA_DELETING_ERROR",
    status: 500,
   });
  });

  it("should drop the value and the list cache entries", async () => {
   await service.delete({
    section: "test-section",
    name: "test-config",
   });

   expect(cacheManager.del).toHaveBeenCalledWith(
    'crud-config:value:["test-section","test-config","test"]',
   );
   expect(cacheManager.del).toHaveBeenCalledWith('crud-config:list:["test-section","test"]');
  });
 });

 describe("getList", () => {
  it("should get list of configurations", async () => {
   const result = await service.getList({
    section: "test-section",
   });

   expect(result).toEqual([mockConfigData]);
   expect(sectionService.get).toHaveBeenCalledWith({ where: { name: "test-section" } });
   expect(dataService.getList).toHaveBeenCalled();
  });

  it("should use cache when enabled", async () => {
   vi.mocked(cacheManager.get).mockResolvedValueOnce([mockConfigData]);

   const result = await service.getList({
    section: "test-section",
    useCache: true,
   });

   expect(result).toEqual([mockConfigData]);
   expect(cacheManager.get).toHaveBeenCalledWith('crud-config:list:["test-section","test"]');
   expect(dataService.getList).not.toHaveBeenCalled();
  });

  it("should cache results when cache is enabled", async () => {
   vi.mocked(cacheManager.get).mockResolvedValueOnce(undefined);

   await service.getList({
    section: "test-section",
    useCache: true,
   });

   expect(cacheManager.set).toHaveBeenCalledWith(
    'crud-config:list:["test-section","test"]',
    [mockConfigData],
    configOptions.cacheOptions!.maxCacheTTL,
   );
  });

  it("should not auto-create section when shouldAutoCreateSections is enabled", async () => {
   configOptions.shouldAutoCreateSections = true;
   vi.mocked(sectionService.get).mockRejectedValueOnce(new NotFoundException());

   await expect(
    service.getList({
     section: "new-section",
    }),
   ).rejects.toThrow(NotFoundException);

   expect(sectionService.create).not.toHaveBeenCalled();
  });

  it("should handle custom environment", async () => {
   await service.getList({
    section: "test-section",
    environment: "production",
   });

   expect(dataService.getList).toHaveBeenCalledWith(
    expect.objectContaining({
     where: expect.objectContaining({
      environment: "production",
     }),
    }),
   );
  });

  it("should handle errors", async () => {
   const databaseError = new Error("Database error");
   vi.mocked(sectionService.get).mockRejectedValueOnce(databaseError);

   await expect(
    service.getList({
     section: "test-section",
    }),
   ).rejects.toMatchObject({
    cause: databaseError,
    message: "CONFIGDATA_FETCHING_LIST_ERROR",
    status: 500,
   });
  });

  describe("encrypted rows", () => {
   const plainRow: IConfigData = { ...mockConfigData, id: "data-plain", name: "PLAIN" };
   const encryptedRows: Array<IConfigData> = [
    { ...mockConfigData, id: "data-a", isEncrypted: true, name: "A", value: "cipher-a" },
    { ...mockConfigData, id: "data-b", isEncrypted: true, name: "B", value: "cipher-b" },
   ];

   beforeEach(() => {
    vi.mocked(dataService.getList).mockResolvedValue({
     items: [structuredClone(plainRow), ...encryptedRows.map((row) => structuredClone(row))],
     total: 3,
    } as any);
    vi
     .mocked(cryptoUtility.decrypt)
     .mockImplementation(async (value: string) => value.replace("cipher-", "plain-"));
   });

   it("should return every encrypted row decrypted, in two statements", async () => {
    const result = await service.getList({ section: "test-section" });

    expect(result.map((item) => [item.name, item.value, item.isEncrypted])).toEqual([
     ["PLAIN", "test-value", false],
     ["A", "plain-a", true],
     ["B", "plain-b", true],
    ]);
    expect(cryptoUtility.decrypt).toHaveBeenCalledTimes(2);
    expect(cryptoUtility.decrypt).toHaveBeenCalledWith(
     "cipher-a",
     configOptions.encryptionOptions!.encryptionKey,
    );
    expect(sectionService.get).toHaveBeenCalledTimes(1);
    expect(dataService.getList).toHaveBeenCalledTimes(1);
    expect(dataService.get).not.toHaveBeenCalled();
   });

   it("should decrypt the rows concurrently", async () => {
    const pending: Array<() => void> = [];
    vi
     .mocked(cryptoUtility.decrypt)
     .mockImplementation(
      (value: string) =>
       new Promise<string>((resolve) =>
        pending.push(() => resolve(value.replace("cipher-", "plain-"))),
       ),
     );

    const list = service.getList({ section: "test-section" });
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    pending.forEach((resolve) => resolve());

    expect((await list).map((item) => item.value)).toEqual(["test-value", "plain-a", "plain-b"]);
   });

   it("should cache the decrypted items under the list key", async () => {
    vi.mocked(cacheManager.get).mockResolvedValueOnce(undefined);

    await service.getList({ section: "test-section", useCache: true });

    expect(cacheManager.get).toHaveBeenCalledWith('crud-config:list:["test-section","test"]');
    expect(cacheManager.set).toHaveBeenCalledWith(
     'crud-config:list:["test-section","test"]',
     [
      expect.objectContaining({ name: "PLAIN", value: "test-value" }),
      expect.objectContaining({ name: "A", value: "plain-a" }),
      expect.objectContaining({ name: "B", value: "plain-b" }),
     ],
     configOptions.cacheOptions!.maxCacheTTL,
    );
   });

   it("should fail the whole call with DECRYPTION_ERROR and its cause if any row fails", async () => {
    const decryptionError = new Error("Failed to decrypt value: bad tag");
    vi.mocked(cryptoUtility.decrypt).mockImplementation(async (value: string) => {
     if (value === "cipher-b") throw decryptionError;
     return value.replace("cipher-", "plain-");
    });

    const error: unknown = await service
     .getList({ section: "test-section", useCache: true })
     .catch((rejection: unknown) => rejection);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect(error).toMatchObject({
     cause: decryptionError,
     message: "CONFIGDATA_DECRYPTION_ERROR",
     status: 500,
    });
    expect(cacheManager.set).not.toHaveBeenCalled();
   });

   it("should fail with KEY_NOT_FOUND and no cause when the encryption key is missing", async () => {
    configOptions.encryptionOptions!.encryptionKey = undefined as any;

    const error: unknown = await service
     .getList({ section: "test-section" })
     .catch((rejection: unknown) => rejection);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as Error).message).toBe("CONFIGDATA_KEY_NOT_FOUND");
    expect((error as Error).cause).toBeUndefined();
    expect(cryptoUtility.decrypt).not.toHaveBeenCalled();
   });

   it("should fail without a cause when CryptoUtility is not available", async () => {
    service = new CrudConfigService(
     sectionService,
     dataService,
     cacheManager,
     configOptions,
     dataSource,
     undefined,
    );

    const error: unknown = await service
     .getList({ section: "test-section" })
     .catch((rejection: unknown) => rejection);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as Error).message).toBe("CryptoUtility not available");
    expect((error as Error).cause).toBeUndefined();
   });

   it("should not decrypt rows that are not encrypted", async () => {
    vi.mocked(dataService.getList).mockResolvedValueOnce({
     items: [structuredClone(plainRow)],
     total: 1,
    } as any);
    configOptions.encryptionOptions!.encryptionKey = undefined as any;

    expect(await service.getList({ section: "test-section" })).toEqual([plainRow]);
    expect(cryptoUtility.decrypt).not.toHaveBeenCalled();
   });
  });
 });

 describe("getOrCreateSection", () => {
  it("should return existing section", async () => {
   // Access private method for testing
   const result = await (service as any).getOrCreateSection("test-section");

   expect(result).toEqual(mockSection);
   expect(sectionService.get).toHaveBeenCalledWith({ where: { name: "test-section" } });
   expect(sectionService.create).not.toHaveBeenCalled();
  });

  it("should create new section when shouldAutoCreateSections is enabled", async () => {
   configOptions.shouldAutoCreateSections = true;
   vi.mocked(sectionService.get).mockRejectedValueOnce(new NotFoundException());

   const result = await (service as any).getOrCreateSection("new-section");

   expect(sectionService.create).toHaveBeenCalledWith({ name: "new-section" });
   expect(result).toEqual(mockSection);
  });

  it("should throw error when section not found and shouldAutoCreateSections is disabled", async () => {
   configOptions.shouldAutoCreateSections = false;
   vi.mocked(sectionService.get).mockRejectedValueOnce(new NotFoundException());

   await expect((service as any).getOrCreateSection("new-section")).rejects.toThrow(
    NotFoundException,
   );

   expect(sectionService.create).not.toHaveBeenCalled();
  });

  it("should propagate non-NotFound errors", async () => {
   vi.mocked(sectionService.get).mockRejectedValueOnce(new Error("Database error"));

   await expect((service as any).getOrCreateSection("test-section")).rejects.toThrow(
    "Database error",
   );

   expect(sectionService.create).not.toHaveBeenCalled();
  });
 });

 describe("cache key separation", () => {
  let store: Map<string, unknown>;

  beforeEach(() => {
   store = new Map<string, unknown>();
   vi.mocked(cacheManager.get).mockImplementation(async (key: string) => store.get(key));
   vi.mocked(cacheManager.set).mockImplementation(async (key: string, value: unknown) => {
    store.set(key, value);
   });
   vi.mocked(cacheManager.del).mockImplementation(async (key: string) => store.delete(key));
   vi.mocked(sectionService.get).mockImplementation((async (options: any) => ({
    ...mockSection,
    id: options.where.name,
    name: options.where.name,
   })) as never);
   vi.mocked(dataService.getMany).mockImplementation((async (options: any) => [
    {
     ...mockConfigData,
     name: options.where.name,
     value: `${options.where.section.name.value}|${options.where.name}|${options.where.environment}`,
    },
   ]) as never);
  });

  it.each([
   [
    { environment: "test", name: "c", section: "a:b" },
    { environment: "test", name: "b:c", section: "a" },
   ],
   [
    { environment: "c:d", name: "b", section: "a" },
    { environment: "d", name: "b:c", section: "a" },
   ],
   [
    { environment: "test", name: "b", section: "a%3Ab" },
    { environment: "test", name: "b", section: "a:b" },
   ],
  ])("should not return the cached value of %o for %o", async (first, second) => {
   await service.get({ ...first, useCache: true });
   const result: IConfigData = await service.get({ ...second, useCache: true });

   expect(result.value).toBe(`${second.section}|${second.name}|${second.environment}`);
   expect(store.size).toBe(2);
  });

  it("should not return a cached list for a value of a section named list", async () => {
   await service.getList({ environment: "test", section: "app", useCache: true });
   const result: IConfigData = await service.get({
    environment: "test",
    name: "v2:app",
    section: "list",
    useCache: true,
   });

   expect(result.value).toBe("list|v2:app|test");
  });

  it("should not read an entry an older version left in a shared store", async () => {
   const staleItems: Array<IConfigData> = [{ ...mockConfigData, value: "stale" }];
   store.set("config:list:app:test", staleItems);
   store.set("config:list:v2:app:test", staleItems);

   const target = { environment: "test", section: "app", useCache: true };
   const result: IConfigData = await service.get({ ...target, name: "app", section: "list" });
   const items: Array<IConfigData> = await service.getList(target);

   expect(result.value).toBe("list|app|test");
   expect(items).toEqual([mockConfigData]);
  });

  it("should read a value whose name is not well-formed Unicode", async () => {
   const result: IConfigData = await service.get({
    environment: "test",
    name: "\ud800",
    section: "a",
    useCache: true,
   });

   expect(result.value).toBe("a|\ud800|test");
  });

  it("should drop exactly the entries it cached for names with a separator", async () => {
   const target = { environment: "test", name: "b:c", section: "a:x" };

   for (const change of [
    () => service.set({ ...target, value: "next" }),
    () => service.delete(target),
   ]) {
    await service.get({ ...target, useCache: true });
    await service.getList({ environment: "test", section: target.section, useCache: true });
    await service.get({ environment: "test", name: "x:b:c", section: "a", useCache: true });
    expect(store.size).toBe(3);

    await change();

    expect([...store.keys()]).toEqual(['crud-config:value:["a","x:b:c","test"]']);
    store.clear();
   }
  });
 });
});
