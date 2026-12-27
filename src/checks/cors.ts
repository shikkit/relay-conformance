import { RelayFailure, type CheckContext, type CheckDefinition } from "./list.ts";
import {
  chatBody,
  describeResponse,
  headerHasToken,
  headerValue,
  makeToken,
  registerReply,
} from "./common.ts";
import type { HttpResult } from "../http/client.ts";

const ASKED_HEADERS = [
  "authorization",
  "content-type",
  "x-shikkit-conversation-id",
  "x-rc-extra",
];

async function preflight(
  ctx: CheckContext,
  path: string,
  origin: string,
  method: string,
  requestedHeaders: string[],
): Promise<HttpResult> {
  return ctx.client.request({
    method: "OPTIONS",
    path,
    headers: {
      Origin: origin,
      "Access-Control-Request-Method": method,
      "Access-Control-Request-Headers": requestedHeaders.join(", "),
    },
  });
}

function ensurePreflight(
  res: HttpResult,
  origin: string,
  method: string,
  requestedHeaders: string[],
  label: string,
): void {
  if (res.status === undefined || res.status >= 400) {
    throw new RelayFailure(
      `${label}: a preflight answered below 400`,
      describeResponse(res),
    );
  }
  const allowOrigin = headerValue(res.headers, "Access-Control-Allow-Origin");
  if (allowOrigin !== origin) {
    throw new RelayFailure(
      `${label}: Access-Control-Allow-Origin is ${origin}`,
      `it was ${String(allowOrigin)}`,
    );
  }
  const allowHeaders = headerValue(res.headers, "Access-Control-Allow-Headers");
  for (const name of requestedHeaders) {
    if (!headerHasToken(allowHeaders, name)) {
      throw new RelayFailure(
        `${label}: every asked header is listed by name (${requestedHeaders.join(", ")})`,
        `Access-Control-Allow-Headers was ${String(allowHeaders)}`,
      );
    }
  }
  const allowMethods = headerValue(res.headers, "Access-Control-Allow-Methods");
  if (!headerHasToken(allowMethods, method)) {
    throw new RelayFailure(
      `${label}: Access-Control-Allow-Methods lists ${method}`,
      `it was ${String(allowMethods)}`,
    );
  }
}

export const corsPreflight: CheckDefinition = {
  id: "cors.preflight",
  title: "An allowed origin's preflight grants the origin, each asked header and the path's method",
  contract: "wire.relay",
  version: "1.10.1",
  section: "1",
  levels: ["full"],
  stage: "parallel",
  optional: "cors",
  async notOffered(ctx) {
    const res = await preflight(
      ctx,
      "/chat/completions",
      ctx.origin,
      "POST",
      ["authorization", "content-type"],
    );
    const allowOrigin = headerValue(res.headers, "Access-Control-Allow-Origin");
    const offered = allowOrigin !== undefined && allowOrigin.length > 0;
    return { offered, observed: `Access-Control-Allow-Origin was ${String(allowOrigin)}` };
  },
  async run(ctx) {
    const paths: { path: string; method: string; label: string }[] = [
      { path: "/chat/completions", method: "POST", label: "POST /chat/completions" },
    ];
    if (ctx.setup.optional.reports === true) {
      paths.push({ path: "/events", method: "POST", label: "POST /events" });
    }
    if (ctx.setup.optional.actionsOff === true) {
      paths.push({ path: "/allowances", method: "GET", label: "GET /allowances" });
    }
    for (const item of paths) {
      const res = await preflight(
        ctx,
        item.path,
        ctx.origin,
        item.method,
        ASKED_HEADERS,
      );
      ensurePreflight(res, ctx.origin, item.method, ASKED_HEADERS, item.label);
    }
    return { result: "passed" };
  },
};

async function corsNotOfferedProbe(ctx: CheckContext) {
  const res = await preflight(
    ctx,
    "/chat/completions",
    ctx.origin,
    "POST",
    ["authorization", "content-type"],
  );
  const allowOrigin = headerValue(res.headers, "Access-Control-Allow-Origin");
  const offered = allowOrigin !== undefined && allowOrigin.length > 0;
  return { offered, observed: `Access-Control-Allow-Origin was ${String(allowOrigin)}` };
}

export const corsManyHeaders: CheckDefinition = {
  id: "cors.many-headers",
  title: "A preflight asking 60 headers, one 101 characters long, still succeeds for an allowed origin",
  contract: "wire.relay",
  version: "1.10.1",
  section: "1",
  levels: ["full"],
  stage: "parallel",
  optional: "cors",
  notOffered: corsNotOfferedProbe,
  async run(ctx) {
    const headers: string[] = [];
    for (let i = 0; i < 59; i++) headers.push(`x-rc-${i}`);
    headers.push(`x-long-${"a".repeat(94)}`);
    const res = await preflight(
      ctx,
      "/chat/completions",
      ctx.origin,
      "POST",
      headers,
    );
    if (res.status === undefined || res.status >= 400) {
      throw new RelayFailure(
        "a preflight asking 60 requested headers is answered below 400",
        describeResponse(res),
      );
    }
    const allowOrigin = headerValue(res.headers, "Access-Control-Allow-Origin");
    if (allowOrigin !== ctx.origin) {
      throw new RelayFailure(
        `a preflight asking 60 requested headers allows ${ctx.origin}`,
        `Access-Control-Allow-Origin was ${String(allowOrigin)}`,
      );
    }
    return { result: "passed" };
  },
};

export const corsOtherOrigin: CheckDefinition = {
  id: "cors.other-origin",
  title: "A preflight and a request from another origin never get Access-Control-Allow-Origin naming it",
  contract: "wire.relay",
  version: "1.10.1",
  section: "1",
  levels: ["full", "quick"],
  stage: "parallel",
  async run(ctx) {
    const other =
      ctx.origin === "https://other-origin.invalid"
        ? "https://another-origin.invalid"
        : "https://other-origin.invalid";
    const pre = await preflight(
      ctx,
      "/chat/completions",
      other,
      "POST",
      ["authorization", "content-type"],
    );
    const preAllow = headerValue(pre.headers, "Access-Control-Allow-Origin");
    if (preAllow === other) {
      throw new RelayFailure(
        "no Access-Control-Allow-Origin names the other origin",
        `the preflight allowed ${preAllow}`,
      );
    }
    const behavior = registerReply(ctx);
    const token = makeToken(ctx);
    const res = await ctx.client.chat(chatBody(behavior.marker), {
      token,
      user: ctx.user,
      origin: other,
    });
    const allow = headerValue(res.headers, "Access-Control-Allow-Origin");
    if (allow === other) {
      throw new RelayFailure(
        "no Access-Control-Allow-Origin names the other origin",
        `the response allowed ${allow}`,
      );
    }
    return { result: "passed" };
  },
};

export const corsExpose: CheckDefinition = {
  id: "cors.expose",
  title: "Responses to the allowed origin expose X-ShikKit-Request-Id and Retry-After on 200 and 401",
  contract: "wire.relay",
  version: "1.10.1",
  section: "1",
  levels: ["full"],
  stage: "parallel",
  optional: "cors",
  notOffered: corsNotOfferedProbe,
  async run(ctx) {
    const okBehavior = registerReply(ctx);
    const token = makeToken(ctx);
    const ok = await ctx.client.chat(chatBody(okBehavior.marker), {
      token,
      user: ctx.user,
      origin: ctx.origin,
    });
    const mkMissing = registerReply(ctx);
    const unauthorized = await ctx.client.chat(chatBody(mkMissing.marker), {
      user: ctx.user,
      origin: ctx.origin,
    });
    for (const [label, res, status] of [
      ["a 200", ok, 200],
      ["a 401", unauthorized, 401],
    ] as const) {
      if (res.status !== status) {
        throw new RelayFailure(
          `${label} answer to the allowed origin`,
          describeResponse(res),
        );
      }
      const allow = headerValue(res.headers, "Access-Control-Allow-Origin");
      if (allow !== ctx.origin) {
        throw new RelayFailure(
          `${label} answer allows ${ctx.origin}`,
          `Access-Control-Allow-Origin was ${String(allow)}`,
        );
      }
      const expose = headerValue(res.headers, "Access-Control-Expose-Headers");
      for (const name of ["X-ShikKit-Request-Id", "Retry-After"]) {
        if (!headerHasToken(expose, name)) {
          throw new RelayFailure(
            `${label} answer exposes ${name} to the allowed origin`,
            `Access-Control-Expose-Headers was ${String(expose)}`,
          );
        }
      }
    }
    return { result: "passed" };
  },
};

export const corsNoWildcard: CheckDefinition = {
  id: "cors.no-wildcard",
  title: "No answer in the run has Access-Control-Allow-Origin: *",
  contract: "wire.relay",
  version: "1.10.1",
  section: "1",
  levels: ["full"],
  stage: "final",
  run(ctx) {
    for (const exchange of ctx.ledger.exchanges) {
      const headers = exchange.answered?.headers;
      if (!headers) continue;
      const allow = headerValue(headers, "Access-Control-Allow-Origin");
      if (allow === "*") {
        throw new RelayFailure(
          "no answer has Access-Control-Allow-Origin: *",
          `request ${exchange.id} to ${exchange.sent.path} answered with *`,
        );
      }
    }
    return { result: "passed" };
  },
};

export const corsChecks: CheckDefinition[] = [
  corsPreflight,
  corsManyHeaders,
  corsOtherOrigin,
  corsExpose,
  corsNoWildcard,
];
