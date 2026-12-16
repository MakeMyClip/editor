import { describe, expect, it } from 'vitest';
import { closingRefs } from '../scripts/fixed-on-next.js';

const REPO = 'MakeMyClip/editor';

describe('closingRefs', () => {
  it('keeps visible references after line breaks inside consecutive HTML comments', () => {
    const body = 'Fixes #1 <!-- Closes #2\r --> Fixes #3 <!--\nFixes #4 --> Closes #5';
    expect(closingRefs(body, REPO)).toEqual([1, 3, 5]);
  });

  it('reads every closing keyword, any case, with or without a colon', () => {
    const body = [
      'Closes #1',
      'closed #2, fix #3 and FIXES #4',
      'Fixed: #5',
      'resolve #6; resolves #7. Resolved #8',
    ].join('\n');
    expect(closingRefs(body, REPO)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('takes the repo-qualified form and the issue URL for this repo only', () => {
    const body = [
      'Closes MakeMyClip/editor#10',
      'Fixes https://github.com/MakeMyClip/editor/issues/11',
      'Closes MakeMyClip/docs#12',
      'Fixes https://github.com/MakeMyClip/docs/issues/13',
    ].join('\n');
    expect(closingRefs(body, REPO)).toEqual([10, 11]);
  });

  it('needs the keyword as a whole word and a bare reference after it', () => {
    const body = 'unfixed #20, prefixes #21, Closes #22a, (#23), Refs #24, Closes the bug in #25';
    expect(closingRefs(body, REPO)).toEqual([]);
  });

  it('skips HTML comments and code, which a reader does not see as a declaration', () => {
    const body = [
      '<!-- Example: Closes #30 -->',
      'Write `Closes #31` in the PR.',
      '```',
      'Fixes #32',
      '```',
      '~~~~md',
      'Resolves #33',
      '~~~~',
      'Closes #34',
      '<!-- an unclosed comment hides the rest: Fixes #35',
    ].join('\n');
    expect(closingRefs(body, REPO)).toEqual([34]);
  });

  it('skips code fenced inside a blockquote and inline code that wraps a line', () => {
    const body = [
      '> Example:',
      '> ```',
      '> Closes #40',
      '> ```',
      'Write `the line',
      'Closes #41` to close one.',
      '',
      '`an unclosed span',
      '',
      'Closes #42 after a blank line',
    ].join('\n');
    expect(closingRefs(body, REPO)).toEqual([42]);
  });

  it('still reads a declaration quoted outside code', () => {
    expect(closingRefs('> Closes #43', REPO)).toEqual([43]);
  });

  it('closes a fence only on a line of fence characters alone', () => {
    const body = ['```', '```text', 'Closes #50', '```', 'Closes #51'].join('\n');
    expect(closingRefs(body, REPO)).toEqual([51]);
  });

  it('skips a fence indented inside a list item', () => {
    const body = ['- Example:', '', '    ```', '    Closes #70', '    ```', '- Closes #71'].join(
      '\n',
    );
    expect(closingRefs(body, REPO)).toEqual([71]);
  });

  it('reads no comment out of code', () => {
    const body = [
      '```html',
      '<!-- an example comment, left open',
      '```',
      'Write `<!--` to open one.',
      'Closes #60',
    ].join('\n');
    expect(closingRefs(body, REPO)).toEqual([60]);
  });

  it('lists each issue once, in order', () => {
    expect(closingRefs('Closes #9\nfixes #3\nCloses #9', REPO)).toEqual([3, 9]);
  });
});
