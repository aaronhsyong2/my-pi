#!/bin/bash
# Install my-pi: symlink agents, prompts, extensions, and commands into pi/claude discovery paths.
# Run from the repo root: ./install.sh
# Run with --uninstall to remove symlinks.

set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")" && pwd)"
PI_AGENT_DIR="$HOME/.pi/agent"
PI_AGENTS_DIR="$PI_AGENT_DIR/agents"
PI_PROMPTS_DIR="$PI_AGENT_DIR/prompts"
PI_EXTENSIONS_DIR="$PI_AGENT_DIR/extensions"
CLAUDE_COMMANDS_DIR="$HOME/.claude/commands"

uninstall() {
	echo "Removing symlinks..."

	for f in "$REPO_DIR"/agents/*.md; do
		local name="$(basename "$f")"
		rm -f "$PI_AGENTS_DIR/$name"
	done

	for f in "$REPO_DIR"/prompts/*.md; do
		local name="$(basename "$f")"
		rm -f "$PI_PROMPTS_DIR/$name"
	done

	rm -f "$PI_EXTENSIONS_DIR/task-orchestrator"
	rm -f "$PI_EXTENSIONS_DIR/observability"
	rm -f "$PI_AGENT_DIR/keybindings.json"

	for f in "$REPO_DIR"/commands/*.md; do
		local name="$(basename "$f")"
		rm -f "$CLAUDE_COMMANDS_DIR/$name"
	done

	echo "Uninstalled."
}

install() {
	echo "Installing my-pi from $REPO_DIR"

	# Create target directories
	mkdir -p "$PI_AGENTS_DIR" "$PI_PROMPTS_DIR" "$PI_EXTENSIONS_DIR" "$CLAUDE_COMMANDS_DIR"

	# Agents
	for f in "$REPO_DIR"/agents/*.md; do
		local name="$(basename "$f")"
		ln -sf "$f" "$PI_AGENTS_DIR/$name"
		echo "  agent: $name"
	done

	# Prompts
	for f in "$REPO_DIR"/prompts/*.md; do
		local name="$(basename "$f")"
		ln -sf "$f" "$PI_PROMPTS_DIR/$name"
		echo "  prompt: $name"
	done

	# Extension (symlink the directory)
	rm -rf "$PI_EXTENSIONS_DIR/task-orchestrator"
	ln -sf "$REPO_DIR/extensions/task-orchestrator" "$PI_EXTENSIONS_DIR/task-orchestrator"
	echo "  extension: task-orchestrator"

	rm -rf "$PI_EXTENSIONS_DIR/observability"
	ln -sf "$REPO_DIR/extensions/observability" "$PI_EXTENSIONS_DIR/observability"
	echo "  extension: observability"

	# Keybindings
	ln -sf "$REPO_DIR/keybindings.json" "$PI_AGENT_DIR/keybindings.json"
	echo "  keybindings: keybindings.json"

	# Claude Code commands
	for f in "$REPO_DIR"/commands/*.md; do
		local name="$(basename "$f")"
		ln -sf "$f" "$CLAUDE_COMMANDS_DIR/$name"
		echo "  command: $name"
	done

	echo ""
	echo "Installed. Run /reload in pi to pick up changes."
}

if [[ "${1:-}" == "--uninstall" ]]; then
	uninstall
else
	install
fi
