import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Prisma, PrismaClient } from "../generated/client/index.js";
import { parseImageChannelProtocol, type ImageChannelProtocol } from "@imagora/shared";

export interface StoredImageChannelConfig {
  name: string;
  baseUrl: string;
  apiKey: string;
  manualModel?: string;
  protocol?: ImageChannelProtocol;
  priority: number;
  enabled: boolean;
  leaseId?: string;
  expiresAt?: number;
  lastVerifiedAt?: number;
}

interface EncryptedImageChannelConfig extends Omit<StoredImageChannelConfig, "apiKey"> {
  encryptedApiKey: string;
  credentialKeyVersion?: string;
}

export interface ImageChannelMetadata {
  name: string;
  baseUrl: string;
  manualModel?: string;
  protocol?: ImageChannelProtocol;
  priority: number;
  enabled: boolean;
  apiKeyConfigured: boolean;
  leaseId?: string;
  expiresAt?: number;
  lastVerifiedAt?: number;
}

export interface PersistentImageChannelPatch {
  baseUrl?: string;
  apiKey?: string;
  manualModel?: string;
  protocol?: ImageChannelProtocol | null;
  priority?: number;
  enabled?: boolean;
  lastVerifiedAt?: number | null;
}

export interface PersistentImageChannelRevision {
  baseUrl: string;
  apiKey: string;
  manualModel?: string;
  protocol?: ImageChannelProtocol;
  priority: number;
  enabled: boolean;
}

export interface ImageChannelConfigStore {
  read(): Promise<StoredImageChannelConfig[]>;
  readMetadata(): Promise<ImageChannelMetadata[]>;
  upsert(config: StoredImageChannelConfig): Promise<void>;
  createPersistent(config: StoredImageChannelConfig): Promise<boolean>;
  upsertPersistent(config: StoredImageChannelConfig): Promise<void>;
  updatePersistent(name: string, patch: PersistentImageChannelPatch): Promise<boolean>;
  updatePersistentIfUnchanged(
    name: string,
    expected: PersistentImageChannelRevision,
    patch: PersistentImageChannelPatch
  ): Promise<boolean>;
  deletePersistent(name: string): Promise<boolean>;
  rotateCredentials(): Promise<number>;
  delete(name: string): Promise<void>;
  saveTemporary(config: StoredImageChannelConfig, leaseId: string, expiresAt: number): Promise<boolean>;
  renewTemporary(leaseId: string, expiresAt: number): Promise<boolean>;
  closeTemporary(leaseId: string): Promise<void>;
  purgeExpired(): Promise<void>;
  close(): Promise<void>;
}

const workspaceRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const revokedLeaseLifetimeMs = 5 * 60_000;
type RecordTransaction = <T>(action: (records: EncryptedImageChannelConfig[]) => Promise<T>) => Promise<T>;

export function createImageChannelConfigStore(options: { jsonPath?: string } = {}): ImageChannelConfigStore {
  const storePath = process.env.IMAGORA_STORE_PATH?.trim();
  const jsonPath =
    options.jsonPath ??
    resolve(
      storePath
        ? isAbsolute(storePath)
          ? storePath
          : resolve(workspaceRoot, storePath)
        : resolve(workspaceRoot, "data/imagora-store.json"),
      "..",
      "image-provider-channels.json"
    );
  // 开发 API 与 Worker 共享加密文件；生产 Prisma 仍使用部署配置的加密密钥。
  if (process.env.DATA_STORE !== "prisma" || process.env.NODE_ENV !== "production") {
    const transact: RecordTransaction = (action) =>
      withJsonLock(jsonPath, async () => {
        const records = await readJsonRecords(jsonPath);
        const before = JSON.stringify(records);
        const result = await action(records);
        if (JSON.stringify(records) !== before) await writeJsonRecords(jsonPath, records);
        return result;
      });
    return createConfigStore(transact, () => encryptionKeys(resolve(dirname(jsonPath), ".image-channel-config.key")));
  }

  const prisma = new PrismaClient();
  const transact: RecordTransaction = (action) =>
    prisma.$transaction(async (transaction) => {
      // 保存、续期与关闭必须跨 API 实例串行，避免关闭后慢请求复活凭据。
      await transaction.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(210447760)`;
      const saved = await transaction.imageProviderChannel.findMany({
        orderBy: [{ priority: "asc" }, { name: "asc" }]
      });
      const records: EncryptedImageChannelConfig[] = saved.map(
        ({
          name,
          baseUrl,
          encryptedApiKey,
          credentialKeyVersion,
          manualModel,
          protocol,
          priority,
          enabled,
          leaseId,
          expiresAt,
          lastVerifiedAt
        }) => ({
          name,
          baseUrl,
          encryptedApiKey,
          ...(credentialKeyVersion ? { credentialKeyVersion } : {}),
          ...(manualModel ? { manualModel } : {}),
          ...(protocol == null ? {} : { protocol: parseImageChannelProtocol(protocol) }),
          priority,
          enabled,
          ...(leaseId ? { leaseId } : {}),
          ...(expiresAt ? { expiresAt: expiresAt.getTime() } : {}),
          ...(lastVerifiedAt ? { lastVerifiedAt: lastVerifiedAt.getTime() } : {})
        })
      );
      const before = new Map(records.map((record) => [record.name, JSON.stringify(record)]));
      const result = await action(records);
      const names = new Set(records.map((record) => record.name));
      const removed = saved.filter((record) => !names.has(record.name)).map((record) => record.name);
      if (removed.length) await transaction.imageProviderChannel.deleteMany({ where: { name: { in: removed } } });
      for (const record of records) {
        if (before.get(record.name) === JSON.stringify(record)) continue;
        const values = {
          ...record,
          manualModel: record.manualModel ?? null,
          protocol: record.protocol ? (record.protocol as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
          leaseId: record.leaseId ?? null,
          expiresAt: record.expiresAt === undefined ? null : new Date(record.expiresAt),
          credentialKeyVersion: record.credentialKeyVersion ?? null,
          lastVerifiedAt: record.lastVerifiedAt === undefined ? null : new Date(record.lastVerifiedAt)
        };
        await transaction.imageProviderChannel.upsert({ where: { name: record.name }, create: values, update: values });
      }
      return result;
    });
  return createConfigStore(
    transact,
    () => encryptionKeys(),
    () => prisma.$disconnect()
  );
}

function createConfigStore(
  transact: RecordTransaction,
  getKey: () => Promise<EncryptionKey[]>,
  close: () => Promise<void> = async () => {}
): ImageChannelConfigStore {
  async function encryptConfig(config: StoredImageChannelConfig): Promise<EncryptedImageChannelConfig> {
    const { apiKey, ...record } = config;
    const encryption = await getKey();
    return {
      ...record,
      ...(record.protocol ? { protocol: parseImageChannelProtocol(record.protocol) } : {}),
      encryptedApiKey: encryptApiKey(apiKey, encryption[0].key),
      credentialKeyVersion: encryption[0].version
    };
  }
  return {
    async read() {
      // 清理先独立提交，过期密文不会因解密密钥失效而残留或阻止启动。
      const records = await transact(async (records) => {
        removeExpired(records);
        return records.filter((record) => !isRevocation(record));
      });
      if (!records.length) return [];
      const keys = await getKey();
      return records
        .filter((record) => record.expiresAt === undefined || record.expiresAt > Date.now())
        .map(({ encryptedApiKey, credentialKeyVersion: _credentialKeyVersion, ...record }) => ({
          ...record,
          apiKey: decryptApiKey(encryptedApiKey, keys, _credentialKeyVersion)
        }));
    },
    async readMetadata() {
      const records = await transact(async (records) => {
        removeExpired(records);
        return records.filter((record) => !isRevocation(record));
      });
      return records.map(
        ({ encryptedApiKey: _encryptedApiKey, credentialKeyVersion: _credentialKeyVersion, ...record }) => ({
          ...record,
          apiKeyConfigured: Boolean(_encryptedApiKey)
        })
      );
    },
    async upsert(config) {
      await transact(async (records) => {
        removeExpired(records);
        replaceRecord(records, await encryptConfig(config));
      });
    },
    async createPersistent(config) {
      return transact(async (records) => {
        removeExpired(records);
        if (
          records.some((record) => !isRevocation(record) && record.name.toLowerCase() === config.name.toLowerCase())
        ) {
          return false;
        }
        records.push(await encryptConfig({ ...config, leaseId: undefined, expiresAt: undefined }));
        return true;
      });
    },
    async upsertPersistent(config) {
      await transact(async (records) => {
        removeExpired(records);
        replaceRecord(records, await encryptConfig({ ...config, leaseId: undefined, expiresAt: undefined }));
      });
    },
    async updatePersistent(name, patch) {
      return transact(async (records) => {
        removeExpired(records);
        const current = records.find((record) => record.name === name && !record.leaseId && !isRevocation(record));
        if (!current) return false;
        await applyPersistentPatch(current, patch);
        return true;
      });
    },
    async updatePersistentIfUnchanged(name, expected, patch) {
      return transact(async (records) => {
        removeExpired(records);
        const current = records.find((record) => record.name === name && !record.leaseId && !isRevocation(record));
        if (!current || !(await matchesPersistentRevision(current, expected, getKey))) return false;
        await applyPersistentPatch(current, patch);
        return true;
      });
    },
    async deletePersistent(name) {
      return transact(async (records) => {
        removeExpired(records);
        const index = records.findIndex((record) => record.name === name && !record.leaseId && !isRevocation(record));
        if (index === -1) return false;
        records.splice(index, 1);
        return true;
      });
    },
    async rotateCredentials() {
      return transact(async (records) => {
        removeExpired(records);
        const keys = await getKey();
        let updated = 0;
        for (const record of records) {
          if (isRevocation(record) || !record.encryptedApiKey) continue;
          const apiKey = decryptApiKey(record.encryptedApiKey, keys, record.credentialKeyVersion);
          record.encryptedApiKey = encryptApiKey(apiKey, keys[0].key);
          record.credentialKeyVersion = keys[0].version;
          updated += 1;
        }
        return updated;
      });
    },
    async delete(name) {
      await transact(async (records) => {
        removeExpired(records);
        const index = records.findIndex((record) => record.name === name);
        if (index !== -1) records.splice(index, 1);
      });
    },
    saveTemporary(config, leaseId, expiresAt) {
      return transact(async (records) => {
        removeExpired(records);
        if (!leaseId || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) return false;
        if (records.some((record) => record.name === revocationName(leaseId))) return false;
        const updated = await encryptConfig({ ...config, leaseId, expiresAt });
        if (expiresAt <= Date.now()) return false;
        const previous = records.find((record) => record.name === config.name);
        if (previous?.leaseId && previous.leaseId !== leaseId) revokeLease(records, previous.leaseId);
        replaceRecord(records, updated);
        return true;
      });
    },
    renewTemporary(leaseId, expiresAt) {
      return transact(async (records) => {
        removeExpired(records);
        if (!leaseId || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) return false;
        if (records.some((record) => record.name === revocationName(leaseId))) return false;
        const current = records.filter((record) => record.leaseId === leaseId && !isRevocation(record));
        for (const record of current) record.expiresAt = Math.max(record.expiresAt ?? 0, expiresAt);
        return current.length > 0;
      });
    },
    async closeTemporary(leaseId) {
      if (!leaseId) return;
      await transact(async (records) => {
        removeExpired(records);
        revokeLease(records, leaseId);
      });
    },
    async purgeExpired() {
      await transact(async (records) => removeExpired(records));
    },
    close
  };

  async function applyPersistentPatch(
    current: EncryptedImageChannelConfig,
    patch: PersistentImageChannelPatch
  ): Promise<void> {
    if (patch.apiKey !== undefined) {
      const encryption = await getKey();
      current.encryptedApiKey = encryptApiKey(patch.apiKey, encryption[0].key);
      current.credentialKeyVersion = encryption[0].version;
    }
    if (patch.baseUrl !== undefined) current.baseUrl = patch.baseUrl;
    if (patch.manualModel !== undefined) current.manualModel = patch.manualModel || undefined;
    if (patch.protocol !== undefined) current.protocol = parseImageChannelProtocol(patch.protocol);
    if (patch.priority !== undefined) current.priority = patch.priority;
    if (patch.enabled !== undefined) current.enabled = patch.enabled;
    if (patch.lastVerifiedAt !== undefined) current.lastVerifiedAt = patch.lastVerifiedAt ?? undefined;
  }
}

async function matchesPersistentRevision(
  record: EncryptedImageChannelConfig,
  expected: PersistentImageChannelRevision,
  getKey: () => Promise<EncryptionKey[]>
): Promise<boolean> {
  if (
    record.baseUrl !== expected.baseUrl ||
    (record.manualModel || undefined) !== (expected.manualModel || undefined) ||
    JSON.stringify(record.protocol ?? null) !== JSON.stringify(expected.protocol ?? null) ||
    record.priority !== expected.priority ||
    record.enabled !== expected.enabled
  ) {
    return false;
  }
  return decryptApiKey(record.encryptedApiKey, await getKey(), record.credentialKeyVersion) === expected.apiKey;
}

function replaceRecord(records: EncryptedImageChannelConfig[], record: EncryptedImageChannelConfig): void {
  const index = records.findIndex((item) => item.name === record.name);
  if (index === -1) records.push(record);
  else records[index] = record;
}

function revocationName(leaseId: string): string {
  return `closed-${leaseId}`;
}

function isRevocation(record: EncryptedImageChannelConfig): boolean {
  return !!record.leaseId && record.name === revocationName(record.leaseId) && record.encryptedApiKey === "";
}

function revokeLease(records: EncryptedImageChannelConfig[], leaseId: string): void {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    if (records[index].leaseId === leaseId) records.splice(index, 1);
  }
  records.push({
    name: revocationName(leaseId),
    leaseId,
    expiresAt: Date.now() + revokedLeaseLifetimeMs,
    baseUrl: "",
    encryptedApiKey: "",
    priority: 50,
    enabled: false
  });
}

function removeExpired(records: EncryptedImageChannelConfig[]): void {
  const now = Date.now();
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const expiresAt = records[index].expiresAt;
    if (expiresAt !== undefined && expiresAt <= now) records.splice(index, 1);
  }
}

interface EncryptionKey {
  version: string;
  key: Buffer;
}

async function encryptionKeys(localKeyPath?: string): Promise<EncryptionKey[]> {
  const configured = process.env.IMAGE_CHANNEL_CONFIG_KEY?.trim();
  const version = process.env.IMAGE_CHANNEL_CONFIG_KEY_VERSION?.trim() || "v1";
  if (configured && configured.length >= 32) {
    const keys: EncryptionKey[] = [{ version, key: createHash("sha256").update(configured, "utf8").digest() }];
    const previous = process.env.IMAGE_CHANNEL_CONFIG_KEY_PREVIOUS?.trim();
    if (previous) {
      if (previous.length < 32)
        throw new Error("IMAGE_CHANNEL_CONFIG_KEY_PREVIOUS must contain at least 32 characters");
      const previousVersion = process.env.IMAGE_CHANNEL_CONFIG_KEY_PREVIOUS_VERSION?.trim() || "v0";
      if (previousVersion === version)
        throw new Error("IMAGE_CHANNEL_CONFIG_KEY_PREVIOUS_VERSION must differ from current version");
      keys.push({ version: previousVersion, key: createHash("sha256").update(previous, "utf8").digest() });
    }
    return keys;
  }
  if (configured || !localKeyPath || process.env.NODE_ENV === "production") {
    throw new Error("IMAGE_CHANNEL_CONFIG_KEY must contain at least 32 characters to save image API credentials");
  }
  // 独占锁覆盖读和首次写，其他进程不会读到尚未写完的随机密钥。
  return withJsonLock(localKeyPath, async () => {
    let key: Buffer;
    try {
      key = await readFile(localKeyPath);
    } catch (error) {
      if (!isNodeError(error, "ENOENT")) throw error;
      key = randomBytes(32);
      await writeFile(localKeyPath, key, { flag: "wx", mode: 0o600 });
    }
    if (key.length !== 32) throw new Error("Local image channel encryption key is invalid");
    return [{ version: "local", key }];
  });
}

function encryptApiKey(apiKey: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(apiKey, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), ciphertext].map((part) => part.toString("base64url")).join(".");
}

function decryptApiKey(value: string, keys: EncryptionKey[], preferredVersion?: string): string {
  const [ivValue, tagValue, ciphertextValue] = value.split(".");
  if (!ivValue || !tagValue || !ciphertextValue) throw new Error("Stored image API credential is invalid");
  const ordered = preferredVersion
    ? [
        ...keys.filter((entry) => entry.version === preferredVersion),
        ...keys.filter((entry) => entry.version !== preferredVersion)
      ]
    : keys;
  let lastError: unknown;
  for (const { key } of ordered) {
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivValue, "base64url"));
      decipher.setAuthTag(Buffer.from(tagValue, "base64url"));
      return Buffer.concat([decipher.update(Buffer.from(ciphertextValue, "base64url")), decipher.final()]).toString(
        "utf8"
      );
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Stored image API credential cannot be decrypted");
}

async function readJsonRecords(path: string): Promise<EncryptedImageChannelConfig[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!Array.isArray(parsed)) throw new Error("Saved image channel configuration is invalid");
    return parsed as EncryptedImageChannelConfig[];
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return [];
    throw error;
  }
}

async function writeJsonRecords(path: string, records: EncryptedImageChannelConfig[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(records), { encoding: "utf8", flag: "wx", mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function withJsonLock<T>(path: string, action: () => Promise<T>): Promise<T> {
  const lockPath = `${path}.lock`;
  await mkdir(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 200; attempt += 1) {
    let handle;
    try {
      handle = await open(lockPath, "wx", 0o600);
    } catch (error) {
      if (!isNodeError(error, "EEXIST")) throw error;
      await removeStaleLock(lockPath);
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
      continue;
    }
    try {
      await handle.writeFile(`${process.pid}:${Date.now()}`);
    } finally {
      await handle.close();
    }
    try {
      return await action();
    } finally {
      await rm(lockPath, { force: true });
    }
  }
  throw new Error("Timed out waiting for image channel configuration lock");
}

async function removeStaleLock(path: string): Promise<void> {
  try {
    const content = await readFile(path, "utf8");
    const timestamp = Number(content.split(":")[1]);
    if (Number.isFinite(timestamp) && Date.now() - timestamp > 30_000) await rm(path, { force: true });
  } catch (error) {
    if (!isNodeError(error, "ENOENT")) throw error;
  }
}

function isNodeError(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
