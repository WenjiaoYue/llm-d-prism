import { useEffect, useState } from 'react';
import { CheckCircle2, ChevronDown, Cpu, HardDrive, Network, RefreshCw, Server, ShieldCheck } from 'lucide-react';

function formatBytes(value) {
    const bytes = Number(value || 0);
    if (!bytes) return 'Unknown';
    return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}

async function request(path, options = {}) {
    const response = await fetch(path, {
        headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
        ...options,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || `Request failed (${response.status})`);
    return payload;
}

export default function OptimizationClusterOverview({ onNavigate }) {
    const [servers, setServers] = useState([]);
    const [selectedServerId, setSelectedServerId] = useState('');
    const [preview, setPreview] = useState(null);
    const [serversLoading, setServersLoading] = useState(true);
    const [connection, setConnection] = useState(null);
    const [loading, setLoading] = useState(false);
    const [enablingIntelPlugin, setEnablingIntelPlugin] = useState(false);
    const [showAccelerators, setShowAccelerators] = useState(false);
    const [showRdma, setShowRdma] = useState(false);
    const [expandedNodeNames, setExpandedNodeNames] = useState([]);
    const [error, setError] = useState('');

    const loadServers = async () => {
        try {
            setServersLoading(true);
            setError('');
            const payload = await request('/api/cluster-overview/servers');
            setServers(payload.items || []);
            setSelectedServerId((current) => current || payload.items?.[0]?.id || '');
        } catch (nextError) {
            setServers([]);
            setError(nextError.message);
        } finally {
            setServersLoading(false);
        }
    };

    useEffect(() => { loadServers(); }, []);

    useEffect(() => {
        const server = servers.find((item) => item.id === selectedServerId);
        if (!server || server.local) {
            setPreview(null);
            return;
        }
        let cancelled = false;
        setError('');
        request('/api/cluster-overview/inspect', { method: 'POST', body: JSON.stringify({ serverId: server.id }) })
            .then((payload) => { if (!cancelled) setPreview(payload); })
            .catch((nextError) => { if (!cancelled) setError(nextError.message); });
        return () => { cancelled = true; };
    }, [selectedServerId, servers]);

    const connect = async () => {
        if (!selectedServerId) return;
        setLoading(true);
        setError('');
        const controller = new AbortController();
        const timeout = window.setTimeout(() => controller.abort(), 90_000);
        try {
            const connected = await request('/api/cluster-overview/connect', {
                method: 'POST',
                signal: controller.signal,
                body: JSON.stringify({ serverId: selectedServerId }),
            });
            sessionStorage.setItem('prism_cluster_session_id', connected.tunnel.sessionId);
            sessionStorage.setItem('prism_cluster_server_id', connected.server.id);
            setConnection(connected);
        } catch (nextError) {
            setConnection(null);
            setError(nextError.name === 'AbortError' ? 'Cluster connection timed out after 90 seconds.' : nextError.message);
        } finally {
            window.clearTimeout(timeout);
            setLoading(false);
        }
    };

    const selected = servers.find((server) => server.id === selectedServerId);
    const accelerators = connection?.system?.accelerators;
    const rdmaLinks = connection?.system?.rdmaLinks || [];
    const activeRdmaLinks = rdmaLinks.filter((link) => link.state === 'ACTIVE' && link.physicalState === 'LINK_UP');
    const components = connection?.kubernetes?.components || {};

    const enableIntelPlugin = async () => {
        setEnablingIntelPlugin(true);
        setError('');
        try {
            await request('/api/cluster-overview/components/intel-device-plugin/enable', {
                method: 'POST',
                body: JSON.stringify({ serverId: selectedServerId }),
            });
            await connect();
        } catch (nextError) {
            setError(nextError.message);
        } finally {
            setEnablingIntelPlugin(false);
        }
    };

    const toggleNode = (nodeName) => {
        setExpandedNodeNames((names) => names.includes(nodeName)
            ? names.filter((name) => name !== nodeName)
            : [...names, nodeName]);
    };

    return <section className="mx-auto flex w-full max-w-7xl flex-col gap-5 px-6 py-8 text-slate-100">
        <header className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-800 pb-5">
            <div>
                <p className="text-xs font-semibold uppercase tracking-[0.16em] text-emerald-400">Optimization</p>
                <h1 className="mt-1 text-2xl font-semibold">Cluster overview</h1>
            </div>
            {connection && <div className="flex flex-wrap items-center gap-2">
                <div className="inline-flex items-center gap-2 border border-emerald-800 bg-emerald-950/30 px-3 py-2 text-xs text-emerald-200"><ShieldCheck size={15} />{connection.tunnel.transport === 'ssh' ? 'SSH tunnel connected' : 'Local kubeconfig connected'}</div>
                <button onClick={() => onNavigate?.('optimization-deploy')} className="h-8 border border-emerald-700 bg-emerald-600 px-3 text-xs font-medium text-white hover:bg-emerald-500">Plan &amp; Deploy</button>
            </div>}
        </header>

        <section className="border border-slate-800 bg-slate-900/30 p-4">
            <div className="flex flex-wrap items-end gap-3">
                <label className="flex min-w-64 flex-1 flex-col gap-1 text-xs font-medium text-slate-400">Deployment node
                    <select value={selectedServerId} onChange={(event) => { setSelectedServerId(event.target.value); setConnection(null); }} disabled={serversLoading || !servers.length} className="h-10 border border-slate-700 bg-slate-950 px-3 text-sm text-slate-100 outline-none focus:border-emerald-500 disabled:cursor-wait disabled:opacity-60">
                        {!servers.length && <option value="">{serversLoading ? 'Loading configured nodes...' : 'No configured nodes found'}</option>}
                        {servers.map((server) => <option key={server.id} value={server.id}>{server.id} · {server.user}@{server.host}{server.local ? ' (local)' : ''}</option>)}
                    </select>
                </label>
                <button title="Refresh configured node list" onClick={loadServers} disabled={loading || serversLoading} className="grid h-10 w-10 place-items-center border border-slate-700 text-slate-300 hover:bg-slate-800 disabled:opacity-40"><RefreshCw className={serversLoading ? 'animate-spin' : ''} size={16} /></button>
                <button onClick={connect} disabled={!selectedServerId || loading || serversLoading} className="inline-flex h-10 items-center gap-2 bg-emerald-600 px-4 text-sm font-medium text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"><Network size={16} />{loading ? 'Connecting...' : `Connect ${selected?.local ? 'locally' : 'via SSH'}`}</button>
            </div>
            <p className="mt-3 text-xs text-slate-500">Node definitions are loaded from the local llm-d-bench server list. Remote credentials stay on the Prism server.</p>
            {error && <p role="alert" className="mt-3 border border-rose-800 bg-rose-950/30 px-3 py-2 text-sm text-rose-100">{error}</p>}
            {!serversLoading && !servers.length && !error && <p className="mt-3 text-sm text-amber-200">No deployment nodes are configured. Add a valid server entry to the server list, then refresh.</p>}
            {preview && <div className="mt-4 grid gap-2 text-xs sm:grid-cols-3"><div className="border border-slate-800 p-3"><span className="text-slate-500">Accelerators</span><p className="mt-1 text-sm text-slate-100">{preview.system.accelerators.total} total, {preview.system.accelerators.free} free</p></div><div className="border border-slate-800 p-3"><span className="text-slate-500">Memory</span><p className="mt-1 text-sm text-slate-100">{formatBytes(preview.system.memoryBytes)}</p></div><div className="border border-slate-800 p-3"><span className="text-slate-500">Operating system</span><p className="mt-1 text-sm text-slate-100">{preview.system.os}</p></div></div>}
        </section>

        {connection && <>
            <section className="grid gap-3 md:grid-cols-2 xl:grid-cols-5">
                <article className="border border-slate-800 bg-slate-900/30 p-4"><div className="flex items-center gap-2 text-xs text-slate-500"><Server size={15} />Node</div><p className="mt-2 text-sm font-semibold">{connection.server.id}</p><p className="mt-1 font-mono text-xs text-slate-400">{connection.server.user}@{connection.server.host}</p></article>
                <button onClick={() => setShowAccelerators((visible) => !visible)} className="border border-slate-800 bg-slate-900/30 p-4 text-left hover:border-slate-600"><div className="flex items-center justify-between gap-2 text-xs text-slate-500"><span className="flex items-center gap-2"><Cpu size={15} />Accelerator cards</span><ChevronDown className={showAccelerators ? 'rotate-180 transition-transform' : 'transition-transform'} size={15} /></div><p className="mt-2 text-2xl font-semibold">{accelerators.total}</p><p className="mt-1 text-xs text-emerald-300">{accelerators.free} free</p></button>
                <button onClick={() => setShowRdma((visible) => !visible)} className="border border-slate-800 bg-slate-900/30 p-4 text-left hover:border-slate-600"><div className="flex items-center justify-between gap-2 text-xs text-slate-500"><span className="flex items-center gap-2"><Network size={15} />RDMA links</span><ChevronDown className={showRdma ? 'rotate-180 transition-transform' : 'transition-transform'} size={15} /></div><p className="mt-2 text-2xl font-semibold">{rdmaLinks.length}</p><p className="mt-1 text-xs text-emerald-300">{activeRdmaLinks.length} active</p></button>
                <article className="border border-slate-800 bg-slate-900/30 p-4"><div className="flex items-center gap-2 text-xs text-slate-500"><HardDrive size={15} />Memory</div><p className="mt-2 text-2xl font-semibold">{formatBytes(connection.system.memoryBytes)}</p><p className="mt-1 text-xs text-slate-500">Physical RAM</p></article>
                <article className="border border-slate-800 bg-slate-900/30 p-4"><div className="flex items-center gap-2 text-xs text-slate-500"><CheckCircle2 size={15} />Operating system</div><p className="mt-2 text-sm font-semibold">{connection.system.os}</p><p className="mt-1 text-xs text-slate-500">Version {connection.system.osVersion}</p></article>
            </section>

            {showAccelerators && <section className="border border-slate-800 bg-slate-900/30">
                <div className="border-b border-slate-800 px-4 py-3"><h2 className="text-sm font-semibold">Accelerator inventory</h2><p className="mt-1 text-xs text-slate-500">{accelerators.total} Intel XPU cards detected. {accelerators.free} currently have no active GPU process.</p></div>
                {!accelerators.cards?.length ? <p className="p-4 text-sm text-slate-500">No detailed accelerator inventory is available from this node.</p> : <div className="overflow-x-auto"><table className="w-full min-w-[52rem] text-left text-sm"><thead className="bg-slate-950/60 text-xs uppercase tracking-wide text-slate-500"><tr><th className="px-4 py-3">Device</th><th className="px-4 py-3">Model</th><th className="px-4 py-3">PCI address</th><th className="px-4 py-3">DRM device</th><th className="px-4 py-3">Status</th><th className="px-4 py-3">Active tasks</th></tr></thead><tbody>{accelerators.cards.map((card) => <tr key={card.id} className="border-t border-slate-800"><td className="px-4 py-3 font-mono text-xs">{card.id}</td><td className="px-4 py-3 text-slate-200">{card.model}</td><td className="px-4 py-3 font-mono text-xs text-slate-400">{card.pciAddress}</td><td className="px-4 py-3 font-mono text-xs text-slate-400">{card.drmDevice}</td><td className={`px-4 py-3 ${card.processes.length ? 'text-amber-300' : 'text-emerald-300'}`}>{card.processes.length ? 'In use' : 'Free'} <span className="text-xs text-slate-500">{card.state}</span></td><td className="px-4 py-3 text-xs text-slate-300">{card.processes.length ? card.processes.map((process) => <div key={`${process.pid}-${process.command}`} className="font-mono">{process.command} (PID {process.pid})</div>) : <span className="text-slate-500">No active tasks</span>}</td></tr>)}</tbody></table></div>}
            </section>}

            {showRdma && <section className="border border-slate-800 bg-slate-900/30">
                <div className="border-b border-slate-800 px-4 py-3"><h2 className="text-sm font-semibold">RDMA network devices</h2><p className="mt-1 text-xs text-slate-500">RDMA device-to-network interface mappings detected on the selected node.</p></div>
                {!rdmaLinks.length ? <p className="p-4 text-sm text-slate-500">No RDMA links detected on this node.</p> : <div className="overflow-x-auto"><table className="w-full min-w-[46rem] text-left text-sm"><thead className="bg-slate-950/60 text-xs uppercase tracking-wide text-slate-500"><tr><th className="px-4 py-3">RDMA device</th><th className="px-4 py-3">Network device</th><th className="px-4 py-3">State</th><th className="px-4 py-3">Speed</th><th className="px-4 py-3">MAC</th></tr></thead><tbody>{rdmaLinks.map((link) => <tr key={`${link.device}-${link.port}`} className="border-t border-slate-800"><td className="px-4 py-3 font-mono text-xs">{link.device}/{link.port}</td><td className="px-4 py-3 font-mono text-xs text-slate-300">{link.networkDevice}</td><td className={`px-4 py-3 ${link.state === 'ACTIVE' && link.physicalState === 'LINK_UP' ? 'text-emerald-300' : 'text-amber-300'}`}>{link.state} <span className="text-xs text-slate-500">{link.physicalState}</span></td><td className="px-4 py-3 text-slate-300">{link.speedMbps ? `${link.speedMbps / 1000} Gb/s` : 'Unknown'}</td><td className="px-4 py-3 font-mono text-xs text-slate-400">{link.mac}</td></tr>)}</tbody></table></div>}
            </section>}

            <section className="border border-slate-800 bg-slate-900/30">
                <div className="border-b border-slate-800 px-4 py-3"><h2 className="text-sm font-semibold">Kubernetes nodes</h2></div>
                <div className="overflow-x-auto"><table className="w-full min-w-[38rem] text-left text-sm"><thead className="bg-slate-950/60 text-xs uppercase tracking-wide text-slate-500"><tr><th className="px-4 py-3">Node</th><th className="px-4 py-3">Status</th><th className="px-4 py-3">Kubelet</th><th className="px-4 py-3">OS image</th></tr></thead><tbody>{connection.kubernetes.nodes.map((node) => <><tr key={node.name} onClick={() => toggleNode(node.name)} className="cursor-pointer border-t border-slate-800 hover:bg-slate-800/30"><td className="px-4 py-3 font-mono text-xs"><span className="mr-2 inline-flex align-middle"><ChevronDown className={expandedNodeNames.includes(node.name) ? 'rotate-180 transition-transform' : 'transition-transform'} size={14} /></span>{node.name}</td><td className="px-4 py-3"><span className={node.ready ? 'text-emerald-300' : 'text-rose-300'}>{node.ready ? 'Ready' : 'Not ready'}</span></td><td className="px-4 py-3 text-slate-400">{node.version}</td><td className="px-4 py-3 text-slate-400">{node.osImage}</td></tr>{expandedNodeNames.includes(node.name) && <tr key={`${node.name}-components`} className="border-t border-slate-800 bg-slate-950/40"><td colSpan="4" className="px-4 py-3"><div className="ml-5 grid gap-2 border-l border-slate-700 pl-4 text-xs md:grid-cols-2"><div className="flex items-center justify-between gap-3 border border-slate-800 px-3 py-2"><span>Intel device plugin</span><span className={components.intelDevicePlugin?.status === 'ready' ? 'text-emerald-300' : 'text-amber-300'}>{components.intelDevicePlugin?.status || 'unknown'} {components.intelDevicePlugin?.installed && `(${components.intelDevicePlugin.ready}/${components.intelDevicePlugin.desired})`}</span>{!components.intelDevicePlugin?.installed && <button onClick={(event) => { event.stopPropagation(); enableIntelPlugin(); }} disabled={enablingIntelPlugin} className="border border-emerald-700 px-2 py-1 text-emerald-200 hover:bg-emerald-950/40 disabled:opacity-50">{enablingIntelPlugin ? 'Enabling...' : 'Enable'}</button>}</div><div className="flex items-center justify-between gap-3 border border-slate-800 px-3 py-2"><span>llm-d-monitoring (Prometheus)</span><span className={components.monitoring?.status === 'ready' ? 'text-emerald-300' : 'text-amber-300'}>{components.monitoring?.status || 'unknown'} {components.monitoring?.installed && `(${components.monitoring.ready}/${components.monitoring.desired})`}</span>{!components.monitoring?.installed && <button onClick={(event) => { event.stopPropagation(); onNavigate?.('cluster-monitoring-stack'); }} className="border border-emerald-700 px-2 py-1 text-emerald-200 hover:bg-emerald-950/40">Enable</button>}</div></div></td></tr>}</>)}</tbody></table></div>
            </section>

            <section className="border border-slate-800 bg-slate-900/30">
                <div className="border-b border-slate-800 px-4 py-3"><h2 className="text-sm font-semibold">llm-d-bench deployments</h2><p className="mt-1 text-xs text-slate-500">Namespaces beginning with <code>llm-d-bench-</code></p></div>
                {!connection.kubernetes.namespaces.length ? <p className="p-4 text-sm text-slate-500">No llm-d-bench namespaces found on this cluster.</p> : <div className="divide-y divide-slate-800">{connection.kubernetes.namespaces.map((namespace) => <article key={namespace.name} className="p-4"><div className="flex flex-wrap items-center justify-between gap-2"><h3 className="font-mono text-sm text-slate-200">{namespace.name}</h3><span className="text-xs text-emerald-300">{namespace.ready} ready replica{namespace.ready === 1 ? '' : 's'}</span></div>{namespace.deployments.length ? <div className="mt-3 overflow-x-auto"><table className="w-full min-w-[28rem] text-left text-xs"><thead className="text-slate-500"><tr><th className="pb-2">Deployment</th><th className="pb-2">Desired</th><th className="pb-2">Ready</th><th className="pb-2">Available</th></tr></thead><tbody>{namespace.deployments.map((deployment) => <tr key={deployment.name} className="border-t border-slate-800"><td className="py-2 font-mono text-slate-300">{deployment.name}</td><td className="py-2">{deployment.desired}</td><td className="py-2 text-emerald-300">{deployment.ready}</td><td className="py-2 text-slate-400">{deployment.available}</td></tr>)}</tbody></table></div> : <p className="mt-2 text-xs text-slate-500">No deployments in this namespace.</p>}</article>)}</div>}
            </section>
        </>}
    </section>;
}
