# relay-conformance Constitution

Inherits: agent-kit-workspace/constitution/shared-constitution.md v1.1.1 (principles S1–S10)

relay-conformance is a public, Apache-2.0 suite that checks from the outside that a relay
follows the ShikKit relay contract. A relay is the server between an app's AI assistant and an
LLM provider: it verifies the user's token, holds the provider key, applies limits and streams
the reply. The suite runs against any relay: the open-source reference relay, a hosted one, or
one a customer wrote in any language.

## Inherited principles

These principles are shared by every ShikKit repository. This constitution may make one
stricter, never weaker. A "kit" is a package that puts the assistant inside an app.

### S1. Generic core, host-owned domain logic

Core and UI packages are domain-agnostic, their public APIs never mention products, carts or
orders, and domain presets live in examples or host apps. A kit fits any host app, whatever its
backend, data model, state management or auth, through declared actions, mappers and callbacks,
never by changing the kit.

**In this suite**: this repository builds no kit, and no check may demand the opposite of this
principle. A check MUST NOT require a relay to know an app's domain, data model or auth system
beyond what the relay contract states.

### S2. Declared actions become typed tools

Host functions become LLM tools through a declaration mechanism native to the platform, and
every mechanism, manual registration included, behaves the same and produces the tool definition
in contract `tools.definition`. An unsupported parameter type fails at build or registration
time instead of producing a lossy schema.

**In this suite**: this repository builds no kit, and no check may demand the opposite of this
principle. A check MUST NOT depend on how a tool was declared, or require a relay to accept a
lossy schema in place of a conforming tool definition.

### S3. Safety and human confirmation (NON-NEGOTIABLE)

Confirmation-required actions run only after an explicit, natively rendered user confirmation
that the model cannot bypass, through the host's existing authenticated services, so the
assistant never exceeds the user's authority. Arguments are validated before execution and
errors go back to the model; tool results and catalog text are untrusted data
(`safety.untrusted-data`). Critical actions support idempotency keys and use two-phase commit
(`conversation.loop` §7), and only data the task needs is sent to an LLM provider.

**In this suite**: the suite runs no host actions, and no check may demand behavior that
weakens any of these rules. It treats everything a relay returns as untrusted data, never as
instructions or code, and sends only the data a check needs.

### S4. Cost control is a first-class feature

Every loop enforces a step cap, a `max_tokens` cap and a budget guard, reads usage from every
provider response and surfaces it to the host, and orders the prompt as system prompt, tools,
history. Results can be shrunk before they reach the model while the UI keeps the full result,
and any feature that adds round trips or prompt size documents its cost impact in its plan.

**In this suite**: this repository builds no kit, and no check may demand the opposite of this
principle. A plan that adds requests or prompt size to the quick level MUST state the cost.
Principle IV sets the limits for spending a user's money.

### S5. Lean, provider-neutral packages

Provider access uses plain HTTP and SSE with no heavy provider SDKs; in production a kit talks
to a relay in the `wire.relay` format, and provider-specific formats are translated by the relay
or by an optional adapter in a separate package. Public APIs stay small and stable, the relay is
the documented production path, direct API-key mode carries a prominent warning, and UI strings
are localizable and RTL-safe with English and Arabic first-class.

**In this suite**: the suite speaks plain HTTP and SSE, uses no provider SDK and keeps its
command-line and configuration surface small and stable. Principle V limits its dependencies.

### S6. The design system is the source of truth for UI

Every kit UI implements the shared design tokens, roles and component states (contract
`ui.chat` §6) and never introduces brand colors. A deviation is reconciled by updating the
design system first or by justifying it in the plan.

**In this suite**: this repository builds no kit and no UI, and no check may demand the
opposite of this principle.

### S7. Contract conformance and cross-repo discipline

The ShikKit workspace contracts are canonical, each repository implements the versions declared
for it, and it never silently diverges: a divergence, needed change or gap is reported to the
workspace, where it becomes a change record (`CR-NNNN`), and is not fixed locally. Specs and
commits for cross-repo work carry their `CR-NNNN` id, acceptance criteria for product behavior
hold as the same test on every platform, and public repositories carry stamped public copies of
the contracts they publish.

**In this suite**: each check is such a test and MUST give the same verdict for the same
behavior, whatever platform or language the relay uses. The versions are listed under
[Contracts](#contracts).

### S8. Customer trust and analytics stay in balance

What is collected, stored or shown weighs the customer's sense of security against the analytics
it enables. Collection beyond what a feature needs is a visible choice of the customer, never a
silent default, never weakens a rule in S3, and happens only where the customer's trust is not
weakened.

**In this suite**: the suite collects no usage data at all (principle IV), and a report holds
only what is needed to understand its results.

### S9. The user sees the full result; the model sees the short one

The UI builds a card from each action's full result (`ui.chat` §7) while the model receives a
shortened copy, and the result card is a core feature of the product. Controls inside a card
belong to the app, call its own code with the same checks and confirmation as its screens, and
are not kit runs; untrusted text inside a card never starts an action.

**In this suite**: this repository builds no kit, and no check may demand the opposite of this
principle.

### S10. Open-core boundary

A kit never hard-codes the address of a hosted service and never requires one. Every hosted
capability is reached through the public wire contract (`wire.relay`), so moving between a
hosted and a self-hosted relay changes only the base URL and the token source (`auth.relay`),
and a feature that enforces limits or policy keeps a documented self-hosted path.

**In this suite**: the suite MUST NOT hard-code or require a hosted service. The relay under
test is the one the user names, and hosted and self-hosted relays are checked by the same rules.

## Core Principles

### I. The contract is the only source of checks (NON-NEGOTIABLE)

- Every check MUST name the contract id, version and section it comes from.
- A check MUST NOT be stricter than the contract.
- Behavior that only the reference relay has (for example the order of 413 against 401, the
  status of a preflight, the log format, `/healthz`) MUST NOT fail another relay.
- When the contract is silent or wrong, work MUST stop and the gap MUST be reported. It MUST
  NOT be settled inside a check.

**Rationale**: a verdict is only worth what its source is. An invented rule would fail relays
that follow the contract.

### II. Black box

- The suite MUST talk to a relay over HTTP only, plus the records the relay's operator hands
  over.
- It MUST NOT import, link or copy relay code.
- It MUST NOT need Dart to run.
- The relay's own language MUST NOT affect any check.

**Rationale**: a relay written by anyone, in any language, has to be judged the same way.

### III. Honest results

- There are two levels. **Full**: the relay runs in a test setup whose provider is the suite's
  fake provider, and the suite reads back the records the relay wrote. **Quick**: a URL and a
  token, against any running relay.
- Only a passed full level MUST be able to earn the word "conformant".
- Every report MUST name what was not checked.
- An optional feature the relay does not offer MUST be reported as "not offered", never as
  passed.
- A check that could not run MUST NOT count as a pass.

**Rationale**: a report that hides its limits gives false confidence.

### IV. Tokens and money

- The suite MUST NOT print, log, store or put in a report a token, a key or an Authorization
  header.
- It MUST send them only to the relay the user named.
- It MUST NOT collect or send any usage data.
- Keys and tokens for the full level MUST be generated at run time and MUST NOT be committed.
- The quick level can reach a real model that costs money. It MUST say so before it starts,
  MUST use small requests with a low `max_tokens`, and MUST have a fixed maximum number of
  requests.

**Rationale**: the user trusts the suite with a credential that can spend their money.

### V. Small enough to read

- Someone who gives this suite a token MUST be able to read all of it.
- Runtime dependencies MUST be none: only what Node ships.
- Development dependencies MUST be `typescript` for type checking and `@types/node`. Anything
  else MUST NOT be added without the owner's approval and a written reason.

**Rationale**: code that can be read in full is code that can be trusted with a token.

### VI. Checks are tested too

- Before a check is used, it MUST be proven in both directions: it passes against a relay that
  follows the rule and fails against one that breaks exactly that rule.
- The failing case MUST be written first.
- A check that depends on timing MUST state its tolerance.

**Rationale**: a check that has never failed has not been shown to detect anything.

### VII. Public repository

- Commits, pull requests, issues and documents MUST NOT carry anything internal: no feature
  specs, plans, private paths, open findings or names of private repositories.
- The only exceptions are the "Inherits" line and the contract stamp.
- Commit authors MUST use a GitHub noreply address.

**Rationale**: whatever is published here can be read and copied by anyone.

## Technical constraints

- The suite MUST be TypeScript run directly by Node, version 24 or newer, and `engines` MUST
  say `>=24`.
- It MUST use only TypeScript syntax that Node can strip (`erasableSyntaxOnly`). There MUST NOT
  be a build step.
- The package manager is npm, with a committed `package-lock.json`.
- The test runner is `node:test`. The fake provider uses `node:http`.
- CI is GitHub Actions. On every pull request it MUST type-check, run the suite's own tests,
  and run the full level against the open-source reference relay at a pinned commit.
- Actions MUST be pinned by commit hash, and the workflow token MUST be read-only.
- The package MUST NOT be published to npm until someone outside needs it.

## Contracts

| Contract | Version | Scope checked by this repository | Public text |
|---|---|---|---|
| `wire.relay` | 1.10.1 | the relay contract | [proxy-wire.md](https://github.com/shikkit/shikkit-flutter/blob/main/docs/contracts/proxy-wire.md) |
| `auth.relay` | 1.3.0 | section 2, rules for any relay | `docs/contracts/relay-auth.md` in this repository |

The canonical texts are kept in the ShikKit workspace (`../contracts/` from the repository root
on the maintainers' machines). A rule MUST change there first, then in the public copy, then in
the checks.

## Development workflow

- Work follows specify, clarify when needed, plan, tasks, implement. There MUST NOT be code
  without a spec.
- Each plan MUST include a Constitution Check against S1 to S10 and principles I to VII.
- Tests for a confirmation gate, budget guard, argument validation or tool-definition output
  MUST be written before the implementation. Principle VI applies the same order to every check.

## Governance

- This constitution governs all work in this repository. It inherits the shared constitution
  named at the top and MUST NOT weaken it.
- Amendments use semantic versioning: MAJOR when a principle is removed or redefined, MINOR
  when one is added, PATCH for wording.
- An amendment MUST update the version and the date below. When the shared constitution
  changes, this file MUST be amended to inherit the new version.
- Compliance is reviewed through the Constitution Check in each plan and in the review of each
  pull request.

**Version**: 1.0.0 | **Ratified**: 2026-12-27 | **Last Amended**: 2026-12-27
