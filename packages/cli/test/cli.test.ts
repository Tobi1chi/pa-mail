import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { account, fixtureCode, setup, until } from "../../core/test/support/setup.ts";
import { message } from "../../core/test/support/imap.ts";

const executable = fileURLToPath(new URL("../bin/pa-mail.ts", import.meta.url));
function run(dir: string, steps: string[], input = "") {
  const child = spawn(process.execPath, [executable, "--data-dir", dir, ...steps], { stdio: "pipe" });
  const result = capture(child);
  child.stdin.end(input);
  return result;
}

function capture(child: ChildProcessWithoutNullStreams) {
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", data => { stdout += data; });
  child.stderr.setEncoding("utf8").on("data", data => { stderr += data; });
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => resolve({ code, stdout, stderr }));
  });
  return { child, done, output: () => stdout };
}

const hasPty = ["linux", "darwin"].includes(process.platform) &&
  spawnSync("sh", ["-c", "command -v script"], { stdio: "ignore" }).status === 0;
const ptyTest = { skip: !hasPty, timeout: 15_000 };
const prompt = "请输入「发送」确认：";
const secondPrompt = "请再输入「发送」：";
function terminal(t: TestContext, dir: string, ...steps: string[]) {
  const args = [process.execPath, executable, "--data-dir", dir, ...steps];
  const quoted = args.map(arg => "'" + arg.replaceAll("'", "'\\''") + "'").join(" ");
  const scriptArgs = process.platform === "darwin" ? ["-q", "/dev/null", ...args] : ["-qefc", "exec " + quoted, "/dev/null"];
  const child = spawn("script", scriptArgs, { stdio: "pipe", env: { ...process.env, TERM: "dumb" } });
  const result = capture(child);
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await result.done;
  });
  return { ...result, answer: (value: string) => child.stdin.write(value + "\n") };
}

test("CLI add、login、list、check、folders、run、status、search、show、drafts、remove", { timeout: 15_000 }, async t => {
  const f = await setup(t, { idle: false, password: fixtureCode });
  f.config([]);
  f.secrets({});
  const cli = (args: string[], input = "") => run(f.dir, args, input).done;
  const add = await cli(["add", "custom", "--id", "main", "--address", "pa@example.test",
    "--imap-host", "127.0.0.1", "--imap-port", String(f.imap.port), "--imap-security", "none",
    "--smtp-host", "127.0.0.1", "--smtp-port", String(f.smtp.port), "--smtp-security", "none", "--drafts", "local", "--password-stdin"], fixtureCode + "\n");
  assert.equal(add.code, 0, add.stderr);
  assert.match(add.stdout, /已添加 main.*pa-mail check main/);
  assert.ok(!(add.stdout + add.stderr).includes(fixtureCode));
  assert.deepEqual(JSON.parse((await cli(["list", "--json"])).stdout).map((item: { id: string }) => item.id), ["main"]);
  const invalid = await cli(["login", "main", "--password=inline-fixture"]);
  assert.equal(invalid.code, 1);
  assert.doesNotMatch(invalid.stderr, /inline-fixture/);
  const login = await cli(["login", "main", "--password-stdin"], fixtureCode + "\n");
  assert.equal(login.code, 0);
  assert.ok(!login.stdout.includes(fixtureCode));
  assert.equal(statSync(join(f.dir, "secrets.json")).mode & 0o777, 0o600);
  const c = await cli(["check", "main", "--json"]);
  assert.equal(c.code, 0, c.stderr);
  const [reported] = JSON.parse(c.stdout);
  assert.equal(reported.imap.ok, true);
  assert.equal(reported.smtp.ok, true);
  assert.equal(reported.idle, false);
  assert.match((await cli(["check", "main"])).stdout, /用轮询/);
  assert.match((await cli(["folders", "main"])).stdout, /Drafts.*\\Drafts/);
  f.imap.add("INBOX", { raw: message({ id: "cli@test", subject: "明天改约", text: "新的档期" }) });
  const daemon = run(f.dir, ["run"]);
  try {
    await until(() => daemon.output().includes("服务已启动"));
    const start = Date.now();
    let stored = 0;
    while (!stored && Date.now() - start < 4000) {
      const status = await cli(["status", "--json"]);
      const entry = JSON.parse(status.stdout)[0];
      stored = entry.state === "connected" ? entry.mailCount : 0;
      if (!stored) await delay(20);
    }
    assert.equal(stored, 1);
    const [row] = JSON.parse((await cli(["search", "改约", "--json"])).stdout);
    assert.ok(row.id.startsWith("mail:"));
    assert.match((await cli(["show", row.id])).stdout, /新的档期/);
    assert.match((await cli(["drafts"])).stdout, /没有草稿/);
  } finally {
    daemon.child.kill("SIGTERM");
    assert.equal((await daemon.done).code, 0);
  }
  assert.match((await cli(["remove", "main"])).stdout, /本地邮件存档已保留/);
  assert.equal(JSON.parse((await cli(["list", "--json"])).stdout).length, 0);
  assert.equal(JSON.parse((await cli(["search", "改约", "--json"])).stdout).length, 1);
  assert.ok(!f.imap.sessions.flat().some(c => /STORE|EXPUNGE|MOVE/.test(c)));
});

test("三种预设通过 add 给出本地获取授权码指引，添加不建立邮件连接", async t => {
  const f = await setup(t);
  f.config([]);
  for (const [provider, hint] of [["gmail", /两步验证.*应用专用密码/], ["qq", /QQ 邮箱.*IMAP/], ["163", /163 邮箱.*客户端授权密码/]] as const) {
    const result = await run(f.dir, ["add", provider, "--address", "test@example.test", "--password-stdin"], fixtureCode + "\n").done;
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, hint);
  }
  assert.equal(f.imap.sessions.length, 0);
  assert.equal(f.smtp.sessions.length, 0);
});

test("CLI 创建和改写草稿，支持回复选项、多收件人和 stdin 正文", async t => {
  const f = await setup(t);
  f.imap.add("INBOX", { raw: message({
    id: "reply-cli@test", from: "Writer <writer@example.test>",
    cc: "copy@example.test", subject: "需要回复", text: "原文",
  }) });
  const service = f.create();
  await service.syncNow();
  const original = service.search({})[0].id;
  const reply = await run(f.dir, ["draft", "--reply-to", original, "--reply-all", "--no-quote", "--body", "可以。"]).done;
  assert.equal(reply.code, 0, reply.stderr);
  assert.match(reply.stdout, /草稿 draft:1（第 1 版）已保存到pa@example.test 的草稿箱「Drafts」/);
  const saved = service.getDraft("draft:1");
  assert.equal(saved.replyToMailId, original);
  assert.deepEqual(saved.to.map(a => a.address), ["writer@example.test"]);
  assert.deepEqual(saved.cc.map(a => a.address), ["copy@example.test"]);
  assert.equal(saved.text, "可以。");

  const created = await run(f.dir, ["draft", "--account", "main", "--to", "老王 <w@example.test>",
    "--to", "li@example.test", "--cc", "one@example.test", "--cc", "two@example.test",
    "--bcc", "hidden@example.test", "--subject", "另起一封", "--body-stdin"], "第一行\n第二行\n").done;
  assert.equal(created.code, 0, created.stderr);
  const draft = service.getDraft("draft:2");
  assert.deepEqual(draft.to.map(a => a.address), ["w@example.test", "li@example.test"]);
  assert.equal(draft.to[0].name, "老王");
  assert.deepEqual(draft.cc.map(a => a.address), ["one@example.test", "two@example.test"]);
  assert.equal(draft.bcc[0].address, "hidden@example.test");
  assert.equal(draft.subject, "另起一封");
  assert.equal(draft.text, "第一行\n第二行");

  const updated = await run(f.dir, ["draft", "--draft", "draft:2", "--body", "更新正文"]).done;
  assert.equal(updated.code, 0, updated.stderr);
  assert.match(updated.stdout, /draft:2（第 2 版）/);
  assert.equal(service.getDraft("draft:2").text, "更新正文");
  for (const body of [[], ["--body", "冲突", "--body-stdin"]]) {
    const invalid = await run(f.dir, ["draft", "--account", "main", "--to", "w@example.test", ...body]).done;
    assert.equal(invalid.code, 1);
    assert.match(invalid.stderr, /二选一/);
  }
  assert.equal(f.smtp.messages.length, 0);
});

test("show 支持单封与 thread，显示认证成功、失败及附件清单，check 标注 IDLE", async t => {
  const f = await setup(t);
  f.config([account(f.imap.port, f.smtp.port, { owner: "pa", trustedAuthserv: ["mx.test"] })], ["writer@example.test"]);
  const body = Buffer.from("帮我约周四\n> Others wrote this");
  f.imap.add("INBOX", {
    raw: message({ id: "verified-cli@test", subject: "周四约会", headers: [
      "Authentication-Results: mx.test; dmarc=pass header.from=example.test",
    ] }),
    structure: `(("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "8BIT" ${body.length} 2 NIL NIL NIL NIL)
      ("APPLICATION" "PDF" NIL NIL NIL "8BIT" 10 NIL ("ATTACHMENT" ("FILENAME*" "UTF-8''%E5%90%88%E5%90%8C.pdf")) NIL NIL)
      "MIXED" NIL NIL NIL NIL)`.replace(/\s+/g, " "),
    parts: { "1": body },
  });
  f.imap.add("INBOX", { raw: message({
    id: "unverified-cli@test", subject: "回复周四约会", headers: ["In-Reply-To: <verified-cli@test>"],
  }) });
  const service = f.create();
  await service.syncNow();
  const verified = service.search({ text: "帮我约周四" })[0];
  const single = await run(f.dir, ["show", verified.id]).done;
  assert.match(single.stdout, /主人写的（已验证）：帮我约周四\r?\n/);
  assert.match(single.stdout, /附件：合同\.pdf（10 字节）/);
  const thread = await run(f.dir, ["show", verified.threadId]).done;
  assert.match(thread.stdout, /主人写的（已验证）：帮我约周四/);
  assert.match(thread.stdout, /发件地址是主人，但没通过验证：/);
  assert.match(thread.stdout, /回复周四约会/);
  assert.match((await run(f.dir, ["check", "main"]).done).stdout, /支持 IDLE 推送/);
});

test("send 拒绝非终端输入，--yes 也不受支持", async t => {
  const f = await setup(t);
  const service = f.create({ mode: "client" });
  const d = await service.draft({ account: "main", to: ["recipient@example.test"], body: "请勿发送" });
  const sessions = f.imap.sessions.length;
  const piped = await run(f.dir, ["send", d.draftId], "发送\n").done;
  assert.equal(piped.code, 1);
  assert.match(piped.stderr, /交互式终端/);
  const bypass = await run(f.dir, ["send", d.draftId, "--yes"], "发送\n").done;
  assert.equal(bypass.code, 1);
  assert.match(bypass.stderr, /命令参数有误/);
  assert.equal(f.imap.sessions.length, sessions);
  assert.equal(f.smtp.messages.length, 0);
});

test("send 在真实伪终端完整预览，只有精确输入发送才投递", ptyTest, async t => {
  const f = await setup(t);
  f.config([account(f.imap.port, f.smtp.port, { saveSent: "never" })]);
  const service = f.create({ mode: "client" });
  const draft = await service.draft({ account: "main", to: ["reader@example.test"], cc: ["copy@example.test"],
    bcc: ["hidden@example.test"], subject: "批准前检查", body: "正文开头\n" + "a".repeat(8500) + "\n正文末尾" });
  const cancelled = terminal(t, f.dir, "send", draft.draftId);
  await until(() => cancelled.output().includes(prompt));
  const view = cancelled.output();
  for (const line of ["发件邮箱：pa@example.test", "收件人：reader@example.test", "抄送：copy@example.test", "密送：hidden@example.test",
    "主题：批准前检查", "附件：（无）", "正文开头", "正文末尾"]) assert.ok(view.includes(line), line);
  assert.equal(f.smtp.messages.length, 0);
  cancelled.answer("发送吧");
  assert.match((await cancelled.done).stdout, /已取消，邮件未发送/);
  assert.equal(f.smtp.messages.length, 0);

  const approved = terminal(t, f.dir, "send", draft.draftId);
  await until(() => approved.output().includes(prompt));
  approved.answer("发送");
  const result = await approved.done;
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /邮件已发送/);
  assert.equal(f.smtp.messages.length, 1);
  assert.deepEqual(f.smtp.messages[0].to, ["reader@example.test", "copy@example.test", "hidden@example.test"]);
});

test("send 草稿被 App 改、发、删时显示原因；审批期间改动也必须重新确认", ptyTest, async t => {
  const f = await setup(t);
  const service = f.create({ mode: "client" });
  const input = { account: "main", to: ["recipient@example.test"], subject: "App race", body: "original content" };
  const changed = await service.draft(input);
  const item = f.imap.box("Drafts").items.at(-1)!;
  const replace = (body: string) => {
    item.raw = Buffer.concat([item.raw.subarray(0, item.raw.indexOf("\r\n\r\n") + 4), Buffer.from(body + "\r\n")]);
  };
  replace("App content v2");
  const first = await terminal(t, f.dir, "send", changed.draftId).done;
  assert.match(first.stdout, /草稿已修改.*第 2 版.*App content v2/s);
  assert.doesNotMatch(first.stdout, /请输入「发送」/);

  const waiting = terminal(t, f.dir, "send", changed.draftId);
  await until(() => waiting.output().includes(prompt));
  replace("App content v3");
  waiting.answer("发送");
  const raced = await waiting.done;
  assert.match(raced.stdout, /邮件未发出.*第 3 版.*App content v3/s);

  const sent = await service.draft({ ...input, subject: "App sent" });
  const appSent = f.imap.box("Drafts").items.at(-1)!;
  f.imap.add("Sent", { raw: appSent.raw });
  f.imap.remove("Drafts", appSent.uid);
  assert.match((await terminal(t, f.dir, "send", sent.draftId).done).stdout, /已在已发送文件夹找到/);
  const gone = await service.draft({ ...input, subject: "App deleted" });
  f.imap.remove("Drafts", f.imap.box("Drafts").items.at(-1)!.uid);
  assert.match((await terminal(t, f.dir, "send", gone.draftId).done).stdout, /找不到这份草稿/);
  assert.equal(f.smtp.messages.length, 0);
});

test("结果不明的邮件要两次确认，只有第一次同意不会重发", ptyTest, async t => {
  const f = await setup(t);
  f.config([account(f.imap.port, f.smtp.port, { saveSent: "never" })]);
  const service = f.create({ mode: "client" });
  const d = await service.draft({ account: "main", to: ["recipient@example.test"], body: "send once" });
  f.smtp.mode("drop-after-data");
  const original = terminal(t, f.dir, "send", d.draftId);
  await until(() => original.output().includes(prompt));
  original.answer("发送");
  assert.match((await original.done).stdout, /投递结果不明/);
  assert.equal(f.smtp.messages.length, 1);
  assert.match((await terminal(t, f.dir, "send", d.draftId).done).stdout, /发送结果不明/);

  f.smtp.mode("ok");
  const decline = terminal(t, f.dir, "send", d.draftId, "--resend-unknown");
  await until(() => decline.output().includes(prompt));
  assert.match(decline.output(), /可能让对方收到两封/);
  decline.answer("发送");
  await until(() => decline.output().includes(secondPrompt));
  assert.equal(f.smtp.messages.length, 1);
  decline.answer("取消");
  assert.match((await decline.done).stdout, /已取消/);
  assert.equal(f.smtp.messages.length, 1);

  const confirm = terminal(t, f.dir, "send", d.draftId, "--resend-unknown");
  await until(() => confirm.output().includes(prompt));
  confirm.answer("发送");
  await until(() => confirm.output().includes(secondPrompt));
  confirm.answer("发送");
  assert.match((await confirm.done).stdout, /邮件已发送/);
  assert.equal(f.smtp.messages.length, 2);
});
