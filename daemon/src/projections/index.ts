import type { DomainBus } from "../events/domain-bus"
import type { LiveCardNotifier } from "../live-card"
import type { NotifyPolicy } from "../notify-policy"
import type { Store } from "../store"
import type { WatchRefresher } from "../watch/refresh"
import { CoverageLedger } from "./coverage"
import { createLiveCardProjection } from "./live-card-projection"
import { createNotifyProjection } from "./notify-projection"
import type { PushSender } from "./push-helpers"
import { createWatchProjection } from "./watch-projection"

export type { PushSender } from "./push-helpers"

export type ProjectionAttachments = {
  detach(): void
}

export function attachProjections(options: {
  bus: DomainBus
  store: Store
  notifyPolicy: NotifyPolicy
  card?: LiveCardNotifier
  push?: PushSender
  watchRefresher?: Pick<WatchRefresher, "poke">
}): ProjectionAttachments {
  const coverage = new CoverageLedger()
  const unsubscribers: Array<() => void> = []

  // LiveCard runs before Notify so covered devices can be excluded atomically from banners.
  if (options.card) {
    unsubscribers.push(
      options.bus.subscribe(
        "live-card",
        createLiveCardProjection({
          card: options.card,
          store: options.store,
          coverage,
          notifyPolicy: options.notifyPolicy,
          push: options.push,
        }),
      ),
    )
  }

  if (options.push) {
    unsubscribers.push(
      options.bus.subscribe(
        "notify",
        createNotifyProjection({
          push: options.push,
          notifyPolicy: options.notifyPolicy,
          store: options.store,
          coverage,
        }),
      ),
    )
  }

  if (options.watchRefresher) {
    unsubscribers.push(options.bus.subscribe("watch", createWatchProjection(options.watchRefresher)))
  }

  return {
    detach() {
      for (const unsub of unsubscribers.splice(0)) unsub()
      coverage.clear()
    },
  }
}
