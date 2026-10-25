# Ponytail in Docker

For the Telegram bot with its own Codex agent, see [telegram/README.md](telegram/README.md).

This repository is an AI-agent plugin, not a standalone web service. This image
provides its source, Node.js 22, Bash, Git, Python 3 and pandas for the upstream
checks. It runs as the unprivileged `node` user and does not publish any ports.
An AI agent and its authentication are not included.

Start the environment:

```sh
docker compose up -d --build
docker compose exec ponytail bash
```

The source is copied into `/opt/ponytail`. Rebuild after source changes.
Container-local changes disappear when the container is recreated.

Run the checks used by the upstream CI:

```sh
docker compose exec -T ponytail node scripts/check-rule-copies.js
docker compose exec -T ponytail node scripts/check-versions.js
docker compose exec -T ponytail npm test
docker compose exec -T ponytail python3 benchmarks/agentic/run.py --selftest
```

To run a check without starting the persistent environment:

```sh
docker compose run --rm -T ponytail npm test
```

The Claude Code activation hook can also be exercised directly:

```sh
docker compose exec -T ponytail node hooks/ponytail-activate.js
```

This prints the plugin's instructions; an AI-agent host is needed to apply them
to real tasks. See [INSTALL.md](INSTALL.md) for host-specific setup.

Stop the environment:

```sh
docker compose down
```
