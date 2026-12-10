import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { addDays } from "date-fns";
import { requireCapability } from "@/lib/session";
import { toErrorResponse } from "@/lib/api-error";
import {
  computeAllWeeklyMetrics,
  computeSemesterStats,
  AssignmentMetricInput,
} from "@/lib/calculator";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const { user } = await requireCapability("dashboard.view");

    const { searchParams } = new URL(req.url);
    const requestedProgramId = searchParams.get("programId");

    const effectiveProgramId =
      user.role === "ADMIN" && requestedProgramId
        ? requestedProgramId
        : user.programId;

    const programs =
      user.role === "ADMIN"
        ? await prisma.program.findMany({
            orderBy: { code: "asc" },
            select: { id: true, code: true, name: true },
          })
        : [];

    const program =
      (effectiveProgramId
        ? await prisma.program.findUnique({ where: { id: effectiveProgramId } })
        : null) || (await prisma.program.findFirst());
    if (!program) {
      return NextResponse.json({ error: "Program not found" }, { status: 404 });
    }

    const dbMetrics = await prisma.weeklyMetric.findMany({
      where: { programId: program.id },
      orderBy: { weekNumber: "asc" },
    });

    const assignments = await prisma.assignment.findMany({
      where: { course: { programId: program.id } },
      select: {
        id: true,
        title: true,
        type: true,
        weekNumber: true,
        weightScore: true,
        courseId: true,
        dueDate: true,
        estimatedHours: true,
        prepWindowWeeks: true,
        earliestAllowedWeek: true,
        latestAllowedWeek: true,
        isGroupProject: true,
        isLocked: true,
        course: {
          select: {
            courseCode: true,
            courseName: true,
            color: true,
            lecturer: {
              select: { id: true, name: true },
            },
          },
        },
      },
    });

    const metricInputs: AssignmentMetricInput[] = assignments.map((a) => ({
      id: a.id,
      courseId: a.courseId,
      courseCode: a.course.courseCode,
      title: a.title,
      type: a.type,
      weightScore: a.weightScore,
      dueDate: a.dueDate,
      weekNumber: a.weekNumber,
      estimatedHours: a.estimatedHours,
      prepWindowWeeks: a.prepWindowWeeks,
      earliestAllowedWeek: a.earliestAllowedWeek,
      latestAllowedWeek: a.latestAllowedWeek,
      isGroupProject: a.isGroupProject,
      isLocked: a.isLocked,
    }));

    const liveMetricsMap = computeAllWeeklyMetrics(
      metricInputs,
      program.totalWeeks
    );
    const semesterStats = computeSemesterStats(liveMetricsMap);
    const semStart = new Date(program.semesterStartDate);

    const dbByWeek = new Map(dbMetrics.map((m) => [m.weekNumber, m]));

    const enrichedMetrics = Array.from(
      { length: program.totalWeeks },
      (_, idx) => {
        const weekNum = idx + 1;
        const live = liveMetricsMap.get(weekNum)!;
        const dbRow = dbByWeek.get(weekNum);
        const weekAssignments = assignments.filter(
          (a) => a.weekNumber === weekNum
        );
        const uniqueCourses = Array.from(
          new Set(weekAssignments.map((a) => a.course.courseCode))
        );

        const lecturerNames = Array.from(
          new Set(
            weekAssignments
              .map((a) => a.course.lecturer?.name)
              .filter(Boolean) as string[]
          )
        );

        const dueDates = weekAssignments
          .map((a) => a.dueDate)
          .filter(Boolean)
          .sort();
        const dueDateRange =
          dueDates.length > 0
            ? {
                earliest: dueDates[0].toISOString(),
                latest: dueDates[dueDates.length - 1].toISOString(),
              }
            : null;

        const weekStart = addDays(semStart, (weekNum - 1) * 7);
        const weekEnd = addDays(weekStart, 6);

        return {
          id: dbRow?.id || `week-${program.id}-${weekNum}`,
          programId: program.id,
          weekNumber: weekNum,
          loadIndex: live.loadIndex,
          effectiveLoadIndex: live.effectiveLoadIndex,
          estimatedEffortHours: live.estimatedEffortHours,
          collisionCount: live.collisionCount,
          uniqueMajorCoursesCount: live.uniqueMajorCoursesCount,
          sameCourseMajorClusters: live.sameCourseMajorClusters,
          isFlagged: live.isFlagged,
          computedAt: dbRow?.computedAt || new Date(),
          totalAssignments: live.totalAssignments,
          majorAssignmentsCount: live.majorAssignmentsCount,
          courses: uniqueCourses,
          lecturerNames,
          dueDateRange,
          weekDateRange: {
            start: weekStart.toISOString(),
            end: weekEnd.toISOString(),
          },
          assignmentsSummary: weekAssignments.map((a) => ({
            id: a.id,
            courseCode: a.course.courseCode,
            color: a.course.color,
            weightScore: a.weightScore,
          })),
        };
      }
    );

    return NextResponse.json({
      program: {
        id: program.id,
        code: program.code,
        name: program.name,
        semesterStartDate: program.semesterStartDate,
        totalWeeks: program.totalWeeks,
      },
      programs,
      metrics: enrichedMetrics,
      summary: {
        totalWeeks: program.totalWeeks,
        flaggedWeeksCount: semesterStats.flaggedWeeksCount,
        peakLoadIndex: semesterStats.peakLoadIndex,
        peakEffectiveLoad: semesterStats.peakEffectiveLoad,
        peakEffortHours: semesterStats.peakEffortHours,
        avgLoadIndex: Math.round(semesterStats.avgEffectiveLoad),
        loadVariance: semesterStats.loadVariance,
      },
    });
  } catch (error) {
    const authError = toErrorResponse(error);
    if (authError) return authError;
    console.error("Error fetching heatmap metrics:", error);
    return NextResponse.json(
      { error: "Failed to fetch heatmap metrics" },
      { status: 500 }
    );
  }
}
