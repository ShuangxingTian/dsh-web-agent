/**
 * Host-compatibility barrel. The compat layer has no dependencies on
 * bridge/ or the plugin entry; all DSH host access flows through here.
 */

export * from './types.js'
export * from './services.js'
export * from './agent.js'
export * from './events.js'
export * from './subagent.js'
