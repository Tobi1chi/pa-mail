import type { Context } from "@deepseek-ai/cordis";
import Schema from "@deepseek-ai/schemastery";
import { createMailService, type MailService, type Publisher, type Timing } from "@pa-mail/core";
import { dataDirectory } from "@pa-mail/core/config";
import { noAccounts } from "./presentation.ts";
import { registerSend } from "./send.ts";
import { registerMailTools } from "./tools.ts";

type MailSource = Pick<MailService, "status" | "search" | "read"> & {
  failure(): boolean;
  subscribeNew(listener: (event: Parameters<Publisher["publish"]>[0]) => Promise<void>): () => void;
};

declare module "@deepseek-ai/cordis" {
  interface Context { paMailSource: MailSource }
}

export const name = "pa-mail";
export const inject = ["tools"];

export interface Config {
  dataDir?: string;
  timing?: Partial<Timing>;
  enabled?: boolean;
}

export const Config: Schema<Config> = Schema.object({
  dataDir: Schema.string(),
  timing: Schema.any(),
  enabled: Schema.boolean().default(true),
});

export function apply(ctx: Context, config: Config = {}): void {
  if (config.enabled === false) return;
  const logger = ctx.logger(name);
  const service = createMailService({ dataDir: config.dataDir || dataDirectory(), timing: config.timing, logger });
  let readiness: MailService | string = "邮件服务正在启动，请稍后再试。";
  let failure = false;
  let connector: Publisher | undefined;
  const access = () => typeof readiness === "string" ? readiness : service.status().length ? service : noAccounts;
  registerMailTools(ctx, access);
  const clearApprovals = registerSend(ctx, access);
  ctx.effect(() => {
    let unpublish: (() => void) | undefined;
    let current: Publisher | undefined;
    const refreshPublisher = () => {
      const sense = ctx.get("paSense") as { routesMail?: boolean } | undefined;
      const next = connector ?? (sense && sense.routesMail !== false ? undefined : ctx.get("paAgentmsg") as Publisher | undefined);
      if (next === current) return;
      unpublish?.();
      current = next;
      unpublish = next ? service.setPublisher(next) : undefined;
    };
    const unlisten = ctx.on("internal/service", serviceName => {
      if (serviceName === "paAgentmsg" || serviceName === "paSense") refreshPublisher();
    });
    const unprovide = ctx.provide("paMailSource", {
      status: () => failure ? [] : service.status(),
      search: args => service.search(args),
      read: args => service.read(args),
      failure: () => failure,
      subscribeNew(listener) {
        const publisher: Publisher = { async publish(event) {
          await listener(event);
          return { accepted: true, duplicate: false };
        } };
        connector = publisher;
        refreshPublisher();
        return () => {
          if (connector !== publisher) return;
          connector = undefined;
          refreshPublisher();
        };
      },
    } satisfies MailSource);
    refreshPublisher();
    const started = service.start().then(() => {
      readiness = service;
    }, async () => {
      failure = true;
      readiness = "邮件服务启动失败，请检查数据目录权限和邮件配置。";
      logger.error(readiness);
      await service.stop();
    });
    return async () => {
      unlisten();
      unprovide();
      unpublish?.();
      clearApprovals();
      await started;
      readiness = "邮件服务已停止。";
      await service.stop();
    };
  }, "pa-mail service");
}
