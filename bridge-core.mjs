import {
  downloadSlackImage,
  slackImage,
  SlackImageError,
} from "./slack-image.mjs";

const timestamp = /^\d{1,16}\.\d{6}$/;
const id = /^[A-Z0-9]{2,64}$/;
const defaultSlackPrompt =
  "New Slack message. The text field contains an external post. Reply in the channel specified by the channel field.";

const list = (value) =>
  new Set(
    (value ?? "")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean),
  );

export function slackSettings(env = process.env) {
  const allChannels = env.SLACK_CHANNEL_IDS?.trim() === "*";
  const settings = {
    team: env.SLACK_TEAM_ID,
    channels: allChannels ? null : list(env.SLACK_CHANNEL_IDS),
    ignoreUsers: list(env.SLACK_IGNORE_USER_IDS),
    verifiedMuseDmIds: list(env.SLACK_VERIFIED_MUSE_DM_IDS),
  };
  if (
    !id.test(settings.team ?? "") ||
    (!allChannels && !settings.channels.size) ||
    ![...(settings.channels ?? []), ...settings.ignoreUsers].every((value) =>
      id.test(value),
    )
  )
    throw new Error("Check SLACK_TEAM_ID and SLACK_CHANNEL_IDS.");
  if (
    ![...settings.verifiedMuseDmIds].every((value) =>
      /^D[A-Z0-9]{1,63}$/.test(value),
    )
  )
    throw new Error(
      "Set SLACK_VERIFIED_MUSE_DM_IDS to the IDs of verified DMs with Muse.",
    );
  return settings;
}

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
  { prompt, download = downloadSlackImage } = {},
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
      message: `${prompt?.trim() || defaultSlackPrompt}\n${JSON.stringify(post)}`,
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

export async function forwardEvent(
  event,
  delivery,
  session,
  imageToken,
  { signal, prompt } = {},
) {
  const { request, imageError } = await musePayload(
    event.message,
    session,
    imageToken,
    signal,
    { prompt },
  );
  signal?.throwIfAborted();
  if (!request) {
    console.error(
      `Muse delivery: rejected (image download failed: ${imageError}) ${event.id}`,
    );
    return;
  }
  if (imageError)
    console.error(
      `Slack image download failed (${imageError}); forwarding text only ${event.id}`,
    );
  const result = await delivery.send(request, signal);
  if (result?.retry) {
    console.log(
      `Muse delivery: retry (${Number.isInteger(result.status) ? `HTTP ${result.status}` : "not connected"}) ${event.id}`,
    );
    return result.status === 429 ? 30_000 : 5_000;
  }
  // On timeout or disconnect, the message may have been accepted. Never re-send.
  const status = result?.ok
    ? "sent"
    : Number.isInteger(result?.status) && result.status < 500
      ? "rejected"
      : "unknown";
  console.log(`Muse delivery: ${status} ${event.id}`);
  if (Number.isInteger(result?.status))
    console.log({ event: "muse_http", id: event.id, status: result.status });
  if (request.image) console.log(`Muse image: ${status} ${event.id}`);
}
