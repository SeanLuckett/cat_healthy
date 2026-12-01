export interface Food {
  id: number;
  name: string;
  kcal_per_gram: number;
  category: "wet" | "dry" | "treat";
  notes: string | null;
  archived: boolean; // hidden from the food picker; kept so past feedings still resolve
  // Share of meal calories this food gets when meals are split between
  // foods (e.g. 0.5 and 0.5 for 50/50). Null = not part of the split. Shares
  // are normalised over the unarchived foods that have one.
  meal_share: number | null;
}

export interface WeightLog {
  id: number;
  date: string; // ISO date, YYYY-MM-DD
  weight_kg: number;
  notes: string | null;
}

export interface FeedingEvent {
  id: number;
  timestamp: string; // ISO datetime
  food_id: number;
  grams: number;
  is_treat: boolean;
  is_put_back: boolean; // grams returned to the fridge; subtracts from consumed
}

export type Goal = "weight_loss" | "maintenance" | "weight_gain";

export interface CatProfile {
  id: 1;
  target_weight_kg: number | null;
  life_stage_factor: number;
  goal: Goal;
  manual_override_kcal: number | null;
}

export type ProgressFlag = "too_fast" | "stalled" | "reversing" | null;

export interface StatusResponse {
  dailyTargetKcal: number;
  // Minimum intake: 0.7 × RER at target weight (placeholder factor until the
  // vet confirms one).
  safeFloorKcal: number;
  belowSafeFloor: boolean;
  remainingKcal: number;
  feedingsLeftToday: number;
  suggestedGramsPerFood: Record<number, number | null>;
  weeklyLossRate: number | null;
  // Half-width of the 90% confidence interval on weeklyLossRate (each end is
  // a 95% one-sided bound).
  weeklyLossRateMargin: number | null;
  progressFlag: ProgressFlag;
  smoothedWeightKg: number | null;
  currentWeightKg: number | null;
  // Estimated daily kcal at which his weight would hold, from logged intake
  // plus the 28-day trend, with ± from the trend's 90% interval. Null until
  // there's a trend and feedings are logged on most days of its window.
  maintenanceKcal: number | null;
  maintenanceMarginKcal: number | null;
  // Weekly loss rate (fraction of body weight) to expect at dailyTargetKcal,
  // and whether that's over 2%/week.
  predictedLossRate: number | null;
  predictedTooFast: boolean;
  // Each split food's part of today's meals; empty when no unarchived food
  // has a meal_share. Split foods' suggestedGramsPerFood come from here.
  mealSplit: MealSplitPart[];
}

// One food's part of the meal split.
export interface MealSplitPart {
  foodId: number;
  share: number; // normalised fraction of meal calories, 0–1
  remainingKcal: number; // this food's part of what's left today
  nextServingGrams: number | null;
}

// POST /api/feedings: the updated status plus the new row's id, for undo.
export interface FeedingCreatedResponse extends StatusResponse {
  feedingId: number;
}

// One point on the smoothed (EWMA) weight curve.
export interface SmoothedWeightPoint {
  date: string; // ISO date, YYYY-MM-DD
  ewma: number;
}
