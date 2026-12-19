import assert from 'node:assert/strict';
import { getOpenAIClient } from '../src/lib/ai/client';
import { parseJobPosting } from '../src/lib/ai/jobParser';
import { analyzeResume } from '../src/lib/ai/resumeAnalyzer';
import { tailorResume, verifyTailoredResume } from '../src/lib/ai/tailoringEngine';

assert.equal(process.env.VERCEL_ENV, 'preview', 'Smoke check is preview-only');
assert.equal(process.env.VERCEL_GIT_COMMIT_REF, 'dot/resumegov-model-smoke', 'Unexpected smoke branch');
assert.ok(process.env.OPENAI_API_KEY, 'Preview has no OpenAI API key');

async function main() {
  const client = getOpenAIClient();
  client.maxRetries = 0;
  client.timeout = 35_000;
  const jobText = 'Program Analyst (GS-11), Example Agency. Duties: Review quarterly program reports, reconcile source records, and document reporting errors. Required specialized experience: Reviewed quarterly program reports and reconciled source records.';
  const resumeText = 'Jordan Sample\nProgram Analyst | Example Office\nJanuary 2020 to June 2024 | 40 hours per week\nDuties: Reviewed quarterly program reports and reconciled source records. Documented reporting errors and organized a shared corrections log. Prepared checklists to help staff compare the reports with supporting records. Used the shared log to assign follow-up questions to the relevant team and track responses. Reduced the correction backlog by 15 percent.';
  const parsed = await parseJobPosting(jobText);
  assert.ok(parsed.success && parsed.data && parsed.model === 'gpt-6-luna', 'Luna vacancy parsing failed');
  assert.match(parsed.data.gs_level, /GS[ -]?11/i);
  const scoring = await analyzeResume({
    resumeText, jobText,
    parsedJobData: {
      required_qualifications: parsed.data.required_qualifications ?? [],
      specialized_experience: parsed.data.specialized_experience ?? [],
      keywords: parsed.data.keywords ?? [],
    },
  });
  assert.ok(scoring.success && scoring.data && scoring.model === 'gpt-6-luna', 'Luna scoring failed');
  assert.ok(Number.isFinite(scoring.data.specialized_score) && scoring.data.feedback, 'Luna scoring shape invalid');
  const draft = await tailorResume({ resumeText, jobText, parsedJob: parsed.data });
  assert.ok(draft.success && draft.data && draft.model === 'gpt-6.1-terra', 'Terra tailoring failed');
  assert.match(draft.data.tailored_resume_text, /15\s*(?:%|percent)/i, 'Draft lost source achievement');
  const review = await verifyTailoredResume({ originalResume: resumeText, tailoredResume: draft.data.tailored_resume_text });
  assert.ok(review.success && review.data?.safe && review.model === 'gpt-6.1-terra', 'Terra factual verification rejected the draft');
  console.log('ResumeGov preview: Luna parsing/scoring and Terra tailoring/factual review passed.');
}
void main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Smoke check failed");
  process.exitCode = 1;
});
