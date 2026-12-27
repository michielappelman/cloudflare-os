// What a client leaves behind in the workspace when it goes: a stub of the client's that the
// workspace kept, a storage subscription, or a session counted as live would each keep the
// workspace awake for no one. The clients here reach a real OverseerDurableObject over RPC, so that
// going away releases what a real disconnect does.

import { describe, expect, it, vi } from "vitest";
import { env, RpcStub as NativeRpcStub, RpcTarget } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { AiChatMetadata } from "@gadgets/workshop-shared/api";
import type { OverseerDurableObject } from "../src/overseer.js";
import "./test-worker.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

const OWNER_USER_ID = "owner-user-do";
const MEMBER_USER_ID = "member-user-do";
const PROFILES: Record<string, { type: "user"; id: string; name: string }> = {
  [OWNER_USER_ID]: { type: "user", id: "owner@example.test", name: "Owner" },
  [MEMBER_USER_ID]: { type: "user", id: "carol@example.test", name: "Carol" },
};

class Subscriber extends RpcTarget {
  live = 1;
  metadataFor: number[] = [];
  streamGeneration() {}
  metadata(chat: AiChatMetadata) { this.metadataFor.push(chat.id); }
  message() {}
  deleted() {}
  stream() {}
  changeApplied() {}
  // Every Cap'n Web stub answers this; a native one passes the call on to its target.
  onRpcBroken() {}
  [Symbol.dispose]() { this.live--; }
}

function workspace() {
  let stub = env.TEST_OVERSEER.getByName(`session-lifetime-${crypto.randomUUID()}`);
  let inside = <T>(fn: (impl: any) => T | Promise<T>): Promise<T> =>
      runInDurableObject(stub, (instance: OverseerDurableObject) =>
          fn((instance as unknown as { impl: any }).impl));
  return {
    inside,
    setUp: (overrides: (impl: any) => void = () => {}) => inside(impl => {
      impl.ownerId = OWNER_USER_ID;
      impl.users = { idFromString: (id: string) => id, get: (id: string) => ({
        id, whoami: async () => PROFILES[id], recordSharedWorkspaceOpen: async () => {},
      }) };
      impl.wrapUserDo = (user: unknown) => user;
      impl.ensureAmbientCapsules = async () => {};
      impl.syncDirectory = () => {};
      impl.markListingDirty = () => {};
      impl.authorizeCollaborator = async () => ({ role: "build" });
      overrides(impl);
    }),
    open: (userId = MEMBER_USER_ID) => stub.open(
        userId, PROFILES[userId].id, new NativeRpcStub<() => void>(() => {})) as any,
    liveBuilds: () => inside(impl => impl.liveSessionCounts().build as number),
    putChat: (id: number) => inside(impl => {
      let now = new Date();
      impl.storage.chatMeta.put({ id, title: "Chat", mode: "auto", started: now, lastActive: now });
    }),
  };
}

describe("a client that goes away", () => {
  it("leaves no session once its open has resolved", async () => {
    let ws = workspace();
    await ws.setUp();
    let client = await ws.open();
    expect(await ws.liveBuilds()).toBe(1);
    client[Symbol.dispose]();
    await vi.waitFor(async () => expect(await ws.liveBuilds()).toBe(0));
  });

  it("leaves no session when it goes before its open resolves", async () => {
    let ws = workspace();
    let gate = { reached: false, open: false, passed: false };
    await ws.setUp(impl => {
      // Polled, as a promise can't be shared between the test and the workspace's object.
      impl.authorizeCollaborator = async () => {
        gate.reached = true;
        while (!gate.open) await new Promise(resolve => setTimeout(resolve, 5));
        gate.passed = true;
        return { role: "build" };
      };
    });
    let opening = ws.open();
    opening.catch(() => {});
    await vi.waitFor(() => expect(gate.reached).toBe(true));
    opening[Symbol.dispose]();
    gate.open = true;
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(gate.passed).toBe(true);
    await vi.waitFor(async () => expect(await ws.liveBuilds()).toBe(0));
  });

  it("leaves no chat subscription, however often it subscribes", async () => {
    let ws = workspace();
    await ws.setUp();
    using client = await ws.open();
    for (let i = 1; i <= 3; i++) {
      let subscriber = new Subscriber();
      let lease = await client.subscribeToChat(subscriber, new Date(0));
      await ws.putChat(i);
      // Told of the new chat once, by this subscription alone.
      await vi.waitFor(() => expect(subscriber.metadataFor.filter(id => id === i)).toEqual([i]));
      lease[Symbol.dispose]();
      await vi.waitFor(() => expect(subscriber.live).toBe(0));
    }
    // The session itself, and no lease.
    await vi.waitFor(async () => expect(await ws.liveBuilds()).toBe(1));
  });

  it("leaves no chat subscription when it goes before the subscription resolves", async () => {
    let ws = workspace();
    await ws.setUp();
    using client = await ws.open();
    let subscriber = new Subscriber();
    let subscribing = client.subscribeToChat(subscriber);
    subscribing.catch(() => {});
    subscribing[Symbol.dispose]();
    await vi.waitFor(() => expect(subscriber.live).toBe(0));
    await vi.waitFor(async () => expect(await ws.liveBuilds()).toBe(1));
  });

  it("keeps a subscription delivering for as long as its client holds it", async () => {
    let ws = workspace();
    await ws.setUp();
    using client = await ws.open();
    let subscriber = new Subscriber();
    using _lease = await client.subscribeToChat(subscriber);
    for (let i = 1; i <= 3; i++) await ws.putChat(i);
    await vi.waitFor(() => expect(subscriber.metadataFor).toEqual([1, 2, 3]));
    expect(subscriber.live).toBe(1);
  });
});

describe("subscribeToMetadata", () => {
  it("releases its callback when the owner cannot be looked up", async () => {
    let ws = workspace();
    await ws.setUp();
    using client = await ws.open();
    await ws.inside(impl => {
      let get = impl.users.get;
      impl.users.get = (id: string) => ({
        ...get(id), whoami: async () => { throw new Error("no owner"); },
      });
    });
    let live = 1;
    let callback = Object.assign(() => {}, { [Symbol.dispose]() { live--; } });
    await expect((async () => await client.subscribeToMetadata(callback))())
        .rejects.toThrow("no owner");
    await vi.waitFor(() => expect(live).toBe(0));
  });
});
