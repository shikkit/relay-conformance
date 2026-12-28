export interface AlsoFails {
  check: string;
  reason: string;
}

export interface SwitchRow {
  check: string;
  switch: string;
  alsoFails: AlsoFails[];
}

export const SWITCHES: SwitchRow[] = [
  {
    check: "endpoint.chat",
    switch: "ignore-base-path",
    alsoFails: [],
  },
  {
    check: "auth.missing-token",
    switch: "accept-missing-token",
    alsoFails: [
      {
        check: "limits.refuse-before-body-auth",
        reason:
          "a relay that accepts a request without a token cannot refuse it with 401 before reading the body",
      },
      {
        check: "cors.expose",
        reason:
          "the rule's 401 answer needs a request without a token to be refused",
      },
    ],
  },
  {
    check: "auth.not-a-token",
    switch: "accept-garbage",
    alsoFails: [],
  },
  {
    check: "auth.wrong-signature",
    switch: "skip-signature",
    alsoFails: [],
  },
  {
    check: "auth.expired",
    switch: "ignore-exp",
    alsoFails: [],
  },
  {
    check: "auth.not-yet-valid",
    switch: "ignore-nbf",
    alsoFails: [],
  },
  {
    check: "auth.bad-time-claims",
    switch: "accept-bad-time-claims",
    alsoFails: [],
  },
  {
    check: "auth.no-user",
    switch: "accept-no-user",
    alsoFails: [],
  },
  {
    check: "auth.issuer",
    switch: "ignore-issuer",
    alsoFails: [],
  },
  {
    check: "auth.audience",
    switch: "ignore-audience",
    alsoFails: [],
  },
  {
    check: "auth.unusable-key",
    switch: "stop-at-unusable-key",
    alsoFails: [],
  },
  {
    check: "auth.key-server-silent",
    switch: "silent-keys-401",
    alsoFails: [],
  },
  {
    check: "errors.shape",
    switch: "error-type-missing",
    alsoFails: [],
  },
  {
    check: "errors.invalid-request",
    switch: "bad-json-500",
    alsoFails: [],
  },
  {
    check: "limits.request-size",
    switch: "no-size-limit",
    alsoFails: [],
  },
  {
    check: "limits.refuse-before-body-size",
    switch: "buffer-oversized",
    alsoFails: [],
  },
  {
    check: "limits.refuse-before-body-auth",
    switch: "buffer-unauthenticated",
    alsoFails: [],
  },
  {
    check: "errors.no-secrets",
    switch: "token-in-error",
    alsoFails: [],
  },
  {
    check: "forward.no-user-token",
    switch: "forward-authorization",
    alsoFails: [],
  },
  {
    check: "forward.no-conversation-id",
    switch: "forward-conversation-id",
    alsoFails: [],
  },
  {
    check: "forward.max-tokens",
    switch: "no-clamp",
    alsoFails: [],
  },
  {
    check: "forward.fields",
    switch: "drop-temperature",
    alsoFails: [],
  },
  {
    check: "request.required-headers",
    switch: "require-conversation-id",
    alsoFails: [
      {
        check: "records.conversation-id",
        reason:
          "the switch refuses requests whose conversation id is not valid with 400 instead of answering normally",
      },
    ],
  },
  {
    check: "reply.json",
    switch: "change-usage",
    alsoFails: [],
  },
  {
    check: "reply.stream",
    switch: "drop-done",
    alsoFails: [],
  },
  {
    check: "reply.stream-incremental",
    switch: "buffer-stream",
    alsoFails: [],
  },
  {
    check: "reply.stream-crlf",
    switch: "fail-on-crlf",
    alsoFails: [],
  },
  {
    check: "upstream.rate-limited",
    switch: "pass-provider-429",
    alsoFails: [],
  },
  {
    check: "upstream.server-error",
    switch: "pass-provider-500",
    alsoFails: [
      {
        check: "errors.no-secrets",
        reason: "the body it passes on holds the provider key",
      },
    ],
  },
  {
    check: "upstream.error-in-200",
    switch: "pass-error-200",
    alsoFails: [],
  },
  {
    check: "stream.provider-error",
    switch: "forward-stream-error",
    alsoFails: [],
  },
  {
    check: "stream.broken",
    switch: "done-after-break",
    alsoFails: [],
  },
  {
    check: "stream.silent",
    switch: "no-frame-on-silence",
    alsoFails: [],
  },
  {
    check: "upstream.timeout",
    switch: "keep-slot-on-timeout",
    alsoFails: [],
  },
  {
    check: "limits.per-user",
    switch: "no-reset-at",
    alsoFails: [],
  },
  {
    check: "limits.turn-grace",
    switch: "grace-not-renewed",
    alsoFails: [],
  },
  {
    check: "limits.concurrency",
    switch: "no-retry-after-concurrency",
    alsoFails: [],
  },
  {
    check: "limits.kill-switch",
    switch: "ignore-kill-switch",
    alsoFails: [],
  },
  {
    check: "limits.admitted-users",
    switch: "admit-everyone",
    alsoFails: [],
  },
  {
    check: "limits.tenant",
    switch: "tenant-wrong-code",
    alsoFails: [],
  },
  {
    check: "estimate.broken-reply",
    switch: "estimate-by-characters",
    alsoFails: [],
  },
  {
    check: "estimate.stopped-reply",
    switch: "estimate-zero-when-stopped",
    alsoFails: [],
  },
  {
    check: "estimate.counts-toward-limit",
    switch: "estimate-not-counted",
    alsoFails: [],
  },
  {
    check: "cors.preflight",
    switch: "fixed-header-list",
    alsoFails: [],
  },
  {
    check: "cors.many-headers",
    switch: "error-on-many-headers",
    alsoFails: [],
  },
  {
    check: "cors.other-origin",
    switch: "allow-any-origin",
    alsoFails: [],
  },
  {
    check: "cors.expose",
    switch: "no-expose",
    alsoFails: [],
  },
  {
    check: "cors.no-wildcard",
    switch: "wildcard-on-errors",
    alsoFails: [],
  },
  {
    check: "reports.accepted",
    switch: "report-200",
    alsoFails: [],
  },
  {
    check: "reports.bad-body",
    switch: "accept-any-report",
    alsoFails: [],
  },
  {
    check: "reports.too-large",
    switch: "no-report-size-limit",
    alsoFails: [],
  },
  {
    check: "reports.token",
    switch: "reports-without-token",
    alsoFails: [],
  },
  {
    check: "reports.kill-switch",
    switch: "kill-switch-refuses-reports",
    alsoFails: [],
  },
  {
    check: "reports.at-limit",
    switch: "limit-refuses-reports",
    alsoFails: [],
  },
  {
    check: "reports.no-slot",
    switch: "reports-take-slot",
    alsoFails: [],
  },
  {
    check: "actions-off.list",
    switch: "cacheable-actions",
    alsoFails: [],
  },
  {
    check: "actions-off.token",
    switch: "actions-without-token",
    alsoFails: [],
  },
  {
    check: "actions-off.kill-switch",
    switch: "actions-ignore-kill-switch",
    alsoFails: [],
  },
  {
    check: "actions-off.not-admitted",
    switch: "actions-ignore-admission",
    alsoFails: [],
  },
  {
    check: "actions-off.at-limit",
    switch: "limit-refuses-actions",
    alsoFails: [],
  },
  {
    check: "actions-off.no-slot",
    switch: "actions-take-slot",
    alsoFails: [],
  },
  {
    check: "records.request-id",
    switch: "other-request-id",
    alsoFails: [],
  },
  {
    check: "records.one-per-request",
    switch: "no-record-for-401",
    alsoFails: [
      {
        check: "records.request-id",
        reason: "401 answers carried the request id header but have no record",
      },
    ],
  },
  {
    check: "records.identity",
    switch: "record-wrong-conversation",
    alsoFails: [],
  },
  {
    check: "records.conversation-id",
    switch: "record-any-conversation",
    alsoFails: [],
  },
  {
    check: "records.kind",
    switch: "summary-as-continuation",
    alsoFails: [],
  },
  {
    check: "records.tokens",
    switch: "record-swapped-tokens",
    alsoFails: [],
  },
  {
    check: "records.outcome",
    switch: "record-failed-as-completed",
    alsoFails: [],
  },
  {
    check: "records.ending",
    switch: "ending-always-complete",
    alsoFails: [],
  },
  {
    check: "records.actions",
    switch: "record-unoffered-name",
    alsoFails: [],
  },
  {
    check: "records.no-content",
    switch: "record-message-text",
    alsoFails: [],
  },
  {
    check: "records.other-fields",
    switch: "record-wrong-model",
    alsoFails: [],
  },
  {
    check: "interactions.count",
    switch: "count-every-call",
    alsoFails: [],
  },
  {
    check: "content.message-text",
    switch: "no-message-record",
    alsoFails: [
      {
        check: "content.message-cut",
        reason: "no record means no cut text to find",
      },
    ],
  },
  {
    check: "content.message-permission",
    switch: "ignore-message-permission",
    alsoFails: [],
  },
  {
    check: "content.message-scope",
    switch: "record-earlier-messages",
    alsoFails: [],
  },
  {
    check: "content.message-cut",
    switch: "no-text-cut",
    alsoFails: [],
  },
  {
    check: "content.message-called",
    switch: "record-refused-text",
    alsoFails: [],
  },
  {
    check: "content.message-only",
    switch: "message-setting-records-actions",
    alsoFails: [],
  },
  {
    check: "content.action-record",
    switch: "drop-action-content",
    alsoFails: [],
  },
  {
    check: "content.action-only",
    switch: "action-setting-records-messages",
    alsoFails: [],
  },
  {
    check: "content.no-secrets",
    switch: "record-token-in-content",
    alsoFails: [],
  },
  {
    check: "reports.offered",
    switch: "reports-offered-200",
    alsoFails: [],
  },
  {
    check: "actions-off.offered",
    switch: "actions-offered-200",
    alsoFails: [],
  },
];
