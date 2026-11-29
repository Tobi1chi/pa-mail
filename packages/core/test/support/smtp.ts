import { listen } from "./socket.ts";

export async function fakeSmtp() {
  let authResponse = "535 5.7.8 credentials rejected";
  let mode: "ok" | "reject-auth" | "reject-data" | "reject-mail" | "drop-before-data" | "drop-after-data" = "ok";
  const rejected = new Set<string>();
  const messages: Array<{ from: string; to: string[]; raw: Buffer }> = [];
  let onMessage: ((raw: Buffer) => void) | undefined;
  let onData: (() => Promise<void>) | undefined;
  const tcp = await listen((socket, commands) => {
    socket.write("220 fake SMTP ready\r\n");
    let buffer = Buffer.alloc(0);
    let data: string[] | undefined;
    let from = "";
    let to: string[] = [];
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (!socket.destroyed) {
        const end = buffer.indexOf("\r\n");
        if (end < 0) return;
        const line = buffer.subarray(0, end).toString("latin1");
        buffer = buffer.subarray(end + 2);
        if (data) {
          if (line !== ".") { data.push(line.startsWith("..") ? line.slice(1) : line); continue; }
          const raw = Buffer.from(data.join("\r\n") + "\r\n", "latin1");
          data = undefined;
          messages.push({ from, to, raw });
          onMessage?.(raw);
          if (mode === "drop-after-data") socket.destroy();
          else if (mode === "reject-data") socket.write("554 5.6.0 test DATA rejection\r\n");
          else if (onData) void onData().then(() => { if (!socket.destroyed) socket.write("250 2.0.0 accepted\r\n"); });
          else socket.write("250 2.0.0 accepted\r\n");
          continue;
        }
        const [verb, ...args] = line.split(" ");
        commands.push(verb === "AUTH" ? "AUTH <凭据已省略>" : line);
        const addr = /<([^>]*)>/.exec(args.join(" "))?.[1] ?? "";
        switch (verb) {
          case "EHLO": socket.write("250-fake.test\r\n250-AUTH PLAIN\r\n250 8BITMIME\r\n"); break;
          case "AUTH": socket.write(mode === "reject-auth" ? authResponse + "\r\n" : "235 2.7.0 accepted\r\n"); break;
          case "MAIL":
            from = addr; to = [];
            socket.write(mode === "reject-mail" ? "550 5.7.1 sender rejected\r\n" : "250 2.1.0 accepted\r\n"); break;
          case "RCPT":
            if (rejected.has(addr)) socket.write("550 5.1.1 recipient rejected\r\n");
            else { to.push(addr); socket.write("250 2.1.5 accepted\r\n"); }
            break;
          case "DATA":
            if (mode === "drop-before-data") { socket.destroy(); break; }
            data = [];
            socket.write("354 end with dot\r\n"); break;
          case "QUIT": socket.end("221 goodbye\r\n"); break;
          default: socket.write("500 unsupported\r\n");
        }
      }
    });
  });
  return {
    ...tcp, messages, rejected,
    rejectAuthWith(value: string) { authResponse = value; },
    mode(value: typeof mode) { mode = value; },
    store(fn: (raw: Buffer) => void) { onMessage = fn; },
    afterData(fn: () => Promise<void>) { onData = fn; },
  };
}
