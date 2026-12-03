import { describe, expect, it } from 'vitest';
import { ChatIndex } from '../src/telegram/chat-index.js';
import { FakeTelegram } from './fake-telegram.js';
import { IDS, seed } from './fixtures.js';

describe('the index of existing conversations', () => {
  it('learns every conversation, the archive included, from one scan of the chat list', async () => {
    const fake = new FakeTelegram(seed());
    const index = new ChatIndex(fake);
    expect((await index.find({ kind: 'username', username: 'alice_k' }))?.id).toBe(IDS.alice);
    expect((await index.find({ kind: 'id', id: IDS.family }))?.id).toBe(IDS.family);
    expect(index.has(IDS.oldGroup)).toBe(true);
    expect(fake.count('dialogs')).toBe(1);
  });

  it('does not know a chat that is not in the chat list, however it is asked', async () => {
    const fake = new FakeTelegram(seed());
    const index = new ChatIndex(fake);
    expect(await index.find({ kind: 'id', id: IDS.stranger })).toBeNull();
    expect(await index.find({ kind: 'username', username: 'open_channel' })).toBeNull();
    expect(index.has(IDS.publicChannel)).toBe(false);
  });

  it('stops leading to a chat by a username the chat gave up', async () => {
    const fake = new FakeTelegram(seed());
    // The clock stands still, so after the first scan the list is not read again.
    const index = new ChatIndex(fake, () => 0);
    expect((await index.find({ kind: 'username', username: 'alice_k' }))?.id).toBe(IDS.alice);

    // A later look at the chat list shows the chat under another name.
    const alice = (await fake.dialogs({ archived: 'all', pinned: 'include', limit: 100 })).find((dialog) => dialog.peer.id === IDS.alice);
    if (!alice) throw new Error('the fixture has no chat with Alice');
    index.remember([{ ...alice, peer: { ...alice.peer, usernames: ['alice_renamed'] } }]);

    expect((await index.find({ kind: 'username', username: 'alice_renamed' }))?.id).toBe(IDS.alice);
    expect(await index.find({ kind: 'username', username: 'alice_k' })).toBeNull();
    expect((await index.find({ kind: 'id', id: IDS.alice }))?.usernames).toEqual(['alice_renamed']);
  });

  it('waits before scanning again after a scan failed', async () => {
    const fake = new FakeTelegram(seed());
    let now = 1_000_000;
    const index = new ChatIndex(fake, () => now);
    fake.flooded.add('dialogs');
    await expect(index.find({ kind: 'id', id: IDS.alice })).rejects.toThrow('wait 60 s');
    await expect(index.find({ kind: 'id', id: IDS.alice })).rejects.toThrow('wait 60 s');
    expect(fake.count('dialogs')).toBe(1);

    fake.flooded.clear();
    now += 31_000;
    expect((await index.find({ kind: 'id', id: IDS.alice }))?.id).toBe(IDS.alice);
    expect(fake.count('dialogs')).toBe(2);
  });
});
