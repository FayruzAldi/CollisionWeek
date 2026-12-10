import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import {
  analyzeDateMoveOptions,
  computeAllWeeklyMetrics,
  inferAssignmentConstraints,
  AssignmentMetricInput,
} from "@/lib/calculator";
import { parseSubtopics } from "@/lib/utils";
import { requireCapability } from "@/lib/session";
import { toErrorResponse } from "@/lib/api-error";

export async function GET(
  req: NextRequest,
  { params }: { params: { weekNumber: string } }
) {
  try {
    const { user } = await requireCapability("week.view");

    const weekNumber = parseInt(params.weekNumber, 10);
    if (isNaN(weekNumber) || weekNumber < 1 || weekNumber > 16) {
      return NextResponse.json(
        { error: "Invalid week number" },
        { status: 400 }
      );
    }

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

    const allAssignments = await prisma.assignment.findMany({
      where: { course: { programId: program.id } },
      include: {
        course: {
          select: {
            id: true,
            courseCode: true,
            courseName: true,
            color: true,
            lecturer: {
              select: {
                id: true,
                name: true,
                email: true,
              },
            },
          },
        },
        dateMoveProposals: {
          orderBy: { createdAt: "desc" },
        },
        _count: {
          select: {
            helpRequests: true,
          },
        },
      },
    });

    const weekAssignments = allAssignments.filter(
      (a) => a.weekNumber === weekNumber
    );

    const metricInputs: AssignmentMetricInput[] = allAssignments.map((a) => ({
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

    const computedAll = computeAllWeeklyMetrics(
      metricInputs,
      program.totalWeeks
    );
    const liveWeekMetric = computedAll.get(weekNumber);

    const majorAssignments = weekAssignments.filter((a) => a.weightScore >= 3);
    const collidingCoursesMap = new Map<
      string,
      { code: string; name: string; count: number }
    >();
    for (const a of majorAssignments) {
      const code = a.course.courseCode;
      if (!collidingCoursesMap.has(code)) {
        collidingCoursesMap.set(code, {
          code,
          name: a.course.courseName,
          count: 1,
        });
      } else {
        collidingCoursesMap.get(code)!.count += 1;
      }
    }

    const assignmentById = new Map(allAssignments.map((a) => [a.id, a]));
    const analysis = analyzeDateMoveOptions(
      metricInputs,
      weekNumber,
      program.totalWeeks
    );

    const candidates = analysis.candidates.map((c) => {
      const a = assignmentById.get(c.assignmentId);
      return {
        ...c,
        lecturerId: a?.course.lecturer.id,
        lecturerName: a?.course.lecturer.name,
      };
    });

    const savedProposals = await prisma.dateMoveProposal.findMany({
      where: {
        originalWeek: weekNumber,
        assignment: { course: { programId: program.id } },
      },
      include: {
        assignment: { include: { course: true } },
        decidedBy: { select: { id: true, name: true, role: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    return NextResponse.json({
      weekNumber,
      metric: liveWeekMetric
        ? {
            weekNumber,
            loadIndex: liveWeekMetric.loadIndex,
            effectiveLoadIndex: liveWeekMetric.effectiveLoadIndex,
            estimatedEffortHours: liveWeekMetric.estimatedEffortHours,
            collisionCount: liveWeekMetric.collisionCount,
            uniqueMajorCoursesCount: liveWeekMetric.uniqueMajorCoursesCount,
            sameCourseMajorClusters: liveWeekMetric.sameCourseMajorClusters,
            isFlagged: liveWeekMetric.isFlagged,
          }
        : {
            weekNumber,
            loadIndex: 0,
            effectiveLoadIndex: 0,
            estimatedEffortHours: 0,
            collisionCount: 0,
            uniqueMajorCoursesCount: 0,
            sameCourseMajorClusters: 0,
            isFlagged: false,
          },
      assignments: weekAssignments.map((a) => {
        const resolved = inferAssignmentConstraints(
          {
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
          },
          program.totalWeeks
        );
        return {
          id: a.id,
          courseId: a.courseId,
          courseCode: a.course.courseCode,
          courseName: a.course.courseName,
          courseColor: a.course.color,
          lecturerId: a.course.lecturer.id,
          lecturerName: a.course.lecturer.name,
          title: a.title,
          type: a.type,
          weightScore: a.weightScore,
          dueDate: a.dueDate,
          weekNumber: a.weekNumber,
          estimatedHours: resolved.estimatedHours,
          prepWindowWeeks: resolved.prepWindowWeeks,
          earliestAllowedWeek: resolved.earliestAllowedWeek,
          latestAllowedWeek: resolved.latestAllowedWeek,
          isGroupProject: resolved.isGroupProject,
          isLocked: resolved.isLocked,
          subtopics: parseSubtopics(a.subtopics),
          isMajor: a.weightScore >= 3,
          helpRequestsCount: a._count.helpRequests,
          existingProposals: a.dateMoveProposals,
        };
      }),
      collidingCourses: Array.from(collidingCoursesMap.values()),
      candidates,
      blockedConstraints: analysis.blockedConstraints,
      semesterStats: analysis.semesterStats,
      savedProposals,
    });
  } catch (error) {
    const authError = toErrorResponse(error);
    if (authError) return authError;
    console.error("Error fetching week details:", error);
    return NextResponse.json(
      { error: "Failed to fetch week details" },
      { status: 500 }
    );
  }
}
