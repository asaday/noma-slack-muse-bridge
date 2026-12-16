import { randomBytes, randomUUID } from "node:crypto";
import { lstat, mkdir, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const sdkPattern = /^mgst_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const plainToken = /^[\x21-\x7e]{1,8192}$/;
const refreshPattern = /^(?:hatch_refresh:)?[A-Za-z0-9._~+/=-]{1,8192}$/;

export async function saveState(directory, device, tokens, now = Date.now()) {
  const suffix = /^homelink-([a-f0-9]{6})$/.exec(device.nodeId)?.[1];
  if (
    !suffix ||
    !sdkPattern.test(device.sdkToken) ||
    typeof tokens?.access_token !== "string" ||
    !plainToken.test(tokens.access_token) ||
    typeof tokens.refresh_token !== "string" ||
    !refreshPattern.test(tokens.refresh_token)
  )
    throw new Error("Unexpected authentication result format.");
  // Never replace an existing account or follow an existing directory symlink.
  await mkdir(directory, { mode: 0o700 });
  const write = (name, value) =>
    writeFile(resolve(directory, name), value, { mode: 0o600, flag: "wx" });
  try {
    await write(
      "identity.json",
      JSON.stringify({ mac: `02:00:00:${suffix.match(/../g).join(":")}` }),
    );
    await write("sdk_token", device.sdkToken + "\n");
    await write(
      "pairing.json",
      JSON.stringify({
        node_id: device.nodeId,
        token_type: "device",
        pairing_id: randomUUID(),
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        access_token_saved_at: Math.floor(now / 1000),
        sdk_token_hint: device.sdkToken.slice(0, 12),
      }),
    );
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

async function form(request) {
  if (
    request.headers["content-type"]?.split(";")[0] !==
    "application/x-www-form-urlencoded"
  )
    throw new Error();
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 8192) throw new Error();
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

function page(stage, error = "") {
  const fields = {
    contact:
      '<p>This is a local setup tool, not the official Muse website. The information you enter is sent to the Muse authentication API. Passwords and verification codes are not stored.</p><label>Gadget SDK token<input name="sdk" type="password" autocomplete="off" required></label><label>Muse account email address or phone number (with country calling code)<input name="contact" required></label><label>Country code (optional, e.g. JP)<input name="region" maxlength="2"></label>',
    password:
      '<label>Muse password<input name="value" type="password" autocomplete="current-password" required></label>',
    otp: '<label>Verification code from Muse<input name="value" autocomplete="one-time-code" required></label>',
    two_factor:
      '<label>Two-factor authentication code<input name="value" autocomplete="one-time-code" required></label>',
  };
  const end =
    stage === "done"
      ? "Credentials saved. You can close this page."
      : stage === "manual_check"
        ? "Muse requires additional identity verification. Complete it on the official website, then try again."
        : "The authentication session has ended. Restart it from the terminal.";
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Muse Gadget Setup</title><style>body{font:16px system-ui;max-width:36rem;margin:3rem auto;padding:0 1rem;color-scheme:light dark}label{display:block;margin:1rem 0}input{display:block;width:100%;box-sizing:border-box;padding:.65rem;font:inherit}button{font:inherit;padding:.6rem 1rem}</style><h1>Muse Gadget Setup</h1>${error ? `<p role="alert">${error}</p>` : ""}${fields[stage] ? `<form method="post" action="/step">${fields[stage]}<button>Continue</button></form>` : `<p>${end}</p>`}</html>`;
}

async function main() {
  process.umask(0o077);
  const directory = resolve(
    process.argv[2] ?? fileURLToPath(new URL("../.muse-auth", import.meta.url)),
  );
  const existing = await lstat(directory).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (existing) {
    console.error(
      "The destination already exists. Choose a directory that does not exist yet.",
    );
    process.exitCode = 1;
    return;
  }
  let createMuseLogin, MuseHttpError;
  try {
    ({ createMuseLogin, MuseHttpError } = await import("./muse-login.mjs"));
  } catch (error) {
    if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
    console.error(
      "Authentication dependencies are missing. See the initial setup instructions in README.md.",
    );
    process.exitCode = 1;
    return;
  }
  const secret = randomBytes(24).toString("hex");
  const cookie = `muse_setup=${secret}`;
  const login = createMuseLogin({
    nodeId: `homelink-${randomBytes(3).toString("hex")}`,
    waterfallId: randomUUID(),
  });
  const expiresAt = Date.now() + 600_000;
  let done = false;
  let busy = false;
  let opened = false;
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    // A form POST can send Origin: null under no-referrer.
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
    const host = `127.0.0.1:${server.address().port}`;
    const origin = `http://${host}`;
    const respond = (code, html = "") => {
      res.writeHead(code, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    };
    const reject = (message) => respond(403, page("error", message));
    if (req.headers.host !== host)
      return reject("Use the address shown in the terminal.");
    if (Date.now() >= expiresAt)
      return reject("The authentication session has expired.");
    if (!opened && req.method === "GET" && req.url === `/start/${secret}`) {
      opened = true;
      res.writeHead(303, {
        Location: "/",
        "Referrer-Policy": "no-referrer",
        "Set-Cookie": `${cookie}; HttpOnly; SameSite=Strict; Path=/`,
      });
      return res.end();
    }
    if (!req.headers.cookie?.split(/;\s*/).includes(cookie))
      return reject("No authentication session found.");
    if (req.method === "GET" && req.url === "/")
      return respond(200, page(done ? "done" : login.stage));
    if (req.method !== "POST" || req.url !== "/step")
      return reject("Use the Continue button on the authentication page to submit the form.");
    if (req.headers.origin !== origin)
      return reject(
        "The browser did not send an origin, or the origin does not match the authentication page.",
      );
    if (
      busy ||
      !["contact", "password", "otp", "two_factor"].includes(login.stage)
    )
      return respond(409);
    busy = true;
    try {
      const input = await form(req);
      if (Date.now() >= expiresAt)
        return reject("The authentication session has expired.");
      if (login.stage === "contact") {
        const token = input.get("sdk")?.trim();
        const contact = input.get("contact")?.trim();
        const region = input.get("region")?.trim() ?? "";
        if (
          !sdkPattern.test(token ?? "") ||
          !contact ||
          contact.length > 254 ||
          !/^[A-Za-z]{0,2}$/.test(region) ||
          region.length === 1
        ) {
          return respond(
            400,
            page(
              "contact",
              "Check the SDK token, contact details, and country code.",
            ),
          );
        }
        await login.begin(contact, region, token);
      } else {
        const value = input.get("value");
        if (!value || value.length > 1024)
          return respond(400, page(login.stage, "Check the information you entered."));
        const result = await login.submit(value);
        if (result) {
          if (Date.now() >= expiresAt)
            return reject("The authentication session has expired.");
          await saveState(directory, result.device, result.tokens);
          done = true;
          console.log(`Muse device credentials saved to: ${directory}`);
          res.once("finish", () => server.close());
        }
      }
      return respond(200, page(done ? "done" : login.stage));
    } catch (error) {
      const message =
        error?.code === "EEXIST"
          ? "The destination already exists. Restart with a different destination."
          : error instanceof MuseHttpError
            ? `Muse authentication failed (${error.operation}: HTTP ${error.status}).`
            : "Could not authenticate or save credentials.";
      return respond(400, page(login.stage, message));
    } finally {
      busy = false;
    }
  });
  server.requestTimeout = 30_000;
  server.listen(0, "127.0.0.1", () => {
    console.log(
      `Open this URL in a browser on this computer (valid for 10 minutes; do not share): http://127.0.0.1:${server.address().port}/start/${secret}`,
    );
  });
  setTimeout(() => {
    server.close();
    server.closeAllConnections();
  }, 600_000).unref();
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch(() => {
    console.error("Could not start the browser authentication tool.");
    process.exitCode = 1;
  });
}
