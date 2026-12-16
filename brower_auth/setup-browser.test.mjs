import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { saveState } from "./setup-browser.mjs";

test("writes SDK-compatible state with restrictive modes, never overwrites", async () => {
  const root = await mkdtemp(join(tmpdir(), "muse-state-test-"));
  const directory = join(root, "dedicated");
  const device = {
    nodeId: "homelink-012abc",
    sdkToken: `mgst_${"A".repeat(43)}`,
  };
  const tokens = {
    access_token: "fake-access",
    refresh_token: "hatch_refresh:fake-refresh",
  };
  try {
    await saveState(directory, device, tokens, 1234567);
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    for (const name of ["identity.json", "pairing.json", "sdk_token"]) {
      assert.equal((await stat(join(directory, name))).mode & 0o777, 0o600);
    }
    assert.deepEqual(
      JSON.parse(await readFile(join(directory, "identity.json"), "utf8")),
      { mac: "02:00:00:01:2a:bc" },
    );
    const pairing = JSON.parse(
      await readFile(join(directory, "pairing.json"), "utf8"),
    );
    assert.equal(pairing.node_id, device.nodeId);
    assert.equal(pairing.access_token_saved_at, 1234);
    assert.equal(pairing.sdk_token_hint, device.sdkToken.slice(0, 12));
    await assert.rejects(saveState(directory, device, tokens), {
      code: "EEXIST",
    });
    assert.equal(
      JSON.parse(await readFile(join(directory, "pairing.json"), "utf8"))
        .pairing_id,
      pairing.pairing_id,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
