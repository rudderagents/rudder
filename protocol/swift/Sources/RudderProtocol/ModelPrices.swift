/// Standard API rates in USD per million tokens.
public struct ModelPrice: Equatable, Sendable {
    public var vendor: String
    public var family: String
    public var match: [String]
    public var input: Double
    public var output: Double
    public var cacheRead: Double
    public var cacheWrite: Double

    public init(vendor: String, family: String, match: [String], input: Double, output: Double,
                cacheRead: Double, cacheWrite: Double) {
        self.vendor = vendor
        self.family = family
        self.match = match
        self.input = input
        self.output = output
        self.cacheRead = cacheRead
        self.cacheWrite = cacheWrite
    }
}

public struct ModelPriceTable: Sendable {
    /// Specific model variants precede any family match that would also match them.
    public var prices: [ModelPrice]

    public init(prices: [ModelPrice]) {
        self.prices = prices
    }

    // Checked 2026-11-29. Standard short-context rates, with 5-minute writes for Claude 5.5 variants
    // and representative Claude 4.x families. Codex estimates value cache writes at the input rate.
    public static let asOf = "2026-11"
    public static let sources = [
        "https://docs.claude.com/en/docs/about-claude/pricing",
        "https://platform.openai.com/docs/pricing",
    ]

    public static let listed = ModelPriceTable(prices: [
        openAI("gpt-6.2-sol", input: 2, output: 10, cacheRead: 0.10),
        openAI("gpt-6.2-astra", input: 8, output: 40, cacheRead: 0.40),
        openAI("gpt-6.1-terra", input: 1, output: 5, cacheRead: 0.05),
        openAI("gpt-6.1-sol", input: 2, output: 10, cacheRead: 0.10),
        openAI("gpt-6-astra", input: 10, output: 50, cacheRead: 1),
        openAI("gpt-6-sol", input: 2, output: 10, cacheRead: 0.20),
        openAI("gpt-6-luna", input: 0.10, output: 0.50, cacheRead: 0.01),
        // The published gpt-5.6-sol promotional rate was listed through 2026-11-30.
        openAI("gpt-5.6-sol", input: 4, output: 20, cacheRead: 0.40),
        openAI("gpt-5.6-terra", input: 2, output: 12, cacheRead: 0.20),
        openAI("gpt-5.6-luna", input: 0.20, output: 1.20, cacheRead: 0.02),
        openAI("gpt-5.5", input: 5, output: 30, cacheRead: 0.50),
        ModelPrice(vendor: "anthropic", family: "opus", match: ["opus-5-5", "opus-5.5"],
                   input: 4, output: 20, cacheRead: 0.20, cacheWrite: 5),
        ModelPrice(vendor: "anthropic", family: "sonnet", match: ["sonnet-5-5", "sonnet-5.5"],
                   input: 2, output: 10, cacheRead: 0.10, cacheWrite: 2.50),
        // Haiku 5.5's base rate applies up to 100k prompt tokens. Aggregated usage has no per-prompt tier.
        ModelPrice(vendor: "anthropic", family: "haiku", match: ["haiku-5-5", "haiku-5.5"],
                   input: 0.10, output: 0.50, cacheRead: 0.01, cacheWrite: 0.125),
        ModelPrice(vendor: "anthropic", family: "opus", match: ["opus"],
                   input: 5, output: 25, cacheRead: 0.50, cacheWrite: 6.25),
        ModelPrice(vendor: "anthropic", family: "sonnet", match: ["sonnet"],
                   input: 3, output: 15, cacheRead: 0.30, cacheWrite: 3.75),
        ModelPrice(vendor: "anthropic", family: "haiku", match: ["haiku"],
                   input: 1, output: 5, cacheRead: 0.10, cacheWrite: 1.25),
    ])

    public func price(model: String) -> ModelPrice? {
        let id = model.lowercased()
        guard !id.isEmpty, id != "default" else { return nil }
        return prices.first { price in price.match.contains { id.contains($0) } }
    }

    public func cost(_ totals: UsageTotals, model: String) -> Double? {
        guard let price = price(model: model) else { return nil }
        return (
            Double(totals.inputTokens) * price.input
            + Double(totals.outputTokens) * price.output
            + Double(totals.cacheReadTokens) * price.cacheRead
            + Double(totals.cacheWriteTokens) * price.cacheWrite
        ) / 1_000_000
    }

    private static func openAI(_ model: String, input: Double, output: Double, cacheRead: Double) -> ModelPrice {
        ModelPrice(vendor: "openai", family: model, match: [model], input: input, output: output,
                   cacheRead: cacheRead, cacheWrite: input)
    }
}
