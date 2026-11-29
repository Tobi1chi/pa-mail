import { existsSync, lstatSync, renameSync } from "node:fs";
import { extname, join } from "node:path";
import { privateDirectory } from "./config.ts";
import type { Store } from "./store.ts";

function shorten(value: string, bytes: number): string {
  let result = "";
  for (const char of value) {
    const size = Buffer.byteLength(char);
    if (size > bytes) break;
    result += char;
    bytes -= size;
  }
  return result;
}

export function attachmentFilename(original: string): string {
  let value = original.replace(/[\\/:*?"<>|\p{Cc}\p{Cf}]/gu, "_").replace(/^[. ]+|[. ]+$/g, "");
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)) value = "_" + value;
  const extension = extname(value);
  const suffix = shorten(extension, 32);
  const stem = shorten(value.slice(0, value.length - extension.length), 200 - Buffer.byteLength(suffix)).trimEnd();
  return (stem || "附件") + suffix;
}

export function attachmentPath(store: Store, mailId: string, index: number, name: string): string {
  const dir = join(store.dir, "attachments", `${mailId.slice(5)}-${index}`);
  const path = join(dir, attachmentFilename(name));
  const legacy = dir + ".legacy";
  if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() && !existsSync(legacy)) return path;
  store.transaction(() => {
    if (lstatSync(dir, { throwIfNoEntry: false })?.isFile()) renameSync(dir, legacy);
    privateDirectory(dir);
    if (existsSync(legacy)) renameSync(legacy, path);
  });
  return path;
}
