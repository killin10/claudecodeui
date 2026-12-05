import { fireEvent, render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import '@/modules/i18n';
import ComposerModelMenu from '@/modules/chat/composer/ComposerModelMenu';

it('shows a saved native preset under its family and allows changing just the effort', () => {
  const values = [{ value: 'low' }, { value: 'high' }];
  const onEffort = vi.fn();
  const view = render(<ComposerModelMenu model="neon-low" effort="default" effortOptions={values}
    modelOptions={[{ value: 'neon', label: 'Neon', effort: { values } },
      { value: 'neon-low', label: 'Neon (Low)', presetFor: 'neon', effort: { default: 'low', values } }]}
    modelsLoading={false} onSelectModel={vi.fn()} onSelectEffort={onEffort} />);
  const button = view.getByRole('button');
  expect(button.textContent).toContain('Neon· low');
  fireEvent.click(button);
  fireEvent.click(view.getByText('high'));
  expect(onEffort).toHaveBeenCalledWith('high');
});
