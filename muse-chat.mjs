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
    console.error("Muse accepted the message.");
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
      "npm run muse:chat -- [--session ID] [--send-only] (exit: /quit)",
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
        console.error("Sending to Muse and waiting for a reply event (up to 20 seconds)...");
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
                "Reply received in the same chat (no ID linking it to the sent message):",
              );
            console.log(reply.text.trim() ? reply.text : reply.streamed);
          } else if (!shutdown.signal.aborted)
            console.error("No reply to display.");
        } catch (error) {
          if (shutdown.signal.aborted) break;
          console.error(
            error instanceof MuseHttpError
              ? `Muse response: HTTP ${error.status}`
              : "Could not retrieve a reply. Check the Muse app before resending.",
          );
        }
        if (!input.closed) input.prompt();
        continue;
      }
      if (text && values["send-only"]) {
        console.error("Sending to Muse and waiting for acknowledgment...");
        try {
          await client.sendMessage(text, {
            sessionId,
            signal: shutdown.signal,
          });
          console.log("Muse accepted the message (not waiting for a reply).");
        } catch (error) {
          if (shutdown.signal.aborted) break;
          if (error instanceof MuseHttpError)
            console.error(`Muse send response: HTTP ${error.status}`);
          else
            console.error(
              "Could not confirm that Muse accepted the message. Check the Muse app before resending.",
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
    "Could not connect to Muse chat or send a message. Check the settings, credentials, and whether the bridge is running.",
  );
  process.exitCode = 1;
});
