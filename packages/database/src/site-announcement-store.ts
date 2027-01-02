import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "../generated/client/index.js";

export interface SiteAnnouncement {
  enabled: boolean;
  title: string;
  content: string;
  updatedAt: string | null;
}

export type SiteAnnouncementDraft = Pick<SiteAnnouncement, "enabled" | "title" | "content">;

export interface SiteAnnouncementStore {
  read(): Promise<SiteAnnouncement>;
  update(draft: SiteAnnouncementDraft): Promise<SiteAnnouncement>;
  close(): Promise<void>;
}

const emptyAnnouncement: SiteAnnouncement = {
  enabled: false,
  title: "",
  content: "",
  updatedAt: null
};
const workspaceRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

export function createSiteAnnouncementStore(options: { jsonPath?: string } = {}): SiteAnnouncementStore {
  const configuredPath = process.env.IMAGORA_STORE_PATH?.trim();
  const jsonPath =
    options.jsonPath ??
    resolve(
      configuredPath
        ? isAbsolute(configuredPath)
          ? dirname(configuredPath)
          : resolve(workspaceRoot, dirname(configuredPath))
        : resolve(workspaceRoot, "data"),
      "site-announcement.json"
    );

  if (process.env.DATA_STORE !== "prisma" || process.env.NODE_ENV !== "production") {
    let updateChain: Promise<void> = Promise.resolve();
    const transact = <T>(action: () => Promise<T>): Promise<T> => {
      const result = updateChain.then(action, action);
      updateChain = result.then(
        () => undefined,
        () => undefined
      );
      return result;
    };

    return {
      read: () => transact(() => readJsonAnnouncement(jsonPath)),
      update: (draft) =>
        transact(async () => {
          const announcement = { ...draft, updatedAt: new Date().toISOString() };
          await mkdir(dirname(jsonPath), { recursive: true });
          const temporaryPath = `${jsonPath}.${process.pid}.${Date.now()}.tmp`;
          try {
            await writeFile(temporaryPath, JSON.stringify(announcement), { encoding: "utf8", flag: "wx" });
            await rename(temporaryPath, jsonPath);
          } finally {
            await rm(temporaryPath, { force: true });
          }
          return announcement;
        }),
      close: async () => {
        await updateChain;
      }
    };
  }

  const prisma = new PrismaClient();
  return {
    async read() {
      const announcement = await prisma.siteAnnouncement.findUnique({ where: { id: "site" } });
      return announcement
        ? {
            enabled: announcement.enabled,
            title: announcement.title,
            content: announcement.content,
            updatedAt: announcement.updatedAt.toISOString()
          }
        : { ...emptyAnnouncement };
    },
    async update(draft) {
      const announcement = await prisma.siteAnnouncement.upsert({
        where: { id: "site" },
        create: { id: "site", ...draft },
        update: draft
      });
      return {
        enabled: announcement.enabled,
        title: announcement.title,
        content: announcement.content,
        updatedAt: announcement.updatedAt.toISOString()
      };
    },
    close: () => prisma.$disconnect()
  };
}

export const siteAnnouncementStore = createSiteAnnouncementStore();

async function readJsonAnnouncement(path: string): Promise<SiteAnnouncement> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    if (
      typeof value !== "object" ||
      value === null ||
      typeof (value as SiteAnnouncement).enabled !== "boolean" ||
      typeof (value as SiteAnnouncement).title !== "string" ||
      typeof (value as SiteAnnouncement).content !== "string" ||
      !("updatedAt" in value) ||
      ((value as SiteAnnouncement).updatedAt !== null && typeof (value as SiteAnnouncement).updatedAt !== "string")
    ) {
      throw new Error("Saved site announcement is invalid");
    }
    return value as SiteAnnouncement;
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return { ...emptyAnnouncement };
    throw error;
  }
}

function isNodeError(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
