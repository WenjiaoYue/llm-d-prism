import assert from 'node:assert/strict';
import test from 'node:test';

import { planDocuments } from './guidePlanning.ts';

function deployment(role: 'prefill' | 'decode', replicas: number, tp: number) {
    return {
        apiVersion: 'apps/v1',
        kind: 'Deployment',
        metadata: { name: `pd-${role}`, labels: { 'llm-d.ai/role': role } },
        spec: {
            replicas,
            template: {
                spec: {
                    containers: [{
                        name: 'modelserver',
                        image: 'ghcr.io/llm-d/llm-d-xpu:v0.8.0',
                        args: ['Qwen/Qwen3-0.6B', `--tensor-parallel-size=${tp}`],
                        resources: { limits: { 'gpu.intel.com/i915': tp } },
                    }],
                    initContainers: role === 'decode' ? [{
                        name: 'routing-proxy',
                        image: 'ghcr.io/llm-d/llm-d-router-disagg-sidecar:main',
                        imagePullPolicy: 'Always',
                        args: ['--port=8000', '--kv-connector=nixlv2'],
                    }] : [],
                },
            },
        },
    };
}

function claim(role: 'prefill' | 'decode', count: number) {
    return {
        apiVersion: 'resource.k8s.io/v1',
        kind: 'ResourceClaimTemplate',
        metadata: { name: `pd-${role}-claim`, labels: { 'llm-d.ai/role': role } },
        spec: { spec: { devices: { requests: [{ exactly: { deviceClassName: 'gpu.intel.com', count } }] } } },
    };
}

test('PD planning reports prefill and decode tensor parallel sizes independently', () => {
    const documents = [
        deployment('decode', 3, 1),
        deployment('prefill', 1, 1),
        claim('decode', 1),
        claim('prefill', 1),
    ];
    const machine = { cpu: { logicalCores: 128 }, memoryGiB: 512, accelerator: { model: 'B60', count: 4 } };
    const cluster = {
        accelerator: { model: 'B60', count: 4, devices: [] },
        allocatable: { cpu: 128, memoryGiB: 512, accelerators: {} },
        deviceClasses: ['gpu.intel.com'],
        preflightPassed: true,
    };

    const result = planDocuments(documents, 'Qwen/Qwen3-32B', machine, cluster, {
        guide: 'pd-disaggregation',
        prefillReplicas: 1,
        prefillTensorParallelSize: 1,
        decodeReplicas: 1,
        decodeTensorParallelSize: 4,
        runtimeImage: 'ghcr.io/llm-d/llm-d-xpu:v0.9.0',
    });

    assert.deepEqual(result.summary.tensorParallelSizeByRole, { decode: 4, prefill: 1 });
    assert.deepEqual(result.summary.plannedReplicasByRole, { decode: 1, prefill: 1 });
    assert.equal(result.summary.requestedAccelerators, 5);
    assert.ok(result.validation.errors.some((message: string) => message.startsWith('Prefill TP=1 is too small')));
    assert.ok(!result.validation.errors.some((message: string) => message.startsWith('Decode TP=4 is too small')));
    assert.ok(!result.validation.warnings.some((message: string) => message.includes('manifest requests 4')));
    const decode = result.documents.find((item) => item.metadata?.name === 'pd-decode');
    assert.equal(decode.spec.template.spec.containers[0].image, 'ghcr.io/llm-d/llm-d-xpu:v0.9.0');
    assert.equal(decode.spec.template.spec.initContainers[0].image, 'ghcr.io/llm-d/llm-d-router-disagg-sidecar:v0.9.0');
    assert.equal(decode.spec.template.spec.initContainers[0].imagePullPolicy, 'IfNotPresent');
    assert.ok(decode.spec.template.spec.initContainers[0].args.includes('--vllm-port=8200'));
});
