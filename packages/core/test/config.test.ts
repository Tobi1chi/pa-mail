import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.ts";
import { account, fixtureCode, setup } from "./support/setup.ts";
import { fakeProxy } from "./support/proxy.ts";

test("邮箱预设、显式覆盖、主人地址和缺字段的账号隔离", async t => {
  const f = await setup(t);
  f.config([
    { id: "gmail", provider: "gmail", owner: "user", address: "Person@gmail.com", imap: { host: "override.example.test", port: 1993 } },
    { id: "qq", provider: "qq", owner: "pa", address: "pa@qq.com" },
    { id: "163", provider: "163", owner: "user", address: "person@163.com", enabled: false },
    { id: "bad", provider: "custom", owner: "user", address: "person@bad.test", smtp: { host: "test", port: -1 } },
  ], ["other@example.test"]);
  f.secrets({ gmail: fixtureCode, qq: fixtureCode, "163": fixtureCode });
  const { accounts: [gmail, qq, netease, bad], owners } = loadConfig(f.dir);
  assert.deepEqual(gmail.imap, { host: "override.example.test", port: 1993, security: "tls" });
  assert.deepEqual(gmail.smtp, { host: "smtp.gmail.com", port: 465, security: "tls" });
  assert.equal(gmail.saveSent, "never");
  assert.deepEqual(gmail.trustedAuthserv, ["mx.google.com"]);
  assert.equal(qq.imap.host, "imap.qq.com");
  assert.equal(qq.smtp.host, "smtp.qq.com");
  assert.equal(netease.imap.host, "imap.163.com");
  assert.equal(netease.smtp.host, "smtp.163.com");
  assert.equal(netease.enabled, false);
  assert.equal(qq.pollSeconds, 120);
  assert.equal(qq.backfillDays, 30);
  assert.equal(qq.saveSent, "auto");
  assert.ok(owners.has("person@gmail.com") && owners.has("other@example.test") && !owners.has("pa@qq.com"));
  assert.match(bad.issue ?? "", /imap\.host.*smtp\.port.*授权码/);
});

for (const kind of ["http", "socks5", "socks4"] as const) {
  const scheme = kind === "socks5" ? "socks5h" : kind;
  test(`IMAP 与 SMTP 都走 ${scheme} 代理`, async t => {
    const f = await setup(t);
    const proxy = await fakeProxy(kind, new Set([f.imap.port, f.smtp.port]));
    t.after(() => proxy.stop());
    const imapHost = kind === "socks4" ? "localhost" : "imap.invalid";
    const smtpHost = kind === "socks4" ? "localhost" : "smtp.invalid";
    f.config([account(f.imap.port, f.smtp.port, {
      imap: { host: imapHost, port: f.imap.port, security: "none" },
      smtp: { host: smtpHost, port: f.smtp.port, security: "none" },
      proxy: `${scheme}://127.0.0.1:${proxy.port}`,
      folders: { drafts: "local" }, saveSent: "never",
    })]);
    const s = f.create({ mode: "client" });
    const status = await s.checkAccount("main");
    assert.equal(status.imap.ok, true, status.imap.detail);
    assert.equal(status.smtp.ok, true, status.smtp.detail);
    const d = await s.draft({ account: "main", to: ["receiver@example.test"], body: "proxy route" });
    assert.equal((await s.send({ draftId: d.draftId, revision: d.revision, contentHash: d.contentHash })).status, "sent");
    assert.deepEqual(proxy.requests.map(r => r.host).sort(), kind === "socks4" ? Array(4).fill("127.0.0.1") : [imapHost, imapHost, smtpHost, smtpHost]);
  });
}

test("要求 STARTTLS 时服务端不支持就失败，凭据不会走明文", async t => {
  const f = await setup(t);
  f.config([account(f.imap.port, f.smtp.port, {
    imap: { host: "127.0.0.1", port: f.imap.port, security: "starttls" },
    smtp: { host: "127.0.0.1", port: f.smtp.port, security: "starttls" },
  })]);
  const status = await f.create({ mode: "client" }).checkAccount("main");
  assert.equal(status.imap.ok, false);
  assert.equal(status.smtp.ok, false);
  assert.ok(f.imap.sessions.flat().every(command => !/^(LOGIN|AUTHENTICATE)\b/.test(command)));
  assert.ok(f.smtp.sessions.flat().every(command => !/^AUTH\b/.test(command)));
});
