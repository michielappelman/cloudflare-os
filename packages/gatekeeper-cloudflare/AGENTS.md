# Cloudflare gatekeeper

Cloudflare OAuth, serving four unrelated purposes from one connected account — sign-in
(`AUTH_GATEKEEPERS`), AI Gateway billing, **Workers Observability** read-only telemetry
resources, and the opt-in **Cloudflare API** resource (README "Cloudflare API resource"). Both
observability resource types request `workers-observability.read` and
`workers-scripts.metadata_read`. The metadata scope includes `com.cloudflare.edge.worker.script.analytics.read`,
which Cloudflare uses for per-Worker IAM, without granting script source access. The binding still
sets the read boundary (a whole account or one Worker).

- Layering: `observability-api.ts` is the only place that talks HTTP; `observability-parse.ts`
  validates every response (no blind casts); `observability-session.ts` is the agent-facing session,
  where every read funnels through one `#observe` so no path returns data unaudited;
  `observability-discovery.ts` derives field names/values from a sampled events query.
- Scopes fail closed to `BILLING_SCOPES`, and an omitted `resourceUrlPatterns` ("all resource types")
  is distinct from `[]` ("none"). Billing-only connections request neither observability scope.
  Legacy `workers-observability.read`-only grants still cover account observability;
  `ensureResources` prompts for fresh consent for Worker observability.
- Three provider behaviours return wrong-but-plausible data with no error, so none is trusted (all
  verified against a live account):
  - `telemetry/keys`/`values` **ignore** the `filters` they accept, so a constrained discovery call is
    answered from a filtered `telemetry/query` sample or it would disclose the whole account;
  - an unknown filter key matches nothing, which bites because a log's own fields are returned nested
    under `source` but indexed under their *bare* name (`{event: "x"}` → `source.event`, queried as
    `event`, hence `observabilityFieldKey` accepting the `source.` alias wherever a caller names a
    field);
  - `/accounts` pages at 20 by default, so it must be walked to the end.
- Worker-scoped bindings prepend an immutable `$metadata.service` filter *and* re-filter the
  response, since a filter the provider silently ignored would leak another Worker's telemetry. A
  dropped event proves the filter was not applied, so the provider's own `count` is then withheld
  rather than reported (it would count the whole account) and the drop is logged at `error`;
  `statistics` is kept, since it describes what the query cost rather than how much matched.
  Pagination cursors come from the provider's raw events rather than the surviving ones, so a
  fully-foreign page can't stall pagination and hide the caller's own older data.
- Trace *summaries* are account-only (their shape describes the whole cross-service trace); a Worker
  binding can still fetch its own events for a known trace id.
- `calculate()` is the one read with no second line of defence — an aggregate can't be un-mixed — so
  it rests solely on the injected filter; that is accepted and documented on the method, with the
  group-by fix left as a follow-up.
- A provider error message can quote a caller-supplied filter value back, so only its numeric `codes`
  are logged — filter *values* stay out of the audit trail (`summarizeFilter`), and the message
  travels to the caller who caused it.
- Observers: every read, through either binding, reports one subresource, `account/<accountId>`.
  `verifyObserverAccess` requires the collaborator's own credentials to pass
  `GET /workers/observability/queries?perPage=5` (account-level observability permission) and then
  `POST /workers/observability/telemetry/keys` with `limit: 1` (live telemetry permission).
  `addObserver` uses the same checks without caching. `UserAccount` reads scopes after obtaining a
  token, since refresh can narrow the grant. It denies without probing if either the token or
  account observability grant is missing. It caches verification per account (allow: 15 minutes;
  deny: 15 seconds), clears the cache on credential install, and throws if a reconnect overtakes
  the check. Indeterminate results throw and are never cached.
- Worker-only collaborator sharing requires a public, read-only per-Worker telemetry authorization
  endpoint from wobs/vega. Telemetry endpoints can return `200` with data silently filtered by
  IAM, so a successful read does not prove the collaborator can see the binding's telemetry.
  `/workers/scripts/{name}/settings` checks `script.read`, whereas Worker telemetry requires
  `script.analytics.read`; the account-level queries check prevents a Worker-only collaborator
  from passing on the strength of a successful telemetry request alone.

## Tests and configurators

- Tests are two vitest projects: `vitest.config.ts` (Node, pure logic) and `vitest.worker.config.ts`
  (workerd, for `RpcTarget`/`RpcStub`/Durable Objects). The workerd suite reaches the gatekeeper
  through a `TestHooks` Durable Object because a `DurableObjectClass` carrying `ctx.props` is only
  reachable via `ctx.facets` — the way the overseer instantiates it.
- `src/configurator/*.tsx` duplicate the resource-URL grammar from `resources.ts` and **must**:
  `build-gatekeeper-configurator.ts` transpiles each per-file, stripping only
  `@gadgets/configurator-ui` and type-only imports, so they cannot import runtime helpers.
  `__tests__/configurator-url.test.ts` keeps the copies in step, and `configurator-fields.test.ts`
  drives `render` against a mocked runtime — the runtime's `clearFields` only drops an
  autocomplete's typed query, so a dependent field must *also* be nulled through `setValues` or the
  stale value silently survives into the resource URL.

## Cloudflare API resource

- Layering: `api-spec.ts` (pure catalog over `src/api-spec/`, generated by
  `scripts/generate-api-spec.ts` and committed), `api-tiers.ts` (read/write/destructive/privileged/
  blocked), `api-scope.ts` (resource URL grammar and the pure binding checks), `api-client.ts` (the
  only HTTP), `api-redact.ts`, `api-describe.ts` (approval and observation text), `api-actions.ts`
  (SQLite action lifecycle, after `mcp-shared`'s), `api-gatekeeper.ts` (the DO plus
  `CloudflareApiHost`), `api-session.ts` (agent-facing).
- The DO's RPC surface is the `Gatekeeper` interface only. Anything the session needs lives on
  `CloudflareApiHost`, a plain object: a public DO method would be wrapped by `@validateRpc()` and
  callable by whoever holds the facet stub.
- Never forward a request the catalog cannot resolve, and never trust a provider-side filter: `/zones`
  is pinned to the account *and* re-filtered, and a `zone_id` is checked against the zone's own
  `account.id`. `applyAction()` repeats every check, because a zone can move while a change waits.
- capnweb-validate cannot validate generic return types, so session methods return `unknown`
  results.
- Tier lists name `cf`-style commands; `__tests__/api-catalog.test.ts` fails when a spec refresh
  renames one. Review new read-only POSTs individually: a "query" can write (`d1.query`).
- Gated by `ENABLE_API_RESOURCE`, including the scopes a "connect all" requests, so a deployment whose
  OAuth client does not allow `API_SCOPES` keeps working.
- Observers: every read (REST, GraphQL, the schema, a zone lookup, the stored result of an approved
  change) goes through the session's one `#observe`, which reports
  `api/account/<accountId>/user/<Cloudflare user id>`: what a read of an account returns depends on
  that member's roles, so the user is part of the resource and no probe of another member can
  stand in for it. `verifyObserverAccess` allows an observer only when their own connection is that
  same Cloudflare user (`CloudflareVerifier.cloudflareUserId`), and refuses any other ID, the
  telemetry resource's `account/<id>` included. The user id is learned from `/user` once per
  install of credentials (`UserAccount.getCloudflareUserId`, cleared in `#writeGrant`); a
  connection that cannot say fails the read rather than report a guess. Bindings minted since
  carry `reportsSubresources` and have a no-op `addObserver`; older ones keep refusing every
  collaborator and export that ID as their history.
- GraphQL (`api-graphql.ts`) cannot reuse the path checks, so it parses the query, rewrites each
  `zones` / `accounts` filter to a literal, and tags every scoped selection so each response row is
  checked. Widening the accepted shape (fragments, directives, more filter keys) needs the same
  rewrite-and-verify treatment; `__tests__/api-graphql.test.ts` holds the bypass attempts.
