import {
 ApiAuthorizationModule,
 ApiFunctionTransactionScope,
} from "@elsikora/nestjs-crud-automator";
import { InternalServerErrorException } from "@nestjs/common";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test } from "@nestjs/testing";
import { TypeOrmModule, type TypeOrmModuleOptions } from "@nestjs/typeorm";
import { randomBytes } from "node:crypto";
import { DataSource, type EntityManager, type Logger, QueryFailedError } from "typeorm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { IConfigData, TDynamicEntity } from "../../src/index";
import { BUILT_PACKAGE } from "./built-package";

const { CrudConfigModule, CrudConfigService, TOKEN_CONSTANT } = BUILT_PACKAGE;

interface IDatabase {
 options: TypeOrmModuleOptions;
 stop: () => Promise<void>;
}

/**
 * Creates an empty Postgres database: on DATABASE_URL when set, otherwise in a testcontainers Postgres.
 * @returns {Promise<IDatabase>} The connection options and a callback that removes the database.
 */
async function createPostgresDatabase(): Promise<IDatabase> {
 let serverUrl: string | undefined = process.env.DATABASE_URL;
 let stopContainer: () => Promise<void> = async () => {};

 if (!serverUrl) {
  const { PostgreSqlContainer } = await import("@testcontainers/postgresql");
  const container = await new PostgreSqlContainer("postgres:17-alpine").start();

  serverUrl = container.getConnectionUri();
  stopContainer = async () => void (await container.stop());
 }

 const admin: DataSource = new DataSource({ type: "postgres", url: serverUrl });
 const name: string = `crud_config_read_${randomBytes(4).toString("hex")}`;
 const url: URL = new URL(serverUrl);

 await admin.initialize();
 await admin.query(`CREATE DATABASE "${name}"`);
 url.pathname = `/${name}`;

 return {
  options: { type: "postgres", url: url.toString() },
  stop: async () => {
   await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
   await admin.destroy();
   await stopContainer();
  },
 };
}

const DRIVERS: Array<{ create: () => Promise<IDatabase>; missingTableCode: string; type: string }> =
 [
  {
   create: async () => ({
    options: { database: ":memory:", type: "better-sqlite3" },
    stop: async () => {},
   }),
   missingTableCode: "SQLITE_ERROR",
   type: "better-sqlite3",
  },
  { create: createPostgresDatabase, missingTableCode: "42P01", type: "postgres" },
 ];

const queries: Array<string> = [];
const ignore = (): void => {};
const QUERY_LOGGER: Logger = {
 log: ignore,
 logMigration: ignore,
 logQuery: (query: string): void => void queries.push(query),
 logQueryError: ignore,
 logQuerySlow: ignore,
 logSchemaBuild: ignore,
};
const selects = (): Array<string> =>
 queries.filter((query: string): boolean => query.startsWith("SELECT"));

describe.each(DRIVERS)("CrudConfigService.get on $type", ({ create, missingTableCode }) => {
 let app: NestFastifyApplication;
 let configService: InstanceType<typeof CrudConfigService>;
 let database: IDatabase;
 let dataSource: DataSource;
 let dataEntity: TDynamicEntity;
 let sectionEntity: TDynamicEntity;

 const failure = async (options: { name: string; section: string }): Promise<unknown> =>
  await configService.get(options).catch((error: unknown) => error);

 beforeAll(async () => {
  database = await create();

  const moduleRef = await Test.createTestingModule({
   imports: [
    ApiAuthorizationModule,
    CrudConfigModule.register({
     encryptionOptions: { encryptionKey: "test-encryption-key-32-chars-long", isEnabled: true },
     environment: "test",
     shouldAutoCreateSections: true,
    }),
    TypeOrmModule.forRootAsync({
     imports: [CrudConfigModule],
     inject: [
      TOKEN_CONSTANT.CONFIG_SECTION_ENTITY,
      TOKEN_CONSTANT.CONFIG_DATA_ENTITY,
      TOKEN_CONSTANT.CONFIG_MIGRATION_ENTITY,
     ],
     useFactory: (
      section: TDynamicEntity,
      data: TDynamicEntity,
      migration: TDynamicEntity,
     ): TypeOrmModuleOptions => {
      dataEntity = data;
      sectionEntity = section;

      return {
       ...database.options,
       entities: [section, data, migration],
       logger: QUERY_LOGGER,
       logging: true,
       retryAttempts: 0,
       synchronize: true,
      } as TypeOrmModuleOptions;
     },
    }),
   ],
  }).compile();

  app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), {
   logger: false,
  });
  await app.init();
  dataSource = app.get(DataSource);
  configService = app.get(CrudConfigService);

  await configService.set({ name: "KEY", section: "read", value: "plain" });
  await configService.set({
   environment: "other",
   name: "KEY",
   section: "read",
   value: "other-environment",
  });
  await configService.set({ name: "KEY", section: "neighbour", value: "other-section" });
 }, 120_000);

 afterAll(async () => {
  await app?.close();
  await database?.stop();
 }, 60_000);

 beforeEach(() => {
  queries.length = 0;
 });

 it("reads and decrypts an existing value in one statement", async () => {
  const data: IConfigData = await configService.get({ name: "KEY", section: "read" });

  expect(queries).toHaveLength(1);
  expect(data).toMatchObject({
   environment: "test",
   isEncrypted: true,
   name: "KEY",
   value: "plain",
  });
  expect(data.section).toBeUndefined();
 });

 it("loads the section in the same statement when asked", async () => {
  const data: IConfigData = await configService.get({
   name: "KEY",
   section: "read",
   shouldLoadSectionInfo: true,
  });

  expect(queries).toHaveLength(1);
  expect(data.section).toMatchObject({ name: "read" });
  expect(data.value).toBe("plain");
 });

 it("keeps the refusals of a missing section and a missing value apart", async () => {
  expect(await failure({ name: "KEY", section: "nowhere" })).toMatchObject({
   message: "CONFIGSECTION_NOT_FOUND",
   status: 404,
  });
  expect(await failure({ name: "NOTHING", section: "read" })).toMatchObject({
   message: "CONFIGDATA_NOT_FOUND",
   status: 404,
  });
 });

 it("keeps the database's own error as the cause of a failed read", async () => {
  const table: string = dataSource.getMetadata(dataEntity).tableName;

  await dataSource.query(`ALTER TABLE "${table}" RENAME TO "${table}_away"`);

  try {
   const error: unknown = await failure({ name: "KEY", section: "read" });

   expect(error).toBeInstanceOf(InternalServerErrorException);
   expect(error).toMatchObject({ message: "CONFIGDATA_FETCHING_ERROR", status: 500 });

   const cause: unknown = (error as Error).cause;

   // TypeORM wraps the error of the driver, whose code tells an outage from a bad key
   expect(cause).toBeInstanceOf(QueryFailedError);
   expect((cause as QueryFailedError<Error & { code: string }>).driverError.code).toBe(
    missingTableCode,
   );
  } finally {
   await dataSource.query(`ALTER TABLE "${table}_away" RENAME TO "${table}"`);
  }
 });

 it("keeps the cause when no connection can be had at all", async () => {
  const outage: Error = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
  const createQueryRunner = vi.spyOn(dataSource, "createQueryRunner").mockImplementation(() => {
   throw outage;
  });

  try {
   expect(await failure({ name: "KEY", section: "read" })).toMatchObject({
    cause: outage,
    message: "CONFIGDATA_FETCHING_ERROR",
    status: 500,
   });
  } finally {
   createQueryRunner.mockRestore();
  }
 });

 it("reads the uncommitted row of the caller's transaction in one statement", async () => {
  await ApiFunctionTransactionScope.runWithDataSource(
   dataSource,
   { name: "read-own-row" },
   async (eventManager: EntityManager): Promise<void> => {
    await configService.set({ eventManager, name: "OWN", section: "read", value: "uncommitted" });
    queries.length = 0;

    expect((await configService.get({ eventManager, name: "OWN", section: "read" })).value).toBe(
     "uncommitted",
    );
    expect(selects()).toHaveLength(1);
   },
  );
 });

 it("still answers when two sections carry one name and both hold the value", async () => {
  await configService.set({ name: "TWICE", section: "twin", value: "first" });

  const twin = (await dataSource
   .getRepository(sectionEntity)
   .save({ name: "twin-second" })) as unknown as { id: string };

  await configService.set({ name: "TWICE", section: "twin-second", value: "second" });
  await dataSource.getRepository(sectionEntity).update(twin.id, { name: "twin" } as never);

  expect(["first", "second"]).toContain(
   (await configService.get({ name: "TWICE", section: "twin" })).value,
  );
 });
});
