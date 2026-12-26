import { render, screen } from '@testing-library/react';
import { it, expect, vi } from 'vitest';
import { ConsolePage } from '../server/ConsolePage';

const scope = vi.hoisted(() => ({
  server: { id: 'srv_1', name: 'Factory', permissions: ['console.read', 'console.write'] },
  blueprint: { features: { console: true } },
  status: 'running',
  console: {
    connectionState: 'open',
    lines: [],
    received: 0,
    canWrite: true,
    historyGap: false,
    sendCommand: vi.fn(),
    clear: vi.fn(),
    dismissNotice: vi.fn(),
  },
}));
vi.mock('../server/ServerLayout', () => ({ useServerScope: () => scope }));
vi.mock('@/components/console/console-view', () => ({ ConsoleView: () => <p>Game output</p> }));

it('keeps logs without a command prompt and hides the transcript on loss of access', () => {
  const { rerender } = render(<ConsolePage />);
  expect(screen.getByRole('textbox')).toBeEnabled();
  scope.blueprint.features.console = false;
  rerender(<ConsolePage />);
  expect(screen.getByText('Game output')).toBeVisible();
  expect(screen.getByText(/provides logs only/)).toBeVisible();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByText(/ask the owner for the console.write/i)).toBeNull();
  scope.server.permissions = [];
  rerender(<ConsolePage />);
  expect(screen.queryByText('Game output')).toBeNull();
  expect(screen.getByText(/need permission to read/)).toBeVisible();
});
