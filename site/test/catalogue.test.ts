import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { catalogueOf, iconSrc, localized, needsNewSession, pageLocale, starterTurn } from '../src/lib/catalogue.ts';

describe('catalogueOf', () => {
  it('reads the title, tags, maturity, icon and starter prompts of the entry file', () => {
    const doc = {
      spec: 'agent/v1',
      name: 'support-desk',
      description: 'Answers order questions.',
      metadata: {
        title: 'Support Desk',
        tags: ['support', 'refunds'],
        maturity: 'beta',
        icon: 'file:./icon.svg',
        starter_prompts: [
          { id: 'where-is-my-order', label: 'Where is my order?', prompt: 'Where is order 123?' },
          { label: 'Damaged delivery', prompt: 'My order arrived damaged.', params: { store: 'Acme' } },
        ],
      },
    };
    assert.deepEqual(catalogueOf(doc, 'config.yaml'), {
      name: 'support-desk',
      title: 'Support Desk',
      description: 'Answers order questions.',
      locale: 'en',
      tags: ['support', 'refunds'],
      maturity: 'beta',
      icon: { file: 'icon.svg' },
      starterPrompts: [
        { index: 0, id: 'where-is-my-order', label: 'Where is my order?', prompt: 'Where is order 123?' },
        { index: 1, label: 'Damaged delivery', prompt: 'My order arrived damaged.', params: { store: 'Acme' } },
      ],
    });
  });

  it('falls back to the name, with no tags and no starter prompts, without metadata', () => {
    assert.deepEqual(catalogueOf({ spec: 'crew/v1', name: 'design-review' }, 'crew.yaml'), { name: 'design-review', title: 'design-review', locale: 'en', tags: [], starterPrompts: [] });
    assert.equal(catalogueOf({ spec: 'agent/v1' }, 'config.yaml'), undefined);
    assert.equal(catalogueOf(undefined, 'config.yaml'), undefined);
  });

  it("shows localised strings in the page's locale, else the default locale", () => {
    const doc = {
      name: 'reviewer',
      metadata: {
        default_locale: 'en',
        title: { en: 'Pull Request Reviewer', fr: 'Relecteur de pull requests' },
        starter_prompts: [{ label: { en: 'Review', fr: 'Relire' }, prompt: 'Review the open pull request.' }],
      },
    };
    assert.equal(catalogueOf(doc, 'config.yaml', 'fr')?.title, 'Relecteur de pull requests');
    assert.equal(catalogueOf(doc, 'config.yaml', 'fr')?.starterPrompts[0]?.label, 'Relire');
    assert.equal(catalogueOf(doc, 'config.yaml', 'de')?.title, 'Pull Request Reviewer');
    assert.equal(localized({ fr: 'Bonjour' }, 'de', 'en'), undefined);
  });

  it('reads owner, license and links, like the runner', () => {
    const doc = {
      name: 'support-desk',
      metadata: {
        owner: { name: 'Acme', url: 'https://acme.example', email: 'team@acme.example' },
        license: 'MIT',
        links: { homepage: 'https://acme.example', repository: 'https://github.com/acme/support-desk' },
      },
    };
    const catalogue = catalogueOf(doc, 'config.yaml');
    assert.deepEqual(catalogue?.owner, { name: 'Acme', url: 'https://acme.example', email: 'team@acme.example' });
    assert.equal(catalogue?.license, 'MIT');
    assert.deepEqual(catalogue?.links, { homepage: 'https://acme.example', repository: 'https://github.com/acme/support-desk' });
  });

  it('omits owner and links that are not given as expected, rather than showing a partial value', () => {
    assert.equal(catalogueOf({ name: 'a', metadata: { owner: { url: 'https://x.example' } } }, 'config.yaml')?.owner, undefined);
    assert.equal(catalogueOf({ name: 'a', metadata: { links: { homepage: 1 } } }, 'config.yaml')?.links, undefined);
  });

  it('resolves a file: icon against the entry file, like the runner', () => {
    assert.deepEqual(catalogueOf({ name: 'a', metadata: { icon: 'file:../shared/icon.svg' } }, 'agents/a.yaml')?.icon, { file: 'shared/icon.svg' });
    assert.deepEqual(catalogueOf({ name: 'a', metadata: { icon: 'https://example.com/a.svg' } }, 'config.yaml')?.icon, { url: 'https://example.com/a.svg' });
  });
});

describe('iconSrc', () => {
  it("shows a file: icon from the page's own copy of an SVG, as a data: URL", () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>';
    const src = iconSrc({ file: 'icon.svg' }, { 'icon.svg': svg });
    assert.ok(src?.startsWith('data:image/svg+xml;charset=utf-8,'));
    assert.equal(decodeURIComponent(src!.slice('data:image/svg+xml;charset=utf-8,'.length)), svg);
  });

  it('shows nothing for a file that is not in the set, or is not an SVG', () => {
    assert.equal(iconSrc({ file: 'icon.svg' }, {}), undefined);
    assert.equal(iconSrc({ file: 'icon.png' }, { 'icon.png': 'not text' }), undefined);
    assert.equal(iconSrc(undefined, {}), undefined);
  });

  it('uses an https icon as it is, and nothing else', () => {
    assert.equal(iconSrc({ url: 'https://example.com/a.svg' }, {}), 'https://example.com/a.svg');
    assert.equal(iconSrc({ url: 'javascript:alert(1)' }, {}), undefined);
    assert.equal(iconSrc({ url: 'https://example.com/a.svg" onerror="x' }, {}), undefined);
  });
});

describe('starter prompts', () => {
  it('names a starter by its id, else by its index', () => {
    assert.deepEqual(starterTurn({ index: 0, id: 'where-is-my-order', label: 'l', prompt: 'p' }), { starter: 'where-is-my-order' });
    assert.deepEqual(starterTurn({ index: 2, label: 'l', prompt: 'p' }), { starter: 2 });
  });

  // The runner refuses (409) a starter with params once the session has started.
  it('needs a new session only for a starter with params after the first turn', () => {
    const plain = { index: 0, label: 'l', prompt: 'p' };
    const withParams = { index: 1, label: 'l', prompt: 'p', params: { store: 'Acme' } };
    assert.equal(needsNewSession(plain, true), false);
    assert.equal(needsNewSession(withParams, false), false);
    assert.equal(needsNewSession(withParams, true), true);
  });
});

describe('pageLocale', () => {
  it('passes a BCP 47-shaped language tag and drops anything else', () => {
    assert.equal(pageLocale('en-GB'), 'en-GB');
    assert.equal(pageLocale('pt-BR'), 'pt-BR');
    assert.equal(pageLocale(''), undefined);
    assert.equal(pageLocale('en_GB'), undefined);
    assert.equal(pageLocale(undefined), undefined);
  });
});
