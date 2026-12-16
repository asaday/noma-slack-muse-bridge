import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { slackSettings } from "./bridge-core.mjs";

const variableNames = [
  "SLACK_TEAM_ID",
  "SLACK_CHANNEL_IDS",
  "SLACK_IGNORE_USER_IDS",
  "SLACK_VERIFIED_MUSE_DM_IDS",
  "MUSE_SESSION_ID",
  "MUSE_SLACK_PROMPT",
];

try {
  // Parse the file without exporting its secrets to the Wrangler subprocess.
  const local = parseEnv(
    readFileSync(new URL("./.env", import.meta.url), "utf8"),
  );
  const vars = Object.fromEntries(
    variableNames.map((name) => [name, local[name]?.trim() ?? ""]),
  );
  slackSettings(vars);
  if (
    vars.MUSE_SESSION_ID &&
    !/^[A-Za-z0-9-]{1,64}$/.test(vars.MUSE_SESSION_ID)
  )
    throw new Error("Invalid MUSE_SESSION_ID");
  const bindings = Object.entries(vars).flatMap(([name, value]) => [
    "--var",
    `${name}:${value}`,
  ]);
  const result = spawnSync(
    "wrangler",
    ["deploy", ...bindings, ...process.argv.slice(2)],
    {
      stdio: "inherit",
    },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} catch {
  console.error(
    "Deployment failed. Check the Slack settings and MUSE_SESSION_ID in .env, and verify that Wrangler is installed.",
  );
  process.exitCode = 1;
}
