import type { RawPeer } from './types.js';

/** What the account's chat with itself is called in every output. */
export const SAVED_MESSAGES = 'Saved Messages';

/** The topic every forum has, and where a message without a topic goes. */
export const GENERAL_TOPIC = 1;

export type ChatTypeFilter = 'user' | 'bot' | 'group' | 'channel';

/** A one-to-one chat with a person or a bot: the only kind where "the other side has read it" means one reader. */
export function isPersonalChat(peer: RawPeer): boolean {
  return (peer.kind === 'user' || peer.kind === 'bot') && !peer.isSelf;
}

/** A supergroup is a group to the person using it, so the `group` filter takes both. */
export function matchesType(peer: RawPeer, type: ChatTypeFilter | undefined): boolean {
  if (!type) return true;
  if (type === 'group') return peer.kind === 'group' || peer.kind === 'supergroup';
  return peer.kind === type;
}
