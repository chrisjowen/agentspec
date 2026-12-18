"""Harness adapter core for agent/v1 and crew/v1.

Load, validate and resolve an agent file, bind its tools, handlers, secrets and params, and run it
on any harness through a HarnessAdapter strategy. Crews (crew/v1) run their members through an
interaction pattern; remote agents are reached over A2A, MCP or HTTP. Eval suites (evals/v1) run
through `crewcompose_adapter.evals`. See packages/py/crewcompose-adapter/README.md.
"""

from . import media as _media
from .a2a_card import agent_card, localize
from .adapter import (
    UNSET,
    BoundTool,
    DelegationGate,
    DelegationResult,
    GateDecision,
    HarnessAdapter,
    HarnessSession,
    HarnessTurn,
    PlanWorkspace,
    SessionPlan,
    SubAgentPlan,
    TokenUsage,
    ToolCallGate,
    ToolCallInfo,
    ToolContext,
    ToolImplementation,
)
from .capabilities import (
    CAPABILITY_PARTS,
    IO_PARTS,
    Capability,
    CapabilityMatrix,
    Support,
    assert_supported,
    budget_issues,
    capability_table,
    crew_capability_table,
    parts_used,
    unsupported_issues,
    workspace_notices,
)
from .conditions import MISSING, Condition, holds, json_equal, lookup
from .context import (
    ContextKeep,
    ContextManager,
    ContextPolicy,
    ContextThreshold,
    HandlerSummarizer,
    ModelSummarize,
    ModelSummarizer,
    Summarizer,
    TranscriptItem,
    parse_context_policy,
)
from .crew.attachments import attachment_to_part, attachments_of, message_input, part_to_attachment
from .crew.compose import Unit, block_of, crew_views, parse_choice, typed_choice, unit_members, unit_of, view_of
from .crew.context import CrewContext, CrewRun
from .crew.load import load_crew
from .crew.registry import (
    ENTRY_POINT_GROUP,
    PatternRegistry,
    installed_pattern,
    pattern_package,
    register_pattern,
    standard_patterns,
)
from .crew.runtime import Crew, create_crew
from .crew.sessions import message_refused, reply_events
from .crew.strategy import (
    CapabilityRequirement,
    PatternCheck,
    PatternCheckContext,
    PatternOutcome,
    PatternRunner,
    PatternStrategy,
)
from .crew.types import (
    NO_CREW_CAPABILITIES,
    Attachment,
    CrewCapabilities,
    CrewEvent,
    CrewMember,
    CrewResult,
    Envelope,
    LimitsSpec,
    LocalMemberSpec,
    MemberOverrides,
    MemberReply,
    MemberSession,
    MemberSpec,
    OutcomeSpec,
    RemoteMemberSpec,
    ResolvedCrew,
    SessionEvent,
)
from .errors import (
    AgentLoadError,
    BindingError,
    CrewLimitError,
    MediaError,
    MemoryScopeError,
    ParamsError,
    SessionDeniedError,
    SessionResumeError,
    UnsupportedFeatureError,
    UnsupportedIssue,
)
from .extensions import (
    DEFAULT_EXTENSION_APPLIERS,
    ExtensionApplier,
    ExtensionEffect,
    emoji_applier,
    instrumentation_applier,
    persona_applier,
    ui_applier,
)
from .fallback import (
    MODEL_ERROR_CLASSES,
    FallbackDecision,
    FallbackRule,
    ModelCandidate,
    ModelError,
    ModelErrorClass,
    ModelFallback,
    ModelSwitch,
    Serves,
    check_fallback,
    parse_fallback_rule,
)
from .handlers import (
    GuardDecision,
    GuardHandler,
    GuardResult,
    HandlerRegistry,
    HookHandler,
    JudgeHandler,
    JudgeRequest,
    JudgeResult,
    PolicyEvent,
    SessionInfo,
    SessionParent,
    Verdict,
)
from .human import GateHandler, GateVerdict, HumanChannel, HumanDecision, HumanRequest, gate_decision
from .instrumentation import (
    INSTRUMENTATION_PACKAGES,
    Instrumentation,
    InstrumentedTarget,
    agent_blocks,
    bind_instrumentation,
    compose_observers,
    default_instrumentation,
    otel_wanted,
    resolve_instrumentation,
)
from .limits import (
    AgentLimits,
    LimitExceededError,
    LimitGate,
    ReportedUsage,
    SessionMeter,
    Tokens,
    Usage,
    parse_limits,
    tighten_limits,
)
from .load import load_agent, load_agent_document, lock_path_for
from .load_sources import document_glob, parse_retention
from .media import *  # noqa: F403
from .memory import api as _memory_api
from .memory.api import *  # noqa: F403
from .models import ModelChoice, ModelOption, select_model
from .output import (
    RESPOND_TOOL,
    Answer,
    OutputPlan,
    OutputSlot,
    Produced,
    SessionOutput,
    answer,
    inline_refs,
    output_errors,
    produce,
    retry_message,
    session_output,
    value_schema,
)
from .output_load import resolve_output
from .params import describe_params
from .policy import (
    ApprovalRequest,
    Approver,
    Decision,
    GuardTrace,
    HookFailure,
    HookTrace,
    Policy,
    PolicyObserver,
    PolicySource,
    PolicyTrace,
    RuntimeVerdict,
    glob_match,
    matches,
)
from .preflight import EnvironmentResolver, SecretsMissingError, stdio_environment
from .remote import (
    McpCallResult,
    McpConnector,
    McpTool,
    McpToolClient,
    RemoteAgentError,
    RemoteConnection,
    RemoteEvent,
    RemoteOptions,
    RemoteReply,
    connect_remote,
)
from .remote_mcp import TASK_ARGUMENTS, mcp_files, task_argument
from .runtime import (
    Agent,
    AgentOptions,
    MemoryOwner,
    SecretResolver,
    create_agent,
    denied_message,
    env_secrets,
    fill_remote_secrets,
    to_text,
    validate_params,
)
from .session import AgentSession, SessionModel, TurnResult
from .session_agent import agent_for_session
from .sessions import api as _sessions_api
from .sessions.api import *  # noqa: F403
from .skills import materialize_skills
from .specs import handler_entry, parse_context, parse_duration, remote_spec, skill_front_matter
from .tools import ToolBinding, bind_tools, bound_tool, file_arguments, text_tool, tool_gate
from .types import (
    AgentToolSpec,
    ExtensionSpec,
    FunctionToolSpec,
    HandlerEntry,
    IoDirection,
    IoSpec,
    JsonOutputSpec,
    KnowledgeDocument,
    KnowledgeLiveSpec,
    KnowledgePartSpec,
    KnowledgeSpec,
    LocalizedString,
    Match,
    McpServerSpec,
    MemoryScope,
    MemorySpec,
    Metadata,
    ModalitySpec,
    ModelPreferences,
    OutputSpec,
    Reasoning,
    RemoteAgentToolSpec,
    RemoteSpec,
    ResolvedAgent,
    SessionPolicy,
    SkillSpec,
    ToolSpec,
    UiLibrarySpec,
    UiOutputSpec,
    WorkspaceSpec,
)
from .ui import UiEvent, library_guide, tree_components, tree_fallback, ui_problems, walk_tree
from .workspace import CallTargets, ToolArguments, WorkspaceGuard, arguments_of

__all__ = [
    "CAPABILITY_PARTS", "DEFAULT_EXTENSION_APPLIERS", "ENTRY_POINT_GROUP", "INSTRUMENTATION_PACKAGES", "IO_PARTS",
    "MISSING", "MODEL_ERROR_CLASSES", "NO_CREW_CAPABILITIES", "RESPOND_TOOL", "TASK_ARGUMENTS", "UNSET", "Agent",
    "AgentLimits", "AgentLoadError", "AgentOptions", "AgentSession", "AgentToolSpec", "Answer", "ApprovalRequest",
    "Approver", "Attachment", "BindingError", "BoundTool", "CallTargets", "Capability", "CapabilityMatrix",
    "CapabilityRequirement", "Condition", "ContextKeep", "ContextManager", "ContextPolicy", "ContextThreshold",
    "Crew", "CrewCapabilities", "CrewContext", "CrewEvent", "CrewLimitError", "CrewMember", "CrewResult", "CrewRun",
    "Decision", "DelegationGate", "DelegationResult", "Envelope", "EnvironmentResolver", "ExtensionApplier",
    "ExtensionEffect", "ExtensionSpec", "FallbackDecision", "FallbackRule", "FunctionToolSpec", "GateDecision",
    "GateHandler", "GateVerdict", "GuardDecision", "GuardHandler", "GuardResult", "GuardTrace", "HandlerEntry",
    "HandlerRegistry", "HandlerSummarizer", "HarnessAdapter", "HarnessSession", "HarnessTurn", "HookFailure",
    "HookHandler", "HookTrace", "HumanChannel", "HumanDecision", "HumanRequest", "Instrumentation",
    "InstrumentedTarget", "IoDirection", "IoSpec", "JsonOutputSpec", "JudgeHandler", "JudgeRequest", "JudgeResult",
    "KnowledgeDocument", "KnowledgeLiveSpec", "KnowledgePartSpec", "KnowledgeSpec", "LimitExceededError", "LimitGate",
    "LimitsSpec", "LocalMemberSpec", "LocalizedString", "Match", "McpCallResult", "McpConnector", "McpServerSpec",
    "McpTool", "McpToolClient", "MediaError", "MemberOverrides", "MemberReply", "MemberSession", "MemberSpec",
    "MemoryOwner", "MemoryScope", "MemoryScopeError", "MemorySpec", "Metadata", "ModalitySpec", "ModelCandidate",
    "ModelChoice", "ModelError", "ModelErrorClass", "ModelFallback", "ModelOption", "ModelPreferences",
    "ModelSummarize", "ModelSummarizer", "ModelSwitch", "OutcomeSpec", "OutputPlan", "OutputSlot", "OutputSpec",
    "ParamsError", "PatternCheck", "PatternCheckContext", "PatternOutcome", "PatternRegistry", "PatternRunner",
    "PatternStrategy", "PlanWorkspace", "Policy", "PolicyEvent", "PolicyObserver", "PolicySource", "PolicyTrace",
    "Produced", "Reasoning", "RemoteAgentError", "RemoteAgentToolSpec", "RemoteConnection", "RemoteEvent",
    "RemoteMemberSpec", "RemoteOptions", "RemoteReply", "RemoteSpec", "ReportedUsage", "ResolvedAgent",
    "ResolvedCrew", "RuntimeVerdict", "SecretResolver", "SecretsMissingError", "Serves", "SessionDeniedError",
    "SessionEvent", "SessionInfo", "SessionMeter", "SessionModel", "SessionOutput", "SessionParent", "SessionPlan",
    "SessionPolicy", "SessionResumeError", "SkillSpec", "SubAgentPlan", "Summarizer", "Support", "TokenUsage",
    "Tokens", "ToolArguments", "ToolBinding", "ToolCallGate", "ToolCallInfo", "ToolContext", "ToolImplementation",
    "ToolSpec", "TranscriptItem", "TurnResult", "UiEvent", "UiLibrarySpec", "UiOutputSpec", "Unit",
    "UnsupportedFeatureError", "UnsupportedIssue", "Usage", "Verdict", "WorkspaceGuard", "WorkspaceSpec",
    "agent_blocks", "agent_card", "agent_for_session", "answer", "arguments_of", "assert_supported",
    "attachment_to_part", "attachments_of", "bind_instrumentation", "bind_tools", "block_of", "bound_tool",
    "budget_issues", "capability_table", "check_fallback", "compose_observers", "connect_remote", "create_agent",
    "create_crew", "crew_capability_table", "crew_views", "default_instrumentation", "denied_message",
    "describe_params", "document_glob", "emoji_applier", "env_secrets", "file_arguments", "fill_remote_secrets",
    "gate_decision", "glob_match", "handler_entry", "holds", "inline_refs", "installed_pattern",
    "instrumentation_applier", "json_equal", "library_guide", "load_agent", "load_agent_document", "load_crew",
    "localize", "lock_path_for", "lookup", "matches", "materialize_skills", "mcp_files", "message_input",
    "message_refused", "otel_wanted", "output_errors", "parse_choice", "parse_context", "parse_context_policy",
    "parse_duration", "parse_fallback_rule", "parse_limits", "parse_retention", "part_to_attachment", "parts_used",
    "pattern_package", "persona_applier", "produce", "register_pattern", "remote_spec", "reply_events",
    "resolve_instrumentation", "resolve_output", "retry_message", "select_model", "session_output",
    "skill_front_matter", "standard_patterns", "stdio_environment", "task_argument", "text_tool", "tighten_limits",
    "to_text", "tool_gate", "tree_components", "tree_fallback", "typed_choice", "ui_applier", "ui_problems",
    "unit_members", "unit_of", "unsupported_issues", "validate_params", "value_schema", "view_of", "walk_tree",
    "workspace_notices",
]

# The media, memory and knowledge, and session store names are listed with their own modules.
__all__ += _media.__all__
__all__ += _memory_api.__all__
__all__ += _sessions_api.__all__
