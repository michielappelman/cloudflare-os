// OverseerImpl.ensureAmbientCapsules(), which every open() runs to give the workspace a connection
// for each singleton account its owner has: one connection per account however many opens overlap,
// no retry of an account that offers no session, and spaced retries of one that fails.
//
// Runs against a real OverseerDurableObject. The owner's Durable Object and the gatekeeper facets
// are fakes.

import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { OverseerDurableObject } from "../src/overseer.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

function account(vendorId: string, accountId: number) {
  return { vendorId, accountId, description: { singleton: { tsType: "Session" } } };
}

function missingMethod() {
  return new TypeError(
      'The RPC receiver does not implement the method "getSingletonGatekeeperClass".');
}

// Runs `fn` in a workspace whose owner has `accounts`. `getClass` answers for each account's
// getSingletonGatekeeperClass().
async function withAccounts(
    accounts: ReturnType<typeof account>[], getClass: (accountId: number) => Promise<unknown>,
    fn: (impl: any, asked: number[], bound: () => string[]) => Promise<void>) {
  let stub = env.TEST_OVERSEER.getByName(`ambient-capsules-${crypto.randomUUID()}`);
  await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
    let impl = (instance as unknown as { impl: any }).impl;
    let asked: number[] = [];
    impl.ownerId = "owner-user-do";
    impl.ownerUserDo = () => ({
      listProvidedAccounts: async () => accounts,
      getSingletonGatekeeperClass: async (accountId: number) => {
        asked.push(accountId);
        return getClass(accountId);
      },
    });
    impl.getGatekeeperFacet = async () => ({
      describe: async () => ({ title: "Test", url: "https://example.com/" }),
    });
    let bound = () => [...impl.storage.gatekeepers.list()].map(gk => gk.creationSpec.vendorId);
    await fn(impl, asked, bound);
  });
}

function provisionFailures(errors: { mock: { calls: unknown[][] } }) {
  return errors.mock.calls.filter(
      call => JSON.stringify(call).includes("ambient.capsule.provision.failed"));
}

afterEach(() => { vi.restoreAllMocks(); });

describe("ensureAmbientCapsules", () => {
  it("adds one connection per account when opens overlap", () => withAccounts(
      [account("library", 1), account("notes", 2)], async () => ({}),
      async (impl, asked, bound) => {
    await Promise.all([1, 2, 3, 4].map(() => impl.ensureAmbientCapsules()));
    expect(bound()).toEqual(["library", "notes"]);
    expect(asked).toEqual([1, 2]);

    // The pass is over, so a later open runs its own, which finds nothing to add.
    await impl.ensureAmbientCapsules();
    expect(bound()).toEqual(["library", "notes"]);
    expect(asked).toEqual([1, 2]);
  }));

  it("skips an account that offers no session, quietly, and adds the others", () => withAccounts(
      [account("telegram", 1), account("library", 2)],
      async accountId => { if (accountId === 1) throw missingMethod(); return {}; },
      async (impl, asked, bound) => {
    let errors = vi.spyOn(console, "error").mockImplementation(() => {});
    for (let i = 0; i < 5; i++) await impl.ensureAmbientCapsules();
    expect(bound()).toEqual(["library"]);
    expect(asked).toEqual([1, 2]);
    expect(provisionFailures(errors)).toEqual([]);
  }));

  it("asks an account that offered no session again after an hour", () => withAccounts(
      [account("telegram", 1)], async () => { throw missingMethod(); },
      async (impl, asked) => {
    let now = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    await impl.ensureAmbientCapsules();
    now.mockReturnValue(1_800_000_000_000 + HOUR_MS - 1);
    await impl.ensureAmbientCapsules();
    expect(asked).toHaveLength(1);
    now.mockReturnValue(1_800_000_000_000 + HOUR_MS);
    await impl.ensureAmbientCapsules();
    expect(asked).toHaveLength(2);
  }));

  it("spaces retries of a failing account from a minute up to an hour", () => withAccounts(
      [account("decision", 1)], async () => { throw new Error("internal error"); },
      async (impl, asked) => {
    let errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(Math, "random").mockReturnValue(0);  // no jitter
    let time = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => time);
    await impl.ensureAmbientCapsules();
    for (let minutes of [1, 2, 4, 8, 16, 32, 60, 60]) {
      let before = asked.length;
      time += minutes * MINUTE_MS - 1;
      await impl.ensureAmbientCapsules();
      expect(asked).toHaveLength(before);
      time += 1;
      await impl.ensureAmbientCapsules();
      expect(asked).toHaveLength(before + 1);
    }
    expect(provisionFailures(errors)).toHaveLength(asked.length);
  }));

  it("takes at most half off a delay as jitter", () => withAccounts(
      [account("decision", 1)], async () => { throw new Error("internal error"); },
      async (impl, asked) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(Math, "random").mockReturnValue(1);
    let now = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    await impl.ensureAmbientCapsules();
    now.mockReturnValue(1_800_000_000_000 + MINUTE_MS / 2 - 1);
    await impl.ensureAmbientCapsules();
    expect(asked).toHaveLength(1);
    now.mockReturnValue(1_800_000_000_000 + MINUTE_MS / 2);
    await impl.ensureAmbientCapsules();
    expect(asked).toHaveLength(2);
  }));

  it("adds the connection once a failing account recovers", () => {
    let failing = true;
    return withAccounts(
        [account("decision", 1)],
        async () => { if (failing) throw new Error("internal error"); return {}; },
        async (impl, _asked, bound) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      let now = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
      await impl.ensureAmbientCapsules();
      expect(bound()).toEqual([]);
      failing = false;
      now.mockReturnValue(1_800_000_000_000 + MINUTE_MS);
      await impl.ensureAmbientCapsules();
      expect(bound()).toEqual(["decision"]);
    });
  });
});
