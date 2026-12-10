import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { requireCapability } from "@/lib/session";
import { toErrorResponse } from "@/lib/api-error";
import {
  computeAllWeeklyMetrics,
  computePearsonCorrelation,
  AssignmentMetricInput,
} from "@/lib/calculator";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const { user } = await requireCapability("week.view");
    const { searchParams } = new URL(req.url);
    const weekParam = searchParams.get("weekNumber");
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

    const feedbacks = await prisma.workloadFeedback.findMany({
      where: { programId: program.id },
      orderBy: { weekNumber: "asc" },
    });

    const assignments = await prisma.assignment.findMany({
      where: { course: { programId: program.id } },
    });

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

    const byWeek = new Map<
      number,
      { scores: number[]; hours: number[]; count: number }
    >();
    for (const fb of feedbacks) {
      if (!byWeek.has(fb.weekNumber)) {
        byWeek.set(fb.weekNumber, { scores: [], hours: [], count: 0 });
      }
      const bucket = byWeek.get(fb.weekNumber)!;
      bucket.scores.push(fb.perceivedScore);
      if (typeof fb.actualHoursSpent === "number") {
        bucket.hours.push(fb.actualHoursSpent);
      }
      bucket.count += 1;
    }

    const correlationPairs: { x: number; y: number }[] = [];
    for (const [w, bucket] of Array.from(byWeek.entries())) {
      const m = liveMetrics.get(w);
      if (!m || bucket.scores.length === 0) continue;
      const avgY =
        bucket.scores.reduce((a, b) => a + b, 0) / bucket.scores.length;
      correlationPairs.push({ x: m.effectiveLoadIndex, y: avgY });
    }

    const weekNumber = weekParam ? parseInt(weekParam, 10) : null;
    const weekBucket =
      weekNumber && !isNaN(weekNumber) ? byWeek.get(weekNumber) : undefined;

    const mySubmission =
      weekNumber && !isNaN(weekNumber)
        ? feedbacks.find(
            (f) => f.weekNumber === weekNumber && f.studentId === user.id
          ) || null
        : null;

    return NextResponse.json({
      weekSummary: weekBucket
        ? {
            weekNumber,
            responseCount: weekBucket.count,
            avgPerceivedScore:
              Math.round(
                (weekBucket.scores.reduce((a, b) => a + b, 0) /
                  weekBucket.scores.length) *
                  100
              ) / 100,
            avgActualHours:
              weekBucket.hours.length > 0
                ? Math.round(
                    (weekBucket.hours.reduce((a, b) => a + b, 0) /
                      weekBucket.hours.length) *
                      10
                  ) / 10
                : null,
          }
        : {
            weekNumber,
            responseCount: 0,
            avgPerceivedScore: null,
            avgActualHours: null,
          },
      mySubmission,
      correlation: computePearsonCorrelation(correlationPairs),
    });
  } catch (error) {
    const authError = toErrorResponse(error);
    if (authError) return authError;
    console.error("Error fetching workload feedback:", error);
    return NextResponse.json(
      { error: "Gagal memuat kalibrasi beban mahasiswa." },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const { user } = await requireCapability("week.view");
    const body = await req.json().catch(() => ({}));

    const weekNumber = Number(body.weekNumber);
    const perceivedScore = Number(body.perceivedScore);
    const actualHoursSpent =
      body.actualHoursSpent === null ||
      body.actualHoursSpent === undefined ||
      body.actualHoursSpent === ""
        ? null
        : Number(body.actualHoursSpent);
    const note =
      typeof body.note === "string" ? body.note.trim().slice(0, 300) : null;

    if (!Number.isInteger(weekNumber) || weekNumber < 1 || weekNumber > 16) {
      return NextResponse.json(
        { error: "weekNumber harus antara 1 sampai 16." },
        { status: 400 }
      );
    }
    if (
      !Number.isInteger(perceivedScore) ||
      perceivedScore < 1 ||
      perceivedScore > 5
    ) {
      return NextResponse.json(
        { error: "Skor persepsi beban harus antara 1 sampai 5." },
        { status: 400 }
      );
    }
    if (
      actualHoursSpent !== null &&
      (!Number.isInteger(actualHoursSpent) ||
        actualHoursSpent < 0 ||
        actualHoursSpent > 80)
    ) {
      return NextResponse.json(
        { error: "Jam belajar aktual harus antara 0 sampai 80 jam." },
        { status: 400 }
      );
    }

    const saved = await prisma.workloadFeedback.upsert({
      where: {
        programId_weekNumber_studentId: {
          programId: user.programId,
          weekNumber,
          studentId: user.id,
        },
      },
      create: {
        programId: user.programId,
        weekNumber,
        studentId: user.id,
        perceivedScore,
        actualHoursSpent,
        note: note || null,
      },
      update: {
        perceivedScore,
        actualHoursSpent,
        note: note || null,
      },
    });

    return NextResponse.json(
      {
        success: true,
        message:
          "Penilaian persepsi beban berhasil disimpan untuk kalibrasi cohort.",
        feedback: saved,
      },
      { status: 201 }
    );
  } catch (error) {
    const authError = toErrorResponse(error);
    if (authError) return authError;
    console.error("Error saving workload feedback:", error);
    return NextResponse.json(
      { error: "Gagal menyimpan kalibrasi beban." },
      { status: 500 }
    );
  }
}
