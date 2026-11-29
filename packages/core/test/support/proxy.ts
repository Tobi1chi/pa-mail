import { connect, type Socket } from "node:net";
import { listen } from "./socket.ts";

export async function fakeProxy(kind: "http" | "socks5" | "socks4", destinations: Set<number>) {
  const requests: Array<{ host: string; port: number }> = [];
  const proxy = await listen((socket, commands) => {
    let input = Buffer.alloc(0);
    let hello = false;
    let upstream: Socket | undefined;
    socket.on("close", () => upstream?.destroy());

    function tunnel(host: string, port: number, leftover: Buffer) {
      commands.push(`CONNECT ${host}:${port}`);
      requests.push({ host, port });
      if (!destinations.has(port)) { socket.destroy(); return; }
      socket.pause();
      socket.off("data", read);
      upstream = connect({ host: "127.0.0.1", port });
      upstream.on("error", () => socket.destroy());
      upstream.once("connect", () => {
        const reply = kind === "http" ? "HTTP/1.1 200 Connection Established\r\n\r\n"
          : kind === "socks4" ? Buffer.from([0, 90, 0, 0, 0, 0, 0, 0]) : Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]);
        socket.write(reply);
        if (leftover.length) upstream!.write(leftover);
        upstream!.pipe(socket);
        socket.pipe(upstream!);
        socket.resume();
      });
    }

    function read(chunk: Buffer) {
      input = Buffer.concat([input, chunk]);
      if (kind === "http") {
        const end = input.indexOf("\r\n\r\n");
        if (end < 0) return;
        const match = /^CONNECT ([^: ]+):(\d+) HTTP\/1\.[01]\r\n/i.exec(input.toString("latin1", 0, end + 2));
        if (!match) { socket.destroy(); return; }
        tunnel(match[1], Number(match[2]), input.subarray(end + 4));
        return;
      }
      if (kind === "socks4") {
        if (input.length < 9) return;
        const end = input.indexOf(0, 8);
        if (end < 0) return;
        if (input[0] !== 4 || input[1] !== 1) { socket.destroy(); return; }
        tunnel([...input.subarray(4, 8)].join("."), input.readUInt16BE(2), input.subarray(end + 1));
        return;
      }
      if (!hello) {
        if (input.length < 2 || input.length < 2 + input[1]) return;
        if (input[0] !== 5 || !input.subarray(2, 2 + input[1]).includes(0)) { socket.destroy(); return; }
        input = input.subarray(2 + input[1]);
        socket.write(Buffer.from([5, 0]));
        hello = true;
      }
      if (input.length < 5) return;
      const domain = input[3] === 3;
      const size = domain ? input[4] : 4;
      const start = domain ? 5 : 4;
      const end = start + size;
      if (input.length < end + 2) return;
      if (input[0] !== 5 || input[1] !== 1 || (!domain && input[3] !== 1)) { socket.destroy(); return; }
      const host = domain ? input.toString("utf8", start, end) : [...input.subarray(start, end)].join(".");
      tunnel(host, input.readUInt16BE(end), input.subarray(end + 2));
    }
    socket.on("data", read);
  });
  return { ...proxy, requests };
}
