import type { SiteId } from '@dsh-web-agent/protocol'
import type { SiteAdapter } from './types.js'

export class SiteAdapterRegistry {
  private readonly adapters = new Map<SiteId, SiteAdapter>()

  register(adapter: SiteAdapter): void {
    this.adapters.set(adapter.id, adapter)
  }

  get(id: SiteId): SiteAdapter | undefined {
    return this.adapters.get(id)
  }

  matchUrl(url: string): SiteAdapter | undefined {
    for (const adapter of this.adapters.values()) {
      if (adapter.matchesUrl(url)) {
        return adapter
      }
    }
    return undefined
  }

  list(): readonly SiteAdapter[] {
    return Array.from(this.adapters.values())
  }
}
