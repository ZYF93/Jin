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
export function createProviderVisionJudge(input: {
  provider: ProviderConfig;
  /** Injectable completion primitive; defaults to provider completeText. */
  complete?: VisionCompleteText;
  maxTokens?: number;
  temperature?: number;
  onUsage?: CompletionOptions["onUsage"];
}): VisionJudge {
  const complete = input.complete ?? completeText;
  return async (request, options) =>
    complete(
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
}): Promise<ImplementationCheck> {
  const { item } = input;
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
