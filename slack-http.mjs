import {
  dmSkipDiagnostic,
  slackMessage,
  slackSkipReason,
} from "./bridge-core.mjs";

const maxBody = 256 * 1024;
const encoder = new TextEncoder();

async function readSignedBody(request, secret, now) {
  const timestamp = request.headers.get("x-slack-request-timestamp");
  const signature = request.headers.get("x-slack-signature");
  if (
    !/^\d{10}$/.test(timestamp ?? "") ||
    Math.abs(now / 1000 - Number(timestamp)) > 300 ||
    !/^v0=[0-9a-f]{64}$/.test(signature ?? "")
  )
    return 401;
  if (Number(request.headers.get("content-length")) > maxBody) return 413;
  if (!request.body) return 400;
  const prefix = encoder.encode(`v0:${timestamp}:`);
  const bytes = new Uint8Array(prefix.length + maxBody);
  bytes.set(prefix);
  let end = prefix.length;
  const reader = request.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (end + value.length > bytes.length) {
        await reader.cancel();
        return 413;
      }
      bytes.set(value, end);
      end += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  const mac = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const expected = Uint8Array.fromHex(signature.slice(3));
  if (
    !(await crypto.subtle.verify("HMAC", mac, expected, bytes.subarray(0, end)))
  )
    return 401;
  return new TextDecoder("utf-8", { fatal: true }).decode(
    bytes.subarray(prefix.length, end),
  );
}

export async function slackWebhook(
  request,
  { secret, settings, enqueue, now = Date.now(), report = () => {} },
) {
  const respond = (status, reason) => {
    report({ event: "slack_webhook", status, reason });
    return new Response(null, { status });
  };
  if (new URL(request.url).pathname !== "/slack/events")
    return respond(404, "route-not-found");
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  if (!secret) return respond(503, "signing-secret-missing");
  if (
    !/^application\/json(?:\s*;|$)/i.test(
      request.headers.get("content-type") ?? "",
    )
  )
    return respond(415, "unsupported-content-type");
  let body;
  try {
    const text = await readSignedBody(request, secret, now);
    if (typeof text === "number")
      return respond(
        text,
        text === 401 ? "signature-rejected" : "invalid-body",
      );
    body = JSON.parse(text);
  } catch {
    return respond(400, "invalid-payload");
  }
  if (body?.type === "url_verification" && typeof body.challenge === "string") {
    report({
      event: "slack_webhook",
      status: 200,
      reason: "challenge-verified",
    });
    return Response.json({ challenge: body.challenge });
  }
  if (body?.type !== "event_callback")
    return respond(200, "not-event-callback");
  let filters;
  try {
    filters = settings();
  } catch {
    return respond(503, "invalid-slack-settings");
  }
  if (body.team_id !== filters.team) return respond(200, "workspace-mismatch");
  const reason = slackSkipReason(body, filters);
  if (reason) return respond(200, dmSkipDiagnostic(body, filters) ?? reason);
  try {
    const event = slackMessage(body, filters);
    const outcome = await enqueue(event);
    if (outcome === "queued" || outcome === "duplicate")
      return respond(200, outcome);
    return respond(
      503,
      outcome === "full" ? "queue-full" : "enqueue-unconfirmed",
    );
  } catch {
    return respond(503, "enqueue-failed");
  }
}
