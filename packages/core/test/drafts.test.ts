import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { DraftChangedError, type DraftView } from "../src/index.ts";
import { first, parseHeaders } from "../src/mime.ts";
import { draftContent } from "../src/draft-mime.ts";
import { tryLease } from "../src/store.ts";
import { message } from "./support/imap.ts";
import { account, setup, until } from "./support/setup.ts";

const target = "recipient@example.test";
const createInput = { account: "main", to: [target], subject: "确认后发", body: "这是一封草稿" };
const proof = (draft: DraftView, resendUnknown = false) => ({ draftId: draft.draftId, revision: draft.revision, contentHash: draft.contentHash, resendUnknown });
const draftMessageId = (raw: Buffer) => first(parseHeaders(raw), "message-id");
const replaceBody = (raw: Buffer, body: string) => Buffer.concat([raw.subarray(0, raw.indexOf("\r\n\r\n") + 4), Buffer.from(body + "\r\n")]);

test("回复使用 Reply-To 和 References，回复所有人排除自己，支持本地草稿并拦截头注入", async t => {
  const f = await setup(t);
  f.config([account(f.imap.port, f.smtp.port, { folders: { drafts: "local" } })]);
  f.imap.add("INBOX", { raw: message({ id: "original@test", subject: "回复：原话题", to: "pa@example.test, colleague@test",
    cc: "another@test, PA@example.test", text: "正文行一\n正文行二", headers: ["Reply-To: Reply <reply@example.test>", "References: <root@test> <mid@test>"] }) });
  f.imap.add("Sent", { raw: message({ id: "self@test", from: "pa@example.test", to: "original-to@test", subject: "我发过" }) });
  const s = f.create();
  await s.syncNow();
  const row = s.search({ folder: "inbox" })[0];
  const draft = await s.draft({ replyTo: row.id, replyAll: true, body: "我的答复" });
  assert.deepEqual(draft.to.map(a => a.address), ["reply@example.test"]);
  assert.deepEqual(draft.cc.map(a => a.address), ["colleague@test", "another@test"]);
  assert.equal(draft.subject, "回复：原话题");
  assert.match(draft.text, /> 正文行一\n> 正文行二/);
  assert.equal(draft.folder, undefined);
  const sent = await s.draft({ replyTo: s.search({ folder: "sent" })[0].id, body: "追问", quote: false });
  assert.equal(sent.to[0].address, "original-to@test");
  assert.equal(sent.text, "追问");
  await assert.rejects(s.draft({ account: "main", body: "没有收件人" }), /收件人/);
  await assert.rejects(s.draft({ ...createInput, subject: "主题\nBcc: x@y" }), /换行/);
  await assert.rejects(s.draft({ ...createInput, to: ["ok@x\r\nBcc: y@z"] }), /地址/);
  await assert.rejects(s.draft({ ...createInput, to: ["ok@.bad"] }), /地址/);
  const db = new DatabaseSync(join(f.dir, "mail.sqlite"), { readOnly: true });
  try {
    const raw = db.prepare("SELECT raw FROM drafts WHERE id=?").get(draft.draftId)?.raw as Uint8Array;
    const headers = parseHeaders(Buffer.from(raw));
    assert.equal(first(headers, "in-reply-to"), "<original@test>");
    assert.equal(first(headers, "references"), "<root@test> <mid@test> <original@test>");
  } finally { db.close(); }
  assert.equal(f.imap.appendCount, 0);
});

test("草稿用 special-use 和正确 FLAGS，APPEND 后断线先查 Message-ID 且只追加一次", async t => {
  const f = await setup(t, { uidplus: false, folders: { INBOX: "", "My Drafts": "\\Drafts", Sent: "\\Sent" } });
  const s = f.create({ mode: "client" });
  const checks = await s.checkAccount("main");
  assert.equal(checks.imap.ok, true);
  assert.equal(checks.smtp.ok, true);
  assert.equal(checks.drafts, "My Drafts");
  assert.equal(checks.sent, "Sent");
  assert.equal(checks.idle, true);
  f.imap.rewriteAppend(raw => /^X-Pa-Draft:/im.test(raw.toString("latin1")) ? replaceBody(raw, "server rewrite") : raw);
  f.imap.dropAfterAppend();
  const d = await s.draft({ ...createInput, body: "original text" });
  assert.equal(d.folder, "My Drafts");
  assert.equal(d.state, "draft");
  assert.equal(d.text, "server rewrite");
  assert.equal(f.imap.appendCount, 1);
  const saved = f.imap.box("My Drafts").items[0];
  assert.deepEqual([...saved.flags].sort(), ["\\Draft", "\\Seen"]);
  assert.ok(draftMessageId(saved.raw));
  assert.match(first(parseHeaders(saved.raw), "x-pa-draft"), new RegExp(d.draftId));
  assert.ok(f.imap.sessions.flat().some(cmd => /SEARCH.*MESSAGE-ID/i.test(cmd)));
  assert.equal((await s.prepareSend(d.draftId)).ok, true);
});

test("找不到草稿箱时列出备选，显式文件夹可以使用", async t => {
  const f = await setup(t, { folders: { INBOX: "", Alt: "", Sent: "\\Sent" } });
  const s = f.create({ mode: "client" });
  await assert.rejects(s.draft(createInput), /pa-mail folders main.*Alt/);
  f.config([account(f.imap.port, f.smtp.port, { folders: { drafts: "Alt" } })]);
  await until(() => f.imap.sessions.length > 0);
  const next = f.create({ mode: "client" });
  assert.equal((await next.draft(createInput)).folder, "Alt");
});

test("用户 App 改稿会提高 revision，旧确认不能发；正常编辑先 APPEND 后删旧稿", async t => {
  const f = await setup(t);
  const s = f.create({ mode: "client" });
  const a = await s.draft({ ...createInput, body: "first" });
  const item = f.imap.box("Drafts").items[0];
  item.raw = replaceBody(item.raw, "user changed");
  await assert.rejects(s.draft({ draftId: a.draftId, body: "PA changes" }), error =>
    error instanceof DraftChangedError && error.draft.revision === 2 && error.draft.text === "user changed");
  const old = await s.prepareSend(a.draftId, { revision: 1 });
  assert.ok(!old.ok && old.reason === "stale-revision");
  const known = await s.prepareSend(a.draftId, { revision: 2 });
  assert.equal(known.ok, true);
  const b = await s.draft({ draftId: a.draftId, body: "approved new text" });
  assert.equal(b.revision, 3);
  assert.equal(b.text, "approved new text");
  assert.equal(f.imap.box("Drafts").items.length, 1);
  assert.equal(draftMessageId(f.imap.box("Drafts").items[0].raw), draftMessageId(item.raw));
  const wire = f.imap.sessions.flat();
  assert.ok(wire.findLastIndex(x => x.startsWith("APPEND ")) < wire.findLastIndex(x => x.startsWith("UID EXPUNGE")));
  const d = f.imap.box("Drafts").items[0];
  d.raw = replaceBody(d.raw, "new edit after confirmation");
  const r = await s.send(proof(b));
  assert.ok(r.status === "not-sent" && r.reason === "changed");
  assert.equal(f.smtp.messages.length, 0);
});

test("草稿被 App 发送或删除时落终态，按 In-Reply-To 找 UID 更新的唯一草稿候选", async t => {
  const f = await setup(t);
  f.imap.add("INBOX", { raw: message({ id: "original@test" }) });
  const s = f.create();
  await s.syncNow();
  const original = s.search({ folder: "inbox" })[0];
  const a = await s.draft({ replyTo: original.id, body: "first", quote: false });
  const old = f.imap.box("Drafts").items[0];
  f.imap.remove("Drafts", old.uid);
  const newOne = Buffer.from(replaceBody(old.raw, "externally edited").toString("latin1")
    .replace(/^X-PA-Draft: .+\r\n/m, "").replace(/^Message-ID: .+$/m, "Message-ID: <changed@test>"), "latin1");
  const item = f.imap.add("Drafts", { raw: newOne, flags: ["\\Draft"] });
  const changed = await s.prepareSend(a.draftId);
  assert.ok(!changed.ok && changed.reason === "changed" && changed.draft?.text === "externally edited");
  f.imap.remove("Drafts", item.uid);
  f.imap.add("Sent", { raw: message({ id: "app-changed-id@test", to: "writer@example.test", headers: ["In-Reply-To: <original@test>"] }) });
  const found = await s.prepareSend(a.draftId);
  assert.ok(!found.ok && found.reason === "sent-elsewhere");
  assert.equal(s.getDraft(a.draftId).state, "sent-elsewhere");
  const b = await s.draft({ ...createInput, subject: "只被删" });
  f.imap.remove("Drafts", f.imap.box("Drafts").items[0].uid);
  const gone = await s.prepareSend(b.draftId);
  assert.ok(!gone.ok && gone.reason === "gone");
  assert.equal(s.getDraft(b.draftId).state, "gone");
  assert.equal(f.smtp.messages.length, 0);
});

test("发服务器 MIME，只改 Date、去掉 Bcc 和 X-PA-Draft；部分 RCPT 失败仍只发一次，安全清理", async t => {
  const f = await setup(t);
  f.config([account(f.imap.port, f.smtp.port, { saveSent: "never" })]);
  const s = f.create({ mode: "client" });
  const unrelated = f.imap.add("Drafts", { raw: message({ id: "unrelated@test" }), flags: ["\\Deleted"] });
  const d = await s.draft({ ...createInput, bcc: ["blind@example.test"], cc: ["rejected@example.test"], body: "line one\nline two" });
  const raw = f.imap.box("Drafts").items[1].raw;
  f.smtp.rejected.add("rejected@example.test");
  const result = await s.send(proof(d));
  assert.ok(result.status === "sent");
  assert.deepEqual(result.rejected, ["rejected@example.test"]);
  assert.equal(result.savedToSent, "no");
  assert.equal(result.draftRemoved, true);
  assert.equal(f.imap.box("Drafts").items[0].uid, unrelated.uid);
  const smtp = f.smtp.messages[0];
  assert.deepEqual(smtp.to, [target, "blind@example.test"]);
  assert.equal(draftMessageId(smtp.raw), draftMessageId(raw));
  assert.doesNotMatch(smtp.raw.toString("latin1"), /^(?:Bcc|X-PA-Draft):/im);
  assert.match(smtp.raw.toString(), /line one\r\nline two/);
  const repeat = await s.send(proof(d));
  assert.ok(repeat.status === "not-sent" && repeat.reason === "already-sent");
  assert.equal(f.smtp.messages.length, 1);
});

test("缺 UIDPLUS 只标记自己的草稿，保留其他已标删除邮件", async t => {
  const f = await setup(t, { uidplus: false });
  f.config([account(f.imap.port, f.smtp.port, { saveSent: "never" })]);
  const other = f.imap.add("Drafts", { raw: message({ id: "other@test" }), flags: ["\\Deleted"] });
  const s = f.create({ mode: "client" });
  const d = await s.draft(createInput);
  const r = await s.send(proof(d));
  assert.ok(r.status === "sent" && !r.draftRemoved);
  assert.equal(f.imap.box("Drafts").items[0].uid, other.uid);
  assert.ok(f.imap.box("Drafts").items[1].flags.has("\\Deleted"));
  assert.ok(f.imap.sessions.flat().every(cmd => !cmd.includes("EXPUNGE")));
});

test("SMTP 登录、MAIL、全 RCPT、DATA 4xx/5xx 及正文前断线明确失败，可确认重试", async t => {
  const f = await setup(t);
  f.config([account(f.imap.port, f.smtp.port, { folders: { drafts: "local" }, saveSent: "never" })]);
  const s = f.create({ mode: "client" });
  const d = await s.draft(createInput);
  for (const mode of ["reject-auth", "reject-mail", "drop-before-data", "reject-data"] as const) {
    f.smtp.mode(mode);
    assert.equal((await s.send(proof(d))).status, "not-sent", mode);
    assert.equal(s.getDraft(d.draftId).state, "failed", mode);
  }
  f.smtp.mode("ok");
  f.smtp.rejected.add(target);
  assert.equal((await s.send(proof(d))).status, "not-sent");
  assert.equal(s.getDraft(d.draftId).state, "failed");
  f.smtp.rejected.clear();
  assert.equal((await s.send(proof(d))).status, "sent");
});

test("DATA 正文送出后断线为 unknown，重启保留，不自动重发；显式重发需提示", async t => {
  const f = await setup(t);
  const a = f.create({ mode: "client" });
  const draft = await a.draft(createInput);
  f.smtp.mode("drop-after-data");
  assert.equal((await a.send(proof(draft))).status, "unknown");
  assert.equal(a.getDraft(draft.draftId).state, "unknown");
  await a.stop();
  const b = f.create({ mode: "client" });
  await b.start();
  const preview = await b.prepareSend(draft.draftId);
  assert.ok(!preview.ok && preview.reason === "unknown");
  const declined = await b.send(proof(draft));
  assert.ok(declined.status === "not-sent" && declined.reason === "unknown");
  const warning = await b.prepareSend(draft.draftId, { resendUnknown: true });
  assert.ok(warning.ok && warning.warning?.includes("两封"));
  assert.equal(f.smtp.messages.length, 1);
  f.smtp.mode("ok");
  assert.equal((await b.send(proof(draft, true))).status, "sent");
  assert.equal(f.smtp.messages.length, 2);
});

test("unknown 在 Sent 查到同 Message-ID 后确认为 sent；发送互斥跨服务实例", async t => {
  const f = await setup(t);
  const s = f.create({ mode: "client" }), other = f.create({ mode: "client" });
  const draft = await s.draft(createInput);
  f.smtp.mode("drop-after-data");
  assert.equal((await s.send(proof(draft))).status, "unknown");
  f.imap.add("Sent", { raw: f.smtp.messages[0].raw });
  await until(() => s.getDraft(draft.draftId).state === "sent");
  assert.equal(f.smtp.messages.length, 1);
  const second = await s.draft({ ...createInput, subject: "双开防重" });
  f.smtp.mode("ok");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.smtp.afterData(() => gate);
  const firstSend = s.send(proof(second));
  try {
    await until(() => f.smtp.messages.length === 2);
    const secondSend = await other.send(proof(second));
    assert.ok(secondSend.status === "not-sent" && secondSend.reason === "sending");
  } finally { release(); }
  assert.equal((await firstSend).status, "sent");
  assert.equal(f.smtp.messages.length, 2);
});

test("进程中断留下的 sending 转 unknown，只有 proof 匹配且明确确认才发送", async t => {
  const f = await setup(t);
  f.config([account(f.imap.port, f.smtp.port, { folders: { drafts: "local" }, saveSent: "never" })]);
  const a = f.create({ mode: "client" });
  const d = await a.draft(createInput);
  const bad = await a.send({ ...proof(d), contentHash: "wrong" });
  assert.ok(bad.status === "not-sent" && bad.reason === "changed");
  await a.stop();
  const db = new DatabaseSync(join(f.dir, "mail.sqlite"));
  try {
    db.prepare("UPDATE drafts SET state='sending' WHERE id=?").run(d.draftId);
    db.prepare(`INSERT INTO deliveries(draft,kind,started,step,next_at,raw,message_id)
      SELECT id,'sending',?,0,?,raw,message_id FROM drafts WHERE id=?`).run(Date.now(), Date.now(), d.draftId);
  } finally { db.close(); }
  const b = f.create({ mode: "client" });
  await b.start();
  await until(() => b.getDraft(d.draftId).state === "unknown");
  assert.equal(f.smtp.messages.length, 0);
});

test("存已发送 auto 检查、always 追加、Sent 缺失仍送达，后续失败不回退", async t => {
  const f = await setup(t);
  const snapshot = () => f.imap.box("Sent").items.length;
  const a = f.create({ mode: "client" });
  f.smtp.store(raw => { f.imap.add("Sent", { raw }); });
  const auto = await a.draft(createInput);
  const result = await a.send(proof(auto));
  assert.ok(result.status === "sent" && result.savedToSent === "server");
  assert.equal(snapshot(), 1);
  f.smtp.store(() => {});
  const fallback = await a.draft({ ...createInput, subject: "PA 存档" });
  const pending = await a.send(proof(fallback));
  assert.ok(pending.status === "sent" && pending.savedToSent === "pending");
  await a.stop();
  const restarted = f.create({ mode: "client" });
  await restarted.start();
  await until(() => snapshot() === 2);
  assert.ok(f.imap.box("Sent").items[1].flags.has("\\Seen"));
  f.config([account(f.imap.port, f.smtp.port, { saveSent: "always", folders: { drafts: "local" } })]);
  const b = f.create({ mode: "client" });
  const immediate = await b.draft({ ...createInput, subject: "立即追加" });
  f.imap.rejectAppend();
  const failedSave = await b.send(proof(immediate));
  assert.ok(failedSave.status === "sent");
  assert.equal(b.getDraft(immediate.draftId).state, "sent");
  f.imap.rejectAppend(false);
  await until(() => snapshot() === 3);
  const n = await setup(t, { folders: { INBOX: "", Drafts: "\\Drafts" } });
  const c = n.create({ mode: "client" });
  const local = await c.draft(createInput);
  const noFolder = await c.send(proof(local));
  assert.ok(noFolder.status === "sent" && noFolder.savedToSent === "no");
});

test("确认哈希反映 Bcc、正文、HTML 与附件内容，换行和行尾空白可归一", async () => {
  const raw = (body: string, opts: { bcc?: string; html?: string; attachment?: string } = {}) => Buffer.from([
    "From: owner@example.test", "To: receiver@example.test", "Subject: approved", "In-Reply-To: <ref@test>",
    "Bcc: " + (opts.bcc || "secret@example.test"), 'Content-Type: multipart/mixed; boundary="mixed"', "",
    "--mixed", 'Content-Type: multipart/alternative; boundary="alt"', "",
    "--alt", "Content-Type: text/plain; charset=utf-8", "", body,
    "--alt", "Content-Type: text/html; charset=utf-8", "", opts.html || "<p>hello</p>",
    "--alt--", "--mixed", 'Content-Disposition: attachment; filename="a.txt"', "Content-Type: text/plain", "",
    opts.attachment || "bytes", "--mixed--", "",
  ].join("\r\n"));
  const body = "line\r\nother";
  const base = (await draftContent(raw(body))).contentHash;
  assert.equal((await draftContent(raw("line \nother "))).contentHash, base);
  for (const opts of [{ bcc: "different@test" }, { html: "<p>new</p>" }, { attachment: "different" }])
    assert.notEqual((await draftContent(raw(body, opts))).contentHash, base);
});


test("真实子进程在 DATA 后中断，发送租约释放并恢复为 unknown", { timeout: 10_000 }, async t => {
  const f = await setup(t);
  f.config([account(f.imap.port, f.smtp.port, { folders: { drafts: "local" }, saveSent: "never" })]);
  const s = f.create({ mode: "client" });
  const draft = await s.draft(createInput);
  await s.stop();
  f.smtp.afterData(() => new Promise(() => {}));
  const module = new URL("../src/index.ts", import.meta.url).href;
  const code = 'import { createMailService } from ' + JSON.stringify(module) +
    '; const s=createMailService({dataDir:process.argv[1],mode:"client"});' +
    'try { await s.send(JSON.parse(process.argv[2])); } finally { await s.stop(); }';
  const child = spawn(process.execPath, ["--input-type=module", "-e", code, f.dir, JSON.stringify(proof(draft))], { stdio: "ignore" });
  const exited = once(child, "exit");
  try {
    await until(() => f.smtp.messages.length === 1, "等待子进程发完 DATA");
    assert.equal(f.create({ mode: "client" }).getDraft(draft.draftId).state, "sending");
  } finally {
    child.kill("SIGKILL");
    await exited;
  }
  const recovered = f.create({ mode: "client" });
  await recovered.start();
  await until(() => recovered.getDraft(draft.draftId).state === "unknown");
  assert.equal(f.smtp.messages.length, 1);
});

test("草稿锁占用时立即报告已发送、已在 App 发送、草稿已丢失和实际正在发送", { timeout: 3000 }, async t => {
  const f = await setup(t);
  const s = f.create({ mode: "client" });
  const observer = f.create({ mode: "client" });
  const d = await s.draft(createInput);
  const lock = tryLease(join(f.dir, "draft-locks"), d.draftId.slice(6) + ".sqlite")!;
  const db = new DatabaseSync(join(f.dir, "mail.sqlite"));
  try {
    for (const [state, reason] of [["sent", "already-sent"], ["sent-elsewhere", "sent-elsewhere"], ["gone", "gone"], ["sending", "sending"]]) {
      db.prepare("UPDATE drafts SET state=? WHERE id=?").run(state, d.draftId);
      const preview = await observer.prepareSend(d.draftId);
      const result = await observer.send(proof(d));
      assert.ok(!preview.ok && preview.reason === reason);
      assert.ok(result.status === "not-sent" && result.reason === reason);
      assert.doesNotMatch(preview.message, /等待草稿锁/);
    }
    assert.equal(f.smtp.messages.length, 0);
  } finally { db.close(); lock.close(); }
});

test("其他草稿状态遇锁时，核对、发送和改写均等锁释放", async t => {
  const f = await setup(t);
  f.config([account(f.imap.port, f.smtp.port, { saveSent: "never" })]);
  const s = f.create({ mode: "client" });
  for (const operation of ["prepare", "draft", "send"] as const) {
    const d = await s.draft({ ...createInput, subject: operation });
    const lock = tryLease(join(f.dir, "draft-locks"), d.draftId.slice(6) + ".sqlite")!;
    const execute = () => {
      if (operation === "prepare") return s.prepareSend(d.draftId);
      if (operation === "draft") return s.draft({ draftId: d.draftId, body: "释放后改写" });
      return s.send(proof(d));
    };
    let settled = false;
    const result = execute().finally(() => { settled = true; });
    try {
      await delay(120);
      assert.equal(settled, false, operation);
    } finally { lock.close(); }
    const outcome = await result;
    if (operation === "prepare") assert.ok("ok" in outcome && outcome.ok);
    if (operation === "draft") assert.ok("text" in outcome && outcome.text === "释放后改写");
    if (operation === "send") assert.ok("status" in outcome && outcome.status === "sent");
  }
});

test("停止服务会中止正在等待草稿锁的操作", async t => {
  const f = await setup(t);
  const s = f.create({ mode: "client" });
  const d = await s.draft(createInput);
  const lock = tryLease(join(f.dir, "draft-locks"), d.draftId.slice(6) + ".sqlite")!;
  try {
    const pending = assert.rejects(s.prepareSend(d.draftId), /邮件服务已停止/);
    await delay(65);
    await s.stop();
    await pending;
  } finally { lock.close(); }
});

test("草稿锁持续占用时，核对最多等 15 秒", async t => {
  const f = await setup(t);
  const s = f.create({ mode: "client" });
  const d = await s.draft(createInput);
  const lock = tryLease(join(f.dir, "draft-locks"), d.draftId.slice(6) + ".sqlite")!;
  const actual = performance.now.bind(performance);
  let elapsed = 0;
  const clock = t.mock.method(performance, "now", () => actual() + elapsed);
  try {
    const pending = s.prepareSend(d.draftId);
    await until(() => clock.mock.callCount() >= 2);
    elapsed = 15_000;
    const result = await pending;
    assert.ok(!result.ok);
    assert.match(result.message, /等待草稿锁已达 15 秒/);
  } finally { clock.mock.restore(); lock.close(); }
});
