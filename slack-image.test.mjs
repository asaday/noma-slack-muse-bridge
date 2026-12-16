import assert from "node:assert/strict";
import { test } from "node:test";
import { musePayload, slackMessage } from "./bridge.mjs";
import {
  downloadSlackImage,
  readImageToken,
  slackImage,
} from "./slack-image.mjs";

test("accepts an optional bot token value, not a file path", () => {
  assert.equal(readImageToken(undefined), undefined);
  assert.equal(readImageToken("  "), undefined);
  assert.equal(readImageToken(" xoxb-fake-token\n"), "xoxb-fake-token");
  assert.throws(
    () => readImageToken("./slack_bot_token"),
    /Invalid Slack bot token/,
  );
});

const file = {
  mimetype: "image/png",
  url_private_download:
    "https://files.slack.com/files-pri/T123-F123/download/image.png",
};
const event = {
  team_id: "T123",
  event_id: "Ev123",
  event: {
    type: "message",
    subtype: "file_share",
    channel: "C123",
    user: "U123",
    ts: "123.456789",
    files: [file],
  },
};
const scope = { team: "T123", channels: null, ignoreUsers: new Set() };
const image = { mime_type: "image/png", data_base64: "iVBORw0KGgo=" };

test("uses the configured Slack prompt without changing the post JSON", async () => {
  const post = JSON.stringify({ channel: "C123", text: "First line\nSecond line" });
  const fallback =
    "New Slack message. The text field contains an external post. Reply in the channel specified by the channel field.";
  for (const [prompt, expected] of [
    [undefined, fallback],
    [" \n ", fallback],
    [
      " Summarize this post.\nDo not reply. ",
      "Summarize this post.\nDo not reply.",
    ],
  ]) {
    const { request } = await musePayload(post, undefined, undefined, undefined, {
      prompt,
    });
    assert.equal(request.message, `${expected}\n${post}`);
  }
});

test("sends an image-only post as a separate Muse JSON image field", async () => {
  assert.equal(slackMessage(event, scope), null);
  const { message } = slackMessage(event, { ...scope, imageEnabled: true });
  const result = await musePayload(
    message,
    "side",
    "test",
    undefined,
    {
      download: async (attachment) => {
        assert.deepEqual(attachment, slackImage([file]));
        return image;
      },
    },
  );
  assert.equal(result.request.session_id, "side");
  assert.deepEqual(result.request.image, image);
  const post = JSON.parse(result.request.message.split("\n")[1]);
  assert.equal(post.text, "");
  assert.equal(post.channel, "C123");
  assert.equal(post.image, undefined);
  assert.doesNotMatch(result.request.message, /files\.slack\.com/);
});

test("preserves the caption with an image and falls back to text on failure", async () => {
  const settings = { ...scope, imageEnabled: true };
  const labelled = slackMessage(
    { ...event, event: { ...event.event, text: "caption" } },
    settings,
  );
  const ok = await musePayload(
    labelled.message,
    undefined,
    "test",
    undefined,
    { download: async () => image },
  );
  assert.match(ok.request.message, /caption/);
  assert.deepEqual(ok.request.image, image);
  const fail = async () => {
    throw new Error("download failed");
  };
  const result = await musePayload(
    labelled.message,
    undefined,
    "test",
    undefined,
    { download: fail },
  );
  assert.match(result.request.message, /caption/);
  assert.equal(result.request.image, undefined);
  assert.equal(result.imageError, "network");
  assert.deepEqual(
    await musePayload(
      slackMessage(event, settings).message,
      undefined,
      "test",
      undefined,
      { download: fail },
    ),
    { request: null, imageError: "network" },
  );
});

test("authenticates only to the expected Slack host and limits streamed data", async () => {
  const attachment = slackImage([file]);
  assert.equal(
    slackImage([
      {
        ...file,
        url_private_download: "https://files.slack.com.example/files-pri/a",
      },
    ]),
    undefined,
  );
  await assert.rejects(
    downloadSlackImage(
      { ...attachment, url: "https://example.org/files-pri/a" },
      "test",
      undefined,
      () => assert.fail("untrusted URL was requested"),
    ),
  );
  const result = await downloadSlackImage(
    attachment,
    "test",
    undefined,
    (url, options) => {
      assert.equal(url.origin, "https://files.slack.com");
      assert.equal(options.headers.Authorization, "Bearer test");
      assert.equal(options.redirect, "manual");
      return new Response(Buffer.from(image.data_base64, "base64"), {
        headers: { "content-type": "application/octet-stream" },
      });
    },
  );
  assert.deepEqual(result, image);
  await assert.rejects(
    downloadSlackImage(
      attachment,
      "test",
      undefined,
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://example.org/image.png" },
        }),
    ),
    { code: "http-302" },
  );
  await assert.rejects(
    downloadSlackImage(
      attachment,
      "test",
      undefined,
      () =>
        new Response(new Uint8Array(2 * 1024 * 1024 + 1), {
          headers: { "content-type": "image/png" },
        }),
    ),
    /too large/,
  );
});
