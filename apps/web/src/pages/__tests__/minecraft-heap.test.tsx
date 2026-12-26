import { QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';
import { AdvancedModeProvider } from '@/lib/advanced-mode';
import { createQueryClient } from '@/lib/query';
import { CreateServerPage } from '../CreateServerPage';

const blueprint = vi.hoisted(() => ({
  key: 'minecraft-java',
  name: 'Minecraft Java',
  game: 'Minecraft',
  minMemoryMb: 1024,
  recommendedMemoryMb: 4096,
  minDiskMb: 4096,
  icon: { monogram: 'MC', hue: 120 },
  variables: [
    {
      key: 'MEMORY',
      label: 'Java heap override',
      type: 'string',
      default: '',
      required: false,
      advanced: true,
      max: 16,
      pattern: '^\\d+[KMGkmg]$',
    },
  ],
}));
vi.mock('@/lib/auth.js', () => ({ useAuth: () => ({ isAdmin: false }) }));
vi.mock('@/components/servers/blueprint-picker', () => ({
  BlueprintPicker: ({ onChange }: { onChange: (key: string) => void }) => (
    <button type="button" onClick={() => onChange(blueprint.key)}>
      Pick Minecraft
    </button>
  ),
  useBlueprint: (key: string | null) => ({ data: key ? blueprint : undefined }),
}));

it('allows automatic sizing and prevents invalid Java heaps on the settings step', async () => {
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={createQueryClient()}>
      <AdvancedModeProvider>
        <MemoryRouter>
          <CreateServerPage />
        </MemoryRouter>
      </AdvancedModeProvider>
    </QueryClientProvider>,
  );
  const button = (name: string | RegExp) => screen.getByRole('button', { name });
  await user.click(button('Pick Minecraft'));
  await user.click(button('Next'));
  await user.click(button('Next'));
  const create = button('Create server');
  expect(create).toBeEnabled();
  await user.click(button(/Advanced settings/));
  const heap = screen.getByRole('textbox', { name: 'Java heap override' });
  await user.click(heap);
  await user.paste('4096');
  expect(create).toBeDisabled();
  expect(create).toHaveAccessibleDescription(/K, M or G/);
  await user.type(heap, 'M');
  expect(create).toHaveAccessibleDescription(/below the 4.0 GB limit/);
  await user.clear(heap);
  await user.paste('4095M');
  expect(create).toBeEnabled();
  expect(heap).toHaveAccessibleDescription(/Java can round the heap up/);
  await user.clear(heap);
  await user.type(heap, '3G');
  expect(heap).not.toHaveAccessibleDescription(/round the heap/);
  expect(create).toBeEnabled();
});
