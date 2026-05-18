/**
 * Local-only Web UI auth shim.
 *
 * This build intentionally runs without the startup token/login gate: API routes,
 * Socket.IO namespaces, and WebSocket upgrades should be reachable without a
 * bearer token. Keep the exported shape so existing route setup code can stay
 * simple and call the middleware unconditionally.
 */
export async function getToken(): Promise<string | null> {
  return null
}

export function requireAuth(_token: string | null) {
  return async (_ctx: any, next: () => Promise<void>) => {
    await next()
  }
}
