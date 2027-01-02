import type {
  GenerationTask as TaskRow,
  GeneratedImage as ImageRow,
  CreditLedgerEntry as LedgerRow,
  User as UserRow,
  Order as OrderRow,
  Plan as PlanRow,
  ImageProject as ImageProjectRow,
  UserCreditAccount as CreditAccountRow,
  ReferenceImage as ReferenceImageRow,
  SafetyRule as SafetyRuleRow,
  OperationalIncident as IncidentRow,
  Conversation as ConversationRow
} from "../generated/client/index.js";
import { lstat, mkdir, open, readdir, readFile, rename, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Prisma, PrismaClient } from "../generated/client/index.js";
import { generationMetadataFromTask } from "@imagora/shared";
import type {
  CreditLedgerEntry,
  Conversation,
  GenerationMetadata,
  GenerationProgress,
  GenerationTask,
  Plan,
  SafetyAppeal,
  StoreData,
  User
} from "@imagora/shared";
import { createEmptyStoreData, persistStoreDiff } from "./prisma-store-persistence.js";
import {
  readPrismaGenerationCandidates,
  readPrismaCreditExpiryUsers,
  readPrismaExpiredReferenceImageCandidates,
  selectGenerationCandidates,
  selectCreditExpiryUsers,
  selectExpiredReferenceImageCandidates,
  trimPrismaIncidents,
  type GenerationMaintenanceQuery,
  type CreditExpiryQuery,
  type ExpiredReferenceImageQuery
} from "./maintenance-queries.js";
export type {
  GenerationMaintenanceQuery,
  CreditExpiryQuery,
  ExpiredReferenceImageQuery
} from "./maintenance-queries.js";
export { createGenerationMaintenanceRunner } from "./maintenance-runtime.js";
import {
  applyStoreDiff,
  guardStoreScope,
  projectStoreScope,
  scopedReferenceImageIds,
  type StoreScope
} from "./store-scope.js";

export type { StoreScope } from "./store-scope.js";
export { issueInviteCode, redeemInviteCode } from "./invite-codes.js";
export { createImageChannelConfigStore } from "./image-channel-config.js";
export { createSiteAnnouncementStore, siteAnnouncementStore } from "./site-announcement-store.js";
export type { SiteAnnouncement, SiteAnnouncementDraft, SiteAnnouncementStore } from "./site-announcement-store.js";
export type {
  ImageChannelConfigStore,
  ImageChannelMetadata,
  PersistentImageChannelPatch,
  PersistentImageChannelRevision,
  StoredImageChannelConfig
} from "./image-channel-config.js";

const workspaceRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const defaultPath = resolve(workspaceRoot, "data", "imagora-store.json");

type AdminSafeUser = Omit<User, "passwordHash">;

export interface AdminUsersQuery {
  emailVerified?: "true" | "false";
  sortBy: "createdAt" | "lastLoginAt" | "balance";
  direction: "asc" | "desc";
  status?: User["status"];
  role?: User["role"];
  search?: string;
  offset: number;
  limit: number;
}

export interface AdminDateRangeQuery {
  createdFrom?: string;
  createdTo?: string;
  limit: number;
}

export interface AdminTasksQuery extends AdminDateRangeQuery {
  status?: StoreData["generationTasks"][number]["status"];
  userId?: string;
}

export interface AdminImagesQuery extends AdminDateRangeQuery {
  visibility?: StoreData["generatedImages"][number]["visibility"];
  userId?: string;
}

export interface AdminOrdersQuery extends AdminDateRangeQuery {
  status?: StoreData["orders"][number]["status"];
  userId?: string;
  orderNo?: string;
}

export interface AdminReadQueryMap {
  users: {
    query: AdminUsersQuery;
    result: { users: Array<AdminSafeUser & { balance: number }>; total: number };
  };
  user: {
    query: { userId: string };
    result: {
      user: AdminSafeUser;
      account: StoreData["creditAccounts"][number] | undefined;
      stats: {
        totalOrders: number;
        paidOrders: number;
        totalTasks: number;
        succeededTasks: number;
        totalImages: number;
      };
      recentOrders: StoreData["orders"];
      recentTasks: StoreData["generationTasks"];
    } | null;
  };
  tasks: { query: AdminTasksQuery; result: StoreData["generationTasks"] };
  task: {
    query: { taskId: string };
    result: {
      task: StoreData["generationTasks"][number];
      user: AdminSafeUser;
      images: StoreData["generatedImages"];
    } | null;
  };
  images: { query: AdminImagesQuery; result: StoreData["generatedImages"] };
  image: {
    query: { imageId: string };
    result: {
      image: StoreData["generatedImages"][number];
      user: AdminSafeUser;
      task: StoreData["generationTasks"][number];
    } | null;
  };
  orders: { query: AdminOrdersQuery; result: StoreData["orders"] };
  order: {
    query: { orderId: string };
    result: {
      order: StoreData["orders"][number];
      user: AdminSafeUser;
      plan: Plan | undefined;
      paymentEvents: StoreData["paymentEvents"];
    } | null;
  };
  plans: { query: undefined; result: Plan[] };
  auditLogs: {
    query: { adminUserId?: string; action?: string; targetType?: string; targetId?: string; limit: number };
    result: StoreData["adminAuditLogs"];
  };
  safetyRules: { query: undefined; result: StoreData["safetyRules"] };
  safetyEvents: {
    query: { status?: StoreData["safetyEvents"][number]["status"]; limit: number };
    result: StoreData["safetyEvents"];
  };
  safetyAppeals: {
    query: {
      userId?: string;
      status?: StoreData["safetyAppeals"][number]["status"];
      limit?: number;
    };
    result: StoreData["safetyAppeals"];
  };
  invites: {
    query: undefined;
    result: Array<
      Pick<StoreData["inviteCodes"][number], "id" | "suffix" | "createdAt" | "boundAt" | "revokedAt"> & {
        boundEmail: string | null;
      }
    >;
  };
}

export type AdminReadKind = keyof AdminReadQueryMap;

export interface Store {
  initialize(): Promise<void>;
  read(): Promise<StoreData>;
  readAdminData<K extends AdminReadKind>(
    kind: K,
    query: AdminReadQueryMap[K]["query"]
  ): Promise<AdminReadQueryMap[K]["result"]>;
  readSession(token: string): Promise<SessionIdentity | null>;
  readGenerationTasks(query: GenerationTasksQuery): Promise<GenerationTasksData>;
  readGenerationWaitSnapshot(query: GenerationWaitSnapshotQuery): Promise<GenerationWaitSnapshot>;
  readConversations(query: ConversationsQuery): Promise<{ conversations: Conversation[]; total: number }>;
  readImages(query: ImagesQuery): Promise<ImagesData>;
  readUserRecords(query: UserRecordsQuery): Promise<UserRecordsData>;
  readImageProjects(userId: string): Promise<ImageProjectView[]>;
  readGenerationMaintenanceCandidates(
    query: GenerationMaintenanceQuery
  ): Promise<Array<{ id: string; userId: string }>>;
  readCreditExpiryUsers(query: CreditExpiryQuery): Promise<string[]>;
  readExpiredReferenceImageCandidates(query: ExpiredReferenceImageQuery): Promise<Array<{ id: string }>>;
  trimOperationalIncidents(keep: number): Promise<number>;
  readPendingGenerationTasks(query: PendingGenerationTasksQuery): Promise<PendingGenerationTask[]>;
  readOrders(query: OrdersQuery): Promise<{ orders: StoreData["orders"]; plans: Plan[] }>;
  readActivePlans(): Promise<Plan[]>;
  closeExpiredUserOrders(userId: string, cutoff: string, now: string): Promise<number>;
  readGenerationStream(query: GenerationStreamQuery): Promise<GenerationStreamData>;
  updateGenerationProgress(write: GenerationProgressWrite): Promise<void>;
  write(data: StoreData): Promise<void>;
  update<T>(mutate: (data: StoreData) => T | Promise<T>): Promise<T>;
  /** 只加载 scope 声明的记录并在同一写锁内提交差异；回调访问未声明的表会抛错。 */
  updateScoped<T>(scope: StoreScope, mutate: (data: StoreData) => T | Promise<T>): Promise<T>;
}

export type PendingGenerationTask = Pick<GenerationTask, "id" | "userId" | "createdAt">;

export interface PendingGenerationTasksQuery {
  /** 只返回排在该位置之后（createdAt、id 升序）的任务。 */
  after?: Pick<GenerationTask, "createdAt" | "id">;
  limit: number;
}

export interface GenerationStreamQuery {
  taskIds: string[];
  sessionTokens: string[];
  knownTaskVersions?: Record<string, string>;
}

export interface SessionIdentity {
  user: User;
  expiresAt: string;
}

export interface GenerationTasksQuery {
  userId: string;
  taskId?: string;
  taskIds?: string[];
  status?: StoreData["generationTasks"][number]["status"];
  conversationId?: string;
  legacyOnly?: boolean;
  offset: number;
  limit: number;
  includeImages?: boolean;
}

export interface GenerationWaitSnapshotQuery {
  taskId: string;
  userId: string;
  since: string;
  sampleLimit: number;
}

export interface GenerationWaitSnapshot {
  task: GenerationTask | null;
  pendingAheadCount: number | null;
  sampleWaitMs: number[];
}

export interface ConversationsQuery {
  userId: string;
  conversationId?: string;
  search?: string;
  includeArchived?: boolean;
  offset: number;
  limit: number;
}

export interface GenerationTasksData {
  generationTasks: StoreData["generationTasks"];
  generatedImages: StoreData["generatedImages"];
  creditLedgerEntries: CreditLedgerEntry[];
  total: number;
}

export interface OrdersQuery {
  userId: string;
  orderId?: string;
  limit?: number;
}

export interface UserRecordsQuery {
  userId: string;
  creditAccount?: boolean;
  ledgerLimit?: number;
  safetyEventLimit?: number;
  sessions?: boolean;
}

export type UserRecordsData = Pick<StoreData, "creditAccounts" | "creditLedgerEntries" | "safetyEvents" | "sessions">;

export interface ImagesQuery {
  userId: string;
  imageId?: string;
  projectId?: string;
  favorite?: boolean;
  ungrouped?: boolean;
  search?: string;
  sort?: "newest" | "oldest";
  offset: number;
  limit: number;
}

export type ImagesData = Pick<
  StoreData,
  "generatedImages" | "generationTasks" | "creditLedgerEntries" | "imageFavorites" | "imageProjects"
> & { total: number };

export type ImageProjectView = StoreData["imageProjects"][number] & {
  imageCount: number;
  coverThumbnailUrl: string | null;
};

export interface GenerationStreamData {
  sessions: Array<{ token: string; userId: string; expiresAt: string; userStatus: User["status"] }>;
  generationTasks: StoreData["generationTasks"];
  generatedImages: StoreData["generatedImages"];
  creditLedgerEntries: StoreData["creditLedgerEntries"];
}

export interface GenerationProgressWrite {
  taskId: string;
  startedAt: string;
  progress: GenerationProgress;
}

export function createStore(): Store {
  assertProductionDemoDataDisabled();
  if (process.env.DATA_STORE !== "prisma") {
    return new JsonStore();
  }

  const prismaStore = new PrismaStore();
  if (!allowPrismaDevelopmentFallback()) {
    return prismaStore;
  }

  return new DevelopmentFallbackStore(prismaStore, new JsonStore());
}

const JSON_STORE_FILE_RETRY_DELAYS_MS = [25, 50, 100, 200, 400] as const;
const JSON_STORE_TEMP_MIN_AGE_MS = 60 * 60 * 1000;
const JSON_STORE_TEMP_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const JSON_STORE_TEMP_CLEANUP_BATCH_SIZE = 32;

export class JsonStore implements Store {
  readonly filePath: string;
  private updateChain: Promise<void> = Promise.resolve();
  private streamCache?: { version: string; data: StoreData };
  private snapshotRead?: { version: string; promise: Promise<StoreData> };
  private nextTemporaryCleanupAt = 0;

  constructor(filePath = resolveStorePath(process.env.IMAGORA_STORE_PATH)) {
    this.filePath = filePath;
  }

  async initialize(): Promise<void> {
    await this.ensureInitialized();
  }

  async read(): Promise<StoreData> {
    return structuredClone(await this.readSnapshot());
  }

  async readAdminData<K extends AdminReadKind>(
    kind: K,
    query: AdminReadQueryMap[K]["query"]
  ): Promise<AdminReadQueryMap[K]["result"]> {
    return structuredClone(selectAdminData(await this.readSnapshot(), kind, query));
  }

  async readSession(token: string): Promise<SessionIdentity | null> {
    const data = await this.readSnapshot();
    const session = data.sessions.find((item) => item.token === token && Date.parse(item.expiresAt) > Date.now());
    const user = session && data.users.find((item) => item.id === session.userId);
    return user && session ? structuredClone({ user, expiresAt: session.expiresAt }) : null;
  }

  async readConversations(query: ConversationsQuery): Promise<{ conversations: Conversation[]; total: number }> {
    const data = await this.readSnapshot();
    const search = query.search?.toLocaleLowerCase();
    const matching = data.conversations
      .filter(
        (conversation) =>
          conversation.userId === query.userId &&
          (!query.conversationId || conversation.id === query.conversationId) &&
          (query.includeArchived || !conversation.archivedAt) &&
          (!search || conversation.title.toLocaleLowerCase().includes(search))
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
    return structuredClone({
      conversations: matching.slice(query.offset, query.offset + query.limit),
      total: matching.length
    });
  }

  async readGenerationTasks(query: GenerationTasksQuery): Promise<GenerationTasksData> {
    const data = await this.readSnapshot();
    const matching = data.generationTasks
      .filter(
        (task) =>
          task.userId === query.userId &&
          (!query.taskId || task.id === query.taskId) &&
          (!query.taskIds || query.taskIds.includes(task.id)) &&
          (!query.conversationId || task.conversationId === query.conversationId) &&
          (!query.legacyOnly || !task.conversationId) &&
          (!query.status || task.status === query.status)
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    const generationTasks = matching.slice(query.offset, query.offset + query.limit);
    const ids = new Set(generationTasks.map((task) => task.id));
    return structuredClone({
      generationTasks,
      generatedImages: query.includeImages
        ? data.generatedImages
            .filter(
              (image) =>
                ids.has(image.taskId) &&
                image.userId === query.userId &&
                !image.deletedAt &&
                image.visibility !== "HIDDEN"
            )
            .map((image) => ({
              ...image,
              favorite: data.imageFavorites.some(
                (favorite) => favorite.imageId === image.id && favorite.userId === query.userId
              )
            }))
        : [],
      creditLedgerEntries: data.creditLedgerEntries.filter(
        (entry) =>
          entry.userId === query.userId &&
          entry.sourceType === "TASK" &&
          entry.type === "REFUND" &&
          ids.has(entry.sourceId)
      ),
      total: matching.length
    });
  }

  async readGenerationWaitSnapshot(query: GenerationWaitSnapshotQuery): Promise<GenerationWaitSnapshot> {
    const data = await this.readSnapshot();
    const task = data.generationTasks.find((item) => item.id === query.taskId && item.userId === query.userId) ?? null;
    if (!task || task.status !== "PENDING") {
      return { task, pendingAheadCount: null, sampleWaitMs: [] };
    }

    const channel = generationMetadataFromTask(task).channel;
    const since = Date.parse(query.since);
    const sampleWaitMs = channel
      ? data.generationTasks
          .filter((sample) => {
            if (
              sample.modelProvider !== task.modelProvider ||
              sample.modelName !== task.modelName ||
              !sample.startedAt ||
              Date.parse(sample.startedAt) < since
            ) {
              return false;
            }
            return generationMetadataFromTask(sample).channel === channel;
          })
          .sort((left, right) => (right.startedAt ?? "").localeCompare(left.startedAt ?? ""))
          .slice(0, query.sampleLimit)
          .map((sample) => Date.parse(sample.startedAt!) - Date.parse(sample.createdAt))
          .filter((duration) => Number.isFinite(duration) && duration >= 0)
      : [];

    return structuredClone({
      task,
      pendingAheadCount: data.generationTasks.filter(
        (candidate) => candidate.status === "PENDING" && comparePendingPosition(candidate, task) < 0
      ).length,
      sampleWaitMs
    });
  }

  async readGenerationMaintenanceCandidates(query: GenerationMaintenanceQuery) {
    return selectGenerationCandidates(await this.readSnapshot(), query);
  }

  async readCreditExpiryUsers(query: CreditExpiryQuery): Promise<string[]> {
    return selectCreditExpiryUsers(await this.readSnapshot(), query);
  }

  async readExpiredReferenceImageCandidates(query: ExpiredReferenceImageQuery): Promise<Array<{ id: string }>> {
    return selectExpiredReferenceImageCandidates(await this.readSnapshot(), query);
  }

  async trimOperationalIncidents(keep: number): Promise<number> {
    if (!Number.isSafeInteger(keep) || keep < 0) throw new RangeError("Invalid incident retention limit");
    return this.update((data) => {
      const incidents = data.operationalIncidents ?? [];
      const removed = Math.max(0, incidents.length - keep);
      if (removed)
        data.operationalIncidents = incidents
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id))
          .slice(0, keep);
      return removed;
    });
  }

  async readUserRecords(query: UserRecordsQuery): Promise<UserRecordsData> {
    const data = await this.readSnapshot();
    const byCreated = <T extends { createdAt: string; id: string }>(items: T[]) =>
      items.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    return structuredClone({
      creditAccounts: query.creditAccount ? data.creditAccounts.filter((row) => row.userId === query.userId) : [],
      creditLedgerEntries:
        query.ledgerLimit === undefined
          ? []
          : byCreated(data.creditLedgerEntries.filter((row) => row.userId === query.userId)).slice(
              0,
              query.ledgerLimit
            ),
      safetyEvents:
        query.safetyEventLimit === undefined
          ? []
          : byCreated(data.safetyEvents.filter((row) => row.userId === query.userId)).slice(0, query.safetyEventLimit),
      sessions: query.sessions
        ? data.sessions
            .filter((row) => row.userId === query.userId && Date.parse(row.expiresAt) > Date.now())
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.token.localeCompare(a.token))
        : []
    });
  }

  async readImages(query: ImagesQuery): Promise<ImagesData> {
    const data = await this.readSnapshot();
    const imageProjects = query.projectId
      ? data.imageProjects.filter(
          (project) => project.id === query.projectId && project.userId === query.userId && !project.archivedAt
        )
      : [];
    const favoriteIds = new Set(
      data.imageFavorites.filter((item) => item.userId === query.userId).map((item) => item.imageId)
    );
    const search = query.search?.trim().toLowerCase();
    const matchingTaskIds = new Set(
      search
        ? data.generationTasks
            .filter((task) => task.userId === query.userId && task.prompt.toLowerCase().includes(search))
            .map((task) => task.id)
        : []
    );
    const order = query.sort === "oldest" ? 1 : -1;
    const matching =
      query.projectId && !imageProjects.length
        ? []
        : data.generatedImages
            .filter(
              (image) =>
                image.userId === query.userId &&
                !image.deletedAt &&
                image.visibility !== "HIDDEN" &&
                (!query.imageId || image.id === query.imageId) &&
                (!query.projectId || image.projectId === query.projectId) &&
                (!query.ungrouped || image.projectId === null) &&
                (query.favorite === undefined || favoriteIds.has(image.id) === query.favorite) &&
                (!search ||
                  image.generationMetadata.prompt.toLowerCase().includes(search) ||
                  matchingTaskIds.has(image.taskId))
            )
            .sort((a, b) => order * (a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)));
    const generatedImages = matching.slice(query.offset, query.offset + query.limit);
    const imageIds = new Set(generatedImages.map((image) => image.id));
    const taskIds = new Set(query.imageId ? generatedImages.map((image) => image.taskId) : []);
    return structuredClone({
      generatedImages,
      imageProjects,
      imageFavorites: data.imageFavorites.filter((item) => item.userId === query.userId && imageIds.has(item.imageId)),
      generationTasks: data.generationTasks.filter((task) => task.userId === query.userId && taskIds.has(task.id)),
      creditLedgerEntries: data.creditLedgerEntries.filter(
        (entry) =>
          entry.userId === query.userId &&
          entry.sourceType === "TASK" &&
          entry.type === "REFUND" &&
          taskIds.has(entry.sourceId)
      ),
      total: matching.length
    });
  }

  async readImageProjects(userId: string): Promise<ImageProjectView[]> {
    const data = await this.readSnapshot();
    return structuredClone(
      data.imageProjects
        .filter((project) => project.userId === userId && !project.archivedAt)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id))
        .map((project) => {
          const images = data.generatedImages
            .filter(
              (image) =>
                image.userId === userId &&
                image.projectId === project.id &&
                !image.deletedAt &&
                image.visibility !== "HIDDEN"
            )
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
          const cover = images.find((image) => image.id === project.coverImageId) ?? images[0];
          return { ...project, imageCount: images.length, coverThumbnailUrl: cover?.thumbnailUrl ?? null };
        })
    );
  }

  async readPendingGenerationTasks(query: PendingGenerationTasksQuery): Promise<PendingGenerationTask[]> {
    const { after } = query;
    return (await this.readSnapshot()).generationTasks
      .filter((task) => task.status === "PENDING" && (!after || comparePendingPosition(task, after) > 0))
      .sort(comparePendingPosition)
      .slice(0, query.limit)
      .map(({ id, userId, createdAt }) => ({ id, userId, createdAt }));
  }

  async readOrders(query: OrdersQuery): Promise<{ orders: StoreData["orders"]; plans: Plan[] }> {
    const data = await this.readSnapshot();
    const orders = data.orders
      .filter((order) => order.userId === query.userId && (!query.orderId || order.id === query.orderId))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
      .slice(0, query.limit ?? Number.POSITIVE_INFINITY);
    const planIds = new Set(query.orderId ? orders.map((order) => order.planId) : []);
    return structuredClone({ orders, plans: data.plans.filter((plan) => planIds.has(plan.id)) });
  }

  async readActivePlans(): Promise<Plan[]> {
    return structuredClone(
      (await this.readSnapshot()).plans
        .filter((plan) => plan.status === "ACTIVE")
        .sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id))
    );
  }

  async closeExpiredUserOrders(userId: string, cutoff: string, now: string): Promise<number> {
    const matches = (order: StoreData["orders"][number]) =>
      order.userId === userId && order.status === "PENDING" && order.createdAt <= cutoff;
    if (!(await this.readSnapshot()).orders.some(matches)) return 0;
    return this.update((data) => {
      const expired = data.orders.filter(matches);
      for (const order of expired) {
        order.status = "CLOSED";
        order.updatedAt = now;
      }
      return expired.length;
    });
  }

  async readGenerationStream(query: GenerationStreamQuery): Promise<GenerationStreamData> {
    return projectGenerationStream(await this.readSnapshot(), query);
  }

  private async readSnapshot(): Promise<StoreData> {
    // 原子替换的文件句柄对应同一份快照；仅在其他进程写入后重新解析。
    const file = await open(this.filePath, "r").catch(async (error: unknown) => {
      if (!isNodeError(error, "ENOENT")) throw error;
      await this.ensureInitialized();
      return open(this.filePath, "r");
    });
    try {
      const stat = await file.stat({ bigint: true });
      const version = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
      if (this.streamCache?.version === version) return this.streamCache.data;
      if (this.snapshotRead?.version === version) return await this.snapshotRead.promise;
      const promise = file
        .readFile("utf8")
        .then((content) => normalizeStoreData(JSON.parse(content) as Partial<StoreData>));
      this.snapshotRead = { version, promise };
      try {
        const data = await promise;
        if (this.snapshotRead?.promise === promise) this.streamCache = { version, data };
        return data;
      } finally {
        if (this.snapshotRead?.promise === promise) this.snapshotRead = undefined;
      }
    } finally {
      await file.close();
    }
  }

  async updateGenerationProgress(write: GenerationProgressWrite): Promise<void> {
    await this.update((data) => {
      const task = data.generationTasks.find((item) => item.id === write.taskId);
      if (!task || task.status !== "RUNNING" || task.startedAt !== write.startedAt) return;
      if ((task.progress?.sequence ?? 0) >= (write.progress.sequence ?? 0)) return;
      task.progress = structuredClone(write.progress);
      task.updatedAt = write.progress.updatedAt;
    });
  }

  async write(data: StoreData): Promise<void> {
    await withFileLock(this.filePath, async () => {
      await this.writeUnlocked(data);
    });
  }

  async update<T>(mutate: (data: StoreData) => T | Promise<T>): Promise<T> {
    return this.serialized(async (data) => mutate(data));
  }

  async updateScoped<T>(scope: StoreScope, mutate: (data: StoreData) => T | Promise<T>): Promise<T> {
    // 与 Prisma 相同的投影与防漏读保护，JSON 下的接口测试即可覆盖 scope 声明是否完整。
    return this.serialized(async (data) => {
      const scoped = projectStoreScope(data, scope);
      const before = structuredClone(scoped);
      const result = await mutate(guardStoreScope(scoped, scope));
      applyStoreDiff(data, before, scoped);
      return result;
    });
  }

  private async serialized<T>(operation: (data: StoreData) => Promise<T>): Promise<T> {
    let result: T | undefined;
    const run = this.updateChain.then(async () => {
      await withFileLock(this.filePath, async () => {
        await this.ensureInitializedUnlocked();
        const data = await this.readUnlocked();
        result = await operation(data);
        await this.writeUnlocked(data);
      });
    });
    this.updateChain = run.then(
      () => undefined,
      () => undefined
    );
    await run;
    return result as T;
  }

  private async readUnlocked(): Promise<StoreData> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const content = await readFile(this.filePath, "utf8");
        return normalizeStoreData(JSON.parse(content) as Partial<StoreData>);
      } catch (error) {
        if (attempt === 2 || !(error instanceof SyntaxError)) {
          throw error;
        }
        await sleep(20);
      }
    }
    throw new Error("JSON store read failed");
  }

  private async writeUnlocked(data: StoreData): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const content = JSON.stringify(data, null, 2) + "\n";
    const temporaryPath = this.filePath + "." + process.pid + "." + Date.now() + "." + randomUUID() + ".tmp";
    // 独占创建成功后才拥有此临时文件，不能删除碰巧已存在的文件。
    const handle = await open(temporaryPath, "wx");
    try {
      await handle.writeFile(content, "utf8");
      await handle.close();
      // 每次只重试替换同一份快照，不重跑业务变更，也不删除正式数据库。
      await retryTransientFileOperation(() => rename(temporaryPath, this.filePath));
    } catch (error) {
      await handle.close().catch(() => undefined);
      try {
        await retryTransientFileOperation(async () => {
          try {
            await unlink(temporaryPath);
          } catch (cleanupError) {
            if (!isNodeError(cleanupError, "ENOENT")) throw cleanupError;
          }
        });
      } catch (cleanupError) {
        warnTemporaryCleanupFailure(temporaryPath, cleanupError);
      }
      throw error;
    }
    // 回收失败不能把已经提交成功的业务写入误报为失败。
    await this.cleanupStaleTemporaryFiles();
  }

  private async cleanupStaleTemporaryFiles(): Promise<void> {
    const now = Date.now();
    if (now < this.nextTemporaryCleanupAt) return;
    this.nextTemporaryCleanupAt = now + JSON_STORE_TEMP_CLEANUP_INTERVAL_MS;
    try {
      // 正式数据库不可读时保留崩溃快照，供恢复使用；调用者始终持有该库的写锁。
      await this.readUnlocked();
      const directory = dirname(this.filePath);
      const prefix = basename(this.filePath) + ".";
      const cutoff = now - JSON_STORE_TEMP_MIN_AGE_MS;
      let attempted = 0;
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.startsWith(prefix)) continue;
        const match = /^([1-9]\d*)\.(\d+)\.[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.tmp$/i.exec(
          entry.name.slice(prefix.length)
        );
        if (!match) continue;
        const ownerPid = Number(match[1]);
        const createdAt = Number(match[2]);
        if (
          !Number.isSafeInteger(ownerPid) ||
          ownerPid > 0x7fffffff ||
          !Number.isSafeInteger(createdAt) ||
          createdAt <= 0 ||
          createdAt > cutoff ||
          !isProcessDefinitelyExited(ownerPid)
        )
          continue;
        const temporaryPath = join(directory, entry.name);
        try {
          const metadata = await lstat(temporaryPath);
          if (!metadata.isFile() || metadata.mtimeMs > cutoff) continue;
          attempted += 1;
          // 每个旧文件只尝试一次，避免占用写锁等待整批重试。
          await unlink(temporaryPath);
        } catch (error) {
          if (!isNodeError(error, "ENOENT")) warnTemporaryCleanupFailure(temporaryPath, error);
        }
        if (attempted >= JSON_STORE_TEMP_CLEANUP_BATCH_SIZE) break;
      }
    } catch (error) {
      warnTemporaryCleanupFailure(this.filePath, error);
    }
  }

  private async ensureInitialized(): Promise<void> {
    await withFileLock(this.filePath, async () => {
      await this.ensureInitializedUnlocked();
      await this.cleanupStaleTemporaryFiles();
    });
  }

  private async ensureInitializedUnlocked(): Promise<void> {
    try {
      await readFile(this.filePath, "utf8");
    } catch (error) {
      if (!isNodeError(error, "ENOENT")) {
        throw error;
      }
      await this.writeUnlocked(createInitialData());
    }
  }
}

class DevelopmentFallbackStore implements Store {
  private activeFallback: Store | null = null;

  constructor(
    private readonly primary: Store,
    private readonly fallback: Store
  ) {}

  async initialize(): Promise<void> {
    return this.run((store) => store.initialize());
  }

  async readSession(token: string): Promise<SessionIdentity | null> {
    return this.run((store) => store.readSession(token));
  }

  async readGenerationTasks(query: GenerationTasksQuery): Promise<GenerationTasksData> {
    return this.run((store) => store.readGenerationTasks(query));
  }

  async readGenerationWaitSnapshot(query: GenerationWaitSnapshotQuery): Promise<GenerationWaitSnapshot> {
    return this.run((store) => store.readGenerationWaitSnapshot(query));
  }

  async readConversations(query: ConversationsQuery): Promise<{ conversations: Conversation[]; total: number }> {
    return this.run((store) => store.readConversations(query));
  }

  async readGenerationMaintenanceCandidates(query: GenerationMaintenanceQuery) {
    return this.run((store) => store.readGenerationMaintenanceCandidates(query));
  }

  async readCreditExpiryUsers(query: CreditExpiryQuery): Promise<string[]> {
    return this.run((store) => store.readCreditExpiryUsers(query));
  }

  async readExpiredReferenceImageCandidates(query: ExpiredReferenceImageQuery): Promise<Array<{ id: string }>> {
    return this.run((store) => store.readExpiredReferenceImageCandidates(query));
  }

  async trimOperationalIncidents(keep: number): Promise<number> {
    return this.run((store) => store.trimOperationalIncidents(keep));
  }

  async readUserRecords(query: UserRecordsQuery): Promise<UserRecordsData> {
    return this.run((store) => store.readUserRecords(query));
  }

  async readImages(query: ImagesQuery): Promise<ImagesData> {
    return this.run((store) => store.readImages(query));
  }

  async readImageProjects(userId: string): Promise<ImageProjectView[]> {
    return this.run((store) => store.readImageProjects(userId));
  }

  async readPendingGenerationTasks(query: PendingGenerationTasksQuery): Promise<PendingGenerationTask[]> {
    return this.run((store) => store.readPendingGenerationTasks(query));
  }

  async readOrders(query: OrdersQuery): Promise<{ orders: StoreData["orders"]; plans: Plan[] }> {
    return this.run((store) => store.readOrders(query));
  }

  async readActivePlans(): Promise<Plan[]> {
    return this.run((store) => store.readActivePlans());
  }

  async closeExpiredUserOrders(userId: string, cutoff: string, now: string): Promise<number> {
    return this.run((store) => store.closeExpiredUserOrders(userId, cutoff, now));
  }

  async read(): Promise<StoreData> {
    return this.run((store) => store.read());
  }

  async readAdminData<K extends AdminReadKind>(
    kind: K,
    query: AdminReadQueryMap[K]["query"]
  ): Promise<AdminReadQueryMap[K]["result"]> {
    return this.run((store) => store.readAdminData(kind, query));
  }

  async readGenerationStream(query: GenerationStreamQuery): Promise<GenerationStreamData> {
    return this.run((store) => store.readGenerationStream(query));
  }

  async updateGenerationProgress(write: GenerationProgressWrite): Promise<void> {
    return this.run((store) => store.updateGenerationProgress(write));
  }

  async write(data: StoreData): Promise<void> {
    return this.run((store) => store.write(data));
  }

  async update<T>(mutate: (data: StoreData) => T | Promise<T>): Promise<T> {
    return this.run((store) => store.update(mutate));
  }

  async updateScoped<T>(scope: StoreScope, mutate: (data: StoreData) => T | Promise<T>): Promise<T> {
    return this.run((store) => store.updateScoped(scope, mutate));
  }

  private async run<T>(operation: (store: Store) => Promise<T>): Promise<T> {
    if (this.activeFallback) {
      return operation(this.activeFallback);
    }

    try {
      return await operation(this.primary);
    } catch (error) {
      if (!isPrismaUnavailableError(error)) {
        throw error;
      }
      this.activeFallback = this.fallback;
      return operation(this.activeFallback);
    }
  }
}

export class PrismaStore implements Store {
  private readonly prisma: PrismaClient;
  private updateChain: Promise<void> = Promise.resolve();
  private initialization?: Promise<void>;

  constructor(prisma = new PrismaClient()) {
    this.prisma = prisma;
  }

  async initialize(): Promise<void> {
    await this.ensureSeeded();
  }

  async readSession(token: string): Promise<SessionIdentity | null> {
    const session = await this.prisma.session.findUnique({ where: { token }, include: { user: true } });
    if (!session || session.expiresAt.getTime() <= Date.now()) return null;
    return { user: userFromRow(session.user), expiresAt: session.expiresAt.toISOString() };
  }

  async readGenerationTasks(query: GenerationTasksQuery): Promise<GenerationTasksData> {
    return this.prisma.$transaction(
      async (tx) => {
        const where = {
          userId: query.userId,
          ...(query.conversationId
            ? { conversationId: query.conversationId }
            : query.legacyOnly
              ? { conversationId: null }
              : {}),
          ...(query.taskId ? { id: query.taskId } : query.taskIds ? { id: { in: query.taskIds } } : {}),
          ...(query.status ? { status: query.status } : {})
        };
        const [rows, total] = await Promise.all([
          tx.generationTask.findMany({
            where,
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            skip: query.offset,
            take: query.limit
          }),
          tx.generationTask.count({ where })
        ]);
        const ids = rows.map((task) => task.id);
        const [images, entries] = ids.length
          ? await Promise.all([
              query.includeImages
                ? tx.generatedImage.findMany({
                    where: {
                      userId: query.userId,
                      taskId: { in: ids },
                      deletedAt: null,
                      visibility: { not: "HIDDEN" }
                    },
                    include: { favorites: { where: { userId: query.userId }, select: { userId: true } } }
                  })
                : [],
              tx.creditLedgerEntry.findMany({
                where: { userId: query.userId, sourceType: "TASK", sourceId: { in: ids }, type: "REFUND" }
              })
            ])
          : [[], []];
        const generationTasks = rows.map(generationTaskFromRow);
        return {
          generationTasks,
          generatedImages: images.map((image) => ({
            ...generatedImageFromRow(image, generationTasks),
            favorite: image.favorites?.some((favorite) => favorite.userId === image.userId) ?? false
          })),
          creditLedgerEntries: entries.map(creditLedgerEntryFromRow),
          total
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 5_000 }
    );
  }

  async readGenerationWaitSnapshot(query: GenerationWaitSnapshotQuery): Promise<GenerationWaitSnapshot> {
    return this.prisma.$transaction(
      async (tx) => {
        const row = await tx.generationTask.findFirst({ where: { id: query.taskId, userId: query.userId } });
        if (!row) return { task: null, pendingAheadCount: null, sampleWaitMs: [] };
        const task = generationTaskFromRow(row);
        if (task.status !== "PENDING") return { task, pendingAheadCount: null, sampleWaitMs: [] };

        const channel = generationMetadataFromTask(task).channel;
        const currentCreatedAt = new Date(task.createdAt);
        const [pendingAheadCount, sampleRows] = await Promise.all([
          tx.generationTask.count({
            where: {
              status: "PENDING",
              OR: [{ createdAt: { lt: currentCreatedAt } }, { createdAt: currentCreatedAt, id: { lt: task.id } }]
            }
          }),
          channel
            ? tx.generationTask.findMany({
                where: {
                  modelProvider: task.modelProvider,
                  modelName: task.modelName,
                  startedAt: { gte: new Date(query.since) },
                  OR: [
                    { modelSnapshot: { path: ["model", "primaryChannel"], equals: channel } },
                    { modelSnapshot: { path: ["channels", "0", "name"], equals: channel } }
                  ]
                },
                orderBy: [{ startedAt: "desc" }, { id: "desc" }],
                take: Math.min(1000, query.sampleLimit)
              })
            : Promise.resolve([])
        ]);
        const sampleWaitMs = sampleRows
          .map(generationTaskFromRow)
          .filter((sample) => generationMetadataFromTask(sample).channel === channel)
          .slice(0, query.sampleLimit)
          .map((sample) => Date.parse(sample.startedAt!) - Date.parse(sample.createdAt))
          .filter((duration) => Number.isFinite(duration) && duration >= 0);
        return { task, pendingAheadCount, sampleWaitMs };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 5_000 }
    );
  }

  async readGenerationMaintenanceCandidates(query: GenerationMaintenanceQuery) {
    return readPrismaGenerationCandidates(this.prisma, query);
  }

  async readExpiredReferenceImageCandidates(query: ExpiredReferenceImageQuery): Promise<Array<{ id: string }>> {
    return readPrismaExpiredReferenceImageCandidates(this.prisma, query);
  }

  async readConversations(query: ConversationsQuery): Promise<{ conversations: Conversation[]; total: number }> {
    return this.prisma.$transaction(
      async (tx) => {
        const where: Prisma.ConversationWhereInput = {
          userId: query.userId,
          ...(query.conversationId ? { id: query.conversationId } : {}),
          ...(query.includeArchived ? {} : { archivedAt: null }),
          ...(query.search ? { title: { contains: query.search, mode: "insensitive" } } : {})
        };
        const [rows, total] = await Promise.all([
          tx.conversation.findMany({
            where,
            orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
            skip: query.offset,
            take: query.limit
          }),
          tx.conversation.count({ where })
        ]);
        return { conversations: rows.map(conversationFromRow), total };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 5_000 }
    );
  }

  async readCreditExpiryUsers(query: CreditExpiryQuery): Promise<string[]> {
    return readPrismaCreditExpiryUsers(this.prisma, query);
  }

  async trimOperationalIncidents(keep: number): Promise<number> {
    return this.serialized((tx) => trimPrismaIncidents(tx, keep));
  }

  async readUserRecords(query: UserRecordsQuery): Promise<UserRecordsData> {
    const [creditAccounts, entries, events, sessions] = await Promise.all([
      query.creditAccount ? this.prisma.userCreditAccount.findMany({ where: { userId: query.userId } }) : [],
      query.ledgerLimit === undefined
        ? []
        : this.prisma.creditLedgerEntry.findMany({
            where: { userId: query.userId },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: query.ledgerLimit
          }),
      query.safetyEventLimit === undefined
        ? []
        : this.prisma.safetyEvent.findMany({
            where: { userId: query.userId },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: query.safetyEventLimit
          }),
      query.sessions
        ? this.prisma.session.findMany({
            where: { userId: query.userId, expiresAt: { gt: new Date() } },
            orderBy: [{ createdAt: "desc" }, { token: "desc" }]
          })
        : []
    ]);
    return {
      creditAccounts: creditAccounts.map(creditAccountFromRow),
      creditLedgerEntries: entries.map(creditLedgerEntryFromRow),
      safetyEvents: events.map((event) => ({
        id: event.id,
        userId: event.userId,
        targetType: event.targetType as StoreData["safetyEvents"][number]["targetType"],
        targetId: event.targetId,
        status: event.status,
        reasonCode: event.reasonCode,
        reasonMessage: event.reasonMessage,
        provider: event.provider,
        createdAt: event.createdAt.toISOString()
      })),
      sessions: sessions.map((session) => ({
        token: session.token,
        userId: session.userId,
        createdAt: session.createdAt.toISOString(),
        expiresAt: session.expiresAt.toISOString()
      }))
    };
  }

  async readImages(query: ImagesQuery): Promise<ImagesData> {
    return this.prisma.$transaction(
      async (tx) => {
        // Prisma contains 使用 LIKE；转义通配符，使查询与 JSON 的字面子串匹配一致。
        const search = query.search?.trim().replace(/[\\%_]/g, "\\$&");
        const order = query.sort === "oldest" ? "asc" : "desc";
        const projects = query.projectId
          ? await tx.imageProject.findMany({ where: { id: query.projectId, userId: query.userId, archivedAt: null } })
          : [];
        const imageProjects = projects.map(imageProjectFromRow);
        if (query.projectId && !projects.length) {
          return {
            generatedImages: [],
            generationTasks: [],
            creditLedgerEntries: [],
            imageFavorites: [],
            imageProjects,
            total: 0
          };
        }
        const where: Prisma.GeneratedImageWhereInput = {
          userId: query.userId,
          deletedAt: null,
          visibility: { not: "HIDDEN" },
          ...(query.imageId ? { id: query.imageId } : {}),
          ...(query.projectId ? { projectId: query.projectId } : query.ungrouped ? { projectId: null } : {}),
          ...(search
            ? {
                OR: [
                  { generationMetadata: { path: ["prompt"], string_contains: search, mode: "insensitive" as const } },
                  { task: { userId: query.userId, prompt: { contains: search, mode: "insensitive" as const } } }
                ]
              }
            : {}),
          ...(query.favorite === undefined
            ? {}
            : {
                favorites: query.favorite ? { some: { userId: query.userId } } : { none: { userId: query.userId } }
              })
        };
        const [rows, total] = await Promise.all([
          tx.generatedImage.findMany({
            where,
            orderBy: [{ createdAt: order }, { id: order }],
            skip: query.offset,
            take: query.limit,
            include: { favorites: { where: { userId: query.userId } }, task: true }
          }),
          tx.generatedImage.count({ where })
        ]);
        // 旧图片可能缺少元数据；仅关联当前页任务恢复兼容字段，绝不读取全部任务。
        const generationTasks = rows
          .map((image) => generationTaskFromRow(image.task))
          .filter((task) => task.userId === query.userId);
        const taskIds = [...new Set(generationTasks.map((task) => task.id))];
        const entries =
          query.imageId && taskIds.length
            ? await tx.creditLedgerEntry.findMany({
                where: { userId: query.userId, sourceType: "TASK", type: "REFUND", sourceId: { in: taskIds } }
              })
            : [];
        return {
          generatedImages: rows.map((image) => generatedImageFromRow(image, generationTasks)),
          generationTasks: query.imageId ? generationTasks : [],
          creditLedgerEntries: entries.map(creditLedgerEntryFromRow),
          imageFavorites: rows.flatMap((image) =>
            image.favorites.map((favorite) => ({
              userId: favorite.userId,
              imageId: favorite.imageId,
              createdAt: favorite.createdAt.toISOString()
            }))
          ),
          imageProjects,
          total
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 5_000 }
    );
  }

  async readImageProjects(userId: string): Promise<ImageProjectView[]> {
    return this.prisma.$transaction(
      async (tx) => {
        const visible = { userId, deletedAt: null, visibility: { not: "HIDDEN" as const } };
        const projects = await tx.imageProject.findMany({
          where: { userId, archivedAt: null },
          orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
          include: {
            _count: { select: { images: { where: visible } } },
            images: {
              where: visible,
              orderBy: [{ createdAt: "desc" }, { id: "desc" }],
              take: 1,
              select: { id: true, projectId: true, thumbnailUrl: true, publicUrl: true }
            }
          }
        });
        const coverIds = projects.flatMap((project) => (project.coverImageId ? [project.coverImageId] : []));
        const covers = coverIds.length
          ? await tx.generatedImage.findMany({
              where: { ...visible, id: { in: coverIds } },
              select: { id: true, projectId: true, thumbnailUrl: true, publicUrl: true }
            })
          : [];
        return projects.map((project) => {
          const cover =
            covers.find((image) => image.id === project.coverImageId && image.projectId === project.id) ??
            project.images[0];
          return {
            ...imageProjectFromRow(project),
            imageCount: project._count.images,
            coverThumbnailUrl: cover ? (cover.thumbnailUrl ?? cover.publicUrl ?? "") : null
          };
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 5_000 }
    );
  }

  async readPendingGenerationTasks(query: PendingGenerationTasksQuery): Promise<PendingGenerationTask[]> {
    const { after } = query;
    const rows = await this.prisma.generationTask.findMany({
      where: {
        status: "PENDING",
        ...(after
          ? {
              OR: [
                { createdAt: { gt: new Date(after.createdAt) } },
                { createdAt: new Date(after.createdAt), id: { gt: after.id } }
              ]
            }
          : {})
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: query.limit,
      select: { id: true, userId: true, createdAt: true }
    });
    return rows.map((task) => ({ id: task.id, userId: task.userId, createdAt: task.createdAt.toISOString() }));
  }

  async readOrders(query: OrdersQuery): Promise<{ orders: StoreData["orders"]; plans: Plan[] }> {
    const rows = await this.prisma.order.findMany({
      where: { userId: query.userId, ...(query.orderId ? { id: query.orderId } : {}) },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      ...(query.limit === undefined ? {} : { take: query.limit }),
      include: { plan: !!query.orderId }
    });
    return { orders: rows.map(orderFromRow), plans: query.orderId ? rows.map((order) => planFromRow(order.plan)) : [] };
  }

  async readActivePlans(): Promise<Plan[]> {
    return (
      await this.prisma.plan.findMany({ where: { status: "ACTIVE" }, orderBy: [{ sortOrder: "asc" }, { id: "asc" }] })
    ).map(planFromRow);
  }

  async closeExpiredUserOrders(userId: string, cutoff: string, now: string): Promise<number> {
    const where = { userId, status: "PENDING" as const, createdAt: { lte: new Date(cutoff) } };
    if (!(await this.prisma.order.findFirst({ where, select: { id: true } }))) return 0;
    // 仅实际过期关闭需要与旧 Store 写事务协调；普通订单读取不占用全局写锁。
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe("SELECT pg_advisory_xact_lock(73341001)");
        return (await tx.order.updateMany({ where, data: { status: "CLOSED", updatedAt: new Date(now) } })).count;
      },
      { timeout: 5_000 }
    );
  }

  async read(): Promise<StoreData> {
    await this.ensureSeeded();
    return this.readFromClient(this.prisma);
  }

  async readAdminData<K extends AdminReadKind>(
    kind: K,
    query: AdminReadQueryMap[K]["query"]
  ): Promise<AdminReadQueryMap[K]["result"]> {
    // 多个详情/计数查询共享只读快照；不获取全局写锁，也不加载无关实体。
    return this.prisma.$transaction((tx) => readPrismaAdminData(tx, kind, query), {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      timeout: 5_000
    });
  }

  async readGenerationStream(query: GenerationStreamQuery): Promise<GenerationStreamData> {
    // 只读一致性快照，不执行种子检查，也不争用 Store 写事务的 advisory lock。
    return this.prisma.$transaction(
      async (tx) => {
        const sessions = await tx.session.findMany({
          where: { token: { in: query.sessionTokens }, expiresAt: { gt: new Date() } },
          select: { token: true, userId: true, expiresAt: true, user: { select: { status: true } } }
        });
        const userIds = [
          ...new Set(sessions.filter((session) => session.user.status === "ACTIVE").map((session) => session.userId))
        ];
        const tasks = userIds.length
          ? await tx.generationTask.findMany({
              where: { id: { in: query.taskIds }, userId: { in: userIds } }
            })
          : [];
        const taskIds = tasks
          .filter((task) => query.knownTaskVersions?.[task.id] !== generationTaskVersion(generationTaskFromRow(task)))
          .map((task) => task.id);
        const [images, entries] = taskIds.length
          ? await Promise.all([
              tx.generatedImage.findMany({
                where: {
                  taskId: { in: taskIds },
                  userId: { in: userIds },
                  deletedAt: null,
                  visibility: { not: "HIDDEN" }
                },
                include: { favorites: { where: { userId: { in: userIds } }, select: { userId: true } } }
              }),
              tx.creditLedgerEntry.findMany({
                where: { userId: { in: userIds }, sourceType: "TASK", sourceId: { in: taskIds }, type: "REFUND" }
              })
            ])
          : [[], []];
        const generationTasks = tasks.map(generationTaskFromRow);
        return {
          sessions: sessions.map((session) => ({
            token: session.token,
            userId: session.userId,
            expiresAt: session.expiresAt.toISOString(),
            userStatus: session.user.status
          })),
          generationTasks,
          generatedImages: images.map((image) => ({
            ...generatedImageFromRow(image, generationTasks),
            favorite: image.favorites?.some((favorite) => favorite.userId === image.userId) ?? false
          })),
          creditLedgerEntries: entries.map(creditLedgerEntryFromRow)
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 5_000 }
    );
  }

  async updateGenerationProgress(write: GenerationProgressWrite): Promise<void> {
    // 与原有任务终态事务协调，但只更新一条任务，不读取、克隆或 diff 全库。
    await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe("SELECT pg_advisory_xact_lock(73341001)");
        await tx.generationTask.updateMany({
          where: {
            id: write.taskId,
            status: "RUNNING",
            startedAt: new Date(write.startedAt),
            OR: [
              { progress: { equals: Prisma.DbNull } },
              { progress: { path: ["sequence"], lt: write.progress.sequence ?? 0 } }
            ]
          },
          data: {
            progress: write.progress as unknown as Prisma.InputJsonObject,
            updatedAt: new Date(write.progress.updatedAt)
          }
        });
      },
      { timeout: 5_000 }
    );
  }

  private async readFromClient(client: PrismaClient | Prisma.TransactionClient): Promise<StoreData> {
    const [
      users,
      sessions,
      inviteCodes,
      passwordResetTokens,
      emailVerificationTokens,
      creditAccounts,
      creditLedgerEntries,
      generationTasks,
      conversations,
      referenceImages,
      generatedImages,
      imageFavorites,
      imageProjects,
      plans,
      orders,
      paymentEvents,
      safetyEvents,
      safetyRules,
      safetyAppeals,
      adminAuditLogs,
      operationalIncidents,
      alertNotifications
    ] = await Promise.all([
      client.user.findMany(),
      client.session.findMany(),
      client.inviteCode.findMany(),
      client.passwordResetToken.findMany(),
      client.emailVerificationToken.findMany(),
      client.userCreditAccount.findMany(),
      client.creditLedgerEntry.findMany(),
      client.generationTask.findMany(),
      client.conversation.findMany(),
      client.referenceImage.findMany(),
      client.generatedImage.findMany(),
      client.imageFavorite.findMany(),
      client.imageProject.findMany(),
      client.plan.findMany(),
      client.order.findMany(),
      client.paymentEvent.findMany(),
      client.safetyEvent.findMany(),
      client.safetyRule.findMany(),
      client.safetyAppeal.findMany(),
      client.adminAuditLog.findMany(),
      client.operationalIncident.findMany(),
      client.alertNotification.findMany()
    ]);

    const generationTaskViews: StoreData["generationTasks"] = generationTasks.map(generationTaskFromRow);

    return {
      users: users.map((user) => ({
        id: user.id,
        email: user.email,
        passwordHash: user.passwordHash,
        nickname: user.nickname,
        avatarUrl: user.avatarUrl,
        role: user.role,
        status: user.status,
        emailVerifiedAt: user.emailVerifiedAt?.toISOString() ?? null,
        createdAt: user.createdAt.toISOString(),
        updatedAt: user.updatedAt.toISOString(),
        lastLoginAt: user.lastLoginAt?.toISOString() ?? null
      })),
      inviteCodes: inviteCodes.map((invite) => ({
        ...invite,
        createdAt: invite.createdAt.toISOString(),
        boundAt: invite.boundAt?.toISOString() ?? null,
        revokedAt: invite.revokedAt?.toISOString() ?? null
      })),
      sessions: sessions.map((session) => ({
        token: session.token,
        userId: session.userId,
        createdAt: session.createdAt.toISOString(),
        expiresAt: session.expiresAt.toISOString()
      })),
      passwordResetTokens: passwordResetTokens.map((token) => ({
        id: token.id,
        userId: token.userId,
        tokenHash: token.tokenHash,
        expiresAt: token.expiresAt.toISOString(),
        usedAt: token.usedAt?.toISOString() ?? null,
        createdAt: token.createdAt.toISOString()
      })),
      emailVerificationTokens: emailVerificationTokens.map((token) => ({
        id: token.id,
        userId: token.userId,
        tokenHash: token.tokenHash,
        expiresAt: token.expiresAt.toISOString(),
        usedAt: token.usedAt?.toISOString() ?? null,
        createdAt: token.createdAt.toISOString()
      })),
      creditAccounts: creditAccounts.map(creditAccountFromRow),
      creditLedgerEntries: creditLedgerEntries.map(creditLedgerEntryFromRow),
      generationTasks: generationTaskViews,
      conversations: conversations.map(conversationFromRow),
      referenceImages: referenceImages.map(referenceImageFromRow),
      generatedImages: generatedImages.map((image) => generatedImageFromRow(image, generationTaskViews)),
      imageFavorites: imageFavorites.map((favorite) => ({
        userId: favorite.userId,
        imageId: favorite.imageId,
        createdAt: favorite.createdAt.toISOString()
      })),
      imageProjects: imageProjects.map((project) => ({
        id: project.id,
        userId: project.userId,
        name: project.name,
        description: project.description,
        coverImageId: project.coverImageId,
        createdAt: project.createdAt.toISOString(),
        updatedAt: project.updatedAt.toISOString(),
        archivedAt: project.archivedAt?.toISOString() ?? null
      })),
      plans: plans.map((plan) => ({
        id: plan.id,
        name: plan.name,
        description: plan.description,
        priceCents: plan.priceCents,
        currency: plan.currency,
        credits: plan.credits,
        validDays: plan.validDays,
        status: plan.status,
        sortOrder: plan.sortOrder,
        createdAt: plan.createdAt.toISOString(),
        updatedAt: plan.updatedAt.toISOString()
      })),
      orders: orders.map((order) => ({
        id: order.id,
        userId: order.userId,
        planId: order.planId,
        orderNo: order.orderNo,
        amountCents: order.amountCents,
        currency: order.currency,
        paymentProvider: order.paymentProvider,
        paymentIntentId: order.paymentIntentId,
        status: order.status,
        paidAt: order.paidAt?.toISOString() ?? null,
        createdAt: order.createdAt.toISOString(),
        updatedAt: order.updatedAt.toISOString()
      })),
      paymentEvents: paymentEvents.map((event) => ({
        id: event.id,
        provider: event.provider,
        providerEventId: event.providerEventId,
        orderId: event.orderId,
        eventType: event.eventType,
        payload: event.payload as Record<string, unknown>,
        processedAt: event.processedAt.toISOString(),
        createdAt: event.createdAt.toISOString()
      })),
      safetyEvents: safetyEvents.map((event) => ({
        id: event.id,
        userId: event.userId,
        targetType: event.targetType as StoreData["safetyEvents"][number]["targetType"],
        targetId: event.targetId,
        status: event.status,
        reasonCode: event.reasonCode,
        reasonMessage: event.reasonMessage,
        provider: event.provider,
        createdAt: event.createdAt.toISOString()
      })),
      safetyRules: safetyRules.map(safetyRuleFromRow),
      safetyAppeals: safetyAppeals.map((appeal) => ({
        id: appeal.id,
        userId: appeal.userId,
        safetyEventId: appeal.safetyEventId,
        reason: appeal.reason,
        status: appeal.status as SafetyAppeal["status"],
        adminNote: appeal.adminNote ?? null,
        createdAt: appeal.createdAt.toISOString(),
        resolvedAt: appeal.resolvedAt?.toISOString() ?? null
      })),
      adminAuditLogs: adminAuditLogs.map((log) => ({
        id: log.id,
        adminUserId: log.adminUserId,
        action: log.action,
        targetType: log.targetType,
        targetId: log.targetId,
        reason: log.reason ?? null,
        before: log.before as Record<string, unknown> | null,
        after: log.after as Record<string, unknown> | null,
        ipAddress: log.ipAddress,
        userAgent: log.userAgent,
        createdAt: log.createdAt.toISOString()
      })),
      operationalIncidents: operationalIncidents.map(operationalIncidentFromRow),
      alertNotifications: alertNotifications.map((notification) => ({
        id: notification.id,
        alertId: notification.alertId,
        channel: notification.channel as StoreData["alertNotifications"][number]["channel"],
        status: notification.status as StoreData["alertNotifications"][number]["status"],
        severity: notification.severity as StoreData["alertNotifications"][number]["severity"],
        dedupeKey: notification.dedupeKey,
        message: notification.message,
        createdAt: notification.createdAt.toISOString(),
        sentAt: notification.sentAt.toISOString()
      }))
    };
  }

  async write(data: StoreData): Promise<void> {
    await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe("SELECT pg_advisory_xact_lock(73341001)");
        const before = await this.readFromClient(tx);
        await persistStoreDiff(tx, before, data);
      },
      { timeout: 30_000 }
    );
  }

  async update<T>(mutate: (data: StoreData) => T | Promise<T>): Promise<T> {
    return this.serialized(async (tx) => {
      await this.seedIfEmpty(tx);
      const data = await this.readFromClient(tx);
      const before = structuredClone(data);
      const result = await mutate(data);
      await persistStoreDiff(tx, before, data);
      return result;
    });
  }

  async updateScoped<T>(scope: StoreScope, mutate: (data: StoreData) => T | Promise<T>): Promise<T> {
    await this.ensureSeeded();
    // 仍持有全局写锁：旧 update 以整行绝对值写积分账户，不加锁会互相覆盖；收益来自不再读全库。
    return this.serialized(async (tx) => {
      const data = await this.loadScope(tx, scope);
      const before = structuredClone(data);
      const result = await mutate(guardStoreScope(data, scope));
      await persistStoreDiff(tx, before, data);
      return result;
    });
  }

  private async serialized<T>(operation: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    let result: T | undefined;
    const run = this.updateChain.then(async () => {
      await this.prisma.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe("SELECT pg_advisory_xact_lock(73341001)");
          result = await operation(tx);
        },
        { timeout: 30_000 }
      );
    });
    this.updateChain = run.then(
      () => undefined,
      () => undefined
    );
    await run;
    return result as T;
  }

  private async loadScope(tx: Prisma.TransactionClient, scope: StoreScope): Promise<StoreData> {
    const data = createEmptyStoreData();
    const taskScope = scope.generationTasks;
    if (taskScope && "nextPending" in taskScope) {
      data.generationTasks = (
        await tx.generationTask.findMany({
          where: { status: "PENDING" },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          take: 1
        })
      ).map(generationTaskFromRow);
    } else if (
      taskScope &&
      (taskScope.ids?.length || taskScope.clientRequestIds?.length || taskScope.referenceImageIds?.length)
    ) {
      data.generationTasks = (
        await tx.generationTask.findMany({
          where: {
            ...(taskScope.userId ? { userId: taskScope.userId } : {}),
            OR: [
              ...(taskScope.ids?.length ? [{ id: { in: taskScope.ids } }] : []),
              ...(taskScope.clientRequestIds?.length ? [{ clientRequestId: { in: taskScope.clientRequestIds } }] : []),
              ...(taskScope.referenceImageIds?.length
                ? [
                    {
                      referenceImageId: { in: taskScope.referenceImageIds },
                      ...(taskScope.activeReferenceImagesOnly
                        ? { status: { in: ["PENDING" as const, "RUNNING" as const] } }
                        : {})
                    }
                  ]
                : [])
            ]
          }
        })
      ).map(generationTaskFromRow);
    }
    if (taskScope && !("nextPending" in taskScope)) {
      const conversationIds = new Set(taskScope.activeConversationIds ?? []);
      if (taskScope.includeConversationActive) {
        for (const task of data.generationTasks) if (task.conversationId) conversationIds.add(task.conversationId);
      }
      if (conversationIds.size) {
        const active = await tx.generationTask.findMany({
          where: {
            ...(taskScope.userId ? { userId: taskScope.userId } : {}),
            conversationId: { in: [...conversationIds] },
            status: { in: ["PENDING", "RUNNING"] }
          }
        });
        const loadedIds = new Set(data.generationTasks.map((task) => task.id));
        data.generationTasks.push(...active.filter((task) => !loadedIds.has(task.id)).map(generationTaskFromRow));
      }
    }
    if (scope.conversations) {
      const conversationIds = new Set(scope.conversations.ids ?? []);
      if (scope.conversations.loadedTasks) {
        for (const task of data.generationTasks) if (task.conversationId) conversationIds.add(task.conversationId);
      }
      data.conversations = conversationIds.size
        ? (
            await tx.conversation.findMany({
              where: {
                userId: scope.conversations.userId,
                id: { in: [...conversationIds] }
              }
            })
          ).map(conversationFromRow)
        : [];
    }
    const taskIds = data.generationTasks.map((task) => task.id);
    const referenceImageIds = scopedReferenceImageIds(scope, data.generationTasks);
    const referenceContent = scope.referenceImages?.content;
    const activeReferenceImages = scope.referenceImages?.activeForUser;
    const userIds = scope.creditAccounts?.userIds ?? [];
    const openTaskIds = scope.operationalIncidents?.openTaskIds ?? [];
    const [creditAccounts, creditLedgerEntries, referenceImages, safetyRules, operationalIncidents] = await Promise.all(
      [
        userIds.length ? tx.userCreditAccount.findMany({ where: { userId: { in: userIds } } }) : [],
        scope.creditLedgerEntries === "loadedTasks" && taskIds.length
          ? tx.creditLedgerEntry.findMany({
              where: {
                OR: [
                  { sourceType: "TASK", sourceId: { in: taskIds } },
                  { idempotencyKey: { in: taskIds.map((id) => `task-refund:${id}`) } }
                ]
              }
            })
          : typeof scope.creditLedgerEntries === "object" && scope.creditLedgerEntries.userIds.length
            ? tx.creditLedgerEntry.findMany({ where: { userId: { in: scope.creditLedgerEntries.userIds } } })
            : [],
        referenceImageIds.length || referenceContent || activeReferenceImages
          ? tx.referenceImage.findMany({
              where: {
                OR: [
                  ...(referenceImageIds.length ? [{ id: { in: referenceImageIds } }] : []),
                  ...(referenceContent
                    ? [{ userId: referenceContent.userId, contentHash: referenceContent.hash }]
                    : []),
                  ...(activeReferenceImages
                    ? [
                        {
                          userId: activeReferenceImages.userId,
                          deletedAt: null,
                          expiresAt: { gt: new Date(activeReferenceImages.now) }
                        }
                      ]
                    : [])
                ]
              }
            })
          : [],
        scope.safetyRules === "active" ? tx.safetyRule.findMany({ where: { status: "ACTIVE" } }) : [],
        openTaskIds.length
          ? tx.operationalIncident.findMany({ where: { status: "OPEN", taskId: { in: openTaskIds } } })
          : []
      ]
    );
    data.creditAccounts = creditAccounts.map(creditAccountFromRow);
    data.creditLedgerEntries = creditLedgerEntries.map(creditLedgerEntryFromRow);
    data.referenceImages = referenceImages.map(referenceImageFromRow);
    data.safetyRules = safetyRules.map(safetyRuleFromRow);
    data.operationalIncidents = operationalIncidents.map(operationalIncidentFromRow);
    if (typeof scope.generatedImages === "object" && scope.generatedImages.ids.length) {
      data.generatedImages = (
        await tx.generatedImage.findMany({ where: { id: { in: scope.generatedImages.ids } } })
      ).map((image) => generatedImageFromRow(image, data.generationTasks));
    }
    return data;
  }

  private async ensureSeeded(): Promise<void> {
    // 每个 Store 实例只初始化一次；失败后允许重试，日常只读不再反复获取全局锁。
    this.initialization ??= this.prisma
      .$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe("SELECT pg_advisory_xact_lock(73341001)");
          await this.seedIfEmpty(tx);
        },
        { timeout: 30_000 }
      )
      .catch((error) => {
        this.initialization = undefined;
        throw error;
      });
    await this.initialization;
  }

  private async seedIfEmpty(tx: Prisma.TransactionClient): Promise<void> {
    if ((await tx.user.count()) > 0) {
      return;
    }
    const before = await this.readFromClient(tx);
    await persistStoreDiff(tx, before, createInitialData());
  }
}

function selectAdminData<K extends AdminReadKind>(
  data: StoreData,
  kind: K,
  query: AdminReadQueryMap[K]["query"]
): AdminReadQueryMap[K]["result"] {
  let result: unknown;
  switch (kind) {
    case "users": {
      const input = query as AdminReadQueryMap["users"]["query"];
      const balances = new Map(data.creditAccounts.map((account) => [account.userId, account.balance]));
      const search = input.search?.toLowerCase();
      const matching = data.users
        .filter(
          (user) =>
            (!input.status || user.status === input.status) &&
            (!input.role || user.role === input.role) &&
            (!input.emailVerified || Boolean(user.emailVerifiedAt) === (input.emailVerified === "true")) &&
            (!search || [user.email, user.nickname, user.id].some((value) => value.toLowerCase().includes(search)))
        )
        .sort((left, right) => {
          const leftValue = input.sortBy === "balance" ? (balances.get(left.id) ?? 0) : left[input.sortBy];
          const rightValue = input.sortBy === "balance" ? (balances.get(right.id) ?? 0) : right[input.sortBy];
          if (leftValue === rightValue) return left.id.localeCompare(right.id);
          if (leftValue === null) return 1;
          if (rightValue === null) return -1;
          return (leftValue < rightValue ? -1 : 1) * (input.direction === "asc" ? 1 : -1);
        });
      result = {
        users: matching.slice(input.offset, input.offset + input.limit).map((user) => ({
          ...withoutPassword(user),
          balance: balances.get(user.id) ?? 0
        })),
        total: matching.length
      };
      break;
    }
    case "user": {
      const { userId } = query as AdminReadQueryMap["user"]["query"];
      const user = data.users.find((item) => item.id === userId);
      if (!user) {
        result = null;
        break;
      }
      const orders = data.orders.filter((item) => item.userId === userId).sort(compareCreatedDescending);
      const tasks = data.generationTasks.filter((item) => item.userId === userId).sort(compareCreatedDescending);
      result = {
        user: withoutPassword(user),
        account: data.creditAccounts.find((item) => item.userId === userId),
        stats: {
          totalOrders: orders.length,
          paidOrders: orders.filter((item) => item.status === "PAID").length,
          totalTasks: tasks.length,
          succeededTasks: tasks.filter((item) => item.status === "SUCCEEDED").length,
          totalImages: data.generatedImages.filter((item) => item.userId === userId).length
        },
        recentOrders: orders.slice(0, 10),
        recentTasks: tasks.slice(0, 10)
      };
      break;
    }
    case "tasks": {
      const input = query as AdminReadQueryMap["tasks"]["query"];
      result = data.generationTasks
        .filter(
          (task) =>
            (!input.status || task.status === input.status) &&
            (!input.userId || task.userId === input.userId) &&
            inCreatedRange(task.createdAt, input)
        )
        .sort(compareCreatedDescending)
        .slice(0, input.limit);
      break;
    }
    case "task": {
      const { taskId } = query as AdminReadQueryMap["task"]["query"];
      const task = data.generationTasks.find((item) => item.id === taskId);
      const user = task && data.users.find((item) => item.id === task.userId);
      result =
        task && user
          ? {
              task,
              user: withoutPassword(user),
              images: data.generatedImages.filter((image) => image.taskId === taskId).sort(compareCreatedDescending)
            }
          : null;
      break;
    }
    case "images": {
      const input = query as AdminReadQueryMap["images"]["query"];
      result = data.generatedImages
        .filter(
          (image) =>
            (!input.visibility || image.visibility === input.visibility) &&
            (!input.userId || image.userId === input.userId) &&
            inCreatedRange(image.createdAt, input)
        )
        .sort(compareCreatedDescending)
        .slice(0, input.limit);
      break;
    }
    case "image": {
      const { imageId } = query as AdminReadQueryMap["image"]["query"];
      const image = data.generatedImages.find((item) => item.id === imageId && !item.deletedAt);
      const user = image && data.users.find((item) => item.id === image.userId);
      const task = image && data.generationTasks.find((item) => item.id === image.taskId);
      result = image && user && task ? { image, user: withoutPassword(user), task } : null;
      break;
    }
    case "orders": {
      const input = query as AdminReadQueryMap["orders"]["query"];
      const orderNo = input.orderNo?.toLowerCase();
      result = data.orders
        .filter(
          (order) =>
            (!input.status || order.status === input.status) &&
            (!input.userId || order.userId === input.userId) &&
            (!orderNo || order.orderNo.toLowerCase().includes(orderNo)) &&
            inCreatedRange(order.createdAt, input)
        )
        .sort(compareCreatedDescending)
        .slice(0, input.limit);
      break;
    }
    case "order": {
      const { orderId } = query as AdminReadQueryMap["order"]["query"];
      const order = data.orders.find((item) => item.id === orderId);
      const user = order && data.users.find((item) => item.id === order.userId);
      result =
        order && user
          ? {
              order,
              user: withoutPassword(user),
              plan: data.plans.find((item) => item.id === order.planId),
              paymentEvents: data.paymentEvents
                .filter((item) => item.orderId === orderId)
                .sort(compareCreatedDescending)
            }
          : null;
      break;
    }
    case "plans":
      result = [...data.plans].sort(
        (left, right) => left.sortOrder - right.sortOrder || left.id.localeCompare(right.id)
      );
      break;
    case "auditLogs": {
      const input = query as AdminReadQueryMap["auditLogs"]["query"];
      result = data.adminAuditLogs
        .filter(
          (log) =>
            (!input.adminUserId || log.adminUserId === input.adminUserId) &&
            (!input.action || log.action === input.action) &&
            (!input.targetType || log.targetType === input.targetType) &&
            (!input.targetId || log.targetId === input.targetId)
        )
        .sort(compareCreatedDescending)
        .slice(0, input.limit);
      break;
    }
    case "safetyRules":
      result = [...data.safetyRules].sort(compareCreatedDescending);
      break;
    case "safetyEvents": {
      const input = query as AdminReadQueryMap["safetyEvents"]["query"];
      result = data.safetyEvents
        .filter((event) => !input.status || event.status === input.status)
        .sort(compareCreatedDescending)
        .slice(0, input.limit);
      break;
    }
    case "safetyAppeals": {
      const input = query as AdminReadQueryMap["safetyAppeals"]["query"];
      const appeals = data.safetyAppeals
        .filter(
          (appeal) =>
            (!input.userId || appeal.userId === input.userId) && (!input.status || appeal.status === input.status)
        )
        .sort(compareCreatedDescending);
      result = input.limit === undefined ? appeals : appeals.slice(0, input.limit);
      break;
    }
    case "invites": {
      const emails = new Map(
        data.users.filter((user) => user.status !== "DELETED").map((user) => [user.id, user.email])
      );
      result = data.inviteCodes
        .map((invite) => ({
          id: invite.id,
          suffix: invite.suffix,
          createdAt: invite.createdAt,
          boundAt: invite.boundAt,
          boundEmail: invite.boundUserId ? (emails.get(invite.boundUserId) ?? "已注销账号") : null,
          revokedAt: invite.revokedAt
        }))
        .sort(compareCreatedDescending);
      break;
    }
  }
  return result as AdminReadQueryMap[K]["result"];
}

function inCreatedRange(createdAt: string, query: AdminDateRangeQuery): boolean {
  const timestamp = Date.parse(createdAt);
  return (
    (!query.createdFrom || timestamp >= Date.parse(query.createdFrom)) &&
    (!query.createdTo || timestamp <= Date.parse(query.createdTo))
  );
}

function compareCreatedDescending<T extends { createdAt: string; id: string }>(left: T, right: T): number {
  return right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id);
}

type AdminSafeUserRow = Pick<
  UserRow,
  | "id"
  | "email"
  | "nickname"
  | "avatarUrl"
  | "role"
  | "status"
  | "emailVerifiedAt"
  | "createdAt"
  | "updatedAt"
  | "lastLoginAt"
>;

const adminSafeUserSelect = {
  id: true,
  email: true,
  nickname: true,
  avatarUrl: true,
  role: true,
  status: true,
  emailVerifiedAt: true,
  createdAt: true,
  updatedAt: true,
  lastLoginAt: true
} satisfies Prisma.UserSelect;

function adminSafeUserFromRow(user: AdminSafeUserRow): AdminSafeUser {
  return {
    id: user.id,
    email: user.email,
    nickname: user.nickname,
    avatarUrl: user.avatarUrl,
    role: user.role,
    status: user.status,
    emailVerifiedAt: user.emailVerifiedAt?.toISOString() ?? null,
    createdAt: user.createdAt.toISOString(),
    updatedAt: user.updatedAt.toISOString(),
    lastLoginAt: user.lastLoginAt?.toISOString() ?? null
  };
}

function escapePrismaContains(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

async function readPrismaAdminData<K extends AdminReadKind>(
  tx: Prisma.TransactionClient,
  kind: K,
  query: AdminReadQueryMap[K]["query"]
): Promise<AdminReadQueryMap[K]["result"]> {
  let result: unknown;
  switch (kind) {
    case "users": {
      const input = query as AdminReadQueryMap["users"]["query"];
      const search = input.search ? escapePrismaContains(input.search) : undefined;
      const where: Prisma.UserWhereInput = {
        ...(input.status ? { status: input.status } : {}),
        ...(input.role ? { role: input.role } : {}),
        ...(input.emailVerified ? { emailVerifiedAt: input.emailVerified === "true" ? { not: null } : null } : {}),
        ...(search
          ? {
              OR: [
                { id: { contains: search, mode: "insensitive" } },
                { email: { contains: search, mode: "insensitive" } },
                { nickname: { contains: search, mode: "insensitive" } }
              ]
            }
          : {})
      };
      const orderBy: Prisma.UserOrderByWithRelationInput[] =
        input.sortBy === "lastLoginAt"
          ? [{ lastLoginAt: { sort: input.direction, nulls: "last" } }, { id: "asc" }]
          : [{ createdAt: input.direction }, { id: "asc" }];
      const select = { ...adminSafeUserSelect, creditAccount: { select: { balance: true } } } as const;
      async function readPage() {
        if (input.sortBy !== "balance") {
          return tx.user.findMany({ where, orderBy, skip: input.offset, take: input.limit, select });
        }

        // 缺少积分账户按余额 0 排序；只回查 SQL 已分页筛出的用户。
        const parameters: Array<string | number> = [];
        const bind = (value: string | number) => {
          parameters.push(value);
          return "$" + parameters.length;
        };
        const filters = ["TRUE"];
        if (input.status) filters.push("u.status::text = " + bind(input.status));
        if (input.role) filters.push("u.role::text = " + bind(input.role));
        if (input.emailVerified) {
          filters.push(
            input.emailVerified === "true" ? "u.email_verified_at IS NOT NULL" : "u.email_verified_at IS NULL"
          );
        }
        if (input.search) {
          const searchParameter = bind(input.search.toLowerCase());
          filters.push(
            "(position(lower(" +
              searchParameter +
              ") in lower(u.id)) > 0 OR " +
              "position(lower(" +
              searchParameter +
              ") in lower(u.email)) > 0 OR " +
              "position(lower(" +
              searchParameter +
              ") in lower(u.nickname)) > 0)"
          );
        }
        const limitParameter = bind(input.limit);
        const offsetParameter = bind(input.offset);
        const direction = input.direction === "asc" ? "ASC" : "DESC";
        const sql =
          "SELECT u.id FROM users u LEFT JOIN user_credit_accounts a ON a.user_id = u.id " +
          "WHERE " +
          filters.join(" AND ") +
          " ORDER BY COALESCE(a.balance, 0) " +
          direction +
          ", u.id ASC " +
          "LIMIT " +
          limitParameter +
          " OFFSET " +
          offsetParameter;
        const ids = await tx.$queryRawUnsafe<Array<{ id: string }>>(sql, ...parameters);
        if (!ids.length) return [];
        const rows = await tx.user.findMany({ where: { id: { in: ids.map((row) => row.id) } }, select });
        const positions = new Map(ids.map((row, index) => [row.id, index]));
        return rows.sort((left, right) => positions.get(left.id)! - positions.get(right.id)!);
      }
      const [rows, total] = await Promise.all([readPage(), tx.user.count({ where })]);
      result = {
        users: rows.map(({ creditAccount, ...user }) => ({
          ...adminSafeUserFromRow(user),
          balance: creditAccount?.balance ?? 0
        })),
        total
      };
      break;
    }
    case "user": {
      const { userId } = query as AdminReadQueryMap["user"]["query"];
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { ...adminSafeUserSelect, creditAccount: true }
      });
      if (!user) {
        result = null;
        break;
      }
      const [orders, tasks, totalOrders, paidOrders, totalTasks, succeededTasks, totalImages] = await Promise.all([
        tx.order.findMany({ where: { userId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 10 }),
        tx.generationTask.findMany({ where: { userId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 10 }),
        tx.order.count({ where: { userId } }),
        tx.order.count({ where: { userId, status: "PAID" } }),
        tx.generationTask.count({ where: { userId } }),
        tx.generationTask.count({ where: { userId, status: "SUCCEEDED" } }),
        tx.generatedImage.count({ where: { userId } })
      ]);
      result = {
        user: adminSafeUserFromRow(user),
        account: user.creditAccount ? creditAccountFromRow(user.creditAccount) : undefined,
        stats: { totalOrders, paidOrders, totalTasks, succeededTasks, totalImages },
        recentOrders: orders.map(orderFromRow),
        recentTasks: tasks.map(generationTaskFromRow)
      };
      break;
    }
    case "tasks": {
      const input = query as AdminReadQueryMap["tasks"]["query"];
      const where: Prisma.GenerationTaskWhereInput = {
        ...(input.status ? { status: input.status } : {}),
        ...(input.userId ? { userId: input.userId } : {}),
        ...(input.createdFrom || input.createdTo
          ? {
              createdAt: {
                ...(input.createdFrom ? { gte: new Date(input.createdFrom) } : {}),
                ...(input.createdTo ? { lte: new Date(input.createdTo) } : {})
              }
            }
          : {})
      };
      result = (
        await tx.generationTask.findMany({
          where,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: input.limit
        })
      ).map(generationTaskFromRow);
      break;
    }
    case "task": {
      const { taskId } = query as AdminReadQueryMap["task"]["query"];
      const row = await tx.generationTask.findUnique({
        where: { id: taskId },
        include: {
          user: { select: adminSafeUserSelect },
          images: { orderBy: [{ createdAt: "desc" }, { id: "desc" }] }
        }
      });
      if (!row) {
        result = null;
        break;
      }
      const task = generationTaskFromRow(row);
      result = {
        task,
        user: adminSafeUserFromRow(row.user),
        images: row.images.map((image) => generatedImageFromRow(image, [task]))
      };
      break;
    }
    case "images": {
      const input = query as AdminReadQueryMap["images"]["query"];
      const where: Prisma.GeneratedImageWhereInput = {
        ...(input.visibility ? { visibility: input.visibility } : {}),
        ...(input.userId ? { userId: input.userId } : {}),
        ...(input.createdFrom || input.createdTo
          ? {
              createdAt: {
                ...(input.createdFrom ? { gte: new Date(input.createdFrom) } : {}),
                ...(input.createdTo ? { lte: new Date(input.createdTo) } : {})
              }
            }
          : {})
      };
      const rows = await tx.generatedImage.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: input.limit,
        include: { task: true }
      });
      result = rows.map((image) => generatedImageFromRow(image, [generationTaskFromRow(image.task)]));
      break;
    }
    case "image": {
      const { imageId } = query as AdminReadQueryMap["image"]["query"];
      const row = await tx.generatedImage.findUnique({
        where: { id: imageId, deletedAt: null },
        include: { task: true, user: { select: adminSafeUserSelect } }
      });
      result = row
        ? {
            image: generatedImageFromRow(row, [generationTaskFromRow(row.task)]),
            user: adminSafeUserFromRow(row.user),
            task: generationTaskFromRow(row.task)
          }
        : null;
      break;
    }
    case "orders": {
      const input = query as AdminReadQueryMap["orders"]["query"];
      const where: Prisma.OrderWhereInput = {
        ...(input.status ? { status: input.status } : {}),
        ...(input.userId ? { userId: input.userId } : {}),
        ...(input.orderNo ? { orderNo: { contains: escapePrismaContains(input.orderNo), mode: "insensitive" } } : {}),
        ...(input.createdFrom || input.createdTo
          ? {
              createdAt: {
                ...(input.createdFrom ? { gte: new Date(input.createdFrom) } : {}),
                ...(input.createdTo ? { lte: new Date(input.createdTo) } : {})
              }
            }
          : {})
      };
      result = (
        await tx.order.findMany({
          where,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: input.limit
        })
      ).map(orderFromRow);
      break;
    }
    case "order": {
      const { orderId } = query as AdminReadQueryMap["order"]["query"];
      const row = await tx.order.findUnique({
        where: { id: orderId },
        include: {
          user: { select: adminSafeUserSelect },
          plan: true,
          paymentEvents: { orderBy: [{ createdAt: "desc" }, { id: "desc" }] }
        }
      });
      result = row
        ? {
            order: orderFromRow(row),
            user: adminSafeUserFromRow(row.user),
            plan: planFromRow(row.plan),
            paymentEvents: row.paymentEvents.map((event) => ({
              id: event.id,
              provider: event.provider,
              providerEventId: event.providerEventId,
              orderId: event.orderId,
              eventType: event.eventType,
              payload: event.payload as Record<string, unknown>,
              processedAt: event.processedAt.toISOString(),
              createdAt: event.createdAt.toISOString()
            }))
          }
        : null;
      break;
    }
    case "plans":
      result = (await tx.plan.findMany({ orderBy: [{ sortOrder: "asc" }, { id: "asc" }] })).map(planFromRow);
      break;
    case "auditLogs": {
      const input = query as AdminReadQueryMap["auditLogs"]["query"];
      const rows = await tx.adminAuditLog.findMany({
        where: {
          ...(input.adminUserId ? { adminUserId: input.adminUserId } : {}),
          ...(input.action ? { action: input.action } : {}),
          ...(input.targetType ? { targetType: input.targetType } : {}),
          ...(input.targetId ? { targetId: input.targetId } : {})
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: input.limit
      });
      result = rows.map((log) => ({
        id: log.id,
        adminUserId: log.adminUserId,
        action: log.action,
        targetType: log.targetType,
        targetId: log.targetId,
        reason: log.reason ?? null,
        before: log.before as Record<string, unknown> | null,
        after: log.after as Record<string, unknown> | null,
        ipAddress: log.ipAddress,
        userAgent: log.userAgent,
        createdAt: log.createdAt.toISOString()
      }));
      break;
    }
    case "safetyRules":
      result = (await tx.safetyRule.findMany({ orderBy: [{ createdAt: "desc" }, { id: "desc" }] })).map(
        safetyRuleFromRow
      );
      break;
    case "safetyEvents": {
      const input = query as AdminReadQueryMap["safetyEvents"]["query"];
      const rows = await tx.safetyEvent.findMany({
        where: input.status ? { status: input.status } : {},
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: input.limit
      });
      result = rows.map((event) => ({
        id: event.id,
        userId: event.userId,
        targetType: event.targetType as StoreData["safetyEvents"][number]["targetType"],
        targetId: event.targetId,
        status: event.status,
        reasonCode: event.reasonCode,
        reasonMessage: event.reasonMessage,
        provider: event.provider,
        createdAt: event.createdAt.toISOString()
      }));
      break;
    }
    case "safetyAppeals": {
      const input = query as AdminReadQueryMap["safetyAppeals"]["query"];
      const rows = await tx.safetyAppeal.findMany({
        where: {
          ...(input.userId ? { userId: input.userId } : {}),
          ...(input.status ? { status: input.status } : {})
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        ...(input.limit === undefined ? {} : { take: input.limit })
      });
      result = rows.map((appeal) => ({
        id: appeal.id,
        userId: appeal.userId,
        safetyEventId: appeal.safetyEventId,
        reason: appeal.reason,
        status: appeal.status as StoreData["safetyAppeals"][number]["status"],
        adminNote: appeal.adminNote ?? null,
        createdAt: appeal.createdAt.toISOString(),
        resolvedAt: appeal.resolvedAt?.toISOString() ?? null
      }));
      break;
    }
    case "invites": {
      const invites = await tx.inviteCode.findMany({ orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
      const boundUserIds = [...new Set(invites.flatMap((invite) => (invite.boundUserId ? [invite.boundUserId] : [])))];
      const users = boundUserIds.length
        ? await tx.user.findMany({
            where: { id: { in: boundUserIds }, status: { not: "DELETED" } },
            select: { id: true, email: true }
          })
        : [];
      const emails = new Map(users.map((user) => [user.id, user.email]));
      result = invites.map((invite) => ({
        id: invite.id,
        suffix: invite.suffix,
        createdAt: invite.createdAt.toISOString(),
        boundAt: invite.boundAt?.toISOString() ?? null,
        boundEmail: invite.boundUserId ? (emails.get(invite.boundUserId) ?? "已注销账号") : null,
        revokedAt: invite.revokedAt?.toISOString() ?? null
      }));
      break;
    }
  }
  return result as AdminReadQueryMap[K]["result"];
}

function userFromRow(user: UserRow): User {
  return {
    ...user,
    emailVerifiedAt: user.emailVerifiedAt?.toISOString() ?? null,
    createdAt: user.createdAt.toISOString(),
    updatedAt: user.updatedAt.toISOString(),
    lastLoginAt: user.lastLoginAt?.toISOString() ?? null
  };
}

function orderFromRow(order: OrderRow): StoreData["orders"][number] {
  return {
    id: order.id,
    userId: order.userId,
    planId: order.planId,
    orderNo: order.orderNo,
    amountCents: order.amountCents,
    currency: order.currency,
    paymentProvider: order.paymentProvider,
    paymentIntentId: order.paymentIntentId,
    status: order.status,
    paidAt: order.paidAt?.toISOString() ?? null,
    createdAt: order.createdAt.toISOString(),
    updatedAt: order.updatedAt.toISOString()
  };
}

function imageProjectFromRow(project: ImageProjectRow): StoreData["imageProjects"][number] {
  return {
    id: project.id,
    userId: project.userId,
    name: project.name,
    description: project.description,
    coverImageId: project.coverImageId,
    createdAt: project.createdAt.toISOString(),
    updatedAt: project.updatedAt.toISOString(),
    archivedAt: project.archivedAt?.toISOString() ?? null
  };
}

function planFromRow(plan: PlanRow): Plan {
  return { ...plan, createdAt: plan.createdAt.toISOString(), updatedAt: plan.updatedAt.toISOString() };
}

export function generationTaskVersion(task: StoreData["generationTasks"][number]): string {
  return [task.updatedAt, task.progress?.sequence ?? 0, task.status].join(":");
}

function generationTaskFromRow(task: TaskRow): StoreData["generationTasks"][number] {
  return {
    id: task.id,
    userId: task.userId,
    clientRequestId: task.clientRequestId,
    conversationId: task.conversationId ?? null,
    userPrompt: task.userPrompt ?? null,
    parentTaskId: task.parentTaskId ?? null,
    retryOfTaskId: task.retryOfTaskId ?? null,
    referenceImageId: task.referenceImageId,
    prompt: task.prompt,
    negativePrompt: task.negativePrompt,
    style: task.style as StoreData["generationTasks"][number]["style"],
    aspectRatio: task.aspectRatio as StoreData["generationTasks"][number]["aspectRatio"],
    width: task.width,
    height: task.height,
    quantity: task.quantity,
    quality: task.quality as StoreData["generationTasks"][number]["quality"],
    modelProvider: task.modelProvider,
    modelName: task.modelName,
    modelSnapshot: task.modelSnapshot as unknown as StoreData["generationTasks"][number]["modelSnapshot"],
    progress: task.progress as unknown as StoreData["generationTasks"][number]["progress"],
    status: task.status,
    creditCost: task.creditCost,
    providerCostCents: task.providerCostCents,
    failureCode: task.failureCode,
    failureMessage: task.failureMessage,
    startedAt: task.startedAt?.toISOString() ?? null,
    completedAt: task.completedAt?.toISOString() ?? null,
    createdAt: task.createdAt.toISOString(),
    updatedAt: task.updatedAt.toISOString()
  };
}

function conversationFromRow(conversation: ConversationRow): Conversation {
  return {
    id: conversation.id,
    userId: conversation.userId,
    title: conversation.title,
    createdAt: conversation.createdAt.toISOString(),
    updatedAt: conversation.updatedAt.toISOString(),
    archivedAt: conversation.archivedAt?.toISOString() ?? null
  };
}

function creditAccountFromRow(account: CreditAccountRow): StoreData["creditAccounts"][number] {
  return {
    userId: account.userId,
    balance: account.balance,
    totalEarned: account.totalEarned,
    totalSpent: account.totalSpent,
    updatedAt: account.updatedAt.toISOString()
  };
}

function referenceImageFromRow(image: ReferenceImageRow): StoreData["referenceImages"][number] {
  return {
    id: image.id,
    userId: image.userId,
    storageKey: image.storageKey,
    publicUrl: image.publicUrl ?? "",
    originalFileName: image.originalFileName,
    mimeType: image.mimeType as StoreData["referenceImages"][number]["mimeType"],
    fileSize: image.fileSize,
    width: image.width,
    height: image.height,
    contentHash: image.contentHash,
    safetyStatus: image.safetyStatus,
    createdAt: image.createdAt.toISOString(),
    expiresAt: image.expiresAt.toISOString(),
    deletedAt: image.deletedAt?.toISOString() ?? null
  };
}

function safetyRuleFromRow(rule: SafetyRuleRow): StoreData["safetyRules"][number] {
  return {
    id: rule.id,
    term: rule.term,
    action: rule.action,
    status: rule.status,
    createdAt: rule.createdAt.toISOString(),
    updatedAt: rule.updatedAt.toISOString()
  };
}

function operationalIncidentFromRow(incident: IncidentRow): StoreData["operationalIncidents"][number] {
  return {
    id: incident.id,
    severity: incident.severity as StoreData["operationalIncidents"][number]["severity"],
    area: incident.area as StoreData["operationalIncidents"][number]["area"],
    status: incident.status as StoreData["operationalIncidents"][number]["status"],
    message: incident.message,
    errorCode: incident.errorCode,
    requestId: incident.requestId,
    userId: incident.userId,
    taskId: incident.taskId,
    orderId: incident.orderId,
    route: incident.route,
    createdAt: incident.createdAt.toISOString(),
    updatedAt: incident.updatedAt.toISOString(),
    resolvedAt: incident.resolvedAt?.toISOString() ?? null
  };
}

function comparePendingPosition(
  left: Pick<GenerationTask, "createdAt" | "id">,
  right: Pick<GenerationTask, "createdAt" | "id">
): number {
  return left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id);
}

function creditLedgerEntryFromRow(entry: LedgerRow): CreditLedgerEntry {
  return {
    id: entry.id,
    userId: entry.userId,
    type: entry.type,
    amount: entry.amount,
    balanceAfter: entry.balanceAfter,
    sourceType: entry.sourceType,
    sourceId: entry.sourceId,
    idempotencyKey: entry.idempotencyKey,
    remark: entry.remark,
    expiresAt: entry.expiresAt?.toISOString() ?? null,
    createdAt: entry.createdAt.toISOString()
  };
}

function generatedImageFromRow(
  image: ImageRow,
  generationTaskViews: StoreData["generationTasks"]
): StoreData["generatedImages"][number] {
  const createdAt = image.createdAt.toISOString();
  return {
    id: image.id,
    taskId: image.taskId,
    userId: image.userId,
    projectId: image.projectId,
    storageKey: image.storageKey,
    thumbnailKey: image.thumbnailKey,
    thumbnailUrl: image.thumbnailUrl ?? image.publicUrl ?? "",
    publicUrl: image.publicUrl ?? "",
    width: image.width,
    height: image.height,
    fileSize: image.fileSize,
    mimeType: image.mimeType,
    safetyStatus: image.safetyStatus,
    visibility: image.visibility,
    generationMetadata: normalizeGenerationMetadata(
      image.generationMetadata,
      generationTaskViews.find((task) => task.id === image.taskId),
      { taskId: image.taskId, width: image.width, height: image.height, createdAt }
    ),
    deletedAt: image.deletedAt?.toISOString() ?? null,
    createdAt
  };
}

function projectGenerationStream(data: StoreData, query: GenerationStreamQuery): GenerationStreamData {
  const tokens = new Set(query.sessionTokens);
  const users = new Map(data.users.map((user) => [user.id, user]));
  const sessions = data.sessions
    .filter((session) => tokens.has(session.token) && Date.parse(session.expiresAt) > Date.now())
    .map((session) => ({
      token: session.token,
      userId: session.userId,
      expiresAt: session.expiresAt,
      userStatus: users.get(session.userId)?.status ?? ("DELETED" as const)
    }));
  const userIds = new Set(
    sessions.filter((session) => session.userStatus === "ACTIVE").map((session) => session.userId)
  );
  const requested = new Set(query.taskIds);
  const generationTasks = data.generationTasks.filter((task) => requested.has(task.id) && userIds.has(task.userId));
  const taskIds = new Set(
    generationTasks
      .filter((task) => query.knownTaskVersions?.[task.id] !== generationTaskVersion(task))
      .map((task) => task.id)
  );
  return structuredClone({
    sessions,
    generationTasks,
    generatedImages: data.generatedImages
      .filter(
        (image) =>
          taskIds.has(image.taskId) && userIds.has(image.userId) && !image.deletedAt && image.visibility !== "HIDDEN"
      )
      .map((image) => ({
        ...image,
        favorite: data.imageFavorites.some(
          (favorite) => favorite.imageId === image.id && favorite.userId === image.userId
        )
      })),
    creditLedgerEntries: data.creditLedgerEntries.filter(
      (entry) =>
        entry.type === "REFUND" &&
        entry.sourceType === "TASK" &&
        taskIds.has(entry.sourceId) &&
        userIds.has(entry.userId)
    )
  });
}

export function createInitialData(): StoreData {
  assertProductionDemoDataDisabled();
  if (shouldSeedDemoData()) {
    return createSeedData();
  }

  const email = process.env.IMAGORA_BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.IMAGORA_BOOTSTRAP_ADMIN_PASSWORD;
  if (!email || !password) {
    const demoHint =
      process.env.NODE_ENV === "production" ? "" : ", or set IMAGORA_SEED_DEMO_DATA=true for local demos";
    throw new Error(
      `Store is empty. Set IMAGORA_BOOTSTRAP_ADMIN_EMAIL and IMAGORA_BOOTSTRAP_ADMIN_PASSWORD${demoHint}.`
    );
  }

  return createBootstrapAdminData(email, password);
}

export function createSeedData(): StoreData {
  if (process.env.NODE_ENV === "production") {
    throw new Error("Unsafe production config: demo data is forbidden in production");
  }
  const now = new Date().toISOString();
  const adminId = randomUUID();
  const demoId = randomUUID();
  return {
    users: [
      {
        id: adminId,
        email: "admin@imagora.local",
        passwordHash: hashPassword("Admin123!"),
        nickname: "Imagora Admin",
        avatarUrl: null,
        role: "ADMIN",
        status: "ACTIVE",
        emailVerifiedAt: now,
        createdAt: now,
        updatedAt: now,
        lastLoginAt: null
      },
      {
        id: demoId,
        email: "demo@imagora.local",
        passwordHash: hashPassword("Demo123!"),
        nickname: "创作用户",
        avatarUrl: null,
        role: "USER",
        status: "ACTIVE",
        emailVerifiedAt: now,
        createdAt: now,
        updatedAt: now,
        lastLoginAt: null
      }
    ],
    sessions: [],
    inviteCodes: [],
    passwordResetTokens: [],
    emailVerificationTokens: [],
    creditAccounts: [
      { userId: adminId, balance: 9999, totalEarned: 9999, totalSpent: 0, updatedAt: now },
      { userId: demoId, balance: 1240, totalEarned: 1240, totalSpent: 0, updatedAt: now }
    ],
    creditLedgerEntries: [
      seedLedger(adminId, 9999, "Initial admin credits", now),
      seedLedger(demoId, 1240, "新用户欢迎积分", now)
    ],
    generationTasks: [],
    conversations: [],
    referenceImages: [],
    generatedImages: [],
    imageFavorites: [],
    imageProjects: [],
    plans: seedPlans(now),
    orders: [],
    paymentEvents: [],
    safetyEvents: [],
    safetyRules: seedSafetyRules(now),
    safetyAppeals: [],
    adminAuditLogs: [],
    operationalIncidents: [],
    alertNotifications: []
  };
}

function createBootstrapAdminData(email: string, password: string): StoreData {
  const now = new Date().toISOString();
  const adminId = randomUUID();
  return {
    users: [
      {
        id: adminId,
        email,
        passwordHash: hashPassword(password),
        nickname: "Imagora Admin",
        avatarUrl: null,
        role: "ADMIN",
        status: "ACTIVE",
        emailVerifiedAt: now,
        createdAt: now,
        updatedAt: now,
        lastLoginAt: null
      }
    ],
    sessions: [],
    inviteCodes: [],
    passwordResetTokens: [],
    emailVerificationTokens: [],
    creditAccounts: [{ userId: adminId, balance: 9999, totalEarned: 9999, totalSpent: 0, updatedAt: now }],
    creditLedgerEntries: [seedLedger(adminId, 9999, "Initial admin credits", now)],
    generationTasks: [],
    conversations: [],
    referenceImages: [],
    generatedImages: [],
    imageFavorites: [],
    imageProjects: [],
    plans: seedPlans(now),
    orders: [],
    paymentEvents: [],
    safetyEvents: [],
    safetyRules: seedSafetyRules(now),
    safetyAppeals: [],
    adminAuditLogs: [],
    operationalIncidents: [],
    alertNotifications: []
  };
}

export function hashPassword(password: string): string {
  const salt = randomUUID().replace(/-/g, "");
  const hash = scryptSync(password, salt, 64).toString("hex");
  return `scrypt:${salt}:${hash}`;
}

export function verifyPassword(password: string, encoded: string): boolean {
  const [algorithm, salt, expectedHash] = encoded.split(":");
  if (algorithm !== "scrypt" || !salt || !expectedHash) {
    return false;
  }
  const actual = Buffer.from(scryptSync(password, salt, 64).toString("hex"), "hex");
  const expected = Buffer.from(expectedHash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function withoutPassword(user: User): Omit<User, "passwordHash"> {
  const { passwordHash: _passwordHash, ...safeUser } = user;
  return safeUser;
}

function seedLedger(userId: string, amount: number, remark: string, now: string): CreditLedgerEntry {
  return {
    id: randomUUID(),
    userId,
    type: "GRANT",
    amount,
    balanceAfter: amount,
    sourceType: "SYSTEM",
    sourceId: "seed",
    idempotencyKey: `seed:${userId}`,
    remark,
    expiresAt: null,
    createdAt: now
  };
}

function seedPlans(now: string): Plan[] {
  return [
    {
      id: "starter",
      name: "入门版",
      description: "适合验证提示词方向、探索风格和完成轻量创作。",
      priceCents: 900,
      currency: "CNY",
      credits: 220,
      validDays: 30,
      status: "ACTIVE",
      sortOrder: 10,
      createdAt: now,
      updatedAt: now
    },
    {
      id: "creator",
      name: "创作者版",
      description: "适合个人创作者稳定生成素材，并支持高清下载。",
      priceCents: 1900,
      currency: "CNY",
      credits: 620,
      validDays: 60,
      status: "ACTIVE",
      sortOrder: 20,
      createdAt: now,
      updatedAt: now
    },
    {
      id: "studio",
      name: "团队版",
      description: "面向小团队、电商运营和持续内容生产的高容量积分包。",
      priceCents: 4900,
      currency: "CNY",
      credits: 1850,
      validDays: 90,
      status: "ACTIVE",
      sortOrder: 30,
      createdAt: now,
      updatedAt: now
    }
  ];
}

function seedSafetyRules(now: string) {
  return [
    {
      id: randomUUID(),
      term: "儿童安全风险内容",
      action: "BLOCK" as const,
      status: "ACTIVE" as const,
      createdAt: now,
      updatedAt: now
    },
    {
      id: randomUUID(),
      term: "性暴力内容",
      action: "BLOCK" as const,
      status: "ACTIVE" as const,
      createdAt: now,
      updatedAt: now
    },
    {
      id: randomUUID(),
      term: "恐怖主义内容",
      action: "BLOCK" as const,
      status: "ACTIVE" as const,
      createdAt: now,
      updatedAt: now
    },
    {
      id: randomUUID(),
      term: "政治敏感词汇",
      action: "REVIEW" as const,
      status: "ACTIVE" as const,
      createdAt: now,
      updatedAt: now
    }
  ];
}

function normalizeStoreData(data: Partial<StoreData>): StoreData {
  const now = new Date().toISOString();
  const generationTasks = (data.generationTasks ?? []).map((task) => ({
    ...task,
    referenceImageId: task.referenceImageId ?? null,
    providerCostCents: task.providerCostCents ?? 0
  }));
  const generatedImages = (data.generatedImages ?? []).map((image) => {
    const task = generationTasks.find((item) => item.id === image.taskId);
    return {
      ...image,
      projectId: image.projectId ?? null,
      thumbnailUrl: image.thumbnailUrl ?? image.publicUrl ?? "",
      publicUrl: image.publicUrl ?? "",
      generationMetadata: normalizeGenerationMetadata(image.generationMetadata, task, image)
    };
  });
  return {
    users: data.users ?? [],
    sessions: data.sessions ?? [],
    inviteCodes: data.inviteCodes ?? [],
    passwordResetTokens: data.passwordResetTokens ?? [],
    emailVerificationTokens: data.emailVerificationTokens ?? [],
    creditAccounts: data.creditAccounts ?? [],
    creditLedgerEntries: (data.creditLedgerEntries ?? []).map((entry) => ({
      ...entry,
      expiresAt: entry.expiresAt ?? null
    })),
    generationTasks,
    conversations: data.conversations ?? [],
    referenceImages: data.referenceImages ?? [],
    generatedImages,
    imageFavorites: data.imageFavorites ?? [],
    imageProjects: (data.imageProjects ?? []).map((project) => ({
      ...project,
      description: project.description ?? "",
      coverImageId: project.coverImageId ?? null,
      archivedAt: project.archivedAt ?? null
    })),
    plans: data.plans ?? seedPlans(now),
    orders: data.orders ?? [],
    paymentEvents: data.paymentEvents ?? [],
    safetyEvents: data.safetyEvents ?? [],
    safetyRules: data.safetyRules ?? seedSafetyRules(now),
    safetyAppeals: data.safetyAppeals ?? [],
    adminAuditLogs: (data.adminAuditLogs ?? []).map((log) => ({
      ...log,
      reason: log.reason ?? null
    })),
    operationalIncidents: (data.operationalIncidents ?? []).map((incident) => ({
      ...incident,
      status: incident.status ?? "OPEN",
      errorCode: incident.errorCode ?? null,
      requestId: incident.requestId ?? null,
      userId: incident.userId ?? null,
      taskId: incident.taskId ?? null,
      orderId: incident.orderId ?? null,
      route: incident.route ?? null,
      resolvedAt: incident.resolvedAt ?? null
    })),
    alertNotifications: data.alertNotifications ?? []
  };
}

function normalizeGenerationMetadata(
  metadata: unknown,
  task: StoreData["generationTasks"][number] | undefined,
  image: Pick<StoreData["generatedImages"][number], "taskId" | "width" | "height" | "createdAt">
): GenerationMetadata {
  if (isGenerationMetadata(metadata)) {
    // 旧 PostgreSQL 序列化曾遗漏 channel；只补缺失线路，不覆盖图片已有的生成参数。
    if (!metadata.channel && task) {
      const channel = generationMetadataFromTask(task).channel;
      if (channel) return { ...metadata, channel };
    }
    return metadata;
  }
  if (task) {
    return generationMetadataFromTask(task);
  }
  return {
    taskId: image.taskId,
    prompt: "",
    negativePrompt: null,
    style: "realistic",
    aspectRatio: "1:1",
    quality: "standard",
    quantity: 1,
    modelProvider: "unknown",
    modelName: "unknown",
    width: image.width,
    height: image.height,
    creditCost: 0,
    createdAt: image.createdAt
  };
}

function isGenerationMetadata(value: unknown): value is GenerationMetadata {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const metadata = value as Partial<GenerationMetadata>;
  return (
    typeof metadata.taskId === "string" &&
    typeof metadata.prompt === "string" &&
    (typeof metadata.negativePrompt === "string" || metadata.negativePrompt === null) &&
    typeof metadata.style === "string" &&
    typeof metadata.aspectRatio === "string" &&
    typeof metadata.quality === "string" &&
    typeof metadata.quantity === "number" &&
    typeof metadata.modelProvider === "string" &&
    typeof metadata.modelName === "string" &&
    typeof metadata.width === "number" &&
    typeof metadata.height === "number" &&
    typeof metadata.creditCost === "number" &&
    typeof metadata.createdAt === "string"
  );
}

function assertProductionDemoDataDisabled(): void {
  if (process.env.NODE_ENV !== "production") return;
  const value = process.env.IMAGORA_SEED_DEMO_DATA;
  if (value === undefined || ["0", "false", "no", "off", "disabled"].includes(value.trim().toLowerCase())) return;
  throw new Error("Unsafe production config: IMAGORA_SEED_DEMO_DATA must be disabled in production");
}

function shouldSeedDemoData(): boolean {
  if (process.env.NODE_ENV === "production") return false;
  const value = process.env.IMAGORA_SEED_DEMO_DATA;
  if (value !== undefined) {
    return envFlag(value);
  }
  return true;
}

function allowPrismaDevelopmentFallback(): boolean {
  if (process.env.NODE_ENV === "production") {
    return false;
  }
  return !envFlag(process.env.DISABLE_PRISMA_DEV_FALLBACK ?? "false");
}

function isPrismaUnavailableError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const name = "name" in error ? String(error.name) : "";
  const code = "code" in error ? String(error.code) : "";
  const message = error instanceof Error ? error.message : "";
  return (
    name === "PrismaClientInitializationError" ||
    code === "P1001" ||
    /Can't reach database server|ECONNREFUSED|ETIMEDOUT|ENOTFOUND/i.test(message)
  );
}

async function retryTransientFileOperation(operation: () => Promise<void>): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await operation();
      return;
    } catch (error) {
      const delay = JSON_STORE_FILE_RETRY_DELAYS_MS[attempt];
      const transient = ["EPERM", "EBUSY", "EACCES"].some((code) => isNodeError(error, code));
      if (!transient || delay === undefined) throw error;
      await sleep(delay);
    }
  }
}

function isProcessDefinitelyExited(pid: number): boolean {
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // 权限不足不代表进程已退出，不能据此删除其文件。
    return isNodeError(error, "ESRCH");
  }
}

function warnTemporaryCleanupFailure(filePath: string, error: unknown): void {
  process.emitWarning("Could not clean JSON store temporary file: " + filePath, {
    code: "JSON_STORE_TEMP_CLEANUP_FAILED",
    detail: error instanceof Error ? error.message : String(error)
  });
}

async function withFileLock<T>(filePath: string, action: () => Promise<T>): Promise<T> {
  const release = await acquireFileLock(`${filePath}.lock`);
  try {
    return await action();
  } finally {
    await release();
  }
}

async function acquireFileLock(lockPath: string): Promise<() => Promise<void>> {
  await mkdir(dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 400; attempt += 1) {
    try {
      const handle = await open(lockPath, "wx");
      await handle.writeFile(`${process.pid}:${Date.now()}`);
      await handle.close();
      return async () => {
        await unlink(lockPath).catch((error) => {
          if (!isNodeError(error, "ENOENT")) {
            throw error;
          }
        });
      };
    } catch (error) {
      if (!isNodeError(error, "EEXIST")) {
        throw error;
      }
      await removeStaleLock(lockPath);
      await sleep(25);
    }
  }
  throw new Error(`Timed out waiting for store lock: ${lockPath}`);
}

async function removeStaleLock(lockPath: string): Promise<void> {
  try {
    const content = await readFile(lockPath, "utf8");
    const timestamp = Number(content.split(":")[1]);
    if (Number.isFinite(timestamp) && Date.now() - timestamp > 30_000) {
      await unlink(lockPath);
    }
  } catch (error) {
    if (!isNodeError(error, "ENOENT")) {
      throw error;
    }
  }
}

function envFlag(value: string): boolean {
  return !["0", "false", "no", "off", "disabled"].includes(value.toLowerCase());
}

function isNodeError(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function resolveStorePath(configuredPath?: string): string {
  if (!configuredPath) {
    return defaultPath;
  }
  return isAbsolute(configuredPath) ? configuredPath : resolve(workspaceRoot, configuredPath);
}
