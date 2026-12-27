# Changelog

All notable changes to this project are documented in this file.

## 2026-12-27 — CR-0043

- Adds two full-level rules, `auth.issuer` and `auth.audience` (a relay accepts only tokens that were made for it).
- A key-set relay that skips either check is no longer `conformant`.
- A shared-secret relay reports them as `not offered`.
- The quick level lists them as not checked.
- The suite now checks `auth.relay` 1.4.0 section 2.

## 2026-12-27 — CR-0036

- First version of the relay conformance suite.
- Checks `wire.relay` 1.10.1 and `auth.relay` 1.3.0 section 2.
- Adds the full level with setup-file arrangements, fake provider, key servers, records and a JSON report, plus the quick level with bounded requests and a cost notice.
- Reports optional features as checked, not offered or not checked, and redacts tokens, keys and Authorization values from all output.
