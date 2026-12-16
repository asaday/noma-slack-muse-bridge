import assert from "node:assert/strict";
import { createDecipheriv } from "node:crypto";
import { test } from "node:test";
import sodium from "libsodium-wrappers";
import { createMuseLogin, MuseHttpError } from "./muse-login.mjs";

const nodeId = "homelink-012abc";
const sdkToken = `mgst_${"A".repeat(43)}`;
const web = "https://muse.ai/api/auth/native/";
const hatch = "https://hatch-api.meta.ai/hatch/";
const gadget = { device_id: nodeId, sdk_token: sdkToken };
const json = (data, init) => Response.json(data, init);

function mock(steps) {
  const queue = [...steps];
  const login = createMuseLogin({
    nodeId,
    waterfallId: "mock-waterfall",
    clock: () => 1234567,
    request: async (url, init) => {
      const step = queue.shift();
      assert.ok(step, `unexpected request: ${url}`);
      assert.equal(url, step[0]);
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "manual");
      return step[1](JSON.parse(init.body), init.headers);
    },
  });
  return { login, complete: () => assert.equal(queue.length, 0) };
}

test("password and SMS confirmation lead to rotated device credentials", async () => {
  await sodium.ready;
  const { publicKey, privateKey } = sodium.crypto_box_keypair();
  const { login, complete } = mock([
    [
      web + "restart",
      () =>
        json(
          { csrf_token: "initial", flow_state: "new" },
          { headers: { "Set-Cookie": "flow=1; Secure" } },
        ),
    ],
    [
      web + "start",
      (_, headers) => {
        assert.equal(headers.Cookie, "flow=1");
        assert.equal(headers["X-Hatch-CSRF-Token"], "initial");
        return json({
          flow_state: "started",
          password_encryption: {
            key_id: 7,
            public_key: Buffer.from(publicKey).toString("hex"),
          },
        });
      },
    ],
    [
      web + "send-otp",
      (body) => {
        assert.deepEqual(body, {
          contact_point: "test@example.com",
          region: "JP",
        });
        return json({ registration_state: "password_required" });
      },
    ],
    [
      web + "confirm-password",
      (body) => {
        const fields = body.password.split(":");
        assert.deepEqual(fields.slice(0, 3), ["#PWD_BROWSER", "5", "1234"]);
        const bytes = Buffer.from(fields[3], "base64");
        assert.deepEqual([...bytes.subarray(0, 2)], [1, 7]);
        const offset = 4 + bytes.readUInt16LE(2);
        const key = sodium.crypto_box_seal_open(
          bytes.subarray(4, offset),
          publicKey,
          privateKey,
        );
        const decipher = createDecipheriv("aes-256-gcm", key, Buffer.alloc(12));
        decipher.setAAD(Buffer.from("1234"));
        decipher.setAuthTag(bytes.subarray(offset, offset + 16));
        assert.equal(
          Buffer.concat([
            decipher.update(bytes.subarray(offset + 16)),
            decipher.final(),
          ]).toString(),
          "mock-password",
        );
        return json({
          two_factor_required: true,
          two_factor_methods: [{ method_id: "sms-1", method_type: "SMS" }],
        });
      },
    ],
    [
      web + "two-factor-send-code",
      (body) => {
        assert.deepEqual(body, { method_id: "sms-1" });
        return json({});
      },
    ],
    [
      web + "two-factor",
      (body) => {
        assert.equal(body.code, "012345");
        assert.equal(body.method_id, "sms-1");
        return json({ auth_meta_session: { frl_access_token: "signin" } });
      },
    ],
    [
      hatch + "login",
      (_, headers) => {
        assert.equal(headers.Authorization, "Bearer signin");
        assert.equal(headers.Cookie, undefined);
        return json({ abra_user_id: "account", access_token: "account-token" });
      },
    ],
    [
      hatch + "device_token/mint",
      (body, headers) => {
        assert.equal(headers.Authorization, "Bearer account-token");
        assert.deepEqual(body, {
          ...gadget,
          abra_device_app_fbid: 1503079994796347,
        });
        return json({
          payload: {
            access_token: "first-access",
            refresh_token: "hatch_refresh:first",
          },
        });
      },
    ],
    [
      "https://api.muse.ai/device_token/refresh",
      (body, headers) => {
        assert.deepEqual(body, gadget);
        assert.equal(headers.Authorization, "Bearer hatch_refresh:first");
        return json({
          payload: {
            access_token: "rotated-access",
            refresh_token: "hatch_refresh:rotated",
          },
        });
      },
    ],
  ]);

  await login.begin("test@example.com", "jp", sdkToken);
  assert.equal(login.stage, "password");
  await login.submit("mock-password");
  assert.equal(login.stage, "two_factor");
  assert.deepEqual(await login.submit("012345"), {
    device: { nodeId, sdkToken },
    tokens: {
      access_token: "rotated-access",
      refresh_token: "hatch_refresh:rotated",
    },
  });
  await assert.rejects(login.submit("012345"));
  complete();
});

test("OTP retry keeps the session and an additional checkpoint stops device issuance", async () => {
  const { login, complete } = mock([
    [
      web + "restart",
      () => json({ csrf_token: "step-1", flow_state: "started" }),
    ],
    [
      web + "send-otp",
      () =>
        json({
          registration_state: "otp_sent",
          password_login_available: false,
        }),
    ],
    [
      web + "confirm-otp",
      () => json({ csrf_token: "step-2" }, { status: 400 }),
    ],
    [
      web + "confirm-otp",
      (_, headers) => {
        assert.equal(headers["X-Hatch-CSRF-Token"], "step-2");
        return json({ checkpoint_required: true });
      },
    ],
  ]);
  await login.begin("test@example.com", "", sdkToken);
  await assert.rejects(
    login.submit("000000"),
    (error) =>
      error instanceof MuseHttpError &&
      error.status === 400 &&
      error.operation === "confirm-otp",
  );
  assert.equal(login.stage, "otp");
  await login.submit("012345");
  assert.equal(login.stage, "manual_check");
  complete();
});
