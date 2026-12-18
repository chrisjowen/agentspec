# The operator's shell. Kest evaluates data.crewcompose.commands.allow with the event's context:
# input.object.attributes.args is the tool call's arguments, input.taints and input.trust_score
# are the run's lineage so far. `reasons` is shown to the model when a call is denied.
package crewcompose.commands

import rego.v1

default allow := false

allow if {
	count(reasons) == 0
}

command := input.object.attributes.args.command

risky_patterns := [
	`(^|\s)rm\s+-[a-zA-Z]*[rf]`,
	`(^|\s)sudo(\s|$)`,
	`(^|\s)(mkfs|dd|shutdown|reboot)(\s|$)`,
	`curl[^|]*\|\s*(ba|z)?sh`,
	`git\s+push\s+.*(--force|-f)(\s|$)`,
	`chmod\s+(-R\s+)?777`,
]

read_only := {"ls", "cat", "grep", "head", "tail", "df", "du", "ps", "uptime", "whoami"}

reasons contains sprintf("%s is a risky command", [command]) if {
	some pattern in risky_patterns
	regex.match(pattern, command)
}

reasons contains "the run has read content from the internet, so only read-only commands may run" if {
	"internet" in input.taints
	not split(trim_space(command), " ")[0] in read_only
}

reasons contains sprintf("the run's trust score is %d", [input.trust_score]) if {
	input.trust_score < 5
}
