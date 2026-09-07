import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);
export type DiscoveryResult = Record<string, unknown>;
// eslint-disable-next-line no-unused-vars -- TypeScript function parameter names.
export type ClusterQuery = (kubeconfig: string | null, args: string[]) => Promise<DiscoveryResult | null>;

export const queryCluster: ClusterQuery = async (kubeconfig, args) => {
    try {
        const { stdout } = await execute('kubectl', [
            ...(kubeconfig ? ['--kubeconfig', kubeconfig] : []),
            '--request-timeout=10s', ...args,
        ], { timeout: 12_000, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' });
        return JSON.parse(stdout) as DiscoveryResult;
    } catch { return null; }
};

// All four reads are independent. A slow optional DRA query must not serialize
// the other reads or block unrelated Express requests on the Node event loop.
export async function inspectPlanningCluster(kubeconfig: string | null, query: ClusterQuery = queryCluster) {
    const [version, nodes, deviceClasses, resourceSlices] = await Promise.all([
        query(kubeconfig, ['version', '-o', 'json']),
        query(kubeconfig, ['get', 'nodes', '-o', 'json']),
        query(kubeconfig, ['get', 'deviceclasses.resource.k8s.io', '-o', 'json']),
        query(kubeconfig, ['get', 'resourceslices.resource.k8s.io', '-o', 'json']),
    ]);
    return version && nodes ? { version, nodes, deviceClasses, resourceSlices } : null;
}
