import type {
  CatProfile,
  Food,
  FeedingEvent,
  MealSplitPart,
  WeightLog,
} from "../../shared/types";

export const rer = (weightKg: number): number => {
  return 70 * Math.pow(weightKg, 0.75);
};

const WEIGHT_LOSS_TARGET_FACTOR = 0.8; // applied directly to RER at target weight,
// not stacked on life_stage_factor — see below
// Absolute minimum intake, as a fraction of RER at *target* weight: eating
// too little risks hepatic lipidosis and protein/nutrient shortfalls in cats.
// Anchored to target weight for the same reason the weight-loss target is —
// an overweight cat's RER at current weight overstates his need (it used to
// be current weight, which put the vet's own 226 kcal prescription for Mac
// below the floor). 0.7 is a placeholder until the vet confirms a factor.
// The other half of the safety check — is this target likely to make him
// lose too fast? — comes from his own data: see estimateMaintenance().
const SAFE_FLOOR_FACTOR = 0.7;

export interface DailyTargetResult {
  kcal: number;
  safeFloorKcal: number; // SAFE_FLOOR_FACTOR * rer(target weight, else current)
  belowSafeFloor: boolean; // kcal < safeFloorKcal
}

export const dailyTarget = (
  currentWeightKg: number,
  profile: CatProfile,
): DailyTargetResult => {
  let kcal: number;

  if (profile.manual_override_kcal != null) {
    kcal = profile.manual_override_kcal;
  } else if (profile.goal === "weight_loss") {
    // Anchored to goal weight, not current weight — an overweight cat's RER
    // is overestimated by using current weight, since the extra mass isn't
    // metabolically active the way lean mass is. The target stays fixed for
    // the duration of the diet; weigh-ins feed weeklyLossRate() as a safety
    // check, not this formula. See "Weigh-ins and the calorie target" in the spec.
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
};

export const remainingBudget = (
  dailyTargetKcal: number,
  todaysEvents: FeedingEvent[],
  foods: Food[],
): number => {
  const consumed = todaysEvents.reduce((sum, e) => {
    const food = foods.find((f) => f.id === e.food_id)!;
    const kcal = e.grams * food.kcal_per_gram;
    // Leftovers that go back to the fridge were logged as served but never
    // eaten, so they come back off today's total.
    return e.is_put_back ? sum - kcal : sum + kcal;
  }, 0);
  return dailyTargetKcal - consumed;
};

export const gramsForServing = (
  remainingKcal: number,
  feedingsLeftToday: number,
  selectedFood: Food,
): number | null => {
  if (feedingsLeftToday <= 0) return null; // no feedings left to suggest a portion for
  if (remainingKcal <= 0) return null; // budget used up — nothing to suggest
  const kcalThisServing = remainingKcal / feedingsLeftToday;
  return kcalThisServing / selectedFood.kcal_per_gram;
};

/* UI note: when gramsForServing returns `null`, hide the suggested-grams readout on the
Today screen. A treat can still be logged manually with a typed-in grams
value — it just won't have a computed suggestion. */

// Planned feeding times, local "HH:MM". Mac grazes — he eats part of a
// serving and comes back to the rest — so these aren't strict meals, just
// how the day's budget is split. Each time opens a window that runs until
// the next time (the first window also reaches back to midnight), and
// everything served in a window, top-ups included, counts as one feeding.
export const FEEDING_TIMES = ["07:00", "12:00", "18:00"];

const feedingWindow = (time: string, feedingTimes: string[]): number =>
  feedingTimes.slice(1).filter((t) => t <= time).length;

export const feedingsLeft = (
  todaysEvents: FeedingEvent[],
  now: string, // local "HH:MM"
  feedingTimes: string[] = FEEDING_TIMES,
): number => {
  const currentWindow = feedingWindow(now, feedingTimes);
  const servedThisWindow = todaysEvents.some(
    (e) =>
      !e.is_treat &&
      !e.is_put_back &&
      feedingWindow(e.timestamp.slice(11, 16), feedingTimes) === currentWindow,
  );
  return feedingTimes.length - currentWindow - (servedThisWindow ? 1 : 0);
};

// Meals split between foods by calories (e.g. 50/50 Gamebird and OM). Each
// split food gets its share of the day's meal calories — the target minus
// treats and any non-split food — and its own feedings left, counted from
// its own entries. That way serving the first food of a meal doesn't mark
// the meal as served for the second: logging Gamebird at lunch moves
// Gamebird's next serving on to dinner while OM's stays at lunch.
// A food's part is capped at what's left overall, so overfeeding one food
// can't push the other's suggestion past the day's target.
export const mealSplit = (
  dailyTargetKcal: number,
  todaysEvents: FeedingEvent[],
  foods: Food[],
  now: string, // local "HH:MM"
  feedingTimes: string[] = FEEDING_TIMES,
): MealSplitPart[] => {
  const splitFoods = foods.filter(
    (f) => !f.archived && f.meal_share != null && f.meal_share > 0,
  );
  if (splitFoods.length === 0) return [];
  const totalShare = splitFoods.reduce((sum, f) => sum + f.meal_share!, 0);

  const kcalOf = (e: FeedingEvent) => {
    const food = foods.find((f) => f.id === e.food_id)!;
    return (e.is_put_back ? -1 : 1) * e.grams * food.kcal_per_gram;
  };
  const isSplitMeal = (e: FeedingEvent) =>
    !e.is_treat && splitFoods.some((f) => f.id === e.food_id);
  const outsideKcal = todaysEvents
    .filter((e) => !isSplitMeal(e))
    .reduce((sum, e) => sum + kcalOf(e), 0);
  const mealKcal = dailyTargetKcal - outsideKcal;
  const leftOverall = remainingBudget(dailyTargetKcal, todaysEvents, foods);

  return splitFoods.map((food) => {
    const own = todaysEvents.filter((e) => isSplitMeal(e) && e.food_id === food.id);
    const share = food.meal_share! / totalShare;
    const eaten = own.reduce((sum, e) => sum + kcalOf(e), 0);
    const remainingKcal = Math.min(share * mealKcal - eaten, leftOverall);
    return {
      foodId: food.id,
      share,
      remainingKcal,
      nextServingGrams: gramsForServing(
        remainingKcal,
        feedingsLeft(own, now, feedingTimes),
        food,
      ),
    };
  });
};

const MS_PER_DAY = 24 * 60 * 60 * 1000;

const EWMA_SPAN_DAYS = 10;
const EWMA_ALPHA = 2 / (EWMA_SPAN_DAYS + 1); // same convention as pandas ewm(span=...)

// The trend is a least-squares line through the raw weigh-ins of a recent
// window. Mac's day-to-day readings scatter ~50 g around the trend (even with
// daily pre-breakfast weigh-ins), which is more than a whole week's healthy
// loss, so the window has to be long to say anything about a slow rate.
//
// Two windows, because the flags want different things (simulated at 50 g
// scatter with daily weigh-ins):
// - LONG (28 days) is the trend shown on screen and the main stall check. A
//   14-day window flagged a steady 0.3%/week loss on only ~1 day in 6, so a
//   month of slow loss went unflagged; 28 days flags it ~2 days in 3, a full
//   stall always, and never flagged a healthy 0.75%/week.
// - SHORT (14 days) still reacts sooner to a sudden change: "too fast" in ~9
//   days instead of ~15, which matters because rapid loss is the safety risk,
//   and a full stall after a good stretch in ~12 days instead of ~18.
const SHORT_TREND_DAYS = 14;
const LONG_TREND_DAYS = 28;
// Warm-up: hold off on a rate (and therefore any banner) until the window
// holds enough weigh-ins, spread over enough days, to fit a line to.
const MIN_TREND_WEIGHIN_DAYS = 4;
const MIN_TREND_SPAN_DAYS = 10;

// Student's t critical values for a 90% two-sided interval — i.e. 95%
// confidence on each side — by degrees of freedom (index = df). Beyond the
// table the normal approximation is close enough.
const T90 = [
  NaN, 6.314, 2.92, 2.353, 2.132, 2.015, 1.943, 1.895, 1.86, 1.833, 1.812,
  1.796, 1.782, 1.771, 1.761, 1.753, 1.746, 1.74, 1.734, 1.729, 1.725,
];
const tCritical90 = (df: number): number => T90[df] ?? 1.645;

const daysBetweenDates = (a: string, b: string): number => {
  return Math.round((Date.parse(b) - Date.parse(a)) / MS_PER_DAY);
};

const shiftDate = (date: string, days: number): string => {
  return new Date(Date.parse(date) + days * MS_PER_DAY)
    .toISOString()
    .slice(0, 10);
};

export interface EwmaPoint {
  date: string;
  ewma: number;
}

const dailyMeans = (logs: WeightLog[]): { date: string; weight: number }[] => {
  const readingsByDate = new Map<string, number[]>();
  for (const log of logs) {
    const readings = readingsByDate.get(log.date) ?? [];
    readings.push(log.weight_kg);
    readingsByDate.set(log.date, readings);
  }
  return [...readingsByDate.keys()].sort().map((date) => {
    const readings = readingsByDate.get(date)!;
    return {
      date,
      weight: readings.reduce((sum, w) => sum + w, 0) / readings.length,
    };
  });
};

// Time-aware exponentially weighted moving average of weight. Weigh-ins are
// irregular, so the smoothing factor is compounded over the days elapsed
// since the previous weigh-in instead of applied once per row — with daily
// weigh-ins this matches pandas ewm(span=10, adjust=False), and a reading
// after a long gap pulls the average proportionally harder. Multiple
// readings on the same date are averaged into one.
export const weightEwma = (logs: WeightLog[]): EwmaPoint[] => {
  const points: EwmaPoint[] = [];
  for (const { date, weight } of dailyMeans(logs)) {
    const prev = points[points.length - 1];
    if (!prev) {
      points.push({ date, ewma: weight });
      continue;
    }
    const alpha =
      1 - Math.pow(1 - EWMA_ALPHA, daysBetweenDates(prev.date, date));
    points.push({ date, ewma: prev.ewma + alpha * (weight - prev.ewma) });
  }
  return points;
};

// Latest point on the EWMA — the smoothed "average weight" shown alongside
// the trend. Null until there's at least one weigh-in.
export const smoothedWeight = (logs: WeightLog[]): number | null => {
  const points = weightEwma(logs);
  return points.length > 0 ? points[points.length - 1].ewma : null;
};

export interface WeightTrend {
  // Fraction of body weight lost per week (negative = gaining).
  rate: number;
  // Half-width of the 90% confidence interval on `rate`, same units. Each
  // flag only asks about one side ("is it below 0.5%?"), so each end of the
  // range is a 95% one-sided bound.
  margin: number;
  // The window's average weight (what `rate` is a fraction of), and its first
  // and last weigh-in dates.
  meanKg: number;
  fromDate: string;
  toDate: string;
}

// Weekly loss rate with a 90% confidence interval, from a linear regression
// over the last `windowDays` of weigh-ins (same-day readings averaged). The
// margin lets the progress flag tell "barely moving" apart from "too noisy to
// say yet".
export const weightTrend = (
  logs: WeightLog[],
  windowDays: number = LONG_TREND_DAYS,
): WeightTrend | null => {
  const days = dailyMeans(logs);
  if (days.length === 0) return null;

  const latest = days[days.length - 1].date;
  const windowStart = shiftDate(latest, -windowDays);
  const inWindow = days.filter((d) => d.date >= windowStart);
  if (inWindow.length < MIN_TREND_WEIGHIN_DAYS) return null;
  if (daysBetweenDates(inWindow[0].date, latest) < MIN_TREND_SPAN_DAYS) {
    return null;
  }

  const xs = inWindow.map((d) => daysBetweenDates(windowStart, d.date));
  const ys = inWindow.map((d) => d.weight);
  const n = xs.length;
  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  const sxx = xs.reduce((sum, x) => sum + (x - meanX) ** 2, 0);
  const slope =
    xs.reduce((sum, x, i) => sum + (x - meanX) * (ys[i] - meanY), 0) / sxx;
  const intercept = meanY - slope * meanX;
  const sse = xs.reduce(
    (sum, x, i) => sum + (ys[i] - (intercept + slope * x)) ** 2,
    0,
  );
  const slopeSe = Math.sqrt(sse / (n - 2) / sxx);

  // Express per-week change as a fraction of the window's average weight.
  return {
    rate: (-slope * 7) / meanY,
    margin: (tCritical90(n - 2) * slopeSe * 7) / meanY,
    meanKg: meanY,
    fromDate: inWindow[0].date,
    toDate: latest,
  };
};

export type ProgressFlag = "too_fast" | "stalled" | "reversing" | null;

const TOO_FAST_RATE = 0.02; // fraction of body weight per week

// Only raise a flag when the whole interval is past the threshold — i.e.
// 95% confident on that side — if
// the data can't rule out a healthy rate, it's too early to warn.
export const progressFlag = (
  trend: WeightTrend | null,
  goal: CatProfile["goal"],
): ProgressFlag => {
  if (trend == null || goal !== "weight_loss") return null;
  const low = trend.rate - trend.margin;
  const high = trend.rate + trend.margin;
  if (low > TOO_FAST_RATE) return "too_fast"; // losing >2%/week
  if (high < 0) return "reversing"; // gaining
  if (high < 0.005) return "stalled"; // <0.5%/week — barely moving
  return null;
};

export interface WeightProgress {
  // The trend to show: the one behind the flag, else the long-window trend.
  trend: WeightTrend | null;
  flag: ProgressFlag;
}

// Combines the two windows (see LONG_TREND_DAYS). "Too fast" is checked on
// the short window first since it's the safety flag; otherwise the long
// window decides, and the short window can still raise "stalled" or
// "reversing" on a sudden change the long one hasn't caught up with — so
// nothing that flagged under the old 14-day-only rule goes unflagged now.
export const weightProgress = (
  logs: WeightLog[],
  goal: CatProfile["goal"],
): WeightProgress => {
  const long = weightTrend(logs, LONG_TREND_DAYS);
  const short = weightTrend(logs, SHORT_TREND_DAYS);
  if (progressFlag(short, goal) === "too_fast") {
    return { trend: short, flag: "too_fast" };
  }
  const longFlag = progressFlag(long, goal);
  if (longFlag) return { trend: long, flag: longFlag };
  const shortFlag = progressFlag(short, goal);
  if (shortFlag) return { trend: short, flag: shortFlag };
  return { trend: long, flag: null };
};

// Energy in a kg of body weight lost. Loss in an overweight cat is mostly
// adipose tissue (~85% fat at ~9.4 kcal/g) with some lean; estimates run
// ~5,000–8,000 kcal/kg. The maintenance estimate below moves ~4 kcal/day per
// 1,000 kcal/kg here at Mac's loss rate, so the exact figure matters little.
const KCAL_PER_KG_LOST = 7000;
// Share of the trend window's days that need feedings logged before the
// average intake is trusted. Unlogged days are left out, not counted as zero.
const MIN_INTAKE_COVERAGE = 0.75;

export interface DailyIntake {
  date: string; // YYYY-MM-DD
  kcal: number; // eaten that day: feedings + treats − put-backs
}

export interface MaintenanceEstimate {
  // Daily kcal at which his weight would hold steady.
  kcal: number;
  // ± from the trend's 90% interval only — not counting label error or the
  // KCAL_PER_KG_LOST assumption.
  margin: number;
  // Average logged intake behind the estimate.
  intakeKcal: number;
}

// Energy balance from Mac's own data: what he ate over the trend window,
// plus the energy of the weight he lost in it. A weigh-in reflects food up
// to the day before, so intake runs from the window's first weigh-in day to
// the day before its last. Right after a calorie change this still mostly
// describes the old diet — the estimate assumes his intake was steady.
export const estimateMaintenance = (
  trend: WeightTrend | null,
  intake: DailyIntake[],
): MaintenanceEstimate | null => {
  if (trend == null) return null;
  const windowDays = daysBetweenDates(trend.fromDate, trend.toDate);
  const logged = intake.filter(
    (d) => d.date >= trend.fromDate && d.date < trend.toDate,
  );
  if (logged.length === 0 || logged.length < windowDays * MIN_INTAKE_COVERAGE) {
    return null;
  }
  const intakeKcal = logged.reduce((sum, d) => sum + d.kcal, 0) / logged.length;
  const kcalPerDay = (fraction: number) =>
    ((fraction * trend.meanKg) / 7) * KCAL_PER_KG_LOST;
  return {
    kcal: intakeKcal + kcalPerDay(trend.rate),
    margin: kcalPerDay(trend.margin),
    intakeKcal,
  };
};

// Weekly loss rate (fraction of body weight) to expect if he eats
// `targetKcal` a day and his maintenance holds where it was estimated.
export const predictedLossRate = (
  maintenance: MaintenanceEstimate,
  targetKcal: number,
  weightKg: number,
): number => {
  const kgPerDay = (maintenance.kcal - targetKcal) / KCAL_PER_KG_LOST;
  return (kgPerDay * 7) / weightKg;
};

// The prediction behind the "target may be too low" warning: the same 2%/week
// line as the too_fast flag, applied before the weight comes off rather than
// after. Uses the central estimate — at Mac's numbers the margin is ~±0.2%/week,
// small next to the gap between a sensible target and 2%.
export const predictedTooFast = (rate: number | null): boolean =>
  rate != null && rate > TOO_FAST_RATE;
