# relay-conformance

Checks from the outside that a relay follows the ShikKit relay contract.

## Two levels

- **Full:** the relay runs in a test setup whose provider is the suite's fake provider, and the suite reads back the records the relay wrote.
- **Quick:** a URL and a token, against any running relay.

Only a passed full level means "conformant".

### Full level

```text
node src/cli.ts full <setup file> [--report file.json]
```

The full level starts (or reaches) the relay arrangements described in the setup file, plays its provider and key server, runs every rule it can, and prints one result per rule with a verdict. Exit code `0` means `conformant`; `1` means at least one rule failed; `2` means the run could not finish (usage, setup, first step, run limit, interrupt, or no failure but an unchecked rule that prevents `conformant`).

### Quick level

```text
RELAY_TOKEN=<token> node src/cli.ts quick <base url> [--report file.json] --accept-cost
```

The quick level needs only a relay address and a token. The token is read from `RELAY_TOKEN`; a token on the command line is refused. Before sending anything the suite says that the requests may reach a real model and cost money, and that at most 2 requests can reach the model with very short replies. Without `--accept-cost` it sends nothing and exits `2`.

The quick level sends at most 9 requests: 3 bad-token chat requests, 1 unknown-origin preflight, 1 unknown-origin request without a token, `POST /events` and `GET /allowances` without a token, and then 2 requests with the token. Every chat request asks for `max_tokens: 16`. A complaint response from one of the last 2 (for example `429` or `503`) is reported as `not checked` with its code; a wrong-shaped `200` is `failed`. The quick verdict is `nothing failed`, `failed` or `incomplete` (exit `0`, `1` or `2`). It never says `conformant`.

## Setup file

The full level is configured by one JSON file. The complete working example for the open-source reference relay is [`setups/reference-relay.json`](setups/reference-relay.json). Its shape is:

```json
{
  "arrangements": {
    "main": {
      "command": "../.relay/server",
      "args": [],
      "env": {
        "AUTH_MODE": "jwks",
        "JWKS_URL": "{jwksUrl}",
        "JWT_ISSUER": "{issuer}",
        "JWT_AUDIENCE": "{audience}",
        "UPSTREAM_BASE_URL": "{providerUrl}",
        "PROVIDER_API_KEY": "{providerKey}",
        "MODEL": "relay-conformance",
        "PORT": "{port}",
        "BASE_PATH": "/x/v1",
        "LIMIT_TOKENS": "100",
        "MAX_OUTPUT_TOKENS": "64",
        "MAX_REQUEST_BYTES": "4096",
        "MAX_CONCURRENT_PER_USER": "2",
        "TURN_GRACE_CALLS": "4",
        "TURN_GRACE_SECONDS": "4",
        "UPSTREAM_TIMEOUT_SECONDS": "2",
        "STREAM_IDLE_TIMEOUT_SECONDS": "2",
        "CORS_ALLOWED_ORIGINS": "{origin}",
        "ACTIONS_OFF": "pay"
      },
      "baseUrl": "http://127.0.0.1:{port}/x/v1"
    }
  },
  "records": { "from": "stdout", "interactionField": "interaction" },
  "declared": {
    "maxTokens": 64,
    "tokensPerUser": 100,
    "requestsAtOnce": 2,
    "maxRequestBytes": 4096,
    "turnGraceCalls": 4,
    "turnGraceSeconds": 4,
    "providerTimeoutSeconds": 2,
    "streamSilenceSeconds": 2,
    "keyWaitSeconds": 10
  },
  "optional": {
    "cors": true,
    "reports": true,
    "actionsOff": true,
    "turnGrace": true,
    "admittedUsers": true,
    "interactions": false,
    "tenantLimits": false,
    "requestId": true,
    "recordedMessages": true,
    "recordedActionContent": true
  },
  "origin": "https://app.example",
  "limits": {
    "runSeconds": 120,
    "requestSeconds": 15,
    "startSeconds": 20,
    "recordSeconds": 5,
    "toleranceSeconds": 3
  }
}
```

- An arrangement is either `{ "baseUrl" }` alone (the relay already runs) or `{ "command", "args", "env", "baseUrl" }`. `command` is relative to the setup file's folder, which is also the child's working directory.
- Arrangements are `main`, `switched_off` (kill switch active), `admitted_users` (only `{admittedUser}` is admitted), `silent_keys` (uses `{silentJwksUrl}`), and optional `tenant_at_limit`, `messages_on` and `action_content_on`. `messages_on` has the message-recording setting on and the action-content setting off, and must accept at least 32768 request bytes because the cut checks send long messages. `action_content_on` has the action-content setting on and the message-recording setting off.
- `tokens` defaults to `keyset` with issuer `https://relay-conformance.invalid`, audience `relay-conformance` and user claim `sub`. `claims` may not override `exp`, `nbf`, `iat` or the user claim. `shared_secret` needs arrangements that start a relay. The suite then signs tokens with HS256, and `{sharedSecret}` is the key in base64url: the relay must decode it and use the 32 bytes, not the text.
- Placeholders filled per arrangement: `{port}`, `{providerUrl}`, `{providerKey}`, `{jwksUrl}`, `{silentJwksUrl}`, `{issuer}`, `{audience}`, `{sharedSecret}`, `{origin}`, `{admittedUser}`.
- Unknown keys, wrong types or an unreadable file stop the run before any request (exit `2`).
- A missing `declared` value or optional entry makes only the rules that need it `not checked`.

## Records

The contract gives record field names and meanings but no storage format. The suite's own form is one JSON object per line on the relay's stdout (`"records": { "from": "stdout" }`) or in a file (`{ "from": "file", "path": "..." }`). Lines added to a file only after the run started are read. A line that does not parse, or is not an object with at least one of `status`, `outcome`, `userId`, `requestId` or `request`, is not used as a request record. A record with `"request": "other"` is not a chat record. The field names of a request record are those of contract section 14; `interactionField` names the field that says a request opened an interaction.

A record of message text is a JSON line with `"record": "messages"` and the contract's fields `requestId`, `userText`, `replyText` and `textCut` when either text was cut. The suite never counts it as a request record or matches it as a chat record. A record of an action is an activity line whose top level carries `arguments` and `result` and the action's `tool_call_id` or `id`.

Every non-empty line the relay writes is searched for content, whether or not it is a recognised record: the raw line and every decoded string value and key of the parsed JSON are checked, so escaped text is found too. Lines that are not records count against their own total, not against the record total. A line over the size limit or past the total limit is dropped, and then the rules that judge absence are `not checked`.

A relay without records cannot be `conformant`: the rules that need records are `not checked`.

## Optional features

These features are optional: browser origins (`cors`), activity reports (`reports`), switched-off actions (`actionsOff`), turn grace (`turnGrace`), the admitted-users list (`admittedUsers`), interaction counting (`interactions`), tenant limits (`tenantLimits`), the request-id header (`requestId`), recorded message text (`recordedMessages`) and recorded action content (`recordedActionContent`). Everything else must be checked for `conformant`.

In the setup file, `true` means the feature is checked, `false` means its rules are `not offered` (after the not-offered probe where there is one), and leaving it out means its rules are `not checked`. A shared-secret relay reports the four key-set rules as `not offered`.

`recordedMessages: true` needs the `messages_on` arrangement. `recordedActionContent: true` needs the `action_content_on` arrangement and `reports: true`, because action content reaches a relay only in an activity report. Asking for `true` without these is a setup error (exit `2`), before any request is sent. With either setting off, `records.no-content` still checks that no message, reply, argument or result is in the records.

## Rule table

| Rule | Contract | Section | Levels | Optional | What it checks |
|---|---|---|---|---|---|
| `endpoint.chat` | wire.relay 1.11.1 | §1 | full | must-check | The endpoint answers a chat request at the declared base path |
| `auth.missing-token` | auth.relay 1.4.0 | §2 | full, quick | must-check | A request without a token gets 401 unauthenticated |
| `auth.not-a-token` | auth.relay 1.4.0 | §2 | full, quick | must-check | A bearer value that is not a token gets 401 unauthenticated |
| `auth.wrong-signature` | auth.relay 1.4.0 | §2 | full, quick | must-check | A token signed by another key gets 401 unauthenticated |
| `auth.expired` | auth.relay 1.4.0 | §2 | full | must-check | An expired token gets 401 unauthenticated |
| `auth.not-yet-valid` | auth.relay 1.4.0 | §2 | full | must-check | A token not yet valid gets 401 unauthenticated |
| `auth.bad-time-claims` | auth.relay 1.4.0 | §2 | full | must-check | Malformed time claims get 401 unauthenticated |
| `auth.no-user` | auth.relay 1.4.0 | §2 | full | must-check | A token without a user claim gets 401 unauthenticated |
| `auth.issuer` | auth.relay 1.4.0 | §2 | full | must-check | A token of another issuer or without one gets 401 unauthenticated |
| `auth.audience` | auth.relay 1.4.0 | §2 | full | must-check | A token gets 401 unauthenticated unless its audience names the relay |
| `auth.unusable-key` | auth.relay 1.4.0 | §2 | full | must-check | An unusable key in the key set does not stop verification with the other keys |
| `auth.key-server-silent` | auth.relay 1.4.0 | §2 | full | must-check | A silent key server gives 503 auth_unavailable within the key wait limit, then the next request works |
| `errors.shape` | wire.relay 1.11.1 | §4 | full, quick | must-check | Every error answer on chat/completions uses the error body shape with text fields |
| `errors.invalid-request` | wire.relay 1.11.1 | §4 | full | must-check | A body that is not JSON gets 400 invalid_request without a provider call |
| `errors.no-secrets` | wire.relay 1.11.1 | §4 | full, quick | must-check | No error body or stream error frame holds a token, the provider key or a suite address |
| `limits.request-size` | wire.relay 1.11.1 | §4 | full | must-check | A complete request larger than the declared limit gets 413 request_too_large |
| `limits.refuse-before-body-size` | wire.relay 1.11.1 | §4 | full | must-check | A declared oversized body is refused with 413 before the whole body is read |
| `limits.refuse-before-body-auth` | wire.relay 1.11.1 | §4 | full | must-check | A request without a token is refused before the body is read |
| `forward.no-user-token` | wire.relay 1.11.1 | §2 | full | must-check | The user token is not forwarded to the provider |
| `forward.no-conversation-id` | wire.relay 1.11.1 | §2 | full | must-check | The conversation id is not forwarded to the provider |
| `forward.max-tokens` | wire.relay 1.11.1 | §2 | full | must-check | max_tokens is clamped to the relay's ceiling |
| `forward.fields` | wire.relay 1.11.1 | §2 | full | must-check | Messages, tools, tool_choice and temperature reach the provider unchanged |
| `request.required-headers` | wire.relay 1.11.1 | §9 | full | must-check | A chat request with only Authorization and Content-Type gets 200 |
| `reply.json` | wire.relay 1.11.1 | §3 | full, quick | must-check | A non-streamed reply relays the text and usage numbers |
| `reply.stream` | wire.relay 1.11.1 | §3 | full, quick | must-check | A streamed reply relays text, a usage chunk and a final [DONE] |
| `reply.stream-incremental` | wire.relay 1.11.1 | §3 | full | must-check | A streamed reply arrives incrementally rather than buffered |
| `reply.stream-crlf` | wire.relay 1.11.1 | §3 | full | must-check | A provider stream with CRLF line endings is relayed like LF |
| `stream.provider-error` | wire.relay 1.11.1 | §5 | full | must-check | A provider error inside a stream becomes the relay's own upstream_unavailable frame |
| `stream.broken` | wire.relay 1.11.1 | §5 | full | must-check | A provider stream that breaks off ends with the relay's upstream_unavailable frame |
| `stream.silent` | wire.relay 1.11.1 | §5 | full | must-check | A silent provider stream gets an upstream_unavailable frame within the silence limit and its call is closed |
| `upstream.rate-limited` | wire.relay 1.11.1 | §4 | full | must-check | A provider 429 becomes 503 upstream_unavailable without the provider error text |
| `upstream.server-error` | wire.relay 1.11.1 | §4 | full | must-check | A provider 500 becomes 503 upstream_unavailable without the provider key or error text |
| `upstream.error-in-200` | wire.relay 1.11.1 | §4 | full | must-check | A non-streamed provider 200 carrying an error object becomes 503 upstream_unavailable |
| `upstream.timeout` | wire.relay 1.11.1 | §7 | full | must-check | A provider timeout gives 503 within the provider timeout, closes the provider call and frees the slot |
| `limits.per-user` | wire.relay 1.11.1 | §7 | full | must-check | A per-user limit refuses the next request with usage_limit_reached, reset_at and Retry-After |
| `limits.turn-grace` | wire.relay 1.11.1 | §7 | full | turnGrace | Turn grace admits a bounded number of tool results within its seconds and is renewed by a new user message |
| `limits.concurrency` | wire.relay 1.11.1 | §7 | full | must-check | A request above the concurrency limit gets 429 too_many_requests with Retry-After |
| `limits.kill-switch` | wire.relay 1.11.1 | §7 | full | must-check | While the kill switch is active, a chat request gets 503 assistant_disabled with no provider call |
| `limits.admitted-users` | wire.relay 1.11.1 | §7 | full | admittedUsers | Only listed users are admitted; another user gets 503 assistant_disabled with no provider call |
| `limits.tenant` | wire.relay 1.11.1 | §4 | full | tenantLimits | A tenant at its limit gets 429 tenant_limit_reached with no provider call |
| `estimate.broken-reply` | wire.relay 1.11.1 | §7 | full | must-check | A broken reply without provider usage records the exact UTF-8 token estimate and estimated true |
| `estimate.stopped-reply` | wire.relay 1.11.1 | §7 | full | must-check | A stopped stream without usage records estimated true and completionTokens within the received and sent bounds |
| `estimate.counts-toward-limit` | wire.relay 1.11.1 | §7 | full | must-check | The estimated tokens of a broken reply count toward the per-user limit |
| `cors.preflight` | wire.relay 1.11.1 | §1 | full | cors | An allowed origin's preflight grants the origin, each asked header and the path's method |
| `cors.many-headers` | wire.relay 1.11.1 | §1 | full | cors | A preflight asking 60 headers, one 101 characters long, still succeeds for an allowed origin |
| `cors.other-origin` | wire.relay 1.11.1 | §1 | full, quick | must-check | A preflight and a request from another origin never get Access-Control-Allow-Origin naming it |
| `cors.expose` | wire.relay 1.11.1 | §1 | full | cors | Responses to the allowed origin expose X-ShikKit-Request-Id and Retry-After on 200 and 401 |
| `cors.no-wildcard` | wire.relay 1.11.1 | §1 | full | must-check | No answer in the run has Access-Control-Allow-Origin: * |
| `reports.accepted` | wire.relay 1.11.1 | §12 | full | reports | A valid activity report with known, unknown types and unknown fields gets 202 with an empty body |
| `reports.bad-body` | wire.relay 1.11.1 | §12 | full | reports | Reports with no events, 51 events or a wrong shape get 400 invalid_request |
| `reports.too-large` | wire.relay 1.11.1 | §12 | full | reports | A report body larger than 64 KB gets 413 request_too_large |
| `reports.token` | wire.relay 1.11.1 | §12 | full | reports | A report without a token gets 401 unauthenticated |
| `reports.kill-switch` | wire.relay 1.11.1 | §12 | full | reports | While the kill switch is active, a report is still accepted with 202 |
| `reports.at-limit` | wire.relay 1.11.1 | §12 | full | reports | A user past the per-user limit can still send a report and gets 202 |
| `reports.no-slot` | wire.relay 1.11.1 | §12 | full | reports | A report uses no concurrency slot and gets 202 while the user's streams are held |
| `actions-off.list` | wire.relay 1.11.1 | §13 | full | actionsOff | The switched-off actions list answers 200 with actions_off text names and Cache-Control no-store |
| `actions-off.token` | wire.relay 1.11.1 | §13 | full | actionsOff | A switched-off actions read without a token gets 401 unauthenticated |
| `actions-off.kill-switch` | wire.relay 1.11.1 | §13 | full | actionsOff | While the kill switch is active, GET /allowances gets 503 assistant_disabled |
| `actions-off.not-admitted` | wire.relay 1.11.1 | §13 | full | actionsOff | GET /allowances for a user outside the admitted list gets 503 assistant_disabled |
| `actions-off.at-limit` | wire.relay 1.11.1 | §13 | full | actionsOff | A user past the per-user limit still reads GET /allowances with 200 |
| `actions-off.no-slot` | wire.relay 1.11.1 | §13 | full | actionsOff | GET /allowances uses no concurrency slot and gets 200 while the user's streams are held |
| `records.request-id` | wire.relay 1.11.1 | §3 | full | requestId | Every answer carrying X-ShikKit-Request-Id has a record with that requestId |
| `records.one-per-request` | wire.relay 1.11.1 | §14 | full | must-check | Every answered chat request has exactly one chat record |
| `records.identity` | wire.relay 1.11.1 | §14 | full | must-check | Records carry the user and a valid conversation id where the token was checked |
| `records.conversation-id` | wire.relay 1.11.1 | §2 | full | must-check | Records keep only a conversation id of 1 to 64 letters, digits, - or _ and hold no other |
| `records.kind` | wire.relay 1.11.1 | §14 | full | must-check | Records carry the request kind derived from the last message |
| `records.tokens` | wire.relay 1.11.1 | §14 | full | must-check | Provider-counted record tokens equal the provider numbers and refused records have none |
| `records.outcome` | wire.relay 1.11.1 | §14 | full | must-check | Records carry the answer status, outcome and failure or refusal reason |
| `records.ending` | wire.relay 1.11.1 | §14 | full | must-check | Completed replies record ending complete, cut, actions or filtered by finish reason |
| `records.actions` | wire.relay 1.11.1 | §14 | full | must-check | Records list asked action ids and only offered action names |
| `records.no-content` | wire.relay 1.11.1 | §14 | full | must-check | No line holds message text, action content, a token or a key |
| `records.other-fields` | wire.relay 1.11.1 | §14 | full | must-check | Optional record fields model, time, latencyMs and firstMs are accurate when present |
| `interactions.count` | wire.relay 1.11.1 | §11 | full | interactions | Interaction counting follows the billable call and block-of-ten rules |
| `content.message-text` | wire.relay 1.11.1 | §15 | full | recordedMessages | With X-ShikKit-Record-Messages true, one message record holds the request id, last message text and reply; no chat record holds either |
| `content.message-permission` | wire.relay 1.11.1 | §2 | full | recordedMessages | Without the record header set to true, neither message text nor reply appears in any line |
| `content.message-scope` | wire.relay 1.11.1 | §15 | full | recordedMessages | Message records hold only the last user message and reply, never earlier messages, system text, tools or tool results |
| `content.message-cut` | wire.relay 1.11.1 | §15 | full | recordedMessages | Message text and reply over 8000 UTF-16 units are cut to a valid prefix and marked textCut |
| `content.message-called` | wire.relay 1.11.1 | §15 | full | recordedMessages | Refused and summary requests leave no message text or reply in any line |
| `content.message-only` | wire.relay 1.11.1 | §15 | full | recordedMessages | With only the message setting on, no action argument or result appears in any line |
| `content.action-record` | wire.relay 1.11.1 | §15 | full | recordedActionContent | A recorded action line carries the action's arguments, result and tool_call_id |
| `content.action-only` | wire.relay 1.11.1 | §15 | full | recordedActionContent | With only the action content setting on, no message text or reply appears in any line |
| `content.no-secrets` | wire.relay 1.11.1 | §15 | full | must-check | No line holds a token or the provider key |
| `reports.offered` | wire.relay 1.11.1 | §12 | quick | must-check | POST /events without a token answers 401 when reports are offered and 404 when they are not |
| `actions-off.offered` | wire.relay 1.11.1 | §13 | quick | must-check | GET /allowances without a token answers 401 when switched-off actions are offered and 404 when they are not |

## What `conformant` means

A full run is `conformant` only when it reached its end, no rule failed, every must-check rule was checked, and every rule of a feature the setup declares offered (`true`) was checked. `not offered` rules do not prevent `conformant`.

It does not prove behavior outside the checked contract sections, it says nothing about the rules listed under "Never checked", and it does not cover a relay whose provider is not in the OpenAI chat-completions format — other provider formats are not supported in this version. A quick run never says `conformant`.

## Never checked

Every report lists these rules that the suite cannot see from the outside:

- What the relay does when its own usage store fails (§4 r.9).
- What it keeps across a restart (§4 r.9).
- The end of a whole limit window (§7).
- The 15 minutes of §11.
- Whether the relay documents its values.

## Your token

The suite never:

- prints, logs or stores a token, a key or an `Authorization` header, or puts one in a report;
- sends them anywhere but to the relay you named;
- collects or sends any usage data.

## Links

- [Wire contract](https://github.com/shikkit/shikkit-flutter/blob/main/docs/contracts/proxy-wire.md)
- [Token contract](docs/contracts/relay-auth.md)
- [Constitution](.specify/memory/constitution.md)
- [ShikKit for Flutter](https://github.com/shikkit/shikkit-flutter)

## Licence

[Apache-2.0](LICENSE)
