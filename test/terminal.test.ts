import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { Cancelled, Terminal } from '../src/cli/terminal.js';

/** A terminal whose keyboard the test types on and whose screen it can read back. */
function terminal() {
  const keyboard = new PassThrough();
  // readline treats Ctrl-C as a key only when its output says it is a terminal.
  const screen = Object.assign(new PassThrough(), { isTTY: true });
  let shown = '';
  screen.on('data', (chunk: Buffer) => {
    shown += chunk.toString('utf8');
  });
  return { keyboard, prompts: new Terminal(keyboard, screen), shown: () => shown };
}

describe('prompts in the terminal', () => {
  it('returns the line that was typed, without the spaces around it', async () => {
    const { keyboard, prompts } = terminal();
    const answer = prompts.ask('api_id: ');
    keyboard.write('  12345 \n');
    expect(await answer).toBe('12345');
  });

  it('gives up on Ctrl-C instead of leaving the command hanging', async () => {
    const { keyboard, prompts } = terminal();
    const answer = prompts.ask('Login code: ');
    keyboard.write('\u0003');
    await expect(answer).rejects.toBeInstanceOf(Cancelled);
  });

  it('gives up when the terminal goes away', async () => {
    const { keyboard, prompts } = terminal();
    const answer = prompts.ask('Login code: ');
    keyboard.end();
    await expect(answer).rejects.toBeInstanceOf(Cancelled);
  });

  it('reads a secret without showing it', async () => {
    const { keyboard, prompts, shown } = terminal();
    const answer = prompts.askHidden('Password (hidden): ');
    keyboard.write('hunter3');
    // Backspace takes the last key back.
    keyboard.write('\u007f2\r');
    expect(await answer).toBe('hunter2');
    expect(shown()).toBe('Password (hidden): \n');
  });

  it('gives up on Ctrl-C at a hidden prompt too', async () => {
    const { keyboard, prompts } = terminal();
    const answer = prompts.askHidden('Password (hidden): ');
    keyboard.write('abc\u0003');
    await expect(answer).rejects.toBeInstanceOf(Cancelled);
  });
});
