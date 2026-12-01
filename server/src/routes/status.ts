import { Router } from "express";
import { db } from "../db.js";
import {
  dailyTarget,
  remainingBudget,
  gramsForServing,
  feedingsLeft,
  mealSplit,
  weightProgress,
  weightTrend,
  smoothedWeight,
  estimateMaintenance,
  predictedLossRate,
  predictedTooFast,
  type DailyIntake,
} from "../calorie.js";
import type {
  CatProfile,
  Food,
  FeedingEvent,
  WeightLog,
  StatusResponse,
} from "../../../shared/types";

export const getAllFoods = (): Food[] => {
  const rows = db.prepare("SELECT * FROM foods").all() as Array<
    Omit<Food, "archived"> & { archived: number }
  >;
  return rows.map((r) => ({ ...r, archived: Boolean(r.archived) }));
};

export const getProfile = (): CatProfile => {
  const row = db
    .prepare("SELECT * FROM cat_profile WHERE id = 1")
    .get() as CatProfile | undefined;
  if (!row) {
    throw new Error(
      "cat_profile has no row yet — run the seed script before first use",
    );
  }
  return row;
};

export const getAllWeightLogs = (): WeightLog[] => {
  return db
    .prepare("SELECT * FROM weight_log ORDER BY date DESC")
    .all() as WeightLog[];
};

export const getLatestWeight = (): WeightLog | null => {
  const row = db
    .prepare("SELECT * FROM weight_log ORDER BY date DESC LIMIT 1")
    .get() as WeightLog | undefined;
  return row ?? null;
};

export const getTodaysFeedingEvents = (): FeedingEvent[] => {
  const rows = db
    .prepare(
      "SELECT * FROM feeding_events WHERE date(timestamp) = date('now', 'localtime')",
    )
    .all() as Array<
    Omit<FeedingEvent, "is_treat" | "is_put_back"> & {
      is_treat: number;
      is_put_back: number;
    }
  >;
  return rows.map((r) => ({
    ...r,
    is_treat: Boolean(r.is_treat),
    is_put_back: Boolean(r.is_put_back),
  }));
};

// kcal eaten per day from `fromDate` on: feedings and treats, minus
// put-backs. Days with nothing logged are absent, not zero.
export const getDailyIntake = (fromDate: string): DailyIntake[] => {
  return db
    .prepare(
      `SELECT date(f.timestamp) AS date,
              SUM(CASE WHEN f.is_put_back THEN -f.grams ELSE f.grams END * o.kcal_per_gram) AS kcal
         FROM feeding_events f JOIN foods o ON o.id = f.food_id
        WHERE date(f.timestamp) >= ?
        GROUP BY date(f.timestamp)
        ORDER BY date(f.timestamp)`,
    )
    .all(fromDate) as DailyIntake[];
};

// Local "HH:MM", matching the datetime('now', 'localtime') timestamps
// feeding_events are written with.
const localTimeNow = (): string => {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(now.getHours())}:${pad(now.getMinutes())}`;
};

export const computeStatus = (): StatusResponse => {
  const profile = getProfile();
  const latestWeight = getLatestWeight();
  // Bootstrap fallback: before any weigh-in is logged, anchor off
  // target_weight_kg so the app is usable from the first day. See the
  // spec's "Weigh-ins and the calorie target" section — this is a stopgap,
  // not the steady-state path (the seed script should set target_weight_kg
  // or an initial weigh-in should be logged before first use).
  const currentWeightKg = latestWeight?.weight_kg ?? profile.target_weight_kg;
  if (currentWeightKg == null) {
    throw new Error(
      "No weight_log entry and no target_weight_kg set on cat_profile — log an initial weight or set target_weight_kg before first use",
    );
  }

  const { kcal: dailyTargetKcal, safeFloorKcal, belowSafeFloor } = dailyTarget(
    currentWeightKg,
    profile,
  );
  const foods = getAllFoods();
  const todaysEvents = getTodaysFeedingEvents();
  const remainingKcal = remainingBudget(dailyTargetKcal, todaysEvents, foods);
  const feedingsLeftToday = feedingsLeft(todaysEvents, localTimeNow());

  const split = mealSplit(dailyTargetKcal, todaysEvents, foods, localTimeNow());
  const suggestedGramsPerFood: Record<number, number | null> = {};
  for (const food of foods) {
    const part = split.find((p) => p.foodId === food.id);
    suggestedGramsPerFood[food.id] = part
      ? part.nextServingGrams
      : gramsForServing(remainingKcal, feedingsLeftToday, food);
  }

  const allWeightLogs = getAllWeightLogs();
  const { trend, flag } = weightProgress(allWeightLogs, profile.goal);
  // Maintenance always comes from the long (28-day) trend, whichever trend
  // the flag used.
  const longTrend = weightTrend(allWeightLogs);
  const maintenance = longTrend
    ? estimateMaintenance(longTrend, getDailyIntake(longTrend.fromDate))
    : null;
  const predictedRate = maintenance
    ? predictedLossRate(maintenance, dailyTargetKcal, currentWeightKg)
    : null;

  return {
    dailyTargetKcal,
    safeFloorKcal,
    belowSafeFloor,
    remainingKcal,
    feedingsLeftToday,
    suggestedGramsPerFood,
    weeklyLossRate: trend?.rate ?? null,
    weeklyLossRateMargin: trend?.margin ?? null,
    progressFlag: flag,
    smoothedWeightKg: smoothedWeight(allWeightLogs),
    currentWeightKg,
    maintenanceKcal: maintenance?.kcal ?? null,
    maintenanceMarginKcal: maintenance?.margin ?? null,
    predictedLossRate: predictedRate,
    predictedTooFast: predictedTooFast(predictedRate),
    mealSplit: split,
  };
};

export const statusRouter = Router();

statusRouter.get("/api/status", (_req, res) => {
  try {
    res.json(computeStatus());
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

statusRouter.get("/api/profile", (_req, res) => {
  try {
    res.json(getProfile());
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});
