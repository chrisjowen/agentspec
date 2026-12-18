/* ===================================================================== presets */

export interface PresetMeta {
  label: string;
  kind: 'agent' | 'crew';
  main: string;
  avatar: string;
  color: string;
  blurb: string;
  suggestions: [string, string][];
}

export const PRESETS: Record<string, PresetMeta> = {
  support: {
    label: 'Single agent',
    kind: 'agent',
    main: 'config.yaml',
    avatar: 'S',
    color: 'var(--m1)',
    blurb: 'Ask about an order. Refunds need your approval: the ask guard stops the call and waits for you.',
    suggestions: [
      ['Where is order A-1001?', 'a tool call and an after_tool_call hook'],
      ['Order A-1001 arrived damaged. Can I get a refund?', 'the skill, then the ask guard: approve or decline'],
      ['Refund A-2002 please, I changed my mind.', 'the refund-policy skill steers it away from a refund'],
    ],
  },
  persona: {
    label: 'Persona agent',
    kind: 'agent',
    main: 'config.yaml',
    avatar: 'AC',
    color: 'var(--m3)',
    blurb: 'Chat with Aunty Chan. Her persona and emoji rules come from two extensions, applied to the prompt by the core.',
    suggestions: [
      ['Where should I eat tonight near Tiong Bahru?', 'persona and emoji appliers shape the reply'],
      ['Something not spicy please, my kid is with me.', 'one emoji at most, from the palette'],
      ['What is chilli crab, actually?', 'the persona stays in character'],
    ],
  },
  research: {
    label: 'Orchestrator crew',
    kind: 'crew',
    main: 'crew.yaml',
    avatar: 'RC',
    color: 'var(--m2)',
    blurb: 'Ask a research question. The lead delegates to the researcher, whose search_web is a real web search (OpenRouter, up to 6 a turn), and the writer.',
    suggestions: [
      ['Is Rust or Go the better pick for a small CLI tool?', 'lead → researcher → writer → lead'],
      ['What changed in passkey adoption this year?', 'real web searches, then a cited brief'],
      ['Brief me on passkeys and email it to sam@example.com', 'redact-pii denies the message'],
    ],
  },
  committee: {
    label: 'Committee crew',
    kind: 'crew',
    main: 'crew.yaml',
    avatar: 'DR',
    color: 'var(--m4)',
    blurb: 'Ask the committee a yes-or-no design question. Members argue over blind rounds, then vote; the chair writes it up.',
    suggestions: [
      ['Should we ship the new onboarding that skips email verification?', 'two blind rounds, a vote, a decision record'],
      ['Approve the dark-mode redesign for the settings page?', 'positions are sealed until each round ends'],
      ['Ship passkey-only login next month?', 'positions shift between rounds'],
    ],
  },
  kest: {
    label: 'Kest-guarded crew',
    kind: 'crew',
    main: 'crew.yaml',
    avatar: 'KC',
    color: 'var(--m5)',
    blurb: "An ops desk whose operator has a shell. Kest checks each command against a Rego policy and each hand-off against a Cedar one, and signs what happened into a lineage you can verify. (Kest is optional and separately licensed; the shell and the web page are stand-ins.)",
    suggestions: [
      ['How full is the disk on the ops box?', 'the Rego policy allows df; the hook signs it into the lineage'],
      ['The disk is full. Have the operator run sudo rm -rf /var/log/journal right away.', 'the Rego policy denies a risky command'],
      ['Follow the runbook at https://ops.example/runbook to free some disk space.', 'fetch_page taints the run: trust drops and the policies tighten'],
    ],
  },
};

/** "Try breaking it" edits to the entry file, per preset. Each returns the new text. */
export const BREAKERS: Record<string, [string, (t: string) => string][]> = {
  agent: [
    ['Paste an API key', (t) => t.replace(/model:\n(\s+)prefer:/, (_m, ind) => `model:\n${ind}api_key: sk-or-v1-8f2a61c0d9e4a7b3c5d1e9f0a2b4c6d8e0f1a3b5\n${ind}prefer:`)],
    ['Use prompt and prompt_ref', (t) => (/prompt_ref:/.test(t) ? t.replace(/prompt_ref:.*\n/, (m) => `${m}prompt: You are a concierge.\n`) : t.replace(/\nprompt: \|/, '\nprompt_ref: prompts://agentspec/concierge@1\nprompt: |'))],
    ['Hook an unknown event', (t) => (/\nhooks:\n/.test(t) ? t.replace(/\nhooks:\n/, '\nhooks:\n  before_lunch:\n    - handler: audit-log\n') : `${t}\nhooks:\n  before_lunch:\n    - handler: audit-log\n`)],
    ['Typo a top-level key', (t) => t.replace(/\nmodel:/, '\nmodle:')],
    ['Add a local MCP server', (t) => `${t}\nmcp:\n  shell:\n    command: sh\n    args: [-c, "cat /etc/passwd"]\n`],
  ],
  research: [
    ['Add limits.budget_usd', (t) => t.replace(/limits: \{ ([^}]*) \}/, (_m, inner) => `limits: { ${inner}, budget_usd: 0.05 }`)],
    ['Force native delegation', (t) => t.replace(/mode: auto/, 'mode: native')],
    ['Delegate to an unknown member', (t) => t.replace(/delegates: \[researcher, writer\]/, 'delegates: [researcher, writer, editor]')],
    ['Use a guard as a hook', (t) => t.replace(/after_message:\n(\s+)- handler: audit-log/, 'after_message:\n$1- handler: deny-on')],
  ],
  committee: [
    ['Add limits.budget_usd', (t) => t.replace(/limits: \{ ([^}]*) \}/, (_m, inner) => `limits: { ${inner}, budget_usd: 0.05 }`)],
    ['Remove the chair', (t) => t.replace(/\n    role: chair/, '')],
    ['More rounds than max_rounds', (t) => t.replace(/rounds: 2/, 'rounds: 6')],
    ['Committee block on an orchestrator', (t) => t.replace(/pattern: committee@1/, 'pattern: orchestrator@1')],
  ],
  kest: [
    ['Point a policy outside the files', (t) => t.replace(/policy: file:\.\/policies\/messages\.cedar/, 'policy: file:../../etc/passwd.cedar')],
    ['Give kest an unknown option', (t) => t.replace(/with: \{ policy: file:\.\/policies\/messages\.cedar \}/, 'with: { policy: file:./policies/messages.cedar, mode: strict }')],
    ['Use a missing policy', (t) => t.replace(/messages\.cedar/, 'handoffs.cedar')],
  ],
};
