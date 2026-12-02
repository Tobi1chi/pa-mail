import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Archive } from "../src/archive.ts";
import { loadConfig, writePrivateJson } from "../src/config.ts";
import { createMailService } from "../src/index.ts";
import { mailHeader } from "../src/mime.ts";
import { Store } from "../src/store.ts";

test("归档的 mail: 引用有发件人和正文，只有 Gmail 提供 Message-ID 链接", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "pa-mail-ref-"));
  writePrivateJson(join(dir.path, "config.json"), {
    accounts: [
      { id: "google", provider: "gmail", owner: "user", address: "owner@example.test", enabled: false },
      { id: "other", provider: "qq", owner: "user", address: "owner@example.net", enabled: false },
    ],
  });
  const store = new Store(dir.path);
  const archive = new Archive(store);
  const date = "2026-12-03T08:30:00Z";
  const now = Date.parse(date);
  const parsed = {
    ...mailHeader(Buffer.from("Subject: Registration\r\nFrom: Organizer <sender@example.test>\r\nMessage-ID: <evt+305@example.test>\r\n\r\n"), date),
    text: "请补充公司资料。", truncated: false, attachments: [], bodySize: 21,
  };
  for (const account of loadConfig(dir.path).accounts) {
    const cursor = archive.openCursor(account, "INBOX", "1", 2, now);
    archive.archive({ account, path: "INBOX", folder: "inbox", cursor, uid: 1, parsed, internalDate: date, now });
  }
  store.db.close();

  const mail = createMailService({ dataDir: dir.path, mode: "client" });
  await mail.start();
  try {
    const gmail = mail.read({ id: "mail:1" }).messages[0];
    assert.equal(gmail.subject, "Registration");
    assert.equal(gmail.from.address, "sender@example.test");
    assert.equal(gmail.text, parsed.text);
    assert.equal(gmail.webUrl, "https://mail.google.com/mail/u/owner%40example.test/#search/rfc822msgid%3Aevt%2B305%40example.test");
    assert.equal(mail.read({ id: "mail:2" }).messages[0].webUrl, undefined);
  } finally { await mail.stop(); }
});
