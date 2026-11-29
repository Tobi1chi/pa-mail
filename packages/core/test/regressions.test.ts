import { test } from "node:test";
import assert from "node:assert/strict";
import { basename } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DraftChangedError, type DraftView } from "../src/index.ts";
import { attachmentFilename } from "../src/attachment-cache.ts";
import { ownerWritten } from "../src/owner.ts";
import { message } from "./support/imap.ts";
import { account, fixtureCode, setup, until } from "./support/setup.ts";

const proof = ({ draftId, revision, contentHash }: DraftView) => ({ draftId, revision, contentHash });
const outbound = { account: "main", subject: "测试草稿", to: ["receiver@example.test"], body: "正文" };

for (const [section, description] of [["metadata", "元数据"], ["HEADER", "头部"], ["1", "正文"]] as const) {
  test(`FETCH ${description}偶发 NO 后重试，后续邮件继续入库，原邮件正文和事件完整`, async t => {
    const f = await setup(t, { idle: false });
    f.config([account(f.imap.port, f.smtp.port, { syncSent: false })]);
    const s = f.create({ timing: { reconnectMinMs: 500, pollMs: 60_000 } });
    s.setPublisher({ async publish(e) { f.events.push(e); return { accepted: true, duplicate: false }; } });
    await s.syncNow();
    f.imap.add("INBOX", { raw: message({ id: "no@test", text: "完整的正文" }) });
    f.imap.add("INBOX", { raw: message({ id: "next@test", text: "后续邮件" }) });
    f.imap.refuseFetch(1, section);
    await s.syncNow();
    assert.equal(s.search({ text: "后续邮件" }).length, 1);
    assert.ok(f.imap.sessions.flat().some(c => c === "UID SEARCH UID 1"));
    await until(() => f.events.length === 2);
    const row = s.search({ text: "完整的正文" })[0];
    const saved = s.read({ id: row.id }).messages[0];
    assert.equal(saved.text, "完整的正文");
    assert.equal(saved.parseError, undefined);
    assert.equal(f.events.filter(e => e.id.endsWith("no@test")).length, 1);
  });
}

test("持续 FETCH NO 跨重启累计三次，保存原始头作占位，backfilling 在待补齐时为 true", async t => {
  const f = await setup(t, { idle: false });
  f.config([account(f.imap.port, f.smtp.port, { syncSent: false })]);
  f.imap.add("INBOX", { raw: message({ id: "poison-no@test", subject: "可读主题" }) });
  f.imap.add("INBOX", { raw: message({ id: "healthy@test", subject: "后续正常" }) });
  f.imap.refuseFetch(1, "1", 10);
  const opts = { timing: { reconnectMinMs: 60_000, pollMs: 60_000 } };
  const a = f.create(opts);
  await a.start();
  await until(() => a.search({ text: "后续正常" }).length === 1);
  assert.equal(a.status()[0].backfilling, true);
  assert.equal(a.search({ text: "后续正常" }).length, 1);
  const readAttempts = () => {
    const db = new DatabaseSync(f.dir + "/mail.sqlite", { readOnly: true });
    try { return db.prepare("SELECT attempts FROM fetch_retries").get()?.attempts; }
    finally { db.close(); }
  };
  assert.equal(readAttempts(), 1);
  await a.stop();
  const b = f.create(opts);
  await b.start();
  await until(() => readAttempts() === 2);
  await b.syncNow();
  const row = b.search({ text: "可读主题" })[0];
  const saved = b.read({ id: row.id }).messages[0];
  assert.equal(saved.messageId, "<poison-no@test>");
  assert.equal(saved.from.address, "writer@example.test");
  assert.match(saved.parseError ?? "", /三次/);
  assert.equal(b.status()[0].backfilling, false);
  assert.equal(f.imap.sessions.flat().filter(c => /^UID FETCH 1 .*BODY\.PEEK\[1\]/.test(c)).length, 3);
});

test("FETCH NO 后只有 UID SEARCH 确认已删除才跳过，不生成占位", async t => {
  const f = await setup(t, { idle: false });
  f.config([account(f.imap.port, f.smtp.port, { syncSent: false })]);
  const s = f.create();
  await s.syncNow();
  f.imap.add("INBOX", { uid: 1, raw: message({ subject: "已消失" }) });
  f.imap.add("INBOX", { uid: 2, raw: message({ subject: "留下来" }) });
  f.imap.refuseFetch(1, "1", 1, () => f.imap.remove("INBOX", 1));
  await s.syncNow();
  assert.deepEqual(s.search({}).map(r => r.subject), ["留下来"]);
  assert.equal(s.status()[0].pendingEvents, 1);
});

test("从 Sent 先归档的自抄送收到第一封 Inbox 新信时发一次事件，网关改正文不影响去重", async t => {
  const f = await setup(t, { idle: false });
  const s = f.create();
  const date = new Date();
  const original = { id: "cc-self@test", from: "pa@example.test", date, subject: "同一封信" };
  f.imap.add("Sent", { raw: message({ ...original, text: "发出的原文" }) });
  await s.syncNow();
  assert.equal(s.search({}).length, 1);
  assert.equal(s.status()[0].pendingEvents, 0);
  f.imap.add("INBOX", { raw: message({ ...original, text: "原文加网关尾注" }) });
  f.imap.add("INBOX", { raw: message({ ...original, text: "另外一个尾注" }) });
  await s.syncNow();
  assert.equal(s.search({}).length, 1);
  assert.equal(s.search({ folder: "inbox" }).length, 1);
  assert.equal(s.status()[0].pendingEvents, 1);
  s.setPublisher({ async publish(e) { f.events.push(e); return { accepted: true, duplicate: false }; } });
  await until(() => f.events.length === 1);
  assert.equal(f.events[0].id, "pa-mail:main:cc-self@test");
});

test("Sent 同 Message-ID 优先于仍存在的草稿，prepareSend 和 send 都防重复", async t => {
  const f = await setup(t);
  const s = f.create({ mode: "client" });
  for (const action of ["preview", "send"]) {
    const draft = await s.draft({ ...outbound, subject: action });
    f.imap.add("Sent", { raw: f.imap.box("Drafts").items.at(-1)!.raw });
    const result = action === "preview" ? await s.prepareSend(draft.draftId) : await s.send(proof(draft));
    assert.ok("reason" in result && result.reason === "sent-elsewhere");
    assert.equal(s.getDraft(draft.draftId).state, "sent-elsewhere");
  }
  assert.equal(f.imap.box("Drafts").items.length, 2);
  assert.equal(f.smtp.messages.length, 0);
});

for (const kind of ["html", "attachment"] as const) {
  test(`App 加入 ${kind} 后 draftId 改写被拒绝，保留原服务器邮件`, async t => {
    const f = await setup(t);
    const s = f.create({ mode: "client" });
    const draft = await s.draft({ ...outbound, body: "plain" });
    const item = f.imap.box("Drafts").items[0];
    const data = item.raw.toString("latin1").split("\r\n\r\n")[0]
      .replace(/^Content-(?:Type|Transfer-Encoding):[^\r\n]*\r?\n?/gim, "").trimEnd();
    item.raw = Buffer.from(data + (kind === "html"
      ? "\r\nContent-Type: text/html\r\n\r\n<b>user version</b>"
      : "\r\nContent-Type: multipart/mixed; boundary=abc\r\n\r\n--abc\r\nContent-Type: text/plain\r\n\r\nuser version\r\n--abc\r\nContent-Type: application/pdf; name=a.pdf\r\nContent-Disposition: attachment; filename=a.pdf\r\n\r\nPDF\r\n--abc--\r\n"), "latin1");
    const original = item.raw;
    await assert.rejects(s.draft({ draftId: draft.draftId, body: "改写" }),
      (error: unknown) => error instanceof DraftChangedError && /附件或 HTML.*App.*另起/.test(error.message));
    await assert.rejects(s.draft({ draftId: draft.draftId, body: "再改写" }), /附件或 HTML.*App/);
    assert.equal(f.imap.appendCount, 1);
    assert.equal(f.imap.box("Drafts").items[0].raw, original);
  });
}

test("收件人保留中文与带逗号显示名，拒绝多个地址、非法地址或头注入", async t => {
  const f = await setup(t);
  const s = f.create({ mode: "client" });
  const d = await s.draft({ ...outbound, to: ["老王 <a@b>", '"王, 老" <c@d>'], cc: ["小李 <e@f>"] });
  assert.deepEqual(d.to, [{ name: "老王", address: "a@b" }, { name: "王, 老", address: "c@d" }]);
  assert.deepEqual(d.cc, [{ name: "小李", address: "e@f" }]);
  for (const address of ["x@y, z@t", "Name <x@.y>", "老王 <x@y>\r\nBcc: bad@test"])
    await assert.rejects(s.draft({ ...outbound, to: [address] }), /收件人地址/);
});

test("没有 UIDPLUS 时只有这一封标记删除才发送 EXPUNGE", async t => {
  const f = await setup(t, { uidplus: false });
  const s = f.create({ mode: "client" });
  const d = await s.draft(outbound);
  const r = await s.send(proof(d));
  assert.ok(r.status === "sent" && r.draftRemoved);
  const commands = f.imap.sessions.find(session => session.includes("EXPUNGE"))!;
  assert.ok(commands.indexOf("UID SEARCH DELETED") < commands.indexOf("EXPUNGE"));
  assert.equal(f.imap.box("Drafts").items.length, 0);
});

test("SMTP 拒绝分类和返回原话，去控制字符并遮盖授权码", async t => {
  const f = await setup(t);
  const s = f.create({ mode: "client" });
  const d = await s.draft(outbound);
  f.smtp.mode("reject-auth");
  f.smtp.rejectAuthWith(`535 5.7.8 code expired \x1b${fixtureCode} ` + "x".repeat(500));
  const auth = await s.send(proof(d));
  assert.ok(auth.status === "not-sent" && auth.reason === "auth");
  assert.match(auth.message, /pa-mail login main.*code expired/);
  assert.ok(!auth.message.includes(fixtureCode));
  assert.doesNotMatch(auth.message, /\x1b/);
  assert.ok(auth.message.length < 440);
  f.smtp.mode("ok");
  f.smtp.rejected.add("receiver@example.test");
  const rcpt = await s.send(proof(d));
  assert.ok(rcpt.status === "not-sent" && rcpt.reason === "recipients");
  assert.match(rcpt.message, /receiver@example.test.*recipient rejected/);
  f.smtp.rejected.clear();
  f.smtp.mode("reject-data");
  const content = await s.send(proof(d));
  assert.ok(content.status === "not-sent" && content.reason === "content");
  assert.match(content.message, /邮件内容.*test DATA rejection/);
  f.smtp.mode("drop-before-data");
  const network = await s.send(proof(d));
  assert.ok(network.status === "not-sent" && network.reason === "network");
});

test("回复显式自抄送和密送均保留，只有自动推导的邮箱排除自己", async t => {
  const f = await setup(t);
  f.imap.add("INBOX", { raw: message({ id: "self-reply@test", cc: "pa@example.test, someone@test" }) });
  const s = f.create();
  await s.syncNow();
  const id = s.search({ folder: "inbox" })[0].id;
  const d = await s.draft({ replyTo: id, replyAll: true, to: ["我 <pa@example.test>"], cc: ["自己 <pa@example.test>"],
    bcc: ["pa@example.test"], body: "回复" });
  assert.deepEqual([d.to, d.cc, d.bcc].map(rows => rows.map(a => a.address)), Array(3).fill(["pa@example.test"]));
  const auto = await s.draft({ replyTo: id, replyAll: true, body: "自动" });
  assert.ok([...auto.to, ...auto.cc].every(row => row.address !== "pa@example.test"));
});

test("改稿沿用关闭或开启引用的选择，引用时间显示本地年月日时分", async t => {
  const timezone = process.env.TZ;
  process.env.TZ = "Asia/Shanghai";
  t.after(() => { if (timezone === undefined) delete process.env.TZ; else process.env.TZ = timezone; });
  const f = await setup(t);
  f.imap.add("INBOX", { raw: message({ id: "quote@test", date: new Date("2026-11-29T10:05:00Z"), text: "原文", from: "Writer <w@x>" }) });
  const s = f.create();
  await s.syncNow();
  const id = s.search({ folder: "inbox" })[0].id;
  const a = await s.draft({ replyTo: id, quote: false, body: "没有引用" });
  const b = await s.draft({ draftId: a.draftId, body: "继续无引用" });
  assert.equal(b.text, "继续无引用");
  const c = await s.draft({ draftId: b.draftId, body: "打开引用", quote: true });
  assert.match(c.text, /2026年11月29日 18:05，Writer <w@x> 写道：\n> 原文/);
  const d = await s.draft({ draftId: c.draftId, body: "继续引用" });
  assert.match(d.text, /写道：\n> 原文/);
});

test("主人文字识别折成二三行的中英文引用头", () => {
  for (const marker of ["On Tue, 29 Nov\nAlice <a@b> wrote:", "On Tue, 29 Nov\n Alice <a@b>\n wrote:", "在 11 月 29 日\n 老王 <w@x>\n 写道："]) {
    assert.equal(ownerWritten({ subject: "Fwd: 转发", text: `帮我回复\n${marker}\n原信` }).text, "帮我回复");
  }
});

test("查询日期按本地日历边界，命中处摘录不超过 200 字", async t => {
  const old = process.env.TZ;
  process.env.TZ = "Asia/Shanghai";
  t.after(() => { if (old === undefined) delete process.env.TZ; else process.env.TZ = old; });
  const f = await setup(t);
  const times = ["2026-11-28T15:59:59Z", "2026-11-28T16:00:00Z", "2026-11-29T15:59:59Z", "2026-11-29T16:00:00Z"];
  for (const [i, timestamp] of times.entries()) f.imap.add("INBOX", { raw: message({ subject: `邮件 ${i}`, id: `range-${i}@test`,
    date: new Date(timestamp), text: "前".repeat(300) + "改约时间" + "后".repeat(300) }) });
  const s = f.create();
  await s.syncNow();
  const hits = s.search({ since: "2026-11-29", until: "2026-11-29", text: "改约" });
  assert.deepEqual(hits.map(r => r.subject), ["邮件 2", "邮件 1"]);
  assert.ok(hits.every(r => r.excerpt.includes("改约") && [...r.excerpt].length <= 200 && r.excerpt.startsWith("…")));
});

test("附件名清洗路径分隔符和非法字符，截断保留扩展名", () => {
  const name = attachmentFilename("../tmp\\合同" + "长".repeat(100) + ".pdf");
  assert.equal(basename(name), name);
  assert.doesNotMatch(name, /^\.|[\\/]/);
  assert.ok(Buffer.byteLength(name) <= 200);
  assert.ok(name.endsWith(".pdf"));
});

test("三次取正文断线跨服务累计，再连上先 UID SEARCH，只恢复头部和后续邮件", async t => {
  const f = await setup(t, { idle: false });
  f.config([account(f.imap.port, f.smtp.port, { syncSent: false })]);
  f.imap.add("INBOX", { raw: message({ id: "drop-body@test", subject: "保留此标题" }) });
  const options = { timing: { reconnectMinMs: 60_000, reconnectMaxMs: 60_000, pollMs: 60_000 } };
  for (let i = 0; i < 3; i++) {
    f.imap.dropOnFetch(1, "1");
    const service = f.create(options);
    await service.start();
    await until(() => service.status()[0].state === "reconnecting");
    await service.stop();
  }
  f.imap.add("INBOX", { raw: message({ id: "after-drop@test", subject: "后续可收" }) });
  const service = f.create(options);
  await service.syncNow();
  const [row] = service.search({ text: "保留此标题" });
  assert.match(service.read({ id: row.id }).messages[0].parseError ?? "", /三次/);
  assert.equal(service.search({ text: "后续可收" }).length, 1);
  assert.equal(f.imap.sessions.flat().filter(c => /^UID FETCH 1 .*BODY\.PEEK\[1\]/.test(c)).length, 3);
  assert.ok(f.imap.sessions.at(-1)?.includes("UID SEARCH UID 1"));
});
