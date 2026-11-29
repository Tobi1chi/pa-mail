import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import iconv from "iconv-lite";
import { BODY_LIMIT } from "../src/index.ts";
import { decodeHeader, decodeText, decodeTransfer, htmlText } from "../src/mime.ts";
import { account, setup, until } from "./support/setup.ts";
import { message } from "./support/imap.ts";

const plain = (charset: string, encoding: string, size: number) => `("TEXT" "PLAIN" ("CHARSET" "${charset}") NIL NIL "${encoding}" ${size} 1 NIL NIL NIL NIL)`;

test("GBK B/Q 头分段、裸 8 位头、坏 charset、Big5 和 ISO-2022-JP", () => {
  const gbk = iconv.encode("改约", "gb18030");
  const a = gbk.subarray(0, 1).toString("base64"), b = gbk.subarray(1).toString("hex").replace(/../g, "=$&");
  assert.equal(decodeHeader(`=?gbk?B?${a}?= =?GBK?Q?${b}?=`), "改约");
  assert.equal(decodeHeader(gbk.toString("latin1")), "改约");
  assert.equal(decodeText(gbk, "utf-8"), "改约");
  assert.equal(decodeText(gbk, "no-such-charset"), "改约");
  assert.equal(decodeText(iconv.encode("測試", "big5"), "big5"), "測試");
  assert.equal(decodeText(Buffer.from("1b2442467c4b5c1b2842", "hex"), "iso-2022-jp"), "日本");
  assert.equal(decodeTransfer(Buffer.from("=41=4"), "quoted-printable", true).toString(), "A");
  assert.equal(htmlText('<div>显示</div><div style="DISPLAY : none !important">隐藏</div><script>bad()</script><style>hidden</style>'), "显示");
});

test("只取限长正文，正确解码 GB18030 和截断 base64，毒信占位后继续", async t => {
  const f = await setup(t);
  const real = "明天改约，𠀀也在";
  const body = iconv.encode(real, "gb18030");
  const encoded = Buffer.from(body.toString("hex").replace(/../g, "=$&"));
  f.imap.add("INBOX", { raw: message({ id: "gb@test", subject: iconv.encode("中文标题", "gbk").toString("latin1") }),
    structure: plain("gb2312", "QUOTED-PRINTABLE", encoded.length), parts: { "1": encoded } });
  const huge = Buffer.from("𠀀".repeat(BODY_LIMIT / 2), "utf8");
  const b64 = Buffer.from(huge.toString("base64"));
  f.imap.add("INBOX", { raw: message({ id: "huge@test", subject: "超大正文" }), structure: plain("UTF-8", "BASE64", b64.length), parts: { "1": b64 } });
  f.imap.add("INBOX", { raw: message({ id: "poison@test" }), structure: "NIL", parts: {} });
  f.imap.add("INBOX", { raw: message({ id: "tail@test", subject: "后面还有一封" }) });
  const s = f.create();
  await s.syncNow();
  assert.equal(s.status()[0].mailCount, 4);
  const read = (query: string) => s.read({ id: s.search({ text: query })[0].id, maxChars: 10 }).messages[0];
  assert.equal(read("中文").text, real);
  const long = read("超大");
  assert.equal(long.truncated, true);
  assert.equal(long.nextOffset, 10);
  assert.equal(long.text, "𠀀".repeat(10));
  assert.ok(s.search({}).map(row => s.read({ id: row.id }).messages[0]).find(mail => mail.messageId === "<poison@test>")?.parseError);
  assert.equal(read("后面").messageId, "<tail@test>");
  assert.ok(f.imap.sessions.flat().some(cmd => cmd.includes(`BODY.PEEK[1]<0.${BODY_LIMIT}>`)));
  assert.ok(!f.imap.sessions.flat().some(cmd => cmd.includes("BODY.PEEK[]")));
});

test("优先纯文本，HTML 回退会去隐藏内容，按需下载 RFC 2231 / 2047 附件", async t => {
  const f = await setup(t);
  const html = Buffer.from('<div>可见内容</div><blockquote>引用</blockquote><div style="display: none">隐身</div><script>脚本</script>');
  const data = Buffer.from("binary\0attachment", "utf8");
  const encoded = Buffer.from(data.toString("base64"));
  const name = "=?GBK?B?" + iconv.encode("会议", "gbk").toString("base64") + "?=.txt";
  const ctype = `("APPLICATION" "OCTET-STREAM" NIL NIL NIL "BASE64" ${encoded.length} NIL 
    ("ATTACHMENT" ("FILENAME*0*" "UTF-8''%E6%94%B9" "FILENAME*1*" "%E7%BA%A6.bin")) NIL NIL)`.replace(/\s+/g, " ");
  const structure = `(${plain("UTF-8", "8BIT", 1)} ("TEXT" "HTML" ("CHARSET" "UTF-8") NIL NIL "8BIT" ${html.length} 1 NIL NIL NIL NIL) ${ctype}
    ("TEXT" "PLAIN" NIL NIL NIL "8BIT" 1 1 NIL ("ATTACHMENT" ("FILENAME" "${name}")) NIL NIL) "MIXED" NIL NIL NIL NIL)`.replace(/\s+/g, " ");
  f.imap.add("INBOX", { raw: message({ subject: "附件测试", id: "attachment@test" }), structure,
    parts: { "1": Buffer.from(" "), "2": html, "3": encoded, "3.MIME": Buffer.from("Content-Type: application/octet-stream\r\nContent-Transfer-Encoding: base64\r\n\r\n"), "4": Buffer.from("x") } });
  const s = f.create();
  await s.syncNow();
  const row = s.search({ text: "可见内容" })[0];
  const mail = s.read({ id: row.id }).messages[0];
  assert.deepEqual(mail.attachments.map(a => a.name), ["改约.bin", "会议.txt"]);
  assert.match(mail.text, /引用/);
  assert.doesNotMatch(mail.text, /隐身|脚本/);
  assert.ok(!f.imap.sessions.flat().some(cmd => /BODY\.PEEK\[[34](\.|\])/.test(cmd)));
  const downloaded = await s.fetchAttachment(row.id, 0);
  assert.equal(downloaded.name, "改约.bin");
  assert.ok(downloaded.path.endsWith("/" + row.id.slice(5) + "-0/改约.bin"));
  assert.equal(downloaded.size, data.length);
  assert.deepEqual(readFileSync(downloaded.path), data);
  assert.equal(statSync(downloaded.path).mode & 0o777, 0o600);
  assert.equal((await s.fetchAttachment(row.id, 0)).path, downloaded.path);
  assert.equal(f.imap.box("INBOX").items[0].flags.has("\\Seen"), false);
});

test("线程可由后到的 References 合并；同 ID 不同元数据入库，查询支持短词、符号和回复状态", async t => {
  const f = await setup(t, { idle: false });
  const s = f.create({ timing: { pollMs: 60_000 } });
  s.setPublisher({ async publish(e) { f.events.push(e); return { accepted: true, duplicate: false }; } });
  await s.syncNow();
  const base = Date.now() - 60_000;
  const a = message({ id: "a@test", date: new Date(base), subject: "主题一样", text: '改约 alpha "x*(y)-z"' });
  const b = message({ id: "b@test", date: new Date(base + 1000), subject: "主题一样", text: "另一条" });
  f.imap.add("INBOX", { raw: a });
  f.imap.add("INBOX", { raw: b });
  f.imap.add("INBOX", { raw: a });
  await s.syncNow();
  const oldThread = s.search({ text: "另一条" })[0].threadId;
  assert.equal(s.search({ text: "主题一样" }).length, 2);
  assert.equal(s.read({ id: oldThread }).messages.length, 1);
  f.imap.add("INBOX", { raw: message({ id: "a@test", date: new Date(base + 2000), from: "Other <other@example.test>", subject: "不同内容" }) });
  f.imap.add("Sent", { raw: message({ id: "bridge@test", date: new Date(base + 3000), from: "pa@example.test", to: "writer@example.test",
    subject: "改个主题", headers: ["In-Reply-To: <a@test>", "References: <b@test> <a@test>"] }) });
  await s.syncNow();
  await until(() => f.events.length === 3);
  assert.ok(f.events.some(e => /^pa-mail:main:a@test#[a-f0-9]+$/.test(e.id)));
  const any = s.search({ text: '改约 alpha "x*(y)-z"', person: "writer@example.test", account: "main", folder: "inbox" });
  assert.equal(any.length, 1);
  assert.equal(any[0].replied, true);
  assert.equal(s.search({ text: "alpha 改约", unrepliedOnly: true }).length, 0);
  assert.equal(s.search({ text: "alpha 不存在" }).length, 0);
  assert.doesNotThrow(() => s.search({ text: '" * - (' }));
  assert.equal(s.search({ limit: 1, offset: 1 }).length, 1);
  assert.equal(s.search({ from: "writer@", to: "pa@", since: new Date(base).toISOString().slice(0, 10) }).length, 2);
  assert.equal(s.read({ id: oldThread }).messages.length, 4);
});

test("事件不堵后项，失败重启后沿用原 ID，重复确认可删，14 天以后只保留存档", async t => {
  const f = await setup(t, { idle: false });
  let now = Date.now();
  const make = () => f.create({ now: () => now, timing: { pollMs: 60_000 } });
  const a = make();
  await a.syncNow();
  f.imap.add("INBOX", { raw: message({ id: "retry@test", subject: 'quote\x1b', text: "甲".repeat(700) }) });
  f.imap.add("INBOX", { raw: message({ id: "accepted@test", subject: "后项" }) });
  await a.syncNow();
  assert.equal(a.status()[0].pendingEvents, 2);
  const seen: string[] = [];
  const remove = a.setPublisher({ async publish(e) {
    seen.push(e.id);
    assert.ok([...e.summary].length <= 500);
    assert.ok(Buffer.byteLength(JSON.stringify(e.data)) <= 4096);
    assert.doesNotMatch(e.summary, /\x1b/);
    if (e.id.endsWith("retry@test")) throw new Error("fixture");
    return { accepted: true, duplicate: false };
  } });
  await until(() => a.status()[0].pendingEvents === 1);
  assert.deepEqual(seen.slice(0, 2), ["pa-mail:main:retry@test", "pa-mail:main:accepted@test"]);
  remove();
  await a.stop();
  const b = make();
  b.setPublisher({ async publish(e) { seen.push(e.id); return { accepted: false, duplicate: true }; } });
  await b.syncNow();
  await until(() => b.status()[0].pendingEvents === 0);
  assert.equal(seen.at(-1), "pa-mail:main:retry@test");
  b.setPublisher({ async publish() { return { accepted: false, duplicate: false }; } });
  f.imap.add("INBOX", { raw: message({ id: "expiry@test" }) });
  await b.syncNow();
  assert.equal(b.status()[0].pendingEvents, 1);
  now += 15 * 86_400_000;
  await until(() => b.status()[0].pendingEvents === 0);
  assert.equal(b.search({}).length, 3);
});

test("禁用账号与配置数据变化状态保留本地查询", async t => {
  const f = await setup(t, { idle: false });
  const s = f.create();
  f.imap.add("INBOX", { raw: message({ subject: "本地记录" }) });
  await s.syncNow();
  f.config([account(f.imap.port, f.smtp.port, { enabled: false })]);
  await until(() => s.status()[0].state === "disabled");
  assert.equal(s.search({ text: "本地" }).length, 1);
  assert.equal((await s.checkAccount("main")).smtp.ok, false);
});
