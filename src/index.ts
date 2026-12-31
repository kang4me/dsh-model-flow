import type { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { endpoint, providerId } from './shared.js'
import { InputError, Store } from './store.js'
import { Router } from './router.js'

interface Host {
  profileContext: { dir: string }
  llm: LlmRuntime
  connection: { fetch: { register(route: {
    path: string; methods: string[]; requestBody: 'buffered'; fetch(request: Request): Promise<Response>
  }): () => Promise<void> } }
  inject(keys: string[], fn: (ctx: Host) => void): void
  effect(start: () => () => void, label: string): void
  on(event: 'llm/models-updated' | 'llm/adapters-updated', fn: (provider?: string) => void): void
  on(event: 'agent/request-finish', fn: (
    info: { config: { provider: string }; reason: { kind: string; failure?: { code?: string } }; signal: AbortSignal },
    next: () => Promise<unknown>) => Promise<unknown>): void
  emit(event: 'llm/models-updated', provider: string): void
}

export const name = providerId
export const inject = ['llm', 'profileContext']

export function apply(ctx: Host) {
  const store = Store.forProfile(ctx.profileContext.dir)
  const router = new Router(ctx.llm, store)
  ctx.llm.registerAdapter([providerId], router)
  ctx.effect(() => () => router.invalidate(), 'catalog retry')
  // Harness >=0.3.0-rc.4 emits agent/request-finish for every attempt outcome.
  // Only re-send our partial-stream handoff on a failed attempt, never on success.
  ctx.on('agent/request-finish', async ({ config, reason, signal }, next) => {
    if (reason.kind !== 'error' && reason.kind !== 'aborted') return next()
    if (config.provider === providerId && reason.failure?.code === 'ROUTER_FAILOVER' && !signal.aborted && router.canRetry(signal))
      return { kind: 'retry' }
    return next()
  })
  ctx.on('llm/adapters-updated', () => router.invalidate())
  ctx.on('llm/models-updated', id => { if (id !== providerId) router.invalidate() })

  // The shared connection handles Web and Desktop transport and enforces owner access.
  ctx.inject(['connection'], scope => {
    scope.connection.fetch.register({
      path: endpoint, methods: ['POST'], requestBody: 'buffered',
      async fetch(request) {
        try {
          if (request.headers.get('content-type')?.split(';')[0] !== 'application/json')
            throw new InputError('需要 JSON 请求')
          const input = await request.json()
          if (input?.action === 'read') return Response.json(await router.snapshot(input.refresh === true))
          if (input?.action === 'efforts') return Response.json(await router.efforts(input.routes))
          if (input?.action === 'probe') return Response.json(await router.probe(input.route, input.guard))
          if (input?.action === 'reorder') {
            store.reorder(input.revision, input.ids)
            ctx.emit('llm/models-updated', providerId)
            return Response.json(await router.snapshot())
          }
          if (input?.action === 'settings') {
            store.saveSettings(input.revision, input.settings, input.cooldown)
            return Response.json(await router.snapshot())
          }
          if (input?.action === 'deleteEvents') {
            store.deleteEvents(input.revision, input.groupId, input.ids)
            return Response.json(await router.snapshot())
          }
          if (input?.action === 'resetStats') {
            store.resetStats(input.revision, input.id)
            return Response.json(await router.snapshot())
          }
          if (input?.action === 'batchRelease') {
            store.batchRelease(input.items)
            return Response.json(await router.snapshot())
          }
          if (input?.action === 'release') {
            store.release(input.route, input.expected ?? input.until)
            return Response.json(await router.snapshot())
          }
          const save = input?.action === 'save' && input.group && typeof input.group === 'object'
          const remove = input?.action === 'remove' && typeof input.id === 'string' && input.id
          const importing = input?.action === 'import'
          if (!save && !remove && !importing) throw new InputError('无效操作')
          const { models } = await router.snapshot(importing)
          if (importing) store.importConfig(input.revision, input.config, models)
          else store.edit(input.revision, save ? input.group : input.id, models)
          ctx.emit('llm/models-updated', providerId)
          return Response.json(await router.snapshot())
        } catch (error) {
          if (error instanceof InputError || error instanceof SyntaxError)
            return Response.json({ error: error instanceof InputError ? error.message : '无效的 JSON' }, { status: 400 })
          // Keep response details redacted, but never lose the server-side stack trace.
          console.error('[dsh-model-flow] 接口处理异常:', error)
          return Response.json({ error: '调度数据读写失败，请检查配置目录' }, { status: 500 })
        }
      },
    })
  })
}
