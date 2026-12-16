import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MuseClient, MuseHttpError } from "muse-client";
import { loadCredentials, saveCredentials } from "muse-client/credentials";
import lockfile from "proper-lockfile";

export function parseMuseCredentials(raw) {
  let credentials;
  try {
    credentials = JSON.parse(raw);
  } catch {
    throw new Error("MUSE_CREDENTIALS must be valid JSON");
  }
  if (
    !credentials ||
    typeof credentials.deviceId !== "string" ||
    !/^[a-z]+-[0-9a-f]{6}$/.test(credentials.deviceId) ||
    ![
      credentials.accessToken,
      credentials.refreshToken,
      credentials.sdkToken,
    ].every((value) => typeof value === "string" && value.trim()) ||
    credentials.apiUrl ||
    (credentials.noiseHost && credentials.noiseHost !== "hatch.metaaivm.com") ||
    (credentials.savedAt !== undefined &&
      (!Number.isFinite(credentials.savedAt) || credentials.savedAt < 0))
  )
    throw new Error("Invalid MUSE_CREDENTIALS");
  return credentials;
}

export async function readMuseCredentials(directory) {
  const [credentials, pairing] = await Promise.all([
    loadCredentials(directory),
    readFile(join(directory, "pairing.json"), "utf8").then(JSON.parse),
  ]);
  if (
    !credentials.sdkToken ||
    !credentials.accessToken.trim() ||
    !credentials.refreshToken.trim()
  )
    throw new Error("Muse device tokens are missing");
  if (
    credentials.apiUrl ||
    (credentials.noiseHost && credentials.noiseHost !== "hatch.metaaivm.com")
  )
    throw new Error("Use the default Muse hosts");
  const stamp = Object.hasOwn(pairing, "access_token_saved_at")
    ? pairing.access_token_saved_at
    : 0;
  if (!Number.isFinite(stamp) || stamp < 0)
    throw new Error("Invalid Muse token timestamp");
  // The npm SDK derives the legacy ID. Newer pairings can store their own ID.
  if (
    typeof pairing.node_id === "string" &&
    /^[a-z]+-[0-9a-f]{6}$/.test(pairing.node_id)
  )
    credentials.deviceId = pairing.node_id;
  return credentials;
}

export async function openMuseAccount(
  directory = process.env.MUSEGADGET_STATE_DIR ||
    fileURLToPath(new URL("./.muse-auth/", import.meta.url)),
  raw = process.env.MUSE_CREDENTIALS,
) {
  if (process.getuid?.() === 0)
    throw new Error("Run Muse as an unprivileged user");
  const fromEnv = Boolean(raw?.trim());
  let credentials = fromEnv ? parseMuseCredentials(raw) : undefined;
  const target = fromEnv
    ? join(
        tmpdir(),
        `muse-bridge-${process.getuid?.() ?? "user"}-${credentials.deviceId}`,
      )
    : directory;
  const release = await lockfile.lock(
    target,
    fromEnv
      ? { realpath: false, stale: 30_000 }
      : { lockfilePath: join(directory, ".node-service.lock"), stale: 30_000 },
  );
  try {
    credentials ??= await readMuseCredentials(directory);
    return {
      connect() {
        return MuseClient.connect({
          credentials,
          onCredentials: async (updated) => {
            credentials = updated;
            if (!fromEnv) await saveCredentials(updated, directory);
            else
              console.warn(
                "Muse credentials were refreshed. Environment variables are not updated automatically.",
              );
          },
          onWarning: () =>
            console.warn("Muse SDK token changed; check the saved pairing"),
        });
      },
      release,
    };
  } catch (error) {
    await release();
    throw error;
  }
}

export function museDelivery(connect) {
  let client;
  const close = () => {
    client?.close();
    client = undefined;
  };
  return {
    close,
    async send(request, signal) {
      try {
        signal?.throwIfAborted();
        client ??= await connect();
        signal?.throwIfAborted();
      } catch (error) {
        return {
          retry: true,
          status: error instanceof MuseHttpError ? error.status : undefined,
        };
      }
      const image = request.image;
      try {
        await client.sendMessage(request.message, {
          sessionId: request.session_id,
          signal,
          images: image
            ? [
                {
                  data: Buffer.from(image.data_base64, "base64"),
                  mimeType: image.mime_type,
                  filename: `slack-image.${image.mime_type.split("/")[1]}`,
                },
              ]
            : undefined,
        });
        return { ok: true };
      } catch (error) {
        if (error instanceof MuseHttpError) {
          if (
            error.status === 401 ||
            error.status === 403 ||
            error.status >= 500
          )
            close();
          return { status: error.status, retry: error.status === 429 };
        }
        // Transport errors can occur after acceptance. Reconnect for the next event only.
        close();
        return null;
      }
    },
  };
}
