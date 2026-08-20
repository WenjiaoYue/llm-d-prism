import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import { Client, type ConnectConfig } from 'ssh2';

const execFileAsync = promisify(execFile);
const SERVER_LIST_PATH = path.resolve(
    process.env.LLM_D_BENCH_SERVER_LIST || path.join(process.cwd(), '.llm_d_bench/run_store/server_list.json'),
);
const SESSION_KUBECONFIG_DIR = path.resolve(process.env.PRISM_CLUSTER_SESSION_DIR || path.join(path.dirname(SERVER_LIST_PATH), 'cluster_sessions'));
const NAMESPACE_PREFIX = 'llm-d-bench-';

type ServerRecord = {
    ip: string;
    /** Kubernetes API port listening on the remote host's loopback interface. */
    port?: string | number;
    ssh_port?: string | number;
    user: string;
    kubeconfig?: string;
    ssh_key?: string;
    password?: string;
};

type CommandResult = { stdout: string; stderr: string; code: number };

export const clusterOverviewRouter = express.Router();
const tunnels = new Map<string, { client: Client; server: net.Server; endpoint: string }>();
const connectionRequests = new Map<string, Promise<unknown>>();
type ClusterSession = { id: string; serverId: string; kubeconfig: string; cleanup: () => void; createdAt: string };
const sessions = new Map<string, ClusterSession>();

function sendProblem(res: express.Response, status: number, detail: string, code = 'cluster_request_failed') {
    return res.status(status).type('application/problem+json').json({
        type: 'about:blank', status, title: 'Cluster request failed', detail, code, error: detail,
    });
}

export function ownsTunnelClient(current: Client | undefined, closing: Client): boolean {
    return current === closing;
}

export function clusterSessionKubeconfig(sessionId: unknown): string | null {
    const session = sessions.get(String(sessionId || ''));
    return session && fs.existsSync(session.kubeconfig) ? session.kubeconfig : null;
}

function closeSessionForServer(serverId: string) {
    for (const [sessionId, session] of sessions) {
        if (session.serverId === serverId) {
            session.cleanup();
            sessions.delete(sessionId);
        }
    }
}

function sessionKubeconfigPath(sessionId: string) {
    return path.join(SESSION_KUBECONFIG_DIR, `${sessionId}.yaml`);
}

function loadServers(): Record<string, ServerRecord> {
    try {
        const data = JSON.parse(fs.readFileSync(SERVER_LIST_PATH, 'utf8')) as Record<string, ServerRecord>;
        return Object.fromEntries(Object.entries(data).filter(([id, server]) => (
            /^[a-zA-Z0-9_-]+$/.test(id) && Boolean(server?.ip) && Boolean(server?.user)
        )));
    } catch (error) {
        throw Object.assign(new Error(`Unable to read server list: ${error instanceof Error ? error.message : error}`), { status: 503 });
    }
}

function selectedServer(value: unknown): { id: string; server: ServerRecord } {
    const id = String(value || '').trim();
    const server = loadServers()[id];
    if (!server) throw Object.assign(new Error('Unknown cluster server'), { status: 404 });
    return { id, server };
}

function localServer(id: string) {
    return id === 'localhost';
}

function remoteConfig(server: ServerRecord): ConnectConfig {
    const port = server.ssh_port === undefined ? 22 : Number(server.ssh_port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Configured SSH port is invalid');
    const config: ConnectConfig = {
        host: server.ip,
        port,
        username: server.user,
        readyTimeout: 15_000,
        keepaliveInterval: 10_000,
    };
    if (server.ssh_key) config.privateKey = fs.readFileSync(path.resolve(server.ssh_key));
    if (server.password) config.password = fs.readFileSync(path.resolve(server.password), 'utf8').trim();
    return config;
}

function remoteExec(config: ConnectConfig, command: string): Promise<CommandResult> {
    return new Promise((resolve, reject) => {
        const client = new Client();
        let settled = false;
        const close = () => {
            if (settled) return;
            settled = true;
            client.end();
        };
        client.once('ready', () => {
            client.exec(command, (error, stream) => {
                if (error) {
                    close();
                    reject(error);
                    return;
                }
                let stdout = '';
                let stderr = '';
                stream.on('data', (chunk: Buffer) => { stdout = `${stdout}${chunk}`.slice(-64_000); });
                stream.stderr.on('data', (chunk: Buffer) => { stderr = `${stderr}${chunk}`.slice(-64_000); });
                stream.once('close', (code: number | null) => {
                    close();
                    resolve({ stdout, stderr, code: code ?? 1 });
                });
            });
        });
        client.once('error', (error) => {
            close();
            reject(error);
        });
        client.connect(config);
    });
}

async function createTunnel(id: string, config: ConnectConfig, apiServer: string, remotePort?: number): Promise<string> {
    const target = new URL(apiServer);
    const existing = tunnels.get(id);
    if (existing) {
        existing.client.end();
        existing.server.close();
        tunnels.delete(id);
        closeSessionForServer(id);
    }
    return new Promise((resolve, reject) => {
        const client = new Client();
        const listener = net.createServer((socket) => {
            socket.on('error', () => {});
            client.forwardOut('127.0.0.1', 0, target.hostname, remotePort || Number(target.port || 443), (error, stream) => {
                if (error) return socket.destroy(error);
                stream.on('error', (streamError) => socket.destroy(streamError));
                socket.on('error', () => stream.destroy());
                socket.pipe(stream).pipe(socket);
            });
        });
        let settled = false;
        const fail = (error: Error) => {
            if (settled) return;
            settled = true;
            listener.close();
            client.end();
            reject(error);
        };
        client.once('ready', () => listener.listen(0, '127.0.0.1', () => {
            if (settled) return;
            settled = true;
            const address = listener.address();
            if (!address || typeof address === 'string') return fail(new Error('Unable to allocate local SSH tunnel port'));
            const endpoint = `https://127.0.0.1:${address.port}`;
            tunnels.set(id, { client, server: listener, endpoint });
            client.once('close', () => {
                listener.close();
                if (ownsTunnelClient(tunnels.get(id)?.client, client)) {
                    tunnels.delete(id);
                    closeSessionForServer(id);
                }
            });
            resolve(endpoint);
        }));
        client.once('error', fail);
        client.connect(config);
    });
}

async function command(id: string, server: ServerRecord, script: string): Promise<CommandResult> {
    if (localServer(id)) {
        try {
            const { stdout, stderr } = await execFileAsync('/bin/sh', ['-lc', script], { timeout: 20_000, maxBuffer: 8 * 1024 * 1024 });
            return { stdout, stderr, code: 0 };
        } catch (error: any) {
            return { stdout: error.stdout || '', stderr: error.stderr || error.message || '', code: error.code || 1 };
        }
    }
    return remoteExec(remoteConfig(server), script);
}

async function localKubectl(args: string[]): Promise<CommandResult> {
    try {
        const { stdout, stderr } = await execFileAsync('kubectl', args, { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
        return { stdout, stderr, code: 0 };
    } catch (error: any) {
        return { stdout: error.stdout || '', stderr: error.stderr || error.message || '', code: error.code || 1 };
    }
}

async function tunneledKubeconfig(kubeconfig: string, endpoint: string): Promise<{ path: string; cleanup: () => void }> {
    if (!fs.existsSync(kubeconfig)) throw new Error(`Configured kubeconfig is not readable: ${kubeconfig}`);
    const directory = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'prism-kubeconfig-'));
    const temporaryPath = path.join(directory, 'config');
    fs.copyFileSync(kubeconfig, temporaryPath);
    const cluster = await localKubectl(['--kubeconfig', temporaryPath, 'config', 'view', '--minify', '-o', "jsonpath={.contexts[0].context.cluster}"]);
    if (cluster.code !== 0 || !cluster.stdout.trim()) throw new Error(`Unable to read kubeconfig cluster: ${cluster.stderr || cluster.stdout}`);
    const update = await localKubectl([
        '--kubeconfig', temporaryPath,
        'config', 'set-cluster', cluster.stdout.trim(),
        `--server=${endpoint}`,
        '--insecure-skip-tls-verify=true',
    ]);
    if (update.code !== 0) throw new Error(`Unable to configure SSH tunnel: ${update.stderr || update.stdout}`);
    return { path: temporaryPath, cleanup: () => fs.rmSync(directory, { recursive: true, force: true }) };
}

function jsonOutput(result: CommandResult, label: string) {
    if (result.code !== 0) throw new Error(`${label}: ${result.stderr || result.stdout || 'command failed'}`);
    try {
        return JSON.parse(result.stdout);
    } catch {
        throw new Error(`${label} returned invalid JSON`);
    }
}

function acceleratorSummary(output: string) {
    const [inventory = '', processes = ''] = output.split('__PRISM_XPU_PROCESSES__');
    const lines = inventory.split(/\r?\n/).filter(Boolean);
    const cards = [] as Array<{ id: string; model: string; state: string; pciAddress: string; drmDevice: string; processes: Array<{ pid: string; command: string; sharedMemoryBytes: number; memoryBytes: number }> }>;
    let currentCard: (typeof cards)[number] | null = null;
    for (const line of lines) {
        const card = line.match(/^\s*(\d+)\s+Device Name:\s*(.+?)\s*$/i);
        if (card) {
            currentCard = { id: card[1], model: card[2], state: 'unknown', pciAddress: 'unknown', drmDevice: 'unknown', processes: [] };
            cards.push(currentCard);
            continue;
        }
        if (!currentCard) continue;
        const field = line.match(/^\s*(Device State|PCI BDF Address|DRM Device):\s*(.+?)\s*$/i);
        if (!field) continue;
        if (/Device State/i.test(field[1])) currentCard.state = field[2];
        if (/PCI BDF Address/i.test(field[1])) currentCard.pciAddress = field[2];
        if (/DRM Device/i.test(field[1])) currentCard.drmDevice = field[2];
    }
    const processSection = processes || inventory.split(/\|\s*Processes:/i)[1] || '';
    for (const match of processSection.matchAll(/^\s*(\d+)\s+(.+?)\s+(\d+)\s+(\d+)\s+(\d+)\s*$/gm)) {
        if (/\bxpu-smi\b/i.test(match[2])) continue;
        cards.find((card) => card.id === match[3])?.processes.push({
            pid: match[1], command: match[2], sharedMemoryBytes: Number(match[4]), memoryBytes: Number(match[5]),
        });
    }
    const total = cards.length || (inventory.match(/Intel.*(?:GPU|XPU)/gi) || []).length;
    const busy = cards.filter((card) => card.processes.length > 0).length;
    return { total, free: Math.max(0, total - busy), cards };
}

function rdmaSummary(output: string) {
    try {
        const links = JSON.parse(output) as Array<{ ifname?: string; port?: number; state?: string; physical_state?: string; netdev?: string; netdev_index?: number; speed?: string; mac?: string }>;
        return links.map((link) => ({
            device: link.ifname || 'unknown',
            port: Number(link.port || 0),
            state: link.state || 'UNKNOWN',
            physicalState: link.physical_state || 'UNKNOWN',
            networkDevice: link.netdev || 'unmapped',
            speedMbps: Number(link.speed || 0),
            mac: link.mac || 'unknown',
        }));
    } catch {
        return [];
    }
}

function namespaceSummary(namespaces: any[], deployments: any[]) {
    return namespaces.map((namespace) => {
        const name = namespace.metadata?.name || 'unknown';
        const items = deployments.filter((deployment) => deployment.metadata?.namespace === name);
        const ready = items.reduce((count, deployment) => count + Number(deployment.status?.readyReplicas || 0), 0);
        return {
            name,
            deployments: items.map((deployment) => ({
                name: deployment.metadata?.name || 'unknown',
                desired: Number(deployment.spec?.replicas || 0),
                ready: Number(deployment.status?.readyReplicas || 0),
                available: Number(deployment.status?.availableReplicas || 0),
            })),
            ready,
        };
    });
}

function componentStatus(resources: any[]) {
    const items = resources.flatMap((resource) => resource.items || [resource]);
    const matching = (match: (item: any) => boolean) => items.filter(match);
    const summarize = (matches: any[]) => {
        const desired = matches.reduce((total, item) => total + Number(item.status?.desiredNumberScheduled || item.spec?.replicas || 0), 0);
        const ready = matches.reduce((total, item) => total + Number(item.status?.numberReady || item.status?.readyReplicas || 0), 0);
        return { installed: matches.length > 0, ready, desired, status: matches.length > 0 && (desired === 0 || ready >= desired) ? 'ready' : matches.length > 0 ? 'progressing' : 'missing' };
    };
    return {
        intelDevicePlugin: summarize(matching((item) => {
            const name = String(item.metadata?.name || '');
            const namespace = String(item.metadata?.namespace || '');
            return /intel.*(gpu|device|resource).*plugin|intel-gpu-resource-driver/i.test(`${namespace}/${name}`);
        })),
        monitoring: summarize(matching((item) => {
            const name = String(item.metadata?.name || '');
            const namespace = String(item.metadata?.namespace || '');
            return namespace === 'llm-d-monitoring' && /prometheus|grafana|alertmanager/i.test(name);
        })),
    };
}

async function inspectSystem(id: string, server: ServerRecord) {
    const result = await command(id, server, '(. /etc/os-release 2>/dev/null; printf "%s|%s" "${PRETTY_NAME:-unknown}" "${VERSION_ID:-unknown}"); printf "\\n"; free -b | awk \'/^Mem:/ {print $2}\'; (xpu-smi discovery 2>/dev/null || lspci 2>/dev/null | grep -Ei "intel.*(gpu|vga)|xpu" || true); printf "\\n__PRISM_XPU_PROCESSES__\\n"; xpu-smi ps 2>/dev/null || true');
    if (result.code !== 0) throw new Error(`System inspection: ${result.stderr || result.stdout}`);
    const [systemLine = 'unknown|unknown', memoryLine = '', ...acceleratorLines] = result.stdout.split(/\r?\n/);
    const [os, osVersion] = systemLine.split('|');
    const rdmaResult = await command(id, server, 'rdma -j link show 2>/dev/null | python3 -c \'import json,sys,os; links=json.load(sys.stdin); [link.update(speed=open(f"/sys/class/net/{link.get(\"netdev\",\"\")}/speed").read().strip() if link.get("netdev") and os.path.exists(f"/sys/class/net/{link.get(\"netdev\")}/speed") else "", mac=open(f"/sys/class/net/{link.get(\"netdev\",\"\")}/address").read().strip() if link.get("netdev") and os.path.exists(f"/sys/class/net/{link.get(\"netdev\")}/address") else "") for link in links]; print(json.dumps(links))\' || printf "[]"');
    return {
        os: os || 'unknown',
        osVersion: osVersion || 'unknown',
        memoryBytes: Number(memoryLine || 0),
        accelerators: acceleratorSummary(acceleratorLines.join('\n')),
        rdmaLinks: rdmaSummary(rdmaResult.stdout),
    };
}

clusterOverviewRouter.get('/api/cluster-overview/servers', (_req, res) => {
    try {
        const servers = loadServers();
        res.json({
            items: Object.entries(servers).map(([id, server]) => ({
                id,
                host: server.ip,
                user: server.user,
                local: localServer(id),
            })),
        });
    } catch (error) {
        sendProblem(res, Number((error as any).status || 502), error instanceof Error ? error.message : String(error));
    }
});

clusterOverviewRouter.post('/api/cluster-overview/inspect', async (req, res) => {
    try {
        const { id, server } = selectedServer(req.body?.serverId);
        res.json({ server: { id, host: server.ip, user: server.user, local: localServer(id) }, system: await inspectSystem(id, server) });
    } catch (error) {
        sendProblem(res, Number((error as any).status || 502), error instanceof Error ? error.message : String(error));
    }
});

clusterOverviewRouter.post('/api/cluster-overview/components/intel-device-plugin/enable', async (req, res) => {
    try {
        const { id, server } = selectedServer(req.body?.serverId);
        const install = await command(id, server, 'kubectl apply -k https://github.com/intel/intel-device-plugins-for-kubernetes/deployments/gpu_plugin/overlays/nfd?ref=v0.34.0');
        if (install.code !== 0) throw new Error(`Intel device plugin installation: ${install.stderr || install.stdout}`);
        res.status(202).json({ status: 'installing', output: install.stdout.slice(-12_000) });
    } catch (error) {
        sendProblem(res, Number((error as any).status || 502), error instanceof Error ? error.message : String(error));
    }
});

async function connectCluster(serverId: unknown) {
        const { id, server } = selectedServer(serverId);
    closeSessionForServer(id);
        const tunnelId = crypto.randomUUID();
        const system = await inspectSystem(id, server);
        if (!server.kubeconfig) throw new Error('This server does not define a kubeconfig path');
        const configuredApi = await localKubectl(['--kubeconfig', server.kubeconfig, 'config', 'view', '--minify', '-o', 'jsonpath={.clusters[0].cluster.server}']);
        if (configuredApi.code !== 0 || !configuredApi.stdout.trim()) throw new Error(`Unable to read kubeconfig API server: ${configuredApi.stderr || configuredApi.stdout}`);
        const remoteApiPort = server.port === undefined ? undefined : Number(server.port);
        if (remoteApiPort !== undefined && (!Number.isInteger(remoteApiPort) || remoteApiPort < 1 || remoteApiPort > 65535)) {
            throw new Error('Configured Kubernetes API port is invalid');
        }
        const tunnelEndpoint = localServer(id) ? null : await createTunnel(id, remoteConfig(server), configuredApi.stdout.trim(), remoteApiPort);
        const tunnelConfig = tunnelEndpoint ? await tunneledKubeconfig(server.kubeconfig, tunnelEndpoint) : await tunneledKubeconfig(server.kubeconfig, configuredApi.stdout.trim());
        let nodesResult: CommandResult;
        let namespacesResult: CommandResult;
        let deploymentsResult: CommandResult;
        let componentsResult: CommandResult;
        try {
            [nodesResult, namespacesResult, deploymentsResult, componentsResult] = await Promise.all([
                localKubectl(['--kubeconfig', tunnelConfig.path, 'get', 'nodes', '-o', 'json']),
                localKubectl(['--kubeconfig', tunnelConfig.path, 'get', 'namespaces', '-o', 'json']),
                localKubectl(['--kubeconfig', tunnelConfig.path, 'get', 'deployments', '-A', '-o', 'json']),
                localKubectl(['--kubeconfig', tunnelConfig.path, 'get', 'daemonsets,deployments,statefulsets', '-A', '-o', 'json']),
            ]);
        } catch (error) {
            tunnelConfig.cleanup();
            throw error;
        }
        const nodes = jsonOutput(nodesResult, 'kubectl get nodes').items || [];
        const namespaces = (jsonOutput(namespacesResult, 'kubectl get namespaces').items || []).filter((item: any) => item.metadata?.name?.startsWith(NAMESPACE_PREFIX));
        const deployments = jsonOutput(deploymentsResult, 'kubectl get deployments').items || [];
        const components = componentStatus(jsonOutput(componentsResult, 'kubectl get cluster components').items || []);
        const sessionId = crypto.randomUUID();
        fs.mkdirSync(SESSION_KUBECONFIG_DIR, { recursive: true, mode: 0o700 });
        const sessionKubeconfig = sessionKubeconfigPath(sessionId);
        fs.copyFileSync(tunnelConfig.path, sessionKubeconfig);
        fs.chmodSync(sessionKubeconfig, 0o600);
        tunnelConfig.cleanup();
        sessions.set(sessionId, {
            id: sessionId,
            serverId: id,
            kubeconfig: sessionKubeconfig,
            cleanup: () => fs.rmSync(sessionKubeconfig, { force: true }),
            createdAt: new Date().toISOString(),
        });
        return {
            server: { id, host: server.ip, user: server.user, local: localServer(id) },
            tunnel: { id: tunnelId, sessionId, status: 'connected', transport: localServer(id) ? 'local-kubeconfig' : 'ssh', endpoint: tunnelEndpoint },
            system,
            kubernetes: {
                components,
                nodes: nodes.map((node: any) => ({
                    name: node.metadata?.name || 'unknown',
                    version: node.status?.nodeInfo?.kubeletVersion || 'unknown',
                    osImage: node.status?.nodeInfo?.osImage || 'unknown',
                    ready: (node.status?.conditions || []).some((condition: any) => condition.type === 'Ready' && condition.status === 'True'),
                })),
                namespaces: namespaceSummary(namespaces, deployments),
            },
        };
}

clusterOverviewRouter.post('/api/cluster-overview/connect', async (req, res) => {
    const serverId = String(req.body?.serverId || '').trim();
    try {
        const existing = connectionRequests.get(serverId);
        if (existing) {
            res.json(await existing);
            return;
        }
        const request = connectCluster(serverId);
        connectionRequests.set(serverId, request);
        try {
            res.json(await request);
        } finally {
            connectionRequests.delete(serverId);
        }
    } catch (error) {
        sendProblem(res, Number((error as any).status || 502), error instanceof Error ? error.message : String(error));
    }
});

clusterOverviewRouter.get('/api/cluster-overview/sessions/:sessionId', (req, res) => {
    const session = sessions.get(req.params.sessionId);
    if (!session || !fs.existsSync(session.kubeconfig)) return sendProblem(res, 404, 'Cluster session is no longer active', 'cluster_session_inactive');
    res.json({ id: session.id, serverId: session.serverId, createdAt: session.createdAt, status: 'connected' });
});

clusterOverviewRouter.post('/api/cluster-overview/sessions/:sessionId/disconnect', (req, res) => {
    const session = sessions.get(req.params.sessionId);
    if (!session) return sendProblem(res, 404, 'Cluster session is no longer active', 'cluster_session_inactive');
    const tunnel = tunnels.get(session.serverId);
    if (tunnel) {
        tunnel.client.end();
        tunnel.server.close();
        tunnels.delete(session.serverId);
    }
    closeSessionForServer(session.serverId);
    res.status(204).end();
});
