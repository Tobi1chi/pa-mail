import { test } from "node:test";
import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { tryLease } from "../src/store.ts";
import { account, fixtureCode, setup, until } from "./support/setup.ts";
import { message } from "./support/imap.ts";

test("回填保存基线、中途断线逐封提交，重启只提醒基线以后到达的信", async t => {
  const f = await setup(t);
  f.imap.add("INBOX", { raw: message({ id: "old-one@test", text: "回填一" }) });
  f.imap.add("INBOX", { raw: message({ id: "old-two@test", text: "回填二" }) });
  f.imap.add("INBOX", { raw: message({ id: "out-of-range@test" }), date: new Date(Date.now() - 40 * 86_400_000) });
  f.imap.dropOnFetch(2, "1");
  const a = f.create({ timing: { reconnectMinMs: 60_000, reconnectMaxMs: 60_000, pollMs: 60_000 } });
  await a.start();
  await until(() => a.status()[0].state === "reconnecting");
  assert.deepEqual(a.search({}).map(row => row.excerpt), ["回填一"]);
  const db = new DatabaseSync(join(f.dir, "mail.sqlite"), { readOnly: true });
  assert.deepEqual({ ...db.prepare("SELECT last_uid,baseline FROM cursors WHERE path='INBOX'").get() }, { last_uid: 1, baseline: 4 });
  db.close();
  await a.stop();
  f.imap.add("INBOX", { raw: message({ id: "new@test", text: "新信改约" }) });
  const b = f.create({ timing: { pollMs: 60_000 } });
  b.setPublisher({ async publish(e) { f.events.push(e); return { accepted: true, duplicate: false }; } });
  await b.syncNow();
  await until(() => f.events.length === 1);
  assert.deepEqual(b.search({}).map(row => row.excerpt).sort(), ["回填一", "回填二", "新信改约"].sort());
  assert.equal(f.events[0].id, "pa-mail:main:new@test");
  assert.equal(b.search({ text: "改约" }).length, 1);
  assert.equal(f.imap.box("INBOX").items.some(item => item.flags.has("\\Seen")), false);
  assert.ok(f.imap.sessions.flat().some(cmd => cmd.startsWith("EXAMINE INBOX")));
  assert.ok(f.imap.sessions.flat().some(cmd => cmd.includes("BODY.PEEK[1]<0.")));
  assert.ok(!f.imap.sessions.flat().some(cmd => /\b(?:STORE|EXPUNGE|MOVE)\b|^SELECT INBOX/i.test(cmd)));
});

test("IDLE 重复推送只存一次，漏推由主动轮询补齐，已发送总是静默", async t => {
  const f = await setup(t, { id: true });
  const s = f.create();
  s.setPublisher({ async publish(e) { f.events.push(e); return { accepted: true, duplicate: false }; } });
  await s.syncNow();
  await until(() => f.imap.sessions.flat().includes("IDLE"));
  f.imap.add("INBOX", { raw: message({ id: "push@test", text: "实时通知" }) });
  f.imap.notify("INBOX", 5);
  await until(() => f.events.length === 1);
  f.imap.add("INBOX", { raw: message({ id: "miss@test", text: "主动查询" }) }, false);
  f.imap.add("Sent", { raw: message({ id: "sent@test", text: "已发送" }) }, false);
  await until(() => s.search({ folder: "sent" }).length === 1 && f.events.length === 2);
  assert.equal(s.status()[0].mailCount, 3);
  assert.equal(s.status()[0].mode, "idle");
  assert.ok(f.imap.sessions[0].some(cmd => cmd.startsWith("ID ")));
  assert.ok(f.imap.sessions[0].some(cmd => cmd === "EXAMINE Sent"));
});

test("无 IDLE 用轮询，自动重连并续收；可关闭 IMAP ID 与已发送同步", async t => {
  const f = await setup(t, { idle: false, id: true });
  f.config([account(f.imap.port, f.smtp.port, { clientId: false, syncSent: false })]);
  const s = f.create();
  await s.syncNow();
  assert.equal(s.status()[0].mode, "poll");
  f.imap.add("INBOX", { raw: message({ id: "poll@test" }) });
  await until(() => s.status()[0].mailCount === 1);
  f.imap.drop();
  f.imap.add("INBOX", { raw: message({ id: "reconnect@test" }) });
  await until(() => s.status()[0].mailCount === 2);
  assert.ok(f.imap.sessions.length >= 2);
  assert.ok(f.imap.sessions.flat().every(cmd => !/^ID\b|^EXAMINE Sent/.test(cmd)));
});

test("UIDVALIDITY 重置按时间对齐，并按指纹还原无 Message-ID 的旧信位置", async t => {
  const f = await setup(t, { idle: false });
  let clock = Date.now();
  const a = message({ id: "existing@test", date: new Date(clock), subject: "已有" });
  const b = message({ date: new Date(clock), subject: "没有 ID" });
  f.imap.add("INBOX", { raw: a, date: new Date(clock) });
  f.imap.add("INBOX", { raw: b, date: new Date(clock) });
  const s = f.create({ now: () => clock, timing: { pollMs: 60_000 } });
  s.setPublisher({ async publish(e) { f.events.push(e); return { accepted: true, duplicate: false }; } });
  await s.syncNow();
  const oldIds = s.search({}).map(m => m.id).sort();
  f.imap.reset("INBOX", 72);
  const day = 86_400_000;
  f.imap.add("INBOX", { uid: 21, raw: b, date: new Date(clock) });
  f.imap.add("INBOX", { raw: a, date: new Date(clock) });
  f.imap.add("INBOX", { raw: message({ subject: "静默存档", date: new Date(clock - day) }), date: new Date(clock - day) });
  f.imap.add("INBOX", { raw: message({ subject: "时间靠近", date: new Date(clock - 9 * 60_000) }), date: new Date(clock - 9 * 60_000) });
  clock += 60_000;
  f.imap.drop();
  await until(() => s.search({}).length === 4 && f.events.length === 1);
  assert.equal(f.events[0].id, "pa-mail:main:uid-72-24");
  assert.deepEqual(s.search({}).filter(m => ["已有", "没有 ID"].includes(m.subject)).map(m => m.id).sort(), oldIds);
  assert.equal(s.read({ id: oldIds[0] }).messages.length, 1);
});

test("可疑登录等复试，临时故障隔离，配置更新即重试，每轮登录失效只发一次", async t => {
  const f = await setup(t);
  const good = await setup(t, { idle: false });
  f.config([account(f.imap.port, f.smtp.port), account(good.imap.port, good.smtp.port, { id: "good" }),
    account(good.imap.port, good.smtp.port, { id: "bad-config", address: "wrong" })]);
  f.secrets({ main: fixtureCode, good: fixtureCode });
  f.imap.setAuth("temporary");
  const s = f.create();
  s.setPublisher({ async publish(e) { f.events.push(e); return { accepted: true, duplicate: false }; } });
  await s.start();
  await until(() => f.imap.sessions.length >= 3 && s.status()[1].state === "connected");
  assert.equal(s.status()[0].state, "reconnecting");
  assert.match(s.status()[2].detail ?? "", /address.*授权码/);
  assert.equal(f.events.length, 0);
  f.imap.setAuth("frequent");
  const count = f.imap.sessions.length;
  await until(() => f.imap.sessions.length >= count + 2);
  assert.equal(f.events.length, 0);
  f.imap.setAuth("reject");
  await until(() => s.status()[0].detail?.includes("复试") === true);
  assert.notEqual(s.status()[0].state, "needs-login");
  await until(() => s.status()[0].state === "needs-login" && f.events.length === 1);
  const first = f.events[0];
  assert.equal(first.kind, "mail.account");
  assert.equal(first.asked, true);
  assert.equal(first.trust, "system");
  assert.match(first.summary, /pa@example\.test.*pa-mail login main/);
  const retryCount = f.imap.sessions.length;
  await until(() => f.imap.sessions.length > retryCount);
  assert.equal(f.events.length, 1);
  f.imap.setAuth("ok");
  f.secrets({ main: "changed-local-fixture", good: fixtureCode });
  await until(() => s.status()[0].state === "connected");
  f.imap.setAuth("reject");
  f.imap.drop();
  await until(() => f.events.length === 2);
  assert.notEqual(f.events[0].id, f.events[1].id);
  assert.equal(s.status()[1].state, "connected");
  assert.ok(!JSON.stringify(s.status()).includes(fixtureCode));
});

test("只有持有 SQLite 租约的 daemon 收信，standby 仍可查询并可自动接管", { timeout: 8_000 }, async t => {
  const f = await setup(t, { idle: false });
  const a = f.create(), b = f.create(), c = f.create({ mode: "client" });
  await a.syncNow();
  await b.start();
  await c.start();
  assert.equal(b.status()[0].state, "connected");
  assert.equal(c.status()[0].state, "connected");
  assert.equal(f.imap.sessions.length, 1);
  f.imap.add("INBOX", { raw: message({ subject: "并发查询", id: "lock@test" }) });
  await a.syncNow();
  assert.equal(b.search({ text: "并发" }).length, 1);
  assert.equal(c.search({ text: "并发" }).length, 1);
  for (const name of ["config.json", "secrets.json", "mail.sqlite", "mail.sqlite-wal", "mail.sqlite-shm", "sync.lock.sqlite"])
    assert.equal(statSync(join(f.dir, name)).mode & 0o777, 0o600);
  for (const path of [f.dir, join(f.dir, "attachments")]) assert.equal(statSync(path).mode & 0o777, 0o700);
  await a.stop();
  await until(() => b.status()[0].state === "connected", "等待接管", 6_000);
  assert.equal(b.search({}).length, 1);
  await a.stop();
});

test("备用 daemon 没有主进程账号状态时显示 standby", async t => {
  const f = await setup(t);
  const lock = tryLease(f.dir)!;
  const standby = f.create();
  try {
    await standby.start();
    assert.equal(standby.status()[0].state, "standby");
    assert.equal(f.imap.sessions.length, 0);
  } finally { lock.close(); }
});

test("备用 daemon 只补投超过两个 outbox 周期的邮件，主进程实时投递", async t => {
  const f = await setup(t, { idle: false });
  let clock = Date.now();
  const interval = 60;
  const options = { now: () => clock, timing: { outboxRetryMs: interval, pollMs: 60_000 } };
  const writer = f.create(options), standby = f.create(options);
  await writer.syncNow();
  await standby.start();
  assert.equal(standby.status()[0].mode, "poll");
  assert.equal(f.imap.sessions.length, 1);
  const recovered: string[] = [];
  standby.setPublisher({ async publish(event) {
    recovered.push(event.id);
    return { accepted: false, duplicate: true };
  } });
  f.imap.add("INBOX", { raw: message({ id: "recover@test" }) });
  await writer.syncNow();
  assert.equal(standby.status()[0].pendingEvents, 1);
  clock += 2 * interval;
  await delay(2 * interval);
  assert.equal(recovered.length, 0);
  clock++;
  await until(() => standby.status()[0].pendingEvents === 0);
  assert.deepEqual(recovered, ["pa-mail:main:recover@test"]);

  writer.setPublisher({ async publish(event) {
    f.events.push(event);
    return { accepted: true, duplicate: false };
  } });
  f.imap.add("INBOX", { raw: message({ id: "realtime@test" }) });
  await writer.syncNow();
  await until(() => f.events.length === 1);
  assert.equal(f.events[0].id, "pa-mail:main:realtime@test");
  assert.equal(recovered.length, 1);
});
