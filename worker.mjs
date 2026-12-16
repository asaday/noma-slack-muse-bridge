import { DurableObject } from "cloudflare:workers";
import { MuseClient } from "muse-client";
import { forwardEvent, inbox, slackSettings } from "./bridge-core.mjs";
import { museDelivery, parseMuseCredentials } from "./muse-client.mjs";
import { readImageToken } from "./slack-image.mjs";
import { slackWebhook } from "./slack-http.mjs";

export default {
  fetch(request, env) {
    return slackWebhook(request, {
      secret: env.SLACK_SIGNING_SECRET,
      report: (entry) => console.log(entry),
      settings: () => ({
        ...slackSettings(env),
        imageEnabled: Boolean(readImageToken(env.SLACK_BOT_TOKEN)),
      }),
      enqueue: (event) =>
        env.MUSE_FORWARDER.getByName("muse-account").enqueue(event),
    });
  },
};

export class MuseForwarder extends DurableObject {
  #queue = inbox();
  #running = false;

  enqueue(event) {
    const seed = parseMuseCredentials(this.env.MUSE_CREDENTIALS);
    const session = this.env.MUSE_SESSION_ID?.trim() || undefined;
    if (session && !/^[A-Za-z0-9-]{1,64}$/.test(session))
      throw new Error("Invalid Muse session ID");
    const token = readImageToken(this.env.SLACK_BOT_TOKEN);
    const status = this.#queue.put(event);
    console.log({ event: "slack_ingress", id: event.key, status });
    if (status === "queued" && !this.#running) {
      this.#running = true;
      this.ctx.waitUntil(this.#drain(seed, session, token));
    }
    return status;
  }

  async #drain(seed, session, token) {
    let delivery;
    try {
      const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(seed.refreshToken),
      );
      const seedId = new Uint8Array(digest).toHex();
      const stored = await this.ctx.storage.get("credentials");
      let credentials = stored?.seedId === seedId ? stored.credentials : seed;
      delivery = museDelivery(() =>
        MuseClient.connect({
          credentials,
          onCredentials: async (updated) => {
            credentials = updated;
            await this.ctx.storage.put("credentials", { seedId, credentials });
          },
          onWarning: () =>
            console.warn("Muse SDK token changed; check the saved pairing"),
        }),
      );
      let retriedId;
      let event;
      while ((event = this.#queue.next())) {
        let retry;
        try {
          retry = await forwardEvent(event, delivery, session, token, {
            prompt: this.env.MUSE_SLACK_PROMPT,
          });
        } catch {
          console.error({
            event: "muse_delivery",
            id: event.id,
            status: "unknown",
          });
        }
        if (retry && retriedId !== event.id) {
          retriedId = event.id;
          await new Promise((resolve) => setTimeout(resolve, retry));
          continue;
        }
        if (retry) console.warn(`Muse delivery: retry-exhausted ${event.id}`);
        this.#queue.finish(event.id);
        retriedId = undefined;
      }
    } catch {
      console.error("Muse forwarder initialization failed");
    } finally {
      try {
        delivery?.close();
      } finally {
        this.#running = false;
      }
    }
  }
}
