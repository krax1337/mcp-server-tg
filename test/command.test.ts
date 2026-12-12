import { describe, expect, it } from 'vitest';
import { LOGIN_HELP, commandFor, profileTarget, userCommand } from '../src/errors.js';

describe('the command a message tells the user to run', () => {
  it('starts this copy of the program, however it got onto the machine', () => {
    // A clone: on both kinds of path, and with a space in it.
    expect(commandFor('/home/u/mcp-server-tg/dist/index.js', '0.1.0', 'posix')).toBe('node /home/u/mcp-server-tg/dist/index.js');
    expect(commandFor('C:\\code\\mcp-server-tg\\dist\\index.js', '0.1.0', 'windows')).toBe('node C:\\code\\mcp-server-tg\\dist\\index.js');
    expect(commandFor('/home/u/my code/dist/index.js', '0.1.0', 'posix')).toBe("node '/home/u/my code/dist/index.js'");
    expect(commandFor('C:\\my code\\dist\\index.js', '0.1.0', 'windows')).toBe('node "C:\\my code\\dist\\index.js"');
    // Fetched by npx: its cache is not on the PATH, and the version running is the one to log in with.
    // On Windows the script is the file itself, not a link to it.
    expect(commandFor('/home/u/.npm/_npx/0a1b/node_modules/.bin/mcp-server-tg', '0.1.0')).toBe('npx -y mcp-server-tg@0.1.0');
    expect(commandFor('C:\\Users\\u\\AppData\\Local\\npm-cache\\_npx\\0a1b\\node_modules\\mcp-server-tg\\dist\\index.js', '0.2.3')).toBe(
      'npx -y mcp-server-tg@0.2.3',
    );
    // Installed into a project.
    expect(commandFor('/home/u/project/node_modules/.bin/mcp-server-tg', '0.1.0')).toBe('npx -y mcp-server-tg@0.1.0');
    // Installed for the whole system.
    expect(commandFor('/opt/homebrew/bin/mcp-server-tg', '0.1.0')).toBe('mcp-server-tg');
  });

  it('quotes a clone path that a shell would read differently, spaces or not', () => {
    expect(commandFor('/home/u/a&b/dist/index.js', '0.1.0', 'posix')).toBe("node '/home/u/a&b/dist/index.js'");
    expect(commandFor("/home/u/it's$HOME/dist/index.js", '0.1.0', 'posix')).toBe("node '/home/u/it'\\''s$HOME/dist/index.js'");
    expect(commandFor('C:\\a&b\\dist\\index.js', '0.1.0', 'windows')).toBe('node "C:\\a&b\\dist\\index.js"');
  });
});

describe('the login hint', () => {
  const npx = 'npx -y mcp-server-tg@0.1.0';

  it('leaves the login to the user, in their own terminal', () => {
    expect(LOGIN_HELP).toMatch(
      /^Ask the user to run `.+ login.*` in their own terminal, then restart this MCP server\. Do not run it yourself, and never ask for the login code or the password in chat\.$/,
    );
  });

  it('names the profile and the home the server runs with, which the user terminal does not have', () => {
    expect(userCommand(npx, 'login', profileTarget([], {}, 'posix'))).toBe(`\`${npx} login\``);
    expect(userCommand(npx, 'login', profileTarget([], { TELEGRAM_PROFILE: 'work' }, 'posix'))).toBe(`\`${npx} login --profile work\``);
    // The flag wins over the variable, as in the configuration.
    expect(userCommand(npx, 'login', profileTarget(['--profile', 'home'], { TELEGRAM_PROFILE: 'work' }, 'posix'))).toBe(`\`${npx} login --profile home\``);
    expect(userCommand(npx, 'login', profileTarget(['--profile=x1'], {}, 'posix'))).toBe(`\`${npx} login --profile x1\``);
    expect(userCommand(npx, 'login', profileTarget([], { TELEGRAM_MCP_HOME: '/srv/tg', TELEGRAM_PROFILE: 'work' }, 'posix'))).toBe(
      `\`TELEGRAM_MCP_HOME=/srv/tg ${npx} login --profile work\``,
    );
    expect(userCommand(npx, 'login', profileTarget([], { TELEGRAM_MCP_HOME: "/Users/me/My Tg's" }, 'posix'))).toBe(
      `\`TELEGRAM_MCP_HOME='/Users/me/My Tg'\\''s' ${npx} login\``,
    );
  });

  it('names the home in words on Windows, where no prefix form works in every shell', () => {
    expect(userCommand(npx, 'login', profileTarget([], { TELEGRAM_MCP_HOME: 'C:\\tg home' }, 'windows'))).toBe(
      `\`${npx} login\` with TELEGRAM_MCP_HOME set to C:\\tg home`,
    );
  });

  it('never repeats any other setting', () => {
    const hint = userCommand(
      npx,
      'login',
      profileTarget([], { TELEGRAM_PROXY: 'socks5://user:secret@host:1080', TELEGRAM_ALLOW: 'send', TELEGRAM_API_HASH: 'a'.repeat(32) }, 'posix'),
    );
    expect(hint).toBe(`\`${npx} login\``);
  });
});
