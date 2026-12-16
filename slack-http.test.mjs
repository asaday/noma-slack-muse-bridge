import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { slackSettings } from "./bridge-core.mjs";
import { slackWebhook } from "./slack-http.mjs";

const secret = "test-only";
const timestamp = 1_800_000_000;
const settings = () =>
  slackSettings({ SLACK_TEAM_ID: "T123", SLACK_CHANNEL_IDS: "C123" });
const body = {
  type: "event_callback",
  team_id: "T123",
  event_id: "Ev1",
  event: {
    type: "message",
    channel: "C123",
    user: "U123",
    ts: "1.000001",
    text: "\u3053\u3093\u306b\u3061\u306f",
  },
};

function signed(
  raw,
  { sent = raw, stamp = timestamp, path = "/slack/events" } = {},
) {
  const signature = createHmac("sha256", secret)
    .update(`v0:${stamp}:${raw}`)
    .digest("hex");
  return new Request(`https://example.test${path}`, {
    method: "POST",
    body: sent,
    headers: {
      "content-type": "application/json",
      "x-slack-signature": `v0=${signature}`,
      "x-slack-request-timestamp": String(stamp),
    },
  });
}

test("verifies the raw Slack bytes and only enqueues allowed message events", async () => {
  const events = [];
  const reports = [];
  const options = {
    secret,
    settings,
    now: timestamp * 1000,
    enqueue: async (event) => {
      events.push(event);
      return "queued";
    },
    report: (entry) => reports.push(entry),
  };
  const raw = JSON.stringify(body, null, 2);
  assert.equal((await slackWebhook(signed(raw), options)).status, 200);
  assert.equal(
    (
      await slackWebhook(
        signed(JSON.stringify({ ...body, team_id: "T999" })),
        options,
      )
    ).status,
    200,
  );
  assert.equal(events.length, 1);
  assert.equal(JSON.parse(events[0].message).text, "\u3053\u3093\u306b\u3061\u306f");
  assert.equal(
    (await slackWebhook(signed(raw, { sent: JSON.stringify(body) }), options))
      .status,
    401,
  );
  assert.equal(
    (await slackWebhook(signed(raw, { stamp: timestamp - 301 }), options))
      .status,
    401,
  );
  assert.equal(
    (await slackWebhook(signed(raw, { path: "/" }), options)).status,
    404,
  );
  assert.equal(events.length, 1);
  assert.deepEqual(
    reports.map(({ status, reason }) => [status, reason]),
    [
      [200, "queued"],
      [200, "workspace-mismatch"],
      [401, "signature-rejected"],
      [401, "signature-rejected"],
      [404, "route-not-found"],
    ],
  );
});

test("does not acknowledge an unconfirmed or full queue", async () => {
  for (const [outcome, reason] of [
    [undefined, "enqueue-unconfirmed"],
    ["full", "queue-full"],
  ]) {
    const reports = [];
    const response = await slackWebhook(signed(JSON.stringify(body)), {
      secret,
      settings,
      now: timestamp * 1000,
      enqueue: async () => outcome,
      report: (entry) => reports.push(entry),
    });
    assert.equal(response.status, 503);
    assert.equal(reports[0].reason, reason);
  }
});

test("answers signed URL verification and rejects oversized requests", async () => {
  const options = { secret, now: timestamp * 1000 };
  const raw = JSON.stringify({
    type: "url_verification",
    challenge: "example",
  });
  assert.deepEqual(await (await slackWebhook(signed(raw), options)).json(), {
    challenge: "example",
  });
  assert.equal(
    (await slackWebhook(signed(" ".repeat(256 * 1024 + 1)), options)).status,
    413,
  );
});
