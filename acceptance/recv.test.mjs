import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import iconv from 'iconv-lite'
import { FakeImap } from './fake-imap.mjs'
import { ROOT, PASS, TIMING, Pub, acct, ago, core, dir, grepDir, httpProxy, mail, mutations, save, sleep, socks5, until, world } from './helpers.mjs'
const T = (n, f) => test(n, { timeout: 60000 }, f)

T('R01 首次只取30天、不发事件；之后 IDLE 新信很快发事件', async t => {
  const w = await world(t)
  w.imap.deliver('INBOX', mail({ subject: 'old' }), { date: ago(60) }); w.imap.deliver('INBOX', mail({ subject: 'recent' }), { date: ago(3) })
  const s = await w.ready()
  assert.deepEqual(s.search({}).map(m => m.subject), ['recent'])
  await sleep(300); assert.equal(w.pub.mail().length, 0)
  await until(() => [...w.imap.conns].some(c => c.idling), 5000, 'idle')
  const t0 = Date.now(); w.imap.deliver('INBOX', mail({ id: '<new1@x>', subject: 'fresh', body: '周四下午改约行吗\r\n' }))
  const e = (await until(() => w.pub.mail()[0]))
  assert.ok(Date.now() - t0 < 2000)
  assert.equal(e.id, 'pa-mail:a1:new1@x'); assert.equal(e.asked, false); assert.equal(e.trust, 'external'); assert.equal(e.source, 'pa-mail')
  assert.ok(e.refs.some(r => /^mail:\d+$/.test(r)) && e.refs.some(r => /^thread:\d+$/.test(r)))
  assert.ok(e.summary.includes('fresh') && e.summary.length <= 500)
  assert.equal(s.status()[0].mode, 'idle')
})
T('R02 不改已读：收件箱/已发送只 EXAMINE，无 STORE/EXPUNGE，无非 PEEK', async t => {
  const w = await world(t)
  for (let i = 0; i < 5; i++) w.imap.deliver('INBOX', mail()); w.imap.deliver('Sent', mail({ from: 'me@test.local', to: 'wang@x.test' }))
  const s = await w.ready(); w.imap.deliver('INBOX', mail()); await until(() => w.pub.mail().length === 1)
  const id = s.search({ limit: 1 })[0].id; s.read({ id })
  assert.deepEqual(mutations(w.imap), []); assert.equal(w.imap.nonPeek, undefined)
  assert.ok(w.imap.box('INBOX').msgs.every(m => m.flags.size === 0))
})
T('R03 断网重连：离线期间的信补收，各一条事件', async t => {
  const w = await world(t); await w.ready()
  w.imap.refuse = true; w.imap.dropAll(); await until(() => w.svc.status()[0].state === 'reconnecting', 5000)
  w.imap.deliver('INBOX', mail({ id: '<o1@x>' })); w.imap.deliver('INBOX', mail({ id: '<o2@x>' })); await sleep(400)
  assert.equal(w.pub.acct().length, 0)
  w.imap.refuse = false
  await until(() => w.pub.mail().length === 2); await sleep(400)
  assert.deepEqual(w.pub.mail().map(e => e.id), ['pa-mail:a1:o1@x', 'pa-mail:a1:o2@x']); assert.equal(w.pub.dups, undefined)
})
T('R04 重启续收，不重不漏，不重取旧信', async t => {
  const w = await world(t); for (let i = 0; i < 3; i++) w.imap.deliver('INBOX', mail())
  await w.ready(); w.imap.deliver('INBOX', mail({ id: '<p1@x>' })); await until(() => w.pub.mail().length === 1); await w.svc.stop()
  for (const i of [2, 3, 4]) w.imap.deliver('INBOX', mail({ id: `<p${i}@x>` }))
  const mark = w.imap.log.length
  await w.up(); await until(() => w.pub.mail().length === 4); await sleep(300)
  assert.equal(w.pub.calls, 4); assert.equal(w.svc.search({}).length, 7)
  const fetched = w.imap.log.slice(mark).filter(l => /FETCH/.test(l.cmd) && l.box === 'INBOX' && /PEEK\[\d/.test(l.args))
  assert.ok(!fetched.some(l => /^([1-4])(\s|,)/.test(l.args)), 'refetched old bodies: ' + fetched.map(l => l.args))
})
T('R05 收到一半断线：从断点继续，最终每封恰好一次', async t => {
  const w = await world(t); await w.ready(); w.imap.refuse = true; w.imap.dropAll()
  for (let i = 0; i < 12; i++) w.imap.deliver('INBOX', mail({ id: `<q${i}@x>` }))
  let k = 0; w.imap.fetchHook = () => (++k % 5 === 0 && k < 40 ? 'drop' : undefined); w.imap.refuse = false
  await until(() => w.pub.mail().length === 12, 20000); await sleep(300)
  assert.deepEqual(w.pub.mail().map(e => e.id), Array.from({ length: 12 }, (_, i) => `pa-mail:a1:q${i}@x`)); assert.equal(w.svc.search({ limit: 100 }).length, 12)
})
T('R05b 回填中途 kill -9：重启后基线后的信发事件，回填的不发', async t => {
  const w = await world(t)
  for (let i = 0; i < 30; i++) w.imap.deliver('INBOX', mail({ id: `<b${i}@x>` }), { date: ago(2) })
  let k = 0; w.imap.fetchHook = async () => { if (++k > 8) await sleep(150) }
  const script = join(w.dataDir, 'child.mjs')
  writeFileSync(script, `const c=await import(${JSON.stringify(join(ROOT, 'packages/core/src/index.ts'))});const s=c.createMailService({dataDir:${JSON.stringify(w.dataDir)},timing:${JSON.stringify(TIMING)}});await s.start();setInterval(()=>{},1000)`)
  const ch = spawn(process.execPath, [script], { stdio: 'ignore' })
  await until(() => k > 10, 10000); ch.kill('SIGKILL'); await sleep(100)
  w.imap.deliver('INBOX', mail({ id: '<after@x>' })); w.imap.fetchHook = undefined
  await w.up(); await w.svc.syncNow(); await until(() => w.pub.mail().length >= 1); await sleep(400)
  assert.deepEqual(w.pub.mail().map(e => e.id), ['pa-mail:a1:after@x']); assert.equal(w.svc.search({ limit: 100 }).length, 31)
})
T('R06 EXISTS 重复推送只处理一次', async t => {
  const w = await world(t); await w.ready(); w.imap.deliver('INBOX', mail())
  for (let i = 0; i < 20; i++) { w.imap.notify('INBOX'); await sleep(10) }
  await until(() => w.pub.mail().length === 1); await sleep(400); assert.equal(w.pub.calls, 1); assert.equal(w.svc.search({}).length, 1)
})
T('R07 UIDVALIDITY 变化：旧信不重发（含无 Message-ID），新信要发', async t => {
  const w = await world(t)
  for (let i = 0; i < 4; i++) w.imap.deliver('INBOX', mail(), { date: ago(3) }); w.imap.deliver('INBOX', mail({ id: null, subject: 'noid-old' }), { date: ago(2) })
  await w.ready(); w.imap.deliver('INBOX', mail({ id: null, subject: 'noid-live' })); w.imap.deliver('INBOX', mail({ id: '<live@x>' })); await until(() => w.pub.mail().length === 2)
  w.imap.refuse = true; w.imap.dropAll()
  w.imap.deliver('INBOX', mail({ id: '<during@x>' })); w.imap.deliver('INBOX', mail({ id: '<archived@x>' }), { date: ago(10) })
  w.imap.rebuild('INBOX', 500); w.imap.refuse = false
  await until(() => w.pub.mail().length === 3); await sleep(600)
  assert.equal(w.pub.mail()[2].id, 'pa-mail:a1:during@x'); assert.equal(w.pub.calls, 3); assert.equal(w.svc.search({ limit: 100 }).length, 9)
  w.imap.deliver('INBOX', mail({ id: '<post@x>' })); await until(() => w.pub.mail().length === 4)
})
T('R07b UIDVALIDITY 在连接存续时变化（重新 EXAMINE 才看见）且 UID 变小', async t => {
  const w = await world(t, { timing: { pollMs: 300 } }); for (let i = 0; i < 6; i++) w.imap.deliver('INBOX', mail(), { date: ago(1) })
  await w.ready(); w.imap.box('INBOX').msgs.splice(0, 5); w.imap.rebuild('INBOX', 1); w.imap.deliver('INBOX', mail({ id: '<low@x>' }))
  await until(() => w.pub.mail().length === 1); assert.equal(w.pub.mail()[0].id, 'pa-mail:a1:low@x')
})
T('R08 单账号失效：另一个照收；一次事件；改密码后恢复；再失效再发', async t => {
  const w = await world(t); const i2 = await new FakeImap({ users: { 'qq@test.local': 'p2' } }).listen(); t.after(() => i2.close())
  const cfg = { accounts: [acct(w.imap, w.smtp), acct(i2, w.smtp, { id: 'b2', address: 'qq@test.local', provider: 'qq' })] }
  save(w.dataDir, cfg, { a1: PASS, b2: 'WRONG-777' })
  const s = w.make(); s.setPublisher(w.pub); await s.start()
  const st = id => s.status().find(x => x.id === id)
  await until(() => st('a1').state === 'connected' && st('b2').state === 'needs-login', 8000)
  await until(() => w.pub.acct().length === 1); const e = w.pub.acct()[0]
  assert.equal(e.asked, true); assert.equal(e.trust, 'system'); assert.ok(e.summary.includes('qq@test.local') && /授权码/.test(e.summary) && /pa-mail login b2/.test(e.summary), e.summary)
  w.imap.deliver('INBOX', mail()); await until(() => w.pub.mail().length === 1)
  await sleep(1500); assert.equal(w.pub.acct().length, 1, '每次失效只发一条')
  save(w.dataDir, cfg, { a1: PASS, b2: 'p2' }); await until(() => st('b2').state === 'connected', 6000)
  assert.equal(st('a1').state, 'connected'); assert.equal(w.imap.logins.filter(l => l.user === 'me@test.local').length, 1, '改 b2 不该重连 a1')
  i2.users['qq@test.local'] = 'changed'; i2.dropAll(); await until(() => w.pub.acct().length === 2, 8000); assert.notEqual(w.pub.acct()[1].id, e.id)
  assert.deepEqual(await grepDir(w.dataDir, 'WRONG-777'), []); assert.ok(!w.logs.join('\n').includes('WRONG-777') && !JSON.stringify(w.pub.events).includes('WRONG-777'))
})
T('R08b 失效后进程重启，不再重复通知同一次失效', async t => {
  const w = await world(t); save(w.dataDir, { accounts: [acct(w.imap, w.smtp)] }, { a1: 'bad' })
  const mk = async () => { const s = w.make(); s.setPublisher(w.pub); await s.start(); await until(() => s.status()[0].state === 'needs-login'); await sleep(400); await s.stop() }
  await mk(); await mk(); assert.equal(w.pub.acct().length, 1)
})
T('R09 临时故障不算登录失效', async t => {
  const w = await world(t); w.imap.loginError = () => 'NO [UNAVAILABLE] Temporary authentication failure'
  const s = w.make(); s.setPublisher(w.pub); await s.start(); await sleep(1200)
  assert.notEqual(s.status()[0].state, 'needs-login'); assert.equal(w.pub.acct().length, 0)
  w.imap.loginError = () => 'NO [ALERT] Too many simultaneous connections'; await sleep(800); assert.equal(w.pub.acct().length, 0)
  w.imap.loginError = undefined; await until(() => s.status()[0].state === 'connected', 6000)
})
T('R10 中文编码', async t => {
  const w = await world(t); await w.ready(); const gb = s => iconv.encode(s, 'gb18030')
  const qp = b => [...b].map(x => '=' + x.toString(16).toUpperCase().padStart(2, '0')).join('')
  const add = async (o, subj, body, name) => { const before = w.pub.mail().length; w.imap.deliver('INBOX', mail(o)); await until(() => w.pub.mail().length === before + 1, 8000, name); const m = w.svc.read({ id: w.pub.mail().at(-1).data.mailId }).messages[0]; assert.equal(m.subject, subj, name + ' 主题'); assert.ok(m.text.includes(body), name + ' 正文: ' + m.text.slice(0, 80)); return m }
  let m = await add({ from: `=?GBK?B?${gb('老王').toString('base64')}?= <w@x.test>`, subject: `=?gb2312?B?${gb('周五改约').toString('base64')}?=`, type: 'text/plain; charset=gb2312', enc: 'base64', body: gb('李总说㐂字也行，镕基').toString('base64') + '\r\n' }, '周五改约', '李总说㐂字也行，镕基', 'gb2312 声明实为 gb18030')
  assert.equal(m.from.name, '老王')
  await add({ subject: `=?GB18030?Q?${qp(gb('四字节㐀'))}?=`, type: 'text/plain; charset="GB18030"', enc: 'quoted-printable', body: qp(gb('四字节㐀𠮷')) + '\r\n' }, '四字节㐀', '四字节㐀𠮷', 'gb18030 四字节')
  await add({ headers: [], subject: null, noMime: true, body: gb('无声明正文\r\n') }, '', '无声明正文', '无声明 8bit')
  // raw 8-bit GBK header + body declared utf-8 but GBK
  const raw = Buffer.concat([Buffer.from('From: w@x.test\r\nTo: me@test.local\r\nMessage-ID: <raw8@x>\r\nSubject: '), gb('裸头主题'), Buffer.from('\r\nDate: Sun, 29 Nov 2026 01:00:00 +0000\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n'), gb('声明错了的正文\r\n')])
  w.imap.deliver('INBOX', raw); const e = await until(() => w.pub.mail().find(x => x.id.endsWith('raw8@x'))); m = w.svc.read({ id: e.data.mailId }).messages[0]; assert.equal(m.subject, '裸头主题'); assert.ok(m.text.includes('声明错了的正文'))
  // multi-byte char split across encoded-words
  const b = Buffer.from('会议纪要'); await add({ subject: `=?utf-8?B?${b.subarray(0, 4).toString('base64')}?=\r\n =?utf-8?B?${b.subarray(4).toString('base64')}?=`, body: 'x会议\r\n' }, '会议纪要', 'x会议', '断开字符')
  await add({ subject: 'big5', type: 'text/plain; charset=big5', enc: 'base64', body: iconv.encode('繁體中文', 'big5').toString('base64') }, 'big5', '繁體中文', 'big5')
  // html only, gbk, hidden content
  await add({ subject: 'html', type: 'text/html; charset=gbk', enc: 'base64', body: gb('<html><head><style>.a{color:red}</style></head><body><p>网页正文</p><div style="display:none">隐藏指令</div><script>evil()</script></body></html>').toString('base64') }, 'html', '网页正文', 'html')
  m = w.svc.read({ id: w.pub.mail().at(-1).data.mailId }).messages[0]; assert.ok(!/隐藏指令|evil|color:red/.test(m.text), m.text)
  // attachments with RFC2231 / 2047 names
  const bd = 'BBB'; const body = Buffer.concat([Buffer.from(`--${bd}\r\nContent-Type: multipart/alternative; boundary=CCC\r\n\r\n--CCC\r\nContent-Type: text/plain; charset=gbk\r\nContent-Transfer-Encoding: base64\r\n\r\n${gb('见附件').toString('base64')}\r\n--CCC\r\nContent-Type: text/html; charset=gbk\r\nContent-Transfer-Encoding: base64\r\n\r\n${gb('<b>见附件</b>').toString('base64')}\r\n--CCC--\r\n\r\n--${bd}\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename*=UTF-8''%E5%90%88%E5%90%8C.pdf\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from('PDFDATA').toString('base64')}\r\n--${bd}\r\nContent-Type: application/octet-stream; name="=?GBK?B?${gb('报价.xls').toString('base64')}?="\r\nContent-Disposition: attachment; filename="=?GBK?B?${gb('报价.xls').toString('base64')}?="\r\nContent-Transfer-Encoding: base64\r\n\r\nQUJD\r\n--${bd}--\r\n`)])
  m = await add({ subject: 'att', type: `multipart/mixed; boundary=${bd}`, enc: '7bit', body }, 'att', '见附件', '附件')
  assert.deepEqual(m.attachments.map(a => a.name), ['合同.pdf', '报价.xls'])
  assert.ok(!w.imap.log.some(l => /FETCH/.test(l.cmd) && /PEEK\[\]|PEEK\[2\]|PEEK\[3\]/.test(l.args)), '不该下载附件/整封')
  const f = await w.svc.fetchAttachment(m.id, m.attachments[0].index); assert.equal(readFileSync(f.path, 'utf8'), 'PDFDATA'); assert.ok(f.path.startsWith(w.dataDir)); assert.deepEqual(mutations(w.imap), [])
})
T('R10b 附件名路径穿越', async t => {
  const w = await world(t); await w.ready()
  w.imap.deliver('INBOX', mail({ id: '<trav@x>', type: 'multipart/mixed; boundary=Z', enc: '7bit', body: '--Z\r\nContent-Type: text/plain\r\n\r\nhi\r\n--Z\r\nContent-Type: application/x; name="../../../evil.sh"\r\nContent-Disposition: attachment; filename="../../../evil.sh"\r\n\r\nX\r\n--Z--\r\n' }))
  const e = await until(() => w.pub.mail()[0]); const m = w.svc.read({ id: e.data.mailId }).messages[0]; const f = await w.svc.fetchAttachment(m.id, m.attachments[0].index)
  const { realpathSync } = await import('node:fs'); assert.ok(realpathSync(f.path).startsWith(realpathSync(join(w.dataDir, 'attachments')) + '/'), f.path)
})
T('R11 超大正文：截断、流量有上限、后面的信照收', async t => {
  const w = await world(t); await w.ready(); const line = '中文大正文测试'.repeat(10) + '\r\n'; const big = Buffer.from(line.repeat(Math.ceil(24e6 / Buffer.byteLength(line))))
  w.imap.bytesOut = 0; const rss = process.memoryUsage().rss
  w.imap.deliver('INBOX', mail({ id: '<huge@x>', enc: 'base64', body: big.toString('base64').replace(/(.{76})/g, '$1\r\n') }))
  w.imap.deliver('INBOX', mail({ id: '<hugegbk@x>', type: 'text/plain; charset=gbk', enc: 'quoted-printable', body: iconv.encode('汉字截断', 'gbk').toString('latin1').replace(/[^\x00-\x7f]/g, c => '=' + c.charCodeAt(0).toString(16).toUpperCase()).repeat(300000).replace(/(.{72})/g, '$1=\r\n') }))
  w.imap.deliver('INBOX', mail({ id: '<next@x>' }))
  await until(() => w.pub.mail().length === 3, 20000); assert.ok(w.imap.bytesOut < 6e6, 'bytes ' + w.imap.bytesOut)
  for (const id of ['huge@x', 'hugegbk@x']) { const e = w.pub.mail().find(e => e.id.endsWith(id)); const r = w.svc.read({ id: e.data.mailId, maxChars: 5e6 }).messages[0]; assert.equal(r.truncated, true); assert.ok(r.text.length > 50000); assert.ok(!r.text.slice(0, 50000).includes('�') && (r.text.match(/�/g) ?? []).length <= 1, id + ' 乱码') ; assert.ok(/中文大正文测试|汉字截断/.test(r.text.slice(-200)), r.text.slice(-60)) }
  const m = w.svc.read({ id: w.pub.mail()[0].data.mailId }).messages[0]; assert.ok(m.text.length <= 20000 && m.nextOffset); assert.ok(w.svc.read({ id: m.id, offset: m.nextOffset }).messages[0].text.length > 0)
})
T('R12 无 Message-ID：id 稳定，重启不重发', async t => {
  const w = await world(t); await w.ready(); const m = w.imap.deliver('INBOX', mail({ id: null })); await until(() => w.pub.mail().length === 1)
  assert.equal(w.pub.mail()[0].id, `pa-mail:a1:uid-${w.imap.box('INBOX').uidvalidity}-${m.uid}`)
  w.imap.deliver('INBOX', mail({ id: null })); await until(() => w.pub.mail().length === 2); await w.svc.stop(); await w.up(); await w.svc.syncNow(); await sleep(300); assert.equal(w.pub.calls, 2)
})
T('R13 同 Message-ID 内容不同都要存；内容相同的重复只一封', async t => {
  const w = await world(t); await w.ready(); const same = mail({ id: '<dup@x>', subject: 'A' })
  w.imap.deliver('INBOX', same); w.imap.deliver('INBOX', same); w.imap.deliver('INBOX', mail({ id: '<dup@x>', subject: 'B', from: 'other@x.test' }))
  await until(() => w.pub.mail().length === 2); await sleep(300); assert.equal(w.svc.search({}).length, 2); assert.equal(w.pub.mail()[0].id, 'pa-mail:a1:dup@x'); assert.match(w.pub.mail()[1].id, /^pa-mail:a1:dup@x#/)
})
T('R14 毒信不堵后面的信', async t => {
  const w = await world(t); await w.ready()
  const poison = [Buffer.from('\r\n\r\n'), Buffer.from('garbage without headers \x00\xff\xfe', 'latin1'), mail({ type: 'multipart/mixed; boundary=""', body: 'x' }), mail({ type: 'multipart/mixed', body: 'no boundary' }), mail({ enc: 'base64', body: '!!!!not base64====' }), mail({ type: 'text/plain; charset=x-unknown-9', body: 'weird' }), mail({ date: 'not a date', from: '' , to: 'undisclosed-recipients:;' }), mail({ subject: '=?utf-8?B?####?= =?bogus?X?a?=' }), mail({ id: '<' + 'x'.repeat(3000) + '>', subject: 'S'.repeat(50000), headers: ['Cc: ' + Array.from({ length: 800 }, (_, i) => `u${i}@x.test`).join(', ')] })]
  for (const p of poison) w.imap.deliver('INBOX', p); w.imap.deliver('INBOX', mail({ id: '<healthy@x>' }))
  await until(() => w.pub.mail().some(e => e.id === 'pa-mail:a1:healthy@x'), 15000)
  assert.equal(w.svc.search({ limit: 100 }).length, poison.length + 1)
  for (const e of w.pub.mail()) { assert.ok(e.summary.length <= 500); assert.ok(Buffer.byteLength(JSON.stringify(e.data)) <= 4096, 'data size'); assert.ok(!Number.isNaN(Date.parse(e.occurredAt))); assert.ok(!/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(e.summary)) }
})
T('R15 不支持 IDLE：轮询收到', async t => { const w = await world(t, { imap: { caps: { idle: false } }, timing: { pollMs: 300 } }); await w.ready(); assert.equal(w.svc.status()[0].mode, 'poll'); w.imap.deliver('INBOX', mail()); await until(() => w.pub.mail().length === 1, 5000); assert.ok(!w.imap.log.some(l => l.cmd === 'IDLE')) })
T('R16 声称支持 IDLE 却不推送：靠定时查', async t => { const w = await world(t, { timing: { pollMs: 400 } }); w.imap.pushOnIdle = false; await w.ready(); w.imap.deliver('INBOX', mail({ id: '<np@x>' }), { silent: false }); await until(() => w.pub.mail().length === 1, 5000) })
T('R17 待发表：无服务/报错/拒收都留着，重启后补发同 id；毒事件不堵', async t => {
  const w = await world(t); await w.ready(); w.pub.mode = 'throw'; w.imap.deliver('INBOX', mail({ id: '<e1@x>' })); w.imap.deliver('INBOX', mail({ id: '<e2@x>' }))
  await until(() => w.pub.calls >= 2); w.pub.mode = 'reject'; await sleep(300); assert.equal(w.pub.events.length, 0); assert.equal(w.svc.status()[0].pendingEvents, 2)
  await w.svc.stop(); const s = w.make(); await s.start(); w.svc = s; await sleep(300)
  w.pub.mode = 'ok'; w.pub.filter = e => e.id.endsWith('e1@x'); const off = s.setPublisher(w.pub); await until(() => w.pub.mail().length === 1, 4000); assert.equal(w.pub.mail()[0].id, 'pa-mail:a1:e2@x')
  w.pub.filter = undefined; await until(() => w.pub.mail().length === 2, 4000); await until(() => s.status()[0].pendingEvents === 0); off()
  await until(() => s.status()[0].state === 'connected'); w.imap.deliver('INBOX', mail()); await until(() => s.status()[0].pendingEvents === 1); await sleep(300); assert.equal(w.pub.events.length, 2); s.setPublisher(w.pub); await until(() => w.pub.events.length === 3)
})
T('R17b publish 挂住不返回：不影响收信', async t => {
  const w = await world(t); const s = await w.ready(); s.setPublisher({ publish: () => new Promise(() => {}) })
  w.imap.deliver('INBOX', mail()); w.imap.deliver('INBOX', mail()); await until(() => s.search({}).length === 2); const t0 = Date.now(); await s.stop(); assert.ok(Date.now() - t0 < 8000)
})
T('R19 线索归并、已发送只读收取、replied', async t => {
  const w = await world(t, { timing: { pollMs: 400 } }); const s = await w.ready()
  w.imap.deliver('INBOX', mail({ id: '<t3@x>', irt: '<t2@x>', refs: '<t1@x> <t2@x>', subject: 'Re: 改约' })); w.imap.deliver('INBOX', mail({ id: '<other@x>', subject: 'Re: 改约' }))
  await until(() => w.pub.mail().length === 2); w.imap.deliver('INBOX', mail({ id: '<t1@x>', subject: '改约' })); await until(() => w.pub.mail().length === 3)
  w.imap.deliver('Sent', mail({ id: '<t2@x>', irt: '<t1@x>', from: 'me@test.local', to: 'wang@x.test', subject: 'Re: 改约' })); await until(() => s.search({ folder: 'sent' }).length === 1, 6000)
  assert.equal(w.pub.calls, 3); const r = Object.fromEntries(s.search({ folder: 'inbox' }).map(m => [s.read({ id: m.id }).messages[0].messageId.replace(/[<>]/g, ''), m]))
  assert.equal(r['t1@x'].threadId, r['t3@x'].threadId); assert.notEqual(r['other@x'].threadId, r['t1@x'].threadId); assert.equal(s.read({ id: r['t1@x'].threadId }).messages.length, 3); assert.equal(r['t1@x'].replied, true); assert.equal(r['other@x'].replied, false)
  assert.deepEqual(s.search({ unrepliedOnly: true, folder: 'inbox' }).map(m => m.id).includes(r['t1@x'].id), false); assert.deepEqual(mutations(w.imap), [])
})
T('R19b syncSent:false 不碰已发送', async t => { const w = await world(t, { account: { syncSent: false } }); w.imap.deliver('Sent', mail()); await w.ready(); assert.equal(w.svc.search({}).length, 0); assert.ok(!w.imap.log.some(l => /EXAMINE|SELECT|STATUS/.test(l.cmd) && /Sent/.test(l.args))) })
T('R20 搜索：两字中文、单字、AND、特殊符号、人、时间', async t => {
  const w = await world(t); const s = await w.ready(); w.imap.deliver('INBOX', mail({ subject: '周五改约', from: 'Lao <wang@x.test>', body: '合同 编号 ABC-123 "引号" 100%\r\n' }), { date: ago(0) }); w.imap.deliver('INBOX', mail({ subject: 'invoice', from: 'acc@corp.test', body: '发票已开\r\n' })); await until(() => w.pub.mail().length === 2)
  const subj = q => s.search(q).map(m => m.subject)
  assert.deepEqual(subj({ text: '改约' }), ['周五改约']); assert.deepEqual(subj({ text: '约' }), ['周五改约']); assert.deepEqual(subj({ text: '周五改约' }), ['周五改约']); assert.deepEqual(subj({ text: '合同 ABC' }), ['周五改约']); assert.deepEqual(subj({ text: '合同 发票' }), []); assert.deepEqual(subj({ text: 'ABC-123' }), ['周五改约']); assert.deepEqual(subj({ text: '发票已开' }), ['invoice']); assert.deepEqual(subj({ text: 'INVOICE' }), ['invoice'])
  for (const q of ['"', '*', '(', ')', "'", '-', 'a OR', 'NEAR(', '%', '_', 'col:x', '""', '\\', '^a', '"改约', '100%']) s.search({ text: q })
  assert.deepEqual(subj({ text: '%' }).length <= 1, true); assert.deepEqual(subj({ from: 'wang@x.test' }), ['周五改约']); assert.deepEqual(subj({ person: 'corp' }), ['invoice']); assert.deepEqual(subj({ since: new Date(Date.now() + 86400000).toISOString() }), []); assert.equal(s.search({ limit: 1 }).length, 1); assert.equal(s.search({ account: 'nope' }).length, 0)
})
T('R21 同目录两个进程：只有一个收信；停了另一个接上', async t => {
  const w = await world(t); await w.ready(); const s2 = w.make(); const p2 = new Pub(); s2.setPublisher(p2); await s2.start(); await sleep(400); assert.ok(['standby', 'connected'].includes(s2.status()[0].state)); assert.equal(w.imap.logins.length, 1)
  w.imap.deliver('INBOX', mail()); await until(() => w.pub.mail().length === 1); assert.equal(s2.search({}).length, 1); assert.equal(p2.mail().length, 0)
  await w.svc.stop(); await until(() => s2.status()[0].state === 'connected', 10000); w.imap.deliver('INBOX', mail()); await until(() => p2.mail().length === 1)
})
T('R22 密码不外泄、权限 0600', async t => {
  const w = await world(t); await w.ready(); w.imap.deliver('INBOX', mail()); await until(() => w.pub.mail().length); await w.svc.draft({ account: 'a1', to: ['x@x.test'], subject: 's', body: 'b' })
  assert.deepEqual(await grepDir(w.dataDir, PASS), []); assert.ok(!w.logs.join('\n').includes(PASS)); assert.equal(statSync(join(w.dataDir, 'mail.sqlite')).mode & 0o777, 0o600)
})
T('R23 按账号代理：SOCKS5 与 HTTP，IMAP 与 SMTP 都走', async t => {
  for (const [kind, mk] of [['socks5', socks5], ['http', httpProxy]]) { const px = await mk(); t.after(() => px.close()); const w = await world(t, { account: { proxy: `${kind}://127.0.0.1:${px.port}` } }); await w.ready(); const d = await w.svc.draft({ account: 'a1', to: ['x@x.test'], subject: 's', body: 'b' }); const p = await w.svc.prepareSend(d.draftId); const r = await w.svc.send({ draftId: d.draftId, revision: p.draft.revision, contentHash: p.draft.contentHash }); assert.equal(r.status, 'sent', JSON.stringify(r)); assert.ok(px.hits.some(h => h.endsWith(':' + w.imap.port)) && px.hits.some(h => h.endsWith(':' + w.smtp.port)), kind + px.hits); assert.equal(w.smtp.messages.length, 1) }
})
T('R23b 代理不通：只算临时故障', async t => { const w = await world(t, { account: { proxy: 'socks5://127.0.0.1:1' } }); const s = w.make(); s.setPublisher(w.pub); await s.start(); await sleep(1500); assert.match(s.status()[0].state, /connecting|reconnecting/); assert.equal(w.pub.acct().length, 0); assert.ok(s.status()[0].detail) })
T('R24 163 要求登录后先发 ID', async t => { const w = await world(t); w.imap.requireId = true; await w.ready(); w.imap.deliver('INBOX', mail()); await until(() => w.pub.mail().length === 1); const d = await w.svc.draft({ account: 'a1', to: ['x@x.test'], subject: 's', body: 'b' }); assert.ok(d.draftId) })
T('R25 配置写错只影响那一个账号', async t => { const w = await world(t); save(w.dataDir, { accounts: [acct(w.imap, w.smtp), { id: 'bad', owner: 'user', provider: 'custom', address: 'q@q.test' }, acct(w.imap, w.smtp, { id: 'nopass', address: 'z@z.test' }), acct(w.imap, w.smtp, { id: 'off', enabled: false })] }, { a1: PASS }); const s = w.make(); await s.start(); await until(() => s.status().find(x => x.id === 'a1').state === 'connected'); const st = Object.fromEntries(s.status().map(x => [x.id, x])); assert.equal(st.bad.state, 'needs-config'); assert.equal(st.nopass.state, 'needs-config'); assert.equal(st.off.state, 'disabled'); assert.ok(st.bad.detail && st.nopass.detail)
  save(w.dataDir, '{oops'); writeFileSync(join(w.dataDir, 'config.json'), '{ not json'); await sleep(600); assert.equal(s.status().find(x => x.id === 'a1').state, 'connected', '编辑一半的坏 JSON 不该停掉已连账号') })
T('R26 用户在 App 删信/移信不影响收信', async t => { const w = await world(t, { timing: { pollMs: 400 } }); for (let i = 0; i < 5; i++) w.imap.deliver('INBOX', mail()); await w.ready(); w.imap.remove('INBOX', 2); w.imap.remove('INBOX', 5); await sleep(200); w.imap.deliver('INBOX', mail({ id: '<z@x>' })); await until(() => w.pub.mail().length === 1); assert.equal(w.svc.search({}).length, 6) })
T('R27 抄送自己：同一封在收件箱和已发送只一封，且发一次事件', async t => { const w = await world(t, { timing: { pollMs: 400 } }); await w.ready(); const raw = mail({ id: '<self@x>', from: 'me@test.local', to: 'a@x.test', cc: 'me@test.local' }); w.imap.deliver('Sent', raw); await until(() => w.svc.search({}).length === 1); w.imap.deliver('INBOX', raw); await until(() => w.pub.mail().length === 1); await sleep(500); assert.equal(w.pub.calls, 1); assert.equal(w.svc.search({}).length, 1) })
T('R28 连接半死（服务器不回应）后能恢复', async t => { const w = await world(t, { timing: { socketTimeoutMs: 1200, pollMs: 500 } }); await w.ready(); let hang = true; w.imap.hook = () => hang ? new Promise(() => {}) : undefined; await sleep(300); w.imap.deliver('INBOX', mail({ id: '<hang@x>' }), { silent: true }); await sleep(2500); hang = false; await until(() => w.pub.mail().length === 1, 15000) })

T('R29 服务器偶尔对 FETCH 回 NO：信不丢、正文不丢', async t => { const w = await world(t, { timing: { pollMs: 300 } }); await w.ready(); for (const re of [/BODYSTRUCTURE/, /PEEK\[HEADER\]/, /PEEK\[1\]/]) { let k = 0; w.imap.hook = (c, a) => /FETCH/.test(c) && re.test(a) && k++ < 1 ? { no: 'Server busy' } : undefined; const id = 'no' + Math.random().toString(36).slice(2); w.imap.deliver('INBOX', mail({ id: `<${id}@x>`, body: '重要正文\r\n' })); w.imap.deliver('INBOX', mail({ id: `<${id}b@x>` })); await until(() => w.pub.mail().some(e => e.id.endsWith(id + '@x')) && w.pub.mail().some(e => e.id.endsWith(id + 'b@x')), 8000, String(re)); const e = w.pub.mail().find(e => e.id.endsWith(id + '@x')); assert.ok(w.svc.read({ id: e.data.mailId }).messages[0].text.includes('重要正文'), String(re)) } })
T('R30 某封信服务器一直读不出：最终不堵后面的', async t => { const w = await world(t, { timing: { pollMs: 300 } }); await w.ready(); const m = w.imap.deliver('INBOX', mail({ id: '<bad@x>' }), { silent: true }); w.imap.hook = (c, a) => c === 'UID FETCH' && a.startsWith(m.uid + ' ') ? { no: 'internal error' } : undefined; w.imap.deliver('INBOX', mail({ id: '<good@x>' })); await until(() => w.pub.mail().some(e => e.id.endsWith('good@x')), 20000) })
T('R32 日期按本地时区；摘录围绕命中', async t => { const w = await world(t); await w.ready(); w.imap.deliver('INBOX', mail({ subject: 'x', date: new Date(2026, 10, 5, 0, 30).toUTCString().replace('GMT', '+0000'), body: '填充'.repeat(400) + '报价单在这里' + '尾巴'.repeat(100) })); await until(() => w.pub.mail().length); assert.equal(w.svc.search({ since: '2026-11-05', until: '2026-11-05' }).length, 1); assert.ok(w.svc.search({ text: '报价单' })[0].excerpt.includes('报价单')) })
T('R33 附件保留文件名后缀', async t => { const w = await world(t); await w.ready(); w.imap.deliver('INBOX', mail({ type: 'multipart/mixed; boundary=Z', enc: '7bit', body: '--Z\r\nContent-Type: text/plain\r\n\r\nhi\r\n--Z\r\nContent-Type: application/pdf; name="a b.pdf"\r\nContent-Disposition: attachment; filename="a b.pdf"\r\n\r\nX\r\n--Z--\r\n' })); const e = await until(() => w.pub.mail()[0]); const f = await w.svc.fetchAttachment(e.data.mailId, 0); assert.ok(f.path.endsWith('.pdf'), f.path) })
T('R31 TLS 真握手（自签 CA 经 NODE_EXTRA_CA_CERTS）；未信任证书要失败', async t => {
  const { execFileSync } = await import('node:child_process'); const { mkdtempSync } = await import('node:fs'); const tls = await import('node:tls'); const d = mkdtempSync('/tmp/pam-tls-'); const { tmpdir } = await import('node:os')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', d + '/k.pem', '-out', d + '/c.pem', '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' })
  const w = await world(t); const s = tls.createServer({ key: readFileSync(d + '/k.pem'), cert: readFileSync(d + '/c.pem') }, c => w.imap.accept(c)); await new Promise(r => s.listen(0, '127.0.0.1', r)); t.after(() => s.close())
  save(w.dataDir, { accounts: [acct(w.imap, w.smtp, { imap: { host: 'localhost', port: s.address().port, security: 'tls' } })] })
  const f = join(w.dataDir, 'tls.mjs'); writeFileSync(f, `const c=await import(${JSON.stringify(join(ROOT, 'packages/core/src/index.ts'))});const s=c.createMailService({dataDir:${JSON.stringify(w.dataDir)},mode:'client',timing:${JSON.stringify(TIMING)}});const r=await s.checkAccount('a1');console.log(JSON.stringify(r));await s.stop();process.exit()`)
  const { spawn: sp } = await import('node:child_process')
  const go = e => new Promise(r => { let o = ''; const c = sp(process.execPath, [f], { env: { ...process.env, ...e } }); c.stdout.on('data', x => o += x); c.on('exit', () => r(JSON.parse(o))) })
  assert.equal((await go({ NODE_EXTRA_CA_CERTS: d + '/c.pem' })).imap.ok, true); assert.equal((await go({})).imap.ok, false)
})
T('R34 另一进程（如独立 CLI）占锁时，有 publisher 的进程补发', async t => { const w = await world(t); const a = w.make(); await a.start(); await until(() => a.status()[0].state === 'connected'); await a.syncNow(); const b = w.make(); b.setPublisher(w.pub); await b.start(); await until(() => b.status()[0].state === 'connected', 3000, 'standby 显示真实状态'); w.imap.deliver('INBOX', mail({ id: '<cross@x>' })); await until(() => w.pub.mail().length === 1, 5000); await sleep(500); assert.equal(w.pub.calls, 1) })
