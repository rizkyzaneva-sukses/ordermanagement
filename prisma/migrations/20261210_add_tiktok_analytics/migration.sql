-- Migration: TikTok Shop Analytics (202509) tables + Store scope/sync metadata
--
-- Idempotent PostgreSQL DDL. All monetary columns use DECIMAL(18, 2) (never FLOAT).

ALTER TABLE "stores" ADD COLUMN IF NOT EXISTS "grantedScopes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "stores" ADD COLUMN IF NOT EXISTS "analyticsScopeStatus" TEXT NOT NULL DEFAULT 'UNKNOWN';
ALTER TABLE "stores" ADD COLUMN IF NOT EXISTS "tiktokUsername" TEXT;
ALTER TABLE "stores" ADD COLUMN IF NOT EXISTS "tiktokAccountId" TEXT;
ALTER TABLE "stores" ADD COLUMN IF NOT EXISTS "lastAnalyticsSyncAt" TIMESTAMP(3);
ALTER TABLE "stores" ADD COLUMN IF NOT EXISTS "lastAnalyticsSyncStatus" TEXT;
ALTER TABLE "stores" ADD COLUMN IF NOT EXISTS "lastAnalyticsSyncError" TEXT;
ALTER TABLE "stores" ADD COLUMN IF NOT EXISTS "analyticsLatestDate" TEXT;

CREATE TABLE IF NOT EXISTS "tiktok_shop_daily_analytics" (
    "id" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "statDate" TEXT NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'IDR',
    "gmv" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "gmvVideo" DECIMAL(18,2),
    "gmvLive" DECIMAL(18,2),
    "gmvProductCard" DECIMAL(18,2),
    "grossRevenue" DECIMAL(18,2),
    "refundAmount" DECIMAL(18,2),
    "orders" INTEGER NOT NULL DEFAULT 0,
    "skuOrders" INTEGER NOT NULL DEFAULT 0,
    "units" INTEGER NOT NULL DEFAULT 0,
    "buyers" INTEGER NOT NULL DEFAULT 0,
    "pageViews" INTEGER,
    "visitors" INTEGER,
    "conversionRate" DECIMAL(8,6),
    "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "tiktok_shop_daily_analytics_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "tiktok_shop_daily_analytics_storeId_statDate_key"
    ON "tiktok_shop_daily_analytics"("storeId", "statDate");
CREATE INDEX IF NOT EXISTS "tiktok_shop_daily_analytics_storeId_statDate_idx"
    ON "tiktok_shop_daily_analytics"("storeId", "statDate");

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tiktok_shop_daily_analytics_storeId_fkey') THEN
        ALTER TABLE "tiktok_shop_daily_analytics"
            ADD CONSTRAINT "tiktok_shop_daily_analytics_storeId_fkey"
            FOREIGN KEY ("storeId") REFERENCES "stores"("id")
            ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS "tiktok_video_daily_analytics" (
    "id" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "videoId" TEXT NOT NULL,
    "statDate" TEXT NOT NULL,
    "tiktokUsername" TEXT,
    "accountType" TEXT,
    "title" TEXT,
    "postedAt" TIMESTAMP(3),
    "durationSec" INTEGER,
    "currency" TEXT NOT NULL DEFAULT 'IDR',
    "gmv" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "gpm" DECIMAL(18,2),
    "orders" INTEGER NOT NULL DEFAULT 0,
    "units" INTEGER NOT NULL DEFAULT 0,
    "buyers" INTEGER NOT NULL DEFAULT 0,
    "views" INTEGER NOT NULL DEFAULT 0,
    "clickThroughRate" DECIMAL(8,6),
    "productsJson" JSONB,
    "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "tiktok_video_daily_analytics_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "tiktok_video_daily_analytics_storeId_videoId_statDate_key"
    ON "tiktok_video_daily_analytics"("storeId", "videoId", "statDate");
CREATE INDEX IF NOT EXISTS "tiktok_video_daily_analytics_storeId_statDate_idx"
    ON "tiktok_video_daily_analytics"("storeId", "statDate");
CREATE INDEX IF NOT EXISTS "tiktok_video_daily_analytics_storeId_videoId_idx"
    ON "tiktok_video_daily_analytics"("storeId", "videoId");

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tiktok_video_daily_analytics_storeId_fkey') THEN
        ALTER TABLE "tiktok_video_daily_analytics"
            ADD CONSTRAINT "tiktok_video_daily_analytics_storeId_fkey"
            FOREIGN KEY ("storeId") REFERENCES "stores"("id")
            ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS "tiktok_live_session_analytics" (
    "id" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "liveId" TEXT NOT NULL,
    "statDate" TEXT NOT NULL,
    "tiktokUsername" TEXT,
    "accountType" TEXT,
    "title" TEXT,
    "startedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "currency" TEXT NOT NULL DEFAULT 'IDR',
    "gmv" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "gmv24h" DECIMAL(18,2),
    "avgPrice" DECIMAL(18,2),
    "orders" INTEGER NOT NULL DEFAULT 0,
    "createdOrders" INTEGER,
    "units" INTEGER NOT NULL DEFAULT 0,
    "buyers" INTEGER NOT NULL DEFAULT 0,
    "productsAdded" INTEGER,
    "differentProductsSold" INTEGER,
    "clickToOrderRate" DECIMAL(8,6),
    "viewers" INTEGER,
    "views" INTEGER,
    "acu" INTEGER,
    "pcu" INTEGER,
    "avgViewingDurationSec" DECIMAL(10,2),
    "clickThroughRate" DECIMAL(8,6),
    "productClicks" INTEGER,
    "productImpressions" INTEGER,
    "likes" INTEGER,
    "comments" INTEGER,
    "shares" INTEGER,
    "newFollowers" INTEGER,
    "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "tiktok_live_session_analytics_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "tiktok_live_session_analytics_storeId_liveId_key"
    ON "tiktok_live_session_analytics"("storeId", "liveId");
CREATE INDEX IF NOT EXISTS "tiktok_live_session_analytics_storeId_statDate_idx"
    ON "tiktok_live_session_analytics"("storeId", "statDate");
CREATE INDEX IF NOT EXISTS "tiktok_live_session_analytics_storeId_startedAt_idx"
    ON "tiktok_live_session_analytics"("storeId", "startedAt");

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tiktok_live_session_analytics_storeId_fkey') THEN
        ALTER TABLE "tiktok_live_session_analytics"
            ADD CONSTRAINT "tiktok_live_session_analytics_storeId_fkey"
            FOREIGN KEY ("storeId") REFERENCES "stores"("id")
            ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;
