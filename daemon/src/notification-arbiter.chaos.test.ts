import { describe, expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { DomainBus } from "./events/domain-bus"
import { LiveCardNotifier } from "./live-card"
import { DONE_WINDOW_MS, NotifyPolicy } from "./notify-policy"
import { attachProjections, NotificationArbiter } from "./projections"
import type { PushDispatch, PushPayload } from "./push"
import { NOTIFICATION_AUDIT_MAX_ROWS, Store } from "./store"

function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const makeTicket = () => randomBytes(32).toString("base64url").slice(0, 43)
const makeKey = () => randomBytes(32).toString("hex")
const makeActivityToken = () => randomBytes(32).toString("hex")

type GatewayDelivery = {
  via: "liveactivity" | "fallback"
  collapseId?: string
  kind?: string
}

async function flushAsync() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise<void>((resolve) => queueMicrotask(resolve))
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  for (let i = 0; i < 4; i += 1) {
    await new Promise<void>((resolve) => queueMicrotask(resolve))
  }
}

describe("notification arbiter chaos invariants", () => {
  test("250 seeded multi-session, timeout, preemption, watch, and duplicate-row scenarios hold T1-T5", async () => {
    const scenarios = 250
    for (let seed = 1; seed <= scenarios; seed += 1) {
      const rand = mulberry32(seed * 9973)
      let clock = 1_700_000_000_000
      const store = new Store(":memory:")
      const bus = new DomainBus()
      const notifyPolicy = new NotifyPolicy({ now: () => clock, newId: () => `w${Math.floor(rand() * 1e6)}` })

      const phoneKey = makeKey()
      const phoneTicket = makeTicket()
      const phoneEndpoint = `ep-${seed}-main`
      store.putDevice({
        id: `phone-${seed}`,
        session_key: phoneKey,
        name: "Main iPhone",
        created_at: clock,
        push_token: phoneTicket,
        kind: "phone",
        device_identity: `ident-${seed}`,
      })
      store.setDevicePushToken(phoneKey, phoneTicket)
      store.setDevicePushEndpoint(`phone-${seed}`, phoneTicket, phoneEndpoint, "claim")

      if (rand() < 0.5) {
        const dupKey = makeKey()
        const dupTicket = makeTicket()
        store.putDevice({
          id: `dup-${seed}`,
          session_key: dupKey,
          name: "Old Sandbox iPhone",
          created_at: clock - 1000,
          push_token: dupTicket,
          kind: "phone",
          device_identity: `ident-${seed}`,
        })
        store.setDevicePushToken(dupKey, dupTicket)
        store.claimDeviceIdentity(`phone-${seed}`, `ident-${seed}`)
      }

      const hasWatch = rand() < 0.7
      const watchKey = makeKey()
      const watchTicket = makeTicket()
      const watchEndpoint = `ep-${seed}-watch`
      if (hasWatch) {
        store.putDevice({
          id: `watch-${seed}`,
          session_key: watchKey,
          name: "Apple Watch",
          created_at: clock,
          push_token: watchTicket,
          kind: "watch",
          invited_by: `phone-${seed}`,
        })
        store.setDevicePushToken(watchKey, watchTicket)
        store.setDevicePushEndpoint(`watch-${seed}`, watchTicket, watchEndpoint, "claim")
      }

      const deliveredMap = new Map<string, GatewayDelivery>()
      const ordinaryPushes: Array<{ deviceKey: string; kind: string; eventId?: string; outcome?: string; collapseId?: string }> = []
      const liveAudibleDoneEntries: Array<{ at: number; sessionId: string }> = []
      const liveDeliverySession = new Map<string, string>()

      const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          event: string
          deliveryId?: string
          fallback?: { ciphertext: string; collapseId?: string }
          alert?: { titleKey?: string; title?: string }
          contentState?: { phase?: string; sessionId?: string }
        }
        const roll = rand()
        if (body.event === "fallback") {
          if (!body.deliveryId) return new Response(JSON.stringify({ error: "bad_request" }), { status: 400 })
          const existing = deliveredMap.get(body.deliveryId)
          if (existing) {
            return new Response(
              JSON.stringify({ ok: true, delivered: existing.via, deduplicated: true }),
              { status: 200 },
            )
          }
          deliveredMap.set(body.deliveryId, { via: "fallback", collapseId: body.fallback?.collapseId })
          return new Response(JSON.stringify({ ok: true, delivered: "fallback" }), { status: 200 })
        }
        if (body.event === "update" && body.deliveryId && body.alert) {
          if (body.contentState?.sessionId) liveDeliverySession.set(body.deliveryId, body.contentState.sessionId)
          const existing = deliveredMap.get(body.deliveryId)
          if (existing) {
            return new Response(JSON.stringify({ ok: true, delivered: existing.via }), { status: 200 })
          }
          if (roll < 0.2) {
            deliveredMap.set(body.deliveryId, { via: "liveactivity", kind: body.alert.titleKey ?? body.alert.title })
            if ((body.alert.titleKey ?? body.alert.title) === "完成") {
              liveAudibleDoneEntries.push({ at: clock, sessionId: body.contentState?.sessionId ?? liveDeliverySession.get(body.deliveryId) ?? "?" })
            }
            throw new Error("The operation timed out.")
          }
          if (roll < 0.35) {
            throw new Error("ECONNRESET")
          }
          if (roll < 0.45 && body.fallback) {
            deliveredMap.set(body.deliveryId, { via: "fallback", collapseId: body.fallback.collapseId })
            return new Response(
              JSON.stringify({ ok: true, delivered: "fallback", liveGone: true, liveReason: "Unregistered" }),
              { status: 200 },
            )
          }
          deliveredMap.set(body.deliveryId, { via: "liveactivity", kind: body.alert.titleKey ?? body.alert.title })
          if ((body.alert.titleKey ?? body.alert.title) === "完成") {
            liveAudibleDoneEntries.push({ at: clock, sessionId: body.contentState?.sessionId ?? liveDeliverySession.get(body.deliveryId) ?? "?" })
          }
          return new Response(JSON.stringify({ ok: true, delivered: "liveactivity" }), { status: 200 })
        }
        if (body.event === "update" && roll < 0.1) {
          return new Response(JSON.stringify({ error: "upstream" }), { status: 503 })
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }) as unknown as typeof fetch

      const arbiter = new NotificationArbiter({ store, notifyPolicy, log: () => {} })
      const card = new LiveCardNotifier(store, {
        gateway: "https://gw.test",
        fetch: fakeFetch,
        now: () => clock,
        coalesceMs: 0,
        minStepIntervalMs: 0,
        inlineRetryDelayMs: 0,
        plainResetRetryDelayMs: 0,
        retryMs: 60_000,
        watchdogIntervalMs: 0,
        log: () => {},
        shouldMuteDoneAlert: (deviceKey, sessionId) => arbiter.shouldMuteDoneAlert(deviceKey, sessionId),
        resolveEventId: (info) => arbiter.resolveEventId(info),
        onAlertDelivered: (info) => arbiter.recordCardAlertDelivered(info),
        onNoticeAbsorbed: (info) => arbiter.recordCardNoticeAbsorbed(info),
      })
      arbiter.attachCard(card)

      const pushSender = (payload: PushPayload, opts?: PushDispatch) => {
        for (const dev of store.listDevices()) {
          if (!dev.push_token) continue
          if (opts?.includeDevice && !opts.includeDevice(dev.session_key)) continue
          ordinaryPushes.push({
            deviceKey: dev.session_key,
            kind: payload.kind,
            eventId: payload.eventId,
            outcome: payload.outcome,
            collapseId: opts?.collapseId,
          })
        }
      }

      const attachments = attachProjections({ bus, store, notifyPolicy, card, push: pushSender, arbiter })
      const sessions = ["s1", "s2", "s3"]
      for (const sid of sessions) {
        store.createSession({ id: sid, title: `Session ${sid}`, agent: "claude" })
      }
      card.register({
        deviceKey: phoneKey,
        activityId: `act-${seed}`,
        pushToken: makeActivityToken(),
        keepSeconds: 900,
        locale: "zh-Hans",
      })
      bus.publish({ type: "turn.started", sessionId: "s1", promptText: "start", continuation: false })
      await flushAsync()

      const steps = 6 + Math.floor(rand() * 8)
      for (let i = 0; i < steps; i += 1) {
        const sid = sessions[Math.floor(rand() * sessions.length)]!
        const op = rand()
        clock += rand() < 0.2 ? DONE_WINDOW_MS + 5_000 : Math.floor(rand() * 20_000)

        if (op < 0.25) {
          bus.publish({ type: "turn.started", sessionId: sid, promptText: `prompt ${i}`, continuation: false })
        } else if (op < 0.45) {
          const reqId = `p-${seed}-${i}`
          bus.publish({
            type: "permission.requested",
            sessionId: sid,
            requestId: reqId,
            tool: "Bash",
            title: "Run ls",
            detail: "ls",
            kind: "execute",
            risk: "normal",
            cardMayCarry: true,
            pushPayload: {
              v: 1,
              kind: "permission",
              sessionId: sid,
              eventId: `ev-${reqId}`,
              permissionId: reqId,
              title: `Perm ${sid}`,
              body: "ls",
              machine: "mac",
            },
          })
        } else if (op < 0.6) {
          const reqId = `q-${seed}-${i}`
          bus.publish({
            type: "question.requested",
            sessionId: sid,
            requestId: reqId,
            questions: [{ question: "Continue?", options: [{ label: "Yes" }], multiSelect: false, allowsOther: true }],
            pushQuestion: { count: 1, question: "Continue?", headers: [], multiSelect: false, optionCount: 1, options: [{ label: "Yes" }], allowsOther: true },
            pushPayload: {
              v: 1,
              kind: "question",
              sessionId: sid,
              eventId: `ev-${reqId}`,
              questionId: reqId,
              title: `Q ${sid}`,
              body: "Continue?",
              machine: "mac",
            },
          })
        } else {
          const isFailed = op > 0.88
          const outcome = isFailed ? "failed" : "done"
          bus.publish({
            type: "turn.finished",
            sessionId: sid,
            emitLiveIdle: true,
            ownsCard: true,
            cardEnd: { phase: isFailed ? "failed" : "done", result: isFailed ? "Boom." : "All done." },
            push: {
              eventId: `ev-end-${seed}-${i}`,
              sessionTitle: `Session ${sid}`,
              body: isFailed ? "Boom" : "Done",
              machine: "mac",
              outcome,
              changes: { added: 0, removed: 0, files: 0 },
            },
          })
        }
        await flushAsync()

        if (!card.hasDeliverableCard(phoneKey)) {
          card.register({
            deviceKey: phoneKey,
            activityId: `act-${seed}-${i}`,
            pushToken: makeActivityToken(),
            keepSeconds: 900,
            locale: "zh-Hans",
          })
        }
      }

      await flushAsync()

      // T1 & T5: Zero duplicate audible alerts per (event_id, endpoint_hash) in audit log, and bounded rows.
      const dups = store.notificationAudit.listDuplicateAudibles(50)
      expect(dups, `seed=${seed} produced duplicate audible events: ${JSON.stringify(dups)}`).toEqual([])
      const auditCount = (store.db.query("SELECT COUNT(*) AS n FROM notification_audit").get() as { n: number }).n
      expect(auditCount).toBeLessThanOrEqual(NOTIFICATION_AUDIT_MAX_ROWS)

      // T2: Zero audible live done alerts and zero ordinary done/doneBatch banners to the phone.
      expect(liveAudibleDoneEntries, `seed=${seed} rang audible live done`).toEqual([])
      const phoneDoneBanners = ordinaryPushes.filter(
        (p) => p.deviceKey === phoneKey && (p.kind === "doneBatch" || (p.kind === "done" && (p.outcome === undefined || p.outcome === "done"))),
      )
      expect(phoneDoneBanners, `seed=${seed} leaked done banners to phone: ${JSON.stringify(phoneDoneBanners)}`).toEqual([])

      // T4: Watch receives zero done/doneBatch banners.
      if (hasWatch) {
        const watchDoneBanners = ordinaryPushes.filter(
          (p) => p.deviceKey === watchKey && (p.kind === "doneBatch" || (p.kind === "done" && (p.outcome === undefined || p.outcome === "done"))),
        )
        expect(watchDoneBanners, `seed=${seed} leaked done banners to watch: ${JSON.stringify(watchDoneBanners)}`).toEqual([])
      }

      attachments.detach()
      await card.abandonAll()
      card.close()
      store.close()
    }
  }, 30_000)

  test("T3: forced timeouts on delegated waits deliver via event=fallback on preemption and BeginEnd with zero duplicates", async () => {
    const store = new Store(":memory:")
    const bus = new DomainBus()
    const notifyPolicy = new NotifyPolicy({ now: () => 1_700_000_000_000 })
    const phoneKey = makeKey()
    const phoneTicket = makeTicket()
    store.putDevice({ id: "phone-t3", session_key: phoneKey, name: "iPhone", created_at: 1, push_token: phoneTicket, kind: "phone" })
    store.setDevicePushToken(phoneKey, phoneTicket)

    const delivered = new Map<string, "liveactivity" | "fallback">()
    const deliveredAlerts: string[] = []
    let failMode = true
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        event: string
        deliveryId?: string
        fallback?: { ciphertext: string; collapseId?: string }
        contentState?: { question?: { requestId?: string }; approval?: { requestId?: string } }
      }
      if (body.event === "fallback" && body.deliveryId) {
        const prev = delivered.get(body.deliveryId)
        if (prev) return new Response(JSON.stringify({ ok: true, delivered: prev, deduplicated: true }), { status: 200 })
        delivered.set(body.deliveryId, "fallback")
        deliveredAlerts.push(body.fallback?.collapseId ?? body.deliveryId)
        return new Response(JSON.stringify({ ok: true, delivered: "fallback" }), { status: 200 })
      }
      if (failMode && body.event === "update" && body.deliveryId && (body.contentState?.question || body.contentState?.approval)) {
        // Timeout before reaching gateway DO: unseen deliveryId must be sent once by event=fallback.
        throw new Error("The operation timed out.")
      }
      return new Response(JSON.stringify({ ok: true, delivered: "liveactivity" }), { status: 200 })
    }) as unknown as typeof fetch

    const ordinary: string[] = []
    const arbiter = new NotificationArbiter({ store, notifyPolicy, log: () => {} })
    const card = new LiveCardNotifier(store, {
      gateway: "https://gw.test",
      fetch: fakeFetch,
      coalesceMs: 0,
      minStepIntervalMs: 0,
      inlineRetryDelayMs: 0,
      retryMs: 60_000,
      watchdogIntervalMs: 0,
      log: () => {},
      shouldMuteDoneAlert: (deviceKey, sessionId) => arbiter.shouldMuteDoneAlert(deviceKey, sessionId),
      resolveEventId: (info) => arbiter.resolveEventId(info),
      onAlertDelivered: (info) => arbiter.recordCardAlertDelivered(info),
      onNoticeAbsorbed: (info) => arbiter.recordCardNoticeAbsorbed(info),
    })
    arbiter.attachCard(card)
    const attachments = attachProjections({
      bus,
      store,
      notifyPolicy,
      card,
      push: (payload) => {
        ordinary.push(payload.permissionId ?? payload.questionId ?? payload.kind)
      },
      arbiter,
    })
    store.createSession({ id: "s1", title: "S1", agent: "claude" })
    store.createSession({ id: "s2", title: "S2", agent: "claude" })
    card.register({ deviceKey: phoneKey, activityId: "act-t3", pushToken: makeActivityToken(), keepSeconds: 900, locale: "zh-Hans" })
    bus.publish({ type: "turn.started", sessionId: "s1", promptText: "a", continuation: false })
    bus.publish({ type: "turn.started", sessionId: "s2", promptText: "b", continuation: false })
    await flushAsync()

    // 1. Question times out into delegated backoff, then approval preempts it -> event=fallback delivers q-1 once.
    bus.publish({
      type: "question.requested",
      sessionId: "s1",
      requestId: "q-1",
      questions: [{ question: "Pick?", options: [{ label: "A" }], multiSelect: false, allowsOther: true }],
      pushQuestion: { count: 1, question: "Pick?", headers: [], multiSelect: false, optionCount: 1, options: [{ label: "A" }], allowsOther: true },
      pushPayload: { v: 1, kind: "question", sessionId: "s1", eventId: "ev-q1", questionId: "q-1", title: "S1", body: "Pick?", machine: "mac" },
    })
    await flushAsync()
    bus.publish({
      type: "permission.requested",
      sessionId: "s2",
      requestId: "p-1",
      tool: "Bash",
      title: "Run",
      detail: "pwd",
      kind: "execute",
      risk: "normal",
      cardMayCarry: true,
      pushPayload: { v: 1, kind: "permission", sessionId: "s2", eventId: "ev-p1", permissionId: "p-1", title: "S2", body: "pwd", machine: "mac" },
    })
    await flushAsync()
    // 2. End card while p-1 is in delegated backoff -> BeginEnd resolves p-1 via event=fallback.
    failMode = false
    await card.end("act-t3")
    await flushAsync()

    expect(ordinary).toEqual([])
    expect(deliveredAlerts.sort()).toEqual(["p-1", "q-1"])
    expect(store.notificationAudit.listDuplicateAudibles(50)).toEqual([])

    attachments.detach()
    await card.abandonAll()
    card.close()
    store.close()
  })

  test("Watch suppresses done while inviter has deliverable card, yet still receives permission, question, and failed", async () => {
    const store = new Store(":memory:")
    const bus = new DomainBus()
    const notifyPolicy = new NotifyPolicy({ now: () => 1_700_000_000_000 })
    const phoneKey = makeKey()
    const phoneTicket = makeTicket()
    const watchKey = makeKey()
    const watchTicket = makeTicket()
    store.putDevice({ id: "phone-1", session_key: phoneKey, name: "iPhone", created_at: 1, push_token: phoneTicket, kind: "phone" })
    store.setDevicePushToken(phoneKey, phoneTicket)
    store.putDevice({ id: "watch-1", session_key: watchKey, name: "Watch", created_at: 2, push_token: watchTicket, kind: "watch", invited_by: "phone-1" })
    store.setDevicePushToken(watchKey, watchTicket)

    const sent: Array<{ deviceKey: string; kind: string; outcome?: string }> = []
    const arbiter = new NotificationArbiter({ store, notifyPolicy, log: () => {} })
    const card = new LiveCardNotifier(store, {
      gateway: "https://gw.test",
      fetch: (async () => new Response(JSON.stringify({ ok: true, delivered: "liveactivity" }), { status: 200 })) as unknown as typeof fetch,
      coalesceMs: 0,
      minStepIntervalMs: 0,
      watchdogIntervalMs: 0,
      log: () => {},
      shouldMuteDoneAlert: (deviceKey, sessionId) => arbiter.shouldMuteDoneAlert(deviceKey, sessionId),
      resolveEventId: (info) => arbiter.resolveEventId(info),
      onAlertDelivered: (info) => arbiter.recordCardAlertDelivered(info),
      onNoticeAbsorbed: (info) => arbiter.recordCardNoticeAbsorbed(info),
    })
    arbiter.attachCard(card)
    const pushSender = (payload: PushPayload, opts?: PushDispatch) => {
      for (const dev of store.listDevices()) {
        if (!dev.push_token) continue
        if (opts?.includeDevice && !opts.includeDevice(dev.session_key)) continue
        sent.push({ deviceKey: dev.session_key, kind: payload.kind, outcome: payload.outcome })
      }
    }
    const attachments = attachProjections({ bus, store, notifyPolicy, card, push: pushSender, arbiter })
    store.createSession({ id: "s1", title: "S1", agent: "claude" })
    card.register({ deviceKey: phoneKey, activityId: "act-1", pushToken: makeActivityToken(), keepSeconds: 900, locale: "zh-Hans" })

    bus.publish({ type: "turn.started", sessionId: "s1", promptText: "hi", continuation: false })
    await flushAsync()
    bus.publish({
      type: "turn.finished",
      sessionId: "s1",
      emitLiveIdle: true,
      ownsCard: true,
      cardEnd: { phase: "done", result: "Done." },
      push: { eventId: "ev-done-1", sessionTitle: "S1", body: "Done", machine: "mac", outcome: "done", changes: { added: 0, removed: 0, files: 0 } },
    })
    await flushAsync()
    expect(sent).toEqual([])

    bus.publish({ type: "turn.started", sessionId: "s1", promptText: "hi again", continuation: false })
    await flushAsync()
    bus.publish({
      type: "permission.requested",
      sessionId: "s1",
      requestId: "p-1",
      tool: "Bash",
      title: "Run rm",
      detail: "rm",
      kind: "execute",
      risk: "normal",
      cardMayCarry: true,
      pushPayload: { v: 1, kind: "permission", sessionId: "s1", eventId: "ev-p1", permissionId: "p-1", title: "S1", body: "rm", machine: "mac" },
    })
    bus.publish({
      type: "question.requested",
      sessionId: "s1",
      requestId: "q-1",
      questions: [{ question: "Which?", options: [{ label: "A" }], multiSelect: false, allowsOther: true }],
      pushQuestion: { count: 1, question: "Which?", headers: [], multiSelect: false, optionCount: 1, options: [{ label: "A" }], allowsOther: true },
      pushPayload: { v: 1, kind: "question", sessionId: "s1", eventId: "ev-q1", questionId: "q-1", title: "S1", body: "Which?", machine: "mac" },
    })
    bus.publish({
      type: "turn.finished",
      sessionId: "s1",
      emitLiveIdle: true,
      ownsCard: true,
      cardEnd: { phase: "failed", result: "Err" },
      push: { eventId: "ev-fail-1", sessionTitle: "S1", body: "Err", machine: "mac", outcome: "failed", changes: { added: 0, removed: 0, files: 0 } },
    })
    await flushAsync()

    const watchSent = sent.filter((item) => item.deviceKey === watchKey)
    expect(watchSent.map((item) => item.kind)).toEqual(["permission", "question", "done"])
    expect(watchSent[2]?.outcome).toBe("failed")

    attachments.detach()
    await card.abandonAll()
    card.close()
    store.close()
  })

  test("without a Live Card, successful done sends zero pushes to iPhone and Watch while permission, question, and failed still deliver", async () => {
    const store = new Store(":memory:")
    const bus = new DomainBus()
    const notifyPolicy = new NotifyPolicy({ now: () => 1_700_000_000_000 })
    const phoneKey = makeKey()
    const phoneTicket = makeTicket()
    const watchKey = makeKey()
    const watchTicket = makeTicket()
    store.putDevice({ id: "phone-no-card", session_key: phoneKey, name: "iPhone", created_at: 1, push_token: phoneTicket, kind: "phone" })
    store.setDevicePushToken(phoneKey, phoneTicket)
    store.putDevice({ id: "watch-no-card", session_key: watchKey, name: "Watch", created_at: 2, push_token: watchTicket, kind: "watch", invited_by: "phone-no-card" })
    store.setDevicePushToken(watchKey, watchTicket)

    const sent: Array<{ deviceKey: string; kind: string; outcome?: string }> = []
    const arbiter = new NotificationArbiter({ store, notifyPolicy, log: () => {} })
    const card = new LiveCardNotifier(store, {
      gateway: "https://gw.test",
      fetch: (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as unknown as typeof fetch,
      coalesceMs: 0,
      minStepIntervalMs: 0,
      watchdogIntervalMs: 0,
      log: () => {},
      shouldMuteDoneAlert: (deviceKey, sessionId) => arbiter.shouldMuteDoneAlert(deviceKey, sessionId),
      resolveEventId: (info) => arbiter.resolveEventId(info),
      onAlertDelivered: (info) => arbiter.recordCardAlertDelivered(info),
      onNoticeAbsorbed: (info) => arbiter.recordCardNoticeAbsorbed(info),
    })
    arbiter.attachCard(card)
    const pushSender = (payload: PushPayload, opts?: PushDispatch) => {
      for (const dev of store.listDevices()) {
        if (!dev.push_token) continue
        if (opts?.includeDevice && !opts.includeDevice(dev.session_key)) continue
        sent.push({ deviceKey: dev.session_key, kind: payload.kind, outcome: payload.outcome })
      }
    }
    const attachments = attachProjections({ bus, store, notifyPolicy, card, push: pushSender, arbiter })
    store.createSession({ id: "s1", title: "S1", agent: "claude" })

    bus.publish({ type: "turn.started", sessionId: "s1", promptText: "hi", continuation: false })
    bus.publish({
      type: "turn.finished",
      sessionId: "s1",
      emitLiveIdle: true,
      ownsCard: true,
      cardEnd: { phase: "done", result: "Done." },
      push: { eventId: "ev-done-nocard", sessionTitle: "S1", body: "Done", machine: "mac", outcome: "done", changes: { added: 0, removed: 0, files: 0 } },
    })
    await flushAsync()
    expect(sent).toEqual([])
    const audit = store.notificationAudit.listRecent(10)
    expect(audit.find((r) => r.device_id === "phone-no-card")?.decision).toBe("suppressed_done_silent")
    expect(audit.find((r) => r.device_id === "watch-no-card")?.decision).toBe("absorbed_watch_done")

    bus.publish({ type: "turn.started", sessionId: "s1", promptText: "hi again", continuation: false })
    bus.publish({
      type: "permission.requested",
      sessionId: "s1",
      requestId: "p-nc",
      tool: "Bash",
      title: "Run rm",
      detail: "rm",
      kind: "execute",
      risk: "normal",
      cardMayCarry: true,
      pushPayload: { v: 1, kind: "permission", sessionId: "s1", eventId: "ev-p-nc", permissionId: "p-nc", title: "S1", body: "rm", machine: "mac" },
    })
    bus.publish({
      type: "question.requested",
      sessionId: "s1",
      requestId: "q-nc",
      questions: [{ question: "Which?", options: [{ label: "A" }], multiSelect: false, allowsOther: true }],
      pushQuestion: { count: 1, question: "Which?", headers: [], multiSelect: false, optionCount: 1, options: [{ label: "A" }], allowsOther: true },
      pushPayload: { v: 1, kind: "question", sessionId: "s1", eventId: "ev-q-nc", questionId: "q-nc", title: "S1", body: "Which?", machine: "mac" },
    })
    bus.publish({
      type: "turn.finished",
      sessionId: "s1",
      emitLiveIdle: true,
      ownsCard: true,
      cardEnd: { phase: "failed", result: "Err" },
      push: { eventId: "ev-fail-nc", sessionTitle: "S1", body: "Err", machine: "mac", outcome: "failed", changes: { added: 0, removed: 0, files: 0 } },
    })
    await flushAsync()

    for (const key of [phoneKey, watchKey]) {
      const items = sent.filter((item) => item.deviceKey === key)
      expect(items.map((item) => item.kind)).toEqual(["permission", "question", "done"])
      expect(items[2]?.outcome).toBe("failed")
    }

    attachments.detach()
    await card.abandonAll()
    card.close()
    store.close()
  })
})
