import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { validateEnvironment } from "../src/index.ts";

const validEnvironment = {
  SONAR_HOST_URL: "https://sonarcloud.io",
  SONAR_ORG: "example",
  SONAR_PROJECT_KEY: "Example_project",
  SONAR_TOKEN: "placeholder-token",
  TIRION_BIN: path.resolve("tirion.exe"),
  TIRION_MODEL: "gpt-4.1",
};

test("environment validation reports missing variable names without values", () => {
  assert.throws(
    () => validateEnvironment({ SONAR_TOKEN: "must-not-appear" }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /SONAR_HOST_URL/);
      assert.doesNotMatch(error.message, /must-not-appear/);
      return true;
    },
  );
});

test("environment validation requires an absolute Tirion executable path", () => {
  assert.throws(
    () => validateEnvironment({ ...validEnvironment, TIRION_BIN: "tirion.exe" }),
    /TIRION_BIN must be an absolute path/,
  );
});

test("environment validation accepts a valid live configuration", () => {
  const config = validateEnvironment(validEnvironment);
  assert.equal(config.hostUrl, "https://sonarcloud.io");
  assert.equal(config.dryRun, false);
  assert.equal(config.maxIssues, 5);
  assert.equal(config.submitDraftPr, false);
});

test("environment validation accepts explicit dry-run mode", () => {
  const config = validateEnvironment({
    ...validEnvironment,
    NIGHTGATE_DRY_RUN: "true",
  });
  assert.equal(config.dryRun, true);
});

test("GitHub settings are optional unless live draft PR submission is enabled", () => {
  assert.doesNotThrow(() => validateEnvironment(validEnvironment));
  assert.throws(
    () => validateEnvironment({
      ...validEnvironment,
      NIGHTGATE_SUBMIT_DRAFT_PR: "true",
      GITHUB_TOKEN: "must-not-appear",
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /GITHUB_REPOSITORY/);
      assert.doesNotMatch(error.message, /must-not-appear/);
      return true;
    },
  );

  const dryRun = validateEnvironment({
    ...validEnvironment,
    NIGHTGATE_DRY_RUN: "true",
    NIGHTGATE_SUBMIT_DRAFT_PR: "true",
  });
  assert.equal(dryRun.submitDraftPr, true);
  assert.equal(dryRun.githubToken, undefined);
  assert.equal(dryRun.githubRepository, undefined);

  const live = validateEnvironment({
    ...validEnvironment,
    NIGHTGATE_SUBMIT_DRAFT_PR: "true",
    GITHUB_TOKEN: "placeholder-github-token",
    GITHUB_REPOSITORY: "Rerishabh/NightGate",
  });
  assert.equal(live.submitDraftPr, true);
  assert.equal(live.githubRepository, "Rerishabh/NightGate");
  assert.equal(live.githubToken, "placeholder-github-token");
});

test("environment validation rejects invalid dry-run and issue limits", () => {
  assert.throws(
    () => validateEnvironment({ ...validEnvironment, NIGHTGATE_DRY_RUN: "yes" }),
    /NIGHTGATE_DRY_RUN/,
  );
  assert.throws(
    () => validateEnvironment({ ...validEnvironment, NIGHTGATE_MAX_ISSUES_PER_RUN: "0" }),
    /NIGHTGATE_MAX_ISSUES_PER_RUN/,
  );
  assert.throws(
    () => validateEnvironment({
      ...validEnvironment,
      NIGHTGATE_SUBMIT_DRAFT_PR: "sometimes",
    }),
    /NIGHTGATE_SUBMIT_DRAFT_PR/,
  );
});
