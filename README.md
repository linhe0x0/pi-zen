# pi-zen

A [pi](https://pi.dev) extension that collapses each turn's thinking and tool
activity into a single expandable summary line, keeping the transcript clean.

```
▸ 14 commands, 10 edits, 35 thoughts, 11 reads, 10 tools   ctrl+o to expand
```

Expand to see everything that happened:

```
▾ 14 commands, 10 edits, 35 thoughts, 11 reads, 10 tools

  $ npm test

  test output…

  read src/index.ts
```

## Install

```sh
make install
```

Then run `/reload` in pi (or restart pi). Unregister with `make uninstall`.

## Usage

- **ctrl+o** — expand or collapse all summaries
- **ctrl+e / click** — expand or collapse one summary
- Assistant messages always render normally; only thinking and tool activity
  are collapsed.
- `subagent` cards render natively; pi handles them and they are never folded
  into a summary.
- Inside subagent runner processes (`PI_SUBAGENT_CHILD=1`) the extension
  registers nothing and stays inert.

## Requirements

- pi 1.7.0 or later
- `hideThinkingBlock: true` in `settings.json` (press ctrl+t to toggle)

## Development

Requires Node.js and pnpm.

```sh
pnpm install   # install dev dependencies
make install   # register this repo as a pi package, then /reload in pi
make test      # type-check and run tests
make lint      # oxlint check
make fmt       # format
```
