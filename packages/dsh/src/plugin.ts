import type { Context } from "@deepseek-ai/cordis";
import Schema from "@deepseek-ai/schemastery";
import { createMailService, type MailService, type Publisher, type Timing } from "@pa-mail/core";
import { dataDirectory } from "@pa-mail/core/config";
import { noAccounts } from "./presentation.ts";
import { registerSend } from "./send.ts";
import { registerMailTools } from "./tools.ts";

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
  const access = () => typeof readiness === "string" ? readiness : service.status().length ? service : noAccounts;
  registerMailTools(ctx, access);
  const clearApprovals = registerSend(ctx, access);
  ctx.effect(() => {
    let unpublish: (() => void) | undefined;
    const refreshPublisher = () => {
      unpublish?.();
      const publisher = ctx.get("paAgentmsg") as Publisher | undefined;
      unpublish = publisher ? service.setPublisher(publisher) : undefined;
    };
    const unlisten = ctx.on("internal/service", serviceName => {
      if (serviceName === "paAgentmsg") refreshPublisher();
    });
    refreshPublisher();
    const started = service.start().then(() => {
      readiness = service;
    }, async () => {
      readiness = "邮件服务启动失败，请检查数据目录权限和邮件配置。";
      logger.error(readiness);
      await service.stop();
    });
    return async () => {
      unlisten();
      unpublish?.();
      clearApprovals();
      await started;
      readiness = "邮件服务已停止。";
      await service.stop();
    };
  }, "pa-mail service");
}
