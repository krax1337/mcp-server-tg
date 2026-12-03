import type { TelegramGateway } from './gateway.js';
import type { ChatRef } from './refs.js';
import type { RawDialog, RawPeer } from './types.js';

/** Dialogs read by the one-off full scan. Chats beyond this many are not treated as existing conversations. */
const FULL_SCAN_LIMIT = 5000;
const TOP_REFRESH_MS = 10_000;
/** A full scan is up to 50 requests, so after a failed one the next is not started straight away. */
const SCAN_RETRY_MS = 30_000;

/**
 * The account's existing conversations, learned from the dialog list (main and archive).
 *
 * This is what "known chat" means to the access policy: the server reads and writes only where
 * a conversation already exists, so the model cannot open chats with strangers it found in a
 * group or resolve arbitrary usernames.
 */
export class ChatIndex {
  private readonly peers = new Map<number, RawPeer>();
  private readonly usernames = new Map<string, number>();
  private scanned = false;
  private scan: Promise<void> | null = null;
  private scanFailure: { error: unknown; at: number } | null = null;
  private topCheckedAt = 0;

  constructor(
    private readonly gateway: TelegramGateway,
    private readonly now: () => number = Date.now,
  ) {}

  /** Records dialogs some other call already fetched, so most lookups never need a scan. */
  remember(dialogs: readonly RawDialog[]): void {
    for (const { peer } of dialogs) {
      // A username the chat gave up no longer leads to it.
      for (const name of this.peers.get(peer.id)?.usernames ?? []) {
        if (this.usernames.get(name) === peer.id) this.usernames.delete(name);
      }
      this.peers.set(peer.id, peer);
      for (const name of peer.usernames) this.usernames.set(name, peer.id);
    }
  }

  has(chatId: number): boolean {
    return this.peers.has(chatId);
  }

  private lookup(ref: Exclude<ChatRef, { kind: 'self' }>): RawPeer | null {
    const id = ref.kind === 'id' ? ref.id : this.usernames.get(ref.username);
    return id === undefined ? null : (this.peers.get(id) ?? null);
  }

  /** Finds a chat among the account's conversations, reading the dialog list when it is not known yet. */
  async find(ref: Exclude<ChatRef, { kind: 'self' }>): Promise<RawPeer | null> {
    const cached = this.lookup(ref);
    if (cached) return cached;

    if (!this.scanned) {
      if (this.scanFailure && this.now() - this.scanFailure.at < SCAN_RETRY_MS) throw this.scanFailure.error;
      this.scan ??= this.load(FULL_SCAN_LIMIT)
        .then(
          () => {
            this.scanned = true;
            this.scanFailure = null;
          },
          (error: unknown) => {
            this.scanFailure = { error, at: this.now() };
            throw error;
          },
        )
        .finally(() => {
          this.scan = null;
        });
      await this.scan;
    } else if (this.now() - this.topCheckedAt > TOP_REFRESH_MS) {
      // A conversation that started after the scan sits at the top of the list.
      await this.load(100);
    }
    return this.lookup(ref);
  }

  private async load(limit: number): Promise<void> {
    this.remember(await this.gateway.dialogs({ archived: 'all', pinned: 'include', limit }));
    this.topCheckedAt = this.now();
  }
}
