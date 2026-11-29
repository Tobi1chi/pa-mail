import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import net from 'node:net'
import { FakeImap } from './fake-imap.mjs'
import { FakeSmtp } from './fake-smtp.mjs'

export const ROOT = process.env.PA_MAIL_DIR
export const core = await import(join(ROOT, 'packages/core/src/index.ts'))
export const PASS = 'SECRET-pass-9911'
export const sleep = ms => new Promise(r => setTimeout(r, ms))
export async function until(f, ms = 8000, what = '') { const end = Date.now() + ms; let last; for (;;) { try { last = await f() } catch (e) { last = e instanceof assert.AssertionError ? undefined : (() => { throw e })() } if (last) return last; if (Date.now() > end) throw new Error('timeout: ' + (what || f)); await sleep(25) } }
export const TIMING = { reconnectMinMs: 50, reconnectMaxMs: 300, authConfirmMs: 150, authRetryMs: 600, pollMs: 60000, connectTimeoutMs: 3000, socketTimeoutMs: 20000, smtpTimeoutMs: 1500, outboxRetryMs: 100, sentCheckMs: [0, 200, 500], unknownCheckMs: [0, 200, 500], configPollMs: 200 }
export class Pub { constructor() { this.events = []; this.mode = 'ok'; this.calls = 0 } async publish(e) { this.calls++; if (this.mode === 'throw') throw new Error('down'); if (this.mode === 'reject') return { accepted: false, duplicate: false }; if (this.filter?.(e)) throw new Error('poison'); if (this.events.some(x => x.id === e.id)) { (this.dups ??= []).push(e); return { accepted: false, duplicate: true } } this.events.push(structuredClone(e)); return { accepted: true, duplicate: false } } mail() { return this.events.filter(e => e.kind === 'mail.new') } acct() { return this.events.filter(e => e.kind === 'mail.account') } }
export function acct(imap, smtp, o = {}) { return { id: 'a1', owner: 'user', provider: 'custom', address: 'me@test.local', name: '我', enabled: true, imap: { host: '127.0.0.1', port: imap.port, security: 'none' }, smtp: { host: '127.0.0.1', port: smtp?.port ?? 1, security: 'none' }, ...o } }
export function dir(config, secrets = { a1: PASS }) { const d = mkdtempSync(join(tmpdir(), 'pam-acc-')); const p = join(d, 'pa-mail'); mkdirSync(p, { mode: 0o700 }); save(p, config, secrets); return p }
export function save(p, config, secrets) { writeFileSync(join(p, 'config.json'), JSON.stringify(config), { mode: 0o600 }); if (secrets) writeFileSync(join(p, 'secrets.json'), JSON.stringify(secrets), { mode: 0o600 }) }
export async function world(t, o = {}) {
  const imap = await new FakeImap(o.imap).listen(); const smtp = await new FakeSmtp().listen()
  const dataDir = dir({ accounts: [acct(imap, smtp, o.account)], ownerAddresses: o.ownerAddresses ?? [] })
  const logs = []; const logger = { info: m => logs.push(String(m)), warn: m => logs.push(String(m)), error: m => logs.push(String(m)) }
  const w = { imap, smtp, dataDir, pub: new Pub(), logs, services: [] }
  w.make = (x = {}) => { const s = core.createMailService({ dataDir, timing: { ...TIMING, ...o.timing }, logger, ...o.service, ...x }); w.services.push(s); return s }
  w.up = async (x) => { const s = w.make(x); s.setPublisher(w.pub); await s.start(); await until(() => s.status()[0].state === 'connected', 8000, 'connected ' + JSON.stringify(s.status())); w.svc = s; return s }
  w.ready = async () => { const s = await w.up(); await s.syncNow(); return s }
  t.after(async () => { for (const s of w.services) await s.stop().catch(() => {}); await imap.close(); await smtp.close() })
  return w
}
let n = 0
export function mail(o = {}) {
  n++
  const h = []
  const id = 'id' in o ? o.id : `<m${n}@x.test>`
  h.push(`From: ${o.from ?? 'Lao Wang <wang@x.test>'}`, `To: ${o.to ?? 'me@test.local'}`)
  if (o.cc) h.push(`Cc: ${o.cc}`)
  if (o.subject !== null) h.push(`Subject: ${o.subject ?? 'hello ' + n}`)
  if (o.date !== null) h.push(`Date: ${o.date ?? new Date(Date.now() - 1000 * (1000 - n % 1000)).toUTCString().replace('GMT', '+0000')}`)
  if (id) h.push(`Message-ID: ${id}`)
  if (o.irt) h.push(`In-Reply-To: ${o.irt}`)
  if (o.refs) h.push(`References: ${o.refs}`)
  for (const x of o.headers ?? []) h.push(x)
  if (!o.noMime) h.push('MIME-Version: 1.0', `Content-Type: ${o.type ?? 'text/plain; charset=utf-8'}`, `Content-Transfer-Encoding: ${o.enc ?? '8bit'}`)
  const body = Buffer.isBuffer(o.body) ? o.body : Buffer.from(o.body ?? `body ${n}\r\n`)
  return Buffer.concat([Buffer.from(h.join('\r\n') + '\r\n\r\n', o.headerEnc ?? 'utf8'), body])
}
export const ago = d => new Date(Date.now() - d * 86400000)
export function socks5() { return new Promise(r => { const hits = []; const s = net.createServer(c => { c.on('error', () => {}); c.once('data', () => { c.write(Buffer.from([5, 0])); c.once('data', d => { let host, off; if (d[3] === 1) { host = d.subarray(4, 8).join('.'); off = 8 } else { host = d.subarray(5, 5 + d[4]).toString(); off = 5 + d[4] } const port = d.readUInt16BE(off); hits.push(`${host}:${port}`); const u = net.connect(port, '127.0.0.1', () => { c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); c.pipe(u).pipe(c) }); u.on('error', () => c.destroy()); c.on('close', () => u.destroy()) }) }) }); s.listen(0, '127.0.0.1', () => r({ port: s.address().port, hits, close: () => s.close() })) }) }
export function httpProxy() { return new Promise(r => { const hits = []; const s = net.createServer(c => { c.on('error', () => {}); let b = ''; const on = d => { b += d.toString('latin1'); if (!b.includes('\r\n\r\n')) return; c.off('data', on); const m = /^CONNECT ([^:]+):(\d+)/.exec(b); if (!m) return c.destroy(); hits.push(`${m[1]}:${m[2]}`); const u = net.connect(+m[2], '127.0.0.1', () => { c.write('HTTP/1.1 200 OK\r\n\r\n'); c.pipe(u).pipe(c) }); u.on('error', () => c.destroy()); c.on('close', () => u.destroy()) }; c.on('data', on) }); s.listen(0, '127.0.0.1', () => r({ port: s.address().port, hits, close: () => s.close() })) }) }
export function grepDir(p, needle) { return import('node:fs').then(({ readdirSync, statSync }) => { const out = []; const walk = d => { for (const e of readdirSync(d)) { const f = join(d, e); if (statSync(f).isDirectory()) walk(f); else if (e !== 'secrets.json' && readFileSync(f).includes(needle)) out.push(f) } }; walk(p); return out }) }
/** Commands that would change user mail in read-only folders. */
export function mutations(imap, boxes = ['INBOX', 'Sent']) { return imap.log.filter(l => (['SELECT'].includes(l.cmd) && boxes.some(b => l.args.toUpperCase().includes(b.toUpperCase()))) || (/STORE|EXPUNGE|MOVE|COPY|CLOSE/.test(l.cmd) && boxes.includes(l.box) && !(l.cmd === 'CLOSE' && l.readOnly))) }
