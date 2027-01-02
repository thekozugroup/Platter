import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyToClipboard } from '../utils';

const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
const command = Object.getOwnPropertyDescriptor(document, 'execCommand');

function fallback(copy: () => boolean) {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
  const exec = vi.fn(copy);
  Object.defineProperty(document, 'execCommand', { configurable: true, value: exec });
  return exec;
}

function button() {
  const origin = document.createElement('button');
  document.body.append(origin);
  origin.focus();
  return origin;
}

afterEach(() => {
  document.body.replaceChildren();
  if (original) Object.defineProperty(navigator, 'clipboard', original);
  else Reflect.deleteProperty(navigator, 'clipboard');
  if (command) Object.defineProperty(document, 'execCommand', command);
  else Reflect.deleteProperty(document, 'execCommand');
});

describe('LAN clipboard fallback', () => {
  it.each(['copied', 'denied', 'threw'])('cleans up and restores focus after %s', async (state) => {
    const origin = button();
    let selected = '';
    const exec = fallback(() => {
      const area = document.activeElement as HTMLTextAreaElement;
      selected = area.value.slice(area.selectionStart, area.selectionEnd);
      if (state === 'threw') throw new Error('Clipboard unavailable');
      return state === 'copied';
    });
    expect(await copyToClipboard('play.example.test:25565')).toBe(state === 'copied');
    expect(exec).toHaveBeenCalledWith('copy');
    expect(selected).toBe('play.example.test:25565');
    expect(document.querySelector('textarea')).toBeNull();
    expect(origin).toHaveFocus();
  });

  it('does not claim success if the whole log was not selected', async () => {
    const origin = button();
    const exec = fallback(() => true);
    const select = vi
      .spyOn(HTMLTextAreaElement.prototype, 'select')
      .mockImplementationOnce(function (this: HTMLTextAreaElement) {
        this.setSelectionRange(0, 100);
      });
    try {
      expect(await copyToClipboard('server log line\n'.repeat(10000))).toBe(false);
      expect(exec).not.toHaveBeenCalled();
      expect(origin).toHaveFocus();
      expect(document.querySelector('textarea')).toBeNull();
    } finally {
      select.mockRestore();
    }
  });

  it('restores a backward selection in a text field', async () => {
    fallback(() => true);
    const input = document.createElement('input');
    input.value = 'partial command';
    document.body.append(input);
    input.focus();
    input.setSelectionRange(1, 6, 'backward');
    expect(await copyToClipboard('example')).toBe(true);
    expect(input).toHaveFocus();
    expect([input.selectionStart, input.selectionEnd, input.selectionDirection]).toEqual([
      1,
      6,
      'backward',
    ]);
  });

  it('keeps a selected range in a log when copying fails', async () => {
    const text = document.createTextNode('console output');
    document.body.append(text);
    const selection = document.getSelection()!;
    selection.setBaseAndExtent(text, 7, text, 2);
    fallback(() => {
      selection.removeAllRanges();
      return false;
    });
    expect(await copyToClipboard('example')).toBe(false);
    expect(selection.toString()).toBe('nsole');
    expect([selection.anchorOffset, selection.focusOffset]).toEqual([7, 2]);
  });

  it('does not take focus back after a delayed clipboard refusal', async () => {
    const exec = fallback(() => true);
    let deny!: () => void;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: () =>
          new Promise<void>((_, reject) => {
            deny = () => reject(new Error('denied'));
          }),
      },
    });
    button();
    const pending = copyToClipboard('server');
    const next = button();
    deny();
    expect(await pending).toBe(false);
    expect(exec).not.toHaveBeenCalled();
    expect(next).toHaveFocus();
  });

  it('leaves focus with another control selected by the copy event', async () => {
    const next = button();
    button();
    fallback(() => {
      next.focus();
      return true;
    });
    expect(await copyToClipboard('server')).toBe(true);
    expect(next).toHaveFocus();
    expect(document.querySelector('textarea')).toBeNull();
  });
});
