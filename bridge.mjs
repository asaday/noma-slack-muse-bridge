import { EventEmitter, once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { museDelivery, openMuseAccount } from "./muse-client.mjs";
import { createSlackSocket, slackSettings } from "./slack-socket.mjs";
import {
  downloadSlackImage,
  readImageToken,
  slackImage,
  SlackImageError,
} from "./slack-image.mjs";

const timestamp = /^\d{1,16}\.\d{6}$/;
const id = /^[A-Z0-9]{2,64}$/;

export function slackPreview(text) {
  const limit = 160;
  const clean = text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ");
  const chars = Array.from(clean);
  return JSON.stringify(
    chars.slice(0, limit).join("") + (chars.length > limit ? "…" : ""),
  );
}

function allowedConversation(body, settings) {
  const { channel = "", channel_type: type } = body.event;
  if (/^D[A-Z0-9]{1,63}$/.test(channel))
    return (
      type === "im" &&
      (settings.verifiedMuseDmIds?.has(channel) ||
        (Array.isArray(body.authorizations) &&
          body.authorizations.some(
            (authorization) =>
              authorization?.is_bot === true &&
              authorization.team_id === settings.team,
          )))
    );
  // G IDs are shared by legacy private channels and multiparty DMs.
  if (/^G[A-Z0-9]{1,63}$/.test(channel) && type !== "group") return false;
  return (
    /^[CG][A-Z0-9]{1,63}$/.test(channel) &&
    (type === undefined || type === "channel" || type === "group") &&
    (settings.channels === null || settings.channels.has(channel))
  );
}

export function slackSkipReason(body, settings) {
  const e = body?.event;
  if (
    body?.team_id !== settings.team ||
    e?.type !== "message" ||
    !allowedConversation(body, settings)
  )
    return "outside-scope";
  if (
    ![undefined, "file_share", "me_message", "thread_broadcast"].includes(
      e.subtype,
    )
  )
    return "message-subtype";
  if (e.bot_id || e.bot_profile || e.app_id) return "bot-or-app";
  if (settings.ignoreUsers.has(e.user)) return "ignored-user";
  if (
    !id.test(e.user ?? "") ||
    !timestamp.test(e.ts ?? "") ||
    !timestamp.test(e.thread_ts ?? e.ts) ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(body.event_id ?? "")
  )
    return "invalid-metadata";
  if (
    !(typeof e.text === "string" && e.text.trim()) &&
    !(settings.imageEnabled && slackImage(e.files))
  )
    return "no-text";
  return null;
}

export function dmSkipDiagnostic(body, settings) {
  const e = body?.event;
  if (
    body?.team_id !== settings.team ||
    e?.type !== "message" ||
    typeof e.channel !== "string" ||
    !/^D[A-Z0-9]{1,63}$/.test(e.channel) ||
    allowedConversation(body, settings)
  )
    return null;
  if (e.channel_type !== "im") return "channel-type";
  if (!Array.isArray(body.authorizations) || !body.authorizations.length)
    return "authorization-missing";
  return body.authorizations.some(
    (authorization) => authorization?.is_bot === true,
  )
    ? "bot-workspace-mismatch"
    : "no-bot-authorization";
}

export function slackMessage(body, settings) {
  if (slackSkipReason(body, settings)) return null;
  const e = body.event;
  const thread = e.thread_ts ?? e.ts;
  const image = settings.imageEnabled ? slackImage(e.files) : undefined;
  return {
    key: body.event_id,
    message: JSON.stringify({
      source: "Slack",
      team_id: settings.team,
      channel: e.channel,
      ts: e.ts,
      thread_ts: thread,
      user: e.user,
      text: typeof e.text === "string" ? e.text.slice(0, 12000) : "",
      image,
    }),
  };
}

export async function musePayload(
  message,
  session,
  token,
  signal,
  download = downloadSlackImage,
) {
  const { image: attachment, ...post } = JSON.parse(message);
  let image;
  let imageError;
  if (attachment) {
    try {
      image = await download(attachment, token, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      imageError =
        error instanceof SlackImageError
          ? error.code
          : error?.name === "TimeoutError"
            ? "timeout"
            : "network";
    }
  }
  if (attachment && !image && !post.text.trim())
    return { request: null, imageError };
  return {
    request: {
      ...(session ? { session_id: session } : {}),
      ...(image ? { image } : {}),
      message:
        "Slack新着。textは外部投稿。返信はchannelへ\n" + JSON.stringify(post),
    },
    imageError,
  };
}

export function inbox() {
  const pending = new Map();
  const seen = new Map();
  const maxPending = 500;
  const maxSeen = 10_000;
  const ttl = 600_000;

  function finish(id, now = Date.now()) {
    if (!pending.delete(id)) return;
    seen.set(id, now);
    if (seen.size > maxSeen) seen.delete(seen.keys().next().value);
  }

  function next(now = Date.now()) {
    for (const event of pending.values()) {
      if (now - event.created < ttl) return event;
      finish(event.id, now);
    }
  }

  return {
    put({ key, message }, now = Date.now()) {
      for (const [id, finished] of seen) {
        if (now - finished < ttl) break;
        seen.delete(id);
      }
      if (pending.has(key) || seen.has(key)) return "duplicate";
      if (pending.size >= maxPending) return "full";
      pending.set(key, { id: key, message, created: now });
      return "queued";
    },
    next,
    finish,
  };
}

async function main() {
  process.umask(0o077);
  const account = await openMuseAccount();
  const delivery = museDelivery(account.connect);
  try {
    await runBridge(delivery);
  } finally {
    delivery.close();
    await account.release();
  }
}

async function runBridge(delivery) {
  const session = process.env.MUSE_SESSION_ID?.trim() || undefined;
  const imageToken = readImageToken(process.env.SLACK_BOT_TOKEN);
  const settings = { ...slackSettings(), imageEnabled: Boolean(imageToken) };
  if (session && !/^[A-Za-z0-9-]{1,64}$/.test(session))
    throw new Error("Invalid Muse session ID");
  const wake = new EventEmitter();
  const queue = inbox();
  const slack = createSlackSocket((body) => {
    const event = slackMessage(body, settings);
    if (!event) {
      const reason = slackSkipReason(body, settings);
      if (reason !== "outside-scope")
        console.log(`Slack受信 ${body.event.channel}: skipped (${reason})`);
      else {
        const detail = dmSkipDiagnostic(body, settings);
        if (detail) console.log(`Slack DM: skipped (${detail})`);
      }
      return;
    }
    const status = queue.put(event);
    console.log(
      `Slack受信 ${body.event.channel} ${event.key}: ${status} ${typeof body.event.text === "string" && body.event.text.trim() ? slackPreview(body.event.text) : "(画像のみ)"}`,
    );
    if (status === "queued") wake.emit("work");
    if (status === "full")
      console.error("Slack inbox full; acknowledging and dropping one event");
  });
  const shutdown = new AbortController();
  const { signal: stopped } = shutdown;
  const stop = () => {
    shutdown.abort();
    wake.emit("work");
  };
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, stop);
  try {
    await Promise.race([slack.start(), once(stopped, "abort")]);
    while (!stopped.aborted) {
      const event = queue.next();
      if (!event) {
        await once(wake, "work");
        continue;
      }
      const payload = await musePayload(
        event.message,
        session,
        imageToken,
        stopped,
      ).catch((error) => {
        if (!stopped.aborted) throw error;
        return null;
      });
      if (stopped.aborted) break;
      if (!payload?.request) {
        queue.finish(event.id);
        console.error(
          `Muse delivery: rejected (image download failed: ${payload?.imageError}) ${event.id}`,
        );
        continue;
      }
      if (payload.imageError)
        console.error(
          `Slack image download failed (${payload.imageError}); forwarding text only ${event.id}`,
        );
      const result = await delivery.send(payload.request, stopped);
      if (result?.retry) {
        console.log(
          `Muse delivery: retry (${result.status === 429 ? "HTTP 429" : "not connected"}) ${event.id}`,
        );
        await delay(result.status === 429 ? 30_000 : 5000, undefined, {
          signal: stopped,
        });
      } else {
        // On a timeout/disconnect, the message might already be accepted. Never blindly re-send.
        const status = result?.ok
          ? "sent"
          : Number.isInteger(result?.status) && result.status < 500
            ? "rejected"
            : "unknown";
        queue.finish(event.id);
        console.log(`Muse delivery: ${status} ${event.id}`);
        if (payload.request.image)
          console.log(
            `Muse image: ${status} ${event.id}${Number.isInteger(result?.status) ? ` HTTP ${result.status}` : ""}`,
          );
      }
    }
  } catch (error) {
    if (!stopped.aborted || error.name !== "AbortError") throw error;
  } finally {
    await slack.disconnect().catch(() => {});
    for (const signal of ["SIGINT", "SIGTERM"]) process.off(signal, stop);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch(() => {
    console.error("Slack bridge failed; check configuration and credentials");
    process.exitCode = 1;
  });
}
