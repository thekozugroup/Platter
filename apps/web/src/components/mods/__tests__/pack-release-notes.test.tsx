import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { ModpackDetail, ModpackReleaseNote, ModpackVersion } from '@platter/shared';
import { PackReleaseNotes, releaseHistory } from '../pack-release-notes';

const project: ModpackDetail['project'] = {
  id: 'ArcadiaX',
  slug: 'arcadia',
  title: 'Arcadia',
  description: '',
  downloads: 1,
  iconUrl: null,
  serverSide: 'required',
  url: 'https://modrinth.com/modpack/arcadia',
};
function version(
  id: string,
  versionType: ModpackVersion['versionType'] = 'release',
): ModpackVersion {
  return {
    id,
    versionType,
    name: 'Pack',
    versionNumber: '1.0',
    gameVersions: ['1.21.1'],
    loaders: ['fabric'],
    datePublished: '2026-02-01T11:11:11.111111Z',
    size: 1024,
  };
}
const current = version('current1');
function history(
  notes: ModpackReleaseNote[],
  versions = notes.map((n) => version(n.id)),
  known = true,
) {
  const detail = {
    project,
    versions,
    current: known ? current : null,
    update: null,
    releaseNotes: notes,
  };
  return releaseHistory(detail, versions[0] ?? null);
}
function note(id: string, intervening: number | null, text: string | null = id, truncated = false) {
  return { id, intervening, text, truncated };
}

describe('Modrinth release history', () => {
  it('orders earlier stable builds by server rank and ID even on ties, then appends the beta target', () => {
    const rows = [
      note('target01', 5),
      note('tie00002', 2),
      note('betatest', 1),
      note('tie00001', 2),
      note('sameDate', 5),
      note(current.id, null),
      note('older001', null),
      note('first001', 0),
    ];
    const result = history(
      rows,
      rows.map(({ id }) =>
        version(id, id === 'target01' || id === 'betatest' ? 'beta' : 'release'),
      ),
    );
    expect(result?.rows.map((r) => r.note.id)).toEqual([
      'first001',
      'tie00001',
      'tie00002',
      'target01',
    ]);
    expect(result?.omitted).toBe(2);
  });
  it('restricts unknown, equal-date and backward moves to the selected release', () => {
    const earlier = note('first001', 0);
    for (const result of [
      history([note('older001', null), earlier]),
      history([note('older001', 2), earlier], undefined, false),
    ]) {
      expect(result?.rows.map((r) => r.note.id)).toEqual(['older001']);
      expect(result?.skipped).toBe(0);
    }
  });
  it('ignores stale, inconsistent or out-of-bounds notes', () => {
    const target = note('target01', 0);
    expect(history([target], [current])).toBeNull();
    expect(history([target, target])).toBeNull();
    expect(history([target, note('missing1', 0)], [version(target.id)])).toBeNull();
    expect(history([note('target01', 1), note('first001', 0), note('first002', 0)])).toBeNull();
    expect(history([note('target01', 0, 'x'.repeat(4097))])).toBeNull();
  });
  it('keeps author text inert and distinguishes missing, omitted, clipped and hidden history', async () => {
    const text = '<img src="https://untrusted.invalid"> [unsafe](javascript:void(0))';
    const result = history([
      note('target01', 3, text, true),
      note('absent01', 0, null),
      note('budget01', 1, null, true),
    ]);
    const user = userEvent.setup();
    render(<PackReleaseNotes history={result!} projectId={project.id} />);
    expect(screen.queryByText(text)).toBeNull();
    await user.tab();
    await user.keyboard('{Enter}');
    expect(screen.getByText(/1 skipped release is missing/)).toBeVisible();
    const region = within(screen.getByRole('region'));
    expect(region.getByText(text)).toBeVisible();
    expect(region.getByText(/No release notes provided/)).toBeVisible();
    expect(region.getByText(/Notes omitted/)).toBeVisible();
    expect(region.getByText(/Preview shortened/)).toBeVisible();
    expect(document.querySelector('img,script,iframe')).toBeNull();
    expect(region.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(
      ['absent01', 'budget01', 'target01'].map(
        (id) => 'https://modrinth.com/modpack/ArcadiaX/version/' + id,
      ),
    );
  });
  it('limits the open preview to five releases with direct access to the target in a full window', async () => {
    const result = history(
      Array.from({ length: 200 }, (_, i) => note(String(200 - i).padStart(8, '0'), 199 - i)),
    );
    const user = userEvent.setup();
    render(<PackReleaseNotes history={result!} projectId={project.id} />);
    const toggle = screen.getByRole('button', { name: 'Release notes' });
    await user.click(toggle);
    expect(screen.getAllByRole('listitem')).toHaveLength(5);
    expect(screen.getByText('00000001')).toBeVisible();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Releases shown' }), '195');
    expect(screen.getByText('00000200')).toBeVisible();
    expect(screen.getByRole('combobox', { name: 'Releases shown' })).toHaveAccessibleDescription(
      /200 releases listed. The target is last/,
    );
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent(/^196–200$/);

    expect(screen.queryByText('00000001')).toBeNull();
    await user.click(toggle);
    expect(screen.queryByRole('listitem')).toBeNull();
  });
});
