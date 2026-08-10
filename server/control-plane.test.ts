import assert from 'node:assert/strict';
import test from 'node:test';

import { controlPlaneRequestPath, isAllowedControlPlanePath } from './control-plane.ts';

test('control plane allows regular Evaluate paths regardless of publication flag', () => {
    for (const publicationEnabled of [false, true]) {
        assert.equal(isAllowedControlPlanePath('workloads', publicationEnabled), true);
        assert.equal(isAllowedControlPlanePath('evaluate/runs', publicationEnabled), true);
        assert.equal(isAllowedControlPlanePath('evaluate/runs/run-1', publicationEnabled), true);
        assert.equal(isAllowedControlPlanePath('evaluate/runs/run-1/results', publicationEnabled), true);
        assert.equal(isAllowedControlPlanePath('evaluate/runs/run-1:cancel', publicationEnabled), true);
        assert.equal(isAllowedControlPlanePath('evaluate/runs/run-1/cases/case-1:retry', publicationEnabled), true);
    }
});

test('control plane gates all publication paths behind the feature flag', () => {
    const publicationPaths = [
        'evaluate/runs/run-1/publication',
        'evaluate/runs/run-1:publish',
        'evaluate/runs/run-1/publications/publication-1:retry',
    ];
    for (const path of publicationPaths) {
        assert.equal(isAllowedControlPlanePath(path, false), false);
        assert.equal(isAllowedControlPlanePath(path, true), true);
    }
});

test('control plane rejects unallowlisted paths', () => {
    assert.equal(isAllowedControlPlanePath('evaluate/runs/run-1/unknown', true), false);
    assert.equal(isAllowedControlPlanePath('evaluate/runs/run-1/publications', true), false);
});

test('encoded preview path normalizes to a literal-colon upstream request target', () => {
    assert.equal(decodeURIComponent('evaluate/runs%3Apreview'), 'evaluate/runs:preview');
    assert.equal(isAllowedControlPlanePath(decodeURIComponent('evaluate/runs%3Apreview'), false), true);
    assert.equal(controlPlaneRequestPath(decodeURIComponent('evaluate/runs%3Apreview'), ''), '/api/v1/evaluate/runs:preview');
});