import { pathToFileURL } from "node:url";
import { SocketModeClient, LogLevel } from "@slack/socket-mode";
import { readImageToken } from "./slack-image.mjs";
import {
  slackMessage,
  slackPreview,
  slackSettings,
  slackSkipReason,
} from "./bridge-core.mjs";

export { slackSettings } from "./bridge-core.mjs";

export function createSlackSocket(onEvent) {
  const token = process.env.SLACK_APP_TOKEN?.trim();
  if (!/^xapp-[A-Za-z0-9-]+$/.test(token ?? ""))
    throw new Error("Check the format of SLACK_APP_TOKEN.");
  const slack = new SocketModeClient({
    appToken: token,
    logLevel: LogLevel.ERROR,
  });
  for (const state of ["connected", "reconnecting", "disconnected"]) {
    slack.on(state, () => console.log(`Slack Socket Mode: ${state}`));
  }
  slack.on("error", () => console.error("Slack Socket Mode: connection error"));
  slack.on("slack_event", async ({ type, body, ack }) => {
    try {
      if (type === "events_api") onEvent(body);
      await ack();
    } catch {
      console.error("Could not process or acknowledge the Slack event.");
    }
  });
  return slack;
}

async function watch() {
  const settings = {
    ...slackSettings(),
    imageEnabled: Boolean(readImageToken(process.env.SLACK_BOT_TOKEN)),
  };
  let received = 0;
  const slack = createSlackSocket((body) => {
    const event = slackMessage(body, settings);
    if (event) {
      received++;
      console.log(
        `${new Date().toISOString()} Slack received #${received}: ${body.event.channel} ${event.key} ${typeof body.event.text === "string" && body.event.text.trim() ? slackPreview(body.event.text) : "(image only)"}`,
      );
    } else {
      const reason = slackSkipReason(body, settings);
      if (reason !== "outside-scope")
        console.log(`Slack received ${body.event.channel}: skipped (${reason})`);
    }
  });
  let stop;
  const stopped = new Promise((resolve) => {
    stop = resolve;
  });
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await Promise.race([slack.start(), stopped]);
    await stopped;
  } finally {
    await slack.disconnect().catch(() => {});
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  watch().catch(() => {
    console.error(
      "Could not start receiving Slack events. Check the app token, workspace ID, and channel IDs.",
    );
    process.exitCode = 1;
  });
}
