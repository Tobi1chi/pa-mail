import { lookup } from "node:dns/promises";
import { isIPv6, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import type { ImapFlow, ImapTransport, ImapTransportOptions, ImapTransportSocket } from "imapflow";
import { SocksClient } from "socks";

export async function openSocks(proxy: URL, host: string, port: number, timeout: number): Promise<Socket> {
  const started = Date.now();
  const type = proxy.protocol === "socks4:" ? 4 : 5;
  const bare = (address: string) => address.replace(/^\[|\]$/g, "");
  let destination = bare(host);
  if (type === 4) {
    if (isIPv6(destination)) throw new Error("SOCKS4 不能连接 IPv6 目标。");
    destination = (await lookup(destination, { family: 4 })).address;
  }
  const { socket } = await SocksClient.createConnection({
    proxy: {
      host: bare(proxy.hostname), port: Number(proxy.port) || 1080, type,
      userId: decodeURIComponent(proxy.username), password: decodeURIComponent(proxy.password),
    },
    destination: { host: destination, port }, command: "connect",
    timeout: Math.max(1, timeout - (Date.now() - started)), set_tcp_nodelay: true,
  });
  return socket;
}

export function retainSocksGreeting(socket: Socket): void {
  const early: Buffer[] = [];
  const record = (chunk: Buffer) => early.push(chunk);
  const handover = (event: string | symbol) => {
    if (event !== "data") return;
    socket.off("newListener", handover);
    socket.off("data", record);
    socket.pause();
    for (const chunk of early.reverse()) socket.unshift(chunk);
    socket.resume();
  };
  socket.on("data", record);
  socket.on("newListener", handover);
}

function upgrade(socket: ImapTransportSocket, options: ImapTransportOptions, ready: () => void) {
  return tlsConnect({ ...options.tls, host: options.host, servername: options.servername, socket }, ready);
}

export function imapSocks(proxy: URL, host: string, port: number, timeout: number) {
  let socket: Socket | undefined;
  let closed = false;
  const transport: ImapTransport = {
    connect(options, ready) {
      if (!socket || socket.destroyed) throw new Error("SOCKS 隧道已关闭。");
      if (options.secure) return upgrade(socket, options, ready);
      // socks re-emits a greeting bundled with CONNECT on the next setImmediate.
      queueMicrotask(ready);
      return socket;
    },
    upgrade,
  };
  return {
    transport,
    attach(client: ImapFlow): void {
      const connect = client.connect.bind(client), close = client.close.bind(client);
      client.connect = async () => {
        socket = await openSocks(proxy, host, port, timeout);
        if (closed) { socket.destroy(); throw new Error("IMAP 连接已关闭。"); }
        try { await connect(); }
        catch (error) { socket.destroy(); throw error; }
      };
      client.close = () => {
        closed = true;
        close();
        socket?.destroy();
      };
    },
  };
}
