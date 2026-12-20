import { describe, expect, test } from "bun:test"
import { extractReplyCard } from "./reply-choice-extractor"
import { parseReplyCard, parseReplyCardAnswer, protocolReplyCard, replyCardInteraction } from "./reply-card"
import zhPositive from "./fixtures/corpus/zh-positive.json"
import zhNegative from "./fixtures/corpus/zh-negative.json"
import enPositive from "./fixtures/corpus/en-positive.json"
import enNegative from "./fixtures/corpus/en-negative.json"

type PositiveCase = {
  id: string
  model: string
  rule: string
  text: string
  expected: {
    kind: "choice" | "confirm"
    options: Array<{ id?: string; label: string; detail?: string; marker?: string; recommended?: boolean; sendText?: string }>
  }
}

type NegativeCase = {
  id: string
  model: string
  reason: string
  text: string
}

describe("ReplyChoiceExtractor corpus", () => {
  for (const sample of [...(zhPositive as PositiveCase[]), ...(enPositive as PositiveCase[])]) {
    test(`positive ${sample.id} (${sample.model} ${sample.rule})`, () => {
      const card = extractReplyCard(sample.text, { messageId: `msg-${sample.id}` })
      expect(card).toBeDefined()
      expect(card!.version).toBe(1)
      expect(card!.id).toBe(`msg-${sample.id}`)
      expect(card!.origin).toBe("inferred")
      expect(card!.kind).toBe(sample.expected.kind)
      expect(card!.status).toBe("pending")
      expect(card!.items).toHaveLength(1)
      const options = card!.items[0]!.options
      expect(options).toHaveLength(sample.expected.options.length)
      for (const [index, expectedOpt] of sample.expected.options.entries()) {
        const actual = options[index]!
        if (expectedOpt.id) expect(actual.id).toBe(expectedOpt.id)
        expect(actual.label).toBe(expectedOpt.label)
        expect(actual.detail).toBe(expectedOpt.detail)
        expect(actual.marker).toBe(expectedOpt.marker)
        expect(actual.recommended).toBe(expectedOpt.recommended)
        expect(actual.sendText).toBe(expectedOpt.sendText)
      }
      expect(parseReplyCard(card)).toEqual(card)
    })
  }

  for (const sample of [...(zhNegative as NegativeCase[]), ...(enNegative as NegativeCase[])]) {
    test(`negative ${sample.id} (${sample.model}: ${sample.reason})`, () => {
      expect(extractReplyCard(sample.text, { messageId: `msg-${sample.id}` })).toBeUndefined()
    })
  }

  test("ignores negated recommendation in lead paragraph", () => {
    const text = "不要建议**丢弃**，请决定如何处理：\n- **合并进 `main`**\n- **丢弃**"
    const card = extractReplyCard(text, { messageId: "msg-neg-rec" })
    expect(card).toBeDefined()
    expect(card!.items[0]!.options.every((opt) => !opt.recommended)).toBe(true)
  })

  test("tryP4 uses English buttons when confirm sentence is English despite Han text earlier, and Traditional Chinese when locale is zh-Hant", () => {
    const enWithHanBody = "已检查 `config.json` 和相关模块。\n\nShall I commit and push these changes now?"
    const enCard = extractReplyCard(enWithHanBody, { messageId: "msg-en-han" })
    expect(enCard?.kind).toBe("confirm")
    expect(enCard?.items[0]?.options.map((o) => o.label)).toEqual(["Continue", "Not now"])

    const zhHantCard = extractReplyCard("改好了，要不要現在執行測試嗎？", { messageId: "msg-hant", locale: "zh-Hant" })
    expect(zhHantCard?.kind).toBe("confirm")
    expect(zhHantCard?.items[0]?.options).toEqual([
      { id: "yes", label: "確認繼續", sendText: "確認，請繼續" },
      { id: "no", label: "暫不處理", sendText: "暫不操作" },
    ])
  })

  test("extracts within 2 ms budget on 16 KB message", () => {
    const filler = `${"已完成测试与回归检查，各项指标均在正常范围内。".repeat(30)}\n\n`
    const payload = `${filler.repeat(18)}请决定如何处理这条分支：\n- **合并进 \`main\` 并删分支**\n- **保留分支**\n- **丢弃**`
    expect(Buffer.byteLength(payload, "utf8")).toBeGreaterThan(16 * 1024)

    // Warm up JIT once, then measure median of 10 runs.
    extractReplyCard(payload, { messageId: "warmup" })
    const samples: number[] = []
    let extracted: ReturnType<typeof extractReplyCard>
    for (let i = 0; i < 10; i += 1) {
      const start = performance.now()
      extracted = extractReplyCard(payload, { messageId: `perf-${i}` })
      samples.push(performance.now() - start)
    }
    samples.sort((a, b) => a - b)
    expect(extracted!).toBeDefined()
    expect(samples[5]!).toBeLessThan(2)
  })
})

describe("ReplyCard schemas and protocol helpers", () => {
  test("parseReplyCardAnswer validates mutually exclusive optionId / text and rejects extra keys", () => {
    expect(parseReplyCardAnswer({ cardId: "c1", itemId: "1", optionId: "2" })).toEqual({
      cardId: "c1",
      itemId: "1",
      optionId: "2",
    })
    expect(parseReplyCardAnswer({ cardId: "c1", itemId: "1", text: "custom" })).toEqual({
      cardId: "c1",
      itemId: "1",
      text: "custom",
    })
    expect(parseReplyCardAnswer({ cardId: "c1", itemId: "1", optionId: "2", text: "custom" })).toBeUndefined()
    expect(parseReplyCardAnswer({ cardId: "c1", itemId: "1" })).toBeUndefined()
    expect(parseReplyCardAnswer({ cardId: "c1", itemId: "1", optionId: "   " })).toBeUndefined()
    expect(parseReplyCardAnswer({ cardId: "c1", itemId: "1", text: "" })).toBeUndefined()
    expect(parseReplyCardAnswer({ cardId: "c1", itemId: "1", optionId: "2", extra: 1 })).toBeUndefined()
  })

  test("protocolReplyCard assigns stable item/option IDs and converts to reply interaction", () => {
    const card = protocolReplyCard(
      "msg-1",
      [
        {
          nativeId: "q-scope",
          question: "Which scope?",
          header: "Scope",
          multiSelect: false,
          allowsOther: true,
          options: [{ label: "Unit", description: "Fast" }, { label: "All" }],
        },
        {
          question: "Target env?",
          multiSelect: true,
          allowsOther: false,
          options: [{ label: "Debug" }, { label: "Perf" }],
        },
      ],
      "pending",
    )
    expect(card.origin).toBe("protocol")
    expect(card.kind).toBe("question")
    expect(card.items.map((i) => i.id)).toEqual(["q-scope", "2"])
    expect(card.items[0]!.options.map((o) => o.id)).toEqual(["1", "2"])
    const interaction = replyCardInteraction(card)
    expect(interaction.mode).toBe("reply")
    expect(interaction.items[0]!.options[0]!.description).toBe("Fast")
  })
})
