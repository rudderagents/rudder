import { describe, expect, test } from "bun:test"
import vectors from "./fixtures/vectors/interest-vectors.json"
import { EventHub, WATCH_LIMIT, type HubSocket } from "./event-hub"
import { eventFrame, type Frame } from "./protocol"

type ClientState = { focused: boolean; chatOnScreen: string | null; openSession: string | null; visible: string[] }

/** The rule clients apply to turn UI state into interest.set parameters. */
function declare(state: ClientState) {
  const focus = state.focused && state.chatOnScreen != null && state.chatOnScreen === state.openSession ? state.openSession : null
  return { focus, visible: [...new Set(state.visible)].filter((id) => id !== focus).slice(0, WATCH_LIMIT) }
}

describe("interest vectors", () => {
  for (const vector of vectors.client) {
    test(`client: ${vector.name}`, () => {
      expect(declare(vector.state as ClientState)).toEqual(vector.expect)
    })
  }

  for (const vector of vectors.hub) {
    test(`hub: ${vector.name}`, () => {
      const hub = new EventHub(null)
      const delivered: string[] = []
      const socket: HubSocket = {
        send(raw: string) {
          const frame = JSON.parse(raw) as Frame
          const session = (frame.payload as { sessionId?: string } | undefined)?.sessionId
          delivered.push(`${frame.name}@${session}`)
        },
      }
      hub.attach(socket, { tails: true })
      hub.helloStarted(socket)
      hub.resume(socket, { features: ["tailPush", "interest"], lastEventId: hub.lastEventId, profile: (vector as { profile?: string }).profile }).flush()
      for (const step of vector.steps as { interest?: { seq: number; focus: string | null; visible: string[] }; publish?: { name: string; session: string } }[]) {
        if (step.interest) hub.setInterest(socket, step.interest.seq, step.interest.focus, step.interest.visible)
        if (step.publish) {
          const frame = eventFrame(step.publish.name, { sessionId: step.publish.session, id: "m" })
          if (step.publish.name === "session.tail") hub.sendTail(step.publish.session, frame)
          else hub.publish(frame)
        }
      }
      expect(delivered).toEqual(vector.expect.delivered)
      hub.close()
    })
  }
})
