import { chatgptAdapter } from './chatgpt.js'
import { deepseekAdapter } from './deepseek.js'
import { geminiAdapter } from './gemini.js'
import { SiteAdapterRegistry } from './registry.js'

export { chatgptAdapter } from './chatgpt.js'
export { deepseekAdapter } from './deepseek.js'
export { geminiAdapter } from './gemini.js'
export { SiteAdapterRegistry } from './registry.js'
export { queryFirst, type LatestResponseSnapshot, type SiteAdapter } from './types.js'

export function createDefaultAdapterRegistry(): SiteAdapterRegistry {
  const registry = new SiteAdapterRegistry()
  registry.register(geminiAdapter)
  registry.register(chatgptAdapter)
  registry.register(deepseekAdapter)
  return registry
}
