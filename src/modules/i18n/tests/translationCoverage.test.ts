import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from 'vitest';

import { i18n } from '@/modules/i18n';
import { languages } from '@/modules/i18n/languages';
import koGit from '@/modules/i18n/locales/ko/git.json';
import zhCNGit from '@/modules/i18n/locales/zh-CN/git.json';
import zhTWGit from '@/modules/i18n/locales/zh-TW/git.json';

// A missing Git bundle silently falls back to English. Check the registered
// resources as well as their contents.
const LOCALES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'locales',
);

const GIT_LOCALES = ['zh-CN', 'zh-TW', 'ko'] as const;

/** Flattens a bundle into `a.b.c` -> leaf value, the form i18next resolves. */
const flatten = (
  value: unknown,
  prefix = '',
  into = new Map<string, string>(),
): Map<string, string> => {
  if (value === null || typeof value !== 'object') {
    into.set(prefix, String(value));
    return into;
  }

  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    flatten(child, prefix ? `${prefix}.${key}` : key, into);
  }

  return into;
};

/** `{{ name }}` interpolations a translation must keep verbatim. */
const placeholdersOf = (text: string): string[] =>
  (text.match(/\{\{\s*[\w.]+\s*\}\}/g) ?? []).map(token => token.replace(/\s+/g, ''));

/** Rich-text tags a translation must keep balanced and identical in count. */
const refTagsOf = (text: string): number => (text.match(/<\/?ref>/g) ?? []).length;

const gitBundles = {
  ko: koGit,
  'zh-CN': zhCNGit,
  'zh-TW': zhTWGit,
} as const;

test.each(languages.map(language => language.value))('%s registers diagram and image controls without fallback', locale => {
  for (const key of ['expandImage', 'actualSize', 'loading', 'error']) {
    expect(i18n.getResource(locale, 'codeEditor', 'filePreview.' + key)?.trim()).toBeTruthy();
  }
  for (const key of ['chart', 'source', 'copy', 'copied', 'zoomIn', 'zoomOut', 'fit', 'preview', 'edit']) {
    expect(i18n.getResource(locale, 'codeEditor', 'diagram.' + key)?.trim()).toBeTruthy();
  }
  for (const key of ['fullscreen', 'close']) {
    expect(i18n.getResource(locale, 'codeEditor', 'actions.' + key)?.trim()).toBeTruthy();
  }
});

describe('roz inspector locale coverage', () => {
  test.each([
    ['zh-CN', '查看会话', '右侧查看', '正在右侧查看', '全页打开'],
    ['en', 'Open session', 'View on right', 'Viewing on right', 'Full page'],
  ])('%s distinguishes opening a session from viewing it on the right', (locale, openSession, inspectOnRight, observing, fullPage) => {
    expect(i18n.getResourceBundle(locale, 'roz')).toMatchObject({ openSession, inspectOnRight, observing, fullPage });
  });

  test.each(languages.map(language => language.value))('%s registers all task and header keys without fallback', locale => {
    const roz = flatten(i18n.getResourceBundle(locale, 'roz'));
    expect([...roz.keys()]).toEqual([...flatten(i18n.getResourceBundle('en', 'roz')).keys()]);
    for (const key of ['openSession', 'viewExecutionSession', 'viewReviewSession', 'inspectOnRight', 'observing', 'observer',
      'quoteLeft', 'fullPage', 'resizeInspector', 'closeRightPane', 'emptyProcess',
      'diffExpandFile', 'diffChangesOnly', 'diffContextError', 'diffContextPartial',
      'instructionsHint', 'profileHint', 'memoryHint', 'memoryTopics', 'noTopics', 'topicName', 'topicBody',
      'contextConflict', 'reloadContext', 'newTopic', 'confirmTopicDelete', 'characters', 'interrupted']) {
      expect(roz.get(key)?.trim()).toBeTruthy();
    }
    for (const key of ['auxiliaryTitle', 'auxiliaryHint', 'auxiliaryEmpty', 'auxiliaryRequired', 'digestDisabledHint',
      'schedulerControl', 'schedulerControlHint', 'pauseScheduling', 'pausedBanner', 'pausedSubtitle',
      'backToTasks', 'executionRequirement', 'acceptanceCriteria', 'taskManagement', 'requirements', 'executorAndModel', 'pathCopyFailed',
      'taskSchedule', 'editSchedule', 'editRequirement', 'futureRequirement', 'runNow', 'confirmRunNow', 'runQueued',
      'recurringBusy', 'recurringPaused', 'triggerConflict', 'dailyLimitReached', 'olderRuns', 'lastCronSuccess', 'lastCronError',
      'allTasks', 'scheduledTasks', 'filterTasks', 'searchTasks', 'clearTaskSearch', 'noMatchingTasks', 'resetTaskFilters', 'nextRun']) {
      const text = roz.get(key)?.trim();
      expect(text, key).toBeTruthy();
      if (locale !== 'en') expect(text, key).not.toBe(i18n.getResource('en', 'roz', key));
    }
    for (const key of ['changedFilesCount', 'createdFilesCount', 'modifiedFilesCount', 'diffExpandLines', 'diffExpandUp', 'diffExpandDown']) {
      expect(placeholdersOf(roz.get(key) ?? '')).toEqual(['{{count}}']);
    }
    for (const key of ['tabs.chat', 'status.chatConnected', 'status.reconnecting',
      'buttons.edit', 'buttons.cancel', 'buttons.save', 'buttons.confirm']) {
      expect(i18n.getResource(locale, 'common', key)).toBeTruthy();
    }
  });
});

describe('Git namespace coverage', () => {
  // Without this floor every assertion below would pass vacuously if the
  // resource bundles silently stopped importing (an empty bundle has no
  // missing keys and no blank values).
  test('the English git baseline actually loaded', () => {
    expect(flatten(i18n.getResourceBundle('en', 'git')).size).toBeGreaterThan(150);
  });

  test.each(GIT_LOCALES)('%s registers the git namespace', locale => {
    expect(i18n.hasResourceBundle(locale, 'git')).toBe(true);
  });

  test.each(GIT_LOCALES)('%s translates every English git key', locale => {
    const en = flatten(i18n.getResourceBundle('en', 'git'));
    const localized = flatten(gitBundles[locale]);

    const missing = [...en.keys()].filter(key => !localized.has(key));

    expect(missing, `missing ${locale} git keys: ${missing.join(', ')}`).toEqual([]);
  });

  test.each(GIT_LOCALES)('%s has no empty git translation', locale => {
    const blank = [...flatten(gitBundles[locale])]
      .filter(([, text]) => text.trim() === '')
      .map(([key]) => key);

    expect(blank, `blank ${locale} git keys: ${blank.join(', ')}`).toEqual([]);
  });

  test.each(GIT_LOCALES)('%s keeps the git placeholders intact', locale => {
    const en = flatten(i18n.getResourceBundle('en', 'git'));
    const localized = flatten(gitBundles[locale]);

    const drifted: string[] = [];

    for (const [key, english] of en) {
      const translation = localized.get(key);

      if (translation === undefined) {
        continue;
      }

      const expected = placeholdersOf(english).sort().join('|');
      const actual = placeholdersOf(translation).sort().join('|');

      if (expected !== actual || refTagsOf(english) !== refTagsOf(translation)) {
        drifted.push(key);
      }
    }

    expect(drifted, `placeholder drift in ${locale}: ${drifted.join(', ')}`).toEqual([]);
  });
});

/**
 * The reported symptom was literal English on screen, so the strongest
 * assertion is the one that asks i18next the same question the Git panel asks.
 * A key can exist and still resolve to English if it lands in the wrong nesting
 * level, which the flatten-based checks above cannot see.
 */
describe('the Git panel resolves localized text', () => {
  // Labels taken verbatim from the reported screen: the tab strip, the commit
  // composer, the staged-file list and the status legend.
  const PANEL_KEYS = [
    'tabs.changes',
    'tabs.compare',
    'tabs.history',
    'tabs.branches',
    'tabs.worktrees',
    'composer.commit',
    'composer.placeholder',
    'changes.stageAll',
    'changes.noStagedFiles',
    'legend.title',
  ] as const;

  test.each(GIT_LOCALES)('%s renders localized Git labels', async locale => {
    const previous = i18n.language;
    await i18n.changeLanguage(locale);

    try {
      const english = i18n.getResourceBundle('en', 'git') as Record<string, unknown>;
      const read = (bundle: Record<string, unknown>, key: string): unknown =>
        key.split('.').reduce<unknown>(
          (node, part) => (node as Record<string, unknown> | undefined)?.[part],
          bundle,
        );

      const untranslated = PANEL_KEYS.filter(key => {
        const rendered = i18n.t(`git:${key}`);
        // Equal to the English source means the fallback fired.
        if (rendered === read(english, key)) {
          return true;
        }
        const script = locale === 'ko' ? /[가-힣]/ : /[\u4e00-\u9fff]/;
        return !script.test(rendered);
      });

      expect(
        untranslated,
        `${locale} still falls back to English for: ${untranslated.join(', ')}`,
      ).toEqual([]);
    } finally {
      await i18n.changeLanguage(previous);
    }
  });
});

describe('locale bundles on disk match what i18n registers', () => {
  // The original bug was two-fold: the JSON file did not exist, and config.ts
  // never imported a git namespace for these locales. Checking the registered
  // namespace set against the directory contents catches the second half, which
  // a file-existence assertion alone would miss.
  test.each(GIT_LOCALES)('%s has a bundle for every namespace file', locale => {
    const onDisk = fs
      .readdirSync(path.join(LOCALES_DIR, locale))
      .filter(entry => entry.endsWith('.json'))
      .map(entry => entry.slice(0, -'.json'.length))
      .sort();

    // `options.ns` is typed as `string | readonly string[]` because i18next
    // accepts a single namespace as a bare string too.
    const declaredNs = i18n.options.ns;
    const namespaces = (Array.isArray(declaredNs) ? declaredNs : [declaredNs])
      .filter((namespace): namespace is string => typeof namespace === 'string')
      .filter(namespace => i18n.hasResourceBundle(locale, namespace))
      .sort();

    // Assistant messages are shared with the server so worker notifications use the same catalog.
    expect(namespaces).toEqual([...onDisk, 'roz'].sort());
  });

  test('each covered locale has a Git bundle on disk', () => {
    for (const locale of GIT_LOCALES) {
      expect(
        fs.existsSync(path.join(LOCALES_DIR, locale, 'git.json')),
        `${locale}/git.json is missing`,
      ).toBe(true);
    }
  });
});

describe('roz translations', () => {
  test.each(languages.map(({ value }) => value))('%s registers every message and interpolation', locale => {
    const source = flatten(i18n.getResourceBundle('en', 'roz'));
    const actual = flatten(i18n.getResourceBundle(locale, 'roz'));
    expect(actual.get('title')).toBe('Roz');
    for (const key of ['rozIdentity', 'name', 'taskSession', 'standbySubtitle']) {
      expect(actual.get(key), key).toContain('Roz');
    }
    expect(placeholdersOf(actual.get('openFromRoz') ?? '')).toEqual(['{{name}}']);
    expect([...actual.keys()].sort()).toEqual([...source.keys()].sort());
    for (const [key, template] of source) {
      const value = actual.get(key)!;
      expect(value.trim(), key).not.toBe('');
      expect(placeholdersOf(value).sort(), key).toEqual(placeholdersOf(template).sort());
    }
  });
});

test.each(languages.map(({ value }) => value))('%s names task notification priorities without fallback', locale => {
  const t = i18n.getFixedT(locale, 'chat');
  for (const key of ['error', 'question', 'delivery', 'progress', 'mixed.error', 'mixed.question', 'mixed.delivery']) {
    for (const count of key.startsWith('mixed.') ? [3] : [1, 2]) {
      const label = t('input.taskNotifications.' + key, { count, fallbackLng: false });
      expect(label).toContain(String(count));
      expect(label).not.toContain('{{');
    }
  }
});

describe('shell provider interpolation', () => {
  test.each(languages.map(({ value }) => value))(
    '%s interpolates {{provider}} in shell.startSession and shell.startCli without hardcoding Claude',
    locale => {
      const bundle = flatten(i18n.getResourceBundle(locale, 'chat'));
      const startSession = bundle.get('shell.startSession') ?? '';
      const startCli = bundle.get('shell.startCli') ?? '';

      expect(placeholdersOf(startSession)).toContain('{{provider}}');
      expect(startSession).not.toContain('Claude');
      expect(placeholdersOf(startCli)).toEqual(expect.arrayContaining(['{{provider}}', '{{projectName}}']));
      expect(startCli).not.toContain('Claude');
    },
  );
});

test('Korean renders the sidebar setting, browser tab and Git counts', () => {
  const t = i18n.getFixedT('ko');
  expect(t('settings:appearanceSettings.keepProjectsExpanded.label')).toBe('프로젝트 펼침 상태 유지');
  expect(t('common:tabs.browser')).toBe('브라우저');
  expect(t('settings:browserUseSettings.enableLabel')).toBe('브라우저 사용');
  expect(t('git:worktrees.count', { count: 1 })).toBe('워크트리 1개');
  expect(t('git:worktrees.count', { count: 2 })).toBe('워크트리 2개');
});
