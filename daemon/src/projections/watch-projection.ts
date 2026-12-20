import type { DomainEvent } from "../events/domain-bus"
import type { WatchRefresher } from "../watch/refresh"

export function createWatchProjection(watchRefresher: Pick<WatchRefresher, "poke">): (event: DomainEvent) => void {
  return (event) => {
    if (event.type === "watch.frame") {
      watchRefresher.poke(event.important)
    }
  }
}
