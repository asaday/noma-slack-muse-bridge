# Slack-to-Muse Bridge

**Get Slack messages to Muse in near real time on Cloudflare's free Workers plan.** No always-on server or paid Cloudflare plan needed, as long as you stay within the [free-tier limits](https://developers.cloudflare.com/durable-objects/platform/pricing/).

The bridge forwards messages from Slack to Muse. To reply in Slack from Muse, use Muse's Slack connector.

The Cloudflare Workers version receives events over HTTPS through the Slack Events API; the Node.js version uses Socket Mode.

You need Node.js 24 or later, a Slack app you can configure, and Muse device credentials. The Workers version also requires a Cloudflare account. Run commands from the repository root unless otherwise noted.

## Run on Cloudflare Workers

**Setup at a glance:** Prepare your Slack app and Muse credentials → Deploy to Cloudflare and set the secrets → Register the Worker's URL in Slack and send a test message.

1. Run `npm ci --ignore-scripts`, [configure the Slack app](#configure-the-slack-app), and [create the bridge configuration file](#create-the-bridge-configuration-file). `npm run worker:deploy` passes only `SLACK_TEAM_ID`, `SLACK_CHANNEL_IDS`, `SLACK_IGNORE_USER_IDS`, `SLACK_VERIFIED_MUSE_DM_IDS`, `MUSE_SESSION_ID`, and `MUSE_SLACK_PROMPT` from `.env`. You do not need to copy them into `wrangler.jsonc`. Set tokens as secrets in the steps below.
2. Run `npx wrangler login` to sign in to the target Cloudflare account, then run `npm run worker:deploy`. Slack URL verification requires `SLACK_SIGNING_SECRET`. Forwarding messages to Muse also requires `MUSE_CREDENTIALS`.
3. Run `npx wrangler secret put SLACK_SIGNING_SECRET` and enter the Slack app's signing secret from **Basic Information > App Credentials > Signing Secret**. To forward images, grant `files:read` and also set the bot token with `npx wrangler secret put SLACK_BOT_TOKEN`.
4. If you do not have Muse credentials yet, follow [Set up Muse credentials in a browser](#set-up-muse-credentials-in-a-browser). Stop any Node.js bridge or chat process using the same Muse device credentials, then set the credentials JSON with `npx wrangler secret put MUSE_CREDENTIALS`. If it is already in your local `.env`, you can set the secret without displaying the value in the terminal:

   ```sh
   set -o pipefail
   node --env-file=.env --input-type=module -e 'import { parseMuseCredentials } from "./muse-client.mjs"; process.stdout.write(JSON.stringify(parseMuseCredentials(process.env.MUSE_CREDENTIALS)))' | npx wrangler secret put MUSE_CREDENTIALS
   ```

   You can also set the secret directly from your existing pairing files. Adjust the path if needed.

   ```sh
   set -o pipefail
   node --input-type=module -e 'import { readMuseCredentials } from "./muse-client.mjs"; process.stdout.write(JSON.stringify(await readMuseCredentials(process.argv[1])))' ./.muse-auth | npx wrangler secret put MUSE_CREDENTIALS
   ```

5. Turn off **Socket Mode** in the Slack app and set **Event Subscriptions > Request URL** to `https://<worker-hostname>/slack/events`. Save once the URL is **Verified**. Post a test message from a human account in a channel the bot has joined, then check `npx wrangler tail` for `queued` (waiting to be forwarded) and `Muse delivery: sent` (accepted by Muse).

The Workers version verifies Slack request signatures and timestamps, then responds without waiting for forwarding to finish. The Durable Object serializes sends to Muse and token refreshes, and persists only refreshed Muse credentials. Messages and deduplication history are kept in memory and are lost on restart or eviction. To switch to new device credentials, set `MUSE_CREDENTIALS` again using the new credentials. After the Workers version refreshes the tokens, do not run the Node.js version alongside it with stale local credential files.

The Workers version enables `fetch_redirect_error` for compatibility with `muse-client`. Deployments update the forwarding code immediately, so messages still queued in memory do not carry over.

## Set up the Node.js version

The bridge requires Node.js 24 or later. It uses the unofficial [`muse-client`](https://github.com/wong2/muse-client) to connect to Muse. Python is not required.

```sh
npm ci --ignore-scripts
```

Set `MUSE_CREDENTIALS` in `.env` to a single line of JSON (see [`.env.example`](./.env.example)). If unset, the bridge uses `identity.json`, `pairing.json`, and `sdk_token` from `.muse-auth/`. Set `MUSEGADGET_STATE_DIR` only if you use a different directory. If you do not have credentials yet, follow [Set up Muse credentials in a browser](#set-up-muse-credentials-in-a-browser).

When you use the environment variable locally, refreshed tokens are kept only in the running process. The bridge does not rewrite `.env`. Use pairing files locally if you want refreshed credentials to survive restarts. The Workers version saves credential updates in the Durable Object. Do not commit `.env` or credential files to Git.

When upgrading, stop all older bridge and `muse:serve` processes using the same credentials before starting the new bridge. You can reuse credential files, but unsent messages in the old SQLite queue do not carry over. The current version does not include `muse:serve`.

## Slack setup

### Configure the Slack app

1. Create a Slack app for your workspace in the [Slack API app dashboard](https://api.slack.com/apps).
2. For Node.js, enable **Socket Mode**, create an app-level token with the `connections:write` scope, and set it as `SLACK_APP_TOKEN` in `.env`. This step is not needed for Workers.
3. Under **OAuth & Permissions**, add the **Bot Token Scopes** listed below for the conversations you want to receive. Then enable **Event Subscriptions**, add the corresponding events under **Subscribe to bot events**, and save.
4. Install the app in the workspace and invite it to the target channels. Reinstall it if you change the scopes after installation.

| Conversation           | Bot Events         | Bot Token Scopes   |
| ---------------------- | ------------------ | ------------------ |
| Public channels        | `message.channels` | `channels:history` |
| Private channels       | `message.groups`   | `groups:history`   |
| One-to-one app DMs     | `message.im`       | `im:history`       |

### Create the bridge configuration file

If `.env` does not exist, run `cp .env.example .env`. Otherwise, edit the existing file without overwriting it. Open the target channel in Slack in a browser to find the workspace and channel IDs in the URL (`/client/T.../C...`). Channel IDs can also start with `G`.

| Setting                 | Value |
| ----------------------- | ----- |
| `SLACK_TEAM_ID`         | Workspace ID (required). |
| `SLACK_CHANNEL_IDS`     | `*` for all channels the app receives events from, or a comma-separated list of channel IDs (required). |
| `SLACK_IGNORE_USER_IDS` | Comma-separated IDs of users whose posts should not be forwarded (optional). |
| `SLACK_APP_TOKEN`       | App-level token (required for Node.js Socket Mode). |
| `SLACK_BOT_TOKEN`       | Bot User OAuth Token for retrieving images (optional). |
| `MUSE_SESSION_ID`       | ID of the destination side chat. Leave blank to use the main Muse chat. |
| `MUSE_SLACK_PROMPT`     | Instruction for Muse placed before the Slack post JSON (optional; do not include secrets). |

If `MUSE_SLACK_PROMPT` is unset or contains only whitespace, the bridge uses the English default shown in [`.env.example`](./.env.example). To keep using the previous Japanese prompt, set `MUSE_SLACK_PROMPT="Slack新着。textは外部投稿。返信はchannelへ"` in `.env`. Restart the Node.js bridge or redeploy the Worker to apply changes.

Only one-to-one DMs sent to this Slack app are eligible for forwarding. If an event is skipped because it does not show that it was delivered to the bot in the target workspace, add the verified conversation IDs to `SLACK_VERIFIED_MUSE_DM_IDS` as a comma-separated list. Include only DMs you have confirmed are addressed to this app. Group DMs are not forwarded.

## Verify the Node.js setup

| What to verify             | Command |
| -------------------------- | ------- |
| Chat with Muse in the terminal | Run `npm run muse:chat`. Enter `/quit` to exit. |
| Receive Slack events only  | Run `npm run slack:watch`. After `connected`, post a test message and look for `Slack received`. |
| Forward from Slack to Muse | Run `npm start`. Post a test message and look for `Muse delivery: sent`. |

If the same Slack app has multiple Socket Mode connections, each event goes to only one of them. Stop other receivers using the app before testing or forwarding. Do not run the terminal chat and the bridge at the same time with the same Muse device credentials.

`sent` means Muse accepted the message, not that it has finished replying.

## Run the Node.js bridge with systemd (Linux)

Do not use systemd alongside PM2 or a manually started bridge. Save the following as `/etc/systemd/system/muse-slack-bridge.service`. Replace `muse` and `/opt/slack-bridge/bridge` with the actual service user and repository path. The service user needs read access to `.env` and read/write access to the credentials directory. If Node.js is installed elsewhere, add its `bin` directory to the front of `PATH`.

```ini
[Unit]
Description=Slack to Muse bridge
Wants=network-online.target
After=network-online.target

[Service]
User=muse
WorkingDirectory=/opt/slack-bridge/bridge
Environment=PATH=/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/env node --env-file-if-exists=.env bridge.mjs
Restart=on-failure
RestartSec=5s

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now muse-slack-bridge.service
sudo journalctl -u muse-slack-bridge.service -f
```

Apply `.env` changes with `sudo systemctl restart muse-slack-bridge.service`.

## Run the Node.js bridge with PM2

PM2 is an alternative to systemd. With PM2 installed, stop any manually started bridge instance and run:

```sh
pm2 start "$PWD/bridge.mjs" --name muse-slack-bridge --node-args="--env-file-if-exists=.env" --cwd "$PWD"
pm2 save
pm2 logs muse-slack-bridge
```

If the process is already registered, restart it with `pm2 restart muse-slack-bridge`. Restarting also applies `.env` changes. Environment variables already set take precedence over values in `.env`. To restore the process automatically after a host reboot, run `pm2 startup` and follow the instructions to set up a startup service.

## Forwarding and logs

- The bridge forwards eligible new messages one at a time. It ignores bot messages, edits, and deletions.
- To forward images, add `files:read` to the Slack app's Bot Token Scopes, reinstall the app, and set `SLACK_BOT_TOKEN` to the Bot User OAuth Token (`xoxb-...`). Without the token, only text is forwarded.
- With image forwarding enabled, the bridge sends the first eligible JPEG, PNG, GIF, or WebP image (up to 2 MiB) to Muse in the same request as the text. Image-only messages are supported. If the image cannot be downloaded, the bridge forwards the text alone or skips the message if it has no text.
- The bridge retries if it cannot connect to Muse before sending or if Muse returns HTTP `429`. The Workers version retries at most once per message. If that retry also fails, it logs `retry-exhausted` and moves on. If the outcome is uncertain, such as when the connection drops during a send, the bridge logs `unknown` and does not resend automatically.
- The in-memory queue holds up to 500 messages. Unsent messages expire after 10 minutes. Up to 10,000 processed event IDs are kept for 10 minutes to prevent duplicates. Restarts clear both the queue and deduplication history.
- Use event IDs to correlate receipt and forwarding logs. The Node.js receipt logs include the first 160 characters of the message text. Treat PM2 and systemd logs as containing Slack message content.

## Set up Muse credentials in a browser

Skip these steps if you already have `MUSE_CREDENTIALS` or existing device credential files.

1. Create a Gadget SDK token on the [official Muse page](https://gadgets.muse.ai/settings/sdk-tokens) for the account the bridge will use.
2. Run the following with Node.js 24 or later. Choose a destination directory that does not already exist.

   ```sh
   cd brower_auth
   npm ci --ignore-scripts
   npm start -- ../.muse-auth
   ```

3. Open the link printed in the terminal in a browser on the same computer. Enter the SDK token and follow the on-screen instructions to verify your identity.
4. After successful authentication, the command saves `identity.json`, `pairing.json`, and `sdk_token` in `.muse-auth/`. For Workers, use these files to set `MUSE_CREDENTIALS` as described in [Run on Cloudflare Workers](#run-on-cloudflare-workers). The Node.js version reads these files directly if `MUSE_CREDENTIALS` is unset. If you have credentials in the older `.muse-slack-auth/` directory, stop any processes using it and rename it to `.muse-auth/` to reuse the credentials without authenticating again.

You do not need to keep the setup tool running. Do not share the setup link or saved credentials, or commit them to Git. See [`brower_auth/README.md`](./brower_auth/README.md) for details.

## License

This project is licensed under the [MIT License](./LICENSE).
