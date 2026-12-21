/**
 * Studio casting, section overrides, delays, speed, and volume.
 * Premium writes. GET stays readable so the panel can show the upgrade state.
 */

import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/errors";
import { requireOwnedJob, requireSession } from "@/lib/auth/guard";
import {
  readStudioAssignment,
  studioEntitled,
  writeStudioAssignment,
} from "@/lib/tts/studio-store";
import { speakableTextForJob } from "@/lib/tts/studio-source";
import { studioChapters, speakersInText, type StudioAssignment } from "@/lib/tts/studio";
import { detectAndStoreSpeakers, scheduleDialogueDetection } from "@/lib/tts/studio-detect";
import {
  clampPreDelayMs,
  clampStudioSpeed,
  clampVolumeDb,
  jobSectionMap,
  listJobSections,
  readStudioState,
  upsertJobSection,
} from "@/lib/tts/studio-sections";
import { indexesForScope, previewRerenderCount, type StudioApplyScope } from "@/lib/tts/studio-plan";
import { requeueStudioSections, studioJobBusyError } from "@/lib/tts/studio-requeue";
import { remasterStudioSectionsOnHost } from "@/lib/tts/studio-audio-dispatch";
import { hydrateStudioSections } from "@/lib/tts/studio-hydrate";
import { loadFrozenScript } from "@/lib/tts/frozen-script";
import { speakerAppearanceStats } from "@/lib/tts/studio-turns";
import { suggestPronunciationTerms } from "@/lib/tts/studio-suggest";
import { listPronunciationEntries } from "@/lib/tts/pronunciation-dict";
import { studioSectionAudioUrl } from "@/lib/tts/studio-section-audio";
import { studioUnavailableResponse } from "@/lib/features/studio-gate";

function premiumRefusal() {
  return NextResponse.json(
    { error: "Studio is part of Premium.", code: "STUDIO_NOT_IN_PLAN" },
    { status: 402 }
  );
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const hidden = studioUnavailableResponse();
  if (hidden) return hidden;
  try {
    const session = await requireSession(request);
    const { id } = await context.params;
    const { job } = await requireOwnedJob(request, id);
    const entitled = await studioEntitled(session.userId);
    const assignment = await readStudioAssignment(id);
    const outline = await speakableTextForJob(id);
    const state = await readStudioState(id);
    if (outline && state.dialogueStatus !== "ready") {
      scheduleDialogueDetection(id);
    }
    const sections = await listJobSections(id);
    const sectionSpeakers = outline
      ? outline.sections
          .map((section) => {
            const override = sections.find((row) => row.sectionIndex === section.index);
            return override?.speaker ?? section.speaker ?? null;
          })
          .filter((name): name is string => Boolean(name))
      : [];
    const speakers = outline
      ? speakersInText(outline.text, [...state.speakers, ...sectionSpeakers])
      : state.speakers;
    const sectionRows = outline
      ? outline.sections.map((section) => {
          const override = sections.find((row) => row.sectionIndex === section.index);
          return {
            index: section.index,
            text: override?.textOverride ?? section.text,
            speaker: override?.speaker ?? section.speaker ?? null,
          };
        })
      : [];
    const dict = await listPronunciationEntries(session.userId, id).catch(() => []);
    return NextResponse.json({
      entitled,
      assignment,
      chapters: outline ? studioChapters({ sections: outline.sections }) : [],
      speakers,
      speakerStats: speakerAppearanceStats(sectionRows),
      suggestions: outline
        ? suggestPronunciationTerms(
            outline.text,
            dict.map((entry) => entry.phrase)
          )
        : [],
      sections: outline
        ? outline.sections.map((section) => {
            const override = sections.find((row) => row.sectionIndex === section.index);
            return {
              index: section.index,
              chapterIndex: section.chapterIndex,
              chapterTitle: section.chapterTitle,
              speaker: override?.speaker ?? section.speaker ?? null,
              text: override?.textOverride ?? section.text,
              voiceId: override?.voiceId ?? assignment.bySpeaker[section.speaker ?? ""] ?? assignment.byChapter[section.chapterIndex] ?? job.catalog_voice_id ?? null,
              preDelayMs: override?.preDelayMs ?? 0,
              speed: override?.speed ?? null,
              volumeDb: override?.volumeDb ?? 0,
              audioUrl: studioSectionAudioUrl(id, section.index, job.segments_json),
            };
          })
        : [],
      dialogueStatus: state.dialogueStatus,
      music: {
        enabled: state.musicEnabled,
        volumeDb: state.musicVolumeDb,
        duckRatio: state.musicDuckRatio,
        present: Boolean(state.musicStorageKey),
      },
      defaultVoiceId: typeof job.catalog_voice_id === "string" ? job.catalog_voice_id : null,
    });
  } catch (error) {
    return handleApiError(error);
  }
}

export async function PUT(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const hidden = studioUnavailableResponse();
  if (hidden) return hidden;
  try {
    const session = await requireSession(request);
    const { id } = await context.params;
    const { job } = await requireOwnedJob(request, id);
    if (!(await studioEntitled(session.userId))) return premiumRefusal();
    const body = (await request.json()) as {
      byChapter?: Record<string, unknown>;
      bySpeaker?: Record<string, unknown>;
      preview?: boolean;
      scope?: StudioApplyScope;
      voiceId?: string;
      sectionIndex?: number;
      chapterIndex?: number;
      speaker?: string;
      preDelayMs?: number;
      speed?: number | null;
      volumeDb?: number;
      bulkHeadings?: boolean;
      detectSpeakers?: boolean;
    };

    if (body.detectSpeakers) {
      const speakers = await detectAndStoreSpeakers(id);
      return NextResponse.json({ ok: true, speakers });
    }
    if (!body.preview && job.status === "processing") throw studioJobBusyError();

    const outline = await speakableTextForJob(id);
    const frozen = await loadFrozenScript(id);
    const hydrated = frozen
      ? await hydrateStudioSections({
          jobId: id,
          sections: frozen.sections,
          defaultVoiceId: typeof job.catalog_voice_id === "string" ? job.catalog_voice_id : null,
        })
      : null;
    const currentAssignment = await readStudioAssignment(id);
    const currentOverrides = await jobSectionMap(id);

    let nextAssignment: StudioAssignment = {
      byChapter: body.byChapter ? toChapterMap(body.byChapter) : currentAssignment.byChapter,
      bySpeaker: body.bySpeaker ? toSpeakerMap(body.bySpeaker) : currentAssignment.bySpeaker,
    };

    const scope = body.scope;
    const voiceId = typeof body.voiceId === "string" ? body.voiceId.trim() : "";
    const planSections = hydrated?.sections ?? outline?.sections.map((section) => ({
      index: section.index,
      text: section.text,
      chapterIndex: section.chapterIndex,
      chapterTitle: section.chapterTitle,
      charStart: 0,
      charEnd: section.text.length,
      speaker: section.speaker ?? undefined,
    })) ?? [];

    const scopedIndexes =
      scope && planSections.length
        ? indexesForScope({
            sections: planSections,
            scope,
            sectionIndex: body.sectionIndex,
            chapterIndex: body.chapterIndex,
            speaker: body.speaker,
          })
        : [];

    if (scope && voiceId) {
      if (scope === "all") {
        nextAssignment = { byChapter: {}, bySpeaker: nextAssignment.bySpeaker };
        for (const section of planSections) {
          nextAssignment.byChapter[section.chapterIndex] = voiceId;
        }
      } else if (scope === "chapter" && body.chapterIndex != null) {
        nextAssignment = {
          ...nextAssignment,
          byChapter: { ...nextAssignment.byChapter, [body.chapterIndex]: voiceId },
        };
      } else if (scope === "speaker" && body.speaker) {
        nextAssignment = {
          ...nextAssignment,
          bySpeaker: { ...nextAssignment.bySpeaker, [body.speaker]: voiceId },
        };
      }
    }

    const nextOverrides = new Map(currentOverrides);
    const delayIndexes =
      body.bulkHeadings && planSections.length
        ? planSections
            .filter((section, i) => i === 0 || section.chapterIndex !== planSections[i - 1]?.chapterIndex)
            .map((section) => section.index)
        : scopedIndexes;

    if (body.preview) {
      if (scope === "section" && body.sectionIndex != null && voiceId) {
        const current = nextOverrides.get(body.sectionIndex);
        nextOverrides.set(body.sectionIndex, {
          jobId: id,
          sectionIndex: body.sectionIndex,
          voiceId,
          speaker: current?.speaker ?? null,
          preDelayMs: current?.preDelayMs ?? 0,
          speed: current?.speed ?? null,
          volumeDb: current?.volumeDb ?? 0,
          textOverride: current?.textOverride ?? null,
          selectedTakeId: current?.selectedTakeId ?? null,
        });
      }
      if (body.speed !== undefined) {
        const speed = clampStudioSpeed(body.speed);
        const targets = scopedIndexes.length ? scopedIndexes : planSections.map((s) => s.index);
        for (const index of targets) {
          const current = nextOverrides.get(index);
          nextOverrides.set(index, {
            jobId: id,
            sectionIndex: index,
            voiceId: current?.voiceId ?? null,
            speaker: current?.speaker ?? null,
            preDelayMs: current?.preDelayMs ?? 0,
            speed,
            volumeDb: current?.volumeDb ?? 0,
            textOverride: current?.textOverride ?? null,
            selectedTakeId: current?.selectedTakeId ?? null,
          });
        }
      }
      const preview = previewRerenderCount({
        sections: planSections,
        assignment: currentAssignment,
        overrides: currentOverrides,
        defaultVoiceId: typeof job.catalog_voice_id === "string" ? job.catalog_voice_id : null,
        nextAssignment,
        nextOverrides,
      });
      return NextResponse.json({
        preview: true,
        rerenderCount: preview.count,
        indexes: preview.indexes,
        label:
          preview.count === 0
            ? null
            : `Will re-render ${preview.count} ${preview.count === 1 ? "section" : "sections"}`,
      });
    }

    if (scope === "section" && body.sectionIndex != null && voiceId) {
      await upsertJobSection(id, body.sectionIndex, { voiceId });
    }
    if (body.preDelayMs != null) {
      const delay = clampPreDelayMs(body.preDelayMs);
      const targets = delayIndexes.length ? delayIndexes : scopedIndexes;
      for (const index of targets) {
        await upsertJobSection(id, index, { preDelayMs: delay });
      }
    }
    if (body.speed !== undefined) {
      const speed = clampStudioSpeed(body.speed);
      const targets = scopedIndexes.length ? scopedIndexes : planSections.map((s) => s.index);
      for (const index of targets) {
        await upsertJobSection(id, index, { speed });
      }
    }
    if (body.volumeDb !== undefined) {
      const volumeDb = clampVolumeDb(body.volumeDb);
      const targets = scopedIndexes.length ? scopedIndexes : planSections.map((s) => s.index);
      for (const index of targets) {
        await upsertJobSection(id, index, { volumeDb });
      }
    }

    await writeStudioAssignment(id, nextAssignment);

    const afterOverrides = await jobSectionMap(id);
    const preview = previewRerenderCount({
      sections: planSections,
      assignment: currentAssignment,
      overrides: currentOverrides,
      defaultVoiceId: typeof job.catalog_voice_id === "string" ? job.catalog_voice_id : null,
      nextAssignment,
      nextOverrides: afterOverrides,
    });

    const remasterIndexes: number[] = [];
    for (const [index, after] of afterOverrides) {
      const before = currentOverrides.get(index);
      if (
        (before?.preDelayMs ?? 0) !== (after.preDelayMs ?? 0) ||
        (before?.volumeDb ?? 0) !== (after.volumeDb ?? 0)
      ) {
        remasterIndexes.push(index);
      }
    }

    let rerendered = 0;
    if (preview.indexes.length > 0 && job.status !== "queued") {
      if (job.status === "processing") throw studioJobBusyError();
      const result = await requeueStudioSections({ jobId: id, indexes: preview.indexes });
      rerendered = result.requeued;
    } else if (preview.indexes.length === 0 && remasterIndexes.length > 0) {
      if (job.status === "processing") throw studioJobBusyError();
      await remasterStudioSectionsOnHost(id, remasterIndexes);
    }

    return NextResponse.json({
      ok: true,
      assignment: await readStudioAssignment(id),
      rerenderCount: preview.count,
      rerendered,
      label:
        preview.count === 0
          ? null
          : `Will re-render ${preview.count} ${preview.count === 1 ? "section" : "sections"}`,
    });
  } catch (error) {
    return handleApiError(error);
  }
}

function toChapterMap(input: Record<string, unknown> | undefined): Record<number, string> {
  const out: Record<number, string> = {};
  for (const [key, value] of Object.entries(input ?? {})) {
    const index = Number(key);
    if (!Number.isInteger(index) || index < 0) continue;
    if (typeof value !== "string" || !value.trim()) continue;
    out[index] = value.trim();
  }
  return out;
}

function toSpeakerMap(input: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(input ?? {})) {
    if (!key.trim()) continue;
    if (typeof value !== "string" || !value.trim()) continue;
    out[key.trim()] = value.trim();
  }
  return out;
}
