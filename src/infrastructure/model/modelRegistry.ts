import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { AlriError } from "../../domain/errors.js";
import {
  parseModelRecord,
  parseModelRegistryDocument,
  type ModelRecord,
  type ModelRegistryDocument,
} from "../../domain/model.js";
import { FileLock } from "../fileLock.js";
import { JsonFileStore } from "../jsonFileStore.js";

const emptyRegistry: ModelRegistryDocument = {
  schemaVersion: 1,
  models: {},
};

export interface StoreModelOptions {
  readonly force?: boolean;
}

export class ModelRegistry {
  private readonly filePath: string;
  private readonly lockPath: string;
  private readonly store: JsonFileStore<unknown>;

  public constructor(private readonly modelsDirectory: string) {
    this.filePath = join(modelsDirectory, "registry.json");
    this.lockPath = join(modelsDirectory, "registry.lock");
    this.store = new JsonFileStore<unknown>(this.filePath);
  }

  public async get(name: string): Promise<ModelRecord | undefined> {
    const document = await this.readDocument();
    return Object.hasOwn(document.models, name)
      ? document.models[name]
      : undefined;
  }

  public async list(): Promise<readonly ModelRecord[]> {
    const document = await this.readDocument();
    return Object.values(document.models).sort((left, right) =>
      left.name.localeCompare(right.name),
    );
  }

  public async storeModel(
    record: ModelRecord,
    options: StoreModelOptions = {},
  ): Promise<void> {
    const validatedRecord = parseModelRecord(record, "model record");
    await mkdir(this.modelsDirectory, { recursive: true });
    const lock = await FileLock.acquire(this.lockPath);
    try {
      const current = await this.readDocument();
      if (
        Object.hasOwn(current.models, validatedRecord.name) &&
        options.force !== true
      ) {
        throw modelNameConflict(validatedRecord.name);
      }

      await this.store.write({
        schemaVersion: 1,
        models: {
          ...current.models,
          [validatedRecord.name]: validatedRecord,
        },
      });
    } finally {
      await lock.release();
    }
  }

  private async readDocument(): Promise<ModelRegistryDocument> {
    const value = await this.store.read(emptyRegistry);
    return parseModelRegistryDocument(value, this.filePath);
  }
}

export function modelNameConflict(name: string): AlriError {
  return new AlriError(`A model named ${name} is already registered.`, {
    code: "invalidArguments",
    exitCode: 2,
    hint: "Choose another name or pass --force to replace the alias.",
  });
}
