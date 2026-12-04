SHELL := bash
.SHELLFLAGS := -eu -o pipefail -c
.DELETE_ON_ERROR:
.DEFAULT_GOAL := help

EXT_DIR ?= $(HOME)/.pi/agent/extensions
SRC      := src/pi-zen.ts

.PHONY: help install dev test lint fmt clean typecheck sync

help: ## List available targets
	@if [ -t 1 ] && [ -z "$${CI-}" ] && [ -z "$${NO_COLOR-}" ]; then C=$$(printf '\033[36m'); R=$$(printf '\033[0m'); else C=''; R=''; fi; \
	grep -E '^[a-zA-Z0-9_-]+:.*?## ' $(MAKEFILE_LIST) \
		| awk -v c="$$C" -v r="$$R" 'BEGIN { FS = ":.*?## " } { printf "  %s%-14s%s %s\n", c, $$1, r, $$2 }'

install: ## Install dev tools (typescript, oxlint, oxfmt, pi types) — the only network step
	@command -v pnpm >/dev/null || { echo "pnpm not found - install pnpm first"; exit 1; }
	@echo "==> Installing dev dependencies"
	pnpm install

dev: sync ## Sync the extension, then run /reload in pi

test: typecheck ## Run checks (typecheck + behavioral harness)
	@echo "==> Behavioral harness"
	@node test/behavior-test.ts

lint: ## Lint with biome
	@echo "==> Linting"
	pnpm run --silent lint

fmt: ## Format with biome
	@echo "==> Formatting"
	pnpm run --silent fmt

clean: ## Remove dev dependencies (node_modules is this repo's only artifact)
	@echo "==> Removing node_modules"
	rm -rf node_modules

typecheck: ## Type-check the extension against the pinned pi types
	@echo "==> Type-checking"
	pnpm exec tsc --noEmit

sync: ## Install the extension as ~/.pi/agent/extensions/pi-zen.ts
	@echo "==> Installing extension to $(EXT_DIR)/pi-zen.ts"
	@mkdir -p $(EXT_DIR)
	cp $(SRC) $(EXT_DIR)/pi-zen.ts
	@echo "==> Run /reload in pi to apply"
