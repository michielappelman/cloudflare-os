// A hook's stored callback is a persistent stub: every read of its record mints a new one, and
// each that is called restores a target in the gadget's facet. That target, the facet, and the
// workspace object stay awake until the stub is disposed. The runtime does that by itself only
// when it happens to collect garbage, so a scheduled hook once kept an idle workspace awake for
// hours. These tests count the targets a real gadget has restored and released.

import { describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { serializeAdminConfig } from "../src/admin-config.js";
import { DEFAULT_ADMIN_CONFIG } from "../src/storage-schema/admin-settings-storage.js";
import type { OverseerDurableObject } from "../src/overseer.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

const GADGET_ID = 1;
const HOOK_ID = 5;

const SERVER_JS = `
import { DurableObject, RpcTarget, restore } from "cloudflare:workers";

export class Gadget extends DurableObject {
  counts = { restored: 0, disposed: 0, delivered: [] };
  getCounts() { return this.counts; }
  mintCallback() { return this.ctx.restore({}); }
  [restore]() {
    this.counts.restored++;
    return new Callback(this.counts);
  }
}

class Callback extends RpcTarget {
  constructor(counts) { super(); this.counts = counts; }
  deliver(event) { this.counts.delivered.push(event); return "ok:" + event; }
  fail() { throw new Error("gadget refused"); }
  open() { return new Child(); }
  [Symbol.dispose]() { this.counts.disposed++; }
}

class Child extends RpcTarget {
  ping() { return "pong"; }
}
`;

let doCounter = 0;

// Runs `fn` in a workspace whose gadget has a hook bound, enabled, and delivered by no one yet.
async function withHook(
    fn: (instance: OverseerDurableObject, impl: any, live: () => Promise<number>) => Promise<void>) {
  let stub = env.TEST_OVERSEER.getByName(`hook-callback-lifetime-${++doCounter}`);
  await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
    let impl = (instance as unknown as { impl: any }).impl;
    (instance as any).env = {
      ...(instance as any).env,
      BLUEPRINTS: { get: async () => serializeAdminConfig(DEFAULT_ADMIN_CONFIG) },
    };
    impl.assertGatekeeperUsable = () => {};
    impl.settleMoves = async () => {};
    let commitId = await impl.gitCache.writeFilesAsCommit(new Map([["server.js", SERVER_JS]]), {
      parents: [], author: { name: "Alice", email: "alice@example.com" },
      message: "test commit", timestamp: new Date(1700000000_000),
    });
    impl.storage.gadgets.put({
      type: "gadget", id: GADGET_ID, title: "G", created: new Date(0), bindingName: "G",
      bindings: {}, commitId,
    });
    using gadget = await impl.getGadgetFacet(GADGET_ID);
    {
      using callback = await gadget.mintCallback();
      impl.storage.boundHooks.put({
        id: HOOK_ID, actionId: 1, gatekeeperId: 2, gadgetId: GADGET_ID, vendorId: "email",
        controller: undefined, callback, description: { title: "h", description: "h" },
        enabled: true,
      });
    }
    let live = async () => {
      using counts = await gadget.getCounts();
      return counts.restored - counts.disposed;
    };
    await fn(instance, impl, live);
  });
}

describe("a hook firing's stored callback", () => {
  it("is released once each delivery returns", () => withHook(async (instance, _impl, live) => {
    let before = await live();
    for (let i = 0; i < 5; i++) {
      let firing = await instance.startHook(HOOK_ID);
      using callback = firing.callback as any;
      expect(await callback.deliver(i)).toBe(`ok:${i}`);
    }
    await vi.waitFor(async () => expect(await live()).toBe(before));
  }));

  it("is released when the gadget's method throws", () => withHook(async (instance, _impl, live) => {
    let before = await live();
    let firing = await instance.startHook(HOOK_ID);
    using callback = firing.callback as any;
    // `rejects` calls a function it is given, and an RPC promise looks like one.
    await expect((async () => await callback.fail())()).rejects.toThrow("gadget refused");
    await vi.waitFor(async () => expect(await live()).toBe(before));
  }));

  it("is released across a restart for a code update", () => withHook(async (instance, impl) => {
    let firing = await instance.startHook(HOOK_ID);
    using callback = firing.callback as any;
    expect(await callback.deliver("before")).toBe("ok:before");
    impl.bumpVersion([GADGET_ID]);
    // The same firing reaches the restarted gadget, whose counts start over.
    expect(await callback.deliver("after")).toBe("ok:after");
    using gadget = await impl.getGadgetFacet(GADGET_ID);
    using counts = await gadget.getCounts();
    expect(counts.delivered).toEqual(["after"]);
    await vi.waitFor(async () => {
      using now = await gadget.getCounts();
      expect(now.restored - now.disposed).toBe(0);
    });
  }));

  it("leaves a stub the delivery returned usable", () => withHook(async (instance, _impl, live) => {
    let before = await live();
    let firing = await instance.startHook(HOOK_ID);
    using callback = firing.callback as any;
    using child = await callback.open();
    await vi.waitFor(async () => expect(await live()).toBe(before));
    expect(await child.ping()).toBe("pong");
  }));
});
