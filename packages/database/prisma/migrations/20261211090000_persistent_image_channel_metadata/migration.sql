ALTER TABLE "image_provider_channels"
  ADD COLUMN "credential_key_version" TEXT,
  ADD COLUMN "last_verified_at" TIMESTAMP(3);
