# Changelog

All notable changes to this project are documented in this file.

## 2026-12-27 — CR-0036

- First version of the relay conformance suite.
- Checks `wire.relay` 1.10.1 and `auth.relay` 1.3.0 section 2.
- Adds the full level with setup-file arrangements, fake provider, key servers, records and a JSON report, plus the quick level with bounded requests and a cost notice.
- Reports optional features as checked, not offered or not checked, and redacts tokens, keys and Authorization values from all output.
