// @botsteam-commerce/ai — provider conformance suite (Phase 6 workstream A).
//
// Pins the provider contract: shape first, then one call per method
// with a fixed sample input, each output parsed against the shared Zod
// output schema. A real adapter passes the same suite before it is
// registered — the test provider is not special-cased anywhere.

import {
  aiImageOutputSchema,
  aiSpeechOutputSchema,
  aiTextOutputSchema,
  aiTranscribeOutputSchema,
  aiTranslateOutputSchema,
  aiVideoOutputSchema,
} from "../../commerce-core/src/validation.mjs";
import { assertProviderShape } from "./index.mjs";

export async function runProviderConformance(provider) {
  assertProviderShape(provider);
  const checks = [];
  const text = await provider.generateText({ prompt: "Write a product tagline for a cotton tent." });
  checks.push(["generateText", aiTextOutputSchema.parse(text)]);
  const image = await provider.generateImage({ prompt: "A cotton tent at sunrise", width: 512, height: 512 });
  checks.push(["generateImage", aiImageOutputSchema.parse(image)]);
  const video = await provider.generateVideo({ prompt: "A 15-second tent setup video" });
  checks.push(["generateVideo", aiVideoOutputSchema.parse(video)]);
  const speech = await provider.speak({ text: "This tent fits four people.", language: "hi" });
  checks.push(["speak", aiSpeechOutputSchema.parse(speech)]);
  const transcript = await provider.transcribe({ audioRef: "test-audio-001" });
  checks.push(["transcribe", aiTranscribeOutputSchema.parse(transcript)]);
  const translation = await provider.translate({ text: "This tent fits four people.", targetLanguage: "hi" });
  checks.push(["translate", aiTranslateOutputSchema.parse(translation)]);
  return checks;
}
