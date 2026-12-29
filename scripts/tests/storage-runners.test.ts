import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { waitForEditors } from '../../e2e/exchange/wait-for-editors';
import { deadlineClock } from './deadline-clock';

const step = 'Wait for editor runners';

interface EditorsJob {
    name: string;
    steps: { name?: string; run?: string; uses?: string; if?: string }[];
    strategy: { matrix: { include: Record<string, string | number>[] } };
}

function editor(index: number, size = 4, ready = true) {
    return {
        name: `Silver / ${size} editors / ${index} / ${index % 2 ? 'firefox' : 'chromium'}`,
        status: 'in_progress', conclusion: null,
        steps: [{ name: ready ? step : 'Run bun run build:e2e:pair', status: 'in_progress', conclusion: null }]
    };
}

test('the post-build wait step recognizes every editor in the Actions matrix', async () => {
    const workflow = readFileSync(new URL('../../.github/workflows/storage-exchange.yml', import.meta.url), 'utf8');
    const { jobs: { editors } } = Bun.YAML.parse(workflow) as { jobs: { editors: EditorsJob } };
    const steps = editors.steps;
    const i = steps.findIndex(s => s.name === step);
    expect(steps[i - 1].run).toBe('bun run build:e2e:pair');
    expect(steps[i].if).toBe('matrix.size');
    expect(steps[i].run).toBe('bun --no-install e2e/exchange/wait-for-editors.ts');
    expect(steps[i + 1].uses).toBe('./.github/actions/storage-exchange');
    const jobs = editors.strategy.matrix.include.map(row => ({
        ...editor(Number(row.index), Number(row.size)),
        name: editors.name.replace(/\$\{\{ matrix\.(\w+) \}\}/g, (_: string, key: string) => String(row[key]))
    }));
    for (const size of [3, 4]) {
        await waitForEditors(size, () => jobs, async () => { throw Error('Expected every editor to be ready'); });
    }
});

test('editor 2 can be 10m48s late while the three-editor group runs independently', async () => {
    using clock = deadlineClock();
    const start = Date.now();
    const sleep = async (ms: number) => clock.sleep(ms);
    const jobs = () => [
        editor(0, 3), editor(1, 3), editor(2, 3),
        editor(0), editor(1), editor(2, 4, Date.now() - start >= 648_000),
        { ...editor(3), steps: [{ name: step, status: 'completed', conclusion: 'success' }] }
    ];
    await waitForEditors(3, jobs, sleep);
    expect(Date.now()).toBe(start);
    await waitForEditors(4, jobs, sleep);
    expect(Date.now() - start).toBe(660_000);
});

test('queued and skipped steps, duplicate indices and other groups cannot fill missing slots', async () => {
    using clock = deadlineClock();
    const start = Date.now();
    const jobs = () => [
        editor(0), editor(0), editor(2, 3), editor(3),
        { ...editor(1), steps: [{ name: step, status: 'completed', conclusion: 'skipped' }] },
        { ...editor(2), status: 'queued', steps: null }
    ];
    await expect(waitForEditors(4, jobs, async ms => clock.sleep(ms))).rejects.toThrow('missing indices: 1, 2');
    expect(Date.now() - start).toBe(900_000);
});

test('a failed setup stops peers immediately, even after a transient status error', async () => {
    using clock = deadlineClock();
    let calls = 0;
    const jobs = () => {
        if (++calls === 1) throw Error('temporary error');
        return [editor(0), { ...editor(1), status: 'completed', conclusion: 'failure' }];
    };
    await expect(waitForEditors(4, jobs, async ms => clock.sleep(ms))).rejects.toThrow('finished (failure)');
    expect(calls).toBe(2);
});

test('a completed editor cannot participate in a partial retry', async () => {
    const jobs = () => [editor(0), editor(1), editor(2), { ...editor(3), status: 'completed', conclusion: 'success' }];
    await expect(waitForEditors(4, jobs)).rejects.toThrow('All 4 editors must run together');
});

test('persistent API failures stop after three reads without restarting the test', async () => {
    let calls = 0;
    const jobs = () => { calls++; throw Error('API unavailable'); };
    await expect(waitForEditors(4, jobs, async () => {})).rejects.toThrow('API unavailable');
    expect(calls).toBe(3);
});
