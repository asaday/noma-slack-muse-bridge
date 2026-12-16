import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { MuseHttpError, MuseTurn } from "muse-client";
import { openMuseAccount } from "./muse-client.mjs";

async function watchReply(client, text, sessionId, shutdown) {
  const signal = AbortSignal.any([shutdown, AbortSignal.timeout(20_000)]);
  const stream = await client.subscribe({ sessionId, signal });
  const turn = new MuseTurn({ sessionId });
  let reply;
  const capture = (updates) => {
    const candidates = updates.filter(
      (event) =>
        event.type === "reply" &&
        event.done &&
        (event.text.trim() || event.streamed.trim()),
    );
    const candidate = candidates.find((event) => event.bound) ?? candidates[0];
    if (candidate && (!reply || candidate.bound)) reply = candidate;
    if (reply) stream.close();
  };
  const read = (async () => {
    for await (const event of stream) capture(turn.feed(event));
  })();
  read.catch(() => {});
  try {
    const ack = await client.sendMessage(text, { sessionId, signal });
    console.error("Museが投稿を受理しました。");
    capture(turn.acknowledge(ack));
    await read.catch((error) => {
      if (!reply) throw error;
    });
    return reply;
  } finally {
    stream.close();
    await read.catch(() => {});
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      help: { type: "boolean", short: "h" },
      session: { type: "string" },
      "send-only": { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(
      "npm run muse:chat -- [--session ID] [--send-only] (終了: /quit)",
    );
    return;
  }
  const sessionId =
    values.session ?? (process.env.MUSE_SESSION_ID?.trim() || undefined);
  if (sessionId !== undefined && !/^[A-Za-z0-9-]{1,64}$/.test(sessionId))
    throw new Error("Invalid Muse session ID");
  process.umask(0o077);
  const shutdown = new AbortController();
  let input;
  let account;
  let client;
  const stop = () => {
    shutdown.abort();
    input?.close();
  };
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, stop);
  try {
    account = await openMuseAccount();
    if (shutdown.signal.aborted) return;
    client = await account.connect();
    if (shutdown.signal.aborted) return;
    input = createInterface({
      input: process.stdin,
      output: process.stdout,
      prompt: "Muse> ",
    });
    input.on("SIGINT", stop);
    input.prompt();
    for await (const line of input) {
      const text = line.trim();
      if (shutdown.signal.aborted || text === "/quit") break;
      if (text && !values["send-only"]) {
        console.error("Museへ送信し、返信イベントを待っています…（最大20秒）");
        try {
          const reply = await watchReply(
            client,
            text,
            sessionId,
            shutdown.signal,
          );
          if (reply) {
            if (!reply.bound)
              console.error(
                "同じチャットで受信した返信（送信との関連IDなし）:",
              );
            console.log(reply.text.trim() ? reply.text : reply.streamed);
          } else if (!shutdown.signal.aborted)
            console.error("表示できる返信はありませんでした。");
        } catch (error) {
          if (shutdown.signal.aborted) break;
          console.error(
            error instanceof MuseHttpError
              ? `Museの応答: HTTP ${error.status}`
              : "返信を取得できませんでした。再送する前にMuseアプリ側を確認してください。",
          );
        }
        if (!input.closed) input.prompt();
        continue;
      }
      if (text && values["send-only"]) {
        console.error("Museへ送信し、受理を確認しています…");
        try {
          await client.sendMessage(text, {
            sessionId,
            signal: shutdown.signal,
          });
          console.log("Museが投稿を受理しました（返信は待ちません）。");
        } catch (error) {
          if (shutdown.signal.aborted) break;
          if (error instanceof MuseHttpError)
            console.error(`Museの送信応答: HTTP ${error.status}`);
          else
            console.error(
              "Museから受理を確認できませんでした。再送する前にアプリ側を確認してください。",
            );
        }
        if (!input.closed) input.prompt();
        continue;
      }
      if (!input.closed) input.prompt();
    }
  } catch (error) {
    if (!shutdown.signal.aborted) throw error;
  } finally {
    input?.close();
    client?.close();
    await account?.release();
    for (const signal of ["SIGINT", "SIGTERM"]) process.off(signal, stop);
  }
}

main().catch(() => {
  console.error(
    "Museチャットに接続または送信できません。設定、認証情報、ブリッジの起動状態を確認してください。",
  );
  process.exitCode = 1;
});
