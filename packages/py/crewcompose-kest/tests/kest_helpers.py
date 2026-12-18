from pathlib import Path

from crewcompose import DirectoryRegistry
from crewcompose_adapter import HandlerRegistry, Policy, SessionInfo, load_crew
from crewcompose_kest import Kest, KestSettings, load_settings, register_kest

ROOT = Path(__file__).resolve().parents[4]
EXAMPLE = ROOT / "examples" / "kest-crew"
#: A fixed Ed25519 seed, so the signer's key is the same on every run.
SEED = "11" * 32


def secrets(name: str) -> str | None:
    return {"KEST_SIGNING_KEY": SEED}.get(name)


def write_policies(tmp_path: Path) -> Path:
    """A policy root holding a Rego and a Cedar policy."""
    (tmp_path / "shell.rego").write_text(
        "package test.shell\n"
        "import rego.v1\n"
        "default allow := false\n"
        'allow if { not startswith(input.object.attributes.args.command, "rm "); not "internet" in input.taints }\n'
        'reason := "rm is not allowed here" if startswith(input.object.attributes.args.command, "rm ")\n'
    )
    (tmp_path / "messages.cedar").write_text(
        "permit (principal, action, resource);\n"
        'forbid (principal, action, resource == Resource::"ops") when { context.trust_score < 50 };\n'
    )
    return tmp_path


def make_kest(policies: Path) -> Kest:
    return Kest(
        KestSettings(principal="spiffe://test/agents", signing_key="KEST_SIGNING_KEY"), root=policies, secrets=secrets
    )


def policy_for(kest: Kest, hooks: dict, guards: dict, session: str = "s1", agent: str = "agent") -> Policy:
    """An crewcompose Policy whose hooks and guards are the given entries, with the kest handlers bound."""
    from crewcompose_adapter.types import HandlerEntry, Match

    def entries(spec: dict) -> dict:
        return {
            event: [
                HandlerEntry(
                    "kest",
                    e.get("with", {}),
                    f"/{event}/{i}",
                    Match(**{("from_" if k == "from" else k): [v] for k, v in e["match"].items()})
                    if "match" in e
                    else None,
                )
                for i, e in enumerate(items)
            ]
            for event, items in spec.items()
        }

    class Source:
        def __init__(self) -> None:
            self.hooks = entries(hooks)
            self.guards = entries(guards)

    return Policy(Source(), SessionInfo(session, agent, {}), register_kest(HandlerRegistry(), kest))


def example_crew():
    """The kest-crew example, loaded and bound: its crew, its two members and the Kest that guards them."""
    crew = load_crew(
        EXAMPLE / "crew.yaml", registry=DirectoryRegistry(str(ROOT / "registry"), default_registry="crewcompose")
    )
    lead, operator = (member.agent for member in crew.members)
    kest = Kest(load_settings(EXAMPLE / "agents" / "lead.yaml"), secrets=secrets).bind(EXAMPLE / "crew.yaml")
    handlers = register_kest(HandlerRegistry(), kest)
    run = "run-1"
    return (
        kest,
        Policy(crew, SessionInfo(run, crew.name, {}), handlers),
        Policy(lead, SessionInfo(f"{run}:lead", lead.name, {}), handlers),
        Policy(operator, SessionInfo(f"{run}:operator", operator.name, {}), handlers),
    )
