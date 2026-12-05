SHELL := bash
.SHELLFLAGS := -eu -o pipefail -c
.DELETE_ON_ERROR:
.DEFAULT_GOAL := help

.PHONY: help install uninstall test lint fmt typecheck

help: ## List available targets
	@if [ -t 1 ] && [ -z "$${CI-}" ] && [ -z "$${NO_COLOR-}" ]; then C=$$(printf '\033[36m'); R=$$(printf '\033[0m'); else C=''; R=''; fi; \
	grep -E '^[a-zA-Z0-9_-]+:.*?## ' $(MAKEFILE_LIST) \
		| awk -v c="$$C" -v r="$$R" 'BEGIN { FS = ":.*?## " } { printf "  %s%-14s%s %s\n", c, $$1, r, $$2 }'

install: ## Register this repo as a pi package (themes + extensions, loaded live)
	pi install .
	@echo "Registered. Unregister with 'make uninstall'."

uninstall: ## Remove the package registration
	pi remove .

test: ## Run checks (typecheck + behavioral harness)
	pnpm run test

lint: ## Lint with oxlint
	pnpm run lint

fmt: ## Format with oxfmt
	pnpm run fmt

typecheck: ## Type-check the extension against the pinned pi types
	pnpm run typecheck
