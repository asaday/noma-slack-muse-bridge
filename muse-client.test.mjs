import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MuseHttpError } from "muse-client";
import {
  museDelivery,
  openMuseAccount,
  parseMuseCredentials,
  readMuseCredentials,
} from "./muse-client.mjs";

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "bridge-muse-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pairing = { access_token: "device", refresh_token: "refresh" };
  const save = (extra) =>
    writeFile(
      join(dir, "pairing.json"),
      JSON.stringify({ ...pairing, ...extra }),
    );
  await Promise.all([
    writeFile(
      join(dir, "identity.json"),
      JSON.stringify({ mac: "02:00:00:aa:bb:cc" }),
    ),
    writeFile(join(dir, "sdk_token"), "sdk\n"),
    save(),
  ]);
  return { dir, save };
}

test("loads legacy Muse auth and honors the stored paired node ID", async (t) => {
  const { dir, save } = await fixture(t);
  assert.equal((await readMuseCredentials(dir)).deviceId, "homelink-aabbcc");
  await save({ node_id: "gadget-aabbcc", noise_host: "hatch.metaaivm.com" });
  const credentials = await readMuseCredentials(dir);
  assert.equal(credentials.deviceId, "gadget-aabbcc");
  assert.equal(credentials.sdkToken, "sdk");
  await save({ api_url_v2: "https://example.test" });
  await assert.rejects(readMuseCredentials(dir), /default Muse hosts/);
  await save({ noise_host: "example.test" });
  await assert.rejects(readMuseCredentials(dir), /default Muse hosts/);
  await save({ access_token_saved_at: null });
  await assert.rejects(readMuseCredentials(dir), /timestamp/);
});

test("bridge and terminal chat cannot share one account concurrently", async (t) => {
  if (process.getuid?.() === 0) return t.skip("Muse refuses to run as root");
  const { dir } = await fixture(t);
  const account = await openMuseAccount(dir);
  try {
    await assert.rejects(openMuseAccount(dir), { code: "ELOCKED" });
  } finally {
    await account.release();
  }
  await (await openMuseAccount(dir)).release();
});

test("loads Muse credentials from JSON without a pairing directory", async (t) => {
  const credentials = {
    deviceId: "homelink-0f549b",
    accessToken: "fixture-access",
    refreshToken: "fixture-refresh",
    sdkToken: "fixture-sdk",
  };
  const raw = JSON.stringify(credentials);
  assert.deepEqual(parseMuseCredentials(raw), credentials);
  assert.throws(() => parseMuseCredentials("broken"), /valid JSON/);
  assert.throws(
    () =>
      parseMuseCredentials(
        JSON.stringify({ ...credentials, apiUrl: "https://example.test" }),
      ),
    /Invalid MUSE_CREDENTIALS/,
  );
  if (process.getuid?.() === 0) return t.skip("Muse refuses to run as root");
  const account = await openMuseAccount("/nonexistent/muse-credentials", raw);
  try {
    await assert.rejects(
      openMuseAccount("/nonexistent/muse-credentials", raw),
      { code: "ELOCKED" },
    );
  } finally {
    await account.release();
  }
});

test("passes a Slack image, caption and side chat in one SDK request", async () => {
  const signal = new AbortController().signal;
  const delivery = museDelivery(async () => ({
    async sendMessage(message, options) {
      assert.equal(message, "caption");
      assert.deepEqual(options, {
        sessionId: "side-chat",
        signal,
        images: [
          {
            data: Buffer.from([1, 2, 3]),
            mimeType: "image/png",
            filename: "slack-image.png",
          },
        ],
      });
    },
    close() {},
  }));
  assert.deepEqual(
    await delivery.send(
      {
        message: "caption",
        session_id: "side-chat",
        image: { mime_type: "image/png", data_base64: "AQID" },
      },
      signal,
    ),
    { ok: true },
  );
  delivery.close();
});

test("only retries before sending or on HTTP 429, and reconnects after ambiguous failure", async () => {
  let connects = 0;
  let sends = 0;
  let closes = 0;
  const delivery = museDelivery(async () => {
    if (++connects === 1) throw new Error("offline");
    return {
      async sendMessage() {
        if (++sends === 1) throw new MuseHttpError(429, "/chat/stream");
        if (sends === 2) throw new MuseHttpError(400, "/chat/stream");
        if (sends === 3) throw new Error("lost acknowledgement");
      },
      close() {
        closes++;
      },
    };
  });
  const request = { message: "new post" };
  assert.deepEqual(await delivery.send(request), {
    retry: true,
    status: undefined,
  });
  assert.equal(sends, 0);
  assert.deepEqual(await delivery.send(request), { retry: true, status: 429 });
  assert.deepEqual(await delivery.send(request), { retry: false, status: 400 });
  assert.equal(await delivery.send(request), null);
  assert.equal(closes, 1);
  assert.deepEqual(await delivery.send(request), { ok: true });
  assert.equal(connects, 3);
  delivery.close();
});
