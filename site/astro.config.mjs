// @ts-check
import starlight from '@astrojs/starlight';
import { defineConfig } from 'astro/config';

// In development the playground page talks to a local runner (npx moon run playground:dev);
// in production the ingress sends /api/playground to the runner on the same host.
const playgroundApi = { '/api/playground': process.env.PLAYGROUND_API ?? 'http://127.0.0.1:8787' };

export default defineConfig({
  site: 'https://crewcompose.chrisjowen.net',
  vite: { server: { proxy: playgroundApi }, preview: { proxy: playgroundApi } },
  integrations: [
    starlight({
      title: 'Crew Compose',
      description: 'agent/v1: one harness-neutral config.yaml for an AI agent, crew/v1 for teams of agents, crew/v2 for long-running workflows, a validator and lock file, and adapters that run them on Deep Agents, the Claude Agent SDK and Pi.',
      logo: { src: './src/assets/mark.svg', alt: '', replacesTitle: false },
      favicon: '/favicon.svg',
      social: [{ icon: 'github', label: 'GitHub', href: 'https://github.com/chrisjowen/crewcompose' }],
      editLink: { baseUrl: 'https://github.com/chrisjowen/crewcompose/edit/main/site/' },
      customCss: [
        '@fontsource-variable/bricolage-grotesque',
        '@fontsource-variable/public-sans',
        '@fontsource/ibm-plex-mono/400.css',
        '@fontsource/ibm-plex-mono/500.css',
        './src/styles/theme.css',
      ],
      expressiveCode: {
        themes: ['github-dark-default', 'github-light'],
        styleOverrides: {
          borderRadius: '6px',
          codeFontFamily: "'IBM Plex Mono', ui-monospace, monospace",
          uiFontFamily: "'Public Sans Variable', system-ui, sans-serif",
        },
      },
      sidebar: [
        { label: 'Playground', link: '/playground/', badge: { text: 'Live', variant: 'success' } },
        {
          label: 'Start here',
          items: ['start/introduction', 'start/first-agent', 'start/cli'],
        },
        {
          label: 'The spec',
          items: [
            'spec/overview',
            'spec/prompt',
            'spec/model',
            'spec/params',
            'spec/output',
            'spec/media',
            'spec/tools',
            'spec/mcp',
            'spec/skills',
            'spec/memory-and-knowledge',
            'spec/sessions',
            'spec/hooks-and-guards',
            'spec/workspace',
            'spec/limits',
            'spec/extensions',
            'spec/generative-ui',
            'spec/references',
            'spec/secrets',
            'spec/metadata',
            'spec/validation',
          ],
        },
        {
          label: 'Crews',
          items: ['crews/overview', 'crews/members', 'crews/patterns', 'crews/messages', 'crews/harnesses'],
        },
        {
          label: 'Workflows',
          items: ['workflows/overview', 'workflows/firstmate'],
        },
        {
          label: 'Evals',
          items: ['evals/overview'],
        },
        {
          label: 'Integrations',
          items: ['integrations/otel', 'integrations/mlops', 'integrations/kest'],
        },
        {
          label: 'Harnesses',
          items: [
            'harnesses/overview',
            'harnesses/deep-agents',
            'harnesses/claude-agent-sdk',
            'harnesses/pi',
            'harnesses/write-an-adapter',
          ],
        },
        {
          label: 'Reference',
          items: ['reference/fields', 'reference/examples', 'reference/specification', 'reference/crew-specification', 'reference/workflow-specification', 'reference/evals-specification'],
        },
      ],
    }),
  ],
});
