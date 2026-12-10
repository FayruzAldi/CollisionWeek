import assert from "node:assert/strict";
import {
  computeAllWeeklyMetrics,
  computeSemesterStats,
  analyzeDateMoveOptions,
  computePearsonCorrelation,
  AssignmentMetricInput,
} from "../src/lib/calculator";

function makeAssignment(
  overrides: Partial<AssignmentMetricInput> & {
    id: string;
    courseId: string;
    weekNumber: number;
  }
): AssignmentMetricInput {
  return {
    title: `Task ${overrides.id}`,
    type: "PROJECT",
    weightScore: 3,
    dueDate: new Date(
      Date.UTC(2027, 1, 22 + (overrides.weekNumber - 1) * 7 + 4)
    ),
    ...overrides,
  };
}

// 1. Empty weeks
{
  const metrics = computeAllWeeklyMetrics([], 16);
  assert.equal(metrics.size, 16);
  for (let w = 1; w <= 16; w++) {
    const m = metrics.get(w)!;
    assert.equal(m.loadIndex, 0);
    assert.equal(m.effectiveLoadIndex, 0);
    assert.equal(m.collisionCount, 0);
    assert.equal(m.isFlagged, false);
  }
  console.log("PASS 1: Empty weeks handled cleanly");
}

// 2. Multiple major assignments in the SAME course must NOT be hidden
{
  const items: AssignmentMetricInput[] = [
    makeAssignment({
      id: "a1",
      courseId: "IF101",
      weekNumber: 5,
      weightScore: 3,
      type: "LAB",
    }),
    makeAssignment({
      id: "a2",
      courseId: "IF101",
      weekNumber: 5,
      weightScore: 4,
      type: "PROJECT",
    }),
    makeAssignment({
      id: "a3",
      courseId: "IF102",
      weekNumber: 5,
      weightScore: 3,
      type: "PROJECT",
    }),
  ];
  const metrics = computeAllWeeklyMetrics(items, 16);
  const w5 = metrics.get(5)!;
  assert.equal(w5.uniqueMajorCoursesCount, 2);
  assert.equal(w5.sameCourseMajorClusters, 1);
  assert.equal(
    w5.collisionCount,
    3,
    "Collision count must count all 3 major assignments even from same course"
  );
  assert.equal(w5.isFlagged, true);
  console.log("PASS 2: Same-course major assignment stacking detected");
}

// 3. Multi-week effort spillover into week - 1
{
  const items: AssignmentMetricInput[] = [
    makeAssignment({
      id: "p1",
      courseId: "IF101",
      weekNumber: 6,
      weightScore: 5,
      estimatedHours: 20,
      prepWindowWeeks: 2,
    }),
  ];
  const metrics = computeAllWeeklyMetrics(items, 16);
  assert.equal(
    metrics.get(5)!.estimatedEffortHours,
    8,
    "40% of 20h spills into Week 5"
  );
  assert.equal(
    metrics.get(6)!.estimatedEffortHours,
    12,
    "60% of 20h stays in Week 6"
  );
  assert.equal(metrics.get(5)!.effectiveLoadIndex, 2);
  console.log("PASS 3: Multi-week effort spillover computed accurately");
}

// 4. Locked EXAM is never suggested and appears in blockedConstraints
{
  const items: AssignmentMetricInput[] = [
    makeAssignment({
      id: "e1",
      courseId: "IF101",
      weekNumber: 8,
      weightScore: 5,
      type: "EXAM",
      isLocked: true,
    }),
    makeAssignment({
      id: "p1",
      courseId: "IF102",
      weekNumber: 8,
      weightScore: 3,
      type: "PROJECT",
      earliestAllowedWeek: 8,
      latestAllowedWeek: 8,
    }),
    makeAssignment({
      id: "p2",
      courseId: "IF103",
      weekNumber: 8,
      weightScore: 3,
      type: "PROJECT",
      earliestAllowedWeek: 8,
      latestAllowedWeek: 8,
    }),
  ];
  const analysis = analyzeDateMoveOptions(items, 8, 16);
  assert.equal(
    analysis.candidates.some((c) => c.assignmentId === "e1"),
    false
  );
  assert.equal(
    analysis.blockedConstraints.some(
      (b) => b.assignmentId === "e1" && b.constraintType === "LOCKED_EXAM"
    ),
    true
  );
  console.log(
    "PASS 4: Locked EXAM protected and explained in blockedConstraints"
  );
}

// 5. Prerequisite window (earliestAllowedWeek) & UTS boundary respected
{
  const items: AssignmentMetricInput[] = [
    makeAssignment({
      id: "m1",
      courseId: "IF101",
      weekNumber: 10,
      weightScore: 4,
      earliestAllowedWeek: 10,
      latestAllowedWeek: 12,
    }),
    makeAssignment({
      id: "m2",
      courseId: "IF102",
      weekNumber: 10,
      weightScore: 3,
      earliestAllowedWeek: 10,
      latestAllowedWeek: 10,
    }),
    makeAssignment({
      id: "m3",
      courseId: "IF103",
      weekNumber: 10,
      weightScore: 3,
      earliestAllowedWeek: 10,
      latestAllowedWeek: 10,
    }),
  ];
  const analysis = analyzeDateMoveOptions(items, 10, 16);
  assert.ok(analysis.candidates.length > 0);
  for (const c of analysis.candidates) {
    assert.ok(
      c.proposedWeek >= 10 && c.proposedWeek <= 12,
      "Must stay within [10, 12]"
    );
  }
  console.log("PASS 5: Prerequisite and academic window constraints enforced");
}

// 6. Global semester variance reduction & no target overload
{
  const items: AssignmentMetricInput[] = [
    makeAssignment({
      id: "x1",
      courseId: "C1",
      weekNumber: 4,
      weightScore: 4,
      type: "LAB",
    }),
    makeAssignment({
      id: "x2",
      courseId: "C2",
      weekNumber: 4,
      weightScore: 3,
      type: "LAB",
    }),
    makeAssignment({
      id: "x3",
      courseId: "C3",
      weekNumber: 4,
      weightScore: 3,
      type: "LAB",
    }),
    // Week 5 already heavy (2 majors), so moving to Week 5 would overload Week 5
    makeAssignment({
      id: "y1",
      courseId: "C4",
      weekNumber: 5,
      weightScore: 4,
      type: "LAB",
    }),
    makeAssignment({
      id: "y2",
      courseId: "C5",
      weekNumber: 5,
      weightScore: 4,
      type: "LAB",
    }),
  ];
  const analysis = analyzeDateMoveOptions(items, 4, 16);
  assert.equal(
    analysis.candidates.some((c) => c.proposedWeek === 5),
    false,
    "Must not overload Week 5"
  );
  const validMove = analysis.candidates[0];
  assert.ok(validMove, "Should find valid move to Week 6 or Week 3");
  assert.ok(
    validMove.varianceReductionPct > 0,
    "Should reduce global semester variance"
  );
  assert.ok(validMove.semesterPeakAfter <= validMove.semesterPeakBefore);
  console.log("PASS 6: Global variance reduced without target overload");
}

// 7. Honest no-solution case + Pearson correlation
{
  const blockedItems: AssignmentMetricInput[] = [
    makeAssignment({
      id: "b1",
      courseId: "C1",
      weekNumber: 6,
      weightScore: 4,
      earliestAllowedWeek: 6,
      latestAllowedWeek: 6,
    }),
    makeAssignment({
      id: "b2",
      courseId: "C2",
      weekNumber: 6,
      weightScore: 4,
      earliestAllowedWeek: 6,
      latestAllowedWeek: 6,
    }),
    makeAssignment({
      id: "b3",
      courseId: "C3",
      weekNumber: 6,
      weightScore: 4,
      earliestAllowedWeek: 6,
      latestAllowedWeek: 6,
    }),
  ];
  const analysis = analyzeDateMoveOptions(blockedItems, 6, 16);
  assert.equal(analysis.candidates.length, 0);
  assert.equal(analysis.blockedConstraints.length, 3);

  const corr = computePearsonCorrelation([
    { x: 4, y: 1.5 },
    { x: 8, y: 3.0 },
    { x: 14, y: 4.8 },
    { x: 16, y: 5.0 },
  ]);
  assert.ok(corr.r !== null && corr.r > 0.95);
  console.log(`PASS 7: No-solution reported honestly & Pearson r = ${corr.r}`);
}

const stats = computeSemesterStats(computeAllWeeklyMetrics([], 16));
assert.equal(stats.loadVariance, 0);
console.log("ALL 7 DETERMINISTIC ENGINE TESTS PASSED!");
