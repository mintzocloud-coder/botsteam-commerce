// @botsteam-commerce/ai — test-mode AI adapter (Phase 6 workstream A).
//
// A REAL adapter, not a mock: it implements the full AI provider
// interface, validates every input with the shared Zod schemas, and
// returns outputs that parse against the shared output schemas — so
// every caller (A+ content, size charts, translation jobs, image
// flows) can be built and tested against it. What it does NOT do is
// touch a live model: there is no network call, no model, no key, and
// every output is deterministic and tagged [TEST], so test content can
// never be mistaken for a real generation.
//
// Determinism is the contract: the same input always returns the same
// output. Tests assert it, and the conformance suite pins the shapes.

import {
  aiImageInputSchema,
  aiImageOutputSchema,
  aiSpeechInputSchema,
  aiSpeechOutputSchema,
  aiTextInputSchema,
  aiTextOutputSchema,
  aiTranscribeInputSchema,
  aiTranscribeOutputSchema,
  aiTranslateInputSchema,
  aiTranslateOutputSchema,
  aiVideoInputSchema,
  aiVideoOutputSchema,
} from "../../commerce-core/src/validation.mjs";

function escapeXml(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// A placeholder image is an inline SVG, never a fetched file: the
// pipeline (store the URL, render it, approve it) is fully testable
// with no network and no storage.
function placeholderImageUrl(prompt, width, height) {
  const label = escapeXml(prompt.slice(0, 80));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#e8e4dc"/><text x="50%" y="50%" font-family="sans-serif" font-size="24" fill="#5b5347" text-anchor="middle">[TEST IMAGE] ${label}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function createTestProvider() {
  return {
    provider: "test",

    async generateText(input) {
      const parsed = aiTextInputSchema.parse(input);
      return aiTextOutputSchema.parse({
        text: `[TEST] ${parsed.prompt}`,
        provider: "test",
        test: true,
      });
    },

    async generateImage(input) {
      const parsed = aiImageInputSchema.parse(input);
      return aiImageOutputSchema.parse({
        url: placeholderImageUrl(parsed.prompt, parsed.width, parsed.height),
        width: parsed.width,
        height: parsed.height,
        provider: "test",
        test: true,
      });
    },

    // A real video adapter renders frames; the test adapter returns the
    // storyboard the video WOULD be cut from — same shape, no render
    // cost, and the approval flow is identical.
    async generateVideo(input) {
      const parsed = aiVideoInputSchema.parse(input);
      return aiVideoOutputSchema.parse({
        storyboard: [
          { scene: 1, caption: `[TEST] Opening: ${parsed.prompt}` },
          { scene: 2, caption: "[TEST] Product in use" },
          { scene: 3, caption: "[TEST] Closing: shop now" },
        ],
        provider: "test",
        test: true,
      });
    },

    // No audio is rendered: the test adapter returns the text that
    // WOULD be spoken, so the voice flow (draft -> approve -> publish)
    // is testable with no TTS model and no audio storage.
    async speak(input) {
      const parsed = aiSpeechInputSchema.parse(input);
      return aiSpeechOutputSchema.parse({
        text: parsed.text,
        language: parsed.language,
        audioBase64: null,
        provider: "test",
        test: true,
      });
    },

    async transcribe(input) {
      const parsed = aiTranscribeInputSchema.parse(input);
      return aiTranscribeOutputSchema.parse({
        text: `[TEST] Transcription of ${parsed.audioRef}`,
        provider: "test",
        test: true,
      });
    },

    async translate(input) {
      const parsed = aiTranslateInputSchema.parse(input);
      return aiTranslateOutputSchema.parse({
        text: `[TEST:${parsed.targetLanguage}] ${parsed.text}`,
        sourceLanguage: null,
        targetLanguage: parsed.targetLanguage,
        provider: "test",
        test: true,
      });
    },
  };
}
