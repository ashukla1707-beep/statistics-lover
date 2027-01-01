import { describe, expect, it } from "vitest";
import {
  isAllowedStatisticsLoverHostname,
  validateRecordingTemplateUrl,
} from "./recordingOrigin";

describe("Statistics Lover recording template origin", () => {
  it("allows the canonical Vercel production domain", () => {
    expect(isAllowedStatisticsLoverHostname("statistics-lover.vercel.app")).toBe(true);
  });

  it("allows Vercel preview deployments", () => {
    expect(isAllowedStatisticsLoverHostname(
      "statistics-lover-git-develop-statistics-lover.vercel.app",
    )).toBe(true);
  });

  it.each(["abcdef", "6fbb784", "6fbb784f", "1234567890abcdef"])(
    "allows Cloudflare preview deployment hash %s",
    (hash) => {
      expect(isAllowedStatisticsLoverHostname(
        `${hash}-statistics-lover.hiddenlovewithstatistics.workers.dev`,
      )).toBe(true);
    },
  );

  it("allows the stable Statistics Lover Cloudflare Worker domain", () => {
    expect(isAllowedStatisticsLoverHostname(
      "statistics-lover.hiddenlovewithstatistics.workers.dev",
    )).toBe(true);
  });

  it("keeps arbitrary Workers and lookalike hosts blocked", () => {
    expect(isAllowedStatisticsLoverHostname(
      "abcdef-other-project.hiddenlovewithstatistics.workers.dev",
    )).toBe(false);
    expect(isAllowedStatisticsLoverHostname(
      "statistics-lover.hiddenlovewithstatistics.workers.dev.evil.example",
    )).toBe(false);
    expect(isAllowedStatisticsLoverHostname(
      "statistics-lover.attacker.workers.dev",
    )).toBe(false);
  });

  it("requires HTTPS and the exact same origin", () => {
    expect(validateRecordingTemplateUrl(
      "http://statistics-lover.vercel.app",
      "http://statistics-lover.vercel.app/recording-template",
    )).toMatchObject({ valid: false, reason: "insecure_origin" });

    expect(validateRecordingTemplateUrl(
      "https://statistics-lover.vercel.app",
      "https://attacker.example/recording-template",
    )).toMatchObject({ valid: false, reason: "cross_origin_template" });
  });

  it("requires the exact recording-template path without query or hash", () => {
    expect(validateRecordingTemplateUrl(
      "https://statistics-lover.vercel.app",
      "https://statistics-lover.vercel.app/other-page",
    )).toMatchObject({ valid: false, reason: "invalid_template_path" });
    expect(validateRecordingTemplateUrl(
      "https://statistics-lover.vercel.app",
      "https://statistics-lover.vercel.app/recording-template?next=1",
    )).toMatchObject({ valid: false, reason: "invalid_template_path" });
  });

  it("rejects malformed template and origin URLs", () => {
    expect(validateRecordingTemplateUrl(
      "https://statistics-lover.vercel.app",
      "not-a-url",
    )).toMatchObject({ valid: false, reason: "invalid_template_url" });
    expect(validateRecordingTemplateUrl(
      "",
      "https://statistics-lover.vercel.app/recording-template",
    )).toMatchObject({ valid: false, reason: "invalid_request_origin" });
  });

  it("accepts a matching Cloudflare preview origin and template", () => {
    const origin = "https://6fbb784f-statistics-lover.hiddenlovewithstatistics.workers.dev";
    expect(validateRecordingTemplateUrl(
      origin,
      `${origin}/recording-template`,
    )).toMatchObject({ valid: true });
  });
});
