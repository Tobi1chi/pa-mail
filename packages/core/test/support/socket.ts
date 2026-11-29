import { createServer, type Socket } from "node:net";
import { once } from "node:events";

export async function listen(onConnect: (socket: Socket, commands: string[]) => void) {
  const sessions: string[][] = [];
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    socket.setNoDelay(true);
    const commands: string[] = [];
    sessions.push(commands);
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    onConnect(socket, commands);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("测试服务器没有 TCP 端口");
  return {
    port: address.port, sessions,
    drop() { for (const socket of sockets) socket.destroy(); },
    async stop() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}
