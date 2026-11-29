import net from 'node:net'
export class FakeSmtp {
  constructor(o = {}) { this.users = o.users ?? { 'me@test.local': 'SECRET-pass-9911' }; this.mode = 'ok'; this.messages = []; this.sessions = 0; this.rejectRcpt = new Set(); this.conns = new Set() }
  listen() { return new Promise(r => { this.server = net.createServer(s => this.accept(s)); this.server.listen(0, '127.0.0.1', () => { this.port = this.server.address().port; r(this) }) }) }
  async close() { for (const s of this.conns) s.destroy(); await new Promise(r => this.server.close(r)) }
  accept(s) {
    if (this.mode === 'refuse') return s.destroy()
    this.sessions++; this.conns.add(s); s.on('close', () => this.conns.delete(s)); s.on('error', () => {})
    let buf = Buffer.alloc(0), data = false, env = { from: '', to: [] }, authStep
    const w = x => s.destroyed || s.write(x + '\r\n')
    w('220 fake')
    const login = (u, p) => this.users[u] === p && this.mode !== 'auth-fail' ? w('235 ok') : w('535 5.7.8 Authentication failed')
    s.on('data', async d => {
      buf = Buffer.concat([buf, d])
      for (;;) {
        if (data) {
          const e = buf.indexOf('\r\n.\r\n'); if (e < 0) return
          const raw = Buffer.from(buf.subarray(0, e + 2).toString('latin1').replace(/^\.\./gm, '.'), 'latin1'); buf = buf.subarray(e + 5); data = false
          if (this.mode === 'reject-data') { w('550 5.7.1 spam'); continue }
          if (this.mode === 'temp-data') { w('451 4.3.0 later'); continue }
          const msg = { from: env.from, to: env.to, raw }
          this.messages.push(msg)
          await this.onMessage?.(msg)
          if (this.mode === 'drop-after-data') { s.destroy(); return }
          if (this.mode === 'hang-after-data') return
          w('250 2.0.0 queued as 1'); env = { from: '', to: [] }; continue
        }
        const nl = buf.indexOf('\r\n'); if (nl < 0) return
        const line = buf.subarray(0, nl).toString(); buf = buf.subarray(nl + 2)
        if (authStep) { const st = authStep; authStep = undefined; const v = Buffer.from(line, 'base64').toString(); if (st.kind === 'plain') { const [, u, p] = v.split('\0'); login(u, p) } else if (!st.user) { authStep = { kind: 'login', user: v }; w('334 UGFzc3dvcmQ6') } else login(st.user, v); continue }
        const c = line.split(' ')[0].toUpperCase()
        if (c === 'EHLO' || c === 'HELO') w('250-fake\r\n250-8BITMIME\r\n250-SMTPUTF8\r\n250 AUTH PLAIN LOGIN')
        else if (c === 'AUTH') { const [, m, a] = line.split(' '); if (/plain/i.test(m)) { if (a) { const [, u, p] = Buffer.from(a, 'base64').toString().split('\0'); login(u, p) } else { authStep = { kind: 'plain' }; w('334 ') } } else { authStep = { kind: 'login' }; if (a) authStep.user = Buffer.from(a, 'base64').toString(); w(a ? '334 UGFzc3dvcmQ6' : '334 VXNlcm5hbWU6') } }
        else if (c === 'MAIL') { if (this.mode === 'drop-at-mail') { s.destroy(); return } env = { from: /<([^>]*)>/.exec(line)[1], to: [] }; w('250 ok') }
        else if (c === 'RCPT') { const a = /<([^>]*)>/.exec(line)[1]; if (this.rejectRcpt.has(a)) w('550 5.1.1 no such user'); else { env.to.push(a); w('250 ok') } }
        else if (c === 'DATA') { if (this.mode === 'drop-at-data') { s.destroy(); return } data = true; w('354 go') }
        else if (c === 'RSET' || c === 'NOOP') w('250 ok')
        else if (c === 'QUIT') { w('221 bye'); s.end() }
        else w('502 no')
      }
    })
  }
}
