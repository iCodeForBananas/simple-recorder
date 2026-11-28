/**
 * Point an AudioContext at a playback device ("" is the system default).
 *
 * Switching can hang rather than fail: a Bluetooth speaker that has gone to
 * sleep or reconnected under a new id never answers. So this waits `ms` at
 * most; if the device hasn't taken it by then, the context is dropped and
 * `make()` builds a fresh one, which plays on the system default. Returns the
 * context to use, and whether it reached the device asked for.
 */
export async function routeContext(ctx, id, make, ms = 2000) {
  if (!ctx.setSinkId || ctx.sinkId === id) return { ctx, routed: true };
  const ok = await Promise.race([ctx.setSinkId(id).then(
    () => true,
    () => false,
  ), new Promise((r) => setTimeout(r, ms, false))]);
  if (ok) return { ctx, routed: true };
  ctx.close().catch(() => {});
  return { ctx: make(), routed: false };
}
