import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ROOT, PASS, grepDir, mail, sleep, until } from './helpers.mjs'
import { FakeImap } from './fake-imap.mjs'
import { FakeSmtp } from './fake-smtp.mjs'
const BIN = join(ROOT, 'packages/cli', JSON.parse(readFileSync(join(ROOT, 'packages/cli/package.json'))).bin['pa-mail'])
const run = (args, input) => new Promise(r => { const c = spawn(process.execPath, [BIN, ...args], { stdio: ['pipe', 'pipe', 'pipe'] }); let out = '', err = ''; c.stdout.on('data', d => out += d); c.stderr.on('data', d => err += d); if (input !== undefined) c.stdin.end(input); else c.stdin.end(); const k = setTimeout(() => c.kill(), 20000); c.on('exit', code => { clearTimeout(k); r({ code, out, err }) }) })
const help = await run(['add', '--help']); console.log(help.out || help.err)
test('C01 加账号、检查、状态、收信、查询、移除', { timeout: 90000 }, async t => {
  const imap = await new FakeImap().listen(), smtp = await new FakeSmtp().listen(); t.after(async () => { await imap.close(); await smtp.close() })
  const d = join(mkdtempSync(join(tmpdir(), 'pam-cli-')), 'pa-mail')
  const a = await run(['add', 'custom', '--data-dir', d, '--id', 'a1', '--owner', 'user', '--address', 'me@test.local', '--imap-host', '127.0.0.1', '--imap-port', String(imap.port), '--imap-security', 'none', '--smtp-host', '127.0.0.1', '--smtp-port', String(smtp.port), '--smtp-security', 'none', '--password-stdin'], PASS + '\n')
  assert.equal(a.code, 0, a.out + a.err); assert.ok(!(a.out + a.err).includes(PASS)); assert.equal(statSync(join(d, 'secrets.json')).mode & 0o777, 0o600); assert.equal(statSync(d).mode & 0o777, 0o700)
  const l = JSON.parse((await run(['list', '--json', '--data-dir', d])).out); assert.ok(JSON.stringify(l).includes('a1') && !JSON.stringify(l).includes(PASS))
  const c = await run(['check', 'a1', '--data-dir', d]); assert.equal(c.code, 0, c.out + c.err); imap.users['me@test.local'] = 'x'; const c2 = await run(['check', 'a1', '--data-dir', d]); assert.notEqual(c2.code, 0); assert.ok(!(c2.out + c2.err).includes(PASS)); imap.users['me@test.local'] = PASS
  imap.deliver('INBOX', mail({ subject: '周五改约' })); const p = spawn(process.execPath, [BIN, 'run', '--data-dir', d], { stdio: 'ignore' }); t.after(() => p.kill('SIGKILL'))
  await until(async () => (await run(['search', '改约', '--json', '--data-dir', d])).out.includes('周五改约'), 15000)
  const s = await run(['status', '--data-dir', d]); assert.ok(s.out.includes('a1'), s.out + s.err); console.log(s.out)
  const sj = JSON.parse((await run(['status', '--json', '--data-dir', d])).out); console.log(JSON.stringify(sj)); assert.ok(JSON.stringify(sj).includes('connected'), '别的进程在收时 status 应显示真实连接状态')
  const id = JSON.parse((await run(['search', '改约', '--json', '--data-dir', d])).out); const mid = (Array.isArray(id) ? id : id.results)[0].id; const sh = await run(['show', mid, '--data-dir', d]); assert.ok(sh.out.includes('周五改约'))
  const t0 = Date.now(); p.kill('SIGTERM'); await new Promise(r => p.on('exit', r)); assert.ok(Date.now() - t0 < 6000)
  const before = imap.box('INBOX').msgs.length; const rm = await run(['remove', 'a1', '--data-dir', d]); assert.equal(rm.code, 0, rm.out + rm.err); assert.equal(imap.box('INBOX').msgs.length, before); assert.ok(!readFileSync(join(d, 'secrets.json'), 'utf8').includes(PASS))
})
test('C02 命令行明文密码不接受；未知命令报错', async () => { const d = join(mkdtempSync(join(tmpdir(), 'pam-cli-')), 'pa-mail'); const r = await run(['add', 'qq', '--address', 'x@qq.com', '--password', 'zzz', '--data-dir', d]); assert.notEqual(r.code, 0); const u = await run(['nope']); assert.notEqual(u.code, 0) })
test('C03 send 非 TTY 拒绝；TTY 里输入“发送”才发；draft/show', { timeout: 90000 }, async t => {
  const imap = await new FakeImap().listen(), smtp = await new FakeSmtp().listen(); t.after(async () => { await imap.close(); await smtp.close() })
  const d = join(mkdtempSync(join(tmpdir(), 'pam-cli-')), 'pa-mail')
  await run(['add', 'custom', '--data-dir', d, '--id', 'a1', '--address', 'me@test.local', '--imap-host', '127.0.0.1', '--imap-port', String(imap.port), '--imap-security', 'none', '--smtp-host', '127.0.0.1', '--smtp-port', String(smtp.port), '--smtp-security', 'none', '--password-stdin'], PASS + '\n')
  const r = await run(['draft', '--account', 'a1', '--to', 'wang@x.test', '--subject', '改约', '--body', '周四三点', '--data-dir', d]); assert.equal(r.code, 0, r.out + r.err); const id = /draft:\d+/.exec(r.out)[0]; assert.equal(imap.box('Drafts').msgs.length, 1)
  const s = await run(['send', id, '--data-dir', d], '发送\n'); assert.notEqual(s.code, 0); assert.equal(smtp.sessions, 0)
  const tty = input => new Promise(res => { const py = `import pty,os,sys,time,select\npid,fd=pty.fork()\nif pid==0:\n os.execv(sys.argv[1],sys.argv[1:])\nbuf=b''\nsent=False\nend=time.time()+20\nwhile time.time()<end:\n r,_,_=select.select([fd],[],[],0.3)\n if r:\n  try:\n   x=os.read(fd,65536)\n  except OSError: break\n  if not x: break\n  buf+=x\n if not sent and len(buf)>120 and not r:\n  os.write(fd,${JSON.stringify(input)}.encode()); sent=True\nsys.stdout.buffer.write(buf)`; const c = spawn('python3', ['-c', py, process.execPath, BIN, 'send', id, '--data-dir', d]); let o = ''; c.stdout.on('data', x => o += x); c.stderr.on('data', x => o += x); c.on('exit', () => res(o)) })
  const no = await tty('算了\r'); assert.equal(smtp.messages.length, 0, no); assert.ok(no.includes('wang@x.test') && no.includes('周四三点') && no.includes('改约'), no)
  const yes = await tty('发送\r'); assert.equal(smtp.messages.length, 1, yes); console.log(yes)
})
