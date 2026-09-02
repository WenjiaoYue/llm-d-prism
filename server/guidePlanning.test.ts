import assert from 'node:assert/strict';
import test from 'node:test';

import { applyCustomPatches, planDocuments, selectManifestPaths } from './guidePlanning.ts';

const pdManifestPaths = [
    'guides/pd-disaggregation/modelserver/xpu/vllm/kustomization.yaml',
    'guides/pd-disaggregation/modelserver/xpu/vllm/decode.yaml',
    'guides/pd-disaggregation/modelserver/xpu/vllm-rdma/kustomization.yaml',
    'guides/pd-disaggregation/modelserver/xpu/vllm-rdma/decode.yaml',
];

test('root-level model-server variant resolves without duplicating the directory name', () => {
    const result = selectManifestPaths(pdManifestPaths, 'pd-disaggregation', 'xpu', 'vllm', 'vllm');

    assert.equal(result.modelServer, 'vllm');
    assert.equal(result.variant, '.');
    assert.equal(result.guidePath, 'guides/pd-disaggregation/modelserver/xpu/vllm');
    assert.equal(result.selected.length, 2);
});

test('alternate root-level model-server variant selects its own manifest directory', () => {
    const result = selectManifestPaths(pdManifestPaths, 'pd-disaggregation', 'xpu', 'vllm', 'vllm-rdma');

    assert.equal(result.modelServer, 'vllm-rdma');
    assert.equal(result.variant, '.');
    assert.equal(result.guidePath, 'guides/pd-disaggregation/modelserver/xpu/vllm-rdma');
    assert.equal(result.selected.length, 2);
});

function deployment(
    role: 'prefill' | 'decode',
    replicas: number,
    tp: number,
    env: Array<Record<string, unknown>> = [],
) {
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
                        env,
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

test('planning uses node-scoped allowlist when DRA PCI inventory is temporarily unavailable', () => {
    const previousAllowlist = process.env.PRISM_GPU_PCI_ALLOWLIST;
    const previousTarget = process.env.PRISM_K8S_TARGET_NODE;
    process.env.PRISM_GPU_PCI_ALLOWLIST = '0000:2b:00.0,0000:2f:00.0';
    process.env.PRISM_K8S_TARGET_NODE = 'smc-16';
    try {
        const result = planDocuments(
            [deployment('decode', 1, 1), claim('decode', 1)],
            'Qwen/Qwen3-8B',
            { cpu: { logicalCores: 128 }, memoryGiB: 512, accelerator: { model: 'B60', count: 8 } },
            {
                nodes: [{ name: 'smc-16' }],
                accelerator: { model: 'B60', count: 8, devices: [] },
                allocatable: { cpu: 128, memoryGiB: 512, accelerators: {} },
                deviceClasses: ['gpu.intel.com'], preflightPassed: true,
            },
            { guide: 'optimized-baseline', replicas: 1, tensorParallelSize: 1 },
        );
        assert.ok(!result.validation.errors.some((message: string) => message.includes('PCI address')));
        assert.ok(result.validation.warnings.some((message: string) => message.includes('did not return DRA PCI-address inventory')));
        assert.equal(result.summary.availableAccelerators, 2);
    } finally {
        if (previousAllowlist === undefined) delete process.env.PRISM_GPU_PCI_ALLOWLIST;
        else process.env.PRISM_GPU_PCI_ALLOWLIST = previousAllowlist;
        if (previousTarget === undefined) delete process.env.PRISM_K8S_TARGET_NODE;
        else process.env.PRISM_K8S_TARGET_NODE = previousTarget;
    }
});

test('planning rejects a real PCI mismatch when DRA inventory is available', () => {
    const previousAllowlist = process.env.PRISM_GPU_PCI_ALLOWLIST;
    const previousTarget = process.env.PRISM_K8S_TARGET_NODE;
    process.env.PRISM_GPU_PCI_ALLOWLIST = '0000:2b:00.0,0000:2f:00.0';
    process.env.PRISM_K8S_TARGET_NODE = 'smc-16';
    try {
        const result = planDocuments(
            [deployment('decode', 1, 1), claim('decode', 1)],
            'Qwen/Qwen3-8B',
            { cpu: { logicalCores: 128 }, memoryGiB: 512, accelerator: { model: 'B60', count: 1 } },
            {
                nodes: [{ name: 'smc-16' }],
                accelerator: { model: 'B60', count: 1, devices: [{ pciAddress: '0000:2B:00.0', driver: 'gpu.intel.com' }] },
                allocatable: { cpu: 128, memoryGiB: 512, accelerators: {} },
                deviceClasses: ['gpu.intel.com'], preflightPassed: true,
            },
            { guide: 'optimized-baseline', replicas: 1, tensorParallelSize: 1 },
        );
        assert.ok(result.validation.errors.some((message: string) => message.includes('0000:2f:00.0')));
        assert.ok(!result.validation.errors.some((message: string) => message.includes('0000:2b:00.0')));
    } finally {
        if (previousAllowlist === undefined) delete process.env.PRISM_GPU_PCI_ALLOWLIST;
        else process.env.PRISM_GPU_PCI_ALLOWLIST = previousAllowlist;
        if (previousTarget === undefined) delete process.env.PRISM_K8S_TARGET_NODE;
        else process.env.PRISM_K8S_TARGET_NODE = previousTarget;
    }
});

test('planning makes the Hugging Face token optional for public models', () => {
    const modelDeployment = deployment('decode', 1, 1, [{
        name: 'HF_TOKEN',
        valueFrom: { secretKeyRef: { name: 'llm-d-hf-token', key: 'HF_TOKEN' } },
    }]);

    const result = planDocuments(
        [modelDeployment, claim('decode', 1)],
        'Qwen/Qwen3-0.6B',
        { cpu: { logicalCores: 128 }, memoryGiB: 512, accelerator: { model: 'B60', count: 1 } },
        {
            accelerator: { model: 'B60', count: 1, devices: [] },
            allocatable: { cpu: 128, memoryGiB: 512, accelerators: {} },
            deviceClasses: ['gpu.intel.com'],
            preflightPassed: true,
        },
        { guide: 'optimized-baseline', replicas: 1, tensorParallelSize: 1 },
    );

    const secretKeyRef = result.documents[0].spec.template.spec.containers[0].env[0].valueFrom.secretKeyRef;
    assert.equal(secretKeyRef.optional, true);
});

test('planning adds startup budget and requested limits to shell-style vLLM commands', () => {
    const modelDeployment = deployment('decode', 1, 1);
    modelDeployment.spec.template.spec.containers[0].command = ['/bin/bash', '-c'];
    modelDeployment.spec.template.spec.containers[0].args = [
        'exec vllm serve \\\n  Qwen/Qwen3-8B \\\n  --tensor-parallel-size=1 \\\n  --max-num-seq 32 \\\n  --uvicorn-log-level warning',
    ];

    const result = planDocuments(
        [modelDeployment, claim('decode', 1)],
        'Qwen/Qwen3-8B',
        { cpu: { logicalCores: 128 }, memoryGiB: 512, accelerator: { model: 'B60', count: 1 } },
        {
            accelerator: { model: 'B60', count: 1, devices: [] },
            allocatable: { cpu: 128, memoryGiB: 512, accelerators: {} },
            deviceClasses: ['gpu.intel.com'],
            preflightPassed: true,
        },
        {
            guide: 'tiered-prefix-cache', decodeReplicas: 1, decodeTensorParallelSize: 1,
            maxModelLen: 16384, maxNumSeqs: 64, gpuMemoryUtilization: 0.9,
            modelSource: 'auto-cache', modelPath: '/mnt/data/huggingface-cache',
        },
    );

    const planned = result.documents[0];
    const command = planned.spec.template.spec.containers[0].args[0];
    assert.equal(planned.spec.progressDeadlineSeconds, 1800);
    assert.deepEqual(planned.spec.template.spec.containers[0].command, ['/bin/bash', '-c']);
    assert.match(command, /--max-model-len=16384/);
    assert.match(command, /--max-num-seqs=64/);
    assert.match(command, /--gpu-memory-utilization=0.9/);
    assert.doesNotMatch(command, /\n\+/);
    assert.ok(planned.spec.template.spec.containers[0].env.some((item: { name: string; value: string }) => item.name === 'HF_HOME' && item.value === '/model-cache'));
    assert.ok(planned.spec.template.spec.containers[0].env.some((item: { name: string; value: string }) => item.name === 'HF_HUB_DISABLE_XET' && item.value === '1'));
});

function claimWithNamedRequests(name: string, requests: Array<{ name: string; count: number }>) {
    return {
        apiVersion: 'resource.k8s.io/v1',
        kind: 'ResourceClaimTemplate',
        metadata: { name },
        spec: { spec: { devices: { requests: requests.map((request) => ({ name: request.name, exactly: { deviceClassName: 'gpu.intel.com', count: request.count } })) } } },
    };
}

test('applyCustomPatches merges an uploaded patch into the matching resource by kind+name', () => {
    const documents = [claimWithNamedRequests('pd-decode-claim', [{ name: 'xpu', count: 4 }])];
    const errors: string[] = [];
    const warnings: string[] = [];

    const patchYaml = `
apiVersion: resource.k8s.io/v1
kind: ResourceClaimTemplate
metadata:
  name: pd-decode-claim
spec:
  spec:
    devices:
      requests:
        - name: rdma-nic
          exactly:
            deviceClassName: rdma.intel.com
            count: 2
`;
    const applied = applyCustomPatches(documents, [{ path: 'patch-rdma.yaml', content: patchYaml }], errors, warnings);

    assert.deepEqual(errors, []);
    assert.equal(applied.length, 1);
    assert.equal(applied[0].action, 'merged');
    const requests = documents[0].spec.spec.devices.requests;
    assert.equal(requests.length, 2);
    assert.deepEqual(requests.find((request) => request.name === 'xpu')?.exactly, { deviceClassName: 'gpu.intel.com', count: 4 });
    assert.deepEqual(requests.find((request) => request.name === 'rdma-nic')?.exactly, { deviceClassName: 'rdma.intel.com', count: 2 });
});

test('applyCustomPatches appends a new resource with a warning when nothing matches', () => {
    const documents: unknown[] = [claimWithNamedRequests('pd-decode-claim', [{ name: 'xpu', count: 4 }])];
    const errors: string[] = [];
    const warnings: string[] = [];

    const patchYaml = `
apiVersion: v1
kind: ConfigMap
metadata:
  name: extra-config
data:
  foo: bar
`;
    const applied = applyCustomPatches(documents, [{ path: 'extra.yaml', content: patchYaml }], errors, warnings);

    assert.deepEqual(errors, []);
    assert.equal(applied.length, 1);
    assert.equal(applied[0].action, 'appended');
    assert.ok(warnings.some((message) => message.includes('did not match an existing resource')));
    assert.equal(documents.length, 2);
    assert.equal((documents[1] as { metadata: { name: string } }).metadata.name, 'extra-config');
});

test('applyCustomPatches reports a clear error for an ambiguous unnamed patch target', () => {
    const documents = [
        claimWithNamedRequests('pd-decode-claim', [{ name: 'xpu', count: 4 }]),
        claimWithNamedRequests('pd-prefill-claim', [{ name: 'xpu', count: 4 }]),
    ];
    const errors: string[] = [];
    const warnings: string[] = [];

    const patchYaml = `
apiVersion: resource.k8s.io/v1
kind: ResourceClaimTemplate
spec:
  spec:
    devices:
      requests:
        - name: rdma-nic
          exactly:
            deviceClassName: rdma.intel.com
            count: 2
`;
    const applied = applyCustomPatches(documents, [{ path: 'ambiguous.yaml', content: patchYaml }], errors, warnings);

    assert.equal(applied.length, 0);
    assert.ok(errors.some((message) => message.includes('without metadata.name')));
    // Neither claim was mutated.
    assert.equal(documents[0].spec.spec.devices.requests.length, 1);
    assert.equal(documents[1].spec.spec.devices.requests.length, 1);
});

test('applyCustomPatches is a no-op that changes nothing when no patches are provided', () => {
    const documents = [claimWithNamedRequests('pd-decode-claim', [{ name: 'xpu', count: 4 }])];
    const snapshot = JSON.stringify(documents);
    const errors: string[] = [];
    const warnings: string[] = [];

    const applied = applyCustomPatches(documents, [], errors, warnings);

    assert.deepEqual(applied, []);
    assert.deepEqual(errors, []);
    assert.deepEqual(warnings, []);
    assert.equal(JSON.stringify(documents), snapshot);
});
