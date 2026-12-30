import type { IConfigData } from "@modules/config/data";
import type { IConfigSection } from "@modules/config/section";
import type { IConfigOptions } from "@shared/interface/config";
import type { Cache } from "cache-manager";

import {
 ApiFunctionTransactionScope,
 ApiServiceBase,
 EErrorStringAction,
 ErrorString,
 IApiGetListResponseResult,
} from "@elsikora/nestjs-crud-automator";
import { CACHE_MANAGER } from "@nestjs/cache-manager";
import {
 ConsoleLogger,
 HttpException,
 Inject,
 Injectable,
 InternalServerErrorException,
 NotFoundException,
 Optional,
} from "@nestjs/common";
import { TOKEN_CONSTANT } from "@shared/constant";
import { CryptoUtility, LoggerUtility } from "@shared/utility";
import { DataSource, EntityManager, Equal } from "typeorm";

import {
 IConfigDeleteOptions,
 IConfigGetListOptions,
 IConfigGetOptions,
 IConfigSetOptions,
} from "./interface";

/**
 * Service for managing configuration data with caching support
 * Provides methods to retrieve configuration values with optional decryption
 * @see {@link https://elsikora.com/docs/nestjs-crud-config/core-concepts/config-service | Core Concepts - Config Service}
 * @see {@link https://elsikora.com/docs/nestjs-crud-config/api-reference/classes/crud-config-service | API Reference - CrudConfigService}
 */
@Injectable()
export class CrudConfigService {
 private readonly LOGGER: ConsoleLogger = LoggerUtility.getLogger("CrudConfigService");

 constructor(
  @Inject(TOKEN_CONSTANT.CONFIG_SECTION_SERVICE)
  private readonly sectionService: ApiServiceBase<IConfigSection>,
  @Inject(TOKEN_CONSTANT.CONFIG_DATA_SERVICE)
  private readonly dataService: ApiServiceBase<IConfigData>,
  @Inject(CACHE_MANAGER) @Optional() private readonly cacheManager: Cache,
  @Inject(TOKEN_CONSTANT.CONFIG_OPTIONS) @Optional() private readonly options?: IConfigOptions,
  @Inject(DataSource) @Optional() private readonly dataSource?: DataSource,
  private readonly cryptoUtility?: CryptoUtility,
 ) {}

 /**
  * Deletes a configuration value
  * @param {IConfigDeleteOptions} options Configuration options to identify the value to delete
  * @returns {Promise<void>} Promise resolving when the configuration is deleted
  */
 async delete(options: IConfigDeleteOptions): Promise<void> {
  const maskedOptions: unknown = {
   ...options,
   eventManager: options.eventManager ? "[EntityManager]" : undefined,
  };
  this.LOGGER.verbose(`Entering delete method with options: ${JSON.stringify(maskedOptions)}`);

  const { environment, eventManager, name, section: sectionName }: IConfigDeleteOptions = options;
  const finalEnvironment: string = environment ?? this.options?.environment ?? "default";

  try {
   const section: IConfigSection = await this.runWithEventManager(eventManager, () =>
    this.sectionService.get({ where: { name: sectionName } }),
   );

   const data: IConfigData = await this.runWithEventManager(eventManager, () =>
    this.dataService.get({
     where: {
      environment: finalEnvironment,
      name,
      section: Equal(section.id),
     },
    }),
   );

   await this.runWithEventManager(eventManager, () => this.dataService.delete({ id: data.id }));

   if (this.options?.cacheOptions?.isEnabled && this.cacheManager) {
    const cacheKey: string = this.getCacheKey(sectionName, name, finalEnvironment);
    const listCacheKey: string = this.getListCacheKey(sectionName, finalEnvironment);

    await Promise.all([this.cacheManager.del(cacheKey), this.cacheManager.del(listCacheKey)]);
   }
  } catch (error: unknown) {
   this.LOGGER.error(`Error in delete method: ${(error as Error).message}`);

   if (error instanceof HttpException) {
    throw error;
   }

   throw new InternalServerErrorException(
    ErrorString({ entity: { name: "ConfigData" }, type: EErrorStringAction.DELETING_ERROR }),
    { cause: error },
   );
  }
 }

 /**
  * Retrieves configuration data based on the provided options, with an encrypted value decrypted
  * @param {IConfigGetOptions} options Configuration retrieval options
  * @returns {Promise<IConfigData>} Promise resolving to the configuration data
  */
 async get(options: IConfigGetOptions): Promise<IConfigData> {
  const maskedOptions: unknown = {
   ...options,
   eventManager: options.eventManager ? "[EntityManager]" : undefined,
  };
  this.LOGGER.verbose(`Entering get method with options: ${JSON.stringify(maskedOptions)}`);

  const {
   environment,
   eventManager,
   name,
   section,
   shouldLoadSectionInfo,
   useCache,
  }: IConfigGetOptions = options;
  const finalEnvironment: string = environment ?? this.options?.environment ?? "default";
  const cacheKey: string = this.getCacheKey(section, name, finalEnvironment);

  try {
   // Check cache first if enabled
   if (useCache && this.options?.cacheOptions?.isEnabled && this.cacheManager) {
    const cachedData: IConfigData | undefined = await this.cacheManager.get<IConfigData>(cacheKey);

    if (cachedData) {
     this.LOGGER.verbose(`Returning cached config data for ${name}`);

     return cachedData;
    }
   }

   this.LOGGER.verbose(
    `Fetching config data for section: ${section}, name: ${name}, environment: ${finalEnvironment}`,
   );

   const data: IConfigData = await this.readValue(
    { name, section, shouldLoadSectionInfo },
    finalEnvironment,
    eventManager,
   );

   await this.decryptValue(data);

   if (useCache && this.options?.cacheOptions?.isEnabled && this.cacheManager) {
    const ttl: number | undefined = this.options.cacheOptions.maxCacheTTL;
    await this.cacheManager.set(cacheKey, data, ttl);
   }

   this.LOGGER.verbose(`Returning config data for ${name}`);

   return data;
  } catch (error: unknown) {
   this.LOGGER.error(`Error in get method: ${(error as Error).message}`);

   if (error instanceof HttpException) {
    throw error;
   }

   throw new InternalServerErrorException(
    ErrorString({ entity: { name: "ConfigData" }, type: EErrorStringAction.FETCHING_ERROR }),
    { cause: error },
   );
  }
 }

 /**
  * Lists all configuration values in a section, with encrypted values decrypted.
  * Costs two statements (the section and its rows); the rows are decrypted concurrently, and the
  * call fails with the same errors as get if any row cannot be decrypted.
  * Supports caching (the cached items hold plain values, like get) and running within a TypeORM transaction.
  * @param {IConfigGetListOptions} options Options for listing configurations.
  * @returns {Promise<Array<IConfigData>>} Promise resolving to an array of configuration data.
  */
 async getList(options: IConfigGetListOptions): Promise<Array<IConfigData>> {
  const maskedOptions: unknown = {
   ...options,
   eventManager: options.eventManager ? "[EntityManager]" : undefined,
  };
  this.LOGGER.verbose(`Entering getList method with options: ${JSON.stringify(maskedOptions)}`);

  const {
   environment,
   eventManager,
   section: sectionName,
   useCache,
  }: IConfigGetListOptions = options;
  const finalEnvironment: string = environment ?? this.options?.environment ?? "default";
  const cacheKey: string = this.getListCacheKey(sectionName, finalEnvironment);

  try {
   // Check cache first if enabled
   if (useCache && this.options?.cacheOptions?.isEnabled && this.cacheManager) {
    const cachedItems: Array<IConfigData> | undefined =
     await this.cacheManager.get<Array<IConfigData>>(cacheKey);

    if (cachedItems) {
     this.LOGGER.verbose(`Returning cached config list for ${sectionName}`);

     return cachedItems;
    }
   }

   this.LOGGER.verbose(`Fetching section: ${sectionName}`);

   const section: IConfigSection = await this.runWithEventManager(eventManager, () =>
    this.sectionService.get({ where: { name: sectionName } }),
   );

   this.LOGGER.verbose(
    `Fetching config list for section: ${sectionName}, environment: ${finalEnvironment}`,
   );

   const result: IApiGetListResponseResult<IConfigData> = await this.runWithEventManager(
    eventManager,
    () =>
     this.dataService.getList({
      where: { environment: finalEnvironment, section: Equal(section.id) },
     }),
   );

   // Every row of the section is decrypted concurrently; one failing row fails the whole call
   await Promise.all(result.items.map((item: IConfigData) => this.decryptValue(item)));

   if (useCache && this.options?.cacheOptions?.isEnabled && this.cacheManager) {
    const ttl: number | undefined = this.options?.cacheOptions?.maxCacheTTL;
    await this.cacheManager.set(cacheKey, result.items, ttl);
   }

   this.LOGGER.verbose(`Returning ${result.items.length} config items`);

   return result.items;
  } catch (error: unknown) {
   this.LOGGER.error(`Error in getList method: ${(error as Error).message}`);

   if (error instanceof HttpException) {
    throw error;
   }

   throw new InternalServerErrorException(
    ErrorString({ entity: { name: "ConfigData" }, type: EErrorStringAction.FETCHING_LIST_ERROR }),
    { cause: error },
   );
  }
 }

 /**
  * Sets a configuration value with optional encryption.
  * The specified section must already exist.
  * If a configuration with the same name and environment already exists, it will be updated. Otherwise, a new one will be created.
  * Owns the named crud-config-set Automator transaction when eventManager is omitted.
  * A provided eventManager must already belong to an active Automator owner.
  * @param {IConfigSetOptions} options Configuration set options
  * @returns {Promise<IConfigData>} Promise resolving to the saved configuration data
  */
 async set(options: IConfigSetOptions): Promise<IConfigData> {
  const maskedOptions: unknown = {
   ...options,
   eventManager: options.eventManager ? "[EntityManager]" : undefined,
   value: "***",
  };
  this.LOGGER.verbose(`Entering set method with options: ${JSON.stringify(maskedOptions)}`);

  const {
   environment,
   eventManager,
   name,
   section: sectionName,
   value,
  }: IConfigSetOptions = options;
  const finalEnvironment: string = environment ?? this.options?.environment ?? "default";

  const shouldApplyEncryption: boolean = this.options?.encryptionOptions?.isEnabled ?? false;
  let finalValue: string = value;
  let isEncrypted: boolean = false;

  if (shouldApplyEncryption) {
   if (!this.options?.encryptionOptions?.encryptionKey) {
    throw new InternalServerErrorException(
     ErrorString({ entity: { name: "ConfigData" }, type: EErrorStringAction.KEY_NOT_FOUND }),
    );
   }

   if (!this.cryptoUtility) {
    throw new InternalServerErrorException("CryptoUtility not available");
   }

   try {
    finalValue = await this.cryptoUtility.encrypt(
     value,
     this.options.encryptionOptions.encryptionKey,
    );
    isEncrypted = true;

    this.LOGGER.verbose(`Encrypted value for ${name}`);
   } catch (error: unknown) {
    this.LOGGER.error(`Encryption error for ${name}: ${(error as Error).message}`);

    throw new InternalServerErrorException(
     ErrorString({ entity: { name: "ConfigData" }, type: EErrorStringAction.ENCRYPTION_ERROR }),
     { cause: error },
    );
   }
  }

  try {
   let result: IConfigData;

   if (eventManager) {
    result = await this.setWithEntityManager(options, finalValue, isEncrypted, eventManager);
   } else {
    if (!this.dataSource) {
     throw new InternalServerErrorException("DataSource not available for transaction");
    }

    result = await ApiFunctionTransactionScope.runWithDataSource(
     this.dataSource,
     { name: "crud-config-set" },
     async (transactionalEntityManager: EntityManager): Promise<IConfigData> =>
      await this.setWithEntityManager(options, finalValue, isEncrypted, transactionalEntityManager),
    );
   }

   if (this.options?.cacheOptions?.isEnabled && this.cacheManager) {
    const cacheKey: string = this.getCacheKey(sectionName, name, finalEnvironment);
    const listCacheKey: string = this.getListCacheKey(sectionName, finalEnvironment);

    await Promise.all([this.cacheManager.del(cacheKey), this.cacheManager.del(listCacheKey)]);
   }

   this.LOGGER.verbose(`Set method completed successfully for ${name}`);

   return result;
  } catch (error: unknown) {
   const errorMessage: string = error instanceof Error ? error.message : String(error);
   this.LOGGER.error(`Error in set method: ${errorMessage}`);

   if (error instanceof HttpException) {
    throw error;
   }

   throw new InternalServerErrorException(
    ErrorString({ entity: { name: "ConfigData" }, type: EErrorStringAction.CREATING_ERROR }),
    { cause: error },
   );
  }
 }

 /**
  * Decrypts the value of an encrypted row in place; a plain row is left unchanged.
  * @param {IConfigData} data The row read from storage
  * @returns {Promise<void>} Promise resolving once the value is plain
  * @throws {InternalServerErrorException} KEY_NOT_FOUND without an encryption key, or DECRYPTION_ERROR with the crypto error as cause
  */
 private async decryptValue(data: IConfigData): Promise<void> {
  if (!data.isEncrypted) {
   return;
  }

  if (!this.options?.encryptionOptions?.encryptionKey) {
   throw new InternalServerErrorException(
    ErrorString({ entity: { name: "ConfigData" }, type: EErrorStringAction.KEY_NOT_FOUND }),
   );
  }

  if (!this.cryptoUtility) {
   throw new InternalServerErrorException("CryptoUtility not available");
  }

  try {
   data.value = await this.cryptoUtility.decrypt(
    data.value,
    this.options.encryptionOptions.encryptionKey,
   );

   this.LOGGER.verbose(`Decrypted value for ${data.name}`);
  } catch (error: unknown) {
   this.LOGGER.error(`Decryption error for ${data.name}: ${(error as Error).message}`);

   throw new InternalServerErrorException(
    ErrorString({ entity: { name: "ConfigData" }, type: EErrorStringAction.DECRYPTION_ERROR }),
    { cause: error },
   );
  }
 }

 /**
  * Builds the cache key of one value. The parts are written as JSON, so no character inside a part
  * can make two different values share a key. The prefix differs from the "config:" of versions up
  * to 6.0.0, so an entry one of them left in a shared cache store is never read.
  * @param {string} sectionName The section name
  * @param {string} name The configuration name
  * @param {string} environment The resolved environment
  * @returns {string} The cache key of the value
  */
 private getCacheKey(sectionName: string, name: string, environment: string): string {
  return `crud-config:value:${JSON.stringify([sectionName, name, environment])}`;
 }

 /**
  * Builds the cache key of a section's list, the same way as getCacheKey.
  * @param {string} sectionName The section name
  * @param {string} environment The resolved environment
  * @returns {string} The list cache key
  */
 private getListCacheKey(sectionName: string, environment: string): string {
  return `crud-config:list:${JSON.stringify([sectionName, environment])}`;
 }

 private async getOrCreateSection(
  sectionName: string,
  eventManager?: EntityManager,
 ): Promise<IConfigSection> {
  try {
   return await this.runWithEventManager(eventManager, () =>
    this.sectionService.get({ where: { name: sectionName } }),
   );
  } catch (error: unknown) {
   if (error instanceof NotFoundException && this.options?.shouldAutoCreateSections) {
    this.LOGGER.verbose(`Section ${sectionName} not found, creating new one`);

    return await this.runWithEventManager(eventManager, () =>
     this.sectionService.create({ name: sectionName }),
    );
   } else {
    const errorMessage: string = error instanceof Error ? error.message : String(error);
    this.LOGGER.error(`Error fetching section: ${errorMessage}`);

    throw error;
   }
  }
 }

 /**
  * Reads one value and its section in one statement.
  * getMany joins without a row limit; beside a join TypeORM answers a limit with a second statement.
  * Section names are not unique, so unless exactly one row matches, the section is read first, as
  * set and delete do: that names which of the two is missing, and picks one of equal sections.
  * @param {Pick<IConfigGetOptions, "name" | "section" | "shouldLoadSectionInfo">} options Names of the value and its section
  * @param {string} environment The resolved environment
  * @param {EntityManager} [eventManager] The entity manager of the caller's transaction
  * @returns {Promise<IConfigData>} Promise resolving to the stored row
  * @throws {NotFoundException} When the section or the value does not exist
  */
 private async readValue(
  options: Pick<IConfigGetOptions, "name" | "section" | "shouldLoadSectionInfo">,
  environment: string,
  eventManager?: EntityManager,
 ): Promise<IConfigData> {
  const { name, section, shouldLoadSectionInfo }: typeof options = options;

  const [data, another]: Array<IConfigData> = await this.runWithEventManager(eventManager, () =>
   this.dataService.getMany({
    // eslint-disable-next-line @elsikora/typescript/naming-convention
    relations: { section: shouldLoadSectionInfo },
    where: { environment, name, section: { name: Equal(section) } },
   }),
  );

  if (data && !another) {
   return data;
  }

  const sectionData: IConfigSection = await this.runWithEventManager(eventManager, () =>
   this.sectionService.get({ where: { name: section } }),
  );

  return await this.runWithEventManager(eventManager, () =>
   this.dataService.get({
    // eslint-disable-next-line @elsikora/typescript/naming-convention
    relations: { section: shouldLoadSectionInfo },
    where: { environment, name, section: Equal(sectionData.id) },
   }),
  );
 }

 private async runWithEventManager<R>(
  eventManager: EntityManager | undefined,
  callback: () => Promise<R>,
 ): Promise<R> {
  if (!eventManager) {
   return await callback();
  }

  return await ApiFunctionTransactionScope.runWithEntityManager(eventManager, callback);
 }

 private async setWithEntityManager(
  options: IConfigSetOptions,
  value: string,
  isEncrypted: boolean,
  entityManager: EntityManager,
 ): Promise<IConfigData> {
  const { description, environment, name, section: sectionName }: IConfigSetOptions = options;
  const finalEnvironment: string = environment ?? this.options?.environment ?? "default";

  this.LOGGER.verbose(`Fetching or creating section: ${sectionName}`);
  const section: IConfigSection = await this.getOrCreateSection(sectionName, entityManager);

  this.LOGGER.verbose(`Preparing config data for ${name}`);

  const configData: Partial<IConfigData> = {
   description: description ?? undefined,
   environment: finalEnvironment,
   isEncrypted,
   name,
   section: { id: section.id },
   value,
  };

  try {
   this.LOGGER.verbose(`Checking for existing config: ${name}`);

   const existingData: IConfigData = await this.runWithEventManager(entityManager, () =>
    this.dataService.get({
     where: { environment: finalEnvironment, name, section: Equal(section.id) },
    }),
   );

   this.LOGGER.verbose(`Updating existing config: ${name}`);

   return await this.runWithEventManager(entityManager, () =>
    this.dataService.update({ id: existingData.id }, configData),
   );
  } catch (error: unknown) {
   if (error instanceof NotFoundException) {
    this.LOGGER.verbose(`Config ${name} not found, creating new one`);

    return await this.runWithEventManager(entityManager, () => this.dataService.create(configData));
   }

   const errorMessage: string = error instanceof Error ? error.message : String(error);
   this.LOGGER.error(`Error updating config: ${errorMessage}`);

   throw error;
  }
 }
}
