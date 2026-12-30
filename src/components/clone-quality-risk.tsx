"use client";

import { Loader2 } from "lucide-react";
import type { CloneQualityRisk } from "@/lib/upload-client";
import { REFERENCE_QUALITY_COPY } from "@/lib/tts/reference-quality/config";

/**
 * Shown when the worker reference gate thinks a clip may not clone well.
 * The sample is already uploaded, so "Continue anyway" does not upload again.
 * Quiet borderless inline text: one issue line, then the two actions.
 */
export function CloneQualityRiskNotice({
  risk,
  busy,
  continueDisabled,
  onChooseAnother,
  onContinue,
}: {
  risk: CloneQualityRisk;
  busy?: boolean;
  /** Consent not yet given, so "Continue anyway" cannot create the clone. */
  continueDisabled?: boolean;
  onChooseAnother: () => void;
  onContinue: () => void;
}) {
  const issue = risk.issues[0]?.detail;
  return (
    <div role="alert" className="space-y-1">
      <p className="text-sm text-foreground">{risk.headline}</p>
      <p className="text-xs leading-relaxed text-muted-foreground">{risk.body}</p>
      {issue ? (
        <p className="text-xs leading-relaxed text-muted-foreground">{issue}</p>
      ) : null}
      <div className="flex flex-wrap items-center gap-x-5 pt-2">
        <button
          type="button"
          onClick={onChooseAnother}
          disabled={busy}
          className="inline-flex min-h-11 items-center px-1 text-sm text-foreground underline decoration-copper/60 underline-offset-4 transition-opacity hover:opacity-70 disabled:cursor-not-allowed disabled:opacity-30"
        >
          {REFERENCE_QUALITY_COPY.chooseAnother}
        </button>
        <button
          type="button"
          onClick={onContinue}
          disabled={busy || continueDisabled}
          className="inline-flex min-h-11 items-center gap-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-30"
        >
          {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
          {REFERENCE_QUALITY_COPY.continueAnyway}
        </button>
      </div>
    </div>
  );
}
