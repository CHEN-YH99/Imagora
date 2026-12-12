import { createImageChannelConfigStore } from "@imagora/database";

const currentKey = process.env.IMAGE_CHANNEL_CONFIG_KEY?.trim();
const previousKey = process.env.IMAGE_CHANNEL_CONFIG_KEY_PREVIOUS?.trim();
const currentVersion = process.env.IMAGE_CHANNEL_CONFIG_KEY_VERSION?.trim() || "v1";
const previousVersion = process.env.IMAGE_CHANNEL_CONFIG_KEY_PREVIOUS_VERSION?.trim() || "v0";

if (process.env.NODE_ENV !== "production" || process.env.DATA_STORE !== "prisma") {
  throw new Error("Credential rotation requires NODE_ENV=production and DATA_STORE=prisma");
}
if (!process.env.DATABASE_URL?.trim()) {
  throw new Error("DATABASE_URL is required for credential rotation");
}
if (!currentKey || currentKey.length < 32) {
  throw new Error("IMAGE_CHANNEL_CONFIG_KEY must contain at least 32 characters");
}
if (!previousKey || previousKey.length < 32) {
  throw new Error("IMAGE_CHANNEL_CONFIG_KEY_PREVIOUS must contain at least 32 characters");
}
if (currentVersion === previousVersion) {
  throw new Error("IMAGE_CHANNEL_CONFIG_KEY_PREVIOUS_VERSION must differ from current version");
}

const store = createImageChannelConfigStore();
try {
  const updated = await store.rotateCredentials();
  console.log(`Credential rotation completed; re-encrypted ${updated} image channel credentials.`);
} finally {
  await store.close();
}
