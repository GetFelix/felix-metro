import { describe, expect, it, vi } from 'vitest';
import { CityState, type Journey, type TickEvent, type TickRecord, type Trips } from './city';
import { GatewayError, type Page, type StateValue } from './gateway';
import type { City } from './layout';

// The wasm decoder is not what is tested here: records travel as JSON text, as live.test.ts has them.
vi.mock('./core/felix_metro_core.js', () => ({
  decodeRecord: (bytes: Uint8Array) => new TextDecoder().decode(bytes),
}));
vi.mock('./auth', () => ({ signIn: async () => 'token' }));
const { Seeker, SeekError, fold, foldMore, continues, tryFoldMore } = await import('./seek');
type SeekResult = import('./seek').SeekResult;

const city = { lots: [] } as unknown as City;
const trips: Trips = { trip: () => undefined };
const PAGE = 64;

/** A log entry: a tick of epoch 1, or `[epoch, tick]`. */
type Entry = number | [number, number] | null;

/**
 * A history as the gateway answers it: ranged reads of at most PAGE records, `trimmed` before the oldest offset, the
 * newest keyframe under `state_get` for the key a district's records are routed by. Entries are listed per offset so a log
 * with holes, repeats and restarts can be written. A `null` entry is an offset that holds no record.
 */
class FakeHistory {
  reads: [number, number, number][] = [];
  oldest = 0;
  logs: TickRecord[][];
  /** Called as each read starts, to move retention or hold the answer. */
  onRead: ((shard: number, from: number, end: number) => void) | null = null;
  /** Reads wait for this before answering. */
  gate: Promise<void> | null = null;
  aborted = 0;
  private flying = new Set<string>();
  /** Identical reads that were in flight together. */
  twins = 0;
  /** Reads past the last record fail, as the gateway's do, instead of answering empty. */
  pastEndIsAnError = true;
  /** What `state_get` says the log length is, when ahead of what reads show. */
  asOfExtra = 0;
  /** The most reads in flight together for one shard. */
  widest = 0;
  private open = new Map<number, number>();
  constructor(districts: number, entries: Entry[] | ((d: number) => Entry[]), keyframeEvery = 240) {
    this.logs = Array.from({ length: districts }, (_, d) => {
      let keyframe = 0;
      return (typeof entries === 'function' ? entries(d) : entries).map((entry, offset) => {
        if (entry === null) return null as unknown as TickRecord;
        const [epoch, tick] = typeof entry === 'number' ? [1, entry] : entry;
        const isKeyframe = tick % keyframeEvery === 0;
        if (isKeyframe) keyframe = offset;
        return {
          kind: 'tick' as const,
          epoch,
          district: d,
          tick,
          speed: 4,
          keyframeOffset: keyframe,
          wallUs: 1_000_000 * tick,
          // Lot 5 stands from the second hour's keyframe on; lot 7 is built by an event at tick 250 and in every keyframe after.
          keyframe: isKeyframe
            ? {
                buildings: [...(tick >= 240 ? [[5, 1, 0]] : []), ...(tick > 250 ? [[7, 2, 0]] : [])] as [
                  number,
                  number,
                  number,
                ][],
              }
            : null,
          events: tick === 250 ? [{ type: 'built' as const, lot: 7, kind: 2, rotation: 0 }] : [],
        };
      });
    });
  }
  async read(_stream: string, shard: number, from: number, end?: number, signal?: AbortSignal): Promise<Page> {
    this.reads.push([shard, from, end ?? -1]);
    const key = `${shard}:${from}:${end}`;
    if (this.flying.has(key)) this.twins++;
    this.flying.add(key);
    const n = (this.open.get(shard) ?? 0) + 1;
    this.open.set(shard, n);
    this.widest = Math.max(this.widest, n);
    try {
      this.onRead?.(shard, from, end ?? -1);
      await Promise.resolve();
      if (this.gate) {
        await Promise.race([
          this.gate,
          new Promise((_, no) =>
            signal?.addEventListener('abort', () => {
              this.aborted++;
              no(signal.reason);
            }),
          ),
        ]);
      }
      if (from < this.oldest) throw new GatewayError('trimmed', 'gone', this.oldest);
      if (this.pastEndIsAnError && from >= this.logs[shard]!.length) {
        throw new GatewayError(
          'read_failed',
          `offset ${from} is past the end of the stream; tail is ${this.logs[shard]!.length - 1}`,
        );
      }
      const log = this.logs[shard]!;
      // A page is capped in records, not in the offsets it passes over.
      const stop = Math.min(end ?? log.length, log.length);
      const records = [];
      let next = from;
      for (; next < stop && records.length < PAGE; next++)
        if (log[next]) records.push({ offset: next, payload: new TextEncoder().encode(JSON.stringify(log[next])) });
      return { records, nextOffset: next };
    } finally {
      this.open.set(shard, this.open.get(shard)! - 1);
      this.flying.delete(key);
    }
  }
  /** Answers for the `keyframe` key of the shard asked; any other key holds nothing. */
  async stateGet(_stream: string, key: string, shard: number): Promise<StateValue> {
    if (key !== 'keyframe') return { payload: null, version: null, asOf: 0 };
    const log = this.logs[shard]!;
    const at = log.map((r) => !!r?.keyframe).lastIndexOf(true);
    const payload = new Uint8Array(8);
    new DataView(payload.buffer).setBigUint64(0, BigInt(at), true);
    return { payload, version: null, asOf: log.length + this.asOfExtra };
  }
}

const ticks = (n: number) => Array.from({ length: n }, (_, i) => i);
const seeker = (h: FakeHistory, districts = 2) => new Seeker(h as never, districts);
const folded = async (s: InstanceType<typeof Seeker>, tick: number, districts = 2) => {
  const state = new CityState(city, trips, districts);
  fold(state, await s.seek(tick));
  return state;
};

describe('a fold of roads and replans across districts', () => {
  const lots = { lots: [0, 1].map((id) => ({ id, district: id })) } as unknown as City;
  const record = (district: number, tick: number, events: TickEvent[] = []): TickRecord => ({
    kind: 'tick',
    epoch: 1,
    district,
    tick,
    speed: 4,
    keyframeOffset: 0,
    wallUs: 0,
    keyframe: tick === 240 ? { buildings: [], roads: [], residents: [] } : null,
    events,
  });
  const journey = (arrive: number): Journey => ({ arrive: () => arrive, positionAt() {}, lots() {}, free() {} });
  /** Core, with a trip on segment 104 placed only once core has that road. */
  const metro = () => {
    let roads = new Uint32Array(0);
    return {
      trip: (_r: number, _v: number, depart: number, route: Uint32Array) =>
        route[0] === 104 && roads[0] !== 104 ? undefined : journey(depart + 30),
      replan: (_r: number, _v: number, depart: number) => journey(depart + 50),
      setRoads: (r: Uint32Array) => void (roads = r),
    } satisfies Trips;
  };
  const result = (zero: TickRecord[], one: TickRecord[]): SeekResult => ({
    tick: zero.at(-1)!.tick,
    requested: zero.at(-1)!.tick,
    exact: true,
    districts: [zero, one].map((records) => ({ records, offset: 0, before: [] })),
  });
  /** Each district's records from the keyframe at 240 to `to`, with `events` at the ticks given. */
  const district = (d: number, to: number, events: Record<number, TickEvent[]>) =>
    Array.from({ length: to - 239 }, (_, i) => record(d, 240 + i, events[240 + i] ?? []));

  it('places a trip on a road of a district folded after it', () => {
    const road: TickEvent = { type: 'roadwork', segment: 104, change: 2, a: 6, b: 7 };
    const trip: TickEvent = { type: 'trip', resident: 1, vehicle: 1, depart: 250, route: [[104, 100]] };
    const state = new CityState(lots, metro(), 2);
    fold(state, result(district(0, 260, { 250: [trip] }), district(1, 260, { 245: [road] })));
    expect(state.unplaced).toBe(0);
    expect(state.voyages.get(1)?.depart).toBe(250);
    expect([...state.builtRoads()]).toEqual([104, 6, 7, 0]);
  });

  it('keeps a replan over the trip it took over when the trip is folded after it', () => {
    const trip: TickEvent = { type: 'trip', resident: 1, vehicle: 1, depart: 250, route: [[3, 100]] };
    const replan: TickEvent = { type: 'replan', resident: 1, vehicle: 1, node: 12, route: [[3, 100]] };
    const state = new CityState(lots, metro(), 2);
    fold(state, result(district(0, 260, { 255: [replan] }), district(1, 260, { 250: [trip] })));
    expect([...state.active()].map((v) => [v.depart, v.journey.arrive()])).toEqual([[255, 305]]);
    expect(state.onRoad(260).cars).toBe(1);
    expect(state.onRoad(300).cars).toBe(1);
    expect(state.unplaced).toBe(0);
  });

  it('keeps the next trip over a replan of the one before when the replan is folded after it', () => {
    const next: TickEvent = { type: 'trip', resident: 1, vehicle: 1, depart: 258, route: [[3, 100]] };
    const replan: TickEvent = { type: 'replan', resident: 1, vehicle: 1, node: 12, route: [[3, 100]] };
    const state = new CityState(lots, metro(), 2);
    fold(state, result(district(0, 260, { 258: [next] }), district(1, 260, { 250: [replan] })));
    expect([...state.active()].map((v) => v.depart)).toEqual([258]);
  });
});

describe('seek into a construction window', () => {
  /** Lot 9 went up at tick 238, two ticks before hour one's keyframe, which lists it finished. */
  const history = () => {
    const h = new FakeHistory(1, ticks(1000));
    h.logs[0]![238]!.events = [{ type: 'built', lot: 9, kind: 4, rotation: 0 }];
    h.logs[0]![240]!.keyframe!.buildings.push([9, 4, 0]);
    return h;
  };
  const lots = { lots: Array.from({ length: 10 }, (_, id) => ({ id, district: 0 })) } as unknown as City;
  const at = async (h: FakeHistory, tick: number) => {
    const state = new CityState(lots, trips, 1);
    fold(state, await seeker(h, 1).seek(tick));
    return state;
  };

  it('finds when the building began from the records before the keyframe', async () => {
    const state = await at(history(), 242);
    expect(state.rising.get(9)).toEqual({ kind: 4, rotation: 0, tick: 238 });
  });

  it('does not offer a cached keyframe for a tick whose window may reach before it', async () => {
    const s = seeker(history(), 1);
    await s.seek(250);
    expect(s.cachedKeyframe(240)).toBeNull();
    expect(s.cachedKeyframe(247)).toBeNull();
    expect(s.cachedKeyframe(248)?.tick).toBe(240);
  });

  it('finds the start when a result folded from a bare keyframe is continued by one that read before it', async () => {
    const s = seeker(history(), 1);
    const full = await s.seek(242);
    const bare = { ...full, districts: full.districts.map((d) => ({ ...d, before: [] })) };
    const next = await s.seek(243);
    const state = new CityState(lots, trips, 1);
    fold(state, bare);
    expect(state.rising.size).toBe(0);
    expect(tryFoldMore(state, bare, next)).toBe(true);
    expect(state.rising.get(9)).toEqual({ kind: 4, rotation: 0, tick: 238 });
  });

  it('reads nothing before the keyframe for a tick past the window', async () => {
    const h = history();
    const state = await at(h, 248);
    expect(state.rising.size).toBe(0);
    expect(h.reads.some(([, from, end]) => end > from + 1 && from < 240)).toBe(false);
  });
});

describe('seek', () => {
  it('reads each district from its keyframe to the tick, and nothing else after it', async () => {
    const h = new FakeHistory(2, ticks(1000));
    const state = await folded(seeker(h), 700);
    expect(state.ticks).toEqual([700, 700]);
    // Hour two's keyframe is at tick 480; both buildings are in it.
    expect(state.built.get(5)).toEqual({ kind: 1, rotation: 0 });
    expect(state.built.get(7)).toEqual({ kind: 2, rotation: 0 });
    // The range reads are the keyframe's 480 up to 700 inclusive, in pages, and none reaches past the tick.
    const ranges = h.reads.filter(([, from, end]) => end > from + 1);
    for (const d of [0, 1]) {
      const mine = ranges.filter(([shard]) => shard === d);
      // The range starts at the keyframe itself.
      expect(Math.min(...mine.map(([, from]) => from))).toBe(480);
      expect(Math.max(...mine.map(([, , end]) => end))).toBe(701);
    }
  });

  it('reads the pages of a range together once the first has said how big a page is', async () => {
    const h = new FakeHistory(1, ticks(2000));
    const state = await folded(seeker(h, 1), 1190, 1);
    expect(state.ticks).toEqual([1190]);
    // 230 records from the keyframe at 960 are four pages of 64: one first, then three at once.
    expect(h.widest).toBeGreaterThanOrEqual(3);
    const pages = h.reads.filter(([, from, end]) => end > from + 1);
    expect(pages.length).toBeLessThanOrEqual(4);
  });

  it('finds the record in a couple of reads however far the tick is from the newest keyframe', async () => {
    const h = new FakeHistory(1, ticks(5000));
    const s = seeker(h, 1);
    await s.seek(1234);
    const probes = h.reads.filter(([, from, end]) => end === from + 1);
    // The pointer's keyframe, its record, the target and the keyframe it names.
    expect(probes.length).toBeLessThanOrEqual(5);
  });

  it('seeks the same hour again from the cache', async () => {
    const h = new FakeHistory(2, ticks(1000));
    const s = seeker(h);
    await s.seek(500);
    const reads = h.reads.length;
    const state = await folded(s, 530);
    expect(state.ticks).toEqual([530, 530]);
    // Per district: the state read's checks of the log's end, the tick itself and the 30 records past the cached ones.
    // None of the keyframe's hour again.
    expect(h.reads.length - reads).toBeLessThanOrEqual(2 * 4);
    expect(s.stats.hits).toBeGreaterThan(0);
  });

  describe('reading ahead', () => {
    const ranges = (h: FakeHistory) => h.reads.filter(([, from, end]) => end > from + 1).length;

    it('does not cancel a seek running', async () => {
      const s = seeker(new FakeHistory(2, ticks(1000)));
      const seek = s.seek(500);
      const ahead = s.peek(300);
      await expect(ahead).resolves.toMatchObject({ tick: 300 });
      await expect(seek).resolves.toMatchObject({ tick: 500 });
    });

    it('is not cancelled by a newer seek', async () => {
      const h = new FakeHistory(2, ticks(1000));
      const s = seeker(h);
      let open = () => {};
      h.gate = new Promise<void>((r) => (open = r));
      const ahead = s.peek(300);
      const seek = s.seek(700);
      open();
      await expect(ahead).resolves.toMatchObject({ tick: 300 });
      await expect(seek).resolves.toMatchObject({ tick: 700 });
    });

    it('leaves what it read cached, so the seek that follows reads no range', async () => {
      const h = new FakeHistory(2, ticks(1000));
      const s = seeker(h);
      await s.prefetch(479);
      const read = ranges(h);
      expect(read).toBeGreaterThan(0);
      expect((await s.seek(479)).tick).toBe(479);
      expect(ranges(h)).toBe(read);
    });

    it('keeps the hour on screen and the two beside it', async () => {
      const h = new FakeHistory(2, ticks(1000));
      const s = seeker(h);
      for (const tick of [479, 719, 959]) await s.prefetch(tick);
      const read = ranges(h);
      await s.seek(479);
      expect(ranges(h)).toBe(read);
    });

    it('drops a failure, since nothing waits on it', async () => {
      const h = new FakeHistory(2, ticks(500));
      await expect(seeker(h).prefetch(5000)).resolves.toBeUndefined();
    });

    it('stops when its signal does', async () => {
      const h = new FakeHistory(2, ticks(1000));
      const s = seeker(h);
      const stop = new AbortController();
      stop.abort();
      await s.prefetch(479, stop.signal);
      expect(ranges(h)).toBe(0);
    });
  });

  it('asks for the newest record once for seeks close together', async () => {
    const h = new FakeHistory(2, ticks(1000));
    const s = seeker(h);
    const asked = vi.spyOn(h, 'stateGet');
    await s.seek(500);
    const first = asked.mock.calls.length;
    expect(first).toBeGreaterThan(0);
    await s.seek(600);
    await s.seek(450);
    expect(asked.mock.calls.length).toBe(first);
  });

  it('asks again for a tick past the cached newest before calling it the future', async () => {
    const h = new FakeHistory(2, ticks(1000));
    const s = seeker(h);
    await s.seek(900);
    h.logs = new FakeHistory(2, ticks(1100)).logs;
    expect((await s.seek(1050)).tick).toBe(1050);
  });

  it('holds the keyframe of an hour it has seeked into, to draw at once', async () => {
    const s = seeker(new FakeHistory(2, ticks(1000)));
    expect(s.cachedKeyframe(300)).toBeNull();
    await s.seek(300);
    const kf = s.cachedKeyframe(400)!;
    expect(kf.tick).toBe(240);
    expect(kf.exact).toBe(false);
    expect(kf.districts.every((d) => d.records.length === 1 && d.records[0]!.keyframe)).toBe(true);
    const state = new CityState(city, trips, 2);
    fold(state, kf);
    expect(state.ticks).toEqual([240, 240]);
    expect(state.built.get(5)).toEqual({ kind: 1, rotation: 0 });
    expect(s.cachedKeyframe(100)).toBeNull();
  });

  it('a seek ahead in the same hour folds only the records after the last one', async () => {
    const s = seeker(new FakeHistory(2, ticks(1000)));
    const state = new CityState(city, trips, 2);
    const a = await s.seek(260);
    fold(state, a);
    const b = await s.seek(400);
    expect(continues(a, b)).toBe(true);
    const taken: number[] = [];
    state.onRecord = (_d, t) => taken.push(t);
    foldMore(state, a, b);
    expect(state.ticks).toEqual([400, 400]);
    // Only the 140 ticks past 260 in each district, not the 160 from the keyframe.
    expect(taken.length).toBe(2 * 140);
    expect(Math.min(...taken)).toBe(261);
    const straight = new CityState(city, trips, 2);
    fold(straight, b);
    expect([...state.built]).toEqual([...straight.built]);
  });

  it('a fold that fails partway is reported, not thrown, so the half advanced state can be dropped', async () => {
    const s = seeker(new FakeHistory(2, ticks(1000)));
    const state = new CityState(city, trips, 2);
    const a = await s.seek(260);
    fold(state, a);
    const b = await s.seek(400);
    // The records take the state to 400 but the result claims 401, so the check at the end throws.
    const bad = { ...b, tick: 401 };
    expect(() => foldMore(state, a, bad)).toThrow(SeekError);
    const again = new CityState(city, trips, 2);
    fold(again, a);
    expect(tryFoldMore(again, a, bad)).toBe(false);
    expect(tryFoldMore(new CityState(city, trips, 2), a, await s.seek(200))).toBe(false);
    const fine = new CityState(city, trips, 2);
    fold(fine, a);
    expect(tryFoldMore(fine, a, b)).toBe(true);
    expect(fine.ticks).toEqual([400, 400]);
  });

  it('a cached keyframe is the one of a single epoch across every district', async () => {
    // District 0 is still in epoch 1; district 1 restarted into epoch 2 from the start.
    const s = seeker(new FakeHistory(2, (d) => ticks(600).map((t): Entry => [d === 0 ? 1 : 2, t])));
    await s.seek(300);
    expect(s.cachedKeyframe(300)).toBeNull();
  });

  it('a move back, or into another hour, is not a continuation', async () => {
    const s = seeker(new FakeHistory(2, ticks(1000)));
    const a = await s.seek(300);
    expect(continues(a, await s.seek(260))).toBe(false);
    expect(continues(a, await s.seek(500))).toBe(false);
    expect(continues(await s.seek(500), await s.seek(520))).toBe(true);
  });

  it('a backward move refolds from the keyframe and matches a straight fold', async () => {
    const h = new FakeHistory(2, ticks(1000));
    const s = seeker(h);
    const later = await folded(s, 900);
    expect(later.built.has(7)).toBe(true);
    // Tick 300 is between the keyframe at 240 and the next: lot 7 comes from the event, not a keyframe.
    expect((await folded(s, 300)).built.has(7)).toBe(true);
    const back = await folded(s, 245);
    expect(back.ticks).toEqual([245, 245]);
    expect(back.built.has(7)).toBe(false);
    expect(back.built.get(5)).toEqual({ kind: 1, rotation: 0 });
    const fresh = await folded(seeker(new FakeHistory(2, ticks(1000))), 245);
    expect([...back.built]).toEqual([...fresh.built]);
  });

  it('applies each record of a district once', async () => {
    const h = new FakeHistory(1, ticks(600));
    const state = new CityState(city, trips, 1);
    const seen: string[] = [];
    state.onRecord = (d, t, r) => seen.push(`${d}:${t}:${r}`);
    const records = await seeker(h, 1).seek(300);
    fold(state, records);
    fold(state, records);
    expect(seen.filter((x) => x.endsWith(':applied'))).toHaveLength(61);
    expect(seen.filter((x) => x.endsWith(':seen'))).toHaveLength(61);
    expect(seen.some((x) => x.endsWith(':gap'))).toBe(false);
  });

  it('finds a tick in a log whose offsets are not a tick apiece, and shows the nearest earlier one for a missing tick', async () => {
    // Ticks 100 to 199 were never written; the keyframe at offset 0 covers what follows.
    const h = new FakeHistory(1, [...ticks(100), ...Array.from({ length: 300 }, (_, i) => 200 + i)]);
    const s = seeker(h, 1);
    const state = await folded(s, 450, 1);
    expect(state.ticks).toEqual([450]);
    const missing = await s.seek(150);
    expect(missing).toMatchObject({ tick: 99, requested: 150, exact: false });
    const shown = new CityState(city, trips, 1);
    fold(shown, missing);
    expect(shown.ticks).toEqual([99]);
  });

  it('reads a log that starts past offset 0 and has offsets holding no record', async () => {
    // As a Raft log does: its first offsets hold no record, and a leader change leaves more of them later.
    const h = new FakeHistory(2, [null, null, ...ticks(300), null, null, ...ticks(600).slice(300)]);
    const s = seeker(h);
    expect(await s.retained()).toEqual({ oldest: 0, newest: 599 });
    for (const t of [7, 299, 300, 301, 599]) expect((await folded(s, t)).ticks).toEqual([t, t]);
    const seen: number[] = [];
    await seeker(h).scan(200, 400, (r) => {
      if (r.district === 0) seen.push(r.tick);
    });
    expect(seen).toEqual(ticks(400).slice(200));
  });

  it('settles every district on the nearest earlier tick when only one of them lacks the tick', async () => {
    const h = new FakeHistory(2, (d) => ticks(600).filter((t) => !(d === 1 && t === 300)));
    const s = seeker(h);
    const result = await s.seek(300);
    expect(result).toMatchObject({ tick: 299, exact: false });
    const state = new CityState(city, trips, 2);
    fold(state, result);
    expect(state.ticks).toEqual([299, 299]);
  });

  it('tells a tick that has not happened from one the log skipped', async () => {
    const h = new FakeHistory(2, ticks(500));
    await expect(seeker(h).seek(900)).rejects.toMatchObject({ reason: 'future', nearest: 499 });
    await expect(seeker(h).seek(500)).rejects.toMatchObject({ reason: 'future', nearest: 499 });
    expect(await seeker(h).seek(499)).toMatchObject({ tick: 499, exact: true });
  });

  it('shows the newest tick every district has for a tick past it', async () => {
    const h = new FakeHistory(2, ticks(500));
    expect(await seeker(h).seekOrNewest(900)).toMatchObject({ tick: 499, requested: 499, exact: true });
    expect(await seeker(h).seekOrNewest(300)).toMatchObject({ tick: 300 });
  });

  it('starts at the oldest keyframe left once retention has trimmed the older ones', async () => {
    const h = new FakeHistory(2, ticks(1000));
    h.oldest = 300;
    const s = seeker(h);
    // The first record left is tick 300, so the first tick a fold can start from is the keyframe at 480.
    expect(await s.retained()).toEqual({ oldest: 480, newest: 999 });
    const state = await folded(s, 500);
    expect(state.ticks).toEqual([500, 500]);
    await expect(s.seek(400)).rejects.toMatchObject({ reason: 'unretained', nearest: 480 });
    await expect(s.seek(100)).rejects.toBeInstanceOf(SeekError);
  });

  it('reports the retained range as the newest every district has and the oldest any has left', async () => {
    const h = new FakeHistory(2, (d) => ticks(d === 1 ? 700 : 900));
    expect(await seeker(h).retained()).toEqual({ oldest: 0, newest: 699 });
  });

  it('follows an epoch change: a newer epoch resumes from an older keyframe', async () => {
    // Epoch 1 ran to 599; epoch 2 resumed from the keyframe at 480 and ran to 799.
    const entries: Entry[] = [
      ...ticks(600).map((t): Entry => [1, t]),
      ...ticks(800)
        .slice(480)
        .map((t): Entry => [2, t]),
    ];
    const h = new FakeHistory(2, entries);
    const s = seeker(h);
    const inNew = await s.seek(500);
    // The tick of epoch 2, not the one epoch 1 had at that tick.
    expect(inNew.districts[0]!.offset).toBe(600 + 20);
    const state = new CityState(city, trips, 2);
    fold(state, inNew);
    expect(state.ticks).toEqual([500, 500]);
    // Before epoch 2 began, only epoch 1 has the tick.
    const before = await s.seek(300);
    expect(before).toMatchObject({ tick: 300, exact: true });
    expect(before.districts[0]!.offset).toBe(300);
    await expect(s.seek(900)).rejects.toMatchObject({ reason: 'future', nearest: 799 });
  });

  it('does not borrow a tick from an older epoch when the newer one skipped it', async () => {
    const entries: Entry[] = [
      ...ticks(600).map((t): Entry => [1, t]),
      ...ticks(800)
        .slice(480)
        .filter((t) => t !== 500)
        .map((t): Entry => [2, t]),
    ];
    const s = seeker(new FakeHistory(2, entries));
    expect(await s.seek(500)).toMatchObject({ tick: 499, exact: false });
    expect(await s.seek(550)).toMatchObject({ tick: 550, exact: true });
  });

  it('bisects across an epoch boundary when the estimate is no use', async () => {
    // Epoch 2 wrote every tick three times, so ticks are far from offsets and the epochs interleave in tick.
    const entries: Entry[] = [
      ...ticks(600).map((t): Entry => [1, t]),
      ...ticks(800)
        .slice(480)
        .flatMap((t): Entry[] => [
          [2, t],
          [2, t],
          [2, t],
        ]),
    ];
    const s = seeker(new FakeHistory(2, entries));
    for (const t of [490, 700, 790]) expect((await folded(s, t)).ticks).toEqual([t, t]);
    expect((await folded(s, 400)).ticks).toEqual([400, 400]);
    // The newest epoch that reaches a tick is the one shown: tick 490 is in epoch 2, which starts at offset 600.
    for (let t = 480; t < 800; t += 7) {
      expect((await seeker(new FakeHistory(2, entries)).seek(t)).districts[0]!.offset).toBeGreaterThanOrEqual(600);
    }
    expect((await s.seek(400)).districts[0]!.offset).toBe(400);
  });

  it('crosses a long run of offsets that hold no record in a few reads', async () => {
    const gap = 20_000;
    const entries = [...ticks(300), ...Array<null>(gap).fill(null), ...ticks(600).slice(300)];
    const h = new FakeHistory(1, entries);
    const s = seeker(h, 1);
    const found = await s['at'](0, 300, new AbortController().signal);
    expect([found?.offset, found?.record.tick]).toEqual([300 + gap, 300]);
    expect(h.reads.length).toBeLessThan(20);
    // And a seek across the run still lands on the tick.
    expect((await s.seek(310)).districts[0]!.offset).toBe(310 + gap);
  });

  it('finds a tick that landed twice, and one repeated while the sim was paused', async () => {
    const dup = ticks(400).flatMap((t) => (t === 250 ? [t, t] : [t]));
    const s = seeker(new FakeHistory(2, dup));
    for (const t of [249, 250, 251, 399]) {
      const state = await folded(s, t);
      expect(state.ticks).toEqual([t, t]);
    }
    expect((await s.seek(251)).districts[0]!.offset).toBe(252);
    // Paused at 300 for 40 records.
    const paused = ticks(600).flatMap((t) => (t === 300 ? Array<number>(40).fill(t) : [t]));
    const p = seeker(new FakeHistory(2, paused));
    for (const t of [299, 300, 301, 590]) expect((await folded(p, t)).ticks).toEqual([t, t]);
  });

  it('finds a tick when every tick is written twice or the log has long holes', async () => {
    const twice = ticks(700).flatMap((t) => [t, t]);
    expect((await folded(seeker(new FakeHistory(2, twice)), 650)).ticks).toEqual([650, 650]);
    const holes = ticks(900).filter((t) => t < 100 || t > 400 || t % 7 === 0);
    const s = seeker(new FakeHistory(2, holes));
    expect(await s.seek(250)).toMatchObject({ tick: 245, exact: false });
    expect(await s.seek(600)).toMatchObject({ tick: 600, exact: true });
  });

  it('retries a range that retention trims, and ends in unretained when the keyframe went with it', async () => {
    const h = new FakeHistory(2, ticks(1000));
    const s = seeker(h);
    await s.seek(500);
    // Between finding tick 700 and reading its records, retention takes everything below tick 600.
    h.onRead = (_shard, from, end) => {
      if (end > from + 1) h.oldest = 600;
    };
    await expect(s.seek(700)).rejects.toMatchObject({ reason: 'unretained', nearest: 720 });
    // What was cached below the new oldest is gone.
    for (const d of [0, 1]) {
      expect([...(s['records'][d] as Map<number, { offset: number }>).values()].every((k) => k.offset >= 600)).toBe(
        true,
      );
    }
    h.onRead = null;
    expect((await folded(s, 800)).ticks).toEqual([800, 800]);
  });

  it("returns each district's offset of the tick, for a subscription to resume after", async () => {
    const h = new FakeHistory(2, (d) => (d === 0 ? ticks(600) : ticks(600).flatMap((t) => [t, t])));
    const result = await seeker(h).seek(400);
    // District 1 wrote every tick twice; it may name either copy.
    expect(result.districts[0]!.offset).toBe(400);
    expect([800, 801]).toContain(result.districts[1]!.offset);
  });

  it('a newer seek cancels the one before it and takes its reads out of the queue', async () => {
    const h = new FakeHistory(2, ticks(1000));
    let open!: () => void;
    h.gate = new Promise<void>((r) => (open = r));
    const s = seeker(h);
    const stale = s.seek(300);
    await new Promise((r) => setTimeout(r, 0));
    const newer = s.seek(600);
    await expect(stale).rejects.toMatchObject({ name: 'AbortError' });
    expect(h.aborted).toBeGreaterThan(0);
    open();
    expect((await newer).tick).toBe(600);
    // An abort signal from the caller stops a seek the same way.
    const stop = new AbortController();
    const third = s.seek(700, { signal: stop.signal });
    stop.abort();
    await expect(third).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('shares identical reads that are in flight together', async () => {
    const h = new FakeHistory(2, ticks(1000));
    let open!: () => void;
    h.gate = new Promise<void>((r) => (open = r));
    const s = seeker(h);
    const both = Promise.all([s.retained(), s.retained()]);
    await new Promise((r) => setTimeout(r, 0));
    open();
    await both;
    expect(h.twins).toBe(0);
    expect(h.reads.length).toBeLessThan(2 * 2 * 4);
  });

  it('a record that does not parse, or belongs to another district, is an error and not the end of the log', async () => {
    const h = new FakeHistory(1, ticks(600));
    const log = h.logs[0]!;
    log[300] = { ...log[300]!, kind: 'other' } as never;
    await expect(seeker(h, 1).seek(400)).rejects.toMatchObject({ reason: 'broken' });
    const g = new FakeHistory(1, ticks(600));
    g.logs[0]![350] = { ...g.logs[0]![350]!, district: 3 };
    await expect(seeker(g, 1).seek(400)).rejects.toMatchObject({ reason: 'broken' });
  });

  it('carries on when the state read is ahead of the log reads can see', async () => {
    const h = new FakeHistory(2, ticks(600));
    h.asOfExtra = 10;
    const s = seeker(h);
    expect((await folded(s, 7)).ticks).toEqual([7, 7]);
    expect(await s.retained()).toEqual({ oldest: 0, newest: 599 });
  });

  it('refuses a fold that did not reach the tick', async () => {
    const result = await seeker(new FakeHistory(2, ticks(600))).seek(500);
    result.districts[1]!.records.pop();
    expect(() => fold(new CityState(city, trips, 2), result)).toThrow(SeekError);
  });

  it('stops the reads the other districts have waiting when one district fails', async () => {
    const h = new FakeHistory(2, ticks(1000));
    // Reads wait on the gate, except district 1's, which fail at once.
    h.gate = new Promise<void>(() => {});
    h.onRead = (shard) => {
      if (shard === 1) throw new GatewayError('read_failed', 'boom');
    };
    const run = seeker(h).seek(300);
    await expect(run).rejects.toMatchObject({ code: 'read_failed' });
    await new Promise((r) => setTimeout(r, 0));
    expect(h.aborted).toBeGreaterThan(0);
  });

  it('leaves no listener on the caller signal after a seek, whether it finished or failed', async () => {
    const stop = new AbortController();
    let live = 0;
    const add = stop.signal.addEventListener.bind(stop.signal);
    const remove = stop.signal.removeEventListener.bind(stop.signal);
    stop.signal.addEventListener = ((...a: Parameters<typeof add>) => (live++, add(...a))) as typeof add;
    stop.signal.removeEventListener = ((...a: Parameters<typeof remove>) => (live--, remove(...a))) as typeof remove;
    const s = seeker(new FakeHistory(2, ticks(1000)));
    await s.seek(300, { signal: stop.signal });
    expect(live).toBe(0);
    await expect(s.seek(5000, { signal: stop.signal })).rejects.toBeInstanceOf(SeekError);
    expect(live).toBe(0);
  });

  describe('sessions', () => {
    const session = (h: FakeHistory) => {
      const s = {
        closed: false,
        reads: 0,
        read: (...a: Parameters<FakeHistory['read']>) => {
          if (s.closed) return Promise.reject(new GatewayError('closed', 'the session was closed'));
          s.reads++;
          return h.read(...a);
        },
        stateGet: (...a: Parameters<FakeHistory['stateGet']>) =>
          s.closed ? Promise.reject(new GatewayError('closed', 'the session was closed')) : h.stateGet(...a),
        close: () => {
          s.closed = true;
        },
      };
      return s;
    };

    it('close() closes every session and refuses a later seek', async () => {
      const h = new FakeHistory(2, ticks(1000));
      const a = session(h);
      const b = session(h);
      const s = new Seeker([a, b], 2);
      await s.seek(300);
      s.close();
      expect([a.closed, b.closed]).toEqual([true, true]);
      await expect(s.seek(300)).rejects.toMatchObject({ code: 'closed' });
    });

    it('drops a session that closed and answers its read on another', async () => {
      const h = new FakeHistory(2, ticks(1000));
      const dead = session(h);
      const live = session(h);
      dead.closed = true;
      const s = new Seeker([dead, live], 2);
      expect((await folded(s, 300)).ticks).toEqual([300, 300]);
      expect(live.reads).toBeGreaterThan(0);
    });

    it('opens its sessions on the first seek, closes them when idle, and opens them again for the next', async () => {
      vi.useFakeTimers();
      try {
        const h = new FakeHistory(2, ticks(1000));
        const opened: ReturnType<typeof session>[] = [];
        const s = new Seeker(async () => {
          opened.push(session(h), session(h));
          return opened.slice(-2);
        }, 2);
        expect(opened).toHaveLength(0);
        await s.seek(300);
        expect(opened).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(29_000);
        expect(opened.some((o) => o.closed)).toBe(false);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(opened.every((o) => o.closed)).toBe(true);
        expect((await s.seek(600)).tick).toBe(600);
        expect(opened).toHaveLength(4);
        expect(opened.slice(2).some((o) => o.closed)).toBe(false);
        s.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it('reopens when every session closed under a seek', async () => {
      const h = new FakeHistory(2, ticks(1000));
      const batches: ReturnType<typeof session>[] = [];
      const s = new Seeker(async () => {
        const one = session(h);
        batches.push(one);
        return [one];
      }, 2);
      await s.seek(300);
      batches[0]!.closed = true;
      expect((await s.seek(700)).tick).toBe(700);
      expect(batches).toHaveLength(2);
      s.close();
    });
  });
});

describe('stored timeline markers', () => {
  const day = (payload: Uint8Array | null, fail?: GatewayError) => ({
    stateGet: vi.fn(async () => {
      if (fail) throw fail;
      return { payload, version: null, asOf: 0 };
    }),
    read: vi.fn(),
  });

  it('answers the bytes the sim stored, and null for a day with none', async () => {
    const bytes = new Uint8Array([5, 0, 0]);
    expect(await new Seeker(day(bytes) as never, 1).markerBytes(0)).toBe(bytes);
    expect(await new Seeker(day(null) as never, 1).markerBytes(0)).toBeNull();
  });

  it('takes an error no retry can change for a day with no markers, and a transient one for a failure', async () => {
    const stuck = new Seeker(day(null, new GatewayError('state_shard', 'asked for shard 0')) as never, 1);
    expect(await stuck.markerBytes(0)).toBeNull();
    const slow = new Seeker(day(null, new GatewayError('unavailable', 'try again')) as never, 1);
    await expect(slow.markerBytes(0)).rejects.toThrow('try again');
  });

  it('asks the key of the day on district 0, and fails when the read does', async () => {
    const h = day(null, new GatewayError('timeout', 'no answer'));
    const s = new Seeker(h as never, 1);
    await expect(s.markerBytes(3)).rejects.toThrow('no answer');
    expect(h.stateGet).toHaveBeenCalledWith('events', 'markers.3', 0);
  });
});

describe('scan', () => {
  const collect = async (s: InstanceType<typeof Seeker>, from: number, to: number) => {
    const seen: [number, number][] = [];
    await s.scan(from, to, (r) => seen.push([r.district, r.tick]));
    return seen;
  };
  const ofDistrict = (seen: [number, number][], d: number) => seen.filter(([x]) => x === d).map(([, t]) => t);

  it('hands over every record of every district from the first tick up to, not including, the last', async () => {
    const h = new FakeHistory(2, ticks(2000));
    const seen = await collect(seeker(h), 300, 1100);
    for (const d of [0, 1]) expect(ofDistrict(seen, d)).toEqual(Array.from({ length: 800 }, (_, i) => 300 + i));
  });

  it('ends at the newest tick when asked for more than there is', async () => {
    const h = new FakeHistory(2, ticks(500));
    const seen = await collect(seeker(h), 400, 5000);
    expect(ofDistrict(seen, 1)).toEqual(Array.from({ length: 100 }, (_, i) => 400 + i));
    expect(await collect(seeker(h), 700, 900)).toEqual([]);
  });

  it('starts at the oldest record left when retention has taken the start of the range', async () => {
    const h = new FakeHistory(2, ticks(1000));
    h.oldest = 300;
    const seen = await collect(seeker(h), 100, 400);
    expect(ofDistrict(seen, 0)).toEqual(Array.from({ length: 100 }, (_, i) => 300 + i));
  });

  it('keeps nothing it read, so a day of records does not push out what scrubbing has cached', async () => {
    const h = new FakeHistory(2, ticks(2000));
    const s = seeker(h);
    await s.seek(700);
    const cached = s['records'].map((m: Map<number, unknown>) => m.size);
    await collect(s, 0, 2000);
    // The few probes that find the ends of the range are cached like any; the thousands of records between are not.
    s['records'].forEach((m: Map<number, unknown>, d: number) => expect(m.size - cached[d]!).toBeLessThan(8));
    const reads = h.reads.length;
    await s.seek(700);
    expect(h.reads.length).toBe(reads);
  });

  it('reads again from what is left when retention moves up under it', async () => {
    const h = new FakeHistory(2, ticks(1000));
    const s = seeker(h);
    await s.retained();
    let moved = false;
    h.onRead = (_shard, from, end) => {
      if (!moved && end > from + 1) {
        moved = true;
        h.oldest = 200;
      }
    };
    const seen = await collect(s, 100, 600);
    expect(moved).toBe(true);
    expect(ofDistrict(seen, 0).at(-1)).toBe(599);
    expect(new Set(ofDistrict(seen, 1)).size).toBe(ofDistrict(seen, 1).length);
  });

  it('stops the reads the other districts have waiting when one district fails', async () => {
    const h = new FakeHistory(2, ticks(1000));
    const s = seeker(h);
    await s.retained();
    // The probes that find the ends of the range answer; then district 0's range reads wait and district 1's fail.
    h.onRead = (shard, from, end) => {
      if (end <= from + 1) return;
      if (shard === 1) throw new GatewayError('read_failed', 'boom');
      h.gate = new Promise<void>(() => {});
    };
    await expect(s.scan(0, 1000, () => {})).rejects.toMatchObject({ code: 'read_failed' });
    await new Promise((r) => setTimeout(r, 0));
    expect(h.aborted).toBeGreaterThan(0);
  });

  it('stops when the caller aborts', async () => {
    const h = new FakeHistory(2, ticks(2000));
    const stop = new AbortController();
    stop.abort();
    await expect(seeker(h).scan(0, 2000, () => {}, { signal: stop.signal })).rejects.toBeDefined();
  });
});
