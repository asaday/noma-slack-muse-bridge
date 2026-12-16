import assert from "node:assert/strict";
import { test } from "node:test";
import {
  dmSkipDiagnostic,
  inbox,
  slackMessage,
  slackPreview,
  slackSkipReason,
} from "./bridge.mjs";
import { slackSettings } from "./slack-socket.mjs";

const settings = {
  team: "T123",
  channels: new Set(["C111"]),
  ignoreUsers: new Set(["U999"]),
};
const event = {
  type: "message",
  channel: "C111",
  user: "U123",
  text: "\u3053\u3093\u306b\u3061\u306f",
  ts: "123.456789",
};
const body = { team_id: "T123", event_id: "Ev123", event };

test("reports why an incoming DM was rejected without returning its contents", () => {
  const dm = {
    ...body,
    event: { ...event, channel: "D111", channel_type: "im" },
  };
  for (const [authorizations, reason] of [
    [undefined, "authorization-missing"],
    [[{ team_id: "T123", is_bot: false }], "no-bot-authorization"],
    [[{ team_id: "T000", is_bot: true }], "bot-workspace-mismatch"],
    [[{ team_id: "T123", is_bot: true }], null],
  ]) {
    const payload = { ...dm, authorizations };
    assert.equal(dmSkipDiagnostic(payload, settings), reason);
    assert.equal(Boolean(slackMessage(payload, settings)), reason === null);
  }
  assert.equal(dmSkipDiagnostic({ ...dm, team_id: "T000" }, settings), null);
});

test("accepts only the verified Muse conversation without bot authorization", () => {
  const env = {
    SLACK_TEAM_ID: "T123",
    SLACK_CHANNEL_IDS: "*",
    SLACK_VERIFIED_MUSE_DM_IDS: "D111",
  };
  const configured = slackSettings(env);
  const incoming = {
    ...body,
    authorizations: [{ team_id: "T123", is_bot: false }],
    event: { ...event, channel: "D111", channel_type: "im" },
  };
  assert.ok(slackMessage(incoming, configured));
  for (const denied of [
    { ...incoming, team_id: "T000" },
    { ...incoming, event: { ...incoming.event, channel: "D222" } },
    { ...incoming, event: { ...incoming.event, channel_type: "mpim" } },
  ])
    assert.equal(slackMessage(denied, configured), null);
  assert.throws(() =>
    slackSettings({ ...env, SLACK_VERIFIED_MUSE_DM_IDS: "*" }),
  );
});

test("distinguishes filtered messages while rejecting unverified DMs", () => {
  for (const [changes, reason] of [
    [{ user: "U999" }, "ignored-user"],
    [{ bot_id: "B111" }, "bot-or-app"],
    [{ subtype: "message_changed" }, "message-subtype"],
    [{ text: "" }, "no-text"],
    [{ thread_ts: "invalid" }, "invalid-metadata"],
    [{ channel: "D999" }, "outside-scope"],
  ]) {
    assert.equal(
      slackSkipReason({ ...body, event: { ...event, ...changes } }, settings),
      reason,
    );
  }
});

test("Slack previews stay on one line and are bounded", () => {
  assert.equal(slackPreview("one\ntwo\x1b"), '"one two "');
  assert.equal(
    JSON.parse(slackPreview("😀".repeat(161))),
    "😀".repeat(160) + "…",
  );
});

test("forwards a normal post and preserves the parent of a thread reply", () => {
  assert.equal(
    JSON.parse(slackMessage(body, settings).message).thread_ts,
    event.ts,
  );
  const reply = slackMessage(
    { ...body, event: { ...event, thread_ts: "122.456789" } },
    settings,
  );
  assert.equal(JSON.parse(reply.message).thread_ts, "122.456789");
});

test("blocks unavailable channels, bot feedback, ignored users and non-creation events", () => {
  for (const changes of [
    { channel: "C000" },
    { bot_id: "B111" },
    { user: "U999" },
    { subtype: "message_changed" },
  ]) {
    assert.equal(
      slackMessage({ ...body, event: { ...event, ...changes } }, settings),
      null,
    );
  }
  assert.equal(slackMessage({ ...body, team_id: "T000" }, settings), null);
});

test("wildcard accepts public and private channels only in the configured workspace", () => {
  const env = { SLACK_TEAM_ID: "T123", SLACK_CHANNEL_IDS: "*" };
  const all = slackSettings(env);
  for (const channel of ["C111", "C222", "G111"]) {
    const channel_type = channel.startsWith("G") ? "group" : "channel";
    assert.ok(
      slackMessage(
        { ...body, event: { ...event, channel, channel_type } },
        all,
      ),
    );
  }
  assert.equal(
    slackMessage({ ...body, event: { ...event, channel: "D111" } }, all),
    null,
  );
  assert.equal(slackMessage({ ...body, team_id: "T000" }, all), null);
  for (const value of ["", "*,C111"]) {
    assert.throws(() => slackSettings({ ...env, SLACK_CHANNEL_IDS: value }));
  }
});

test("accepts app DMs from different users without configuring conversation IDs", () => {
  const env = {
    SLACK_TEAM_ID: "T123",
    SLACK_CHANNEL_IDS: "*",
  };
  const configured = slackSettings(env);
  for (const [channel, user] of [
    ["D111", "U123"],
    ["D222", "U456"],
  ]) {
    assert.ok(
      slackMessage(
        {
          ...body,
          authorizations: [{ team_id: "T123", is_bot: true }],
          event: { ...event, channel, user, channel_type: "im" },
        },
        configured,
      ),
    );
  }
  for (const authorizations of [
    undefined,
    [],
    [{ team_id: "T123", is_bot: false }],
    [{ team_id: "T000", is_bot: true }],
  ]) {
    assert.equal(
      slackMessage(
        {
          ...body,
          authorizations,
          event: { ...event, channel: "D111", channel_type: "im" },
        },
        configured,
      ),
      null,
    );
  }
});

test("group DMs and ambiguous G IDs stay out of scope even with wildcard channels", () => {
  const all = slackSettings({ SLACK_TEAM_ID: "T123", SLACK_CHANNEL_IDS: "*" });
  for (const changes of [
    { channel: "G111", channel_type: "mpim" },
    { channel: "G111" },
    { channel: "D111" },
    { channel: "D111", channel_type: "mpim" },
    { channel: "C111", channel_type: "mpim" },
  ]) {
    assert.equal(
      slackSkipReason(
        {
          ...body,
          authorizations: [{ team_id: "T123", is_bot: true }],
          event: { ...event, ...changes },
        },
        all,
      ),
      "outside-scope",
    );
  }
});

test("keeps FIFO order during retries and deduplicates finished events temporarily", () => {
  const queue = inbox();
  const first = { key: "first", message: "one" };
  assert.equal(queue.put(first, 1), "queued");
  assert.equal(queue.put(first, 2), "duplicate");
  assert.equal(queue.put({ key: "second", message: "two" }, 3), "queued");
  assert.equal(queue.next(4).id, "first");
  assert.equal(queue.next(5).id, "first");
  queue.finish("first", 6);
  assert.equal(queue.next(7).id, "second");
  assert.equal(queue.put(first, 8), "duplicate");
  assert.equal(queue.next(600_003), undefined);
  assert.equal(queue.put(first, 600_006), "queued");
  assert.equal(inbox().next(), undefined);
});

test("caps the pending queue and allows new events after expiry", () => {
  const queue = inbox();
  const extra = { key: "extra", message: "new post" };
  for (let i = 0; i < 500; i++) {
    assert.equal(queue.put({ key: String(i), message: "post" }, 1), "queued");
  }
  assert.equal(queue.put(extra, 2), "full");
  assert.equal(queue.next(600_001), undefined);
  assert.equal(queue.put(extra, 600_002), "queued");
});
