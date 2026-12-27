# relay-conformance

Checks from the outside that a relay follows the ShikKit relay contract.

**Under development. There is nothing to run yet.**

## Two levels

- **Full:** the relay runs in a test setup whose provider is the suite's fake provider, and the suite reads back the records the relay wrote.
- **Quick:** a URL and a token, against any running relay.

Only a passed full level means "conformant".

## Your token

The suite will never:

- print, log or store a token, a key or an `Authorization` header, or put one in a report;
- send them anywhere but to the relay you named;
- collect or send any usage data.

## Links

- [Wire contract](https://github.com/shikkit/shikkit-flutter/blob/main/docs/contracts/proxy-wire.md)
- [Token contract](docs/contracts/relay-auth.md)
- [Constitution](.specify/memory/constitution.md)
- [ShikKit for Flutter](https://github.com/shikkit/shikkit-flutter)

## Licence

[Apache-2.0](LICENSE)
