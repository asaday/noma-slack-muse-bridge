const limit = 2 * 1024 * 1024;
const formats = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

export class SlackImageError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function readImageToken(value) {
  const token = value?.trim();
  if (!token) return undefined;
  if (!/^xoxb-[A-Za-z0-9-]+$/.test(token))
    throw new Error("Invalid Slack bot token for image downloads");
  return token;
}

function slackFileUrl(value) {
  try {
    const url = new URL(value);
    if (
      url.origin === "https://files.slack.com" &&
      !url.username &&
      !url.password &&
      /^\/files-pri\//.test(url.pathname)
    )
      return url;
  } catch {}
  return null;
}

export function slackImage(files) {
  if (!Array.isArray(files)) return undefined;
  for (const file of files) {
    if (
      !formats.has(file?.mimetype) ||
      file.is_external ||
      file.mode === "external" ||
      (file.size !== undefined &&
        (!Number.isSafeInteger(file.size) ||
          file.size < 1 ||
          file.size > limit))
    )
      continue;
    const url =
      slackFileUrl(file.url_private_download) ?? slackFileUrl(file.url_private);
    if (url) return { url: url.href, mime_type: file.mimetype };
  }
}

export async function downloadSlackImage(
  image,
  token,
  signal,
  request = fetch,
) {
  const url = slackFileUrl(image?.url);
  if (!url || !token || !formats.has(image.mime_type))
    throw new SlackImageError("invalid-attachment", "Invalid Slack image");
  const timeout = AbortSignal.timeout(8_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await request(url, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: "manual",
    signal: requestSignal,
  });
  const type = response.headers
    .get("content-type")
    ?.split(";")[0]
    .trim()
    .toLowerCase();
  const failure = !response.ok
    ? `http-${response.status}`
    : !response.body
      ? "empty"
      : Number(response.headers.get("content-length")) > limit
        ? "size-limit"
        : type !== image.mime_type && type !== "application/octet-stream"
          ? "content-type"
          : null;
  if (failure) {
    await response.body?.cancel().catch(() => {});
    throw new SlackImageError(failure, "Slack image download rejected");
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new SlackImageError("size-limit", "Slack image too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (!size) throw new SlackImageError("empty", "Empty Slack image");
  const bytes = Buffer.concat(chunks, size);
  const matches = {
    "image/png": () =>
      bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")),
    "image/jpeg": () =>
      bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex")),
    "image/gif": () =>
      /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString("latin1")),
    "image/webp": () =>
      bytes.toString("latin1", 0, 4) === "RIFF" &&
      bytes.toString("latin1", 8, 12) === "WEBP",
  };
  if (!matches[image.mime_type]())
    throw new SlackImageError("image-format", "Unexpected Slack image format");
  return { mime_type: image.mime_type, data_base64: bytes.toString("base64") };
}
