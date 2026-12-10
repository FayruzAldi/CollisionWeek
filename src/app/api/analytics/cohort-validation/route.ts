import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { requireCapability } from "@/lib/session";
import { toErrorResponse } from "@/lib/api-error";
import {
  computeAllWeeklyMetrics,
  computeSemesterStats,
  computePearsonCorrelation,
  AssignmentMetricInput,
} from "@/lib/calculator";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const { user } = await requireCapability("analytics.view");
    const { searchParams } = new URL(req.url);
    const requestedProgramId = searchParams.get("programId");

    const effectiveProgramId =
      user.role === "ADMIN" && requestedProgramId
        ? requestedProgramId
        : user.programId;

    const program =
      (effectiveProgramId
        ? await prisma.program.findUnique({ where: { id: effectiveProgramId } })
        : null) || (await prisma.program.findFirst());

    if (!program) {
      return NextResponse.json({ error: "Program not found" }, { status: 404 });
    }

    const [proposals, feedbacks, assignments] = await Promise.all([
      prisma.dateMoveProposal.findMany({
        where: { assignment: { course: { programId: program.id } } },
        include: {
          assignment: {
            select: {
              id: true,
              title: true,
              course: { select: { courseCode: true, courseName: true } },
            },
          },
          decidedBy: { select: { id: true, name: true, role: true } },
        },
        orderBy: { updatedAt: "desc" },
      }),
      prisma.workloadFeedback.findMany({
        where: { programId: program.id },
        orderBy: { weekNumber: "asc" },
      }),
      prisma.assignment.findMany({
        where: { course: { programId: program.id } },
      }),
    ]);

    const acceptedCount = proposals.filter(
      (p) => p.status === "ACCEPTED"
    ).length;
    const rejectedCount = proposals.filter(
      (p) => p.status === "REJECTED"
    ).length;
    const pendingCount = proposals.filter((p) => p.status === "PENDING").length;
    const totalDecided = acceptedCount + rejectedCount;
    const acceptanceRate =
      totalDecided > 0 ? Math.round((acceptedCount / totalDecided) * 100) : 0;

    const reasonCounts = new Map<string, number>();
    for (const p of proposals) {
      if (p.status === "REJECTED" && p.decisionReason) {
        reasonCounts.set(
          p.decisionReason,
          (reasonCounts.get(p.decisionReason) ?? 0) + 1
        );
      }
    }

    const metricInputs: AssignmentMetricInput[] = assignments.map((a) => ({
      id: a.id,
      courseId: a.courseId,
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
    const liveMetrics = computeAllWeeklyMetrics(
      metricInputs,
      program.totalWeeks
    );
    const semesterHealth = computeSemesterStats(liveMetrics);

    const fbByWeek = new Map<
      number,
      { scores: number[]; hours: number[]; count: number }
    >();
    const uniqueStudents = new Set<string>();
    for (const fb of feedbacks) {
      uniqueStudents.add(fb.studentId);
      if (!fbByWeek.has(fb.weekNumber)) {
        fbByWeek.set(fb.weekNumber, { scores: [], hours: [], count: 0 });
      }
      const b = fbByWeek.get(fb.weekNumber)!;
      b.scores.push(fb.perceivedScore);
      if (typeof fb.actualHoursSpent === "number")
        b.hours.push(fb.actualHoursSpent);
      b.count += 1;
    }

    const correlationPairs: { x: number; y: number }[] = [];
    const weeklyComparison = Array.from(
      { length: program.totalWeeks },
      (_, i) => {
        const w = i + 1;
        const m = liveMetrics.get(w)!;
        const bucket = fbByWeek.get(w);
        const avgPerceivedScore = bucket
          ? Math.round(
              (bucket.scores.reduce((a, b) => a + b, 0) /
                bucket.scores.length) *
                100
            ) / 100
          : null;
        const avgActualHours =
          bucket && bucket.hours.length > 0
            ? Math.round(
                (bucket.hours.reduce((a, b) => a + b, 0) /
                  bucket.hours.length) *
                  10
              ) / 10
            : null;

        if (avgPerceivedScore !== null) {
          correlationPairs.push({
            x: m.effectiveLoadIndex,
            y: avgPerceivedScore,
          });
        }

        return {
          weekNumber: w,
          loadIndex: m.loadIndex,
          effectiveLoadIndex: m.effectiveLoadIndex,
          estimatedEffortHours: m.estimatedEffortHours,
          avgPerceivedScore,
          avgActualHours,
          responseCount: bucket?.count ?? 0,
        };
      }
    );

    return NextResponse.json({
      program: { id: program.id, code: program.code, name: program.name },
      proposalStats: {
        totalDecided,
        acceptedCount,
        rejectedCount,
        pendingCount,
        acceptanceRate,
        rejectionReasons: Array.from(reasonCounts.entries())
          .map(([reason, count]) => ({ reason, count }))
          .sort((a, b) => b.count - a.count),
        recentDecisions: proposals
          .filter((p) => p.status === "ACCEPTED" || p.status === "REJECTED")
          .slice(0, 8)
          .map((p) => ({
            id: p.id,
            courseCode: p.assignment.course.courseCode,
            assignmentTitle: p.assignment.title,
            originalWeek: p.originalWeek,
            proposedWeek: p.proposedWeek,
            status: p.status,
            decisionReason: p.decisionReason,
            decidedByName: p.decidedBy?.name || "Dosen Pengampu",
            updatedAt: p.updatedAt,
          })),
      },
      calibration: {
        totalFeedbackCount: feedbacks.length,
        uniqueStudentsCount: uniqueStudents.size,
        correlation: computePearsonCorrelation(correlationPairs),
        weeklyComparison,
      },
      semesterHealth,
    });
  } catch (error) {
    const authError = toErrorResponse(error);
    if (authError) return authError;
    console.error("Error fetching cohort validation analytics:", error);
    return NextResponse.json(
      { error: "Gagal memuat analitik validasi cohort." },
      { status: 500 }
    );
  }
}
