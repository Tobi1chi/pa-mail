import { setTimeout as delay } from "node:timers/promises";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { writePrivateJson } from "../../src/config.ts";
import { createMailService, type ExternalEvent, type ServiceOptions } from "../../src/index.ts";
import { fakeImap } from "./imap.ts";
import { fakeSmtp } from "./smtp.ts";

export const fixtureCode = "local-fixture-only";
export function account(imap: number, smtp: number, options: Record<string, unknown> = {}) {
  return {
    id: "main", provider: "custom", owner: "user", address: "pa@example.test", enabled: true,
    imap: { host: "127.0.0.1", port: imap, security: "none" },
    smtp: { host: "127.0.0.1", port: smtp, security: "none" },
    ...options,
  };
}
export const timing = {
  reconnectMinMs: 15, reconnectMaxMs: 70, authConfirmMs: 45, authRetryMs: 85, pollMs: 150,
  connectTimeoutMs: 800, socketTimeoutMs: 1800, smtpTimeoutMs: 900, outboxRetryMs: 35,
  sentCheckMs: [0, 25, 60], unknownCheckMs: [0, 25, 60], configPollMs: 40,
};
export async function until(predicate: () => boolean, description = "等待测试条件", limit = 4_000): Promise<void> {
  const stop = Date.now() + limit;
  while (!predicate()) {
    if (Date.now() >= stop) throw new Error(description + "超时");
    await delay(10);
  }
}
export async function setup(t: TestContext, imapOptions: Parameters<typeof fakeImap>[0] = {}, accounts?: (imap: number, smtp: number) => object[]) {
  const dir = mkdtempDisposableSync(join(tmpdir(), "pa-mail-test-"));
  const imap = await fakeImap(imapOptions), smtp = await fakeSmtp();
  const config = (rows: object[] = [account(imap.port, smtp.port)], ownerAddresses: string[] = []) => {
    writePrivateJson(join(dir.path, "config.json"), { accounts: rows, ownerAddresses });
  };
  const secrets = (values: Record<string, string> = { main: fixtureCode }) => writePrivateJson(join(dir.path, "secrets.json"), values);
  config(accounts?.(imap.port, smtp.port));
  secrets();
  const services: ReturnType<typeof createMailService>[] = [];
  const create = (options: Omit<Partial<ServiceOptions>, "dataDir"> = {}) => {
    const service = createMailService({ dataDir: dir.path, ...options, timing: { ...timing, ...options.timing } });
    services.push(service);
    return service;
  };
  const events: ExternalEvent[] = [];
  t.after(async () => {
    await Promise.all(services.map(s => s.stop()));
    await Promise.all([imap.stop(), smtp.stop()]);
    dir.remove();
  });
  return { dir: dir.path, imap, smtp, create, config, secrets, events };
}
