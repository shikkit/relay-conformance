<!-- contract: auth.relay@1.3.0 | canonical: agent-kit-workspace/contracts/auth/relay-auth.md -->
# Contract: how a relay checks the user's token

This is section 2 of the `auth.relay` contract: the rules that bind every relay.

- A relay maps the bearer token to a **verified user id**. That id is the only per-user limit key. (In the hosted relay the key is the pair tenant and user id.)
- A missing or invalid token returns `401 unauthenticated`, before any provider call, and records no usage.
- If the relay cannot decide (for example, the key set fetch fails), it returns `503 auth_unavailable`, not `401`.
- A relay that fetches a key set limits how long it waits. When the time passes it answers `503 auth_unavailable`, and the next request may try again. The limit is the relay's choice; it documents it.
- A relay refuses with `401 unauthenticated` a token that is expired, that is not yet valid (`nbf`, at most 60 seconds of clock difference), or whose time claims (`exp`, `nbf`, `iat`) are malformed. A key in the key set that the relay cannot use does not stop verification with the other keys.
- When the user id comes from a JWT, it is read from the first non-empty claim in a configurable list. The default list is `sub`.

The `401` and `503` answers are defined in the [wire contract](https://github.com/shikkit/shikkit-flutter/blob/main/docs/contracts/proxy-wire.md).
