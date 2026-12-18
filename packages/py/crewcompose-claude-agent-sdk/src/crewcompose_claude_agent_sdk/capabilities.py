"""The Claude Agent SDK adapter's capability matrix and built-in tool argument declarations."""

from __future__ import annotations

from crewcompose_adapter import Capability, CapabilityMatrix, ToolArguments

#: The in-process MCP server that carries the agent's function and agent tools.
TOOLS_SERVER = "agent_tools"

CAPABILITIES: CapabilityMatrix = {
    "prompt": Capability("native", "Passed as `system_prompt` (replaces Claude Code's default prompt)."),
    "model.prefer": Capability(
        "native",
        "First Claude family becomes the `model` alias (`opus`, `sonnet`, `haiku`); other families are refused.",
    ),
    "model.reasoning": Capability("native", "Passed as `effort`."),
    "model.min_context": Capability("native", "Families whose table entry has a smaller context window are skipped."),
    "model.fallback": Capability(
        "unsupported",
        "Not mapped yet: the SDK's own model fallback is not driven by `model.fallback`, so a declared one is refused.",
    ),
    "model.context": Capability(
        "unsupported",
        "Not mapped yet: the SDK compacts on its own, so a declared context policy is refused rather than overridden silently.",
    ),
    "params": Capability("emulated", "Validated by the core; reach tools and handlers through their context."),
    "tools.function": Capability(
        "native", f"Served by an in-process SDK MCP server (`{TOOLS_SERVER}`) with the JSON Schema as `input_schema`."
    ),
    "tools.toolset": Capability("native", "Expanded by the core into function tools."),
    "tools.agent": Capability(
        "emulated",
        "A tool that runs the sub-agent in its own SDK session (not an `agents` definition, so guards match the tool name).",
    ),
    "tools.remote": Capability(
        "emulated", f"A tool on the `{TOOLS_SERVER}` server that the core binds to the remote agent (A2A, MCP or HTTP)."
    ),
    "mcp.local": Capability("native", "Passed in `mcp_servers` (stdio)."),
    "mcp.remote": Capability("native", "Passed in `mcp_servers` (http)."),
    "mcp.registered": Capability("native", "Resolved by the core to a local or remote server."),
    "mcp.tool_allowlist": Capability(
        "emulated",
        "Unlisted tools are denied in PreToolUse (Claude Code has no per-server tool filter); listed tools are checked with `get_mcp_status()` at session start.",
    ),
    "skills": Capability(
        "native", "Packaged as a local plugin (`plugins`) with `setting_sources=[]`, so only the agent's skills load."
    ),
    "events.session": Capability("emulated", "Run by the core around the SDK client session."),
    "events.turn": Capability("emulated", "Run by the core around each `client.query`."),
    "events.tool": Capability(
        "native", "PreToolUse (permissionDecision allow/deny) and PostToolUse (updated tool output) hook callbacks."
    ),
    "events.response": Capability("emulated", "Run by the core on the `ResultMessage` text before it is returned."),
    "events.extension": Capability("emulated", "Fired by the host with `session.dispatch`."),
    "guards.ask": Capability("emulated", "Resolved by the host approver inside the PreToolUse callback."),
    "limits.steps": Capability(
        "unsupported",
        "Not mapped yet: the SDK's `max_turns` is not driven by `max_steps`, so a declared one is refused.",
    ),
    "limits.tokens": Capability(
        "unsupported", "Not mapped yet: token usage is not reported per call, so declared token limits are refused."
    ),
    "extensions": Capability("emulated", "Applied by the core (prompt appliers)."),
    "memory": Capability(
        "emulated", "Recall and remember tools and automatic recall into the turn input, run by the core."
    ),
    "knowledge": Capability("emulated", "Search tools and automatic recall into the turn input, run by the core."),
    "sessions.resume": Capability("emulated", "The core puts the stored turns in the system prompt."),
    "workspace.fs": Capability(
        "emulated",
        "The core's workspace guard checks every tool call's path arguments in PreToolUse, Claude Code's file tools included; Bash is denied while a required workspace applies.",
    ),
    "workspace.network": Capability(
        "emulated",
        "The core's workspace guard checks every tool call's URL arguments in PreToolUse, WebFetch included.",
    ),
    "output.json": Capability(
        "emulated",
        "The core adds a `respond` tool whose parameters are the schema, then validates the value and retries.",
    ),
    "output.ui": Capability(
        "emulated", "The core adds a `respond` tool for the ui@1 library's tree; the tree reaches the host unchanged."
    ),
    "io.input.image": Capability(
        "native",
        "JPEG, PNG, GIF and WebP as `image` blocks in the user message; tool results return them as MCP `image` content.",
    ),
    "io.input.audio": Capability("unsupported", "Claude Code passes no audio to the model."),
    "io.input.video": Capability("unsupported", "Claude Code passes no video to the model."),
    "io.input.file": Capability(
        "native", "PDF and text files as `document` blocks in the user message; tool results carry images only."
    ),
    "io.output.image": Capability("unsupported", "Claude Code answers with text only."),
    "io.output.audio": Capability("unsupported", "Claude Code answers with text only."),
    "io.output.video": Capability("unsupported", "Claude Code answers with text only."),
    "io.output.file": Capability("unsupported", "Claude Code answers with text only."),
}

#: The path and URL arguments of Claude Code's built-in tools, for the workspace guard. Bash cannot be checked.
BUILTIN_TOOL_ARGUMENTS: dict[str, ToolArguments] = {
    "Read": ToolArguments(paths={"file_path": "read"}),
    "Write": ToolArguments(paths={"file_path": "write"}),
    "Edit": ToolArguments(paths={"file_path": "write"}),
    "MultiEdit": ToolArguments(paths={"file_path": "write"}),
    "NotebookEdit": ToolArguments(paths={"notebook_path": "write"}),
    "Glob": ToolArguments(paths={"path": "read"}),
    "Grep": ToolArguments(paths={"path": "read"}),
    "LS": ToolArguments(paths={"path": "read"}),
    "WebFetch": ToolArguments(urls=("url",)),
    "Bash": ToolArguments(unbounded=True),
}
