// The fork's AI-chosen workspace icon reaches the owner's workspace listing through the listing
// sync (WorkspaceListing.icon), the same path the title takes.
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Harness, startHarness } from "../src/harness.js";
import { SCRIPTED_MODEL_ID, scriptedModelRouter } from "../src/mock-model.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import { connect, nextUsernames, signUp, waitFor } from "../src/rpc-client.js";

let harness: Harness | undefined;
// The scripted model answers the icon prompt with "🧪".
const models = scriptedModelRouter();
const network = new NetworkInterceptor({ handlers: [models.handler] });

beforeAll(async () => {
  network.install();
  harness = await startHarness({ gatekeepers: [] });
});

afterAll(async () => {
  try {
    await harness?.server.close();
  } finally {
    network.uninstall();
  }
});

it("lists the icon chosen for a renamed workspace", async () => {
  if (harness === undefined) throw new Error("Workshop harness did not start");
  const owner = nextUsernames("icon").at(0)!;
  using publicApi = connect(harness.url);
  using authenticated = await signUp(publicApi, owner);
  // The icon is chosen by the account's quick model, as titles are.
  const { userModel } = models.script([]);
  await authenticated.addModel(userModel.profile, userModel.config);
  await authenticated.setQuickModel(SCRIPTED_MODEL_ID);
  using workspace = await authenticated.newWorkspace();
  const { id } = await workspace.getMetadata();
  await workspace.setTitle("Lab notebook");
  await workspace.newChat("Record this without running an agent", null, "auto");

  const listed = await waitFor("the workspace to be listed with its icon", async () => {
    const entry = (await authenticated.listWorkspaces()).find(workspace => workspace.id === id);
    return entry?.icon ? entry : null;
  });
  expect(listed).toMatchObject({ id, title: "Lab notebook", icon: "🧪" });
});
