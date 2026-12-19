import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

const userId = 'c0d03d2e-39d5-47e2-899f-f02011d1cb3f';
const analysisId = 'd40f4b10-e383-49ca-8145-7d02851e8ca4';
const resumeText = 'Title: Program Analyst. Employer: Example Agency. January 2020 to June 2024. 40 hours per week. Duties: Reviewed quarterly program reports, reconciled source records, documented reporting errors, and reduced the correction backlog by 15 percent.';
const jobText = 'Program Analyst, GS-11. Specialized experience: Reviewed quarterly program reports.';
const parsedJob = {
  title: 'Program Analyst', gs_level: 'GS-11',
  required_qualifications: ['Reviewed quarterly program reports'],
  specialized_experience: ['Reviewed quarterly program reports'],
  keywords: ['reports'], duties: [],
};
const safeReview = { safe: true, unsupported_claims: [], lost_critical_facts: [], notes: [] };
const unsafeReview = {
  safe: false, unsupported_claims: ['Invented active clearance'], lost_critical_facts: [], notes: [],
};
const fixedText = resumeText.replace('Duties:', 'Responsibilities:');
const draft = (text) => ({
  tailored_resume_text: text, change_summary: ['Clarified existing duties'],
  matched_requirements: ['Reviewed quarterly program reports'],
  unresolved_gaps: [], questions_for_user: [],
});

let state;
function reset(responses) {
  state = { responses: [...responses], requests: [], inserts: [], updates: [], charges: [] };
}

process.env.OPENAI_API_KEY = 'test-fixture-no-external-access';
process.env.OPENAI_BASE_URL = 'https://api.openai.com/v1';
mock.method(globalThis, 'fetch', async (url, init) => {
  assert.equal(String(url), 'https://api.openai.com/v1/chat/completions');
  assert.equal(init.method, 'POST');
  state.requests.push(JSON.parse(init.body));
  assert.ok(state.responses.length, 'unexpected OpenAI request');
  const next = state.responses.shift();
  return Response.json({
    choices: [{ message: { content: typeof next === 'string' ? next : JSON.stringify(next) } }],
    usage: { total_tokens: 10 },
  });
});

const db = {
  from(table) {
    let inserting = false;
    const query = {
      select() { return query; },
      eq() { return query; },
      insert(data) { inserting = true; state.inserts.push({ table, data }); return query; },
      update(data) { state.updates.push({ table, data }); return query; },
      async single() {
        if (inserting) return { data: { id: table === 'analyses' ? analysisId : table }, error: null };
        if (table === 'users') return { data: { free_analysis_count: 0, last_free_analysis_at: null, plan_type: state.paid ? 'basic' : 'free', credits_remaining: 1 }, error: null };
        if (table === 'analyses') return { data: { resume_id: 'resume', job_post_id: 'job' }, error: null };
        if (table === 'resumes') return { data: { original_text: resumeText }, error: null };
        if (table === 'job_posts') return { data: { original_text: jobText, parsed_json: parsedJob }, error: null };
        throw new Error(`Unexpected query: ${table}`);
      },
      async maybeSingle() { assert.equal(table, 'optimizations'); return { data: null, error: null }; },
      then(resolve) { resolve({ error: null }); },
    };
    return query;
  },
  async rpc(name, data) {
    assert.equal(name, 'save_optimization_and_charge');
    state.charges.push(data);
    return { data: {
      compressed_resume_text: data.p_text,
      final_word_count: data.p_word_count,
      qualification_coverage_percent: data.p_coverage,
      reused: false,
    }, error: null };
  },
};
mock.module('../../src/lib/supabase/server.ts', { namedExports: {
  createClient: async () => ({ ...db, auth: { getUser: async () => ({ data: { user: { id: userId } }, error: null }) } }),
} });
mock.module('../../src/lib/supabase/admin.ts', { namedExports: { createAdminClient: () => db } });

const { POST: freeAnalyze } = await import('../../src/app/api/free-analyze/route.ts');
const { POST: optimize } = await import('../../src/app/api/optimize/route.ts');

function request(path, data) {
  return new Request(`http://localhost/api/${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
  });
}

function assertRequests(model, limits) {
  assert.deepEqual(state.responses, []);
  assert.equal(state.requests.length, limits.length);
  for (const [i, body] of state.requests.entries()) {
    assert.equal(body.model, model);
    assert.equal(body.reasoning_effort, 'none');
    assert.deepEqual(body.response_format, { type: 'json_object' });
    assert.equal(body.max_completion_tokens, limits[i]);
    assert.ok(!Object.hasOwn(body, 'max_tokens'));
    assert.ok(body.messages.every((message) => message.content.length > 0));
  }
}

test('fresh free analysis parses and scores on Luna, stores the result, and uses one allowance', async () => {
  reset([parsedJob, { specialized_score: 80, feedback: { strengths: ['Reporting experience'] } }]);
  const response = await freeAnalyze(request('free-analyze', { resumeText, jobText }));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.analysisId, analysisId);
  assert.equal(result.remaining, 2);
  assert.ok(Number.isFinite(result.scores.compatibility_score));
  assert.equal(state.inserts.find(({ table }) => table === 'analyses').data.user_id, userId);
  assert.equal(state.updates[0].data.free_analysis_count, 1);
  assertRequests('gpt-6-luna', [4000, 4000]);
});

test('fresh paid optimization edits, verifies, repairs and reverifies on Terra before using one credit', async () => {
  reset([draft(fixedText + ' Active clearance.'), unsafeReview, draft(fixedText), safeReview]);
  state.paid = true;
  const response = await optimize(request('optimize', { analysisId }));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.fact_checked, true);
  assert.equal(result.repaired_after_review, true);
  assert.equal(result.tailored_resume_text, fixedText);
  assert.equal(state.charges.length, 1);
  assert.equal(state.charges[0].p_user_id, userId);
  assert.equal(state.charges[0].p_analysis_id, analysisId);
  assert.equal(state.inserts.find(({ table }) => table === 'ai_usage_logs').data.model, 'gpt-6.1-terra');
  assertRequests('gpt-6.1-terra', [6000, 1800, 6000, 1800]);
});

test('unparseable verification does not save a new optimization or charge a credit', async () => {
  reset([draft(fixedText), 'not JSON']);
  state.paid = true;
  const response = await optimize(request('optimize', { analysisId }));
  assert.equal(response.status, 422);
  assert.match((await response.json()).error, /No credit was used/);
  assert.deepEqual(state.charges, []);
  assert.equal(state.inserts.find(({ table }) => table === 'ai_usage_logs').data.success, false);
  assertRequests('gpt-6.1-terra', [6000, 1800]);
});
