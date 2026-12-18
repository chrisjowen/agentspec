import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { validateAgent } from '../src/validate.ts';
import { agent } from './helpers.ts';

describe('io block', () => {
  it('accepts the issue #24 sketch', async () => {
    const result = await validateAgent(
      agent({
        io: {
          input: { text: true, image: { types: ['image/png', 'image/jpeg'], max_bytes: '10mb', max_parts: 5 }, audio: { types: ['audio/*'] } },
          output: { text: true, audio: { types: ['audio/mpeg'] } },
        },
        params: { policy_document: { type: 'string', contentMediaType: 'application/pdf', contentEncoding: 'base64' } },
        guards: { before_turn: [{ handler: 'h', match: { media: ['image/*', 'audio/*'] } }] },
      }),
    );
    assert.deepEqual(result.diagnostics, []);
  });

  it('accepts boolean modalities and integer limits', async () => {
    const result = await validateAgent(agent({ io: { input: { image: true, file: { max_bytes: 1000 } }, output: { video: false } } }));
    assert.deepEqual(result.diagnostics, []);
  });

  const invalid: [string, unknown, string, string][] = [
    ['an unknown modality', agent({ io: { input: { document: true } } }), 'schema', '/io/input/document'],
    ['an unknown direction', agent({ io: { both: { text: true } } }), 'schema', '/io/both'],
    ['an unknown modality key', agent({ io: { input: { image: { formats: ['png'] } } } }), 'schema', '/io/input/image'],
    ['a malformed media type', agent({ io: { input: { image: { types: ['png'] } } } }), 'schema', '/io/input/image'],
    ['an upper-case media type', agent({ io: { input: { image: { types: ['image/PNG'] } } } }), 'schema', '/io/input/image'],
    ['empty types', agent({ io: { input: { image: { types: [] } } } }), 'schema', '/io/input/image'],
    ['a malformed max_bytes', agent({ io: { input: { image: { max_bytes: '10 megabytes' } } } }), 'schema', '/io/input/image'],
    ['a zero max_parts', agent({ io: { input: { image: { max_parts: 0 } } } }), 'schema', '/io/input/image'],
    ['a non-boolean text', agent({ io: { output: { text: 'yes' } } }), 'schema', '/io/output/text'],
    ['an audio type under image', agent({ io: { input: { image: { types: ['audio/mpeg'] } } } }), 'io', '/io/input/image/types/0'],
    ['an image type under file', agent({ io: { output: { file: { types: ['application/pdf', 'image/png'] } } } }), 'io', '/io/output/file/types/1'],
    ['a file param with a bad media type', agent({ params: { doc: { type: 'string', contentMediaType: 'pdf' } } }), 'io', '/params/doc/contentMediaType'],
    ['a file param with a non-base64 encoding', agent({ params: { doc: { type: 'string', contentMediaType: 'application/pdf', contentEncoding: 'base32' } } }), 'io', '/params/doc/contentEncoding'],
    ['a template that inlines a file param', agent({ prompt: 'Read {{params.doc}}.', params: { doc: { type: 'string', contentMediaType: 'application/pdf', contentEncoding: 'base64' } } }), 'io', '/prompt'],
    ['a with: that inlines a file param', agent({ params: { doc: { type: 'string', contentMediaType: 'application/pdf' } }, hooks: { before_turn: [{ handler: 'h', with: { file: '{{params.doc?}}' } }] } }), 'io', '/hooks/before_turn/0/with/file'],
  ];
  it('accepts templates and conditions that read a file param\'s description', async () => {
    const result = await validateAgent(
      agent({
        prompt: 'The policy is {{params.doc.size}} bytes of {{params.doc.media_type}}.',
        params: { doc: { type: 'string', contentMediaType: 'application/pdf', contentEncoding: 'base64' } },
        tools: { t: { type: 'function', description: 'Read it.', when: { path: 'params.doc.media_type', equals: 'application/pdf' } } },
      }),
    );
    assert.deepEqual(result.diagnostics, []);
  });
  for (const [name, doc, code, ptr] of invalid) {
    it(`rejects ${name}`, async () => {
      const result = await validateAgent(doc);
      assert.equal(result.valid, false);
      assert.ok(
        result.diagnostics.some((d) => d.code === code && d.pointer === ptr),
        `expected ${code} at "${ptr}", got ${JSON.stringify(result.diagnostics)}`,
      );
    });
  }
});
