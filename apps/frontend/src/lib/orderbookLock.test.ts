/// <reference types="node" />
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MarketOrderbookLockRegistry } from "./orderbookLock";

describe("MarketOrderbookLockRegistry", () => {
  it("blocks overlapping mutations on the same marketId synchronously while allowing other markets concurrently", async () => {
    const registry = new MarketOrderbookLockRegistry();
    const events: string[] = [];

    const first = registry.tryAcquire("mkt-1", "Buying Yes");
    assert.ok(first);
    assert.equal(registry.isLocked("mkt-1"), true);
    assert.equal(registry.getReason("mkt-1"), "Buying Yes");
    assert.equal(registry.isLocked("mkt-2"), false);

    // Concurrent attempt on same marketId is blocked immediately
    const duplicate = registry.tryAcquire("mkt-1", "Cancelling order");
    assert.equal(duplicate, null);

    // Different marketId acquires independently
    const otherMarket = registry.tryAcquire("mkt-2", "Selling No");
    assert.ok(otherMarket);
    assert.equal(registry.isLocked("mkt-2"), true);

    const snapshot = registry.getSnapshot();
    assert.equal(snapshot.size, 2);
    assert.equal(snapshot.get("mkt-1"), "Buying Yes");
    assert.equal(snapshot.get("mkt-2"), "Selling No");

    first.release();
    assert.equal(registry.isLocked("mkt-1"), false);
    assert.equal(registry.isLocked("mkt-2"), true);

    otherMarket.release();
    assert.equal(registry.isLocked("mkt-2"), false);

    // runExclusive rejects concurrent run on same market and succeeds on parallel market
    let releaseFirstTask!: () => void;
    const firstTaskGate = new Promise<void>((resolve) => {
      releaseFirstTask = resolve;
    });

    const runA = registry.runExclusive("mkt-1", "Lock A", async () => {
      events.push("start:mkt-1");
      await firstTaskGate;
      events.push("end:mkt-1");
      return "done-A";
    });

    const runBlocked = await registry.runExclusive(
      "mkt-1",
      "Lock A duplicate",
      async () => {
        events.push("should-not-run");
        return "bad";
      },
    );
    assert.deepEqual(runBlocked, { acquired: false });

    const runB = await registry.runExclusive("mkt-2", "Lock B", async () => {
      events.push("run:mkt-2");
      return "done-B";
    });
    assert.deepEqual(runB, { acquired: true, result: "done-B" });

    releaseFirstTask();
    assert.deepEqual(await runA, { acquired: true, result: "done-A" });
    assert.deepEqual(events, ["start:mkt-1", "run:mkt-2", "end:mkt-1"]);
    assert.equal(registry.isLocked("mkt-1"), false);
  });

  it("always releases the lock on errors and makes release() idempotent", async () => {
    const registry = new MarketOrderbookLockRegistry();

    await assert.rejects(
      registry.runExclusive("mkt-err", "Failing trade", async () => {
        assert.equal(registry.isLocked("mkt-err"), true);
        throw new Error("Orderbook CAS conflict");
      }),
      /Orderbook CAS conflict/,
    );

    assert.equal(registry.isLocked("mkt-err"), false);
    assert.equal(registry.getReason("mkt-err"), null);

    // Double-release on stale acquisition handle must not release a newer acquisition
    const first = registry.tryAcquire("mkt-token", "First");
    assert.ok(first);
    first.release();

    const second = registry.tryAcquire("mkt-token", "Second");
    assert.ok(second);
    first.release();
    assert.equal(registry.isLocked("mkt-token"), true);
    assert.equal(registry.getReason("mkt-token"), "Second");

    second.release();
    assert.equal(registry.isLocked("mkt-token"), false);
  });

  it("rejects empty or whitespace-only market IDs", () => {
    const registry = new MarketOrderbookLockRegistry();
    assert.equal(registry.tryAcquire("", "empty"), null);
    assert.equal(registry.tryAcquire("   ", "whitespace"), null);
    assert.equal(registry.getSnapshot().size, 0);
  });
});
