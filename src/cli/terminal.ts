import { createInterface } from 'node:readline/promises';
import { StringDecoder } from 'node:string_decoder';

/** The user pressed Ctrl-C at a prompt, or the terminal went away. */
export class Cancelled extends Error {
  override name = 'Cancelled';
  constructor() {
    super('Cancelled.');
  }
}

/** What a prompt needs of the keyboard: a stream of keys and, for input that must not show, raw mode. */
type Keyboard = NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (raw: boolean) => unknown };
type Screen = NodeJS.WritableStream & { isTTY?: boolean };

/**
 * Prompts for the commands a person runs in their own terminal (`login`, `logout`, `status`).
 * Everything is written to stderr; nothing here is reachable from an MCP tool.
 */
export class Terminal {
  /** Login codes and passwords are only ever asked from a real terminal, never from a pipe an agent could feed. */
  readonly interactive: boolean;

  /** The streams are parameters so that a test can do the typing. */
  constructor(
    private readonly input: Keyboard = process.stdin,
    private readonly output: Screen = process.stderr,
  ) {
    this.interactive = Boolean(input.isTTY && output.isTTY);
  }

  say(text = ''): void {
    this.output.write(`${text}\n`);
  }

  async ask(question: string): Promise<string> {
    const readline = createInterface({ input: this.input, output: this.output });
    const cancelled = Promise.withResolvers<never>();
    // The rejection must not go unhandled when the answer comes first.
    cancelled.promise.catch(() => undefined);
    // Ctrl-C, or the terminal going away. Node 22 closes the prompt on either without settling the question.
    const cancel = () => cancelled.reject(new Cancelled());
    readline.once('SIGINT', cancel).once('close', cancel);
    try {
      return (await Promise.race([readline.question(question), cancelled.promise])).trim();
    } catch (error) {
      // Newer Node versions reject the question itself, with an AbortError.
      if (!(error instanceof Cancelled) && !(error instanceof Error && error.name === 'AbortError')) throw error;
      // The prompt is still on the line.
      this.output.write('\n');
      throw new Cancelled();
    } finally {
      readline.close();
    }
  }

  /**
   * Reads a secret without echoing it. The value is returned as typed, spaces included: a
   * two-step password may begin or end with one.
   */
  askHidden(question: string): Promise<string> {
    const { input, output } = this;
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    // A character of several bytes can arrive split over two chunks.
    const decoder = new StringDecoder('utf8');
    let value = '';
    // Arrow and function keys arrive as escape sequences; none of their characters belongs to the secret.
    let escape: 'none' | 'start' | 'csi' | 'ss3' = 'none';
    const stop = () => {
      input.off('data', onData).off('end', onEnd).off('close', onEnd);
      input.setRawMode?.(false);
      input.pause();
      output.write('\n');
    };
    const onEnd = () => {
      stop();
      reject(new Cancelled());
    };
    const onData = (chunk: Buffer) => {
      for (const char of decoder.write(chunk)) {
        if (escape === 'start') {
          escape = char === '[' ? 'csi' : char === 'O' ? 'ss3' : 'none';
          continue;
        }
        if (escape === 'csi') {
          // Parameters and intermediates run up to a final character between @ and ~.
          if (char >= '@' && char <= '~') escape = 'none';
          continue;
        }
        if (escape === 'ss3') {
          escape = 'none';
          continue;
        }
        if (char === '\u001b') escape = 'start';
        else if (char === '\r' || char === '\n' || char === '\u0004') {
          stop();
          resolve(value);
          return;
        } else if (char === '\u0003') {
          stop();
          reject(new Cancelled());
          return;
        } else if (char === '\u007f' || char === '\b') value = Array.from(value).slice(0, -1).join('');
        else if (char >= ' ') value += char;
      }
    };
    output.write(question);
    // Raw mode is what stops the terminal from showing the keys.
    input.setRawMode?.(true);
    input.resume();
    input.on('data', onData).once('end', onEnd).once('close', onEnd);
    return promise;
  }
}
