# Working on vcc-hybrid

Start with [Contributing](CONTRIBUTING.md) for setup and checks. For issue work, review, PRs and release boundaries, follow the [development workflow](docs/agents/workflow.md).

Users customize Pi and combine extensions in ways we cannot predict. Treat a local setup as a way to reproduce a problem, not as a requirement. Base fixes on Pi's public APIs and observable behavior, not on extension, tool or provider names, private message formats, load order or local settings. Test the same behavior with synthetic inputs that need no particular extension.

- For writer changes, leave the main agent and other extensions alone. If Pi does not expose a transformation, treat it as unknown rather than guessing or replaying it.
- For changes to compaction, check the [cut and the writer's request](docs/method.md#background-compact). When using a background index, keep every message after the last one the writer saw.
- For recall or numbering changes, check [recall and forks](docs/method.md#recall-and-forks). Existing citations must still resolve on the right branch. Excluding a message from recall must not renumber later messages or expose the excluded content through another lookup.
- For upstream updates, distinguish the [vendored extension from the benchmark adapter](docs/method.md#implementation-and-trade-offs). Updating `extension/vcc/` does not imply changing the benchmark dependency. Check the [measurement conditions](docs/evaluation.md) before attributing published results to a different implementation.
