# Felix Metro design

A city simulator that runs in the browser in 3D, whose entire backend is
[Felix](https://github.com/GetFelix/felix). Low-poly buildings, roads, cars and
people go about a day that runs about 24 minutes. Everything that happens is
written to durable Felix streams, and the headline feature comes from that: drag
the timeline back and the city goes back with it. The sun runs backwards, cars
reverse along their routes, buildings come down. Let go and the city plays
forward from that moment and catches up to live with no gap.

[felix-arena](https://github.com/GetFelix/felix-arena) shows a log being the
live feed and the replay at once, over five-minute matches. Felix Metro shows
the same thing over a long history, where seeking matters more than following:
"show me 08:15 three days ago" has to be quick, and the log has to stay small
enough to keep days of it.

**In scope**

- One procedurally generated city per name, from a seed: a road grid, zoned districts, buildings, residents and their cars
- Residents with daily schedules (home, commute, work, errands, home) driving and walking on the road graph
- Live view in 3D with a tilted, orbitable camera, a day/night cycle and a tilt-shift miniature look
- A timeline to scrub back to any moment the log still holds, with markers for notable events
- Following one resident or car through their day
- Building: placing and removing roads, zones and buildings as commands the simulation applies
- Branching: forking the city at a past moment into a new timeline and comparing the two

**Out of scope**

- Economy depth beyond what [game.md](game.md) proposes. The city has a budget, not a finance model
- Utilities, disasters, public transport networks beyond what a milestone names
- Accurate traffic modelling. Congestion is simple and plausible, not a research model
- Anything that needs a second datastore. If a feature cannot be expressed in streams, stream state, caches and counters, it is out

## What it has to demonstrate

1. **Rewind to any moment, quickly.** From any position on the timeline, the city is drawn at that moment in under a second.
2. **Rewind, then follow live with no gap.** Playing forward from the past joins live delivery without a missing or repeated event.
3. **A small log.** At 4 ticks a second, a city of 20,000 residents writes about 5.2 KB/s averaged over a day and 9.99 KB/s in the busiest minute of the rush, so a week of history is about 3 GB on one broker. These are extrapolated from measured cities of 522 and 5,568 residents; see the "Log size" section.
4. **One authority that survives a restart.** The simulation is fenced at the broker, and a replacement picks up from the log where the last one stopped.
5. **Forks are cheap.** A branch starts as a copy of the parent's history up to the fork tick and owes it nothing after that.

## Architecture

```mermaid
flowchart LR
    V1["Viewer browser<br/>render + interpolate"] --> GW["felix-gateway<br/>WebSocket to QUIC"]
    V2["Builder browser"] --> GW
    GW -->|QUIC| BR["Felix brokers<br/>district logs, commands"]
    GW -->|token exchange| CP["Control plane<br/>OIDC + metadata"]
    SIM["Simulation<br/>authority per city"] -->|QUIC| BR
```

| Component     | Language                                                   | Holds state?                     | Responsibility                                                           |
| ------------- | ---------------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------ |
| Client        | TypeScript, Three.js, `core` as WebAssembly                | A view of the city at one moment | Render, interpolate motion along routes, seek, timeline                  |
| Gateway       | [felix-gateway](https://github.com/GetFelix/felix-gateway) | No                               | Browser transport, token narrowing to one city, sender stamp on commands |
| Simulation    | Rust, `core` + `felix-client`                              | Yes, recoverable from the log    | Step every district of a city in lockstep, commit each tick              |
| Brokers       | Felix                                                      | Yes, authoritative               | District logs, keyframe pointers, command stream                         |
| Control plane | Felix                                                      | Yes, metadata                    | Token exchange, city registration, RBAC                                  |

### Shared rules in `core`

City generation from a seed, the road graph, schedules, routing, the record
encoding and route interpolation live in one Rust crate with no I/O. The sim
links it natively and the browser loads it as WebAssembly. The browser does not
simulate; it uses `core` to decode records, rebuild the road graph from the
seed and keyframes, and move a car along its route between events. Integer
arithmetic throughout, as in felix-arena, so the two builds agree exactly.

### City layout

`City::generate(seed, districts_per_side)` builds the same city on every platform from integer arithmetic. Every random choice is a stateless hash of the seed, a stage and the place it is made, so a small change stays local and nothing depends on the order things are drawn. The city is `12 * d + 1` tiles across, the road along each far edge included. Districts are 12 by 12 tiles and only shard the city; roads and blocks ignore them.

- **Arterials** cross the whole city at hashed spacing of 7 to 12 tiles. Segments on them are avenues (faster); every other road is a street.
- **Blocks** come from splitting the space between arterials with streets, each split keyed on the rectangle it cuts. The block size depends on the zone: small downtown, longer in the suburbs, industrial superblocks with a yard inside. A few splits are skipped, a few suburban streets stop short as dead ends, and a union-find pass keeps one connected road graph.
- **Land value** (0 to 255) falls off with distance from the main centre and from one or two secondary centres at arterial crossings, rises along arterials and by the water, and carries low-frequency noise. Downtown sits at the peaks, commercial where value is middling or along an arterial, suburbs elsewhere, and industry in a hashed band along an edge or the waterfront. One block in each district is a park. Buildings are taller where value is higher, with jitter; corner lots get the bigger and taller models.
- **Lots** are the non-road tiles. A lot beside a road faces it (shops prefer the arterial) and has a door, a segment and an offset along it, for residents to route to. A tile with no road beside it is filler (trees or a plaza prop) with no door and no home or business. The Felix tower stands on the downtown lot nearest the main centre.
- **The development area** is 14 to 16 lots (fewer in a tiny city) that start empty, so a builder has bare ground to raise buildings on. Almost every other lot is in some resident's day, and the sim refuses to change those. The generator tries windows of 5 to 7 tiles a side that sit inside one district, and takes the one whose lots with a door (never the tower or park land) number 14 to 16, preferring the most suburban, with a hash of the seed and place breaking ties. The area is the lots with a door in that window, emitted with a tree kind and listed in `City::development`, in the JSON as `development` and in `City::hash`. No road changes, so routes are unaffected. Residents never pick them as home, shop, park or work, and the browser draws them as bare earth until something is built. In `harbor` at 2 by 2 it is 14 lots in district 1; in `pinecrest`, 15 in district 3.
- **Built roads:** a builder can add a street between two nodes and remove it again (see [Roads](#roads)). A built segment is appended to the segment list with `built` set, takes the next id, and keeps it for ever once removed (`removed`); its tiles join `City::roads` and the pieces around them are worked out again. `City::hash` covers them, so the sim and the page can check they agree on the roads too. A city nobody built roads in hashes as it always did.
- **Road pieces:** each road tile reports its piece (straight, corner, T, cross or end), its neighbour mask and a rotation, for the browser to draw.
- **Water** is a mask over the finished layout. Some seeds, `harbor` among them, have a ragged shoreline 3 to 6 tiles deep along one edge. The edge is reserved whether or not the seed is wet, and centres, the tower and parks keep clear of it, so the layout never depends on the water. Tiles under water lose their road and lot; a lot whose road went under is flooded with it, and so is any road the water cut off from the rest. Everything else is identical to the dry city. The sim's water is whole tiles. The page draws a smoother coast inside them and leaves a beach, and keeps trees off both (see [Art direction](art.md#water-and-coast)); lots and roads follow the tiles.

Seeds are parts of 1 to 32 characters of `a-z`, `0-9` and `-`, joined by `~` for forks. Each lot's building kind is an index into a table in `core` that names a Kenney pack and model. Street, business and resident names come from built-in lists. `City::hash` is an FNV-1a hash of the whole layout, so the sim and the browser can check they generated the same city. `cargo run -p felix-metro-core --example map -- harbor 2` prints a city as ASCII.

### Residents, schedules and routes

`core` also draws the people. A city has six residents for each suburban lot with a door, counting the development area's lots so setting it aside does not shrink the population (the people are spread over the homes that remain), and resident `i` is fixed by the seed and `i`: an archetype (office worker, shift worker, shopkeeper, student, retiree or night worker), a home, and a workplace that is the nearest of three random picks from the places that suit the archetype. Times are jittered per resident, and people leave early enough by a rough travel estimate to arrive at their usual time. Office workers arrive between 07:45 and 08:15 and leave between 17:00 and 17:30; shopkeepers arrive between 07:45 and 08:30 and leave between 17:00 and 18:30, and office workers walk or drive to the shops at lunch, so the roads fill in two bursts a day rather than a trickle. Shops and parks are the nearest of eight random picks, so errands are mostly short enough to walk (up to 8 tiles), and half the retirees go out in the afternoon rush instead of the morning. In the harbor city at 2 by 2 districts that is 522 residents; the road holds up to 72 cars and 72 walkers at once, the busiest district up to 35 cars and 44 walkers, 8 cars on the busiest segment, and the 08:00 and 17:15 frames show about 23 to 29 cars and 24 to 36 walkers in the busiest district, with about 21 walkers there at 12:30 as the offices go to lunch. `cargo run --release -p felix-metro-core --example density -- harbor 2` prints these.

A day is a cycle of blocks, each a lot and the tick of the day they leave it. The last block's trip returns to the first, so the day closes. A night worker's day starts at work, because they are still there at midnight. A trip leaves at its scheduled tick, or on arrival if the last one ran late.

A route is an A\* search over the road graph. Costs are integer milliseconds of travel, a door sits partway along its segment so the search starts and ends from both ends of it, and the heuristic is the fewest tiles between nodes at the fastest road speed. The sim passes in last tick's vehicle count for each segment. A segment holds three cars a tile before it slows, then runs at that share of its speed down to a fifth, and the trip drives it at that speed, so the route chosen is the route taken. A route of 8 tiles or less is walked at 0.3 tiles a second, so a lunch at the shops or a stroll to the park is on foot and the pavements fill at the rush and at midday.

A trip is its legs, each with a speed percentage, and a depart tick; every leg's end tick follows from them. `position_at(tick)` interpolates in integers, so it never moves backwards along the route and gives the same answer natively and in WebAssembly.

### Districts are shards

A city is a grid of districts, and each district is one shard of the city's
event stream. This keeps each district's history in order on its own shard and
spreads a big city over brokers.

District `i` is shard `i`. The sim names the shard in every commit
(`commit_if_on_shard`) and every state read (`state_get_on_shard`), and the page
names it in its `read`, `subscribe` and `state_get`, so nothing needs to know
how the stream hashes entity keys. The commit still carries an entity key,
`d<NN>`, but only as a label. The stream needs a shard for every district, and
the sim refuses to start on one that has fewer.

One sim task steps all districts of a city in lockstep. Each tick it commits one
record per district, in parallel, and waits for all of them before the next
tick. Because one process owns every district, a resident crossing a district
boundary is a `left` event in one tick record and an `entered` event in the
other, in the same tick. Splitting one city across several sim processes is
not needed at the target scale and is left out.

## Time

- **Each tick is 15 seconds of city time**, so a city day is 5,760 ticks. At normal speed the sim steps at 4 Hz and a day takes 24 real minutes: short enough that a few minutes of watching shows rush hour and nightfall.
- **Speed changes the tick rate, not the tick.** Pause, 1×, 2× and 4× step at 0, 4, 8 and 16 Hz. A tick always covers the same city time, so the tick number stays a linear clock and seeking and interpolation never need to know the speed. The log costs the same per city day at any speed; only its rate per real second changes.
- **Speed belongs to the city, not the viewer.** It is set on the sim, written in every tick header, and changed with a `speed` event, so a seek can turn wall time into ticks across speed changes. A viewer's playback speed while scrubbing is separate and local.
- **A speed change takes effect between ticks.** The sim reads the requested speed after every district has answered a tick, so the next tick's header carries the new speed and each district's record for it holds a `speed` event; no other tick has one. Changing to 0 commits that tick as the last one (header speed 0), then the clock stops: no records are written while paused and the city clock does not move. A resume continues at the next tick, due at once and at the new rate from then on, with no catch-up burst. Only 0, 4, 8 and 16 are accepted. Seeking goes by tick number and offset, and nothing in `core` reads the speed.
- **A new city starts with a day behind it.** On its first start, when no district has a record, the sim commits `SIM_WARMUP_HOURS` of ticks (40 by default, so live begins at 16:00 on day 2) as fast as the broker takes them, then runs at its normal speed. Each district has its own committer that sends one record at a time at the offset after its last one, so the expected-offset fence and the per-district order hold, and a district may run up to 256 ticks ahead of another. The warm-up ticks did not happen in real time, so their `wall_us` is spread back from the moment the warm-up began at the speed the city runs at (a tick every 250 ms at 4 Hz), which keeps wall time and tick consistent with the live ticks after them. A restart over a log with records never warms up again, and neither does a city that starts paused or a chapter city (see Chapters). The log-rate goals are about the live rate; the warm-up is one burst of the same records at startup (a city day and a half, well inside the stream's retention) and `report_load` steps the world without the runner, so it is unaffected.
- **A restart carries on from the log.** A sim started over a city that has records resumes at the next tick, with everything built and everyone where they were. See [Restart](#restart).
- **The operator sets it** with `SIM_TICKS_PER_SECOND` when a new city starts (a restarted city keeps its own speed) and a loopback-only HTTP endpoint on the sim (`PUT /cities/<name>/speed`). A builder's `speed` command from the command stream does the same, and a nonzero one resumes a paused city.
- **The tick number is the city's clock.** Every record carries it. "The city at 08:15 on day 3" is a tick number, and the city at a tick is every district rewound to that tick.
- **Offsets are per district.** Districts are aligned by tick, never by offset. A district's first record is not at
  offset 0, so the sim asks the log where it starts.

### Restart

A sim started over a city that already has records carries on from the next tick. What builders built is still
there, no tick is repeated or missing, and the city keeps the speed it had (a paused city stays paused). The epoch in
the tick header stays the same, because the ticks continue.

```mermaid
flowchart TD
    A["Read each district's newest keyframe<br/>and the records after it"] --> B["Rebuild the world at the newest<br/>keyframe tick every district holds"]
    B --> C["Step the ticks after it, applying the built,<br/>demolished and road events in the log"]
    C --> D{"Does every district have<br/>the newest tick?"}
    D -- yes --> F["Follow the command stream from<br/>the logged position, run live"]
    D -- no --> E["Step that tick again, re-read its commands,<br/>commit it to the districts that lack it"]
    E --> F
```

**Rebuilding the world.** A keyframe says where each resident is and what they are doing, and lists the roads builders added (live or removed), which the restart lays on the generated city before anything else. It does not say when a
trip left or which block of the day a resident is in, and the sim needs both to carry on. The restart reads them from
two places: the latest `trip` or `replan` event of everyone on the road, found in the four city hours before the keyframe (a trip takes minutes of city time, so that is nearly always enough; if a trip began earlier, the restart reads four times further back and tries again, up to the start of the log), and the resident's schedule, where the lot, the activity and the tick they leave at name the block. It checks
each trip against the keyframe's vehicle and refuses to start if they disagree, rather than guess. The cars on each
road, which new routes are planned around, are counted again from the trips under way.

**Who built what.** The same keyframe tick's `author` events give the builder of each lot, and the `command` event
before each `built` in the later records gives the rest (see "Who built what" under Records).

**Replaying roads.** A built road takes the next segment id when the sim lays it, and the restart lays it again at the id
its `roadwork` event names. Within a tick it applies the roads in segment order, not district by district: two roads
laid in one tick can be in different districts, and the one laid first need not be in the lower district. A logged road
that does not land at its id, or a removal of a segment that is not a live built road, stops the restart with a message.

The city is deterministic, so stepping the rebuilt world gives the records a run that never stopped would have
given. The sim's tests check that: a log that was stopped and started again is the same as one that was not, apart
from the wall clock.

**A tick only some districts committed.** Districts commit a tick one at a time, so a sim killed in the middle of
one leaves some districts a tick ahead. The restart steps that tick again and commits it to the districts that lack
it. Commands are the hard part, because a command changes the city and is recorded in the district it touched, which
may be one that lacks the tick. The tick's `command_cursor` event, in the districts that did commit it, says which
commands the tick applied. The restart reads exactly those back from the command stream, applies them again and
records them where they belong. A killed warm-up is the same case with districts further apart: the city carries on
live from where they stopped, with less history than a finished warm-up.

**The command stream position.** See Commands below: the follower opens its subscription where the log says the sim
stopped reading.

**When it refuses.** The restart stops the sim with a message when a district holds a record
but no keyframe (another sim's data), when a district's ticks are not consecutive, or when a resident on the road in
the keyframe has no `trip` event anywhere in the log or one that disagrees with the keyframe, or when a `roadwork` event
cannot be replayed at its segment id. Fix or remove the log; the sim does not guess.

## Records

### Events, not positions

A car's position every tick would cost around 4 MB/s for 10,000 cars. The sim
writes decisions instead, and the client works out positions:

| Event                  | Fields                                                                               | Meaning                                                  |
| ---------------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------- |
| `trip`                 | resident, vehicle kind, depart tick, route (segment ids with a speed each)           | Leaves now along this route                              |
| `replan`               | resident, vehicle, node, new route                                                   | A removed road changed the route                         |
| `arrived`              | resident, lot                                                                        | Reached a building                                       |
| `activity`             | resident, kind (sleep, work, shop, ...), until tick                                  | What they are doing inside                               |
| `left` / `entered`     | resident, other district; `entered` adds the vehicle state with the route left       | Crossed into another district                            |
| `built` / `demolished` | lot, building kind, rotation                                                         | A building changed                                       |
| `road`                 | segment, change (closed, opened, added, removed)                                     | Reserved: closing and opening a road                     |
| `roadwork`             | segment, change (added, removed), the segment's two nodes                            | A builder added or removed a road                        |
| `command`              | principal hash, builder name, command id, result                                     | A builder's command was applied or refused               |
| `speed`                | ticks per second                                                                     | The city's speed changed; 0 is paused                    |
| `ledger`               | reason (day, build, demolish), earned, spent                                         | Money moved in or out of the city's funds                |
| `balance`              | amount                                                                               | A district's share of the funds, each keyframe tick      |
| `council`              | days scored, patience, each faction's demand, measure, satisfaction and unhappy days | How the council's factions feel, each keyframe tick      |
| `author`               | principal hash, builder name, and each lot they built with the tick it was built     | Who built the buildings on some lots                     |
| `policy`               | for each policy, its value and the tick it last changed                              | The mayor's policies, on a change and each keyframe tick |

A route is its segment ids from the road graph and one speed byte per segment,
a percentage of the segment class's speed. A trip of 12 segments is under 40
bytes. "Log size" below has what a whole city writes.

### Byte layouts

Every record starts with a kind byte, and a layout change gets a new kind.
Fixed-size integers are little-endian. A varint is LEB128 in its shortest form
(a padded one is refused, so a retried tick is the same bytes), and a delta is a
zigzag varint of the difference from the previous value, so lists need no
order. Ids, counts and ticks are varints, because they are small far more often
than they are large. A string is a length byte and UTF-8, at most 64 bytes; encoding refuses a
longer one instead of cutting it. `core/src/record.rs` encodes and decodes all
of them.

Decoding returns an error for truncated or trailing bytes, an unknown kind or
header flag bit, an out-of-range value, a string over 64 bytes or bad UTF-8,
and a body shorter than its tag's fields. Flag bits choose the layout, so
they stay strict, as in the wire protocol. Events and a keyframe's resident
entries are framed instead (a varint of the body length and a tag, then the body), so an
older reader skips a tag it does not know and keeps the rest of the tick, and
ignores bytes appended to a body it does know. A field can therefore be added
to the end of an event without a new kind.

| Kind | Record                                         |
| ---- | ---------------------------------------------- |
| 1    | Retired: the first tick layout, refused        |
| 2    | Command, on `metro.commands.<city>`            |
| 3    | Registry entry, on `metro.cities`              |
| 4    | Tick record, a district's commit for one tick  |
| 5    | A city day's timeline markers, in stream state |

Kind 4 replaced kind 1 to shrink the log (see "Log size"). A log written under
kind 1 is not readable: the decoder refuses it by its kind byte, and the dev
stack keeps no state between runs, so there is nothing to migrate. A page that
meets a kind 1 record on a broker that kept its log says so once ("start a fresh
city") and draws without that district's history; an operator with a persistent
broker creates a new city instead of reusing the old name.

### Tick records

Each district commits one record per tick. A tick with no events is still
committed, so every tick has a record in every district. Seeking depends on
that.

| Field             | Size   | Contents                                                     |
| ----------------- | ------ | ------------------------------------------------------------ |
| kind              | 1      | 4                                                            |
| `epoch`           | varint | the sim's term; a restart keeps it, since the ticks carry on |
| `district`        | varint |                                                              |
| `tick`            | varint |                                                              |
| `speed`           | 1      | ticks per second                                             |
| `flags`           | 1      | bit 0 is a keyframe, other bits are refused                  |
| `keyframe_offset` | varint | the district's latest keyframe (a keyframe names itself)     |
| `wall_us`         | 8      | microseconds since the Unix epoch at commit                  |
| entries           | varint | the number of event entries                                  |
|                   |        | the keyframe if bit 0 is set, then the entries               |

A tick with nothing in it is 16 to 22 bytes: `tick` and `keyframe_offset` are varints, 1 byte each at first, 2 after 128 ticks, 3 after 16,384 and 4 after 2^21 (about six days at 4 ticks a second).

An event is a frame: a varint of the body length shifted left four bits with
the tag in the low four, then the body. A body under eight bytes has a one-byte
frame. `resident` is a varint, and a tick in a body (`depart`, `until`) is a
delta from the record's own `tick`, so a time near now is a byte or two. An
entry is usually one event. `events` counts entries, including ones a reader
skips.

| Tag | Event            | Fields                                                           |
| --- | ---------------- | ---------------------------------------------------------------- |
| 1   | `trip`           | resident, vehicle `u8`, depart, route                            |
| 2   | `replan`         | resident, vehicle `u8`, node, route                              |
| 3   | `arrived`        | resident, lot                                                    |
| 4   | `activity`       | resident, kind `u8`, until                                       |
| 5   | `left`           | resident, district                                               |
| 6   | `entered`        | resident, district, vehicle state                                |
| 7   | `built`          | lot `u32`, kind `u16`, rotation `u8`                             |
| 8   | `demolished`     | lot `u32`, kind `u16`, rotation `u8`                             |
| 9   | `road`           | segment `u32`, change `u8`; nothing writes it yet                |
| 10  | `command`        | principal `u64`, name, id `u32`, result `u8`                     |
| 11  | `speed`          | ticks per second `u8`                                            |
| 12  | `command_cursor` | next command stream offset, varint                               |
| 13  | `arrival`        | resident, lot, kind `u8`, until: an `arrived` and its `activity` |

The tag is four bits, and the bare tags stay for events a tick writes in bulk. Tag 14
is free. Tag 15, `extended`, holds the rare events: its body starts with a kind
varint, then the fields.

| Kind | Event      | Fields                                                                                                                                                                                                    |
| ---- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | `ledger`   | reason `u8` (0 day, 1 build, 2 demolish), earned varint, spent varint                                                                                                                                     |
| 2    | `balance`  | amount, a zigzag varint (may be negative)                                                                                                                                                                 |
| 3    | `author`   | principal `u64`, name, count, per lot: lot delta, built tick delta                                                                                                                                        |
| 4    | `council`  | days varint, patience `u8`, then for each of three factions demand varint, measure varint, satisfaction `u8`, unhappy days `u8`; then the open day's commutes varint, commute ticks varint, visits varint |
| 5    | `policy`   | for each of shop hours, avenue limit and street limit: value `u8`, then the tick of its last change plus one as a varint (0 if it never changed)                                                          |
| 6    | `roadwork` | segment, change `u8` (2 added, 3 removed), node a, node b: varints                                                                                                                                        |
| 7    | `forked`   | tick varint, the fork's name (a string), principal hash `u64`                                                                                                                                             |

`author` is the builder's hash and name laid out like those of `command`, a varint
count, then per lot the lot as a delta from the one before (the first from 0) and
the tick its building was built as a delta from the record's tick. One event holds
every lot one builder built in the district. A builder is written about once a city
hour, so it takes the extended tag and its one extra kind byte.

A reader skips an extended kind it does not know.

Every arrival the sim makes is an `arrived` followed by the same resident's
`activity`, so the encoder writes the pair as one `arrival` entry and the decoder
reads it back as the two events. A reader that gets them as separate entries
(tags 3 and 4) sees the same events.

A route is a varint leg count, the segment ids (first as a delta from 0, then
each from the one before), then one speed byte per leg. A vehicle state is kind
`u8`, progress along its first leg in thousandths `u16` (0 to 1000), and a
route. `left` carries no vehicle: the district a vehicle leaves only needs to
know it is gone, and `entered` carries the route for the district it joins.

An activity `kind` is the schedule's activity: 0 home, 1 work, 2 school, 3 shop,
4 leisure. Sleep is not one; a viewer shows a resident at home through the night
as asleep. A vehicle `kind` of 0 is a walker. In a tick, a resident's `arrived`
and `activity` are in the district of the lot they reach, `trip` is in the
district of the lot they leave, and a resident who drives into another district
is `left` there and `entered` here, in the tick the vehicle first is in it.

### Keyframes

Every 240 ticks (one real minute, one city hour) each district commits a
keyframe: a tick record with flag bit 0 set, whose keyframe goes between the
header and the events. A keyframe can be drawn with nothing before it. Its
commit also writes the stream state key `keyframe`, so the newest one is one
`state_get` away, with its offset as the value's version.

| Part      | Contents                                                                                                                                                                                                                                                                             |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| buildings | varint count; per lot that differs from the generated city: lot delta, kind `u16` (65535 for none), rotation `u8`                                                                                                                                                                    |
| roads     | varint count; per segment a builder added, live or since removed: segment delta, change `u8` (2 added, 3 removed), node a and node b as varints. A district lists the segments whose node a is in it                                                                                 |
| residents | varint count; per resident in the district: id delta, then a frame (the body length shifted left two bits, the tag in the low two): tag `0`, kind `u8`, lot varint and until as a delta from the tick (an activity in that lot), or tag `1` and a vehicle state (a trip in progress) |
| counts    | varints: home, at work, on the road, asleep. Home between 22:00 and 06:00 is asleep; work and school are at work; shopping and leisure are in none of them                                                                                                                           |

Because buildings and roads are diffs against the city the seed generates, the
keyframe of a city nobody has built in carries none of them, and the cost is
the residents. A removed road stays in the list, because segment ids are never
reused and a page that starts here has to know the ids that are gone. The counts summarise the residents list for a
reader that would rather not walk it: the city stats (see [City stats](#city-stats)) are checked against them in a test.

### Who built what

A keyframe lists the buildings that differ from the generated city, not who built
them or when. A page that joins the live city or seeks to a past tick starts from
a keyframe, so it could not say who built a lot. The sim writes that as events
instead of changing the keyframe layout:

- **`author`.** On every keyframe tick each district writes one `author` event per
  builder who has a building standing in it. The event holds the hash and display
  name of the builder, from the `command` events that caused the builds, then every
  such lot in ascending order with the tick of its `built` event.
- **Between keyframes** nothing new is written. The `command` event just before a
  `built` already says who built it, and the tick of the record is when.
- **Demolishing** a lot ends its entry: the next keyframe tick does not list it. A
  lot that is built on again is credited to the new builder.
- **Generated buildings** have no entry. A page reads "no entry, and not built
  since the city was generated" as "here since the start".
- **Restart.** The sim rebuilds the entries from the `author` events of the newest
  keyframe tick it restores from, then from the `command` and `built` events of the
  records after it, the same way it rebuilds the buildings. A log written before
  `author` existed has no entries, so a restart starts with none.

The page keeps the same table. It takes the `author` events of a keyframe tick when
it folds one, whether it joined live or seeked there, and the `command` and `built`
pairs in the records after. A building the table has no builder for reads "Built
earlier"; with a sim that writes `author` that should not happen.

The event is written once a city hour (a minute at 4 ticks a second). The builder's hash
and name are written once per builder and district, and each lot costs 2 to 5 bytes: a
one-byte delta for lots near each other and one to four bytes for how long ago it was
built, four only in a log six days old. That is under 0.1 B/s per built lot. The
evening rush has only about 12 B/s of headroom under the 10 KB/s goal, so a test
(`authors_for_eighty_built_lots_fit_in_the_rushs_headroom`) adds the
authors of 80 built lots from five builders in a six-day-old log, 10.8 B/s, to the
extrapolated figures and holds the sum under the goal. The figures in "Log size" are for a
city nobody has built in, which writes no `author` event; a city with many thousands of
built lots would leave the goal behind.

### Log size

The goal is about 10 KB/s for a city of 20,000 residents at 4 ticks a second,
in its busiest minute and not only on average. The sim also accepts 8 and 16 ticks
a second, which multiplies every figure here. The keyframe argument below also
depends on 4 ticks a second: one city hour is then 60 seconds, so a minute holds
one keyframe of each district. `report_load` measures it:

```sh
cargo test -p felix-metro-sim --release report_load -- --ignored --nocapture
```

It steps the harbor city at 2 by 2 (522 residents in 4 districts) through a day,
encodes every district's record of every tick, and prints the bytes per second
of the whole day and of the busiest minute of each rush. A record's header is
the same size whatever happens in the tick, and everything else grows with
residents, so it scales the figures to 20,000 residents in 16 districts by
that rule. Nothing that large has run, so the 20,000 figures are extrapolated.
A second line does the same for the city with 64 residents a home
(5,568 residents), which has about the load per district of 20,000 in 16 and
agrees with the first. The measurement charges every record the header it has
after 2^21 ticks (22 bytes), so it holds on a long-lived log. The same bound is a test,
`the_busiest_minute_of_a_rush_stays_under_ten_kilobytes_a_second`.

| Extrapolated to 20,000 residents in 16 districts, at 4 ticks a second | Harbor city (522 residents) | 64 residents a home (5,568) |
| --------------------------------------------------------------------- | --------------------------- | --------------------------- |
| Mean over a day                                                       | 5.2 KB/s                    | 5.3 KB/s                    |
| Busiest minute, 07:45 to 08:15                                        | 8.2 KB/s                    | 8.9 KB/s                    |
| Busiest minute, 17:00 to 17:30                                        | 9.99 KB/s                   | 9.86 KB/s                   |

That is under 0.5 GB a day. The header of each district's record, every tick,
is 1.4 KB/s of it (22 bytes, 16 districts, 4 ticks a second; 1 KB/s on a young
log, where it is 16). The evening rush has under 0.5% of headroom. A resident costs
about 0.19 B/s on top: 0.075 for events and 0.11 for the hourly keyframe, about
6.7 bytes each.

The mean hides the rush. Trips cluster around 08:00 and 17:15, and each one
writes a `trip` with its route and an arrival, plus a `left` and an `entered`
when it crosses a district boundary. Ids and times as varints and deltas, the
arrival as one entry and no route on `left` are what keep that minute under the
goal.

Every district's keyframe lands on the same tick, the hour, so the worst single
tick is the district's keyframe: about 1.5 KB in the harbor city and 15 to 20 KB
at 1,250 residents a district, against 120 to 430 bytes for a tick without one.
Moving each district's keyframe to a different tick of the hour would flatten
that burst but not the busiest minute, because any minute holds one keyframe of
every district: measured with four offsets and 16-byte headers, the evening
figure went from 9.6 to 9.8 KB/s. It would also cost the page its instant preview of a whole-city
keyframe while scrubbing, which needs every district's keyframe on one tick, so
keyframes stay on the hour.

### Money

The city has one account, its funds. It starts at $100,000. Every change to it is an event in the district that
caused it, so the budget can be read back, and scrubbed, like everything else.

| In                                                   | Out                                                                                                           |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| $4 per resident per city day, to their home district | $1 per tile of road per city day                                                                              |
| $30 per shop, office and factory per city day        | $20 per lot of park land per city day                                                                         |
|                                                      | A build or demolition, once: $300 a house, $500 a shop, $1,500 a skyscraper, $800 a factory, $100 to demolish |
|                                                      | A road, once: $100 for each tile of new road, $100 to remove one                                              |

These numbers are placeholders until the economy has been played. A shop, office or factory pays tax for as long as
the building stands; opening hours arrive with policies.

- **A day's ledger.** When a city day ends (the first tick of the next day), every district writes one `ledger` event
  with reason 0: what its residents and businesses paid, and what its roads and parks cost. A command that builds or
  demolishes writes one with reason 1 or 2, spent only, next to its `built` or `demolished` event; adding a road is a build and removing one a demolition.
- **Shares.** The account is kept as one share per district, because a district's records must be followable on their
  own. A district's share starts at its part of the opening funds, and its `ledger` events move it. The city's funds are
  the sum of the shares, and a share can be negative while the sum is not. Only the sum decides what the city can afford.
- **Balance.** Every keyframe tick, each district also writes a `balance` event with its share at the end of the tick.
  That is what a keyframe carries of the account; it is an event rather than a keyframe field so the keyframe layout
  does not change. A page that starts from a keyframe sets the share from it and adds the `ledger` events after. A
  keyframe tick written half by an older sim and half by this one would leave some shares unknown; a restart then
  gives those districts their opening share.
- **No funds.** A `build`, `demolish`, `place road` or `remove road` the funds cannot pay for is refused with result 10 and changes nothing.
  The city does not lose; it cannot build until its days bring the account back up. A city can also run at a loss, for
  instance after demolishing the businesses that paid for it, and then it stays short.
- **Restart.** The restart takes each district's share from its newest keyframe tick and adds the `ledger` events of
  builds and demolitions after it. A day's `ledger` is not read back; stepping makes it again. A log written before the
  account existed starts it at the opening funds.

The page shows the funds beside the clock. They are the funds as of the newest record the page has applied, which can
run a few ticks ahead of the tick on screen, and after a scrub they are the funds of the moment scrubbed to.

Cost to the log: one small event per district per city day, one per build, and a `balance` of a few bytes per district per
city hour. `report_load` on the harbor city moves the day mean from 656.4 to 656.7 B/s.

### The council

Three factions judge the city. Once a city day they are scored from what the city did, and each one asks for something
it states up front, so a player knows what to fix before looking for it.

| Faction          | Asks for                                                                           | Measured from                                                                                          |
| ---------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Commuters        | A trip to work or school that takes 12 city minutes (48 ticks) or less, on average | Ticks from `trip` to arrival, for every trip to work or school that day                                |
| Harbor residents | 80% of residents with no factory within 3 tiles of home                            | The buildings, for residents of the districts along the shore (all districts if the city has no shore) |
| Shops            | 5 visits a day for each shop                                                       | Arrivals to shop, divided by the shops residents go to that are still shops                            |

These numbers are placeholders until the city has been played. On the harbor city with no changes, commuters average
about 15 minutes, 71% of the shore's residents live away from factories and a shop gets 5 visits.

- **Satisfaction.** 0 to 100. A faction scores 100 when the day gave it what it asked for, and less in proportion to
  how far short it fell: a 24 minute commute against a 12 minute demand scores 50. Below 60 the faction is unhappy for
  the day.
- **Recall.** A faction unhappy for 3 days in a row recalls the mayor. A day it is not unhappy sets its count back to
  zero. The sim only records this: the city keeps running, and the page decides what a recall costs (a chapter counts it as a loss). A day with
  nothing to judge (nobody commuted, or no shops) upsets no one.
- **The event.** District 0 writes one `council` event on every keyframe tick, holding the last scored day's demands,
  measures, satisfaction and unhappy-day counts, and the open day's running totals. `days` says how many days have been
  scored; until it is 1 the standings are only the demands. A city day ends on a keyframe tick, so the event written
  then carries the new score. The page reads the newest one, so scrubbing shows the council as it stood.
- **Restart.** The restart takes the council from its newest keyframe tick, including the running totals of the day in
  progress, then steps on. A log written before the council existed starts it fresh, so its first score covers only
  the part of the day after the restart.

The page folds the council to one line below the funds: the lowest score, or the recall warning when a faction has been
unhappy, naming the faction closest to a recall and the days left. Opening it lists a bar for each satisfaction, what the
faction wants and how the last day went. It starts open on a tall screen and folded on a short one, follows the window
if it is resized until the player opens or folds it, and then stays as the player leaves it. Before the first day is
scored it says so instead of drawing empty bars.

Cost to the log: one `council` event of about 30 bytes per keyframe tick, which is a city hour. `report_load` on the
harbor city moves the day mean from 656.7 to 657.1 B/s.

### Policy

The mayor sets three policies with a `policy` command (kind and value). Each does one thing the log can show, and each
can change once a city day.

| Policy           | Values                              | What it does                                                                                                                 |
| ---------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Shop hours (0)   | 0 to 3 hours later than usual       | Shopkeepers leave work that much later, so the evening rush spreads. Each shop pays 6 more business tax a day for each hour. |
| Avenue limit (1) | 30 to 100 percent of the road speed | No car drives an avenue faster than that. A jam can still make it slower.                                                    |
| Street limit (2) | 30 to 100 percent of the road speed | The same for streets.                                                                                                        |

Everyone's trips are planned and driven at the limited speed, so a lower limit lengthens commutes. The council's commuters
notice that on the next scored day, which is what makes the limits a trade.

- **Refusals.** A value outside the range is refused as malformed (result 1). The same value as now is refused with result
  12 and starts no cooldown. A policy that changed less than a city day ago (5,760 ticks) is refused with result 11.
  The cooldown is per policy, so changing one does not hold the others. A refusal changes nothing.
- **The event.** A `policy` command that applies records the new settings in a `policy` event in district 0, and every
  keyframe tick carries the same event once a policy differs from how the city opened (a city that never changed one writes none). It holds each value and the tick of its last change, so the cooldown survives a
  restart. The page reads the newest one.
- **Restart.** The restart takes the policies from the newest keyframe tick, then applies any `policy` event after
  it before stepping. A log with no `policy` event has the policies the city opened with: the usual hours and no limits, or a chapter's opening (see Chapters).
- **In the schedule.** Shop hours move only the leave tick of a shopkeeper's workday (`Resident::leave_tick`), so the
  schedules themselves, which come from the seed, are not rewritten. A shopkeeper kept late waits at work; a restart
  that finds one there recomputes the wait from the policy, not from when the keyframe was taken, so lowering the hours
  while they wait sends them home on the same tick with or without a restart.
- **On the road.** The limit caps the speed percent that routing and driving use for a segment of that class
  (`Congestion::with_limits`). Walking is unaffected, and the search heuristic stays valid because a limit can only
  slow a road.

The page lists the policies under the factions in the same folded panel, each with its value and the time it can change
again from.

Cost to the log: nothing until a policy is first changed, then one `policy` event of a few bytes per keyframe tick (one per hour of city time).

### Chapters

A chapter is a city with a story: a seed whose city opens with something wrong and a goal to reach by a deadline. The
table is `CHAPTERS` in `core/src/chapter.rs`, so the sim that plays the opening and the page that judges the goals read
the same numbers. The page asks core for the chapter of the city it opened (`chapter(seed)` in the wasm build); a city
that is not a chapter has none and shows no goals.

| Chapter | City           | Opens with                         | Days | Commute goal |
| ------- | -------------- | ---------------------------------- | ---- | ------------ |
| Pier    | `pier`, 2 by 2 | Avenue limit 40%, street limit 60% | 3    | 64 ticks     |

- **The opening.** `Policy::opening(seed)` is the policy a city starts with: the usual one, or the chapter's. A
  `policy` event is written once the policies differ from the opening, so a city that has not changed anything writes
  none, and a restart that finds none reads the opening, not the usual policy. A restart that read the usual one would
  quietly give a chapter its limits back.
- **No warm-up.** A chapter's first tick is the sim's first tick, so the three days are the player's. The sim skips the
  warm-up for a seed with a chapter.
- **The goals.** Judged by the page from the `council` event and the funds at the tick on screen: the commuters'
  measure of the last scored day is at most the commute goal, no standing has been unhappy for the council's patience,
  and funds are above zero. Nothing is judged before a day is scored. A recall or an empty account loses at once;
  the other goals are judged once `days` have been scored. The page judges the latest scored day, not a frozen result: a chapter lost on day 3 reads as won if a later day meets the goals, and the reverse, and scrubbing back shows the chapter as it stood then. The
  page lists them under the factions, with the day or the outcome beside the heading.
- **Tested against the sim.** `web/src/chapter-fixture.json` holds the chapter table and the council and funds that the
  sim reaches after three days with the limits left alone and with both raised. The sim's test rewrites it
  (`METRO_WRITE_FIXTURE=1 cargo test -p felix-metro-sim the_chapter_fixture`) and fails when it is stale; the page's tests
  judge both runs from it.

### Case files

A case file is a city with a question in it and no mayor. The table is `INVESTIGATIONS` in
`core/src/investigation.rs`, read by the sim and by the page the same way the chapter table is (`investigation(seed)` in
the wasm build). A city that is not a case file has none and shows no Case section.

| Case  | City            | Question                                                          | Answer            |
| ----- | --------------- | ----------------------------------------------------------------- | ----------------- |
| Ember | `ember`, 2 by 2 | The busiest hour of day 1 for trips in a vehicle: street, purpose | Alder, 7 am, work |

- **No commands.** `World::apply` refuses every command in a case file with `REFUSED_UNSUPPORTED`, and the refusal is
  a function of the seed alone, so a restarted sim refuses the same way. A speed change goes around `apply` and still
  works, because it moves how fast the day plays, not what happens in it.
- **No warm-up.** Like a chapter, a case file starts at its first tick. The sim skips the warm-up for a seed in the table.
- **What the facts mean.** The hour is the one in which the most trips by vehicle set off on the case's day. The street is
  the one the most of those trips use (a trip counts once per street). The purpose is the activity the most of those
  drivers set off to do. Walking is not counted.
- **Kept true by the sim's test.** `world::case_file` recomputes all three from the day's events and fails if the table
  says anything else, or if a second place comes within 15% for the hour, 30% for the street or a factor of two for the
  purpose. A change to routing or schedules that moves the answer fails that test, and the table is then rewritten with
  the new facts or the seed is replaced.
- **The check.** The page holds the table and checks the answer itself (`web/src/case.ts`): all three parts right or not,
  and a count of complete answers. An answer with a part missing is not counted. The hints are a two-hour window that holds
  the hour and a street that crosses the answer. Anyone who reads the JSON from core can read the answer, as with a
  chapter's goals; the case is a puzzle, not a lock.
- **Tested against the table.** `web/src/investigation-fixture.json` holds the table. The sim's test rewrites it
  (`METRO_WRITE_FIXTURE=1 cargo test -p felix-metro-sim the_investigation_fixture`) and fails when it is stale; the page's
  tests read it.

### Commands and the registry

A command record is the kind byte, a command id `u32`, the builder's display
name, a tag and fields. It carries no principal: the gateway's `stamp_sender`
adds who sent it outside the payload, and the sim copies that principal hash
with the name into the `command` event of the district it touched. The hash is
FNV-1a over the principal's UTF-8 bytes, so the same builder always has the same
hash and the log never holds the principal.

The sim reads the stream in order and applies commands before it
steps the next tick, at most 256 a tick. That tick's records carry the `command`
event, then what it changed (`built` or `demolished` or `roadwork`, and the `ledger` event that
paid for it), in the district of the lot (of a road's first node), and its keyframe already shows the change. An applied `build` or `demolish` is
also marked on the timeline (see [Timeline markers](#timeline-markers)). A refused command records only
the `command` event, with a result code, and the city steps as if it had not
been sent. A command with no district, such as a malformed record or a lot past
the last, is recorded in district 0.

A paused city holds up to 1,024 commands. Further ones are remembered only as
who sent them and their id, up to another 1,024, and are recorded in district 0
with result 9 once the held commands have run, after the city resumes. The
command that resumes the city is always held. Past 2,048 commands the sim drops
the extra, logging one warning when the dropping starts and a count when the pause ends, because remembering every command would use unbounded
memory while nothing is ticking. A running city reads at most 256 a tick and
never skips a tick for commands.

The operator's endpoint and the `speed` command write one value. The last to
change it wins, a commanded speed stays until someone sets another, and a
`speed` event is recorded once per actual change. The sim reads the operator's
setting right before it applies a tick's commands, so a command applied after it
overrides it, and it reports a commanded speed only if the operator has set
nothing since that read; a newer operator setting is applied on the next tick.
A `speed` command that resumes a paused city is never left waiting behind
commands queued ahead of it: the city keeps working through its queue until it
is empty or paused with no resume in it.

Every command is applied once, however often the sim restarts (see [Restart](#restart)). A tick that applied
commands, and every keyframe tick, carries a `command_cursor` event in all of
its districts: the command stream offset the sim reads next. A restarted sim
opens its subscription there, so a command sent while the sim was down runs when
it comes back and one it already applied does not run again. A new city reads
the stream from the start, and a log written before the cursor existed follows
the stream's tail. If the stream no longer holds the offset (retention took it,
or the stream began again), the follower starts at the nearest offset it does
hold and logs a warning. It opens the subscription in the background and
retries every second until the broker accepts it (a broker still electing
leaders refuses it at startup). Once open, the Felix client's subscription
survives a lost connection or a moved shard by resubscribing at the offset after
the last command it delivered, so nothing is skipped or repeated. An error it
reports is the last thing that subscription yields: the follower logs it, waits
a second and asks the same subscription again, and if it then reports the stream
closed the follower logs an error naming the city and stops, and the city runs
without builders until the sim restarts.

One case is not covered. A paused city that holds more commands than it keeps (1,024) records the extra ones as
busy only after it resumes, and the cursor passes them as soon as the resuming command is applied. A kill in the
middle of a tick after that can apply those commands for real on the restart, or lose them. Exactly once holds
for every other command.

| Result | Meaning                                                                                |
| ------ | -------------------------------------------------------------------------------------- |
| 0      | applied                                                                                |
| 1      | not a command record, or a value out of range                                          |
| 2      | lot or node does not exist                                                             |
| 3      | `build` on a lot that has a building                                                   |
| 4      | `demolish` on a lot with nothing on it                                                 |
| 5      | `build` of a kind that is not a building, or a rotation past 3                         |
| 6      | `speed` other than 0, 4, 8 or 16                                                       |
| 7      | not carried out yet: `zone`, and `fork` on a sim that cannot create streams            |
| 8      | the lot is one residents go to                                                         |
| 9      | sent while the city was paused with more commands waiting than it holds; send it again |
| 10     | `build`, `demolish`, `place road` or `remove road` the funds cannot pay for            |
| 11     | `policy` for a policy that changed less than a city day ago                            |
| 12     | `policy` that sets the value the policy already has                                    |
| 16     | `fork` with a name outside 1 to 32 of `a-z`, `0-9` and `-`                             |
| 17     | `fork` whose lineage name `<parent>~<name>` is over 64 bytes                           |
| 18     | `fork` at a tick the city has not committed yet                                        |
| 19     | `fork` of a name the parent already has a fork of                                      |
| 20     | `fork` of a city whose log no longer starts at its first tick                          |
| 21     | `fork` of a city whose root already has the most forks the sim allows                  |
| 22     | `place road` between nodes that are the same, or not in one row or column              |
| 23     | `place road` longer than 12 tiles                                                      |
| 24     | `place road` between two nodes a road already joins                                    |
| 25     | `place road` over a tile that is not bare ground, or beside a road; `build` on a road  |
| 26     | `remove road` of a segment that is not a builder's road, or is already removed         |

Lots residents go to (homes, workplaces, parks) cannot be built over or demolished,
because the schedules that send people there do not change.

The display name comes from the ID token's name claim, chosen client-side, so it
is whatever the builder chose and is shown as given. The record layer only
limits it to 64 bytes. A fork's name is a seed part, 1 to 32 characters of
`a-z`, `0-9` and `-`, and the sim refuses the command (result 16) when it is
not. The lineage name `harbor~bridge-closed` that registry records carry must
fit 64 bytes too, so a fork too deep to name is refused with result 17. See [Branching](#branching).

| Tag | Command     | Fields                               |
| --- | ----------- | ------------------------------------ |
| 1   | place road  | node a `u32`, node b `u32`           |
| 2   | zone        | lot `u32`, zone `u8`                 |
| 3   | build       | lot `u32`, kind `u16`, rotation `u8` |
| 4   | demolish    | lot `u32`                            |
| 5   | speed       | ticks per second `u8`                |
| 6   | fork        | tick `u32`, name                     |
| 7   | policy      | kind `u8`, value `u8`                |
| 8   | remove road | segment `u32`                        |

A registry record is the kind byte, a tag and fields: `1` created (name, seed,
districts `u16`, `wall_us` `u64`) or `2` forked (name, parent, tick `u32`,
`wall_us` `u64`, principal hash `u64`: who forked it).

### Timeline markers

The timeline marks notable moments, and clicking one seeks there. Two things are marked:

- **Rush hours** come from the clock alone. Office workers arrive about 08:00 and leave about 17:15, so the page puts
  a peak on those two times of every day the bar spans. Nothing is stored for them, so they cover the whole retained
  range without reading a record.
- **What builders did** (a building built or demolished, and a road closed, opened, added or removed once roads can
  change) comes from the sim, because the page folds only the hour it is looking at and cannot see a build from three
  days ago. Each marker carries the builder's name, from the `command` event that made the change.

The sim keeps each city day's markers as one value of the events stream's state, under the key `markers.<day>` with the
day counted from 0 (`tick / 5760`), in district 0's shard beside the `keyframe` pointer. The value is a record of kind 5:

The value is the kind byte, the `day` (varint) and a count of markers (varint), then each marker as a frame (a varint
of its length, then the body), so a reader steps over a marker of a type it does not know and keeps the rest, as with
events. A body is:

| Field     | Size   | Contents                                                                             |
| --------- | ------ | ------------------------------------------------------------------------------------ |
| `tick`    | zigzag | the tick, as a delta from the marker before (the first from the day's start)         |
| `type`    | 1      | 1 built, 2 demolished, 3 road                                                        |
| `subject` | varint | the lot, or for a road the segment                                                   |
| `what`    | varint | the building kind, or for a road the change (0 closed, 1 opened, 2 added, 3 removed) |
| name      | string | the builder's display name, empty when there was none                                |

A marker is about 11 bytes. A day holds at most 256, so a day's value is under 20 KB (a name takes at most 65 bytes). A
day past the cap marks the first 256 changes and no more, though all of them are in the tick records, and the ticks
past the cap commit nothing extra. A tick marks only when it applies a `build` or `demolish`, and a day's value is
rewritten only on such a tick.

Nothing deletes a day's key: one a day for as long as the city runs, each under 20 KB and in practice a few hundred
bytes, in the stream's state, which retention of the log does not trim.

This is not in the tick records, whose size is bounded in [Log size](#log-size): the headers and events are
unchanged, and a tick that changes nothing commits exactly the bytes it did. The day's value is written in the commit of
the district 0 record for the tick that made the change, as one more `put` beside that record. A tick that marks nothing
(nearly every tick) adds nothing to its commit.

Putting the marker in the tick's own commit is what makes it safe to restart. The record and the list land together or
not at all, so a sim killed between them cannot leave one without the other. A tick run again after a restart (see
[Restart](#restart)) derives the same markers, because the world steps the same way, and replaces any in the list at or
after its tick, so the list comes out as it would have. A restart reads the days it can write to from the
stream's state before its first tick (the days from the first tick it steps to the one after the last it repeats), and
stops there if it cannot, so a failed read never holds up a tick; every later day is new. A stored value that does not
decode (or is for another day) is dropped with a warning and the day starts empty, so a bad value cannot keep the sim
from starting. A warm-up commits no commands, so it writes no markers. Past days are never
rewritten, and their values stay after retention has taken their records; the page asks only for the days the retained
range touches.

The page reads the days the span touches, through the seeker's history sessions, when the span is read: the first time
the bar is reached for, and every 5 seconds after while the handle is dragged or the past is shown. A day before the
tip's is read once; the tip's day is read each time, since it still grows. A marker later than the newest tick every
district has is left out, because district 0 can be a tick ahead of the others and the bar shows only what has happened.
A day with no value or a value that does not decode shows no builder markers and leaves the rush hours. A read that
fails is not taken for a day with none: the day is read again after a wait that doubles from a second to half a minute,
until it answers. Because markers belong to the city's history and not to the view, they are the same
whatever tick the page is drawing: after a seek, a rewind, a reload or a page opened with `?at`.

The buttons sit in a row above the bar, in a toolbar of their own and not inside the slider (a slider's children are
hidden from a screen reader). Markers closer than 14 pixels share one button with a count. A click goes to the marker,
or to the first one in a cluster after the handle, then the next on each click, wrapping. See [the timeline in
docs/ui.md](ui.md#the-timeline).

### Ticks are commits

Each tick record is a Felix `commit` on its district's shard, for the same
reasons felix-arena uses it: the answer carries the offset (the next tick
record needs the keyframe's offset), a keyframe and its state pointer land
together, and the sim waits for each answer, so records land in tick order.

Every commit is a `commit_if` at the offset the sim expects the district's shard
to be at. A keyframe
puts that offset in its own `keyframe_offset` and in the `keyframe` state key
in the same commit. A stale sim that comes back after a replacement took over is
refused at the broker instead of writing a second history. A sim that starts
over a city that already has history resumes it (see [Restart](#restart)).

A district that gets no answer is sent the same bytes again at the same
expected offset, after a growing wait. If the shard's tail shows the earlier
send landed, that is the answer.
A refusal can also mean that a new Raft leader took offsets for no record. The
sim reads from the expected offset: with no record there, it appends at the
tail instead, and with a record it did not write, it stops. The sim does not move on until every district
has answered, and a slow tick runs late: the next one starts a period after it
ends, so no tick is skipped and none is made up in a burst.

## The live view

The page follows a city through the gateway on one connection, one subscription
per district shard in a slot of its own (`d00`, `d01`, ...). To start it does
what [Seeking](#seeking) does for the newest moment, in an order that cannot
lose a record:

1. Subscribe to every district from live and hold what arrives. Each answer
   says the shard's tail.
2. Read each district's `keyframe` state key once, with `state_get` naming
   the district's shard. The page trusts the pointer only when the record it
   names is that district's keyframe.
3. Read the keyframe and everything up to the tail, apply it, then the held
   records. A record at or before a district's newest tick is skipped, so a
   reconnect can read from the keyframe again.

The page draws a little behind the newest tick every district has, so a car
always has both ends of its motion. The delay is half a second of real time,
which is 2 ticks at 4 ticks a second and 8 at 16, and never under 1 tick:
records arrive about every 250 ms at the default speed with tens of ms of
jitter, and a clock one tick behind ran out of road whenever one was late. The
clock runs at the sim's speed and is steered to keep that lag: a late record
slows it, a burst speeds it up, it never passes the newest tick and never runs
backwards. Every frame places cars at a fraction of a tick between the two
ticks around the clock, and nothing is extrapolated past the newest tick.
Positions are a function of the tick alone, so a replay or a seek to a tick
draws the same picture whenever it is made. The hour of day
is the tick's, never the wall clock's, so the sun, lamps and windows follow the
sim. A `trip` event gives a resident's route; the page rebuilds the trip from
its legs and the resident's schedule (`Resident::trip_from_route`), which
finds which of the resident's days it belongs to and where the first and last
leg start and end, and places the car by `position_at`. A trip that matches no
route is counted, not drawn. Trips already under way when a page opens are
not drawn until their resident's next trip.

### Following a resident

Click a car or walker and the camera follows that resident; a card shows their name, kind, what they are doing and
their day. The page knows the resident by number and nothing else: not the district they are in, which is only where
a record was written, and not the instance slot they are drawn in, which changes every frame. Each frame it works out
where they are from the state on screen at the tick on screen:

1. `CityState::voyageAt(resident, tick)` finds the trip they are on at that tick, from whichever district's record told
   of it. A trip that crosses into another district is still the same resident's trip.
2. On a trip, `Traffic::positionOf` places them at the tick. It does not read what was drawn: the fleet leaves out
   what the camera cannot see and the quality tier caps how many movers it draws, and neither may move the camera. The
   followed resident is also exempt from the cap, so they are always drawn.
3. With no trip, they are indoors. The page reads their day from `core` (`Metro::profile`, the same schedule the sim
   uses) and takes the block the tick falls in: the camera goes to that lot, and the card says what they are doing
   there. Home between 22:00 and 06:00 shows as asleep, as the keyframe's counts have it. The page does not read the
   `arrived` and `activity` events for this. A trip that runs late still shows as a trip, so the schedule is only used
   when none is under way. The exception is a page that opened mid-trip: it does not know that trip (see above), so
   until the resident's next one it puts them at the block they are heading for.

   The card's list of their day is separate: it is read from those events, as the next section describes.

#### A resident's day from the log

The card's list of a day is what the sim did, not the schedule. The page reads one day of the log, from the keyframe at
its midnight (24 city hours, 5,760 ticks, to the day) to one city hour into the next, and keeps only this resident's
events from every district: a `trip` is in the district of the lot they leave, an `arrived` and `activity` in the
district of the lot they reach, and a `replan` wherever they are. Every district is read because a route can cross
districts the resident has no lot in. From those it makes entries:

- a **trip** from its `trip` tick to the tick of the `arrived` that ends it, with the lot and the activity (the `activity`
  that follows the arrival) saying where and what for;
- a **stay** from an `arrived` to the next `trip` (the `until` an `activity` carries is the plan, so it is not used);
- a **route change** at each `replan`.

What was going on at midnight comes from that keyframe's entry for the resident: indoors (activity, lot) or on the road
(vehicle). A trip or arrival in the keyframe's own tick speaks for itself, since the keyframe is the state after that
tick's events. Records are kept once per district and tick with the newest epoch winning, and a newer epoch also replaces every older-epoch record at or after the tick it began from (a restarted sim begins again from an earlier tick), so the same tick read from
history and delivered live is one tick. A click on a row seeks the timeline to the entry's tick. While the day is the one
the live city is in, records the live connection takes in are added as they arrive; the listener is registered before the
history is read, for the same reason a subscriber is registered before history is read anywhere else.

A seek, a scrub or a rewind replaces the state on screen. Nothing of the old one is kept, so the next frame asks the new
one, and the camera glides to wherever the resident is at that tick.

Picking works from the other side. The fleet notes the resident number and position of every car and walker it placed
in the last round, and `pick` projects them to the screen and takes the nearest to the pointer within the larger of a
small radius and the mover's own size on screen. It does not cast a ray at the instanced meshes: a walker is a few
pixels tall, and an instance number says nothing about who it is.

Turning and zooming leave a follow alone, so a resident can be looked at from any side. Moving the view (a pan, a
pan key, reset) or `Esc` lets go. The link from **Share this moment** carries `follow=<resident>`, and a page opened
with it starts with the camera on them.

## Seeking

To draw tick `T`:

1. For each district, find a record at or before `T`. Every tick has one record, so the client estimates the offset from the district's current tick and offset, reads one record, and corrects; with `offset_for_time` in the gateway this becomes one lookup by the record's append time.
2. That record's header names the district's latest keyframe offset. Read the keyframe.
3. Read from the keyframe to `T` with a bounded `read` and apply the events.
4. Draw. Cars in the middle of a trip are placed by interpolating their route at `T`.

In the browser, `web/src/seek.ts` does this on a connection of its own, so a seek never waits behind the live
subscriptions. One `Seeker` lives for the page: its session and caches carry from seek to seek, a newer seek cancels
an older one (its queued reads leave the gateway's queue), identical reads in flight are shared, and the districts are
read concurrently over two connections taken in turn (opened by the first seek, closed after 30 s idle and opened again by the next, so a page that is not seeking holds none of the gateway's eight sessions a person may have), the pages of a range together once the first has said how big a page is. A seek returns each district's records from its keyframe and the offset of the tick's record, which
is where a live subscription resumes, plus one.

The log is ordered by `(epoch, tick)`, and a tick that landed twice is applied once. A restarted sim keeps the epoch and
carries on from the next tick, so a page watching it sees one unbroken run of ticks. A newer epoch, which nothing writes today (a future fork or a replacement timeline would), shows in preference to an older one at the same tick. The estimate starts from the cached keyframe of `T`'s hour, or
else the newest keyframe the state key points at, and a log that is not one record a tick falls back to bisection between the
offsets known to be below and above `T`. A tick the log skipped shows the nearest earlier tick every district has, and the
result says it is not exact; a tick past the newest is refused as not yet happened. Retention that has taken the named
keyframe moves the start to the next hour boundary still kept, and a seek is `unretained` before it. Records are cached per
district for about two city hours and keyframes for four city days, so a second seek in the same hour reads only the
ticks past what is held. After folding, every district must be at `T`, or the seek fails. `?at=<tick>` opens the page at a
tick with no live connection (Back to live opens the page again without it), and `window.__metro.seek(tick)` does the same in an open page,
which is what CI measures against the one-second budget. The `window.__metro`, `__live` and `__seek` hooks exist only
with `?trace` in the URL or in a dev build, and every CI check opens the page with it.

At most 240 tick records per district separate a keyframe from `T`. That is a
few hundred KB at the target scale, read in parallel across districts.

**Playing forward** from `T` takes each district's records from the offset after the seek's
(`SeekResult.districts[d].offset + 1`) and applies them to the state folded to `T`, in order, once each. The
playhead moves at the city's own speed (the `speed` the records carry), never past the newest tick every
district has applied, and a record is applied only when the playhead is within two ticks of it. A district far from the
log's tail reads pages ahead of the playhead, at most 480 records queued; once its next record is within an hour of the live
tip it subscribes from its next offset, which Felix joins to live delivery with no gap, and the queue takes the frames
from there. A frame that skips an offset or arrives to a full queue is dropped, and the district reads from where it
was until it reaches the tail and then subscribes again. A read past the tail is "nothing yet" (felix-gateway#38), not
an error. The subscriptions are on a session of their own, in slots `p00`, `p01`, ..., that closes when the playback
ends. That session is opened as soon as the past is on screen and kept while it is, then closed 30 s after the page is
back on the live city, so Back to live finds it open (the page holds one live, up to two history and one playback session,
well within the gateway's eight a person).

Space and the pill's Play button play and pause from the past on screen, and `J`, `K` and `L` set the speed and the direction (see **Rewinding and speeds** below). **Back to live** does not cut: the city's time
races forward with the cars moving, at the city's own pace plus a steady gain that closes the distance in about three
seconds (at most 960 ticks a second in all), paced by the wall clock. A timer moves the playhead and applies its records every 40 ms, off the render loop, so a catch-up takes about three seconds even where frames come once a second or slower; frames only draw the state (and also step the playhead by wall-clock time, so nothing is applied twice). When the playhead is within a tick of the live state's newest tick the
page hands over. Within a second of the tip it hands over at once. If the session is not open at the click, the race
starts anyway: the tick drawn, the sun and the bar's handle run on at the same pace, and the records follow when the
session opens; if it has not opened in 1.5 s the page shows the live city, with no note. Space and Play do nothing during the race, when no
control is shown. If a district's records begin a new epoch mid-playback (the ticks ahead do not continue the ones played) the playback
ends and the page shows the live city. The playback's session is closed when the page is left. The live state has taken every
record all along, so nothing is folded a second time and nothing reloads; the live clock is set to the playhead
first, so a car under way carries on from where it was drawn. Scrubbing while playing ends the playback; a page opened with `?at` has
no live state to join and cannot play.

**Rewinding and speeds.** `J`, `K` and `L` move along one ladder of rates, in multiples of the city's own speed: 8x, 4x, 2x
and 1x backward, a stop, then 0.5x, 1x, 2x, 4x and 8x forward. `L` goes a rung faster forward (a rewind slows to a stop
first), `J` goes a rung slower or faster backward, and `K` stops. From a stop each starts at 1x. A forward rate only scales
the playhead's pace, so the pumps above feed it as before. At 8x on a city running at 16 ticks a second that is 128 ticks
a second, which the pumps have not been measured against.

A state only moves forward, so a rewind refolds. The playback keeps the records of the hour on screen, from its keyframe:
those the seek that made the state read, plus every record played forward since. Going back, it folds a fresh state from
the keyframe to two ticks past the playhead (the lead a forward play keeps) and puts it on screen in place of the old one,
as a scrub does. A refold happens at most every 30 ms. Faster than that the playhead goes on and the state trails it by a
few ticks, and a stop settles it on the tick drawn. Turning forward again resumes the pumps from the offsets of the tick
last folded to.

```mermaid
flowchart LR
    P["Playhead moves back"] --> H{"Hour on hand<br/>covers the tick?"}
    H -->|yes| F["Fold a fresh state from the keyframe"]
    H -->|"no, the hour before was fetched"| S["Switch to it"] --> F
    H -->|"no, not yet"| W["Wait at the keyframe"]
    F --> D["Draw it, fetch the hour before"]
```

The hour before is read ahead. When a rewind starts, and again each time it enters an hour, the playback asks the seeker
for the hour before the one it is in; ending the playback abandons that read. Separately, 400 ms after the past comes to
rest on screen (a seek lands, or a playback is paused), the seeker reads the last tick of the hour before and of the hour
after, so a rewind or an hour step finds them cached. It holds three hours of records per district for this: the one on
screen and one either side. Neither kind of read cancels a seek or is cancelled by one, except that starting a scrub or
leaving the past stops the idle read-ahead. With the hour before on hand the playhead crosses the boundary in the step
that reaches it. Without it, the playhead waits at the keyframe until it arrives. If retention has taken the hour before,
the rewind stops at the oldest tick the log holds and says so. Any other failed read ends the playback and shows the live
city, like any other playback failure. Districts need not keyframe on the same tick: the hour on hand reaches back to the
latest of their keyframes. `J` from the live city steps back 15 minutes, as the left arrow does, and rewinds from there.

**Scrubbing** draws the nearest keyframe on hand while the handle moves, with
the sun and the clock at the handle's hour, and fills in events once it rests.
One seek runs at a time, always for the newest target, and each result is drawn
as it completes, so scrubbing faster than a seek takes still shows the city
moving; a seek is never cancelled by the next move. A target ahead of the city
on screen in the same hour folds only the records after the last one it holds;
any move back refolds from the keyframe (and so replays a construction backwards). The newest record of each district is
trusted for a second between seeks. The bar spans the first hour that can be
started from to the live tip, with days as bands and a tick for every hour.
Arrow keys step 15 city minutes, `Shift` or the page keys an hour, `Home` goes to
the oldest moment and `End` back to live; a release or step within a city
minute of the tip, or Back to live while a seek is still running, ends in the
live city, and the result of that seek is dropped. A seek's result that would
bring the page to an hour whose keyframe is already on screen is dropped too.
The history sessions are opened when the bar is first hovered, focused or
touched, not at page load; the span is read again every 5 s only while the
handle is dragged or the past is shown, and the sessions close after 30 s idle. Notable moments are marked on a row above the bar
([Timeline markers](#timeline-markers)). The pill in the clock reads how long
before the live tip the city on screen is, in city time.

### City stats

The stats panel shows the residents, who is on the road and the buildings by kind for the tick on screen. They are read
from the folded state the scene is drawn from, never from a separate feed, so a scrub, a rewind or a seek changes them
with the picture. `web/src/stats.ts` does the counting.

| Number             | Where it comes from                                                                                                                                              |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Residents          | The residents every district's keyframe lists, added up whenever every district has a keyframe of one tick. Nobody moves in or out, so the total stays the same. |
| On the road        | Residents with a trip that has left by the tick on screen and not yet arrived, split into cars and walkers by vehicle kind.                                      |
| Buildings, by kind | The generated city's lots, changed by the lots the state says differ from it. Trees, plaza props and chimneys are not counted.                                   |

A trip is on the road from its `depart` tick up to, but not including, its arrival tick. The arrival is known when the
`trip` event is folded, from the rebuilt journey. A trip that left before the state's first record has no `trip`
event, so it comes from the keyframe, which lists every resident on the road, and ends at its `arrived` event. That is
what makes the count right straight after a seek. A seek folds one district's records and then the next's, and an
arrival is in the district the traveller reaches, not the one the keyframe names them in, so an `arrived` event the
state cannot place yet is kept until the keyframe that needs it is folded. The page draws such a car only from the resident's next trip (see
[The live view](#the-live-view)), but it counts it.

The state can hold records a tick or two ahead of the one drawn, so the count is asked for the drawn tick and ignores
trips that leave after it. The panel reads the numbers a few times a second, not every frame.

`web/src/stats.test.ts` follows the sim's own log of a morning (07:00 to 09:00, four districts) and compares the
page's count with what the sim says was on the road at every tick, whether the state is folded from the start, holds
records ahead of the tick, or starts at a keyframe as a seek does. The fixture, `web/src/stats-fixture.json`, is
written by a test in `sim/src/world/tests.rs`, which fails when the file is out of date:

```sh
METRO_WRITE_FIXTURE=1 cargo test -p felix-metro-sim the_stats_fixture
```

Residents by activity (at home, at work, asleep) are not shown: only keyframes carry them, once an hour, and the events
between them do not say where a resident is going to stay.

## Building

Builders publish commands (`place road`, `remove road`, `zone`, `build`, `demolish`) to the
city's command stream, a gateway `stamp_sender` stream. The sim applies
commands at the next tick and records the result as a `command` event in the
district it touched, with a hash of the principal. Every change to the city
carries who made it, and the timeline marks each one with the builder's name.

A `built` or `demolished` event is instantaneous in the log. The page spreads it over the next 8 ticks of city time
(`web/src/construction.ts`): a building rises from nothing inside a scaffold from the event's tick, and a demolished one
scales down under a puff of dust. What is drawn is a function of the event's tick and the tick on screen, with no
clock of its own, so a rewind plays it backwards and a seek into the middle of a window shows the right partial state.
`CityState` keeps the event's tick for every lot inside its window (`rising`, `falling`) and drops it after. A keyframe
lists only the finished lot, so a seek whose tick is within 8 ticks after its keyframe also reads the 7 records before
the keyframe, the cheapest way to find a start that came just before it; further on the cost is nothing. The live
join does not, since it has no earlier tick to compare with: a building that went up just before the keyframe a joining
page starts from is drawn finished.

Building is only allowed at the live tip. A builder who scrubs back sees the
past read-only, and building there means forking.

### Roads

A builder can add a street between two intersections and take one away again. `place road` names two nodes
(intersections, bends and dead ends of the road graph, by index) and `remove road` names a segment.

**What `place road` may do.** It adds one straight street segment between two nodes that already exist.

- The nodes are different and share a row or a column, and the segment is at most 12 tiles long.
- No segment already joins them.
- Every tile strictly between them is bare ground: not road and not water, a lot that is empty or has only trees or a
  plaza prop on it, that no resident's day goes to (the same rule as `build`), and with no road on either side of it. So a
  new street never crosses or touches another road, and never makes a node or splits a segment: the graph gains an edge
  and nothing else. The nodes' own tiles get a new neighbour, so a corner can become a T.
- It costs $100 for each tile between the nodes, and the funds must cover it.

A refusal has its own result code (see the table above) and changes nothing. The new segment takes the next segment id,
it is a street, and it is named `Link Road 1`, `Link Road 2`, and so on in the order builders added them.

**What `remove road` may do.** Only a segment a builder added. The generated roads stay, because lots have their doors on
them and residents' days run along them. A removed segment keeps its id: routes in the log name segments by id for
ever, so ids are never reused. It leaves the graph, and its tiles go back to the lots they were. It costs $100. The graph
cannot fall apart, since a built road only ever joins nodes the generated roads already connect.

**Roads and the sim.** `City::add_road` and `City::remove_road` in `core` do all of this to the city (the tiles and their
pieces, the segment list, the adjacency, the names and the hash), and the sim's world calls them. The page rebuilds its
own copy of the city from the log with `City::restore_roads` (see below), which lays the same roads by the same code.
Road upkeep counts the segments that are in the graph, so a built road costs $1 a tile a day and a removed one nothing.
Park land that a road covers stops costing park upkeep.

**Replanning.** A trip is planned on the graph as it is, so a road added later only changes the trips that start after
it. A removed road is different: a vehicle may be on it or about to be. The command is applied before its tick is
stepped, and that step plans again every vehicle on the road whose remaining route, from the leg it is on, includes the
removed segment; its district writes a `replan` event. The vehicle is moved to the node at the end of the leg it is on,
and drives a new route to the same door from there, as the same kind of trip (a walker stays one). The jump is at most
the length of one segment (a built one is at most 12 tiles) and happens in one tick, which is better than a car on a
road that is gone. The graph stays connected, so a new route should always exist; if none is found the sim logs a
warning and the vehicle keeps its old route. A route is planned from a node
as a trip from a door at that end of the first generated segment that meets the node, so the page and the sim agree on it
without knowing which roads were removed when. The `replan` event is written in the district the vehicle is in. No
position the sim writes after the removal is on a removed segment.

**The log.** An added or removed road is a `roadwork` event (extended kind 6) in the district of the segment's node a,
next to the `command` event and the `ledger` event that paid for it. Keyframes list every road a builder added, as above.
A page that starts from a keyframe, and a sim that restarts from one, therefore know every segment id, the live ones and
the removed ones, and rebuild the city by laying the live ones in id order. The restart also reads `replan` events when it
looks for the trip a vehicle on the road is on.

**The page.** It keeps the roads in its `CityState` the way it keeps buildings, from keyframes and `roadwork` events,
and `Metro.setRoads` gives core's copy the same roads so a trip or a replan on a built segment resolves. Road tiles are
redrawn when the set changes. A `replan` ends the vehicle's drawn trip and starts the new one at the node. A rewind folds
from a keyframe, so a road built after the tick on screen is not there, and a road removed after it is.

A seek folds one district's records at a time, so two things can come out of order. A trip can run on a road whose
district is folded later, so the seek first tells the state every road its records name (`CityState.foresee`), and core
resolves trips with those; the roads drawn still follow the records taken. And a `trip` event can be folded after the
`replan` that took it over, or a `replan` after the resident's next trip. The state keeps each resident's latest replan
tick, and an older trip or replan does not replace the newer one. The live city and a moment on screen share one core
`Metro`; it keeps the last few cities it laid, so switching between their road lists does not copy the city again.

**Known limits.**

- The council counts a replanned trip's travel time from the replan tick, not from when the trip first left.
- After a restart, a replanned trip is matched to its schedule block by the replan tick, so where two blocks lead to the
  same lot the restart picks the one due most recently before it.

### The page's building tools

The page sends `build`, `demolish`, `place road` and `remove road`; it does not send `zone` yet. A tool is picked from the
overlay (`web/src/ui/build-bar.ts`), the lot under the pointer is found by `web/src/placement-view.ts`, and
`web/src/placement.ts` decides whether the command may go and sends it. [The overlay page](ui.md#the-building-tools)
describes the pieces; this is what they rely on.

- **Only at the live tip.** The tools are off unless the page is showing the live city. That means no earlier moment
  and no scrub in flight, a live connection, and a session that may publish. A sign-in without the right still joins
  the city: the gateway lists the command stream among the `missing` resources of its `hello`, and the page reads
  the tools' state from that. Going back in time puts a held tool away.
- **The sim's own rules, ahead of the sim.** The page offers bare lots of the development area to `build` and the
  buildings on them to `demolish`, and turns away anything else with a reason in words, without sending. The sim
  refuses more than that (a home, a workplace and a park that residents go to), but it can only know which lots those
  are by running every resident's schedule, which the page does not. The development area is exactly the lots none of
  them use, so the page's rules are never looser than the sim's. A refusal that gets past anyway comes back as a result
  code (`web/src/build.ts` has the sentence for each). Roads follow the same idea: core's `Metro.roadCheck` gives the
  land rules on a copy of the city with the live roads laid, and the page offers a road only over bare lots that are
  cleared ground or filler with no door, which nobody's day goes to. In the stock 2 by 2 cities that leaves one road
  each (harbor's nodes 6 and 7, pinecrest's 65 and 75), and the sim turns the rest away with its own codes.
- **Sent as a record, answered by an event.** The record is the one in the table above, published to the gateway's
  `commands` alias with `ack`. The acknowledgement says Felix has the record, not that the sim applied it. The answer is
  the `command` event the live state hands out as it takes records, matched on the command id, which the page draws at
  random (the event's principal is a hash of the sign-in's subject, which the page does not know). Until the event
  arrives the lot is held, so a second click does not send a second command. After 20 seconds with no event
  the page says so and frees the lot; the command may still go through.
- **The ghost is the page's.** It is drawn from the tool's building, rotation and lot and is never part of the city's state: a
  building appears only when the `built` event arrives, and then rises in its scaffold like anyone's. A road's ghost is
  tiles laid between the two crossings, and the road is drawn only when the `roadwork` event arrives.
  A building faces its street until the builder turns it (`R`), because a lot's `facing` is the way its door opens.

#### What zones need

`zone` is still not carried out:

- `zone` carries a lot and a zone number, but no record has a field for a lot's zone, so there is nothing
  for a `zoned` change to be written to or a keyframe to list. The zone also decides which lots count as homes, shops,
  offices and factories when residents' days are made, so the sim must say what a new zone does to the lots already
  built on it and to the schedules that send people there.

## Branching

A fork is a new city that starts as a copy of its parent's past and then lives on its own. Its name is the parent's,
a `~` and a name the builder chose: `harbor~bridge-closed`. Forking a fork gives `harbor~bridge-closed~night-shift`.
A fork has the parent's seed (the part before the first `~`, see [City layout](#city-layout)), so it is the same
city to begin with. Nothing is shared afterwards: a command on the fork never reaches the parent and the other way
round.

**Sending one.** A `fork` command (tick, name) goes to the parent's command stream like a build, so whoever may
build in the parent may fork it. The sim applies it between ticks. It is refused, with a result code from the table
in [Commands and the registry](#commands-and-the-registry), when:

- the name is not 1 to 32 characters of `a-z`, `0-9` and `-` (result 16);
- `<parent>~<name>` is over 64 bytes, so a fork too deep to name (17);
- the tick has not happened yet: it must be at or before the last tick the parent committed (18);
- the parent already has a fork of that name, made or being made (19);
- the parent's logs no longer hold their first records, because retention trimmed them, so there is nothing to copy
  from tick 0 (20);
- the root city already has the most forks the sim allows, forks of forks counted (21);
- this sim has no way to create streams (7, as before).

An applied command records a `forked` event (extended kind 7: tick varint, the fork's name, the principal hash) in
district 0 of the same tick, after the `command` event. That event is what the fork is made from, and the timeline can
mark it.

**What is copied.** The fork's log holds the parent's whole history up to the fork tick: each district's records from
tick 0 through the fork tick are copied into the fork's own stream, in order, with these changes. A `command_cursor`
event names a position on the parent's command stream, so it is rewritten to 0, the start of the fork's own. The
`epoch` and `wall_us` stay as they were. The parent's `forked` events are left out, so a fork's timeline marks only
the forks made from it, and a restarted fork never takes a sibling for its own child (a city resumes only forks whose
name is its own plus one part). Because the copy starts at tick 0 and every district commits one record
per tick, a tick's offset is the log's first offset plus the tick. A Felix log does not start at 0, and two logs may not
start at the same offset, so the copy moves each record's `keyframe_offset` by the difference, and the `keyframe` state
key is written with the new offset.

The other design is to start the fork's log at the keyframe at or before the fork tick and have the page stitch the
parent's earlier history on in front. It writes about an hour of records instead of the whole past. It was not chosen
because a restart reads four city hours back from the newest keyframe to find the trips under way, a seek before the
first keyframe would need the parent's stream, and the fork would depend on the parent's retention, which the done
condition ("owes the parent nothing") rules out. The cost of the copy is one commit per district per tick, the same
burst a new city's warm-up makes (a day and a half of ticks takes seconds to tens of seconds); it is paid once per
fork, in the background, while the parent keeps ticking.

**Starting the fork is a restart.** Once the copy is complete, the fork city is opened like a city with history: the
world is rebuilt from the newest keyframe at or before the fork tick and the records after it (see [Restart](#restart)),
and stepping carries on from the tick after. So the fork's world at its fork tick equals the parent's by the same
guarantee a restart gives, and whatever else the restart learns to restore, a fork gets too. The fork runs at the speed
the parent had at the fork tick; a fork of a tick at which the parent was paused starts paused and waits for a `speed`
command. Its first command stream offset is 0.

```mermaid
flowchart TD
    A["fork command applied<br/>in the parent's tick"] --> B["forked event in district 0<br/>(committed with the tick)"]
    B --> C["create metro.events.&lt;fork&gt; and<br/>metro.commands.&lt;fork&gt;, with access"]
    C --> D["copy each district's records<br/>tick 0 to the fork tick"]
    D --> E["write the forked record<br/>to the registry"]
    E --> F["open the fork like a restart;<br/>it ticks on its own"]
```

**Where the streams come from.** A client cannot create a Felix stream, only the control plane can, and the sim holds
no control plane credential. The sim asks a provisioner it is configured with (`SIM_FORK_PROVISION_URL`), which creates
the two streams (one shard per district for the events) and gives the fork the same access as its root city. The sim
treats the answer as "ready" and does the rest. A sim started without the setting refuses `fork` with result 7. The dev
stack runs a small provisioner (`dev/provision.mjs`) and gives the sim role a grant on every stream of the namespace,
because a Felix token lists the streams it was minted for and a new stream is covered only by a wildcard.

**Names at the gateway.** The gateway keeps scope values to letters, digits, `-` and `_`, so `~` cannot be in a
stream name or a join. A fork's streams and its join name replace each `~` with `_`: `harbor~bridge-closed` is
`metro.events.harbor_bridge-closed`. No city name has an `_` (the sim refuses one in `SIM_CITIES` and `SIM_ON_DEMAND`), so the mapping is one to one. The
registry and the page's picker still show the lineage name; `felixName` in the web app and `felix_name` in the sim
convert.

**Access.** A fork is visible to everyone who can watch its root city and can be built in by everyone who can build
in it: the provisioner grants the root's watch and build roles on the fork's streams. A fork of a fork uses the root's
roles too, because a Felix grant names one stream or all of them and cannot name "every stream that starts with
`harbor_`". The forking principal is recorded in the `forked` event and in the registry record, which gains a
`principal` field (the same hash a `command` event has).

**Exactly once, and a fork that was half made.** The `forked` event is committed with the tick that applied the
command, so it is written once however often the sim restarts. Everything after it is derived from the log and can be
done again safely, in this order, so the registry record is what makes a fork exist:

- Creating streams and giving access is repeatable.
- The copy resumes at each district's tail and writes with `commit_if` at the offset it expects, so a record is never
  written twice and a second copier is refused.
- The registry write is the last step, and a record sent twice lists the name once.

A sim that restarts reads its parent city's history, finds the `forked` events in the part it reads, and does again
whatever the registry does not list. It then starts every fork the registry lists. A fork still unfinished when more
ticks than the restart reads back (five city hours) had passed is not found again; sending the same command again
finishes it. A copy that already holds records past the new fork tick is refused with an error in the log, because the
fork would hold a history the parent never had at that tick.

**Limits.** The copy starts at tick 0 of the parent, so a parent whose retention has trimmed the front of any
district's log cannot be forked: the command is refused with result 20 when it is read, instead of being applied and
then failing to copy. Keep the parent's retention longer than the history worth branching from. A fork's own copy owes the parent nothing, so trimming the parent later does not touch forks already made.

**Cost.** Every fork is a city that ticks, at 4 ticks a second unless paused, and keeps its own copy of the history.
A pause (a `speed` command, or the operator's endpoint) is how to leave one idle. Because each fork costs that much,
one root city may have at most 8 forks, forks of its forks included (`SIM_MAX_FORKS_PER_CITY` changes it); the next
`fork` is refused with result 21. Forks that already exist count, so a lowered limit stops new forks without removing any.

**Side by side.** The parent and fork can be shown with their timelines locked to the same tick. That is the page's
part ([Seeking](#seeking) works on the fork's stream like any city's).

## Rendering

- **Three.js**, plain TypeScript, no UI framework, built with Vite.
- **Kenney city kits** (Roads, Commercial, Suburban, Industrial, Car Kit): CC0, one consistent style, restyled by material name to one palette.
- **Instanced meshes** for cars and people, so a rush hour of hundreds costs the draw calls of a handful ([how](art.md#cars-and-walkers)). Trees and repeated buildings are still one object each.
- **Distance haze**: a depth-of-field pass that blurs only what lies beyond a wide sharp band past the focus, with saturated colour, so the city reads sharp up close and softens toward the horizon.
- **A camera you can move.** Turn, tilt, slide and zoom with a mouse, trackpad, touch or the keyboard, kept inside the city. See [the camera](art.md#camera).
- **Day and night from the tick.** Sun angle, sky, street lights and window lights all follow the city clock, live and while scrubbing.
- **Quality tiers** so the look degrades before the frame rate does. The target is 60 fps at 20,000 residents on a laptop iGPU.
- **A small overlay** of glass panels over the city: the Felix Metro chip and city picker, the clock, the timeline, and a settings sheet with a key list. It is plain markup and TypeScript in `web/src/ui/`, and `docs/ui.md` has its kit and rules.

How it looks gets its own note, `docs/art.md`, and a style frame, in M0.

## Build order

| M   | Milestone                                                                                       | Proves                                               |
| --- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| 0   | The look, locked: style frame, asset pipeline, tilt-shift, day/night, instancing, quality tiers | It looks good at 60 fps before anything is simulated |
| 1   | A live city: `core`, the sim committing district ticks, the dev stack, the browser drawing live | Trips flow through Felix and look right              |
| 2   | Time travel: keyframes, seeking, the timeline, rewind then follow                               | Demonstrations 1 and 2, the headline                 |
| 3   | Follow a life: pick a resident or car, see their day; markers for notable events                | Per-entity history from the same log                 |
| 4   | Build: commands, placement tools, attribution                                                   | One authority applies everyone's edits               |
| 5   | Branching timelines: fork, side by side                                                         | Demonstration 5                                      |
| 6   | Scale and failover: 20,000 residents, 16 districts, sim restart, broker loss                    | Demonstrations 3 and 4                               |
| 7   | Self-hosting: images, compose, Helm, releases                                                   | Anyone can run it                                    |

**M0 comes first on purpose**, for the reason felix-arena gives: looking very
good is the requirement most likely to fail late, so the look is fixed before
anything is built inside it.

## Risks, and what this surfaces in Felix

- **Interpolation drift.** A car drawn by interpolation can disagree with where the sim thinks it is if the sim changes its plan without a `replan`. Every change of plan is an event, and the client trusts the log over its own guess.
- **Retention.** History is bounded by one broker's disk. At 1 GB a day that is weeks, but tiered storage that Felix can read back would make it unbounded. Until then the dev stack (`dev/seed.mjs`) keeps each stream for 7 days or 1 GiB, whichever is reached first, and everything older is gone, so a page asked for an older tick says the log no longer holds it.
- **Scope.** No feature that does not serve one of the five demonstrations or the look.

**Felix gaps this design runs into**

1. **The page does not use the gateway's time lookup yet.** The gateway exposes `offset_for_time` behind its `time` feature, but the page still estimates and corrects when it seeks. Using it makes a seek one lookup per district.
2. **Per-shard subscribe through the gateway.** Done: the gateway's `read` and `subscribe` take a shard, and the page subscribes to each district's shard (`live.ts`). Kept here because it was a gap when the design was written.
3. **Tiered storage has no read path.** Offloaded segments cannot be read back, so history older than local retention is gone. Felix tracks the work in [felix#172](https://github.com/GetFelix/felix/issues/172) (offload and cold-tier reads); this project does not enable tiered storage until reads work.
4. **A commit is not idempotent.** A retried tick can land twice; readers dedupe on `(epoch, district, tick)`.

**Open questions**

- [ ] One keyframe per city hour, or adaptive (more often when a lot changed)?
