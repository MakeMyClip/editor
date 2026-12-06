import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { FramingSection } from '../src/ui/web/src/components/FramingSection.js';
import { OUTPUT_FILLS } from '../src/ui/web/src/components/OutputPanel.js';

it('describes the blurred background for the Blurred fill output choice', () => {
  const choice = OUTPUT_FILLS.find((option) => option.label === 'Blurred fill');
  expect(choice).toMatchObject({ fit: 'blur', hint: expect.stringMatching(/blurred.*copy/i) });
});

it('explains which picture zoom and position change on a blurred canvas', () => {
  const html = renderToStaticMarkup(
    createElement(FramingSection, {
      canvasFit: 'blur',
      clip: {
        id: 'a',
        kind: 'media',
        mediaId: 'm_aaaaaaaaaaaa',
        startSec: 0,
        sourceInSec: 0,
        sourceOutSec: 3,
        transform: { scale: 2 },
      },
      trackMediaIds: ['a'],
      busy: false,
      onApply: async () => 0,
    }),
  );
  expect(html).toMatch(/zoom and position.*sharp picture/i);
  expect(html).toMatch(/blurred.*centered/i);
});
