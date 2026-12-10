import * as Etebase from 'etebase';
import { admitCollections } from './collection-key-pins.js';
import type { CollectionType } from './constants.js';
import type { SyncStatus, SyncChangeEvent, SyncEngineOptions, ChangeType } from './types.js';

type SyncEventHandler = (event: SyncChangeEvent) => void;
type StatusChangeHandler = (status: SyncStatus, restored?: boolean) => void;
type PollResult = boolean | 'deferred';

/** A newer local write or replacement read won the race to publish this page. */
export class SyncPageDeferred extends Error {}

function combinedResult(results: PromiseSettledResult<PollResult>[]): PollResult {
  let outcome: PollResult = true;
  for (const result of results) {
    if (result.status === 'rejected') {
      if (!(result.reason instanceof SyncPageDeferred)) return false;
      outcome = 'deferred';
    } else {
      if (result.value === false) return false;
      if (result.value === 'deferred') outcome = 'deferred';
    }
  }
  return outcome;
}

/**
 * Fired after a successful pagination round trip when the engine has
 * advanced the stoken for a collection. Callers can persist the new
 * stoken to durable storage so the next process start resumes from
 * here instead of re-fetching the whole collection.
 */
export interface StokenAdvanceEvent {
  collectionType: CollectionType;
  collectionUid: string;
  /** The new stoken returned by the server. null means "no items yet". */
  stoken: string | null;
}

type StokenAdvanceHandler = (event: StokenAdvanceEvent) => void;

export interface PreparedSyncPage {
  check(): void;
  publish(): void;
}

export interface SyncPageConsumer {
  needsDomainSnapshot?(type: CollectionType): boolean;
  domainSnapshotApplied?(type: CollectionType): void;
  /** Report a failed read that still owns the tracked collection. */
  collectionReadFailed?(type: CollectionType, uid: string): void;
  /**
   * Report a tracked collection that the poll's fresh read found deleted, or could not
   * find (a 404: no longer shared with this account). The server keeps a deleted
   * collection as a tombstone and still accepts item writes into it, so removing it from
   * view is left to the caller; the poll goes on as before.
   */
  collectionDeleted?(type: CollectionType, uid: string): void;
  /**
   * Report a tracked collection that the poll's fresh read found live, on every poll, so a
   * caller can drop what an earlier read reported, such as a one-off 404.
   */
  collectionLive?(type: CollectionType, uid: string): void;
  /**
   * `error` is the first failure of that stage in the poll. It is passed only so the consumer can
   * classify it into a fixed code; it may hold server text and must not be kept.
   */
  observeStage?(type: CollectionType, stage: 'download' | 'apply', succeeded: boolean, startedAt: number, error?: unknown): void;
  owns?(type: CollectionType): boolean;
  active?(): boolean;
  /** Capture the local read witness before any network request starts. */
  begin(type: CollectionType, uid: string): ((items: Etebase.Item[], snapshot: boolean, current: () => boolean) => Promise<void | PreparedSyncPage>) | undefined;
}

type ObservedStage = 'download' | 'apply';
type ObserveCollectionStage = (stage: ObservedStage, succeeded: boolean, error?: unknown) => void;

interface TrackedCollection {
  recover?: boolean;
  collectionType: CollectionType;
  collectionUid: string;
  stoken: string | null;
}

const DEFAULT_POLL_INTERVAL_MS = 30_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const BASE_RECONNECT_DELAY_MS = 1_000;

/**
 * Polling-based sync engine for Etebase collections.
 *
 * Tracks sync state, fetches remote changes using sync tokens,
 * pushes local changes, and emits change events for Zustand stores.
 *
 * Note: WebSocket push is not yet supported by the Etebase REST API.
 * When server support is added, this engine can be extended to use
 * WebSocket for real-time push notifications instead of polling.
 */
export class SyncEngine {
  private account: Etebase.Account | null = null;
  private status: SyncStatus = 'offline';
  private settledStatus: SyncStatus = 'offline';
  private trackedCollections: Map<string, TrackedCollection> = new Map();
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private changeHandlers: Set<SyncEventHandler> = new Set();
  private statusHandlers: Set<StatusChangeHandler> = new Set();
  private stokenAdvanceHandlers: Set<StokenAdvanceHandler> = new Set();
  private activePoll?: Promise<PollResult>;
  private reconnectAttempt = 0;
  private isDestroyed = false;
  private paused = false;

  readonly options: Required<SyncEngineOptions>;

  constructor(options: SyncEngineOptions, private readonly onPollResult?: (success: boolean) => void, private readonly consumer?: SyncPageConsumer) {
    this.options = {
      serverUrl: options.serverUrl,
      pollIntervalMs: options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      maxReconnectDelayMs: options.maxReconnectDelayMs ?? MAX_RECONNECT_DELAY_MS,
      enableOfflineQueue: options.enableOfflineQueue ?? true,
    };
  }

  /**
   * Set the authenticated Etebase account and start syncing.
   */
  async start(account: Etebase.Account, onInitialResult?: (success: boolean) => void): Promise<void> {
    this.account = account;
    this.isDestroyed = false;
    this.reconnectAttempt = 0;
    await this.runSyncCycle(onInitialResult);
  }

  /**
   * Stop syncing and clean up.
   */
  stop(): void {
    this.isDestroyed = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.setStatus('offline');
  }

  /**
   * Get the current sync status.
   */
  getStatus(): SyncStatus {
    return this.status;
  }

  /**
   * Track a collection type for sync.
   */
  trackCollection(collectionType: CollectionType, collectionUid: string): void {
    this.trackedCollections.set(collectionUid, {
      collectionType,
      collectionUid,
      stoken: null,
    });
  }

  /**
   * Seed the stoken for a tracked collection from durable storage.
   * Call this before `start()` to resume incremental sync from where
   * the previous process left off.
   *
   * No-op if the collection is not tracked. Existing stoken is overwritten.
   */
  setStoken(collectionUid: string, stoken: string | null): void {
    const tracked = this.trackedCollections.get(collectionUid);
    if (!tracked) return;
    this.trackedCollections.set(collectionUid, { collectionType: tracked.collectionType, collectionUid, stoken });
  }

  /**
   * Read the in-memory stoken for a tracked collection. Returns null
   * if the collection is unknown or has never synced.
   */
  getStoken(collectionUid: string): string | null {
    const tracked = this.trackedCollections.get(collectionUid);
    return tracked?.stoken ?? null;
  }

  /**
   * Remove a collection from tracking.
   */
  untrackCollection(collectionUid: string): void {
    this.trackedCollections.delete(collectionUid);
  }

  /**
   * Subscribe to change events.
   */
  onChange(handler: SyncEventHandler): () => void {
    this.changeHandlers.add(handler);
    return () => {
      this.changeHandlers.delete(handler);
    };
  }

  /**
   * Subscribe to status changes.
   */
  onStatusChange(handler: StatusChangeHandler): () => void {
    this.statusHandlers.add(handler);
    return () => {
      this.statusHandlers.delete(handler);
    };
  }

  /**
   * Subscribe to stoken-advance events. Fired each time the engine
   * successfully advances the stoken for a collection so callers can
   * persist it. Returns an unsubscribe function.
   */
  onStokenAdvance(handler: StokenAdvanceHandler): () => void {
    this.stokenAdvanceHandlers.add(handler);
    return () => {
      this.stokenAdvanceHandlers.delete(handler);
    };
  }

  /**
   * Manually trigger a sync cycle.
   */
  async syncNow(onRefreshResult?: (success: boolean) => void): Promise<void> {
    // The outer refresh owns its whole attempt, including this inner poll.
    await this.runSyncCycle(onRefreshResult ?? this.onPollResult);
  }

  private async runSyncCycle(observer?: (success: boolean) => void): Promise<PollResult> {
    if (!this.account || this.isDestroyed || this.paused) return 'deferred';
    this.setStatus('syncing');
    let success: PollResult = false;
    try {
      success = await this.syncAll();
      if (!this.isDestroyed && !this.paused) {
        if (success === 'deferred') this.setStatus(this.settledStatus, true);
        else {
          this.setStatus('synced');
          this.reconnectAttempt = 0;
        }
        this.schedulePoll();
      }
    } catch {
      this.handleSyncError();
    }
    if (success !== 'deferred') this.reportOutcome(observer, success);
    return success;
  }

  private reportOutcome(observer: ((success: boolean) => void) | undefined, success: boolean): void {
    if (!observer || this.isDestroyed) return;
    try { observer(success); } catch { /* Diagnostics must not interrupt sync. */ }
  }

  /**
   * Pause the polling loop. Use during local-heavy work like a large import
   * so the 30s poll doesn't fire `itemManager.list` (which decrypts results
   * on the main thread) while the import is encrypting items on the same
   * thread. Reversible via `resume()`. No-op if already paused or destroyed.
   */
  pause(): void {
    if (this.isDestroyed || this.paused) return;
    this.paused = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /**
   * Resume polling after `pause()`. Re-arms the poll timer so the next
   * sync cycle fires after `pollIntervalMs`. No-op if not paused or destroyed.
   */
  resume(): void {
    if (this.isDestroyed || !this.paused) return;
    this.paused = false;
    if (this.account) {
      this.schedulePoll();
    }
  }

  /**
   * Whether polling is currently paused.
   */
  isPaused(): boolean {
    return this.paused;
  }

  // ── Internal ──

  private setStatus(status: SyncStatus, restored = false): void {
    if (status !== 'syncing') this.settledStatus = status;
    if (this.status !== status) {
      this.status = status;
      for (const handler of this.statusHandlers) {
        try {
          if (restored) handler(status, true);
          else handler(status);
        } catch {
          // Don't let subscriber errors break the engine
        }
      }
    }
  }

  private emitChange(event: SyncChangeEvent): void {
    for (const handler of this.changeHandlers) {
      try {
        handler(event);
      } catch {
        // Don't let subscriber errors break the engine
      }
    }
  }

  private emitStokenAdvance(event: StokenAdvanceEvent): void {
    for (const handler of this.stokenAdvanceHandlers) {
      try {
        handler(event);
      } catch {
        // Don't let subscriber errors break the engine
      }
    }
  }

  /** Force a fresh baseline without allowing an older read to overwrite it. */
  async refreshSnapshots(types?: readonly CollectionType[]): Promise<PollResult> {
    if (!this.consumer?.owns || !this.account || this.isDestroyed) return false;
    const selected = [...this.trackedCollections.values()].filter(t => this.consumer!.owns!(t.collectionType) &&
      (!types || types.includes(t.collectionType)));
    for (const t of selected) {
      this.trackedCollections.set(t.collectionUid, { ...t, recover: true });
    }
    await this.activePoll?.catch(() => false);
    if (this.isDestroyed) return 'deferred';
    return this.runSyncCycle();
  }

  private observeStage(type: CollectionType, stage: ObservedStage, succeeded: boolean, startedAt: number, error?: unknown): void {
    if (this.isDestroyed || this.paused || !(this.consumer?.active?.() ?? true)) return;
    try { this.consumer?.observeStage?.(type, stage, succeeded, startedAt, error); } catch { /* Optional diagnostics. */ }
  }

  get appliesSnapshots(): boolean { return !!this.consumer?.owns; }

  private syncAll(): Promise<PollResult> {
    if (!this.activePoll) {
      this.activePoll = this.runCollections().finally(() => { this.activePoll = undefined; });
    }
    return this.activePoll;
  }

  private async runCollections(): Promise<PollResult> {
    if (!this.account) return false;
    const collections = Array.from(this.trackedCollections.values());
    const startedAt = Date.now();
    const observations = new Map<CollectionType, Map<ObservedStage, { succeeded: boolean; error?: unknown }>>();
    const observe = (type: CollectionType): ObserveCollectionStage => (stage, succeeded, error) => {
      if (!this.consumer?.observeStage) return;
      const stages = observations.get(type) ?? new Map<ObservedStage, { succeeded: boolean; error?: unknown }>();
      const previous = stages.get(stage);
      // The first failure of a stage is the one reported.
      stages.set(stage, previous && !previous.succeeded ? previous : { succeeded, ...(!succeeded && { error }) });
      observations.set(type, stages);
    };
    const groups = new Map<CollectionType, TrackedCollection[]>();
    const jobs: Promise<PollResult>[] = [];
    for (const tracked of collections) {
      if (this.consumer?.needsDomainSnapshot?.(tracked.collectionType)) {
        const group = groups.get(tracked.collectionType) ?? [];
        group.push(tracked);
        groups.set(tracked.collectionType, group);
      } else {
        jobs.push(this.readCollection(tracked, observe(tracked.collectionType)));
      }
    }
    for (const [type, group] of groups) {
      jobs.push((async () => {
        const staged: (PreparedSyncPage & { acknowledge(): void })[] = [];
        const results = await Promise.allSettled(group.map(t => this.readCollection(t, observe(type), staged)));
        const result = combinedResult(results);
        if (result !== true) return result;
        try {
          for (const page of staged) page.check();
          for (const page of staged) page.publish();
          this.consumer?.domainSnapshotApplied?.(type);
          for (const page of staged) page.acknowledge();
          observe(type)('apply', true);
          return true;
        } catch (error) {
          if (!(error instanceof SyncPageDeferred)) observe(type)('apply', false, error);
          throw error;
        }
      })());
    }
    const results = await Promise.allSettled(jobs);

    const outcome = combinedResult(results);
    for (const [type, stages] of observations) {
      for (const [stage, { succeeded, error }] of stages) {
        if (!succeeded || outcome === true) this.observeStage(type, stage, succeeded, startedAt, error);
      }
    }

    // Log individual collection failures without blocking others
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      if (result && result.status === 'rejected' && !(result.reason instanceof SyncPageDeferred)) {
        console.error('[SyncEngine] Failed to sync collection');
      }
    }
    if (results.length > 0 && results.every((result) => result.status === 'rejected' && !(result.reason instanceof SyncPageDeferred))) {
      throw new Error('Every tracked collection failed to sync');
    }
    // Activity logging counts an incomplete poll even when other collections succeeded.
    return outcome;
  }

  private async readCollection(tracked: TrackedCollection, observe: ObserveCollectionStage, staged?: (PreparedSyncPage & { acknowledge(): void })[]): Promise<PollResult> {
    if (!this.account) return false;

    const account = this.account;
    const current = () => !this.isDestroyed && (this.consumer?.active?.() ?? true) && this.account === account &&
      this.trackedCollections.get(tracked.collectionUid) === tracked;
    try {
      return await this.readCollectionPages(account, tracked, current, observe, staged);
    } catch (error) {
      if (!(error instanceof SyncPageDeferred) && current()) {
        this.consumer?.collectionReadFailed?.(tracked.collectionType, tracked.collectionUid);
      }
      throw error;
    }
  }

  private async readCollectionPages(
    account: Etebase.Account,
    tracked: TrackedCollection,
    current: () => boolean,
    observe: ObserveCollectionStage,
    staged?: (PreparedSyncPage & { acknowledge(): void })[],
  ): Promise<PollResult> {
    const begin = () => this.consumer?.begin(tracked.collectionType, tracked.collectionUid);
    const reportRead = (gone: boolean) => {
      if (!current()) return;
      try {
        if (gone) this.consumer?.collectionDeleted?.(tracked.collectionType, tracked.collectionUid);
        else this.consumer?.collectionLive?.(tracked.collectionType, tracked.collectionUid);
      } catch { /* Reporting must not interrupt sync. */ }
    };
    let apply = begin();
    const collectionManager = account.getCollectionManager();

    let collection: Etebase.Collection;
    try {
      collection = await collectionManager.fetch(tracked.collectionUid);
    } catch (err) {
      if (!current()) return 'deferred';
      observe('download', false, err);
      // Leave membership reconciliation to the caller. Report the incomplete poll
      // while allowing sibling collections to keep applying their deltas.
      if (err instanceof Etebase.NotFoundError || (err instanceof Error && err.name === 'NotFoundError')) {
        reportRead(true);
        return false;
      }
      throw err;
    }
    // A collection whose key fails its pin is never reported live and its items stay as they were.
    await admitCollections(account, [collection]);
    reportRead(collection.isDeleted);

    const itemManager = collectionManager.getItemManager(collection);

    // Stoken-not-found fallback: if the server has pruned the history that
    // our persisted stoken referenced (e.g. account rotation, server-side
    // compaction, or a stale cache from a different vault), the first
    // `list()` call will throw. Drop the stoken, emit an advance event so
    // callers clear their persisted copy, and retry from scratch.
    let snapshot = !!apply && (!tracked.stoken || !!tracked.recover || !!staged);
    let cursor = snapshot ? null : tracked.stoken;
    const snapshotItems: Etebase.Item[] = [];
    const seen = new Set<string>();
    let done = false;
    while (!done) {
      if (!current()) return 'deferred';
      let response: { data: Etebase.Item[]; stoken: string | null; done: boolean };
      try {
        response = (await itemManager.list({
          stoken: cursor ?? undefined,
        })) as { data: Etebase.Item[]; stoken: string | null; done: boolean };
      } catch (err) {
        if (!current()) return 'deferred';
        if (cursor !== null && !snapshot && this.isStokenStaleError(err)) {
          if (apply) {
            cursor = null;
            snapshot = true;
            tracked.recover = true;
            apply = begin();
            seen.clear();
            continue;
          }
          cursor = null;
          console.warn(
            `[SyncEngine] Stoken rejected for ${tracked.collectionUid}, falling back to full fetch`,
          );
          tracked.stoken = null;
          this.emitStokenAdvance({
            collectionType: tracked.collectionType,
            collectionUid: tracked.collectionUid,
            stoken: null,
          });
          continue;
        }
        observe('download', false, err);
        throw err;
      }

      if (!current()) return 'deferred';
      const next = response.stoken ?? null;
      if (!response.done && (!next || next === cursor || seen.has(next) || seen.size >= 9999)) {
        observe('download', false);
        throw new Error('Invalid sync pagination');
      }
      if (next) seen.add(next);
      cursor = next;
      if (response.done) observe('download', true);
      if (apply) {
        if (snapshot) for (const item of response.data) snapshotItems.push(item);
        if (snapshot && !response.done) continue;
        try {
          const prepared = (snapshot || response.data.length) && await apply(snapshot ? snapshotItems : response.data, snapshot, current);
          if (prepared) {
            if (staged) {
              staged.push({
                check: () => { if (!current()) throw new SyncPageDeferred('Collection changed'); prepared.check(); },
                publish: prepared.publish,
                acknowledge: () => {
                  if (!current()) throw new SyncPageDeferred('Collection changed');
                  this.advance(tracked, next);
                  tracked.recover = false;
                },
              });
              return true;
            }
            prepared.check();
            prepared.publish();
          }
        } catch (error) {
          if (!current() || error instanceof SyncPageDeferred) return 'deferred';
          tracked.recover = true;
          observe('apply', false, error);
          throw error;
        }
        if (!current()) return 'deferred';
        if (response.done) observe('apply', true);
        tracked.recover = false;
      } else if (response.data.length > 0) {
        const createdOrUpdated: string[] = [];
        const deleted: string[] = [];

        for (const item of response.data) {
          if (item.isDeleted) {
            deleted.push(item.uid);
          } else {
            createdOrUpdated.push(item.uid);
          }
        }

        if (createdOrUpdated.length > 0) {
          this.emitChange({
            collectionType: tracked.collectionType,
            collectionUid: tracked.collectionUid,
            itemUids: createdOrUpdated,
            changeType: 'updated',
            timestamp: Date.now(),
          });
        }

        if (deleted.length > 0) {
          this.emitChange({
            collectionType: tracked.collectionType,
            collectionUid: tracked.collectionUid,
            itemUids: deleted,
            changeType: 'deleted',
            timestamp: Date.now(),
          });
        }
      }

      this.advance(tracked, next);
      done = response.done;
      if (!done && apply) apply = begin();
    }
    return true;
  }

  private advance(tracked: TrackedCollection, stoken: string | null): void {
    if (tracked.stoken === stoken) return;
    tracked.stoken = stoken;
    this.emitStokenAdvance({ collectionType: tracked.collectionType, collectionUid: tracked.collectionUid, stoken });
  }

  /**
   * Heuristic for "stoken refers to history we no longer have". Etebase
   * surfaces this as a 409/stoken-mismatch error; the message text is the
   * most reliable signal across the various Etebase server versions we
   * support. Conservative — we only fall back when the message clearly
   * names the stoken so we don't mask real network errors.
   */
  private isStokenStaleError(err: unknown): boolean {
    if (!err) return false;
    const msg = err instanceof Error ? err.message : String(err);
    return /stoken|sync token|history|410|gone/i.test(msg);
  }

  private schedulePoll(delay = this.options.pollIntervalMs): void {
    if (this.isDestroyed || this.paused || this.pollTimer !== null) return;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.syncNow();
    }, delay);
  }

  private handleSyncError(): void {
    if (this.isDestroyed || this.paused) return;
    this.setStatus('error');

    // Replace the normal poll with exponential backoff after a manual failure.
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    const delay = Math.min(
      BASE_RECONNECT_DELAY_MS * Math.pow(2, this.reconnectAttempt),
      this.options.maxReconnectDelayMs,
    );
    this.reconnectAttempt++;
    this.schedulePoll(delay);
  }
}
