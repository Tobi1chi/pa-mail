// Scriptable fake IMAP server. Every command is logged; a hook may drop the connection or override the reply.
import net from 'node:net'
import { get, headers, parse, part, splitHeader } from './mime.mjs'

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const p2 = n => String(n).padStart(2, '0')
const idate = d => `${p2(d.getUTCDate())}-${MON[d.getUTCMonth()]}-${d.getUTCFullYear()} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())} +0000`
const parseDay = s => { const m = /^(\d+)-(\w+)-(\d+)$/.exec(s); return Date.UTC(+m[3], MON.findIndex(x => x.toLowerCase() === m[2].toLowerCase()), +m[1]) }
const parseIdate = s => { const m = /^\s*(\d+)-(\w+)-(\d+) (\d+):(\d+):(\d+) ([+-])(\d\d)(\d\d)$/.exec(s); return new Date(Date.UTC(+m[3], MON.indexOf(m[2]), +m[1], +m[4], +m[5], +m[6]) - (m[7] === '-' ? -1 : 1) * (+m[8] * 60 + +m[9]) * 60000) }

class Raw { constructor(b) { this.b = b } }
export class FakeImap {
  constructor(o = {}) {
    this.users = o.users ?? { 'me@test.local': 'SECRET-pass-9911' }
    this.caps = { idle: true, uidplus: true, specialUse: true, id: true, ...o.caps }
    this.boxes = new Map()
    this.log = []           // { conn, cmd, args(text), box, readOnly }
    this.conns = new Set()
    this.bytesOut = 0
    this.refuse = false
    this.pushOnIdle = true
    this.hook = undefined   // async (cmd, argsText, conn) => undefined | 'drop' | { no: 'text' } | { bad: 'text' }
    this.afterHook = undefined // (cmd, argsText, conn) => 'drop-before-reply' | undefined
    this.loginError = undefined // () => string | undefined  e.g. 'NO [UNAVAILABLE] try later'
    this.box('INBOX'); this.box('Drafts', o.drafts === false ? undefined : '\\Drafts'); this.box('Sent', '\\Sent'); this.box('Trash', '\\Trash')
    this.connSeq = 0
  }
  box(name, specialUse) { if (!this.boxes.has(name)) this.boxes.set(name, { name, specialUse, uidvalidity: 1000 + this.boxes.size, uidnext: 1, msgs: [] }); return this.boxes.get(name) }
  listen(port = 0) { return new Promise(r => { this.server = net.createServer(s => this.accept(s)); this.server.listen(port, '127.0.0.1', () => { this.port = this.server.address().port; r(this) }) }) }
  async close() { this.dropAll(); await new Promise(r => this.server?.close(r) ?? r()) }
  dropAll() { for (const c of this.conns) c.sock.destroy() }
  /** Put a message in a mailbox and notify sessions. */
  deliver(name, raw, o = {}) {
    const b = this.box(name)
    const m = { uid: o.uid ?? b.uidnext, flags: new Set(o.flags ?? []), date: o.date ?? new Date(), raw: Buffer.isBuffer(raw) ? raw : Buffer.from(raw) }
    b.uidnext = m.uid + 1
    b.msgs.push(m)
    if (!o.silent) this.notify(name)
    return m
  }
  notify(name) { for (const c of this.conns) if (c.box?.name === name) { if (c.idling && this.pushOnIdle) c.write(`* ${c.box.msgs.length} EXISTS\r\n`); else c.pendingExists = true } }
  remove(name, uid) {
    const b = this.box(name); const i = b.msgs.findIndex(m => m.uid === uid); if (i < 0) return
    b.msgs.splice(i, 1)
    for (const c of this.conns) if (c.box === b) (c.pendingExpunge ??= []).push(i + 1)
  }
  /** Simulate server-side rebuild: new UIDVALIDITY, all UIDs renumbered. */
  rebuild(name, startUid = 1) { const b = this.box(name); b.uidvalidity += 77; let u = startUid; for (const m of b.msgs) m.uid = u++; b.uidnext = u; this.dropAll() }
  capability() { const c = this.caps; return ['IMAP4rev1', 'LITERAL+', 'AUTH=PLAIN', 'UNSELECT', 'NAMESPACE', c.idle && 'IDLE', c.uidplus && 'UIDPLUS', c.specialUse && 'SPECIAL-USE', c.specialUse && 'LIST-EXTENDED', c.id && 'ID'].filter(Boolean).join(' ') }

  accept(sock) {
    if (this.refuse) return sock.destroy()
    const conn = { id: ++this.connSeq, sock, buf: Buffer.alloc(0), user: undefined, box: undefined, readOnly: false, idling: false, queue: Promise.resolve() }
    conn.write = d => { const b = Buffer.isBuffer(d) ? d : Buffer.from(d); this.bytesOut += b.length; if (!sock.destroyed) sock.write(b) }
    this.conns.add(conn)
    sock.on('error', () => {}); sock.on('close', () => this.conns.delete(conn))
    sock.on('data', d => { conn.buf = Buffer.concat([conn.buf, d]); this.pump(conn) })
    conn.write('* OK [CAPABILITY ' + this.capability() + '] fake ready\r\n')
  }
  pump(conn) {
    for (;;) {
      const r = this.readCommand(conn)
      if (!r) return
      conn.queue = conn.queue.then(() => this.run(conn, r)).catch(e => { if (!conn.sock.destroyed) { console.error('fake-imap error', e); conn.sock.destroy() } })
    }
  }
  readCommand(conn) {
    let pos = 0; const toks = []; let text = ''
    for (;;) {
      const nl = conn.buf.indexOf('\r\n', pos)
      if (nl < 0) return
      const line = conn.buf.subarray(pos, nl).toString('latin1')
      const m = /\{(\d+)(\+?)\}$/.exec(line)
      if (!m) { text += line; toks.push(line); pos = nl + 2; conn.buf = conn.buf.subarray(pos); conn.litSent = 0; return { segs: toks, text } }
      const n = +m[1]
      if (!m[2] && (conn.litSent ?? 0) <= pos) { conn.write('+ go\r\n'); conn.litSent = nl + 2 }
      if (conn.buf.length < nl + 2 + n) return
      const lit = conn.buf.subarray(nl + 2, nl + 2 + n)
      toks.push(line.slice(0, m.index)); toks.push(new Raw(Buffer.from(lit))); text += line.slice(0, m.index) + '<literal ' + n + '>'
      pos = nl + 2 + n
    }
  }
  tokenize(segs) {
    const stack = [[]]
    const top = () => stack[stack.length - 1]
    for (const s of segs) {
      if (s instanceof Raw) { top().push(s); continue }
      let i = 0
      while (i < s.length) {
        const c = s[i]
        if (c === ' ') { i++; continue }
        if (c === '(') { stack.push([]); i++; continue }
        if (c === ')') { const l = stack.pop(); top().push(l); i++; continue }
        if (c === '"') { let j = i + 1, v = ''; while (s[j] !== '"') { if (s[j] === '\\') j++; v += s[j++] } top().push(new Raw(Buffer.from(v, 'latin1'))); i = j + 1; continue }
        let j = i, depth = 0
        while (j < s.length) { if (s[j] === '[') depth++; else if (s[j] === ']') depth--; else if (!depth && ' ()"'.includes(s[j])) break; j++ }
        if (j === i) j++
        top().push(s.slice(i, j)); i = j
      }
    }
    return stack[0]
  }
  str(t) { return t instanceof Raw ? t.b.toString('latin1') : String(t) }
  async run(conn, r) {
    if (conn.idling) { if (/^done$/i.test(r.text.trim())) { conn.idling = false; this.flush(conn); conn.write(`${conn.idleTag} OK idle done\r\n`) } return }
    if (conn.authTag) { const tag = conn.authTag; conn.authTag = undefined; return this.auth(conn, tag, r.text) }
    const t = this.tokenize(r.segs)
    const tag = this.str(t.shift()); let cmd = this.str(t.shift()).toUpperCase()
    const uid = cmd === 'UID'; if (uid) cmd = this.str(t.shift()).toUpperCase()
    const name = (uid ? 'UID ' : '') + cmd
    const safe = ['LOGIN', 'AUTHENTICATE'].includes(cmd) ? '' : r.text.slice(r.text.toUpperCase().indexOf(cmd) + cmd.length).trim()
    this.log.push({ conn: conn.id, cmd: name, args: safe, box: conn.box?.name, readOnly: conn.readOnly, at: Date.now() })
    const h = await this.hook?.(name, safe, conn)
    if (h === 'drop') return conn.sock.destroy()
    if (h?.no !== undefined) return conn.write(`${tag} NO ${h.no}\r\n`)
    if (h?.bad !== undefined) return conn.write(`${tag} BAD ${h.bad}\r\n`)
    const ok = s => { if (this.afterHook?.(name, safe, conn) === 'drop-before-reply') return conn.sock.destroy(); conn.write(`${tag} OK ${s ?? 'done'}\r\n`) }
    const no = s => conn.write(`${tag} NO ${s}\r\n`)
    const pre = ['CAPABILITY', 'NOOP', 'LOGOUT', 'LOGIN', 'AUTHENTICATE', 'ID']
    if (!conn.user && !pre.includes(cmd)) return no('login first')
    const needBox = ['FETCH', 'STORE', 'SEARCH', 'EXPUNGE', 'COPY', 'MOVE', 'IDLE', 'CLOSE', 'UNSELECT', 'CHECK']
    if (needBox.includes(cmd) && !conn.box && cmd !== 'IDLE') return no('select first')
    switch (cmd) {
      case 'CAPABILITY': conn.write(`* CAPABILITY ${this.capability()}\r\n`); return ok()
      case 'ID': conn.didId = true; conn.write('* ID ("name" "fake")\r\n'); return ok()
      case 'NOOP': case 'CHECK': this.flush(conn); return ok()
      case 'LOGOUT': conn.write('* BYE\r\n'); ok(); conn.sock.end(); return
      case 'LOGIN': return this.login(conn, tag, this.str(t[0]), this.str(t[1]))
      case 'AUTHENTICATE': if (t[1]) return this.auth(conn, tag, this.str(t[1])); conn.authTag = tag; return conn.write('+ \r\n')
      case 'ENABLE': conn.write('* ENABLED\r\n'); return ok()
      case 'NAMESPACE': conn.write('* NAMESPACE (("" "/")) NIL NIL\r\n'); return ok()
      case 'LIST': case 'LSUB': {
        const pat = t.filter(x => x instanceof Raw || typeof x === 'string').map(x => this.str(x))
        for (const b of this.boxes.values()) { if (pat.length >= 2 && pat[1] === '') break; conn.write(`* ${cmd} (\\HasNoChildren${cmd === 'LIST' && b.specialUse && this.caps.specialUse ? ' ' + b.specialUse : ''}) "/" "${b.name}"\r\n`) }
        if (pat[1] === '') conn.write(`* ${cmd} (\\Noselect) "/" ""\r\n`)
        return ok()
      }
      case 'STATUS': { const b = this.boxes.get(this.str(t[0])); if (!b) return no('[NONEXISTENT] no box'); conn.write(`* STATUS "${b.name}" (MESSAGES ${b.msgs.length} UIDNEXT ${b.uidnext} UIDVALIDITY ${b.uidvalidity} UNSEEN ${b.msgs.filter(m => !m.flags.has('\\Seen')).length} RECENT 0)\r\n`); return ok() }
      case 'SELECT': case 'EXAMINE': {
        const b = this.boxes.get(this.str(t[0]).replace(/^inbox$/i, 'INBOX')); conn.box = undefined; if (!b) return no('[NONEXISTENT] no box')
        if (this.requireId && !conn.didId) return no('SELECT Unsafe Login. Please contact kefu@188.com for help')
        conn.box = b; conn.readOnly = cmd === 'EXAMINE'; conn.pendingExists = false; conn.pendingExpunge = undefined
        conn.write(`* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)\r\n* ${b.msgs.length} EXISTS\r\n* 0 RECENT\r\n* OK [UIDVALIDITY ${b.uidvalidity}] ok\r\n* OK [UIDNEXT ${b.uidnext}] ok\r\n* OK [PERMANENTFLAGS (${conn.readOnly ? '' : '\\Answered \\Flagged \\Deleted \\Seen \\Draft \\*'})] ok\r\n`)
        return ok(conn.readOnly ? '[READ-ONLY] done' : '[READ-WRITE] done')
      }
      case 'CLOSE': if (!conn.readOnly) conn.box.msgs = conn.box.msgs.filter(m => !m.flags.has('\\Deleted')); conn.box = undefined; return ok()
      case 'UNSELECT': conn.box = undefined; return ok()
      case 'IDLE': if (!this.caps.idle) return conn.write(`${tag} BAD no idle\r\n`); conn.idling = true; conn.idleTag = tag; this.flush(conn); return conn.write('+ idling\r\n')
      case 'SEARCH': { const hits = this.search(conn.box, t.filter(x => !(typeof x === 'string' && /^(CHARSET|UTF-8)$/i.test(x)))); conn.write(`* SEARCH${hits.map(m => ' ' + (uid ? m.uid : conn.box.msgs.indexOf(m) + 1)).join('')}\r\n`); this.flush(conn); return ok() }
      case 'FETCH': {
        const set = this.set(conn.box, this.str(t[0]), uid); let items = t[1]; if (!Array.isArray(items)) items = [items]
        for (const m of set) { if (conn.sock.destroyed) return; const d = this.fetchOne(conn, m, items, uid); const fh = await this.fetchHook?.(m, conn); if (fh === 'drop') return conn.sock.destroy(); conn.write(d); await new Promise(r => setImmediate(r)) }
        this.flush(conn); return ok()
      }
      case 'STORE': {
        if (conn.readOnly) return no('[READ-ONLY] nope')
        const op = this.str(t[1]).toUpperCase(); const fl = (Array.isArray(t[2]) ? t[2] : [t[2]]).map(x => this.str(x))
        for (const m of this.set(conn.box, this.str(t[0]), uid)) { if (op.startsWith('+')) fl.forEach(f => m.flags.add(f)); else if (op.startsWith('-')) fl.forEach(f => m.flags.delete(f)); else m.flags = new Set(fl); if (!op.includes('SILENT')) conn.write(`* ${conn.box.msgs.indexOf(m) + 1} FETCH (UID ${m.uid} FLAGS (${[...m.flags].join(' ')}))\r\n`) }
        return ok()
      }
      case 'EXPUNGE': {
        if (conn.readOnly) return no('[READ-ONLY] nope')
        if (uid && !this.caps.uidplus) return conn.write(`${tag} BAD no uidplus\r\n`)
        const only = uid ? new Set(this.set(conn.box, this.str(t[0]), true)) : undefined
        for (let i = 0; i < conn.box.msgs.length;) { const m = conn.box.msgs[i]; if (m.flags.has('\\Deleted') && (!only || only.has(m))) { conn.box.msgs.splice(i, 1); (this.expunged ??= []).push({ box: conn.box.name, m }); conn.write(`* ${i + 1} EXPUNGE\r\n`) } else i++ }
        return ok()
      }
      case 'APPEND': {
        const b = this.boxes.get(this.str(t[0])); if (!b) return no('[TRYCREATE] no box')
        const raw = t[t.length - 1].b; const flags = t.find(Array.isArray) ?? []
        const ds = t.slice(1, -1).find(x => x instanceof Raw)
        let data = raw; if (this.rewriteAppend) data = this.rewriteAppend(raw, b.name)
        const m = this.deliver(b.name, data, { flags: flags.map(x => this.str(x)), date: ds ? parseIdate(this.str(ds)) : new Date() })
        ;(this.appended ??= []).push({ box: b.name, raw, uid: m.uid })
        return ok(this.caps.uidplus ? `[APPENDUID ${b.uidvalidity} ${m.uid}] done` : 'done')
      }
      case 'CREATE': this.box(this.str(t[0])); return ok()
      case 'SUBSCRIBE': return ok()
      default: return conn.write(`${tag} BAD unknown ${cmd}\r\n`)
    }
  }
  flush(conn) {
    if (conn.box && conn.pendingExpunge) { for (const s of conn.pendingExpunge) conn.write(`* ${s} EXPUNGE\r\n`); conn.pendingExpunge = undefined }
    if (conn.box && conn.pendingExists) { conn.pendingExists = false; if (!conn.idling || this.pushOnIdle) conn.write(`* ${conn.box.msgs.length} EXISTS\r\n`) }
  }
  auth(conn, tag, b64) { const [, u, p] = Buffer.from(b64, 'base64').toString().split('\0'); return this.login(conn, tag, u, p) }
  login(conn, tag, u, p) {
    (this.logins ??= []).push({ user: u, at: Date.now(), conn: conn.id })
    const e = this.loginError?.(u, p)
    if (e) return conn.write(`${tag} ${e}\r\n`)
    if (this.users[u] !== p) return conn.write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)\r\n`)
    conn.user = u; conn.write(`${tag} OK [CAPABILITY ${this.capability()}] in\r\n`)
  }
  set(box, spec, uid) {
    const max = uid ? Math.max(0, ...box.msgs.map(m => m.uid)) : box.msgs.length
    const out = new Set()
    for (const s of spec.split(',')) { let [a, b] = s.split(':').map(x => x === '*' ? max : +x); if (b === undefined) b = a; if (a > b) [a, b] = [b, a]; box.msgs.forEach((m, i) => { const v = uid ? m.uid : i + 1; if (v >= a && v <= b) out.add(m) }) }
    return [...out]
  }
  search(box, toks) {
    const it = [...toks]
    const hdr = (m, n) => get(headers(splitHeader(m.raw)[0]), n)
    const one = () => {
      const k = it.shift()
      if (Array.isArray(k)) { const f = this.predicate(box, k); return f }
      const K = this.str(k).toUpperCase()
      switch (K) {
        case 'ALL': return () => true
        case 'SINCE': { const d = parseDay(this.str(it.shift())); return m => m.date.getTime() >= d }
        case 'BEFORE': { const d = parseDay(this.str(it.shift())); return m => m.date.getTime() < d }
        case 'SENTSINCE': { const d = parseDay(this.str(it.shift())); return m => Date.parse(hdr(m, 'date')) >= d }
        case 'SENTBEFORE': { const d = parseDay(this.str(it.shift())); return m => Date.parse(hdr(m, 'date')) < d }
        case 'HEADER': { const n = this.str(it.shift()), v = this.str(it.shift()).toLowerCase(); return m => { const h = hdr(m, n); return h !== undefined && h.toLowerCase().includes(v) } }
        case 'SUBJECT': { const v = this.str(it.shift()).toLowerCase(); return m => (hdr(m, 'subject') ?? '').toLowerCase().includes(v) }
        case 'FROM': { const v = this.str(it.shift()).toLowerCase(); return m => (hdr(m, 'from') ?? '').toLowerCase().includes(v) }
        case 'TO': { const v = this.str(it.shift()).toLowerCase(); return m => (hdr(m, 'to') ?? '').toLowerCase().includes(v) }
        case 'DELETED': return m => m.flags.has('\\Deleted'); case 'UNDELETED': return m => !m.flags.has('\\Deleted')
        case 'SEEN': return m => m.flags.has('\\Seen'); case 'UNSEEN': return m => !m.flags.has('\\Seen')
        case 'DRAFT': return m => m.flags.has('\\Draft'); case 'UNDRAFT': return m => !m.flags.has('\\Draft')
        case 'NOT': { const f = one(); return m => !f(m) }
        case 'OR': { const a = one(), b = one(); return m => a(m) || b(m) }
        case 'UID': { const s = new Set(this.set(box, this.str(it.shift()), true)); return m => s.has(m) }
        default: if (/^[\d*:,]+$/.test(K)) { const s = new Set(this.set(box, K, false)); return m => s.has(m) } throw new Error('search key ' + K)
      }
    }
    const fs = []; while (it.length) fs.push(one())
    return box.msgs.filter(m => fs.every(f => f(m)))
  }
  predicate(box, l) { const s = new Set(this.search(box, l)); return m => s.has(m) }
  nstr(v) { if (v === undefined || v === null) return 'NIL'; if (/^[\x20-\x7e]*$/.test(v) && !/["\\]/.test(v)) return `"${v}"`; const b = Buffer.from(v, 'latin1'); return `{${b.length}}\r\n${b.toString('latin1')}` }
  addrs(v) {
    if (!v) return 'NIL'
    const list = []; let cur = '', q = false
    for (const ch of v) { if (ch === '"') q = !q; if (ch === ',' && !q) { list.push(cur); cur = '' } else cur += ch }
    list.push(cur)
    return '(' + list.filter(x => x.trim()).map(x => { const m = /^\s*(?:"?(.*?)"?\s*)?<([^>]*)>\s*$/s.exec(x); const name = m ? m[1] : undefined; const a = (m ? m[2] : x.trim()); const i = a.lastIndexOf('@'); return `(${this.nstr(name || undefined)} NIL ${this.nstr(i < 0 ? a : a.slice(0, i))} ${i < 0 ? 'NIL' : this.nstr(a.slice(i + 1))})` }).join('') + ')'
  }
  envelope(m) {
    const hs = headers(splitHeader(m.raw)[0]); const g = n => get(hs, n); const from = g('from')
    return `(${this.nstr(g('date'))} ${this.nstr(g('subject'))} ${this.addrs(from)} ${this.addrs(g('sender') ?? from)} ${this.addrs(g('reply-to') ?? from)} ${this.addrs(g('to'))} ${this.addrs(g('cc'))} ${this.addrs(g('bcc'))} ${this.nstr(g('in-reply-to'))} ${this.nstr(g('message-id'))})`
  }
  plist(p) { const e = Object.entries(p ?? {}); return e.length ? '(' + e.map(([k, v]) => `${this.nstr(k)} ${this.nstr(v)}`).join(' ') + ')' : 'NIL' }
  structure(n) {
    const [t, s] = n.type.split('/')
    const disp = n.disp ? `(${this.nstr(n.disp.type)} ${this.plist(n.disp.params)})` : 'NIL'
    if (n.children) return `(${n.children.map(c => this.structure(c)).join('')} ${this.nstr(s)} ${this.plist(n.params)} ${disp} NIL NIL)`
    const lines = t === 'text' ? ' ' + (n.body.toString('latin1').split('\r\n').length - 1) : ''
    let extra = ''
    return `(${this.nstr(t)} ${this.nstr(s || 'plain')} ${this.plist(n.params)} ${this.nstr(n.id)} NIL ${this.nstr(n.enc)} ${n.body.length}${lines}${extra} NIL ${disp} NIL NIL)`
  }
  fetchOne(conn, m, items, uid) {
    const seq = conn.box.msgs.indexOf(m) + 1
    const out = []; let sawUid = false
    const lit = b => Buffer.concat([Buffer.from(`{${b.length}}\r\n`), b])
    const push = x => out.push(Buffer.isBuffer(x) ? x : Buffer.from(x, 'latin1'))
    const parsed = () => (m.parsed ??= parse(m.raw))
    for (const it0 of items) {
      const it = this.str(it0); const I = it.toUpperCase()
      if (I === 'UID') { sawUid = true; push(`UID ${m.uid}`) }
      else if (I === 'FLAGS') push(`FLAGS (${[...m.flags].join(' ')})`)
      else if (I === 'INTERNALDATE') push(`INTERNALDATE "${idate(m.date)}"`)
      else if (I === 'RFC822.SIZE') push(`RFC822.SIZE ${m.raw.length}`)
      else if (I === 'ENVELOPE') push('ENVELOPE ' + this.envelope(m))
      else if (I === 'BODYSTRUCTURE' || I === 'BODY') push('BODYSTRUCTURE ' + this.structure(parsed()))
      else {
        const mm = /^(BODY|BODY\.PEEK)\[([^\]]*)\](?:<(\d+)\.(\d+)>)?$/i.exec(it)
        if (!mm) throw new Error('fetch item ' + it)
        if (!/PEEK/i.test(mm[1])) { (this.nonPeek ??= []).push(it); if (!conn.readOnly) m.flags.add('\\Seen') }
        const sec = mm[2]; let data
        const pm = /^([\d.]*?)\.?(HEADER\.FIELDS(?:\.NOT)?\s*\((.*)\)|HEADER|TEXT|MIME)?$/i.exec(sec)
        const path = pm[1] ? pm[1].split('.').map(Number) : []
        const n = path.length ? part(parsed(), path) : undefined
        const sub = pm[2]?.toUpperCase()
        if (!path.length) {
          const [h, b] = splitHeader(m.raw)
          if (!sub) data = m.raw; else if (sub === 'TEXT') data = b
          else if (sub === 'HEADER') data = Buffer.concat([h, Buffer.from('\r\n')])
          else { const names = pm[3].toLowerCase().replace(/"/g, '').split(/\s+/); data = Buffer.from(headers(h).filter(([k]) => names.includes(k.toLowerCase())).map(([k, v]) => `${k}: ${v}\r\n`).join('') + '\r\n', 'latin1') }
        } else data = !n ? Buffer.alloc(0) : sub === 'MIME' || sub === 'HEADER' ? Buffer.concat([n.head, Buffer.from('\r\n')]) : n.body
        let org = ''
        if (mm[3] !== undefined) { org = `<${mm[3]}>`; data = data.subarray(+mm[3], +mm[3] + +mm[4]) }
        push(Buffer.concat([Buffer.from(`BODY[${sec}]${org} `, 'latin1'), lit(data)]))
      }
    }
    if (uid && !sawUid) out.unshift(Buffer.from(`UID ${m.uid}`))
    const parts = [Buffer.from(`* ${seq} FETCH (`)]
    out.forEach((b, i) => { if (i) parts.push(Buffer.from(' ')); parts.push(b) })
    parts.push(Buffer.from(')\r\n'))
    return Buffer.concat(parts)
  }
}
