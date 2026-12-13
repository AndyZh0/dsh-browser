/**
 * Composition behavior: the built host plugin activates against the real Cordis
 * service machinery and registers its tools, prompt section, and command channel.
 *
 * The stub services below reproduce the contracts the plugin consumes, including
 * the Connection channel registry's own access to the CALLING context's
 * `webServer` — the relation that makes that service a required injection.
 * The root registry is a stub too: from 0.3 on, `ctx.tools` routes every lookup
 * to the root a composition selects through `ctx.tools.setRoot()`.
 * `sessionProjections` is a stub for the same reason: 0.3's `SystemPrompt`
 * awaits it at startup, and the only method it reaches in an assembly without a
 * Session is the admission handle's `stateOf`.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolRegistry } from '@deepseek-ai/dsh-tools'
import { apply, Config, inject, name } from '../src/index.ts'

const BROWSER_TOOL_NAMES = [
  'browser_openBrowserPage',
  'browser_navigatePage',
  'browser_readPage',
  'browser_screenshotPage',
  'browser_clickElement',
  'browser_typeInPage',
  'browser_hoverElement',
  'browser_dragElement',
  'browser_runBrowserCode',
  'browser_handleDialog',
  'browser_closePage',
  'browser_focusPage',
]

interface Harness {
  readonly ctx: Context
  readonly routes: string[]
  readonly channels: string[]
  dispose(): Promise<void>
  /** Unload only the plugin under test, leaving the services it injects mounted. */
  disposePlugin(): Promise<void>
}

/**
 * A minimal root tool registry: the 0.3 route a composition selects with
 * `ctx.tools.setRoot()`, which every lookup then goes through. It keeps its own
 * registrations and consults each included source, so the real `ToolsService`
 * routes exactly as it does with the shipped native root mounted.
 */
class StubToolRoot implements ToolRegistry {
  private readonly own = new Map<string, ToolDefinition>()
  private readonly sources: Array<Pick<ToolRegistry, 'get' | 'getAll'>> = []

  register(tool: ToolDefinition): () => void {
    if (this.own.has(tool.name)) throw new Error('duplicate tool ' + tool.name)
    this.own.set(tool.name, tool)
    return () => { this.own.delete(tool.name) }
  }

  include(registry: Pick<ToolRegistry, 'get' | 'getAll'>): () => void {
    this.sources.push(registry)
    return () => {
      const index = this.sources.indexOf(registry)
      if (index >= 0) this.sources.splice(index, 1)
    }
  }

  get(name: string): ToolDefinition | undefined {
    for (let index = this.sources.length - 1; index >= 0; index -= 1) {
      const found = this.sources[index]?.get(name)
      if (found !== undefined) return found
    }
    return this.own.get(name)
  }

  getAll(): readonly ToolDefinition[] {
    const merged = new Map<string, ToolDefinition>()
    for (const source of this.sources) for (const tool of source.getAll()) merged.set(tool.name, tool)
    for (const [toolName, tool] of this.own) merged.set(toolName, tool)
    return [...merged.values()]
  }
}

async function bootPlugin(): Promise<Harness> {
  const ctx = new Context()
  const routes: string[] = []
  const channels: string[] = []

  class StubConnection extends Service {
    constructor(owner: Context) { super(owner, 'connection') }
    get fetch(): { register(route: WebRoute): () => Promise<void> } {
      const owner = this.ctx
      return {
        // The real exact-route registry only records the route on the Connection
        // service; unlike a private RPC channel it never reaches for a web-server
        // service, which the loader tree does not expose to an out-of-tree plugin.
        register: (route) => owner.effect(() => {
          channels.push(route.path)
          return () => undefined
        }, 'stub connection fetch route'),
      }
    }
  }

  class StubAttachments extends Service {
    constructor(owner: Context) { super(owner, 'attachments') }
    saveImages(): Promise<readonly never[]> { return Promise.resolve([]) }
  }

  class StubSandboxPolicy extends Service {
    constructor(owner: Context) { super(owner, 'sandboxPolicy') }
    resolve(): { mode: string } { return { mode: 'workspace-write' } }
  }

  class StubSessionProjections extends Service {
    constructor(owner: Context) { super(owner, 'sessionProjections') }
    async register(): Promise<{ stateOf(): undefined }> { return { stateOf: () => undefined } }
  }

  new StubSessionProjections(ctx)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  ctx.tools.setRoot(new StubToolRoot())
  new StubConnection(ctx)
  new StubAttachments(ctx)
  new StubSandboxPolicy(ctx)
  const pluginFiber = await ctx.plugin({ name, inject, Config, apply }, {})
  return {
    ctx,
    routes,
    channels,
    dispose: async () => { await ctx.fiber.dispose() },
    disposePlugin: async () => { await pluginFiber.dispose() },
  }
}

test('the host plugin registers all twelve browser tools', async () => {
  const harness = await bootPlugin()
  try {
    const registered = harness.ctx.tools.getAll().map(entry => entry.name)
    for (const toolName of BROWSER_TOOL_NAMES) {
      assert.ok(registered.includes(toolName), toolName + ' is not registered; got ' + registered.join(', '))
    }
    assert.equal(registered.filter(entry => entry.startsWith('browser_')).length, BROWSER_TOOL_NAMES.length)
  } finally {
    await harness.dispose()
  }
})

test('the host plugin registers its workflow prompt section', async () => {
  const harness = await bootPlugin()
  try {
    const assembly = await harness.ctx.systemPrompt.assemble()
    const section = assembly.sections.find(entry => entry.name === 'dsh-browser.workflow')
    assert.ok(section !== undefined, 'the browser workflow section is missing')
    assert.match(section.text, /untrusted task data/)
  } finally {
    await harness.dispose()
  }
})

test('the browser routes register on the shared API channel', async () => {
  const harness = await bootPlugin()
  try {
    assert.deepEqual(harness.channels, [
      '/api/dsh-browser/hello',
      '/api/dsh-browser/poll',
      '/api/dsh-browser/result',
    ])
    // No web-server service is provided: a plugin that needed one would stay
    // pending and register nothing at all.
    assert.deepEqual(harness.routes, [])
  } finally {
    await harness.dispose()
  }
})

test('disposing the plugin fiber removes its contributions', async () => {
  const harness = await bootPlugin()
  const registry = harness.ctx.tools
  assert.equal(registry.getAll().length, BROWSER_TOOL_NAMES.length)
  // Only the plugin unloads here: the root registry it routes through stays
  // selected, so an empty listing is the plugin's own contributions leaving.
  await harness.disposePlugin()
  assert.deepEqual(registry.getAll(), [])
  await harness.dispose()
})
