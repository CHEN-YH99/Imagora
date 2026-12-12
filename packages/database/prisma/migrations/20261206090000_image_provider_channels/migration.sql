CREATE TABLE "image_provider_channels" (
    "name" TEXT NOT NULL,
    "base_url" TEXT NOT NULL,
    "encrypted_api_key" TEXT NOT NULL,
    "priority" INTEGER NOT NULL DEFAULT 50,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "lease_id" TEXT,
    "expires_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "image_provider_channels_pkey" PRIMARY KEY ("name")
);

CREATE INDEX "image_provider_channels_expires_at_idx" ON "image_provider_channels"("expires_at");
