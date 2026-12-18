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
  claims: {
    label: 'Media agent',
    kind: 'agent',
    main: 'config.yaml',
    avatar: 'CA',
    color: 'var(--m5)',
    blurb: 'Attach photos of the damage, or a voice note, with the paperclip or by dropping them here. Its io block says what it takes and gives; a harness that cannot carry that refuses it at load time.',
    suggestions: [
      ['Is a cracked windscreen covered?', 'text alone is always within io.input'],
      ['Estimate the repair for the photo I attached.', 'attach a JPEG or PNG first: it is checked against io.input'],
      ['Read your answer out to me, please.', 'audio output: only on a harness whose matrix carries it'],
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
  parallel: {
    label: 'Parallel crew',
    kind: 'crew',
    main: 'crew.yaml',
    avatar: 'PR',
    color: 'var(--m1)',
    blurb: 'Describe a change. Three reviewers look at it at the same time, each result kept under its own key; the lead gathers them into one verdict.',
    suggestions: [
      ['We cache every API response for a day to cut latency.', 'security, performance and docs at once, then the lead'],
      ['We are renaming the public `user_id` field to `account_id`.', 'each branch keeps its own output key'],
      ['Add a debug endpoint that dumps the config.', 'one reviewer objects; the lead weighs it'],
    ],
  },
  hierarchy: {
    label: 'Hierarchy crew',
    kind: 'crew',
    main: 'crew.yaml',
    avatar: 'HL',
    color: 'var(--m3)',
    blurb: 'Give the director a launch to plan. It delegates workstreams to two leads, and the engineering lead delegates further to two engineers.',
    suggestions: [
      ['Plan the launch of dark mode for our web app.', 'director → leads → engineers, then back up'],
      ['Plan a public beta of our new search, two weeks out.', 'two levels of delegation, each a guarded message'],
      ['We need passkey login by the end of the quarter.', 'the tree stays within max_depth'],
    ],
  },
  refine: {
    label: 'Refinement loop',
    kind: 'crew',
    main: 'crew.yaml',
    avatar: 'RL',
    color: 'var(--m2)',
    blurb: 'Ask for release notes. A writer drafts and an editor reviews (review@1), inside a loop@1 that revises until the editor passes the draft.',
    suggestions: [
      ['Release notes for v2.0: faster sync, and the `--legacy` flag is removed.', 'draft, review, revise until pass'],
      ['Release notes for a security fix to token refresh.', 'the editor checks the criteria'],
      ['Release notes: we dropped Node 18 support.', 'a breaking change needs a migration step'],
    ],
  },
  approval: {
    label: 'Approval crew',
    kind: 'crew',
    main: 'crew.yaml',
    avatar: 'AP',
    color: 'var(--m4)',
    blurb: 'Ask for a database migration. The planner proposes it and the run pauses for your approval; only an approved plan reaches the runner.',
    suggestions: [
      ['Split the users.name column into first_name and last_name.', 'human@1: approve or decline the plan'],
      ['Add an index on orders.created_at.', 'approve it and the runner carries it out'],
      ['Drop the legacy sessions table.', 'decline it and nothing runs'],
    ],
  },
  typed: {
    label: 'Typed answers',
    kind: 'agent',
    main: 'config.yaml',
    avatar: 'PR',
    color: 'var(--m2)',
    blurb: 'Paste a diff or describe a change. Every answer is a verdict matching schemas/review.json: the runtime validates it, retries, and fails the turn closed if it never matches.',
    suggestions: [
      ['Review: we added `retry(3)` around the payment call but no test.', 'a typed fail with findings'],
      ['Review: renamed a local variable from x to count.', 'a typed pass; the summary is the text'],
      ['Just say hi, no JSON please.', 'require: true; the runtime asks again for the schema'],
    ],
  },
  ui: {
    label: 'Generative UI',
    kind: 'agent',
    main: 'config.yaml',
    avatar: 'TP',
    color: 'var(--m3)',
    blurb: 'Ask for trip ideas. Answers are ui@1 component trees from the openui library, rendered here, with a text fallback; an after_ui guard asks you before a form is shown.',
    suggestions: [
      ['Three weekend trips from London under £400, as cards.', 'a stack of cards: the ui event and its fallback'],
      ['Help me book Lisbon: ask me for my dates.', 'a form: the after_ui guard asks you first'],
      ['Compare Porto and Seville in a table.', 'a table component from the same library'],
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
    ['Use prompt and prompt_ref', (t) => (/prompt_ref:/.test(t) ? t.replace(/prompt_ref:.*\n/, (m) => `${m}prompt: You are a concierge.\n`) : t.replace(/\nprompt: \|/, '\nprompt_ref: prompts://crewcompose/concierge@1\nprompt: |'))],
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
  parallel: [
    ['Two branches, one key', (t) => t.replace(/key: docs/, 'key: security')],
    ['One member, two branches', (t) => t.replace(/run: docs/, 'run: security')],
    ['Gather with an unknown member', (t) => t.replace(/gather: \{ member: lead \}/, 'gather: { member: chair }')],
  ],
  hierarchy: [
    ['Deeper than max_depth', (t) => t.replace(/max_depth: 2/, 'max_depth: 1')],
    ['A manager under itself', (t) => t.replace(/reports: \[backend, frontend\]/, 'reports: [backend, director]')],
    ['Report to an unknown member', (t) => t.replace(/reports: \[engineering, marketing\]/, 'reports: [engineering, marketing, sales]')],
  ],
  refine: [
    ['More iterations than max_rounds', (t) => t.replace(/max_iterations: 3/, 'max_iterations: 5')],
    ['Nest an unknown pattern', (t) => t.replace(/pattern: review@1/, 'pattern: critique@1')],
    ['An unknown critic in the nested review', (t) => t.replace(/critic: editor/, 'critic: proofreader')],
  ],
  approval: [
    ['A person before a handler', (t) => t.replace(/  max_fixes: 2/, '  by: [human, handler:auto-approve]\n  max_fixes: 2')],
    ['Hand off to an unknown member', (t) => t.replace(/then: runner/, 'then: deployer')],
  ],
  kest: [
    ['Point a policy outside the files', (t) => t.replace(/policy: file:\.\/policies\/messages\.cedar/, 'policy: file:../../etc/passwd.cedar')],
    ['Give kest an unknown option', (t) => t.replace(/with: \{ policy: file:\.\/policies\/messages\.cedar \}/, 'with: { policy: file:./policies/messages.cedar, mode: strict }')],
    ['Use a missing policy', (t) => t.replace(/messages\.cedar/, 'handoffs.cedar')],
  ],
};
