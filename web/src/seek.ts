// Time travel: finding the city at any retained tick. Each district's log is ordered by (epoch, tick), usually one
// record a tick but not always: a log can hold a newer epoch and a retried tick can land twice. The record for
// a tick is found by reads that correct an estimate, its header names the keyframe it folds from, and the records from
// that keyframe to the tick are read in ranges and folded in order.
import type { CityState, TickRecord } from './city';
import { GatewayError, pastEnd, type Gateway, type Page } from './gateway';
import { keyframePointer, parse } from './live';
import { markersKey } from './markers';
import { TICKS_PER_HOUR } from './clock';
import { WINDOW } from './construction';

const STREAM = 'events';

/** The part of a gateway session a seek needs; the history connection is one. */
export type History = Pick<Gateway, 'read' | 'stateGet'>;

/** A history session the seeker can also close. */
export type Session = History & { close?(): void };

/** Opens the sessions a seeker reads over; may be called again after they were closed. */
export type OpenSessions = () => Promise<readonly Session[]>;

/** Records kept per district, by offset: three city hours, the one on screen and the two beside it that are read ahead. */
const RECORDS_PER_DISTRICT = 3 * TICKS_PER_HOUR;
/** Keyframes kept per district, by hour: four city days of 24 hours. */
const KEYFRAMES_PER_DISTRICT = 4 * 24;
/** A search that has not found its record in this many reads is not converging; the log is not what was assumed. */
const MAX_PROBES = 48;
/** Gateway error codes that no retry changes: a gateway without the `shards` feature, or one that refuses the read. */
const PERMANENT = /^(state_shard|unsupported|forbidden|unauthorized|not_allowed|unknown_stream)/;
/** Reads of one range sent at once, once the size of a page is known. */
const PARALLEL_PAGES = 16;
/** Sessions are closed after this long without a seek, so an idle page holds none of the gateway's per-person slots. */
export const IDLE_MS = 30_000;
/** A read that finds its session closed is tried again on another this many times. */
const CLOSED_RETRIES = 2;
/** How long a district's newest record is trusted, so a scrub of many seeks asks for it about once a second. */
const NEWEST_MS = 1000;
/** Records of a district handed over at a time by a scan: a city hour. */
const SCAN_BATCH = TICKS_PER_HOUR;
/** The most offsets one read for the next record spans. */
const MAX_SKIP_WINDOW = 1 << 20;
/** Rounds of seeking while retention moves under it, or while districts settle on one tick. */
const MAX_ROUNDS = 8;

export class SeekError extends Error {
  override name = 'SeekError';
  constructor(
    readonly reason: 'unretained' | 'future' | 'broken',
    message: string,
    /** The nearest tick that can be shown. */
    readonly nearest?: number,
  ) {
    super(message);
  }
}

/** Retention took what a seek had found; the round starts again from what is left. */
class Restart extends Error {}

interface Known {
  offset: number;
  record: TickRecord;
}

/** A district's keyframe hour, the cache key: keyframes land on every 240th tick. */
const hourOf = (tick: number) => Math.floor(tick / TICKS_PER_HOUR);
/** The keyframe cache key: a restarted sim's epoch has its own keyframe for the same hour. */
const frameKey = (epoch: number, hour: number) => `${epoch}:${hour}`;

export interface SeekStats {
  /** Reads sent to the gateway. */
  reads: number;
  /** Records answered from the cache. */
  hits: number;
  /** Time spent waiting on gateway reads, summed and the slowest one, in ms. */
  readMs: number;
  slowestMs: number;
  /** Records in the first page of the last range read. */
  pageSize: number;
}

export interface DistrictSeek {
  /** The records from the district's keyframe to the tick, in order, ready for {@link fold}. */
  records: TickRecord[];
  /** The offset of the tick's record: a live subscription resumes at the one after. */
  offset: number;
  /**
   * The few records before the keyframe, oldest first, read only when the tick is inside a construction window that
   * may have begun before the keyframe; empty otherwise. See {@link CityState.recover}.
   */
  before: TickRecord[];
  /** The offset of each of `records`; absent when they are consecutive and end at `offset`. */
  offsets?: number[];
}

export interface SeekResult {
  /** The tick every district is at. */
  tick: number;
  /** The tick asked for; later than `tick` when the log has none for it and the nearest earlier one is shown. */
  requested: number;
  exact: boolean;
  districts: DistrictSeek[];
}

export interface SeekOptions {
  /** Aborting stops the seek and takes its reads out of the gateway's queue. */
  signal?: AbortSignal;
}

interface Found {
  rec: Known | null;
  /** The tick is later than the district's newest, which `rec` is. */
  future: boolean;
}

/** A read on the wire that every caller of the same range shares; it is cancelled when the last of them leaves. */
interface Flight {
  promise: Promise<Page>;
  users: number;
  cancel: AbortController;
}

/** One long-lived seeker per page: its session and caches carry from one seek to the next. */
export class Seeker {
  readonly stats: SeekStats = { reads: 0, hits: 0, readMs: 0, slowestMs: 0, pageSize: 0 };
  private readonly records: Map<number, Known>[];
  private readonly keyframes: Map<string, Known>[];
  /** No record is kept below this offset, by district; 0 until a read says otherwise. */
  private readonly oldest: number[];
  /** The newest record each district had when last asked, and when. */
  private readonly newestSeen: ({ known: Known; at: number } | null)[];
  private sessions: Session[];
  private readonly open: OpenSessions | null;
  private opening: Promise<void> | null = null;
  private shut = false;
  private busy = 0;
  private idle: ReturnType<typeof setTimeout> | null = null;
  private turn = 0;
  private readonly flights = new Map<string, Flight>();
  private current: AbortController | null = null;

  constructor(
    history: Session | readonly Session[] | OpenSessions,
    private readonly districts: number,
  ) {
    this.open = typeof history === 'function' ? history : null;
    this.sessions = typeof history === 'function' ? [] : Array.isArray(history) ? [...history] : [history as Session];
    this.records = Array.from({ length: districts }, () => new Map());
    this.keyframes = Array.from({ length: districts }, () => new Map());
    this.oldest = Array<number>(districts).fill(0);
    this.newestSeen = Array(districts).fill(null);
  }

  /**
   * The city at the keyframe of `tick`'s hour, from what earlier seeks cached and with no read; null when a district
   * does not hold that hour's keyframe. It is the nearest moment that can be drawn at once, before a seek finishes.
   */
  cachedKeyframe(tick: number): SeekResult | null {
    const hour = hourOf(tick);
    // The newest epoch holding the hour is the one a seek reaches it in; every district must agree on it.
    let epoch = -1;
    for (const known of this.keyframes[0]!.values()) {
      if (hourOf(known.record.tick) === hour && known.record.epoch > epoch) epoch = known.record.epoch;
    }
    if (epoch < 0) return null;
    const frames = this.keyframes.map((m) => m.get(frameKey(epoch, hour)));
    const first = frames[0]!;
    for (const [d, f] of frames.entries()) {
      if (!f || f.record.tick !== first.record.tick || f.offset < this.oldest[d]!) return null;
    }
    const at = first.record.tick;
    // A building built just before the keyframe is still going up, and its start is only in the records before it,
    // which this does not read.
    if (tick - at < WINDOW) return null;
    return {
      tick: at,
      requested: tick,
      exact: at === tick,
      districts: frames.map((f) => ({ records: [f!.record], offset: f!.offset, before: [] })),
    };
  }

  /** Open the sessions now, ahead of the first seek. */
  async warm(): Promise<void> {
    await this.using(() => Promise.resolve());
  }

  /** Close every session and refuse further seeks; a seek in progress is aborted. */
  close(): void {
    this.shut = true;
    this.current?.abort(new DOMException('the seeker was closed', 'AbortError'));
    this.release();
  }

  /**
   * The stored timeline markers of city day `day` (counted from 0), or null when the sim wrote none. They sit in the
   * state of district 0's shard, beside the keyframe pointer. A failed read throws, so it is not taken for a day with
   * no markers, except an error no retry can change, which is.
   */
  async markerBytes(day: number, options: SeekOptions = {}): Promise<Uint8Array | null> {
    const signal = options.signal ?? new AbortController().signal;
    return this.using(async () => {
      try {
        return (await this.cancellable(signal).stateGet(STREAM, markersKey(day), 0)).payload;
      } catch (err) {
        // A gateway that cannot answer this read at all will not start to: no markers, not a retry every few seconds.
        if (err instanceof GatewayError && PERMANENT.test(err.code)) return null;
        throw err;
      }
    });
  }

  /** The oldest tick every district can start from and the newest tick every district has. */
  async retained(options: SeekOptions = {}): Promise<{ oldest: number; newest: number }> {
    return this.using(() => this.retainedNow(options));
  }

  private async retainedNow(options: SeekOptions): Promise<{ oldest: number; newest: number }> {
    const signal = options.signal ?? new AbortController().signal;
    const ends = await Promise.all(
      Array.from({ length: this.districts }, async (_, d) => {
        const first = await this.at(d, 0, signal);
        if (!first) throw new SeekError('broken', `district ${d} has no records`);
        const newest = await this.newest(d, signal);
        return { oldest: seekable(first.record), newest: newest.record.tick };
      }),
    );
    return {
      oldest: Math.max(...ends.map((e) => e.oldest)),
      newest: Math.min(...ends.map((e) => e.newest)),
    };
  }

  /**
   * The city at `tick`: every district's records from its keyframe up to it, and the offset of its record. A newer
   * seek cancels one still running. A tick the log has no record for shows the nearest earlier one that every district
   * has (`exact` false). Throws a {@link SeekError} when `tick` is not retained or has not happened.
   */
  async seek(tick: number, options: SeekOptions = {}): Promise<SeekResult> {
    const mine = new AbortController();
    this.current?.abort(new DOMException('a newer seek replaced this one', 'AbortError'));
    this.current = mine;
    const unlink = link(options.signal, mine);
    try {
      return await this.using(() => this.run(tick, mine.signal));
    } finally {
      unlink();
      if (this.current === mine) this.current = null;
    }
  }

  /**
   * {@link seek}, except that it neither cancels a seek running nor is cancelled by a newer one: for reading ahead of
   * need, such as the hour before the one a rewind is in.
   */
  async peek(tick: number, options: SeekOptions = {}): Promise<SeekResult> {
    const mine = new AbortController();
    const unlink = link(options.signal, mine);
    try {
      return await this.using(() => this.run(tick, mine.signal));
    } finally {
      unlink();
    }
  }

  /** {@link peek} for the records alone, which stay cached; a failure is dropped, since nothing waits on it. */
  async prefetch(tick: number, signal?: AbortSignal): Promise<void> {
    try {
      await this.peek(tick, { signal });
    } catch {
      // The same tick is read again, and the error shown, if it is ever asked for.
    }
  }

  /**
   * {@link seek}, except that a tick past the newest every district has shows that newest tick, which is what asking for
   * "now" comes to when the districts are a tick apart.
   */
  async seekOrNewest(tick: number, options: SeekOptions = {}): Promise<SeekResult> {
    try {
      return await this.seek(tick, options);
    } catch (err) {
      if (err instanceof SeekError && err.reason === 'future' && err.nearest !== undefined) {
        return this.seek(err.nearest, options);
      }
      throw err;
    }
  }

  /**
   * Hands `visit` every record with a tick from `from` up to, not including, `to`, in each district's order, one
   * district's records in an hour's batches. Nothing is kept: the records are for someone to look through, not a state to
   * fold, and keeping a day of them would push out what scrubbing has cached. A range the log no longer holds
   * starts at its oldest record; a `to` past the newest tick ends at the newest.
   */
  async scan(from: number, to: number, visit: (record: TickRecord) => void, options: SeekOptions = {}): Promise<void> {
    await this.using(async () => {
      // A district that fails stops the reads the others still have waiting.
      const attempt = new AbortController();
      const unlink = link(options.signal, attempt);
      try {
        await Promise.all(
          Array.from({ length: this.districts }, (_, d) => this.scanDistrict(d, from, to, visit, attempt.signal)),
        );
      } catch (err) {
        attempt.abort(err);
        throw err;
      } finally {
        unlink();
      }
    });
  }

  private async scanDistrict(
    d: number,
    from: number,
    to: number,
    visit: (record: TickRecord) => void,
    signal: AbortSignal,
  ): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        const newest = await this.newest(d, signal, true);
        const last = Math.min(to - 1, newest.record.tick);
        if (last < from) return;
        const start = (await this.find(d, from, signal)).rec ?? (await this.at(d, 0, signal));
        const end = (await this.find(d, last, signal)).rec;
        if (!start || !end) return;
        for (let o = start.offset; o <= end.offset; o += SCAN_BATCH) {
          const records = await this.range(d, o, Math.min(o + SCAN_BATCH, end.offset + 1), signal, false);
          for (const r of records) if (r.tick >= from && r.tick < to) visit(r);
        }
        return;
      } catch (err) {
        // Retention moved up past the start of a read: the range is looked up again from what is left.
        if (!(err instanceof Restart) || attempt >= MAX_ROUNDS) throw err;
      }
    }
  }

  /** Runs `work` with sessions open, and starts the idle timer once nothing is using them. */
  private async using<T>(work: () => Promise<T>): Promise<T> {
    this.busy++;
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    try {
      await this.ensure();
      return await work();
    } finally {
      if (--this.busy === 0 && !this.shut) this.idle = setTimeout(() => this.release(), IDLE_MS);
    }
  }

  /** Close the sessions; the next seek opens them again. Reads in flight fail as closed. */
  private release(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    if (!this.open && !this.shut) return;
    const closing = this.sessions;
    this.sessions = [];
    for (const s of closing) s.close?.();
  }

  private async ensure(): Promise<void> {
    if (this.shut) throw new GatewayError('closed', 'the seeker was closed');
    if (this.sessions.length > 0) return;
    if (!this.open) throw new GatewayError('closed', 'every history session has closed');
    this.opening ??= this.open().then(
      (opened) => {
        this.opening = null;
        // Closed while opening: the sessions are not wanted.
        if (this.shut) opened.forEach((s) => s.close?.());
        else this.sessions = [...opened];
      },
      (err) => {
        this.opening = null;
        throw err;
      },
    );
    await this.opening;
    if (this.sessions.length === 0) throw new GatewayError('closed', 'no history session could be opened');
  }

  /** A session that answered `closed` leaves the rotation. */
  private drop(session: Session): void {
    this.sessions = this.sessions.filter((s) => s !== session);
  }

  private async run(requested: number, signal: AbortSignal): Promise<SeekResult> {
    let target = requested;
    for (let round = 0; round < MAX_ROUNDS; round++) {
      signal.throwIfAborted();
      // A district that fails stops the reads the others still have waiting.
      const attempt = new AbortController();
      const unlink = link(signal, attempt);
      try {
        const done = await this.round(requested, target, attempt.signal);
        if (typeof done !== 'number') return done;
        target = done;
      } catch (err) {
        attempt.abort(err);
        if (!(err instanceof Restart)) throw err;
      } finally {
        unlink();
      }
    }
    throw new SeekError('broken', `tick ${requested} was not settled in ${MAX_ROUNDS} rounds`);
  }

  /** One pass over every district: the result, or the earlier tick every district holds when they differ. */
  private async round(requested: number, target: number, signal: AbortSignal): Promise<SeekResult | number> {
    const found = await Promise.all(Array.from({ length: this.districts }, (_, d) => this.find(d, target, signal)));
    if (found.some((f) => f.rec === null)) {
      const firsts = await Promise.all(Array.from({ length: this.districts }, (_, d) => this.firstSeekable(d, signal)));
      throw new SeekError('unretained', `tick ${requested} is no longer kept`, Math.max(...firsts.map((t) => t ?? 0)));
    }
    const ticks = found.map((f) => f.rec!.record.tick);
    const lowest = Math.min(...ticks);
    if (found.some((f) => f.future)) {
      throw new SeekError('future', `tick ${requested} has not happened yet`, lowest);
    }
    // A district that skipped a tick the others have settles every district on the earlier one all of them hold.
    if (ticks.some((t) => t !== lowest)) return lowest;
    const districts = await Promise.all(found.map((f, d) => this.build(d, f.rec!, signal)));
    return { tick: lowest, requested, exact: lowest === requested, districts };
  }

  /** The record a district shows for `tick`: the greatest not after it in the newest epoch that reaches it. */
  private async find(d: number, tick: number, signal: AbortSignal): Promise<Found> {
    let newest = await this.newest(d, signal);
    // The cached newest can be a second old; a tick past it is asked about again before it is called the future.
    if (tick > newest.record.tick) newest = await this.newest(d, signal, true);
    if (tick > newest.record.tick) return { rec: newest, future: true };
    let epoch = newest.record.epoch;
    for (;;) {
      const rec = await this.locate(d, epoch, tick, signal);
      // Every record of this epoch is later: the tick belongs to an epoch before it, if any kept it.
      if (rec && rec.record.epoch < epoch) {
        epoch = rec.record.epoch;
        continue;
      }
      return { rec, future: false };
    }
  }

  private async build(d: number, target: Known, signal: AbortSignal): Promise<DistrictSeek> {
    let start = target.record.keyframeOffset;
    // Retention has already taken the keyframe the record names: begin at the oldest one left.
    if (start < this.oldest[d]!) {
      const first = await this.firstKeyframe(d, target, signal);
      if (!first) throw new SeekError('broken', `district ${d} has no keyframe for tick ${target.record.tick}`);
      start = first.offset;
    }
    // The range starts at the keyframe itself, so reading it is not a trip of its own.
    const offsets: number[] = [];
    const records = await this.range(d, start, target.offset + 1, signal, true, offsets);
    const keyframe = records[0];
    if (!keyframe?.keyframe) {
      throw new SeekError('broken', `district ${d} has no keyframe for tick ${target.record.tick}`);
    }
    const frames = this.keyframes[d]!;
    const key = frameKey(keyframe.epoch, hourOf(keyframe.tick));
    frames.delete(key);
    frames.set(key, { offset: start, record: keyframe });
    trim(frames, KEYFRAMES_PER_DISTRICT);
    const last = records.at(-1);
    if (last?.tick !== target.record.tick || last.epoch !== target.record.epoch) {
      throw new SeekError(
        'broken',
        `district ${d}: the records from the keyframe do not end at tick ${target.record.tick}`,
      );
    }
    const before = await this.lookBack(d, start, keyframe, target.record, signal);
    return { records, offset: target.offset, before, offsets };
  }

  /**
   * The ticks of the window before a keyframe, for a target so near the keyframe that a building built just before it
   * is still going up. Only the keyframe's lot diff would otherwise be known, and it has no start tick. A tick further
   * on, or a read that fails, costs nothing: the lot then draws finished.
   */
  private async lookBack(
    d: number,
    start: number,
    keyframe: TickRecord,
    target: TickRecord,
    signal: AbortSignal,
  ): Promise<TickRecord[]> {
    const from = Math.max(this.oldest[d]!, start - WINDOW);
    if (target.epoch !== keyframe.epoch || target.tick - keyframe.tick >= WINDOW || from >= start) return [];
    try {
      const records = await this.range(d, from, start, signal);
      return records.filter(
        (r) => r.epoch === keyframe.epoch && r.tick < keyframe.tick && r.tick > keyframe.tick - WINDOW,
      );
    } catch {
      signal.throwIfAborted();
      return [];
    }
  }

  /** Retention took the keyframe the record names: the oldest one left. */
  private async firstKeyframe(d: number, target: Known, signal: AbortSignal): Promise<Known | null> {
    const first = await this.at(d, this.oldest[d]!, signal);
    if (!first) return null;
    const at = seekable(first.record);
    if (at > target.record.tick) {
      throw new SeekError('unretained', `tick ${target.record.tick} is no longer kept`, at);
    }
    const found = await this.locate(d, target.record.epoch, at, signal);
    return found?.record.tick === at ? found : null;
  }

  /** The first tick the district can start a fold from, or null for an empty log. */
  private async firstSeekable(d: number, signal: AbortSignal): Promise<number | null> {
    const first = await this.at(d, this.oldest[d]!, signal);
    return first ? seekable(first.record) : null;
  }

  /** The newest record. The state read says how long the log was when it answered, which two reads confirm. */
  private async newest(d: number, signal: AbortSignal, fresh = false): Promise<Known> {
    const seen = this.newestSeen[d];
    if (!fresh && seen && performance.now() - seen.at < NEWEST_MS && seen.known.offset >= this.oldest[d]!) {
      return seen.known;
    }
    const known = await this.newestNow(d, signal);
    this.newestSeen[d] = { known, at: performance.now() };
    return known;
  }

  private async newestNow(d: number, signal: AbortSignal): Promise<Known> {
    const { asOf } = await keyframePointer(this.cancellable(signal), d, false);
    if (asOf !== null && asOf > 0) {
      const [last, past] = await Promise.all([this.at(d, asOf - 1, signal), this.at(d, asOf, signal)]);
      if (last && last.offset === asOf - 1 && !past) return last;
    }
    const found = await this.locate(d, Infinity, Infinity, signal);
    if (!found) throw new SeekError('broken', `district ${d} has no records`);
    return found;
  }

  /** Reads take the sessions in turn: each allows four in flight, so a district's pages use all of them. */
  private session(): History {
    const session = this.sessions[this.turn++ % this.sessions.length];
    if (!session) throw new GatewayError('closed', 'no history session is open');
    return session;
  }

  /** The session as the pointer lookup reads it: its reads share and stop with the seek, and a trimmed start says so. */
  private cancellable(signal: AbortSignal): History {
    return {
      stateGet: async (stream, key, shard) => {
        for (let attempt = 0; ; attempt++) {
          signal.throwIfAborted();
          const session = this.session();
          let cleanup = () => {};
          const off = new Promise<never>((_, reject) => {
            const stop = () => reject(signal.reason);
            signal.addEventListener('abort', stop, { once: true });
            cleanup = () => signal.removeEventListener('abort', stop);
          });
          try {
            return await Promise.race([session.stateGet(stream, key, shard), off]);
          } catch (err) {
            if (!this.closedSession(err, session) || attempt >= CLOSED_RETRIES || signal.aborted) throw err;
            await this.ensure();
          } finally {
            cleanup();
          }
        }
      },
      read: async (_stream, shard, from, end) => this.read(shard, from, end ?? from + 1, false, signal),
    };
  }

  /** Whether `err` is `session` having closed; it is then taken out of the rotation. */
  private closedSession(err: unknown, session: Session): boolean {
    if (!(err instanceof GatewayError) || err.code !== 'closed') return false;
    this.drop(session);
    return true;
  }

  /** Retention moved up to `oldest`: forget what is below it. */
  private trimTo(d: number, oldest: number): void {
    this.oldest[d] = oldest;
    for (const [key, known] of this.records[d]!) if (known.offset < oldest) this.records[d]!.delete(key);
    for (const [key, known] of this.keyframes[d]!) if (known.offset < oldest) this.keyframes[d]!.delete(key);
  }

  /**
   * The first record at or after `offset`, or null past the log's end. An offset can hold no record: a Raft log starts
   * with some, and a leader change adds more. Retention moves `oldest` up as a side effect.
   */
  private async at(d: number, offset: number, signal: AbortSignal): Promise<Known | null> {
    const from = Math.max(offset, this.oldest[d]!);
    const cache = this.records[d]!;
    const hit = cache.get(from);
    if (hit) {
      this.stats.hits++;
      // Most recently used last, so what trimming drops is the least recently used.
      cache.delete(from);
      cache.set(from, hit);
      return hit;
    }
    // One offset first; past a run that holds no record the window doubles, so a long one costs a few reads.
    for (let next = from, width = 1; ; width = Math.min(width * 2, MAX_SKIP_WINDOW)) {
      const page = await this.read(d, next, next + width, false, signal);
      const first = page.records[0];
      if (first) {
        if (from === this.oldest[d]!) this.oldest[d] = first.offset;
        return this.keep(d, first.offset, this.decode(d, first));
      }
      if (page.nextOffset <= next) return null;
      next = page.nextOffset;
    }
  }

  private decode(d: number, r: { offset: number; payload: Uint8Array }): TickRecord {
    const record = parse(r.payload);
    if (!record) throw new SeekError('broken', `district ${d}: offset ${r.offset} is not a tick`);
    if (record.district !== d) {
      throw new SeekError('broken', `district ${d}: offset ${r.offset} holds district ${record.district}'s tick`);
    }
    return record;
  }

  private keep(d: number, offset: number, record: TickRecord): Known {
    const known = { offset, record };
    const cache = this.records[d]!;
    cache.delete(offset);
    cache.set(offset, known);
    trim(cache, RECORDS_PER_DISTRICT);
    return known;
  }

  /**
   * One read, sent again when retention moves under it. A read that is not `strict` starts from what is left; a strict
   * one is building on its start, so retention passing it restarts the round.
   */
  private async read(d: number, from: number, end: number, strict: boolean, signal: AbortSignal): Promise<Page> {
    for (let closed = 0; ; ) {
      const start = Math.max(from, this.oldest[d]!);
      if (strict && start > from) throw new Restart();
      try {
        return await this.flight(d, start, Math.max(end, start + 1), signal);
      } catch (err) {
        // The session went away under the read: another one, or a reopened one, answers it.
        if (err instanceof GatewayError && err.code === 'closed' && !signal.aborted && closed++ < CLOSED_RETRIES) {
          await this.ensure();
          continue;
        }
        // A probe beyond the newest record finds nothing; the state read can be a little ahead of what a read sees.
        if (!strict && pastEnd(err)) return { records: [], nextOffset: start };
        if (!(err instanceof GatewayError) || err.code !== 'trimmed' || err.oldest === undefined) throw err;
        if (err.oldest <= this.oldest[d]!) throw err;
        this.trimTo(d, err.oldest);
      }
    }
  }

  /** The gateway read for a range, shared with any identical read already on its way. */
  private flight(d: number, from: number, end: number, signal: AbortSignal): Promise<Page> {
    signal.throwIfAborted();
    const key = `${d}:${from}:${end}`;
    let flight = this.flights.get(key);
    if (!flight) {
      const cancel = new AbortController();
      const sent = performance.now();
      const session = this.session();
      const promise = session.read(STREAM, d, from, end, cancel.signal);
      promise.catch((err) => void this.closedSession(err, session));
      flight = { promise, users: 0, cancel };
      this.stats.reads++;
      this.flights.set(key, flight);
      const made = flight;
      const done = () => {
        const took = performance.now() - sent;
        this.stats.readMs += took;
        this.stats.slowestMs = Math.max(this.stats.slowestMs, took);
        if (this.flights.get(key) === made) this.flights.delete(key);
      };
      promise.then(done, done);
    }
    const shared = flight;
    shared.users++;
    return new Promise<Page>((resolve, reject) => {
      const leave = () => {
        reject(signal.reason);
        if (--shared.users === 0) shared.cancel.abort(signal.reason);
      };
      signal.addEventListener('abort', leave, { once: true });
      shared.promise.then(
        (page) => {
          signal.removeEventListener('abort', leave);
          resolve(page);
        },
        (err) => {
          signal.removeEventListener('abort', leave);
          reject(err);
        },
      );
    });
  }

  /** What to estimate from: the cached keyframe of the tick's hour, else the known record nearest to it. */
  private async anchor(d: number, epoch: number, tick: number, signal: AbortSignal): Promise<Known | null> {
    const frame = this.keyframes[d]!.get(frameKey(epoch, hourOf(tick)));
    if (frame && frame.record.epoch === epoch && frame.offset >= this.oldest[d]!) return frame;
    let best: Known | null = null;
    for (const known of this.records[d]!.values()) {
      if (!best) best = known;
      else if (Number.isFinite(tick)) {
        if (distance(known.record, epoch, tick) < distance(best.record, epoch, tick)) best = known;
      } else if (known.offset > best.offset) best = known;
    }
    if (best) return best;
    return this.at(d, this.oldest[d]!, signal);
  }

  /**
   * The record of the greatest `(epoch, tick)` not after the one given, or null when every record is later. Reads one
   * record at an estimate (a tick a record, from the nearest record known in that epoch) and corrects, keeping the
   * offsets known to be below and above so a log that is not one record a tick still ends in a search.
   */
  private async locate(d: number, epoch: number, tick: number, signal: AbortSignal): Promise<Known | null> {
    // Negative when the record is before the key, zero at it.
    const order = (r: TickRecord) => (r.epoch !== epoch ? Math.sign(r.epoch - epoch) : Math.sign(r.tick - tick));
    let anchor = await this.anchor(d, epoch, tick, signal);
    if (!anchor) return null;
    let best: Known | null = null;
    // Offsets from `hi` on are past the log's end or hold later records.
    let hi = Infinity;
    let step = 1;
    for (let probes = 0; probes < MAX_PROBES; probes++) {
      signal.throwIfAborted();
      if (best && best.offset < this.oldest[d]!) best = null;
      const floor = Math.max(best ? best.offset + 1 : 0, this.oldest[d]!);
      if (floor >= hi) return best;
      let guess = NaN;
      // An estimate is worth making only inside one epoch, where ticks count up from the anchor; every fourth probe
      // bisects regardless, so a log that keeps defeating the estimate still converges.
      if (anchor.record.epoch === epoch && Number.isFinite(tick) && probes % 4 !== 3) {
        guess = anchor.offset + (tick - anchor.record.tick);
      }
      if (!(guess >= floor && guess < hi)) {
        if (Number.isFinite(hi)) {
          guess = Math.floor((floor + hi) / 2);
        } else {
          // No end known yet: outward from the best known, in growing steps.
          guess = Math.max(floor, (best ?? anchor).offset + step);
          step *= 2;
        }
      }
      const rec = await this.at(d, guess, signal);
      if (!rec) {
        hi = Math.min(hi, guess);
        continue;
      }
      const side = order(rec.record);
      if (side === 0) return rec;
      if (side < 0) {
        if (!best || rec.offset > best.offset) best = rec;
      } else {
        // Nothing from the guess up to this record, which may be further on, is a candidate.
        hi = Math.min(hi, guess);
      }
      anchor = rec;
    }
    throw new SeekError('broken', `district ${d}: tick ${tick} was not found in ${MAX_PROBES} reads`);
  }

  /**
   * Records `from` up to, not including, `end`, in order, leaving out offsets that hold none. The first page says how many records a page holds; the rest
   * are then read together. What is cached is not read again.
   */
  private async range(
    d: number,
    from: number,
    end: number,
    signal: AbortSignal,
    remember = true,
    offsets?: number[],
  ): Promise<TickRecord[]> {
    const cache = this.records[d]!;
    const got = new Map<number, TickRecord>();
    /** Offsets a page has answered for, with a record or not. */
    const answered = new Set<number>();
    let size = 0;
    for (;;) {
      signal.throwIfAborted();
      let next = from;
      while (next < end && (answered.has(next) || cache.has(next))) next++;
      if (next >= end) break;
      const starts = [next];
      if (size > 0) {
        for (let s = next + size; s < end && starts.length < PARALLEL_PAGES; s += size) starts.push(s);
      }
      // The range starts at the keyframe, the point of it: if retention takes any of it, the round starts again.
      const pages = await Promise.all(
        starts.map((s) => this.read(d, s, size > 0 ? Math.min(s + size, end) : end, true, signal)),
      );
      pages.forEach((page, i) => {
        const start = starts[i]!;
        if (page.nextOffset <= start) {
          throw new SeekError('broken', `district ${d}: the log stopped at ${start}, before ${end}`);
        }
        if (size === 0) size = this.stats.pageSize = page.nextOffset - start;
        for (let o = start; o < Math.min(page.nextOffset, end); o++) answered.add(o);
        for (const r of page.records) {
          const record = this.decode(d, r);
          if (remember) this.keep(d, r.offset, record);
          got.set(r.offset, record);
        }
      });
    }
    const out: TickRecord[] = [];
    for (let o = from; o < end; o++) {
      const record = got.get(o) ?? cache.get(o)?.record;
      if (!record) {
        if (answered.has(o)) continue;
        throw new SeekError('broken', `district ${d}: offset ${o} was not read`);
      }
      if (!got.has(o)) this.stats.hits++;
      out.push(record);
      offsets?.push(o);
    }
    return out;
  }
}

/** The first tick a fold can start from in a log whose oldest record is `first`: a keyframe, so an hour boundary. */
function seekable(first: TickRecord): number {
  return first.keyframe ? first.tick : Math.ceil(first.tick / TICKS_PER_HOUR) * TICKS_PER_HOUR;
}

/** How far a record is from a key, for choosing what to estimate from; another epoch is further than any tick. */
function distance(r: TickRecord, epoch: number, tick: number): number {
  return r.epoch !== epoch ? Number.MAX_SAFE_INTEGER : Math.abs(r.tick - tick);
}

function trim<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) map.delete(map.keys().next().value!);
}

/**
 * Apply a seek to a state with nothing in it. Each district starts at a keyframe, which makes the state of its lots
 * whole, and the records after it are the next ticks. Throws when a district did not end at the tick the seek
 * found, so a short fold is never shown.
 */
export function fold(state: CityState, seek: SeekResult): void {
  for (const { records } of seek.districts) state.foresee(records);
  for (const { records } of seek.districts) for (const r of records) state.apply(r, true);
  state.settle(seek.tick);
  for (const { before } of seek.districts) state.recover(before);
  state.ticks.forEach((tick, d) => {
    if (tick !== seek.tick) throw new SeekError('broken', `district ${d} folded to tick ${tick}, not ${seek.tick}`);
  });
}

/**
 * Whether `next` continues `prev`: every district's records begin with the ones `prev` has, so a state folded to `prev`
 * reaches `next` by taking only the records after them.
 */
export function continues(prev: SeekResult, next: SeekResult): boolean {
  if (prev.districts.length !== next.districts.length || next.tick < prev.tick) return false;
  return prev.districts.every(({ records }, d) => {
    const after = next.districts[d]!.records;
    const same = (a: TickRecord | undefined, b: TickRecord | undefined) =>
      !!a && !!b && a.epoch === b.epoch && a.tick === b.tick && !!a.keyframe === !!b.keyframe;
    return (
      records.length > 0 &&
      after.length >= records.length &&
      same(records[0], after[0]) &&
      same(records.at(-1), after[records.length - 1])
    );
  });
}

/** Take the records of `next` past those of `prev` onto a state folded to `prev`; see {@link continues}. */
export function foldMore(state: CityState, prev: SeekResult, next: SeekResult): void {
  next.districts.forEach(({ records }, d) => state.foresee(records.slice(prev.districts[d]!.records.length)));
  next.districts.forEach(({ records }, d) => {
    for (const r of records.slice(prev.districts[d]!.records.length)) state.apply(r, true);
  });
  // `prev` may be a cached keyframe, which reads nothing before itself; `next` knows when a building near it began.
  state.settle(next.tick);
  for (const { before } of next.districts) state.recover(before);
  state.ticks.forEach((tick, d) => {
    if (tick !== next.tick) throw new SeekError('broken', `district ${d} folded to tick ${tick}, not ${next.tick}`);
  });
}

/**
 * Move a state folded to `prev` on to `next` when `next` continues it. False when it does not, or when taking the
 * records failed partway, which leaves the state half advanced: the caller must drop it and fold `next` afresh.
 */
export function tryFoldMore(state: CityState, prev: SeekResult, next: SeekResult): boolean {
  if (!continues(prev, next)) return false;
  try {
    foldMore(state, prev, next);
    return true;
  } catch {
    return false;
  }
}

/** Aborts `child` when `parent` does; the returned function ends the link. */
function link(parent: AbortSignal | undefined, child: AbortController): () => void {
  if (!parent) return () => {};
  if (parent.aborted) {
    child.abort(parent.reason);
    return () => {};
  }
  const stop = () => child.abort(parent.reason);
  parent.addEventListener('abort', stop, { once: true });
  return () => parent.removeEventListener('abort', stop);
}
