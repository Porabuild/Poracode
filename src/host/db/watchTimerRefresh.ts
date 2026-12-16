// Project deletion cascades to watches. A catalog receipt must retire those
// rows in the same owner's timer before the next check can be admitted.
const refreshers = new WeakMap<object, () => Promise<void>>();
export function registerWatchRefresh(owner: object, refresh: () => Promise<void>) {
  refreshers.set(owner, refresh);
}
export function refreshWatchesAfterCascade(owner: object) {
  return refreshers.get(owner)?.();
}
