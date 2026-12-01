# Cat calorie & weight tracker — implementation spec

## Purpose

A small, local-only web app to track a single cat's (Macchiato, aka "Mac") daily
calorie intake against a computed target, and to track his weight over time as
he works toward a target weight. Single household, single user (occasionally
two — see multi-caregiver note below), no cloud dependency.

## Non-negotiable constraints

- Runs entirely on one laptop. No external hosting, no cloud database.
- Accessible from any device (phone, tablet, other laptop) on the same home
  WiFi network via the laptop's LAN IP or an mDNS hostname.
- No authentication. Trusted home network only.
- Single cat, single user profile. Do not build for multi-cat or multi-user.
- Wet food only for MVP. Do not build kibble-specific UI (e.g. cup-based
  portioning) — the data model already supports it via `kcal_per_gram`, so
  this is a fast follow, not a redesign, if it's ever needed.

## Stack

- **Server**: Node.js + TypeScript + Express. Serves both the built frontend
  (static files) and the JSON API from a single process/port in production.
- **Database**: SQLite via `better-sqlite3`. Single file (`cat.db`), not
  checked into version control.
- **Client**: React + TypeScript, built with Vite.
- **Dev workflow**: Vite dev server (HMR) with `/api` proxied to Express on a
  separate port. Production is a single `npm run build && npm start` that
  serves everything from Express on `0.0.0.0:3000`.
- **Monorepo layout** (npm workspaces):

```
cat-tracker/
├── server/
│   ├── src/
│   │   ├── index.ts          # Express app, binds 0.0.0.0
│   │   ├── db.ts             # better-sqlite3 setup + schema migrations
│   │   ├── calorie.ts        # rer(), dailyTarget(), remainingBudget(),
│   │   │                     # gramsForServing(), weightTrend(),
│   │   │                     # weightProgress()
│   │   └── routes/
│   │       ├── foods.ts
│   │       ├── feedings.ts
│   │       ├── weight.ts
│   │       └── status.ts
│   └── tsconfig.json
├── client/
│   ├── src/
│   │   ├── App.tsx            # bottom tab bar; current tab in the URL hash
│   │   ├── styles.css         # all styling, light + dark — see "UI and styling"
│   │   ├── ui.tsx             # shared components: PageHeader, Banner,
│   │   │                      # ProgressBanner, useToast, date/rate formatting
│   │   ├── pages/TodayScreen.tsx
│   │   ├── pages/WeightScreen.tsx
│   │   └── pages/FoodsScreen.tsx
│   ├── vite.config.ts
│   └── tsconfig.json
├── shared/
│   └── types.ts               # Food, FeedingEvent, WeightLog, CatProfile,
│                               # StatusResponse — imported by both sides
├── cat.db                     # gitignored
└── package.json
```

## UI and styling

- **No component library.** The app is used mostly on a phone, so the
  screens are hand-built around a bottom tab bar (Today, Weight, Foods).
  All styling lives in `client/src/styles.css`; small shared pieces
  (`PageHeader`, `Banner`, `ProgressBanner`, `useToast`) live in
  `client/src/ui.tsx`. Don't add a component library or CSS modules.
- **Theme**: CSS custom properties at the top of `styles.css`, with a
  `prefers-color-scheme: dark` block overriding them — every color comes
  from a variable, so both themes stay in step. Fonts (Bricolage Grotesque,
  Figtree, Martian Mono) load from `client/index.html`, which also sets the
  safe-area viewport and home-screen settings.
- **Numeric entry** (grams, kg) uses plain inputs with
  `inputMode="decimal"` so phones open their number keyboard — no
  on-screen keypad.
- **`progressFlag` display** uses the `--warn`/`--bad` variables only — do
  not invent other warning colors. Mapping: `too_fast` and `reversing` are
  `bad`, `stalled` is `warn`, `null` shows nothing. `too_fast` and
  `reversing` are opposite problems (losing too fast vs. not losing at all)
  and share a color, so distinguish them by title:
  - `too_fast` → "Losing too fast"
  - `reversing` → "Gaining weight"
  - `stalled` → "Progress stalled"

## Data model

```sql
CREATE TABLE foods (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  kcal_per_gram REAL NOT NULL,
  category TEXT NOT NULL DEFAULT 'wet',  -- 'wet' | 'dry' | 'treat'
  notes TEXT,
  archived INTEGER NOT NULL DEFAULT 0,   -- hidden from the picker, kept for history
  meal_share REAL                        -- share of meal kcal in the split; NULL = not split
);

CREATE TABLE weight_log (
  id INTEGER PRIMARY KEY,
  date TEXT NOT NULL,             -- ISO date, YYYY-MM-DD
  weight_kg REAL NOT NULL,
  notes TEXT
);

CREATE TABLE feeding_events (
  id INTEGER PRIMARY KEY,
  timestamp TEXT NOT NULL,        -- ISO datetime
  food_id INTEGER NOT NULL REFERENCES foods(id),
  grams REAL NOT NULL,
  meal_slot INTEGER,              -- legacy, no longer written (see FEEDING_TIMES)
  is_treat INTEGER NOT NULL DEFAULT 0,
  is_put_back INTEGER NOT NULL DEFAULT 0 -- grams returned to the fridge; subtracted from consumed
);

CREATE TABLE cat_profile (
  id INTEGER PRIMARY KEY CHECK (id = 1),   -- enforce single row
  target_weight_kg REAL,
  life_stage_factor REAL NOT NULL DEFAULT 1.2,  -- neutered adult default
  goal TEXT NOT NULL DEFAULT 'weight_loss',     -- 'weight_loss' | 'maintenance' | 'weight_gain'
  manual_override_kcal REAL                     -- NULL = use the formula; set = use this instead
);
```

`manual_override_kcal` exists so a human (you, or the vet) can override the
computed target — e.g. "actually feed him 195 today" — without touching code
or waiting on a deploy. It's edited directly via `sqlite3`, same as the rest
of `cat_profile`. This is deliberately a manual lever, not something the app
sets automatically in response to `progressFlag` — see the calorie engine
section below.

Foods are added and edited directly via `sqlite3 cat.db`; the Foods screen
only lists them and archives/unarchives (see UI screens). Archiving rather
than deleting keeps past feedings' names and calories intact.
`cat_profile` has no UI at all — `sqlite3` only.

**Meal split.** Meals can be split between foods by calories — e.g. Mac's
Gamebird and Purina OM at 0.5 each — by setting `meal_share` on those foods
via `sqlite3` (shares are normalised over unarchived foods that have one, so
0.6/0.4 or 3/2 both work). `mealSplit()` in `calorie.ts` gives each split
food its share of the day's *meal* calories (the target minus treats and
any non-split food), less what's been logged of that food today, capped at
what's left overall. Each food counts its own feedings left from its own
entries, so logging one food at lunch doesn't move the other's suggestion
on to dinner. Because the split is per day, an uneven meal is evened out
over the rest of the day. Split foods' `suggestedGramsPerFood` come from
here; foods outside the split keep the single-food calculation.

`FEEDING_TIMES` (in `calorie.ts`, default `["07:00", "12:00", "18:00"]`) is a
server-side TypeScript constant, not a database value and not
user-configurable in the UI. Mac grazes, so entries aren't tied to meals:
each time opens a window running to the next time (the first also reaches
back to midnight), and everything served in a window — top-ups included —
counts as one feeding. Changing the schedule is a
one-line code edit + restart.

## Calorie engine (`server/src/calorie.ts`)

```ts
function rer(weightKg: number): number {
  return 70 * Math.pow(weightKg, 0.75);
}

const WEIGHT_LOSS_TARGET_FACTOR = 0.8; // applied directly to RER at target weight,
// not stacked on life_stage_factor — see below
const SAFE_FLOOR_FACTOR = 0.7; // minimum intake as a fraction of RER at *target*
// weight — placeholder until the vet confirms a factor; see "Safety checks"

interface DailyTargetResult {
  kcal: number;
  safeFloorKcal: number; // SAFE_FLOOR_FACTOR * rer(target weight, else current)
  belowSafeFloor: boolean; // kcal < safeFloorKcal
}

function dailyTarget(
  currentWeightKg: number,
  profile: CatProfile,
): DailyTargetResult {
  let kcal: number;

  if (profile.manual_override_kcal != null) {
    kcal = profile.manual_override_kcal;
  } else if (profile.goal === "weight_loss") {
    // Anchored to goal weight, not current weight — an overweight cat's RER
    // is overestimated by using current weight, since the extra mass isn't
    // metabolically active the way lean mass is. The target stays fixed for
    // the duration of the diet; weigh-ins feed weightProgress() as a safety
    // check, not this formula. See "Weigh-ins and the calorie target" below.
    //
    // Uses WEIGHT_LOSS_TARGET_FACTOR directly against RER at target weight —
    // deliberately does NOT also multiply by life_stage_factor. That factor
    // represents maintenance energy for a healthy-weight cat; stacking it on
    // top of the weight-loss factor compounds two adjustments meant to be
    // alternatives, not multiplicands, and would silently shift the
    // weight-loss target if life_stage_factor is ever retuned for an
    // unrelated reason (e.g. an activity-level change).
    const targetWeight = profile.target_weight_kg ?? currentWeightKg;
    kcal = rer(targetWeight) * WEIGHT_LOSS_TARGET_FACTOR;
  } else if (profile.goal === "weight_gain") {
    // TODO: not yet implemented — falls through to the maintenance
    // calculation below. Needs its own surplus factor (analogous to
    // WEIGHT_LOSS_TARGET_FACTOR) before this goal is usable; confirm the
    // value with the vet rather than guessing one in code.
    kcal = rer(currentWeightKg) * profile.life_stage_factor;
  } else {
    // maintenance
    kcal = rer(currentWeightKg) * profile.life_stage_factor;
  }

  const safeFloorKcal =
    SAFE_FLOOR_FACTOR * rer(profile.target_weight_kg ?? currentWeightKg);
  return { kcal, safeFloorKcal, belowSafeFloor: kcal < safeFloorKcal };
}

function remainingBudget(
  dailyTargetKcal: number,
  todaysEvents: FeedingEvent[],
  foods: Food[],
): number {
  const consumed = todaysEvents.reduce((sum, e) => {
    const food = foods.find((f) => f.id === e.food_id)!;
    const kcal = e.grams * food.kcal_per_gram;
    // Leftovers put back in the fridge were logged as served but never
    // eaten, so they come back off today's total.
    return e.is_put_back ? sum - kcal : sum + kcal;
  }, 0);
  return dailyTargetKcal - consumed;
}

function gramsForServing(
  remainingKcal: number,
  feedingsLeftToday: number, // from feedingsLeft(todaysEvents, now)
  selectedFood: Food,
): number | null {
  if (feedingsLeftToday <= 0) return null; // no feedings left to suggest a portion for
  if (remainingKcal <= 0) return null; // budget used up
  const kcalThisServing = remainingKcal / feedingsLeftToday;
  return kcalThisServing / selectedFood.kcal_per_gram;
}

/* UI note: when gramsForServing returns `null`, hide the suggested-grams readout on the
Today screen. A treat can still be logged manually with a typed-in grams
value — it just won't have a computed suggestion. */

const EWMA_SPAN_DAYS = 10;
const EWMA_ALPHA = 2 / (EWMA_SPAN_DAYS + 1); // same convention as pandas ewm(span=...)
const SHORT_TREND_DAYS = 14;
const LONG_TREND_DAYS = 28;
const MIN_TREND_WEIGHIN_DAYS = 4; // warm-up: no rate until there's enough history
const MIN_TREND_SPAN_DAYS = 10;

// Time-aware EWMA: the smoothing factor is compounded over the days since the
// previous weigh-in, so irregular weigh-ins are weighted by elapsed time, not
// by row. With daily weigh-ins this matches pandas ewm(span=10, adjust=False).
// Same-day readings are averaged into one point. Used for the "Avg weight"
// readout and the chart — not for the progress flag.
const weightEwma = (logs: WeightLog[]): EwmaPoint[] => {
  // for each date in order:
  //   alpha = 1 - (1 - EWMA_ALPHA) ** daysSincePrevious
  //   ewma  = prevEwma + alpha * (weight - prevEwma)
};

interface WeightTrend {
  rate: number; // fraction of body weight lost per week (negative = gaining)
  margin: number; // half-width of the 90% confidence interval on `rate`
}

// Least-squares line through the raw weigh-ins (same-day readings averaged)
// of the last `windowDays`, as a weekly fraction of the window's mean weight,
// with a 90% interval from the slope's standard error (Student's t). Null
// until the window holds MIN_TREND_WEIGHIN_DAYS weigh-in days spanning
// MIN_TREND_SPAN_DAYS.
const weightTrend = (
  logs: WeightLog[],
  windowDays = LONG_TREND_DAYS,
): WeightTrend | null => { /* ... */ };
```

**Why a regression with a range, over two windows**: Mac's day-to-day
readings scatter ~50 g around the trend, even with daily pre-breakfast
weigh-ins — more than a whole week's healthy loss (0.5%/week of 8 kg is
40 g). A rate taken from two points, or from a one-week change in a smoothed
average, mostly measures that noise. A regression over a longer window plus
a confidence range lets the flag tell "barely moving" apart from "too noisy
to say yet". The two windows trade off differently (simulated at 50 g
scatter, daily weigh-ins):

- **28 days** is the trend shown on screen and the main stall check. A
  14-day window flagged a steady 0.3%/week loss on only ~1 day in 6, so a
  whole month of slow loss in Nov 2026 went unflagged; 28 days flags it ~2
  days in 3, a full stall always, and never flagged a healthy 0.75%/week.
- **14 days** reacts sooner to a sudden change: "too fast" in ~9 days
  instead of ~15 (rapid loss is the safety risk), and a full stall after a
  good stretch in ~12 days instead of ~18.

**Safety flag, not auto-correction**: each trend feeds a small classifier.
A flag is only raised when the *whole* 90% range is past a threshold — 95%
confident on that side — so a wide range never raises one:

```ts
function progressFlag(
  trend: WeightTrend | null,
  goal: CatProfile["goal"],
): "too_fast" | "stalled" | "reversing" | null {
  if (trend == null || goal !== "weight_loss") return null;
  const low = trend.rate - trend.margin;
  const high = trend.rate + trend.margin;
  if (low > 0.02) return "too_fast"; // losing >2%/week
  if (high < 0) return "reversing"; // gaining
  if (high < 0.005) return "stalled"; // <0.5%/week — barely moving
  return null;
}

// Combines the windows: "too_fast" from the 14-day trend first (safety);
// otherwise any flag from the 28-day trend; otherwise "stalled"/"reversing"
// from the 14-day trend. Returns the trend behind the flag, or the 28-day
// trend when there's no flag.
function weightProgress(
  logs: WeightLog[],
  goal: CatProfile["goal"],
): { trend: WeightTrend | null; flag: ProgressFlag } { /* ... */ }
```

`/api/status` and the weight endpoints return `weeklyLossRate` and
`weeklyLossRateMargin` (the `trend` from `weightProgress`) alongside
`progressFlag`. The UI banner (Today and Weight screens) renders for any
non-null flag — `too_fast`/`reversing` in red, `stalled` in yellow. There
is no "on track" banner; when no flag is set, the Weight screen shows a
dimmed one-line trend readout with the ± range instead (or a warm-up note
while `weeklyLossRate` is null). Above the banner/trend line, the Weight
screen always shows the latest EWMA value (`smoothedWeightKg`) as "Avg
weight" once there's at least one weigh-in. The app never auto-adjusts
`dailyTarget()` in response to a flag; any of these three states is a cue
for the vet or `manual_override_kcal`, not an if-statement. (0.5%/week as
the "stalled" cutoff is a starting point — worth confirming with the vet,
same as the 2% ceiling.)

After a change to the calorie target, the 28-day trend takes about two
weeks before it is mostly weigh-ins from the new diet; until then a
"stalled" flag mostly describes the old one.

## Safety checks on the calorie target

Too little food risks hepatic lipidosis in cats, mainly two ways, and the app
checks each separately:

1. **Eating too little in absolute terms** (protein and nutrient
   shortfalls). Weight data can't answer this, so it's a clinical rule:
   `belowSafeFloor` when the target is under `safeFloorKcal`, 0.7 × RER at
   **target** weight (current weight if no target is set). It's anchored to
   target weight for the same reason the weight-loss formula is — RER at an
   overweight cat's current weight overstates his need. (It used to be
   current weight, which put the vet's own 226 kcal prescription for Mac
   below the floor every day.) The 0.7 factor is a placeholder to confirm
   with the vet. The formula's own weight-loss target (0.8 × RER at target)
   is always above it, so in practice this catches a low
   `manual_override_kcal`.

2. **Losing weight too fast.** This one comes from Mac's own data. The
   `too_fast` progress flag measures it after the fact; before the fact,
   the app estimates his maintenance energy and predicts the loss rate at
   today's target:

```ts
const KCAL_PER_KG_LOST = 7000; // mostly adipose tissue; estimates ~5,000–8,000
const MIN_INTAKE_COVERAGE = 0.75; // share of the window's days with feedings logged

// Energy balance over the 28-day trend window: average logged intake (days
// with nothing logged are left out, not counted as zero) plus the energy of
// the weight lost. Intake runs from the window's first weigh-in day to the
// day before its last, since a weigh-in reflects food up to the day before.
// Null without a trend or with too few days logged. `margin` carries the
// trend's 90% interval only.
function estimateMaintenance(
  trend: WeightTrend | null,
  intake: DailyIntake[],
): { kcal: number; margin: number; intakeKcal: number } | null;

// Weekly fraction of body weight to expect at `targetKcal`.
function predictedLossRate(maintenance, targetKcal: number, weightKg: number): number {
  return ((maintenance.kcal - targetKcal) / KCAL_PER_KG_LOST) * 7 / weightKg;
}

// Same 2%/week line as too_fast; uses the central estimate.
const predictedTooFast = (rate: number | null) => rate != null && rate > 0.02;
```

On Mac's November data this gives maintenance ≈ 266 ± 13 kcal/day and
~0.5%/week at 224 kcal. Caveats: the estimate is only as good as the
feeding log (missed entries make maintenance look lower), assumes a steady
intake (for about two weeks after a calorie change it still mostly
describes the old diet), and inherits any error in food labels' kcal
figures. Like the progress flag, neither check changes `dailyTarget()` —
they warn, and a human decides.

## Weigh-ins and the calorie target

Weigh-ins do **not** automatically recompute `dailyTarget()`. The formula is
anchored to `target_weight_kg` (goal weight) for the entire weight-loss
period, not to whatever the most recent `weight_log` entry says. This is
intentional: RER computed from an overweight cat's _current_ weight
overestimates his true metabolic need, since excess fat isn't metabolically
active the way lean mass is — the standard approach is to calculate off the
goal weight from day one and hold it there.

New weigh-ins still matter — they feed `weightProgress()`, which is a
monitoring signal, not a formula input. If the observed rate drifts too far
from what the fixed target implies (either too fast or stalled out), that's
a cue for a human to reassess — via a vet visit or by setting
`manual_override_kcal` directly — not something the app should decide on its
own by silently recalculating.

`currentWeightKg` passed into `dailyTarget()` is the most recent
`weight_log` entry by date. If `weight_log` is empty and
`target_weight_kg` is also unset on `cat_profile`, there's nothing to
anchor the weight-loss formula to — the seed script should set
`target_weight_kg` directly, or log an initial weight, before first use.

## Day boundary

All "today" queries filter by calendar date, not a rolling 24-hour window:

```sql
WHERE date(timestamp) = date('now', 'localtime')
```

Single machine, single local clock — no timezone handling needed beyond this.

## Input validation

`POST /api/feedings` and `POST /api/weight` reject non-positive `grams`
/ `weight_kg`, a `food_id` that doesn't exist in `foods`, and a feeding
marked both treat and put-back, returning a 400 with a short error message.
`PATCH /api/foods/:id` requires a boolean `archived` (400) and an existing
food (404). Nothing fancier needed for MVP — just
enough that a mistyped value doesn't silently corrupt a day's log.

## Multi-caregiver behavior

No client-side caching of `remainingBudget` or any derived value. Every
screen fetches current state from the server on load and re-fetches after
any mutation (logging a feeding, logging a weight). This is required, not
optional — it's what makes it safe for two people to feed Mac from separate
phones without double-feeding him.

## API endpoints

| Method | Path                            | Purpose                                                                        |
| ------ | ------------------------------- | ------------------------------------------------------------------------------ |
| GET    | `/api/foods`                    | List all foods, archived included                                              |
| PATCH  | `/api/foods/:id`                | Set `archived` (`{ "archived": true }`); returns the updated food list         |
| GET    | `/api/status`                   | Today's target, `safeFloorKcal`, `belowSafeFloor`, remaining budget, feedings left, suggested grams per food, `weeklyLossRate`, `weeklyLossRateMargin`, `progressFlag`, `smoothedWeightKg`, `currentWeightKg`, `maintenanceKcal`, `maintenanceMarginKcal`, `predictedLossRate`, `predictedTooFast`, `mealSplit` (per split food: `share`, `remainingKcal`, `nextServingGrams`) |
| POST   | `/api/feedings`                 | Log a feeding event (food, treat or put-back); returns updated `/api/status` plus the new row's `feedingId` (for Undo) |
| GET    | `/api/feedings?date=YYYY-MM-DD` | List feeding events for a date (defaults to today)                             |
| DELETE | `/api/feedings/:id`             | Delete a feeding event (Undo, or a mis-logged entry); returns updated `/api/status` |
| GET    | `/api/weight`                   | List weight log entries, most recent first                                     |
| GET    | `/api/weight/smoothed`          | The EWMA curve (`{ date, ewma }`, oldest first) for the Weight chart           |
| POST   | `/api/weight`                   | Log a new weight entry; returns updated `weeklyLossRate`, `weeklyLossRateMargin`, `progressFlag`, `smoothedWeightKg` |
| DELETE | `/api/weight/:id`               | Delete a mis-logged weight entry; returns the same progress fields as `POST`   |
| GET    | `/api/profile`                  | Get the (single) cat profile row                                               |

No create/edit for `foods` and nothing that writes `profile` — edit those
via `sqlite3` directly, they change rarely. `feedings` and `weight_log` get
`DELETE` since hand-typed grams/weights are the likely source of typos, and
losing an evening's log to a fat-fingered entry isn't acceptable. No `PUT`
on either — delete and re-log is simpler than partial-edit UI.

## UI screens

A bottom tab bar switches between three screens. The current tab is kept in
the URL hash (`#today`, `#weight`, `#foods`) so a reload or home-screen
shortcut lands on the same screen; Today is the default.

**Today screen**:

- Banners: `progressFlag` (with the current rate), "Below safe calorie
  floor" (with `safeFloorKcal`) when `belowSafeFloor`, "Target may be too
  low" (predicted rate and estimated maintenance) when `predictedTooFast`,
  and errors.
- Budget card: a ring showing today's budget used, with the entry being
  typed previewed on it, plus daily target, eaten so far, meals left and
  next serving. With a meal split, "Next serving" shows the serving's kcal
  with a row per split food beneath it (name, share, grams).
- Logger: an entry-type toggle (Meal / Treat / Put back), a chip per
  unarchived food, and a grams input. Quick picks fill the input: "Next
  serving" (remaining budget split across feedings left — the food's own
  part when it's in the meal split; meals only) and "Rest of today" (the
  whole remaining budget in that food, or its part of it when split; not
  for put-backs). Picking a treat-category food switches to Treat, and vice
  versa. Top-ups are just more entries.
  - Meal posts to `/api/feedings`; Treat posts with `is_treat: true`;
    Put back posts with `is_put_back: true`, which gives those kcal back to
    today's budget and doesn't count as a feeding.
  - After logging, a toast offers Undo for a few seconds (deletes the new
    row via `feedingId`).
- "Logged today" list of the day's entries, with Treat / Put back pills;
  put-backs show as negative grams.

**Weight screen**:

- Progress card: smoothed weight (EWMA) in kg and lb with the last
  weigh-in, the trend chip (the `progressFlag` title and rate when flagged,
  otherwise "losing/gaining x%/week (±y)", or a warm-up note), a
  start → target bar showing how far along he is, and once there's an
  estimate, "Maintenance ≈ N kcal/day (±m) · at T kcal expect losing
  x%/week". The estimate comes from `/api/status` and is re-read after each
  weigh-in.
- Chart of the last 8 weeks: raw weigh-ins as points, the smoothed curve
  (`/api/weight/smoothed`) as a line.
- Add weigh-in form: kg input (shows lb and the difference from the
  smoothed weight as you type), date (defaults to today), optional note.
- Recent list: the last 7 weigh-ins with the change from the one before.

**Foods screen**:

- A card per food: name, category, kcal/g and kcal per 10 g, notes, and an
  Archive/Unarchive button (`PATCH /api/foods/:id`). Archived foods drop
  out of the Today picker but stay listed here, and past entries keep
  showing their names.

## Explicitly out of scope for MVP

- Adding or editing foods in the UI (direct DB inserts only; the Foods
  screen only archives)
- Kibble-specific portioning (cup/bag conversions)
- Tracking food left in the bowl and thrown away — what's served counts as
  eaten unless it's logged as a put-back (returned to the fridge)
- Multi-cat or multi-user support
- Authentication
- Notifications/reminders
- Auto-adjusting calorie targets based on the loss-rate flag

## Suggested build order for Claude Code

1. Scaffold the monorepo (npm workspaces, `shared/types.ts`, tsconfig for
   both packages).
2. `server/src/db.ts`: schema creation, seed script for `cat_profile` (one
   row) and a couple of sample `foods` rows for local testing.
3. `server/src/calorie.ts` with unit tests for `rer`, `dailyTarget`,
   `remainingBudget`, `gramsForServing`, `feedingsLeft`, `weightTrend`, `weightProgress` — these are pure
   functions and the easiest place to catch math errors before they reach
   the UI.
4. API routes, wired to the calorie engine.
5. React `TodayScreen` and `WeightScreen`, Vite dev proxy to Express.
6. Production build path: `vite build` → Express static serving → confirm
   reachable from a phone on the same WiFi via the laptop's LAN IP.
