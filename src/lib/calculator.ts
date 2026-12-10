import { differenceInCalendarDays, addDays } from "date-fns";

export const HIGH_EFFECTIVE_LOAD_THRESHOLD = 12;
export const HIGH_EFFORT_HOURS_THRESHOLD = 24;
export const UTS_WEEK = 8;
export const UAS_WEEK = 16;

export const DEFAULT_EFFORT_HOURS_BY_WEIGHT: Record<number, number> = {
  1: 2,
  2: 4,
  3: 8,
  4: 12,
  5: 16,
};

export interface AssignmentMetricInput {
  id: string;
  courseId: string;
  courseCode?: string;
  title: string;
  type?: string;
  weightScore: number;
  dueDate: Date | string;
  weekNumber: number;
  estimatedHours?: number | null;
  prepWindowWeeks?: number | null;
  earliestAllowedWeek?: number | null;
  latestAllowedWeek?: number | null;
  isGroupProject?: boolean | null;
  isLocked?: boolean | null;
}

export interface ResolvedAssignmentConstraints {
  estimatedHours: number;
  prepWindowWeeks: number;
  earliestAllowedWeek: number;
  latestAllowedWeek: number;
  isGroupProject: boolean;
  isLocked: boolean;
}

export interface ComputedWeekMetric {
  weekNumber: number;
  loadIndex: number;
  effectiveLoadIndex: number;
  estimatedEffortHours: number;
  collisionCount: number;
  uniqueMajorCoursesCount: number;
  sameCourseMajorClusters: number;
  isFlagged: boolean;
  totalAssignments: number;
  majorAssignmentsCount: number;
  courseIdsWithMajor: string[];
}

export interface SemesterLoadStats {
  peakLoadIndex: number;
  peakEffectiveLoad: number;
  peakEffortHours: number;
  avgEffectiveLoad: number;
  loadVariance: number;
  flaggedWeeksCount: number;
}

export interface DateMoveCandidate {
  assignmentId: string;
  assignmentTitle: string;
  courseCode: string;
  originalWeek: number;
  proposedWeek: number;
  originalDueDate: string;
  proposedDueDate: string;
  loadReductionDelta: number;
  originalCollisionCount: number;
  projectedCollisionCount: number;
  originalTargetCollisionCount: number;
  projectedTargetCollisionCount: number;
  originalEffectiveLoad: number;
  projectedEffectiveLoad: number;
  originalTargetEffectiveLoad: number;
  projectedTargetEffectiveLoad: number;
  originalEffortHours: number;
  projectedEffortHours: number;
  originalTargetEffortHours: number;
  projectedTargetEffortHours: number;
  semesterPeakBefore: number;
  semesterPeakAfter: number;
  varianceReductionPct: number;
  isGroupProject: boolean;
  groupCoordinationWarning?: string;
  academicConstraintSummary: string;
  direction: "FORWARD" | "BACKWARD";
  objectiveScore: number;
  weekDelta: number;
  reason: string;
}

export type BlockedConstraintType =
  "LOCKED_EXAM" | "PREREQUISITE_ORDER" | "EXAM_BOUNDARY" | "TARGET_OVERLOAD";

export interface BlockedConstraintItem {
  assignmentId: string;
  assignmentTitle: string;
  courseCode: string;
  reason: string;
  constraintType: BlockedConstraintType;
}

export interface DateMoveAnalysisResult {
  candidates: DateMoveCandidate[];
  blockedConstraints: BlockedConstraintItem[];
  semesterStats: SemesterLoadStats;
}

export interface PearsonCorrelationResult {
  r: number | null;
  sampleSize: number;
  interpretation: string;
}

/**
 * Resolves academic constraints and effort parameters deterministically.
 */
export function inferAssignmentConstraints(
  a: AssignmentMetricInput,
  totalWeeks: number = 16
): ResolvedAssignmentConstraints {
  const w = Math.min(Math.max(a.weekNumber, 1), totalWeeks);
  const upperType = (a.type || "PROJECT").toUpperCase();
  const isExam = upperType === "EXAM";
  const isLocked = a.isLocked ?? isExam;
  const isGroupProject =
    a.isGroupProject ?? (upperType === "PROJECT" && a.weightScore >= 4);
  const estimatedHours =
    a.estimatedHours ?? DEFAULT_EFFORT_HOURS_BY_WEIGHT[a.weightScore] ?? 6;
  const prepWindowWeeks = a.prepWindowWeeks ?? (a.weightScore >= 3 ? 2 : 1);

  const defaultEarliest = isExam
    ? w
    : w >= UTS_WEEK + 1
      ? Math.max(UTS_WEEK + 1, w - 1)
      : Math.max(2, w - 1);

  const defaultLatest = isExam
    ? w
    : w <= UTS_WEEK - 1
      ? UTS_WEEK - 1
      : Math.min(totalWeeks - 1, Math.max(w, totalWeeks - 1));

  const earliestAllowedWeek = Math.max(
    1,
    Math.min(w, a.earliestAllowedWeek ?? defaultEarliest)
  );
  const latestAllowedWeek = Math.min(
    totalWeeks,
    Math.max(w, a.latestAllowedWeek ?? defaultLatest)
  );

  return {
    estimatedHours,
    prepWindowWeeks,
    earliestAllowedWeek,
    latestAllowedWeek,
    isGroupProject,
    isLocked,
  };
}

/**
 * Maps a due date to academic week number (1..totalWeeks)
 * based on semesterStartDate.
 */
export function calculateWeekNumber(
  dueDate: Date | string,
  semesterStartDate: Date | string,
  totalWeeks: number = 16
): number {
  const due = new Date(dueDate);
  const start = new Date(semesterStartDate);
  const daysDiff = differenceInCalendarDays(due, start);

  if (daysDiff < 0) return 1;
  const week = Math.floor(daysDiff / 7) + 1;
  if (week > totalWeeks) return totalWeeks;
  if (week < 1) return 1;
  return week;
}

/**
 * Computes deterministic Load Index, Effective Load (with multi-week effort spillover),
 * Estimated Effort Hours, and Collision Count (including same-course major stacking).
 */
export function computeAllWeeklyMetrics(
  assignments: AssignmentMetricInput[],
  totalWeeks: number = 16
): Map<number, ComputedWeekMetric> {
  const metricsMap = new Map<number, ComputedWeekMetric>();
  const rawHoursMap = new Map<number, number>();
  const rawEffectiveLoadMap = new Map<number, number>();
  const majorCountPerCoursePerWeek = new Map<number, Map<string, number>>();

  for (let w = 1; w <= totalWeeks; w++) {
    metricsMap.set(w, {
      weekNumber: w,
      loadIndex: 0,
      effectiveLoadIndex: 0,
      estimatedEffortHours: 0,
      collisionCount: 0,
      uniqueMajorCoursesCount: 0,
      sameCourseMajorClusters: 0,
      isFlagged: false,
      totalAssignments: 0,
      majorAssignmentsCount: 0,
      courseIdsWithMajor: [],
    });
    rawHoursMap.set(w, 0);
    rawEffectiveLoadMap.set(w, 0);
    majorCountPerCoursePerWeek.set(w, new Map());
  }

  for (const a of assignments) {
    const w = a.weekNumber;
    if (w < 1 || w > totalWeeks) continue;

    const metric = metricsMap.get(w)!;
    const constraints = inferAssignmentConstraints(a, totalWeeks);

    metric.totalAssignments += 1;
    metric.loadIndex += a.weightScore;
    rawEffectiveLoadMap.set(
      w,
      (rawEffectiveLoadMap.get(w) ?? 0) + a.weightScore
    );

    // Multi-week effort spillover: major tasks (prepWindowWeeks >= 2) distribute prep load to w - 1
    if (constraints.prepWindowWeeks >= 2 && w > 1) {
      const spilloverRatio = a.weightScore >= 4 ? 0.4 : 0.3;
      const dueRatio = 1 - spilloverRatio;

      rawHoursMap.set(
        w,
        (rawHoursMap.get(w) ?? 0) + constraints.estimatedHours * dueRatio
      );
      rawHoursMap.set(
        w - 1,
        (rawHoursMap.get(w - 1) ?? 0) +
          constraints.estimatedHours * spilloverRatio
      );

      rawEffectiveLoadMap.set(
        w - 1,
        (rawEffectiveLoadMap.get(w - 1) ?? 0) + a.weightScore * spilloverRatio
      );
    } else {
      rawHoursMap.set(
        w,
        (rawHoursMap.get(w) ?? 0) + constraints.estimatedHours
      );
    }

    if (a.weightScore >= 3) {
      metric.majorAssignmentsCount += 1;
      if (!metric.courseIdsWithMajor.includes(a.courseId)) {
        metric.courseIdsWithMajor.push(a.courseId);
      }
      const courseCounts = majorCountPerCoursePerWeek.get(w)!;
      courseCounts.set(a.courseId, (courseCounts.get(a.courseId) ?? 0) + 1);
    }
  }

  for (let w = 1; w <= totalWeeks; w++) {
    const metric = metricsMap.get(w)!;
    const effective = Math.round((rawEffectiveLoadMap.get(w) ?? 0) * 10) / 10;
    const effortHours = Math.round(rawHoursMap.get(w) ?? 0);
    const courseCounts = majorCountPerCoursePerWeek.get(w)!;

    let sameCourseClusters = 0;
    for (const count of Array.from(courseCounts.values())) {
      if (count >= 2) sameCourseClusters += 1;
    }

    metric.effectiveLoadIndex = effective;
    metric.estimatedEffortHours = effortHours;
    metric.uniqueMajorCoursesCount = metric.courseIdsWithMajor.length;
    metric.sameCourseMajorClusters = sameCourseClusters;
    // Count ALL major assignments in week w so multiple majors from the same course are never hidden
    metric.collisionCount = metric.majorAssignmentsCount;
    metric.isFlagged =
      metric.collisionCount >= 3 ||
      metric.effectiveLoadIndex >= HIGH_EFFECTIVE_LOAD_THRESHOLD ||
      metric.estimatedEffortHours >= HIGH_EFFORT_HOURS_THRESHOLD;
  }

  return metricsMap;
}

/**
 * Computes global semester load statistics including variance for smooth load balancing.
 */
export function computeSemesterStats(
  metricsMap: Map<number, ComputedWeekMetric>
): SemesterLoadStats {
  const values = Array.from(metricsMap.values());
  if (values.length === 0) {
    return {
      peakLoadIndex: 0,
      peakEffectiveLoad: 0,
      peakEffortHours: 0,
      avgEffectiveLoad: 0,
      loadVariance: 0,
      flaggedWeeksCount: 0,
    };
  }

  const peakLoadIndex = Math.max(...values.map((m) => m.loadIndex));
  const peakEffectiveLoad = Math.max(
    ...values.map((m) => m.effectiveLoadIndex)
  );
  const peakEffortHours = Math.max(
    ...values.map((m) => m.estimatedEffortHours)
  );
  const totalEffective = values.reduce(
    (acc, m) => acc + m.effectiveLoadIndex,
    0
  );
  const avgEffectiveLoad =
    Math.round((totalEffective / values.length) * 100) / 100;

  const variance =
    values.reduce(
      (acc, m) => acc + Math.pow(m.effectiveLoadIndex - avgEffectiveLoad, 2),
      0
    ) / values.length;

  return {
    peakLoadIndex,
    peakEffectiveLoad: Math.round(peakEffectiveLoad * 10) / 10,
    peakEffortHours,
    avgEffectiveLoad,
    loadVariance: Math.round(variance * 100) / 100,
    flaggedWeeksCount: values.filter((m) => m.isFlagged).length,
  };
}

/**
 * Constraint-Aware Multi-Objective Deterministic Planner:
 * Evaluates valid shifts respecting academic constraints (locked exams, topic prerequisite window,
 * UTS/UAS boundaries) and optimizes global semester load variance + peak effort hours.
 */
export function analyzeDateMoveOptions(
  assignments: AssignmentMetricInput[],
  targetWeekNumber: number,
  totalWeeks: number = 16
): DateMoveAnalysisResult {
  const currentMetrics = computeAllWeeklyMetrics(assignments, totalWeeks);
  const semesterStatsBefore = computeSemesterStats(currentMetrics);
  const targetMetric = currentMetrics.get(targetWeekNumber);

  if (
    !targetMetric ||
    (!targetMetric.isFlagged && targetMetric.collisionCount < 3)
  ) {
    return {
      candidates: [],
      blockedConstraints: [],
      semesterStats: semesterStatsBefore,
    };
  }

  const weekMajorAssignments = assignments.filter(
    (a) => a.weekNumber === targetWeekNumber && a.weightScore >= 3
  );

  const candidates: DateMoveCandidate[] = [];
  const blockedConstraints: BlockedConstraintItem[] = [];

  // Prefer forward shifts first to preserve prerequisite sequence
  const candidateDeltas = [1, 2, -1, 3, -2, -3];

  for (const assignment of weekMajorAssignments) {
    const constraints = inferAssignmentConstraints(assignment, totalWeeks);
    const originalDue = new Date(assignment.dueDate);

    if (
      constraints.isLocked ||
      (assignment.type || "").toUpperCase() === "EXAM"
    ) {
      blockedConstraints.push({
        assignmentId: assignment.id,
        assignmentTitle: assignment.title,
        courseCode: assignment.courseCode || "COURSE",
        constraintType: "LOCKED_EXAM",
        reason:
          "Jadwal ujian/milestone terkunci oleh aturan akademik dan tidak boleh digeser.",
      });
      continue;
    }

    let validMovesForAssignment = 0;

    for (const delta of candidateDeltas) {
      const candidateWeek = targetWeekNumber + delta;
      if (candidateWeek < 1 || candidateWeek > totalWeeks) continue;

      if (
        candidateWeek < constraints.earliestAllowedWeek ||
        candidateWeek > constraints.latestAllowedWeek
      ) {
        continue;
      }

      // Guard UTS/UAS boundaries explicitly
      if (
        (targetWeekNumber < UTS_WEEK && candidateWeek >= UTS_WEEK) ||
        (targetWeekNumber > UTS_WEEK && candidateWeek <= UTS_WEEK) ||
        candidateWeek === UAS_WEEK
      ) {
        continue;
      }

      const candidateWeekMetricBefore = currentMetrics.get(candidateWeek);
      if (!candidateWeekMetricBefore) continue;

      // Full simulation to capture multi-week effort spillover and global semester variance
      const simulatedAssignments = assignments.map((item) =>
        item.id === assignment.id
          ? {
              ...item,
              weekNumber: candidateWeek,
              dueDate: addDays(originalDue, delta * 7),
            }
          : item
      );

      const simMetrics = computeAllWeeklyMetrics(
        simulatedAssignments,
        totalWeeks
      );
      const simStats = computeSemesterStats(simMetrics);
      const simSource = simMetrics.get(targetWeekNumber)!;
      const simTarget = simMetrics.get(candidateWeek)!;

      // Safety & Overload Guards:
      // 1. Target week must not hit collision >= 3
      if (simTarget.collisionCount >= 3) continue;
      // 2. Target week must not exceed effective load cap or effort hours cap
      if (
        simTarget.effectiveLoadIndex >
        Math.max(
          HIGH_EFFECTIVE_LOAD_THRESHOLD,
          targetMetric.effectiveLoadIndex - 0.5
        )
      ) {
        continue;
      }
      if (
        simTarget.estimatedEffortHours >
        Math.max(HIGH_EFFORT_HOURS_THRESHOLD, targetMetric.estimatedEffortHours)
      ) {
        continue;
      }
      // 3. Do not worsen global semester peak
      if (
        simStats.peakEffectiveLoad >
        semesterStatsBefore.peakEffectiveLoad + 0.1
      ) {
        continue;
      }
      // 4. Must actually reduce source week collision or effective load
      const reducesSource =
        simSource.collisionCount < targetMetric.collisionCount ||
        simSource.effectiveLoadIndex < targetMetric.effectiveLoadIndex;
      if (!reducesSource) continue;

      const varianceReductionPct =
        semesterStatsBefore.loadVariance > 0
          ? Math.round(
              ((semesterStatsBefore.loadVariance - simStats.loadVariance) /
                semesterStatsBefore.loadVariance) *
                1000
            ) / 10
          : 0;

      const resolvesSource =
        !simSource.isFlagged && simSource.collisionCount < 3;
      const direction: "FORWARD" | "BACKWARD" =
        delta > 0 ? "FORWARD" : "BACKWARD";

      const objectiveScore =
        (resolvesSource ? 1000 : 0) +
        (simStats.peakEffectiveLoad < semesterStatsBefore.peakEffectiveLoad
          ? 200
          : 0) +
        varianceReductionPct * 5 -
        Math.abs(delta) * 20 -
        (direction === "BACKWARD" ? 25 : 0) -
        (constraints.isGroupProject ? 15 : 0);

      const proposedDue = addDays(originalDue, delta * 7);
      const academicConstraintSummary =
        direction === "FORWARD"
          ? `Sesuai urutan materi (rentang aman Pekan ${constraints.earliestAllowedWeek}–${constraints.latestAllowedWeek}), tidak melintasi batas UTS/UAS.`
          : `Mundur dalam rentang aman (Pekan ${constraints.earliestAllowedWeek}–${constraints.latestAllowedWeek}); pastikan materi prasyarat sudah diajarkan.`;

      const groupCoordinationWarning = constraints.isGroupProject
        ? "Tugas kelompok: pergeseran perlu diumumkan ke seluruh anggota tim."
        : undefined;

      candidates.push({
        assignmentId: assignment.id,
        assignmentTitle: assignment.title,
        courseCode: assignment.courseCode || "COURSE",
        originalWeek: targetWeekNumber,
        proposedWeek: candidateWeek,
        originalDueDate: originalDue.toISOString(),
        proposedDueDate: proposedDue.toISOString(),
        loadReductionDelta: assignment.weightScore,
        originalCollisionCount: targetMetric.collisionCount,
        projectedCollisionCount: simSource.collisionCount,
        originalTargetCollisionCount: candidateWeekMetricBefore.collisionCount,
        projectedTargetCollisionCount: simTarget.collisionCount,
        originalEffectiveLoad: targetMetric.effectiveLoadIndex,
        projectedEffectiveLoad: simSource.effectiveLoadIndex,
        originalTargetEffectiveLoad:
          candidateWeekMetricBefore.effectiveLoadIndex,
        projectedTargetEffectiveLoad: simTarget.effectiveLoadIndex,
        originalEffortHours: targetMetric.estimatedEffortHours,
        projectedEffortHours: simSource.estimatedEffortHours,
        originalTargetEffortHours:
          candidateWeekMetricBefore.estimatedEffortHours,
        projectedTargetEffortHours: simTarget.estimatedEffortHours,
        semesterPeakBefore: semesterStatsBefore.peakEffectiveLoad,
        semesterPeakAfter: simStats.peakEffectiveLoad,
        varianceReductionPct,
        isGroupProject: constraints.isGroupProject,
        groupCoordinationWarning,
        academicConstraintSummary,
        direction,
        objectiveScore: Math.round(objectiveScore * 10) / 10,
        weekDelta: Math.abs(delta),
        reason: resolvesSource
          ? `Menyelesaikan Pekan Kritis ${targetWeekNumber} (${targetMetric.collisionCount}→${simSource.collisionCount} tugas besar) & meratakan beban semester (variansi ${varianceReductionPct >= 0 ? `-${varianceReductionPct}%` : `+${Math.abs(varianceReductionPct)}%`}).`
          : `Mengurangi beban Pekan ${targetWeekNumber} (${targetMetric.effectiveLoadIndex}→${simSource.effectiveLoadIndex} poin efektif) dan menjaga Pekan ${candidateWeek} tetap aman (${simTarget.collisionCount} tugas besar).`,
      });
      validMovesForAssignment += 1;
    }

    if (validMovesForAssignment === 0) {
      blockedConstraints.push({
        assignmentId: assignment.id,
        assignmentTitle: assignment.title,
        courseCode: assignment.courseCode || "COURSE",
        constraintType: "TARGET_OVERLOAD",
        reason: `Tidak ada pekan aman dalam rentang akademik (Pekan ${constraints.earliestAllowedWeek}–${constraints.latestAllowedWeek}) tanpa memicu tabrakan atau melampaui batas beban ${HIGH_EFFECTIVE_LOAD_THRESHOLD} poin / ${HIGH_EFFORT_HOURS_THRESHOLD} jam.`,
      });
    }
  }

  candidates.sort((a, b) => {
    const aResolves = a.projectedCollisionCount < 3 ? 1 : 0;
    const bResolves = b.projectedCollisionCount < 3 ? 1 : 0;
    if (aResolves !== bResolves) return bResolves - aResolves;

    const aPeakDrop = a.semesterPeakAfter <= a.semesterPeakBefore ? 1 : 0;
    const bPeakDrop = b.semesterPeakAfter <= b.semesterPeakBefore ? 1 : 0;
    if (aPeakDrop !== bPeakDrop) return bPeakDrop - aPeakDrop;

    if (Math.abs(b.varianceReductionPct - a.varianceReductionPct) > 0.5) {
      return b.varianceReductionPct - a.varianceReductionPct;
    }
    if (a.isGroupProject !== b.isGroupProject) {
      return a.isGroupProject ? 1 : -1;
    }
    if (a.direction !== b.direction) {
      return a.direction === "FORWARD" ? -1 : 1;
    }
    if (a.weekDelta !== b.weekDelta) return a.weekDelta - b.weekDelta;
    return a.projectedTargetEffortHours - b.projectedTargetEffortHours;
  });

  return {
    candidates,
    blockedConstraints,
    semesterStats: semesterStatsBefore,
  };
}

/**
 * Backward-compatible wrapper returning sorted candidate list.
 */
export function findMinimalDateMoveCandidates(
  assignments: AssignmentMetricInput[],
  targetWeekNumber: number,
  totalWeeks: number = 16
): DateMoveCandidate[] {
  return analyzeDateMoveOptions(assignments, targetWeekNumber, totalWeeks)
    .candidates;
}

/**
 * Computes Pearson correlation coefficient (r) between computed effectiveLoadIndex
 * and cohort student perceived workload score (1..5).
 */
export function computePearsonCorrelation(
  pairs: { x: number; y: number }[]
): PearsonCorrelationResult {
  const n = pairs.length;
  if (n < 3) {
    return {
      r: null,
      sampleSize: n,
      interpretation:
        "Butuh minimal 3 pekan data kalibrasi untuk menghitung korelasi.",
    };
  }

  const meanX = pairs.reduce((s, p) => s + p.x, 0) / n;
  const meanY = pairs.reduce((s, p) => s + p.y, 0) / n;

  let num = 0;
  let denX = 0;
  let denY = 0;
  for (const p of pairs) {
    const dx = p.x - meanX;
    const dy = p.y - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }

  const denom = Math.sqrt(denX * denY);
  if (denom === 0) {
    return {
      r: 0,
      sampleSize: n,
      interpretation:
        "Variasi skor belum cukup untuk mengukur korelasi linear.",
    };
  }

  const r = Math.round((num / denom) * 100) / 100;
  const absR = Math.abs(r);
  let interpretation =
    "Korelasi lemah antara indeks sistem dan persepsi mahasiswa.";
  if (absR >= 0.75) {
    interpretation =
      "Korelasi kuat: Indeks Beban selaras dengan tingkat berat yang dirasakan mahasiswa.";
  } else if (absR >= 0.5) {
    interpretation =
      "Korelasi sedang: Indeks Beban cukup mencerminkan persepsi beban mahasiswa.";
  }

  return { r, sampleSize: n, interpretation };
}
