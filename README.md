# Slack → Muse ブリッジ

Slackの新着をMuseに転送します。このブリッジはSlackに返信しません。Cloudflare Workers版はHTTPSのSlack Events API、Node.js版はSocket Modeで受信します。

Node.js 24以降、設定できるSlackアプリ、Museの端末認証情報が必要です。Workers版にはCloudflareアカウントも必要です。以下のコマンドは、特に断りがない限りリポジトリのルートで実行します。

## Cloudflare Workersで動かす

1. `npm ci --ignore-scripts` を実行し、[Slackアプリ](#slackアプリを設定する) と [`.env`](#ブリッジの設定ファイルを作る) を準備します。`npm run worker:deploy` は `.env` から `SLACK_TEAM_ID`、`SLACK_CHANNEL_IDS`、`SLACK_IGNORE_USER_IDS`、`SLACK_VERIFIED_MUSE_DM_IDS`、`MUSE_SESSION_ID` だけを渡します。`wrangler.jsonc` への転記は不要です。トークンは後述のシークレットに登録します。
2. `npx wrangler login` で対象のCloudflareアカウントにログインし、`npm run worker:deploy` でデプロイします。シークレットを登録するまでは、受信エンドポイントはイベントを受け付けません。
3. `npx wrangler secret put SLACK_SIGNING_SECRET` を実行し、Slackアプリの **Basic Information → App Credentials → Signing Secret** を入力します。画像転送を使う場合は `files:read` を付与し、`npx wrangler secret put SLACK_BOT_TOKEN` でBot Tokenも登録します。
4. Museの認証情報がまだない場合は、末尾の [Museのブラウザ初回認証](#museのブラウザ初回認証) を行います。同じMuse端末認証を使うNode.js版やチャットを停止してから、`npx wrangler secret put MUSE_CREDENTIALS` で認証JSONを登録します。すでにローカルの `.env` に設定した場合は、次の例で値を端末に表示せず登録できます。

   ```sh
   set -o pipefail
   node --env-file=.env --input-type=module -e 'import { parseMuseCredentials } from "./muse-client.mjs"; process.stdout.write(JSON.stringify(parseMuseCredentials(process.env.MUSE_CREDENTIALS)))' | npx wrangler secret put MUSE_CREDENTIALS
   ```

   既存のペアリングファイルから直接登録することもできます。パスは実際の配置先に合わせてください。

   ```sh
   set -o pipefail
   node --input-type=module -e 'import { readMuseCredentials } from "./muse-client.mjs"; process.stdout.write(JSON.stringify(await readMuseCredentials(process.argv[1])))' ./.muse-auth | npx wrangler secret put MUSE_CREDENTIALS
   ```

5. Slackアプリの **Socket Mode** をオフにし、**Event Subscriptions → Request URL** に `https://<Workerのホスト名>/slack/events` を設定します。URLが **Verified** になったら保存します。Botを招待済みのチャンネルで、人間のアカウントからテスト投稿し、`npx wrangler tail` で `queued`（転送待ち）と `Muse delivery: sent`（Museが受理）を確認します。

Workers版はSlackの署名と時刻を検証し、転送完了を待たずに応答します。Durable ObjectはMuseへの送信とトークン更新を直列化し、更新されたMuse認証情報だけを保存します。投稿と重複排除履歴はメモリのみで、再起動や退避で失われます。新しい端末認証に差し替える場合は、取得し直した認証ファイルで `MUSE_CREDENTIALS` を登録し直します。Workers版がトークンを更新したあとは、古いローカル認証ファイルを使ってNode.js版を並行起動しないでください。

Workers版では `muse-client` との互換性のため `fetch_redirect_error` を有効にしています。また、デプロイ時に転送処理も即時更新するため、メモリ上の未送信キューは引き継がれません。

## Node.js版の準備

ブリッジの実行には Node.js 24以降が必要です。Museへの接続には非公式の [`muse-client`](https://github.com/wong2/muse-client) を使用します。Pythonは不要です。以下のコマンドは `bridge/` で実行します。

```sh
npm ci --ignore-scripts
```

Museの認証情報は `.env` の `MUSE_CREDENTIALS` に1行のJSONで指定できます（`.env.example` 参照）。未指定の場合は `bridge/.muse-auth/` の `identity.json`、`pairing.json`、`sdk_token` を使います。別の場所を使う場合だけ `MUSEGADGET_STATE_DIR` を設定してください。初回は末尾の [Museのブラウザ初回認証](#museのブラウザ初回認証) を行ってください。

ローカルで環境変数を使う場合、Museが更新したトークンは実行中のプロセスだけで保持し、`.env` は書き換えません。再起動後も自動更新した認証を使いたい場合は、ローカルではペアリングファイル方式を使用してください。Workers版は引き続きDurable Objectに更新を保存します。`.env` と認証ファイルはGitにコミットしないでください。

旧版から切り替える場合は、同じ認証情報を使う旧ブリッジや `muse:serve` をすべて停止してから起動してください。既存の認証ファイルは使えますが、旧SQLiteキューの未送信分は引き継ぎません。新版に `muse:serve` はありません。

## Slackの設定

### Slackアプリを設定する

1. [Slack APIのアプリ管理画面](https://api.slack.com/apps) で、対象ワークスペースにSlackアプリを作成します。
2. Node.js版では `Socket Mode` を有効にし、`connections:write` スコープ付きの App-Level Token を発行し、`.env` の `SLACK_APP_TOKEN` に設定します。Workers版では不要です。
3. 下の表を見て、受信する会話に必要な `Bot Token Scopes` を `OAuth & Permissions` で追加します。次に `Event Subscriptions` を有効にし、`Subscribe to bot events` に対応するイベントを追加して保存します。
4. アプリをワークスペースにインストールし、対象チャンネルに招待します。インストール後にスコープを変更した場合は再インストールします。

| 会話                    | Bot Events         | Bot Token Scopes   |
| ----------------------- | ------------------ | ------------------ |
| 公開チャンネル          | `message.channels` | `channels:history` |
| 非公開チャンネル        | `message.groups`   | `groups:history`   |
| このアプリ宛ての1対1 DM | `message.im`       | `im:history`       |

### ブリッジの設定ファイルを作る

`.env` がなければ `cp .env.example .env` で作成します。すでにあれば上書きせず、そのまま編集してください。ブラウザ版Slackで対象チャンネルを開くと、URLの `/client/T…/C…` にワークスペースIDとチャンネルIDが表示されます。チャンネルIDは `G` で始まる場合もあります。

| 設定                    | 値                                                                             |
| ----------------------- | ------------------------------------------------------------------------------ |
| `SLACK_TEAM_ID`         | ワークスペースID（必須）                                                       |
| `SLACK_CHANNEL_IDS`     | `*` ならアプリにイベントが届く全チャンネル。絞る場合はIDをカンマ区切り（必須） |
| `SLACK_IGNORE_USER_IDS` | 転送しない投稿者のユーザーID（任意、カンマ区切り）                             |
| `SLACK_APP_TOKEN`       | App-Level Token（Node.js版のSocket Modeで必須）                                |
| `SLACK_BOT_TOKEN`       | 画像取得用のBot User OAuth Token（任意）                                       |
| `MUSE_SESSION_ID`       | 転送先のサイドチャットID。空ならMuseのメインチャット                           |

DMの転送対象は、このSlackアプリ宛ての1対1のDMだけです。Slackイベントに対象ワークスペースのBotへの配信を示す情報がなく、転送されない場合は、このアプリ宛てであることを確認したDMの会話IDだけを `SLACK_VERIFIED_MUSE_DM_IDS` にカンマ区切りで指定できます。グループDMは転送しません。

## Node.js版の動作確認

| 確認内容               | コマンド                                                                  |
| ---------------------- | ------------------------------------------------------------------------- |
| Museとターミナルで会話 | `npm run muse:chat`。終了は `/quit`                                       |
| Slackの受信だけ確認    | `npm run slack:watch`。`connected` の後にテスト投稿し、`Slack受信` を確認 |
| SlackからMuseへの転送  | `npm start`。テスト投稿後に `Muse delivery: sent` を確認                  |

同じSlackアプリに複数のSocket Mode接続があると、イベントはいずれかの接続に届きます。受信確認や転送を行うときは、同じアプリを使うほかの受信プロセスを止めてください。会話確認とブリッジも、同じMuse端末認証では同時に起動しないでください。

`sent` はMuseによる受理を示し、返信完了ではありません。

## Node.js版をPM2で常時運用

PM2をインストールした環境で、手動起動を止めてから `bridge/` で実行します。

```sh
pm2 start "$PWD/bridge.mjs" --name muse-slack-bridge --node-args="--env-file-if-exists=.env" --cwd "$PWD"
pm2 save
pm2 logs muse-slack-bridge
```

登録済みの場合は `pm2 restart muse-slack-bridge` で再起動します。`.env` の変更も再起動で反映されます。同じ名前の環境変数がすでに設定されている場合は、そちらが優先されます。ホストの再起動後に自動復元するには、`pm2 startup` を実行し、表示された案内に従って起動時サービスを設定します。

## Node.js版をsystemdで常時運用（Linux、PM2の代替）

PM2や手動起動とは併用しません。`/etc/systemd/system/muse-slack-bridge.service` に以下を保存します。`muse` と `/opt/slack-bridge/bridge` は実際の実行ユーザーと配置先に置き換えてください。実行ユーザーには `.env` の読み取り権限と、認証ディレクトリの読み書き権限が必要です。Node.jsを別の場所にインストールした場合は、その `bin` ディレクトリを `PATH` の先頭に追加してください。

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

`.env` の変更は `sudo systemctl restart muse-slack-bridge.service` で反映します。

## 転送とログ

- 対象の新着投稿を受信後、1件ずつ送ります。Bot投稿、編集、削除は対象外です。
- 画像を転送するには、Slackアプリの Bot Token Scopes に `files:read` を追加して再インストールし、Bot User OAuth Token（`xoxb-…`）を `SLACK_BOT_TOKEN` に設定します。未設定なら本文のみを転送します。
- 画像転送を有効にすると、利用可能なJPEG・PNG・GIF・WebP（最大2 MiB）の先頭1枚を本文と同じリクエストでMuseへ送ります。画像だけの投稿も送信できます。取得できない場合は本文だけを送り、本文もなければ転送しません。画像転送を設定しない場合は本文だけを扱います。
- 送信前にMuseに接続できない場合や、Museが `429` を返した場合は再試行します。Workers版では1件につき再試行は1回までで、それでも失敗した場合は `retry-exhausted` を記録して次の投稿へ進みます。送信中の切断など、結果が不明な場合は `unknown` と記録し、自動再送しません。
- 待ち行列はメモリ上に最大500件を保持し、未送信の投稿は10分で失効します。処理済みイベントIDは最大1万件、10分間保持して重複を防ぎます。再起動すると未送信の投稿と重複排除の履歴は失われます。
- 受信と転送はイベントIDで照合できます。Node.js版の受信ログには本文の先頭160文字が含まれます。PM2やsystemdのログはSlack本文を含むものとして扱ってください。

## Museのブラウザ初回認証

`MUSE_CREDENTIALS` または既存の端末認証ファイルがある場合は、この手順は不要です。

1. 運用するMuseアカウントで、[公式ページ](https://gadgets.muse.ai/settings/sdk-tokens)から Gadget SDKトークンを発行します。
2. Node.js 24以降で、`bridge/` から次を実行します。保存先には、まだ存在しないディレクトリを指定してください。

   ```sh
   cd brower_auth
   npm ci --ignore-scripts
   npm start -- ../.muse-auth
   ```

3. ターミナルに表示されたリンクを、コマンドを実行したPCのブラウザで開きます。SDKトークンを入力し、画面の案内に沿って本人確認を進めます。
4. 認証が成功すると、`bridge/.muse-auth/` に `identity.json`、`pairing.json`、`sdk_token` が保存されます。Workers版では、このファイルから [Cloudflare Workersで動かす](#cloudflare-workersで動かす) の手順で `MUSE_CREDENTIALS` を登録します。Node.js版では、`MUSE_CREDENTIALS` が未設定ならこの場所から直接読み込みます。旧版の `.muse-slack-auth/` に認証済みファイルがある場合は、使用中のプロセスを停止してから `.muse-auth/` に改名すれば再認証は不要です。

認証アプリは起動したままにする必要はありません。認証用リンクや保存した認証情報は共有せず、Gitにもコミットしないでください。詳細は [`brower_auth/README.md`](./brower_auth/README.md) を参照してください。
