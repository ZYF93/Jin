import type { ImplementationCheck } from "../../../shared/ledger/types";
import {
  completeText,
  type CompletionOptions,
  type ImageAttachment,
  type ProviderConfig,
} from "../agent/provider";
import {
  buildVisionVerifyInput,
  parseVisionVerdict,
  visionVerdictToCheck,
  type ScreenshotPlanItem,
  type VisionVerdict,
  type VisionVerifyInput,
} from "./visual-verify";

/**
 * Vision-model judging for frontend verification screenshots.
 *
 * `visual-verify.ts` stays pure (plan + prompt + verdict parsing); this
 * module is the integration layer that actually attaches the PNG to a
 * model call. The image crosses as a `data:image/png;base64,…` attachment
 * through the provider layer, which already maps image parts onto every
 * protocol (OpenAI `image_url`, Anthropic base64 source, Gemini
 * `inline_data`). Whether the configured model can actually SEE the image
 * is the provider/model's business: a text-only model will answer from
 * the prompt alone or error, so callers should only wire a judge when the
 * acceptance model is vision-capable (model-catalog `vision` flag).
 *
 * Fail-closed throughout: an empty screenshot, a judge that throws, or an
 * unparseable reply all produce a `fail` check, never a pass — a visual
 * gate that passes on garbage is worse than no gate. The one exception is
 * "no judge configured", which the caller reports as evidence-only.
 */

export interface VisionJudgeRequest {
  item: ScreenshotPlanItem;
  /** Assembled system/user prompt + checklist (see buildVisionVerifyInput). */
  input: VisionVerifyInput;
  /** Raw PNG bytes of the capture. */
  imagePng: Uint8Array;
  /** Same image as a data URL, ready to attach to a provider call. */
  imageDataUrl: string;
}

/**
 * A vision judge: receives the screenshot + checklist, returns the model
 * reply text (parsed by `parseVisionVerdict`) or an already-parsed
 * verdict. Injectable so tests and the Electron self-check can stub it
 * without a live model.
 */
export type VisionJudge = (
  request: VisionJudgeRequest,
  options?: { signal?: AbortSignal },
) => Promise<string | VisionVerdict>;

export function pngDataUrl(png: Uint8Array): string {
  return `data:image/png;base64,${Buffer.from(png).toString("base64")}`;
}

/** The slice of provider `completeText` the judge needs (injectable in tests). */
export type VisionCompleteText = (
  config: ProviderConfig,
  system: string,
  user: string,
  options: CompletionOptions,
  userImages: readonly ImageAttachment[],
) => Promise<string>;

/**
 * Build a judge backed by a provider config. The screenshot is attached
 * as an image part on the user turn; the reply must be the JSON verdict
 * object the system prompt demands.
 */
export type VisionCapability = "vision" | "text-only" | "unknown";

/**
 * Decide whether a vision judge may be wired at all (audit L4).
 * "on" with a text-only model previously let the model answer pass
 * from the prompt alone. Callers pass the model-catalog vision flag:
 * true -> vision, false -> text-only (never wire / fail closed),
 * undefined -> unknown (wire only in auto mode, detail must say the
 * capability was not confirmed).
 */
export function visionCapabilityFor(catalogVision: boolean | undefined): VisionCapability {
  return catalogVision === true ? "vision" : catalogVision === false ? "text-only" : "unknown";
}

/** Explicit not-judged check so acceptance counting sees the skip (L4). */
export function visionNotJudgedCheck(
  item: ScreenshotPlanItem,
  reason: string,
): ImplementationCheck {
  return {
    name: `visual:${item.id}`,
    status: "skip",
    detail:
      `${item.fileName}: screenshot NOT judged by a vision model (${reason}); ` +
      "evidence-only, does not count as a visual pass.",
  };
}

export function createProviderVisionJudge(input: {
  provider: ProviderConfig;
  /** Catalog capability; "text-only" judges refuse without calling the model. */
  capability?: VisionCapability;
  /** Injectable completion primitive; defaults to provider completeText. */
  complete?: VisionCompleteText;
  maxTokens?: number;
  temperature?: number;
  onUsage?: CompletionOptions["onUsage"];
}): VisionJudge {
  const complete = input.complete ?? completeText;
  return async (request, options) => {
    if (input.capability === "text-only") {
      throw new Error(
        "configured model is text-only (no vision capability); refusing to let it judge a screenshot from the prompt alone",
      );
    }
    return complete(
      input.provider,
      request.input.systemPrompt,
      request.input.userPrompt,
      {
        temperature: input.temperature ?? 0,
        maxTokens: input.maxTokens ?? 1_000,
        signal: options?.signal,
        phase: "frontend-vision-verify",
        onUsage: input.onUsage,
      },
      [{ dataUrl: request.imageDataUrl, label: request.item.fileName }],
    );
  };
}

/**
 * Judge one screenshot and turn the outcome into a check named
 * `visual:<itemId>`. Never throws for judge/model problems (they become
 * `fail` checks); only cancellation propagates.
 */
export async function judgeScreenshot(input: {
  judge: VisionJudge;
  item: ScreenshotPlanItem;
  imagePng: Uint8Array;
  criteria?: readonly string[];
  domSummary?: string;
  signal?: AbortSignal;
  /** "text-only" fails closed without calling the judge (L4). */
  capability?: VisionCapability;
}): Promise<ImplementationCheck> {
  const { item } = input;
  if (input.capability === "text-only") {
    return {
      name: `visual:${item.id}`,
      status: "fail",
      detail:
        `${item.fileName}: vision judging forced on but the configured model is text-only; ` +
        "a pass from the prompt alone would be fabricated (failed closed). " +
        "Pick a vision-capable acceptance model or set vision to auto/off.",
    };
  }
  if (input.imagePng.length === 0) {
    return {
      name: `visual:${item.id}`,
      status: "fail",
      detail: `${item.fileName}: screenshot is empty (0 bytes); nothing for the vision model to judge (failed closed)`,
    };
  }
  const visionInput = buildVisionVerifyInput({
    item,
    criteria: input.criteria,
    domSummary: input.domSummary,
  });
  let reply: string | VisionVerdict;
  try {
    reply = await input.judge(
      {
        item,
        input: visionInput,
        imagePng: input.imagePng,
        imageDataUrl: pngDataUrl(input.imagePng),
      },
      { signal: input.signal },
    );
  } catch (error) {
    if (input.signal?.aborted) throw error;
    return {
      name: `visual:${item.id}`,
      status: "fail",
      detail:
        `${item.fileName}: vision judge call failed: ` +
        `${error instanceof Error ? error.message : String(error)} (failed closed; ` +
        "check the acceptance model is vision-capable and reachable)",
    };
  }
  const verdict = typeof reply === "string" ? parseVisionVerdict(reply) : reply;
  return visionVerdictToCheck(item, verdict);
}
