import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import {
  computeAllWeeklyMetrics,
  AssignmentMetricInput,
} from "@/lib/calculator";
import { requireCapability } from "@/lib/session";
import { toErrorResponse } from "@/lib/api-error";

export async function PATCH(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const { user } = await requireCapability("schedule.move");

    const proposalId = params.id;
    const body = await req.json();
    const action = body.action as "ACCEPT" | "REJECT";
    const decisionReason =
      typeof body.decisionReason === "string"
        ? body.decisionReason.trim().slice(0, 400)
        : "";

    if (!action || !["ACCEPT", "REJECT"].includes(action)) {
      return NextResponse.json(
        { error: "Action harus ACCEPT atau REJECT" },
        { status: 400 }
      );
    }

    let proposal = await prisma.dateMoveProposal.findUnique({
      where: { id: proposalId },
      include: { assignment: { include: { course: true } } },
    });

    if (!proposal && body.candidate) {
      const candidate = body.candidate;
      const assignment = await prisma.assignment.findUnique({
        where: { id: candidate.assignmentId },
        include: { course: true },
      });
      if (!assignment) {
        return NextResponse.json(
          { error: "Tugas tidak ditemukan." },
          { status: 404 }
        );
      }
      proposal = await prisma.dateMoveProposal.create({
        data: {
          assignmentId: candidate.assignmentId,
          originalWeek: candidate.originalWeek,
          proposedWeek: candidate.proposedWeek,
          proposedDueDate: new Date(candidate.proposedDueDate),
          loadReductionDelta: candidate.loadReductionDelta,
          status: "PENDING",
        },
        include: { assignment: { include: { course: true } } },
      });
    }

    if (!proposal) {
      return NextResponse.json(
        { error: "Usulan tidak ditemukan." },
        { status: 404 }
      );
    }

    if (
      user.role === "LECTURER" &&
      proposal.assignment.course.lecturerId !== user.id
    ) {
      return NextResponse.json(
        {
          error:
            "Anda hanya dapat menggeser jadwal tugas pada mata kuliah yang Anda ampu.",
        },
        { status: 403 }
      );
    }

    if (proposal.assignment.isLocked || proposal.assignment.type === "EXAM") {
      return NextResponse.json(
        {
          error:
            "Jadwal ujian atau milestone terkunci dan tidak dapat digeser.",
        },
        { status: 400 }
      );
    }

    if (proposal.status === "ACCEPTED") {
      return NextResponse.json(
        { error: "Usulan ini sudah diterapkan sebelumnya." },
        { status: 409 }
      );
    }

    if (action === "REJECT") {
      const updatedProposal = await prisma.dateMoveProposal.update({
        where: { id: proposal.id },
        data: {
          status: "REJECTED",
          decisionReason: decisionReason || "Ditolak oleh dosen pengampu.",
          decidedById: user.id,
        },
      });

      await prisma.studentShiftRequest.updateMany({
        where: {
          assignmentId: proposal.assignmentId,
          proposedWeek: proposal.proposedWeek,
          status: "PENDING",
        },
        data: { status: "DECLINED" },
      });

      return NextResponse.json({
        success: true,
        proposal: updatedProposal,
        message: "Usulan pergeseran ditolak dan alasan tercatat.",
      });
    }

    const updatedAssignment = await prisma.assignment.update({
      where: { id: proposal.assignmentId },
      data: {
        dueDate: proposal.proposedDueDate,
        weekNumber: proposal.proposedWeek,
      },
    });

    const updatedProposal = await prisma.dateMoveProposal.update({
      where: { id: proposal.id },
      data: {
        status: "ACCEPTED",
        decisionReason:
          decisionReason ||
          "Disetujui untuk menyeimbangkan puncak beban tanpa tabrakan baru.",
        decidedById: user.id,
      },
    });

    await prisma.studentShiftRequest.updateMany({
      where: {
        assignmentId: proposal.assignmentId,
        status: "PENDING",
      },
      data: { status: "APPROVED" },
    });

    const programId = proposal.assignment.course.programId;
    const allAssignments = await prisma.assignment.findMany({
      where: { course: { programId } },
    });

    const metricInputs: AssignmentMetricInput[] = allAssignments.map((a) => ({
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

    const computedMetricsMap = computeAllWeeklyMetrics(metricInputs, 16);

    for (const [weekNum, computed] of Array.from(
      computedMetricsMap.entries()
    )) {
      await prisma.weeklyMetric.upsert({
        where: { programId_weekNumber: { programId, weekNumber: weekNum } },
        create: {
          programId,
          weekNumber: weekNum,
          loadIndex: computed.loadIndex,
          effectiveLoadIndex: computed.effectiveLoadIndex,
          estimatedEffortHours: computed.estimatedEffortHours,
          collisionCount: computed.collisionCount,
          uniqueMajorCoursesCount: computed.uniqueMajorCoursesCount,
          isFlagged: computed.isFlagged,
        },
        update: {
          loadIndex: computed.loadIndex,
          effectiveLoadIndex: computed.effectiveLoadIndex,
          estimatedEffortHours: computed.estimatedEffortHours,
          collisionCount: computed.collisionCount,
          uniqueMajorCoursesCount: computed.uniqueMajorCoursesCount,
          isFlagged: computed.isFlagged,
          computedAt: new Date(),
        },
      });
    }

    return NextResponse.json({
      success: true,
      message: `Pergeseran diterapkan. Tugas dipindah ke Pekan ${proposal.proposedWeek}.`,
      proposal: updatedProposal,
      assignment: updatedAssignment,
      appliedBy: { id: user.id, name: user.name, role: user.role },
    });
  } catch (error) {
    const authError = toErrorResponse(error);
    if (authError) return authError;
    console.error("Gagal memproses usulan:", error);
    return NextResponse.json(
      { error: "Gagal memproses usulan pergeseran." },
      { status: 500 }
    );
  }
}
