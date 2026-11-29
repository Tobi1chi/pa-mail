// Minimal MIME parsing used by the fake IMAP server and assertions (bytes in, bytes out).
export function splitHeader(raw) {
  let i = raw.indexOf('\r\n\r\n')
  if (raw.subarray(0, 2).toString() === '\r\n') return [raw.subarray(0, 0), raw.subarray(2)]
  if (i < 0) return [raw, Buffer.alloc(0)]
  return [raw.subarray(0, i + 2), raw.subarray(i + 4)]
}
export function headers(buf) {
  const out = []
  const lines = buf.toString('latin1').split('\r\n')
  for (const l of lines) {
    if (/^[ \t]/.test(l) && out.length) out[out.length - 1][1] += '\r\n' + l
    else { const m = /^([^:\s]+)\s*:(.*)$/s.exec(l); if (m) out.push([m[1], m[2].replace(/^ /, '')]) }
  }
  return out
}
export const unfold = s => s.replace(/\r\n(?=[ \t])/g, '')
export function get(hs, name) { const h = hs.find(([k]) => k.toLowerCase() === name.toLowerCase()); return h ? unfold(h[1]).trim() : undefined }
export function getAll(hs, name) { return hs.filter(([k]) => k.toLowerCase() === name.toLowerCase()).map(h => unfold(h[1]).trim()) }
function params(v) {
  const out = {}
  const re = /;\s*([^=;\s]+)\s*=\s*("(?:[^"\\]|\\.)*"|[^;]*)/g
  let m
  while ((m = re.exec(v))) out[m[1].toLowerCase()] = m[2].trim().replace(/^"|"$/g, '').replace(/\\(.)/g, '$1')
  return out
}
export function parse(raw, depth = 0) {
  const [h, body] = splitHeader(raw)
  const hs = headers(h)
  const ct = get(hs, 'content-type') ?? 'text/plain'
  const type = ct.split(';')[0].trim().toLowerCase() || 'text/plain'
  const p = params(ct)
  const cd = get(hs, 'content-disposition')
  const node = { raw, head: h, body, hs, type, params: p, enc: (get(hs, 'content-transfer-encoding') ?? '7bit').toLowerCase(), disp: cd ? { type: cd.split(';')[0].trim().toLowerCase(), params: params(cd) } : undefined, id: get(hs, 'content-id') }
  if (type.startsWith('multipart/') && p.boundary && depth < 10) {
    const text = body.toString('latin1')
    const segs = ('\r\n' + text).split(new RegExp('\\r\\n--' + p.boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?:--)?[ \\t]*(?=\\r\\n|$)'))
    const closed = segs.length > 1
    if (closed) {
      const endsClosed = text.includes('--' + p.boundary + '--')
      const inner = segs.slice(1, endsClosed ? -1 : undefined)
      node.children = inner.map(s => parse(Buffer.from(s.replace(/^\r\n/, ''), 'latin1'), depth + 1))
      if (!node.children.length) delete node.children
    }
  }
  return node
}
export function part(node, path) {
  if (!path.length) return node
  const [n, ...rest] = path
  if (node.children) return node.children[n - 1] ? part(node.children[n - 1], rest) : undefined
  return n === 1 && !rest.length ? node : undefined
}
export function decode(node) {
  if (node.enc === 'base64') return Buffer.from(node.body.toString('latin1').replace(/[^A-Za-z0-9+/=]/g, ''), 'base64')
  if (node.enc === 'quoted-printable') return Buffer.from(node.body.toString('latin1').replace(/=\r\n/g, '').replace(/=([0-9A-Fa-f]{2})/g, (_, x) => String.fromCharCode(parseInt(x, 16))), 'latin1')
  return node.body
}
export function textOf(node) {
  if (node.children) { for (const t of ['text/plain', 'text/html']) for (const c of node.children) { if (c.type === t || c.children) { const r = textOf(c); if (r) return r } } return '' }
  return decode(node).toString('utf8')
}
export function decodeWords(s) {
  if (s === undefined) return s
  return s.replace(/(=\?[^?]+\?[BbQq]\?[^?]*\?=)\s+(?==\?)/g, '$1').replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_, cs, e, d) => {
    const b = e.toLowerCase() === 'b' ? Buffer.from(d, 'base64') : Buffer.from(d.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (_, x) => String.fromCharCode(parseInt(x, 16))), 'latin1')
    return new TextDecoder(cs.split('*')[0].toLowerCase()).decode(b)
  })
}
