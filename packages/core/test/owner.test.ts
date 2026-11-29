import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { dkimSign } from "mailauth/lib/dkim/sign.js";
import { ownerWritten } from "../src/owner.ts";
import { account, setup, until } from "./support/setup.ts";
import { message } from "./support/imap.ts";

test("主人文字识别常见转发、引用、签名和 HTML 容器", () => {
  const splitters = [
    "---------- Forwarded message ---------", "-----Original Message-----", "-----原始邮件-----",
    "------------------ 原始邮件 ------------------", "---- 转发的原文 ----", "---- 回复的原邮件 ----",
    "发件人：某某", "On Monday, someone wrote:", "在 周一，某某 写道：", "> 原信",
  ];
  for (const marker of splitters) {
    assert.deepEqual(ownerWritten({ subject: "Fwd: 转发", text: `帮我回一下\n${marker}\n原信` }), { clear: true, text: "帮我回一下" }, marker);
  }
  assert.deepEqual(ownerWritten({ subject: "普通邮件", text: "行一\n-- \n我的签名" }), { clear: true, text: "行一" });
  assert.deepEqual(ownerWritten({ subject: "FW: 无标记", text: "原文" }), { clear: false, text: "" });
  for (const html of ['<div>我写的</div><div class="gmail_quote"><p>引用</p></div>多余', '<p>我写的</p><blockquote>引用</blockquote>']) {
    assert.deepEqual(ownerWritten({ subject: "转发：安排", text: "", html }), { clear: true, text: "我写的" });
  }
});

test("PA 邮箱只信顶层 trusted authserv、严格校验 From 域和 To/Cc，事件仍为外部内容", async t => {
  const f = await setup(t, { idle: false });
  f.config([account(f.imap.port, f.smtp.port, { owner: "pa", trustedAuthserv: ["mx.example.test"] })], ["owner@example.test"]);
  const s = f.create({ timing: { pollMs: 60_000 } });
  s.setPublisher({ async publish(e) { f.events.push(e); return { accepted: true, duplicate: false }; } });
  await s.syncNow();
  const submit = (id: string, headers: string[], opt: { from?: string; to?: string; cc?: string; subject?: string; text?: string } = {}) =>
    f.imap.add("INBOX", { raw: message({ id, from: "owner@example.test", subject: id, headers, ...opt }) });
  const allow = "Authentication-Results: mx.example.test; dmarc=pass (server ok) header.from=example.test";
  submit("good@test", [allow], { text: "主人交代\n---- 转发的原文 ----\n转发原信" });
  submit("lower@test", ["Authentication-Results: attacker.test; dmarc=pass header.from=example.test", allow]);
  submit("mismatch@test", ["Authentication-Results: mx.example.test; dmarc=pass header.from=evil.test"]);
  submit("multiple@test", [allow], { from: "owner@example.test, other@evil.test" });
  submit("not-to@test", [allow], { to: "elsewhere@test" });
  submit("cc@test", [allow], { to: "someone@test", cc: "pa@example.test" });
  submit("plain-forward@test", [allow], { subject: "Fwd: 无分隔", text: "正文来源不明" });
  submit("forged-reason@test", ['Authentication-Results: mx.example.test; dmarc=pass reason=" header.from=example.test " header.from=evil.test']);
  await s.syncNow();
  await until(() => f.events.length === 8);
  const find = (id: string) => s.search({ text: id })[0];
  const note = (id: string) => s.read({ id: find(id).id }).messages[0].owner;
  assert.equal(note("good@test")?.text, "主人交代");
  assert.equal(note("cc@test")?.verified, true);
  for (const id of ["lower@test", "mismatch@test", "multiple@test", "not-to@test", "forged-reason@test"]) assert.equal(note(id)?.verified, false, id);
  const forwarded = note("无分隔");
  assert.deepEqual({ verified: forwarded?.verified, text: forwarded?.text }, { verified: true, text: "" });
  assert.match(forwarded?.how || "", /无法分清/);
  const event = f.events.find(e => e.id.endsWith("good@test"))!;
  assert.equal(event.kind, "mail.new");
  assert.equal(event.asked, false);
  assert.equal(event.trust, "external");
  assert.equal(event.data?.ownerNote, "主人交代");
  assert.equal(f.events.find(e => e.id.endsWith("mismatch@test"))?.data?.ownerNote, undefined);
  assert.ok(!f.imap.sessions.flat().some(cmd => cmd.includes("BODY.PEEK[]")));
});

test("用本地 DNS 假记录验真实 DKIM，检查组织域、签名覆盖与 l=，DNS 失败继续收信", async t => {
  const f = await setup(t, { idle: false });
  f.config([account(f.imap.port, f.smtp.port, { owner: "pa" })], ["owner@mail.example.com"]);
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 1024 });
  const publicRecord = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const signingKey = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const queries: string[] = [];
  const s = f.create({ dnsResolver: async (name, type) => {
    queries.push(name);
    if (name.startsWith("broken.") || type !== "TXT") throw new Error("测试 DNS 不可用");
    return [[`v=DKIM1; k=rsa; p=${publicRecord}`]];
  } });
  async function signed(id: string, domain = "sign.example.com", selector = "test", headers = "From:To:Cc:Subject", maxBodyLength?: number, from = "owner@mail.example.com") {
    const raw = message({ id, subject: id, from, cc: "elsewhere@test", text: "请转告\r\n" });
    const result = await dkimSign(raw, { headerList: headers, signatureData: [{ signingDomain: domain, selector, privateKey: signingKey, maxBodyLength }] });
    return Buffer.concat([Buffer.from(result.signatures), raw]);
  }
  f.imap.add("INBOX", { raw: await signed("valid-dkim@test") });
  f.imap.add("INBOX", { raw: await signed("other-domain@test", "wrong.example.net") });
  f.imap.add("INBOX", { raw: await signed("unsigned-cc@test", "sign.example.com", "test", "From:To:Subject") });
  f.imap.add("INBOX", { raw: await signed("length-dkim@test", "sign.example.com", "test", "From:To:Cc:Subject", 1) });
  f.imap.add("INBOX", { raw: await signed("dns-broken@test", "sign.example.com", "broken") });
  f.imap.add("INBOX", { raw: await signed("not-owner@test", "sign.example.com", "test", "From:To:Cc:Subject", undefined, "nobody@mail.example.com") });
  const huge = await signed("owner-big@test");
  f.imap.add("INBOX", { raw: Buffer.concat([huge, Buffer.alloc(10 * 1024 * 1024, 65)]), parts: { "1": Buffer.from("body") } });
  await s.syncNow();
  const read = (id: string) => s.read({ id: s.search({ text: id })[0].id }).messages[0].owner;
  assert.ok(read("valid-dkim@test")?.verified);
  for (const id of ["other-domain@test", "unsigned-cc@test", "length-dkim@test", "dns-broken@test", "owner-big@test"])
    assert.equal(read(id)?.verified, false, id);
  assert.equal(read("not-owner@test"), undefined);
  assert.ok(queries.includes("test._domainkey.sign.example.com"));
  assert.ok(queries.includes("broken._domainkey.sign.example.com"));
  assert.ok(!f.imap.sessions.flat().some(cmd => /^UID FETCH [67] .*BODY\.PEEK\[\]/.test(cmd)));
});
