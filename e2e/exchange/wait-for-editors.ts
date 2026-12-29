import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { groupMember } from './channel';

interface Job {
    name: string;
    status: string;
    conclusion: string | null;
    steps?: { name: string; status: string; conclusion: string | null }[] | null;
}

function listJobs(): Job[] {
    const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt } = process.env;
    assert.ok(repo && run && attempt, 'Missing Actions run or attempt');
    const path = `repos/${repo}/actions/runs/${run}/attempts/${attempt}/jobs?per_page=100`;
    const rows = execFileSync('gh', ['api', path, '--paginate', '--jq',
        '.jobs[] | {name, status, conclusion, steps}'], { encoding: 'utf8', timeout: 30_000 });
    return rows.trim().split('\n').filter(Boolean).map(row => JSON.parse(row));
}

// A running job can still be installing its browser. Only count editors
// that have reached this post-build step, including those already past it.
function missingEditors(size: number, jobs: Job[]) {
    const missing = new Set(Array.from({ length: size }, (_, i) => i));
    for (const job of jobs) {
        const match = job.name.match(/(?:^| \/ )Silver \/ (\d+) editors \/ (\d+) \/ /);
        if (!match || Number(match[1]) !== size) continue;
        if (job.status === 'completed') {
            throw Error(`${job.name} already finished (${job.conclusion}). All ${size} editors must run together.`);
        }
        const step = job.steps?.find(s => s.name === 'Wait for editor runners');
        if (step?.status === 'in_progress' || step?.conclusion === 'success') missing.delete(Number(match[2]));
    }
    return [...missing];
}

export async function waitForEditors(size: number, jobs = listJobs, sleep: (ms: number) => Promise<void> = delay) {
    const start = Date.now();
    const deadline = start + 15 * 60_000;
    let pending = '';
    let failures = 0;
    while (Date.now() < deadline) {
        let snapshot: Job[];
        try {
            snapshot = jobs();
            failures = 0;
        } catch (error) {
            if (++failures >= 3) throw error;
            console.warn('Could not read runner status, retrying');
            await sleep(5_000);
            continue;
        }
        const missing = missingEditors(size, snapshot).join(', ');
        const now = Date.now();
        if (now >= deadline) break;
        if (!missing) {
            console.log(`All ${size} editors ready after ${Math.round((now - start) / 1000)}s`);
            return;
        }
        if (missing !== pending) console.log(`Waiting for ${size}-editor group, missing indices: ${missing}`);
        pending = missing;
        await sleep(Math.min(deadline - now, now - start < 60_000 ? 5_000 : 15_000));
    }
    throw Error(`Timed out after 15 minutes preparing ${size} editors, missing indices: ${pending}`);
}

if (import.meta.main) {
    const member = groupMember();
    assert.ok(member, 'Missing editor group');
    await waitForEditors(member.size);
}
