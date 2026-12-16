import { createCipheriv, randomBytes } from "node:crypto";
import sodium from "libsodium-wrappers";

const WEB = "https://muse.ai";
const DEVICE = "https://hatch-api.meta.ai";
const ACCOUNT = "https://api.muse.ai";
const MAX_RESPONSE = 64 * 1024;
const invalid = () => new Error("Unexpected Muse API response format.");

export class MuseHttpError extends Error {
  constructor(status, operation) {
    super(`Muse API: HTTP ${status}`);
    this.status = status;
    this.operation = operation;
  }
}

function required(value) {
  if (typeof value !== "string" || !value.trim()) throw invalid();
  return value;
}

async function decode(response) {
  if (!response.body) return {};
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE) {
        await reader.cancel();
        throw invalid();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (!size) return {};
  const data = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  if (!data || typeof data !== "object" || Array.isArray(data)) throw invalid();
  return data;
}

async function passwordEnvelope(password, key, now) {
  const id = key?.key_id;
  if (!Number.isInteger(id) || id < 0 || id > 255) throw invalid();
  const encoded = required(key.public_key);
  if (
    !/^[0-9a-f]{64}$/i.test(encoded) &&
    !/^[A-Za-z0-9+/]{43}=?$/.test(encoded)
  )
    throw invalid();
  const recipient = Buffer.from(
    encoded,
    /^[0-9a-f]{64}$/i.test(encoded) ? "hex" : "base64",
  );
  await sodium.ready;
  const timestamp = String(Math.floor(now / 1000));
  const secret = randomBytes(32);
  try {
    const sealed = sodium.crypto_box_seal(secret, recipient);
    const cipher = createCipheriv("aes-256-gcm", secret, Buffer.alloc(12));
    cipher.setAAD(Buffer.from(timestamp));
    const ciphertext = Buffer.concat([
      cipher.update(password, "utf8"),
      cipher.final(),
    ]);
    const prefix = Buffer.from([1, id, 0, 0]);
    prefix.writeUInt16LE(sealed.length, 2);
    return `#PWD_BROWSER:5:${timestamp}:${Buffer.concat([prefix, sealed, cipher.getAuthTag(), ciphertext]).toString("base64")}`;
  } finally {
    secret.fill(0);
  }
}

export function createMuseLogin({
  nodeId,
  waterfallId,
  request = fetch,
  clock = Date.now,
}) {
  const cookies = new Map();
  let csrf, passwordKey, secondFactor, sdkToken;
  let stage = "contact";

  async function post(origin, path, body, extra = {}) {
    const headers = {
      Accept: "application/json",
      "Content-Type": "application/json",
      ...extra,
    };
    if (origin === WEB) {
      Object.assign(headers, {
        Accept: "application/json, text/html;q=0.9, */*;q=0.8",
        Origin: WEB,
        Referer: `${WEB}/`,
        "Sec-Fetch-Site": "same-origin",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Dest": "empty",
        "User-Agent": "MuseSlackBrowserAuth/1.0",
        "X-Hatch-Waterfall-Id": waterfallId,
      });
      if (csrf) headers["X-Hatch-CSRF-Token"] = csrf;
      if (cookies.size) headers.Cookie = [...cookies.values()].join("; ");
    }
    const response = await request(`${origin}${path}`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (origin === WEB) {
      for (const header of response.headers.getSetCookie()) {
        const first = header.split(";", 1)[0];
        const separator = first.indexOf("=");
        if (separator > 0) cookies.set(first.slice(0, separator), first);
      }
    }
    const data = await decode(response).catch((error) => {
      if (response.ok) throw error;
      return {};
    });
    if (
      origin === WEB &&
      typeof data.csrf_token === "string" &&
      data.csrf_token
    )
      csrf = data.csrf_token;
    if (!response.ok)
      throw new MuseHttpError(
        response.status,
        path.slice(path.lastIndexOf("/") + 1),
      );
    return data;
  }

  const web = (action, body = {}) =>
    post(WEB, `/api/auth/native/${action}`, body);

  async function begin(contact, region, token) {
    if (stage !== "contact") throw invalid();
    csrf = undefined;
    cookies.clear();
    const restart = await web("restart");
    required(restart.csrf_token);
    const started = restart.flow_state === "new" ? await web("start") : restart;
    if (started.flow_state !== "started") throw invalid();
    passwordKey = started.password_encryption;
    const target = { contact_point: contact };
    if (region) target.region = region.toUpperCase();
    const sent = await web("send-otp", target);
    if (
      sent.registration_state === "password_required" ||
      (sent.registration_state === "otp_sent" &&
        sent.password_login_available !== false)
    )
      stage = "password";
    else if (sent.registration_state === "otp_sent") stage = "otp";
    else throw invalid();
    sdkToken = token;
  }

  async function submit(value) {
    let result;
    if (stage === "password") {
      const encrypted = await passwordEnvelope(value, passwordKey, clock());
      result = await web("confirm-password", {
        password: encrypted,
        remember_device: false,
        supports_muse_link_transparency: true,
        security_key_related_origins: true,
      });
    } else if (stage === "otp") {
      result = await web("confirm-otp", { otp_code: value, return_to: "/" });
    } else if (stage === "two_factor") {
      result = await web("two-factor", {
        code: value,
        method_id: secondFactor,
        remember_device: false,
        security_key_related_origins: true,
      });
    } else throw invalid();

    if (
      result.checkpoint_required ||
      result.checkpoint_url ||
      result.reactivation_required ||
      result.account_selection_required
    ) {
      stage = "manual_check";
      return;
    }
    if (result.two_factor_required) {
      const methods = Array.isArray(result.two_factor_methods)
        ? result.two_factor_methods
        : [];
      const usable = methods.filter(
        (method) =>
          typeof method?.method_id === "string" &&
          method.method_id &&
          typeof method.method_type === "string",
      );
      const sms = usable.find(
        (method) => method.method_type.toUpperCase() === "SMS",
      );
      secondFactor = required((sms ?? usable[0])?.method_id);
      if (sms) await web("two-factor-send-code", { method_id: secondFactor });
      stage = "two_factor";
      return;
    }

    // Issuance and rotation are not safe to retry if their outcome is unclear.
    stage = "error";
    const signIn = required(result.auth_meta_session?.frl_access_token);
    const gadget = { device_id: nodeId, sdk_token: sdkToken };
    const bearer = (token) => ({ Authorization: `Bearer ${token}` });
    const exchange = (path, body, token) =>
      post(DEVICE, path, body, { ...bearer(token), "X-API-Version": "1.0.0" });
    const account = await exchange(
      "/hatch/login",
      { frl_access_token: signIn },
      signIn,
    );
    required(account.abra_user_id);
    const reply = await exchange(
      "/hatch/device_token/mint",
      { ...gadget, abra_device_app_fbid: 1503079994796347 },
      required(account.access_token),
    );
    const minted = reply.payload ?? reply;
    required(minted.access_token);
    const refresh = required(minted.refresh_token).replace(
      /^hatch_refresh:/,
      "",
    );
    if (!/^[A-Za-z0-9._~+/=-]{1,8192}$/.test(refresh)) throw invalid();
    const rotated = await post(
      ACCOUNT,
      "/device_token/refresh",
      gadget,
      bearer(`hatch_refresh:${refresh}`),
    );
    const tokens = rotated.payload ?? rotated;
    return { device: { nodeId, sdkToken }, tokens };
  }

  return {
    begin,
    submit,
    get stage() {
      return stage;
    },
  };
}
