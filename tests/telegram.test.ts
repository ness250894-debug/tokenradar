import * as net from "net";
import { describe, expect, it, vi } from "vitest";
import {
  buildTelegramMediaCaption,
  buildTelegramResearchFooter,
  createTelegramApi,
  createTelegramHttpsAgent,
  createTelegramResearchKeyboard,
  createTelegramTransportRetryTransformer,
  getTelegramHtmlTextLength,
  getTelegramResearchCtaText,
  isPreConnectTelegramTransportError,
  isTelegramCreateOutcomeUnknownError,
  requireTelegramMessageId,
  sanitizeHtmlForTelegram,
} from "../src/lib/telegram";

describe("isTelegramCreateOutcomeUnknownError", () => {
  it("recognizes a grammY-shaped 502 response as ambiguous", () => {
    expect(isTelegramCreateOutcomeUnknownError(Object.assign(
      new Error("Call to sendPhoto failed! (502: Bad Gateway)"),
      { error_code: 502 },
    ))).toBe(true);
  });

  it("treats a successful-looking create without a usable message ID as ambiguous", () => {
    expect(() => requireTelegramMessageId({ message_id: undefined }, "sendPhoto"))
      .toThrowError(expect.objectContaining({ name: "TelegramCreateOutcomeUnknownError" }));
    expect(() => requireTelegramMessageId({ message_id: 0 }, "sendMessage"))
      .toThrowError(expect.objectContaining({ name: "TelegramCreateOutcomeUnknownError" }));
  });

  it("does not classify a definitive 400 rejection as ambiguous", () => {
    expect(isTelegramCreateOutcomeUnknownError(Object.assign(
      new Error("400: Bad Request: caption too long"),
      { error_code: 400 },
    ))).toBe(false);
  });

  it("recognizes grammY HttpError-shaped transport failures as ambiguous", () => {
    const error = Object.assign(new Error("Network request for 'sendPhoto' failed!"), {
      name: "HttpError",
      error: new TypeError("fetch failed"),
    });
    expect(isTelegramCreateOutcomeUnknownError(error)).toBe(true);
  });

  it("does not treat provably pre-connect HttpError failures as ambiguous", () => {
    const dnsError = Object.assign(new Error("Network request for 'sendPoll' failed!"), {
      name: "HttpError",
      error: Object.assign(new Error("getaddrinfo ENOTFOUND api.telegram.org"), {
        code: "ENOTFOUND",
      }),
    });
    const happyEyeballsPreConnectError = Object.assign(new Error("Network request for 'sendPoll' failed!"), {
      name: "HttpError",
      error: Object.assign(new Error("connect failed"), {
        errors: [
          Object.assign(new Error("connect ENETUNREACH"), { code: "ENETUNREACH" }),
          Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
        ],
      }),
    });

    expect(isPreConnectTelegramTransportError(dnsError)).toBe(true);
    expect(isTelegramCreateOutcomeUnknownError(dnsError)).toBe(false);
    expect(isPreConnectTelegramTransportError(happyEyeballsPreConnectError)).toBe(true);
    expect(isTelegramCreateOutcomeUnknownError(happyEyeballsPreConnectError)).toBe(false);
  });

  it("treats post-connect or mixed AggregateError transport failures as ambiguous", () => {
    const resetError = Object.assign(new Error("Network request for 'sendPoll' failed!"), {
      name: "HttpError",
      error: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    });
    const mixedAggregateError = Object.assign(new Error("Network request for 'sendPoll' failed!"), {
      name: "HttpError",
      error: Object.assign(new Error("connect failed"), {
        errors: [
          Object.assign(new Error("connect ENETUNREACH"), { code: "ENETUNREACH" }),
          Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }),
        ],
      }),
    });

    expect(isPreConnectTelegramTransportError(resetError)).toBe(false);
    expect(isTelegramCreateOutcomeUnknownError(resetError)).toBe(true);
    expect(isPreConnectTelegramTransportError(mixedAggregateError)).toBe(false);
    expect(isTelegramCreateOutcomeUnknownError(mixedAggregateError)).toBe(true);
  });

  it("treats explicit connect-phase ETIMEDOUT and connect AggregateErrors as pre-connect, but not read timeouts", () => {
    const connectTimeout = Object.assign(new Error("Network request for 'sendPhoto' failed!"), {
      name: "HttpError",
      error: Object.assign(new Error("request to https://api.telegram.org/bot123:SECRET/sendPhoto failed, reason: connect ETIMEDOUT"), {
        code: "ETIMEDOUT",
        erroredSysCall: "connect",
      }),
    });
    const aggregateConnectTimeout = Object.assign(new Error("Network request for 'sendPhoto' failed!"), {
      name: "HttpError",
      error: Object.assign(new Error("request to https://api.telegram.org/bot123:SECRET/sendPhoto failed, reason:"), {
        code: "ETIMEDOUT",
        cause: Object.assign(new Error(""), {
          errors: [
            Object.assign(new Error("connect ETIMEDOUT 2001:67c:4e8:f004::9:443"), {
              code: "ETIMEDOUT",
              syscall: "connect",
            }),
            Object.assign(new Error("connect ECONNREFUSED 149.154.167.220:443"), {
              code: "ECONNREFUSED",
              syscall: "connect",
            }),
          ],
        }),
      }),
    });
    const readTimeout = Object.assign(new Error("Network request for 'sendPhoto' failed!"), {
      name: "HttpError",
      error: Object.assign(new Error("request to https://api.telegram.org/bot123:SECRET/sendPhoto failed, reason: read ETIMEDOUT"), {
        code: "ETIMEDOUT",
        erroredSysCall: "read",
      }),
    });

    expect(isPreConnectTelegramTransportError(connectTimeout)).toBe(true);
    expect(isTelegramCreateOutcomeUnknownError(connectTimeout)).toBe(false);
    expect(isPreConnectTelegramTransportError(aggregateConnectTimeout)).toBe(true);
    expect(isTelegramCreateOutcomeUnknownError(aggregateConnectTimeout)).toBe(false);
    expect(isPreConnectTelegramTransportError(readTimeout)).toBe(false);
    expect(isTelegramCreateOutcomeUnknownError(readTimeout)).toBe(true);
  });

  it("does not treat ordinary nested errors or unrelated 5xx-looking numbers as ambiguous", () => {
    expect(isTelegramCreateOutcomeUnknownError({
      error_code: 400,
      error: new Error("validation failed"),
    })).toBe(false);
    expect(isTelegramCreateOutcomeUnknownError(new Error("Caption supports up to 512 characters.")))
      .toBe(false);
  });
});

describe("createTelegramTransportRetryTransformer", () => {
  it("retries provably pre-connect HttpError failures and succeeds on recovery", async () => {
    const transformer = createTelegramTransportRetryTransformer(3, 0);
    const prev = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error("Network request for 'sendPoll' failed!"), {
          name: "HttpError",
          error: Object.assign(new Error("getaddrinfo EAI_AGAIN api.telegram.org"), {
            code: "EAI_AGAIN",
          }),
        }),
      )
      .mockResolvedValueOnce({ ok: true, result: { message_id: 99 } });

    const response = await transformer(prev, "sendPoll", {
      chat_id: "@tokenradar",
      question: "Test?",
      options: [{ text: "A" }, { text: "B" }],
    });

    expect(response).toEqual({ ok: true, result: { message_id: 99 } });
    expect(prev).toHaveBeenCalledTimes(2);
  });

  it("does not retry ambiguous HttpError failures and attaches redacted diagnostics", async () => {
    const transformer = createTelegramTransportRetryTransformer(3, 0);
    const prev = vi.fn().mockRejectedValueOnce(
      Object.assign(new Error("Network request for 'sendPoll' failed!"), {
        name: "HttpError",
        error: Object.assign(
          new Error("request to https://api.telegram.org/bot123456:ABC_SECRET/sendPoll failed, reason: read ECONNRESET"),
          { code: "ECONNRESET" },
        ),
      }),
    );

    let thrown: unknown;
    try {
      await transformer(prev, "sendPoll", {
        chat_id: "@tokenradar",
        question: "Test?",
        options: [{ text: "A" }, { text: "B" }],
      });
    } catch (error) {
      thrown = error;
    }

    expect(prev).toHaveBeenCalledTimes(1);
    expect(thrown).toBeInstanceOf(Error);
    const err = thrown as Error;
    expect(err.message).toContain("ECONNRESET");
    expect(err.message).toContain("https://api.telegram.org/bot[REDACTED]/sendPoll");
    expect(err.message).not.toContain("123456:ABC_SECRET");
  });

  it("retries connect-phase ETIMEDOUT FetchErrors and captures raw AggregateError causes via TelegramHttpsAgent", async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => server.close(() => resolve()));

    let lookupAttempts = 0;
    const agent = createTelegramHttpsAgent({
      keepAlive: false,
      lookup: (_hostname, _options, callback) => {
        lookupAttempts += 1;
        // Returning multiple loopback entries forces Node's autoSelectFamily path to emit
        // an AggregateError with an empty message that node-fetch strips on FetchError.
        callback(null, [
          { address: "127.0.0.1", family: 4 },
          { address: "127.0.0.1", family: 4 },
        ]);
      },
    });
    const api = createTelegramApi("123456:SECRET_TOKEN", {
      apiRoot: `https://api.telegram.org:${port}`,
      agent,
      retryBaseDelayMs: 0,
    });

    let thrown: unknown;
    try {
      await api.sendMessage("@tokenradar", "Test");
    } catch (error) {
      thrown = error;
    }

    expect(lookupAttempts).toBe(3);
    expect(isTelegramCreateOutcomeUnknownError(thrown)).toBe(false);
    expect(thrown).toBeInstanceOf(Error);
    const err = thrown as Error;
    expect(err.message).toContain("ECONNREFUSED");
    expect(err.message).not.toContain("123456:SECRET_TOKEN");
  });
});
import { getTelegramFooter, SOCIAL_PLATFORM_LIMITS } from "../src/lib/config";

describe("sanitizeHtmlForTelegram", () => {
  it("preserves safe Telegram HTML tags", () => {
    const html = '<b>Bold</b> <a href="https://tokenradar.co">TokenRadar</a>';
    const result = sanitizeHtmlForTelegram(html);

    expect(result).toContain("<b>Bold</b>");
    expect(result).toContain('<a href="https://tokenradar.co">TokenRadar</a>');
  });

  it("removes unsafe link protocols and tag attributes", () => {
    const html = '<a href="javascript:alert(1)">bad</a><b onclick="alert(2)">safe</b>';
    const result = sanitizeHtmlForTelegram(html);

    expect(result).not.toContain("javascript:");
    expect(result).not.toContain("onclick");
    expect(result).toContain("bad");
    expect(result).toContain("<b>safe</b>");
  });

  it("closes deeply nested malformed allowed tags", () => {
    const html = "<b><i><tg-spoiler>Risk note";
    const result = sanitizeHtmlForTelegram(html);

    expect(result).toBe("<b><i><tg-spoiler>Risk note</tg-spoiler></i></b>");
  });

  it("repairs crossed allowed tags into valid Telegram HTML nesting", () => {
    const html = "<b><i>Crossed</b> tags</i>";
    const result = sanitizeHtmlForTelegram(html);

    expect(result).toBe("<b><i>Crossed</i></b> tags");
  });

  it("preserves the premium Telegram research footer", () => {
    const footer = getTelegramFooter("river");
    const result = sanitizeHtmlForTelegram(footer);

    expect(result).toContain('<a href="https://tokenradar.co">');
    expect(result).not.toContain("linktr.ee");
    expect(result).toContain("TokenRadar Research Desk</a>");
    expect(result).toContain("Research read, not financial advice.");
    expect(result).toContain("Confirm liquidity, risk, and invalidation.");
    expect(result).not.toContain("Trade on top exchanges");
  });

  it("accepts a tracked first-party deep link in the footer", () => {
    const footer = getTelegramFooter(
      "btc",
      "https://tokenradar.co/bitcoin?utm_source=telegram&utm_medium=social&utm_content=btc-brief",
    );

    expect(footer).toContain("utm_content=btc-brief");
    expect(footer).toContain("TokenRadar Research Desk");

    const sanitized = sanitizeHtmlForTelegram(footer);
    expect(sanitized).toContain(
      "utm_source=telegram&amp;utm_medium=social&amp;utm_content=btc-brief",
    );
    expect(sanitized).not.toContain("&amp;amp;");
  });

  it("normalizes legacy nested href entities before the final Telegram encoding pass", () => {
    const result = sanitizeHtmlForTelegram(
      '<a href="https://tokenradar.co/bitcoin?utm_source=telegram&amp;amp;utm_medium=social">Research</a>',
    );

    expect(result).toBe(
      '<a href="https://tokenradar.co/bitcoin?utm_source=telegram&amp;utm_medium=social">Research</a>',
    );
  });

  it("builds direct, benefit-led research footers and keyboards", () => {
    const trackedUrl = "https://tokenradar.co/bitcoin?utm_source=telegram&utm_medium=social";
    const options = {
      url: trackedUrl,
      surface: "token" as const,
      symbol: "btc",
      hasTokenPage: true,
      hashtags: ["#BTC", "not-a-hashtag"],
    };
    const footer = sanitizeHtmlForTelegram(buildTelegramResearchFooter(options));
    const keyboard = createTelegramResearchKeyboard(options);

    expect(getTelegramResearchCtaText(options)).toBe("Review $BTC research data");
    expect(footer).toContain("Review $BTC research data</a>");
    expect(footer).toContain("Point-in-time research.");
    expect(footer).toContain("#BTC");
    expect(footer).not.toContain("not-a-hashtag");
    expect(footer).not.toContain("&amp;amp;");
    expect(keyboard.inline_keyboard).toEqual([[
      { text: "Review $BTC research data", url: trackedUrl },
    ]]);
  });

  it("keeps media captions within Telegram's parsed text limit with the footer intact", () => {
    const longBody = [
      "$RIVER is building a chain-abstraction stablecoin system for cross-chain collateral and yield without bridging.",
      "This sentence is intentionally long enough to force a clean trim before the footer is appended.",
      "The old path added an ellipsis here and could hide the footer.",
    ].join(" ");
    const caption = buildTelegramMediaCaption(longBody, getTelegramFooter("river"), {
      maxLength: SOCIAL_PLATFORM_LIMITS.TELEGRAM.CAPTION_LIMIT,
      bodyMaxLength: 120,
    });

    expect(getTelegramHtmlTextLength(caption)).toBeLessThanOrEqual(SOCIAL_PLATFORM_LIMITS.TELEGRAM.CAPTION_LIMIT);
    expect(caption).toContain("TokenRadar Research Desk");
    expect(caption).toContain("Research read, not financial advice.");
    expect(caption).toContain("Confirm liquidity, risk, and invalidation.");
    expect(caption).toContain("#RIVER #Crypto");
    expect(caption).not.toContain("...");
  });

  it("strips nested markup when calculating Telegram HTML text length", () => {
    expect(getTelegramHtmlTextLength("<b><scr<b>ipt>Hello</script></b>")).toBe(5);
    expect(sanitizeHtmlForTelegram("<scr<script>ipt>Hello</script>")).not.toContain("<script");
  });
});
