import type { DomainBus } from "../events/domain-bus"
import type { LiveCardNotifier } from "../live-card"
import type { NotifyPolicy } from "../notify-policy"
import type { Store } from "../store"
import type { WatchRefresher } from "../watch/refresh"
import { CoverageLedger } from "./coverage"
import { createLiveCardProjection } from "./live-card-projection"
import { NotificationArbiter } from "./notification-arbiter"
import { createNotifyProjection } from "./notify-projection"
import type { PushSender } from "./push-helpers"
import { createWatchProjection } from "./watch-projection"

export { NotificationArbiter } from "./notification-arbiter"
export type { PushSender } from "./push-helpers"

export type ProjectionAttachments = {
  detach(): void
  arbiter: NotificationArbiter
}

export function attachProjections(options: {
  bus: DomainBus
  store: Store
  notifyPolicy: NotifyPolicy
  card?: LiveCardNotifier
  push?: PushSender
  arbiter?: NotificationArbiter
  watchRefresher?: Pick<WatchRefresher, "poke">
}): ProjectionAttachments {
  const coverage = new CoverageLedger()
  const arbiter =
    options.arbiter ??
    new NotificationArbiter({
      store: options.store,
      notifyPolicy: options.notifyPolicy,
      card: options.card,
    })
  if (options.card) arbiter.attachCard(options.card)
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
          arbiter,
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
          arbiter,
        }),
      ),
    )
  }

  if (options.watchRefresher) {
    unsubscribers.push(options.bus.subscribe("watch", createWatchProjection(options.watchRefresher)))
  }

  return {
    arbiter,
    detach() {
      for (const unsub of unsubscribers.splice(0)) unsub()
      coverage.clear()
    },
  }
}
