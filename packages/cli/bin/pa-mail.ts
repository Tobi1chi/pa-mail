#!/usr/bin/env node
import { main } from "../src/main.ts";

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : "命令执行失败。"}\n`);
  process.exitCode = 1;
}
