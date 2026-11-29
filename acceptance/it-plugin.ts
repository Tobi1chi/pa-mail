// Integration-test support: fake paAgentmsg, approval answerer, fake paPolicy; everything recorded to files.
import { appendFileSync, existsSync } from 'node:fs'
export const name = 'it-support'
export const inject = ['tools']
export function apply(ctx: any, config: any) {
  const rec = (f: string, o: unknown) => appendFileSync(`${config.dir}/${f}.jsonl`, JSON.stringify(o) + '\n')
  const seen = new Set<string>()
  const svc = { async publish(e: any) { rec('events', e); if (seen.has(e.id)) return { accepted: false, duplicate: true }; seen.add(e.id); return { accepted: true, duplicate: false } } }
  if (config.agentmsg === 'now') ctx.provide('paAgentmsg', svc)
  if (config.agentmsg === 'late') ctx.effect(() => { const t = setTimeout(() => { ctx.provide('paAgentmsg', svc); rec('marks', 'late') }, 3000); return () => clearTimeout(t) })
  if (config.policy) ctx.provide('paPolicy', { async inspect(content: string, meta: any) { rec('inspect', { content, source: meta.source, contentType: meta.contentType, sessionId: meta.sessionId }); if (config.policy === 'throw') throw new Error('gate down'); return { content: `[GATED]\n${content}\n[/GATED]`, verdict: 'marked', score: 0, findings: [], sha256: '', untrustedReturned: true } } })
  if (config.answer) ctx.on('approval/request', async (req: any, next: any) => { rec('approvals', { toolName: req.toolName, reason: req.reason, displayReason: req.displayReason, callId: req.callId }); if (config.answer === 'wait') while (!existsSync(`${config.dir}/go`)) await new Promise(r => setTimeout(r, 50)); return config.answer === 'reject' ? 'rejected' : 'allowed-once' })
  rec('marks', 'applied')
}
