// The live connection: signs in, follows every district of the city through the gateway and feeds its records to the
// city's state.
import { signIn, type Oidc } from './auth';
import { nameFrom } from './build';
import type { CityState, TickRecord } from './city';
import { decodeRecord } from './core/felix_metro_core.js';
import { Gateway, GatewayError, RETRY_MS, type EventFrame } from './gateway';
import { isStandIn, subjectOf } from './identity';
import type { CommandLink, SignedIn } from './placement';
import { Registry, type CityEntry } from './registry';

const STREAM = 'events';
/** The alias of the city's command stream. A sign-in with no right to publish to it joins without it. */
const COMMANDS = 'commands';

export type Status = 'live' | 'reconnecting';

/**
 * The city whose session lends the city list when the one asked for is refused. The gateway opens streams only after a
 * join, so this is a city that dev/seed.mjs creates for nothing else: no sim, no builders, never listed.
 */
const LIST_CITY = 'lobby';

/** The gateway turns a join down for good with `forbidden`: the city is not there or this person may not open it. */
const refusal = (err: unknown) => err instanceof GatewayError && err.code === 'forbidden';

export interface LiveOptions {
  /** The gateway's WebSocket URL. */
  url: string;
  oidc: Oidc;
  /** The city's name at the gateway. */
  city: string;
  state: CityState;
  onStatus?: (status: Status) => void;
  /** Told when the gateway refuses the city for good; the page stops retrying and the city list keeps working. */
  onRefused?: () => void;
  /** Told when a district has caught up for the first time, for the loading screen. */
  onDistrict?: (district: number) => void;
  /** Told with every city the registry lists, each time it changes. */
  onCities?: (cities: CityEntry[]) => void;
}

const slot = (district: number) => `d${String(district).padStart(2, '0')}`;

/** Record kind 1 is the tick layout before the compact one; a log written under it can no longer be read. */
const OLD_TICK_KIND = 1;
let oldLog: (() => void) | null = null;

/** Called once, with the first record in the old layout that {@link parse} meets; replaces any earlier listener. */
export function onOldLog(listener: () => void): void {
  oldLog = listener;
}

export function parse(bytes: Uint8Array): TickRecord | null {
  try {
    const record = JSON.parse(decodeRecord(bytes));
    return record.kind === 'tick' ? (record as TickRecord) : null;
  } catch (err) {
    if (bytes[0] === OLD_TICK_KIND && oldLog) {
      const tell = oldLog;
      oldLog = null;
      tell();
    }
    console.error('a record did not decode', err);
    return null;
  }
}

/**
 * The offset of a district's latest keyframe. The sim writes it as the state key `keyframe` on the district's own
 * shard, so the read names that shard. Zero, the start of the log, when there is none.
 */
export async function keyframeOffset(gateway: Pick<Gateway, 'stateGet' | 'read'>, district: number): Promise<number> {
  return (await keyframePointer(gateway, district)).offset;
}

/**
 * {@link keyframeOffset} with the log length the state read was taken at, or null when no pointer answered. A caller that
 * only wants the length passes `verify` false and skips the read that checks the pointer. A pointer is trusted only if
 * the record it names is that district's keyframe.
 */
export async function keyframePointer(
  gateway: Pick<Gateway, 'stateGet' | 'read'>,
  district: number,
  verify = true,
): Promise<{ offset: number; asOf: number | null }> {
  let payload, asOf;
  try {
    ({ payload, asOf } = await gateway.stateGet(STREAM, 'keyframe', district));
  } catch (err) {
    if (err instanceof GatewayError && err.code !== 'closed') return { offset: 0, asOf: null };
    throw err;
  }
  if (!payload || payload.length < 8) return { offset: 0, asOf: null };
  const offset = Number(new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getBigUint64(0, true));
  if (!verify) return { offset, asOf };
  let page;
  try {
    page = await gateway.read(STREAM, district, offset, offset + 1);
  } catch (err) {
    // Retention has taken the keyframe; the caller starts from what is left.
    if (err instanceof GatewayError && err.code === 'trimmed') return { offset: 0, asOf };
    throw err;
  }
  const record = page.records[0] && parse(page.records[0].payload);
  if (record && record.district === district && record.keyframe) return { offset, asOf };
  return { offset: 0, asOf: null };
}

/** How many times a district tries to catch up, the last one taking the log as it is, before the session is dropped. */
const ATTEMPTS = 3;

/** One district's shard: its live subscription, the catch-up read, and the check that nothing was missed. */
class Feed {
  /** The offset of the last record handled, or -1 before any. */
  private last = -1;
  private waiting: { offset: number | null; skipped: number; record: TickRecord | null }[] = [];
  private caughtUp = false;
  private resyncing = false;
  /** Counts the sessions this feed has been attached to, so a stale resync does not touch the current one. */
  private generation = 0;
  private gateway!: Gateway;
  private onFail: (err: Error) => void = () => {};

  constructor(
    private readonly state: CityState,
    readonly district: number,
  ) {}

  /** Move to a new session. What was handled stays handled, so the next start resumes after it. */
  attach(gateway: Gateway, onFail: (err: Error) => void): void {
    this.gateway = gateway;
    this.onFail = onFail;
    this.generation++;
    this.caughtUp = false;
    this.resyncing = false;
    this.waiting = [];
  }

  get slot(): string {
    return slot(this.district);
  }

  /** Subscribe live first, so nothing committed from here on is missed, then read up to where the subscription starts. */
  async start(): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      if (await this.catchUp(attempt === ATTEMPTS - 1)) return;
      if (attempt === ATTEMPTS - 1) throw new Error(`district ${this.district} would not catch up`);
    }
  }

  /** The subscription dropped records or ended: subscribe again and read from the last offset handled plus one. */
  lost(): void {
    if (this.resyncing) return;
    const generation = this.generation;
    this.resyncing = true;
    this.caughtUp = false;
    this.start().then(
      () => {
        if (generation === this.generation) this.resyncing = false;
      },
      (err) => {
        if (generation !== this.generation) return;
        this.resyncing = false;
        this.onFail(err instanceof Error ? err : new Error(String(err)));
      },
    );
  }

  /**
   * Take a record at `offset`. False when it cannot be taken yet: the record skips a tick, or a frame jumps past more
   * offsets than the `skipped` ones before it that hold no event. A read passes over those itself and gives no count.
   * `lenient` takes it anyway, after the log has been tried and cannot do better.
   */
  private take(offset: number | null, record: TickRecord | null, lenient: boolean, skipped?: number): boolean {
    if (offset !== null) {
      if (offset <= this.last) return true;
      if (skipped !== undefined && this.last >= 0 && offset - skipped > this.last + 1 && !lenient) return false;
    }
    if (record && this.state.apply(record, lenient) === 'gap') return false;
    if (offset !== null) this.last = offset;
    return true;
  }

  private onFrame(frame: EventFrame): void {
    const record = parse(frame.payload);
    if (!this.caughtUp) {
      this.waiting.push({ offset: frame.offset, skipped: frame.skippedBefore, record });
    } else if (!this.take(frame.offset, record, false, frame.skippedBefore)) {
      this.lost();
    }
  }

  /** One try; false when the log showed a hole to try again for. */
  private async catchUp(lenient: boolean): Promise<boolean> {
    this.caughtUp = false;
    this.waiting = [];
    const gateway = this.gateway;
    const subscribed = await gateway.subscribe(STREAM, this.slot, this.district, 'live', (f) => this.onFrame(f));
    const tail = subscribed.liveOffset ?? 0;
    // After a hole the last try starts from the keyframe, which repairs whatever the hole took.
    let from = this.last + 1;
    if (this.last < 0 || lenient) from = Math.max(from, await keyframeOffset(gateway, this.district));
    while (from < tail) {
      let page;
      try {
        page = await gateway.read(STREAM, this.district, from, tail);
      } catch (err) {
        // Retention moved past where this needs to start: resume at the newest keyframe left, which refolds the
        // state, or with none at what is left. Either way the log is already there, so nothing waits for a future one.
        if (err instanceof GatewayError && err.code === 'trimmed' && err.oldest !== undefined && err.oldest > from) {
          const keyframe = await keyframeOffset(gateway, this.district);
          from = Math.max(keyframe, err.oldest);
          this.last = from - 1;
          lenient = true;
          continue;
        }
        throw err;
      }
      if (gateway !== this.gateway) throw new Error('the session ended');
      for (const r of page.records) {
        if (!this.take(r.offset, parse(r.payload), lenient)) return false;
      }
      if (page.nextOffset <= from) return false;
      from = page.nextOffset;
    }
    // No await from here to the flag, so no frame lands between the last of the backlog and going live.
    for (const w of this.waiting.splice(0)) {
      if (!this.take(w.offset, w.record, lenient, w.skipped)) return false;
    }
    this.caughtUp = true;
    return true;
  }
}

/** One feed per district, which outlive the sessions they follow through. */
export function createFeeds(state: CityState): Feed[] {
  return Array.from({ length: state.ticks.length }, (_, d) => new Feed(state, d));
}

/**
 * Follow every district. Resolves once each is caught up; the records after that keep arriving until the session ends.
 * Feeds from an earlier session resume after the last record they handled.
 */
export async function follow(
  gateway: Gateway,
  state: CityState,
  onFail: (err: Error) => void,
  feeds: Feed[] = createFeeds(state),
  onDistrict?: (district: number) => void,
): Promise<Feed[]> {
  for (const feed of feeds) feed.attach(gateway, onFail);
  await Promise.all(feeds.map((feed) => feed.start().then(() => onDistrict?.(feed.district))));
  return feeds;
}

/**
 * Connect, catch up and keep following. Resolves when the first attempt has finished, with `connected` false when it
 * failed; either way a dropped or missing session is replaced, with the same state carrying on. A city the gateway
 * refuses is not retried: `refused` is true, `onRefused` is told, and the city list is followed through another city.
 */
export async function connectLive(
  options: LiveOptions,
): Promise<{ connected: boolean; refused: boolean; commands: CommandLink; close(): void }> {
  const { url, oidc, city, state, onStatus, onRefused, onDistrict, onCities } = options;
  let closed = false;
  let current: Gateway | null = null;
  const feeds = createFeeds(state);
  /** The session that has caught up, which commands go out through. */
  let sender: Gateway | null = null;
  let who = nameFrom('');
  let signedIn: SignedIn = { user: 'Builder', standIn: false, city };
  const commands: CommandLink = {
    get name() {
      return who;
    },
    get signedIn() {
      return signedIn;
    },
    // A city whose district has never ticked has no sim running it, however far the page has caught up.
    blocked: () =>
      !sender?.alive
        ? 'down'
        : sender.missing.includes(COMMANDS)
          ? 'viewer'
          : state.ticks.every((tick) => tick < 0)
            ? 'idle'
            : null,
    async send(record) {
      if (!sender?.alive) throw new GatewayError('closed', 'the city is out of reach');
      await sender.publish(COMMANDS, record);
    },
  };
  const registry = new Registry(onCities);
  const pause = (attempt: number) =>
    new Promise((r) => setTimeout(r, RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]));

  const session = async () => {
    const token = await signIn(oidc);
    who = nameFrom(token);
    const standIn = isStandIn(oidc.issuer);
    const named = nameFrom(token, '');
    signedIn = { user: (standIn ? subjectOf(token) : named || subjectOf(token)) || '', standIn, city };
    const gateway = await Gateway.connect(url, city, token);
    current = gateway;
    let end = () => {};
    const ended = new Promise<void>((resolve) => (end = resolve));
    // Closing says nothing to `onError`, so a session this page gives up on ends here.
    const fail = (err: Error) => {
      console.error('the live session failed', err);
      gateway.close();
      end();
    };
    gateway.onError = (err) => {
      if (err.code === 'closed') end();
      else if (err.code === 'subscription_ended') {
        if (err.slot === undefined || err.slot === registry.slot) registry.lost();
        for (const feed of feeds) if (err.slot === undefined || err.slot === feed.slot) feed.lost();
      } else console.error('gateway', err.code, err.message);
    };
    try {
      await follow(gateway, state, fail, feeds, onDistrict);
    } catch (err) {
      gateway.close();
      throw err;
    }
    void registry.attach(gateway);
    sender = gateway;
    void ended.then(() => {
      if (sender === gateway) sender = null;
    });
    onStatus?.('live');
    return { ended };
  };

  // The city list through a city that is there, for a page whose own city was refused.
  const browse = async () => {
    for (let attempt = 0; !closed; attempt++) {
      try {
        const gateway = await Gateway.connect(url, LIST_CITY, await signIn(oidc));
        attempt = 0;
        current = gateway;
        const ended = new Promise<void>((end) => {
          gateway.onError = (err) => {
            if (err.code === 'closed') end();
            else if (err.code === 'subscription_ended') registry.lost();
          };
        });
        void registry.attach(gateway);
        await ended;
      } catch (err) {
        if (refusal(err)) return;
        console.warn('the city list could not be reached', err);
      }
      await pause(attempt);
    }
  };

  const refuse = () => {
    console.warn(`the gateway refused the city ${city}`);
    onRefused?.();
    void browse();
  };
  const handle = {
    commands,
    close() {
      closed = true;
      current?.close();
    },
  };

  let ended: Promise<void> | null = null;
  let connected = false;
  try {
    ({ ended } = await session());
    connected = true;
  } catch (err) {
    if (refusal(err)) {
      refuse();
      return { connected, refused: true, ...handle };
    }
    console.warn('the first connection failed', err);
    onStatus?.('reconnecting');
  }
  void (async () => {
    for (;;) {
      if (ended) {
        await ended;
        if (closed) return;
        onStatus?.('reconnecting');
      }
      for (let attempt = 0; ; attempt++) {
        await pause(attempt);
        if (closed) return;
        try {
          ({ ended } = await session());
          break;
        } catch (err) {
          if (refusal(err)) return refuse();
          console.error('reconnect', err);
        }
      }
    }
  })();
  return { connected, refused: false, ...handle };
}
