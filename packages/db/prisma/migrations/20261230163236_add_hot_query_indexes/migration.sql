-- Add composite and sort-friendly indexes for hot market, position, and order history queries
CREATE INDEX IF NOT EXISTS "Market_createdAt_idx" ON "Market"("createdAt");

CREATE INDEX IF NOT EXISTS "Market_resolution_createdAt_idx" ON "Market"("resolution", "createdAt");

CREATE INDEX IF NOT EXISTS "Position_userId_qty_idx" ON "Position"("userId", "qty");

CREATE INDEX IF NOT EXISTS "OrderHistory_userId_status_createdAt_idx" ON "OrderHistory"("userId", "status", "createdAt");

CREATE INDEX IF NOT EXISTS "OrderHistory_userId_marketId_status_idx" ON "OrderHistory"("userId", "marketId", "status");
