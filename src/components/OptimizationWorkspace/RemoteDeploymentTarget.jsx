import React, { useState } from 'react';
import { CheckCircle2, KeyRound, Loader2, Network, RefreshCw, Rocket, ShieldCheck, Terminal, Trash2 } from 'lucide-react';
import { Badge, Button, Input, Label, Select } from '../ui';
import { fetchHostFingerprint, testRemoteTarget } from './remoteDeployBackend';

export default function RemoteDeploymentTarget({
    target, setTarget, onDeploy, deploying, serviceCount,
    activeDeployment, onRefresh, onLogs, onTeardown,
}) {
    const [password, setPassword] = useState('');
    const [checking, setChecking] = useState(false);
    const [connection, setConnection] = useState(null);
    const [error, setError] = useState('');
    const [managing, setManaging] = useState(false);
    const [deploymentLogs, setDeploymentLogs] = useState('');

    const update = (field, value) => {
        setConnection(null);
        setError('');
        setTarget({ ...target, [field]: value });
    };

    const discoverFingerprint = async () => {
        setChecking(true);
        setError('');
        try {
            const result = await fetchHostFingerprint(target);
            setTarget({ ...target, hostFingerprint: result.fingerprint });
            setConnection({ kind: 'fingerprint', output: 'Fingerprint fetched. Verify it with the machine owner before testing.' });
        } catch (e) {
            setError(e.message);
        } finally {
            setChecking(false);
        }
    };

    const testConnection = async () => {
        setChecking(true);
        setError('');
        setConnection(null);
        try {
            const result = await testRemoteTarget(target, password);
            setConnection({ kind: 'connected', output: result.output });
        } catch (e) {
            setError(e.message);
        } finally {
            setChecking(false);
        }
    };

    const deploy = async () => {
        setError('');
        try {
            await onDeploy(password);
            setPassword('');
        } catch (e) {
            setError(e.message);
        }
    };

    const manage = async (action) => {
        if (!activeDeployment) return;
        setManaging(true);
        setError('');
        try {
            if (action === 'refresh') await onRefresh(activeDeployment, password);
            if (action === 'logs') {
                const result = await onLogs(activeDeployment, password);
                setDeploymentLogs(result.logs);
            }
            if (action === 'teardown') {
                if (!globalThis.confirm(`Clean up all llm-d resources in namespace ${activeDeployment.namespace}?`)) return;
                await onTeardown(activeDeployment, password);
                setDeploymentLogs('Deployment resources were cleaned up.');
            }
        } catch (e) {
            setError(e.message);
        } finally {
            setManaging(false);
        }
    };

    const cards = target.cards.join(',');
    const canConnect = target.host && target.username && target.hostFingerprint
        && (target.authMethod !== 'key' || target.keyPath)
        && (target.authMethod !== 'password' || password);

    return (
        <div className="mt-4 rounded-xl border border-violet-500/25 bg-violet-500/5 p-4">
            <div className="flex items-start justify-between gap-3 mb-4">
                <div>
                    <div className="flex items-center gap-2 text-sm font-semibold text-violet-200"><Network className="w-4 h-4" /> Remote machine over SSH</div>
                    <p className="text-[11px] text-slate-500 mt-1">Prism's server opens the SSH session. Credentials are not added to deployment history or browser storage.</p>
                </div>
                <Badge tone="violet" size="xs">real SSH</Badge>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                <div className="md:col-span-2"><Label>Host / IP</Label><Input value={target.host} placeholder="xpu-node.example.com" onChange={(e) => update('host', e.target.value.trim())} /></div>
                <div><Label>SSH port</Label><Input type="number" min="1" max="65535" value={target.port} onChange={(e) => update('port', e.target.value)} /></div>
                <div><Label>Username</Label><Input autoComplete="username" value={target.username} placeholder="deploy" onChange={(e) => update('username', e.target.value)} /></div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mt-3">
                <div><Label>Authentication</Label><Select value={target.authMethod} onChange={(e) => update('authMethod', e.target.value)}><option value="agent">SSH Agent on Prism server</option><option value="key">Private key on Prism server</option><option value="password">One-time password</option></Select></div>
                {target.authMethod === 'key' && <div><Label>Server-side private key path</Label><Input value={target.keyPath} placeholder="~/.ssh/id_ed25519" onChange={(e) => update('keyPath', e.target.value)} /></div>}
                {target.authMethod === 'password' && <div><Label>SSH password (never saved)</Label><Input type="password" autoComplete="current-password" value={password} placeholder="Entered for this request only" onChange={(e) => { setConnection(null); setPassword(e.target.value); }} /></div>}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mt-3">
                <div><Label>Available card IDs</Label><Input value={cards} placeholder="0,1,2,3" onChange={(e) => update('cards', e.target.value.split(',').map((v) => v.trim()).filter(Boolean))} /><p className="text-[10px] text-slate-500 mt-1">Used to validate topology capacity. Kubernetes allocates the required card count; device plugins do not guarantee physical index pinning.</p></div>
                <div className="md:col-span-2"><Label>SSH host fingerprint</Label><div className="flex gap-2"><Input className="font-mono" value={target.hostFingerprint} placeholder="SHA256:…" onChange={(e) => update('hostFingerprint', e.target.value.trim())} /><Button type="button" variant="secondary" disabled={checking || !target.host} onClick={discoverFingerprint}>{checking ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <KeyRound className="w-3.5 h-3.5" />} Fetch</Button></div></div>
            </div>

            <div className="mt-3 rounded-lg border border-amber-500/20 bg-amber-500/5 px-3 py-2 flex gap-2 text-[11px] text-amber-200/80"><ShieldCheck className="w-4 h-4 shrink-0" /><span>Compare the fetched fingerprint with a trusted value from the machine owner. Production servers must explicitly enable remote deploy with `PRISM_REMOTE_DEPLOY_ENABLED=true`.</span></div>

            {connection && <div className="mt-3 rounded-lg border border-emerald-500/20 bg-emerald-500/5 p-3"><div className="flex items-center gap-2 text-xs font-semibold text-emerald-300"><CheckCircle2 className="w-4 h-4" />{connection.kind === 'connected' ? 'SSH connection verified' : 'Host key received'}</div><pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap text-[10px] text-slate-400">{connection.output}</pre></div>}
            {error && <div role="alert" className="mt-3 rounded-lg border border-red-500/25 bg-red-500/5 px-3 py-2 text-xs text-red-300">{error}</div>}

            <div className="mt-4 flex flex-wrap justify-end gap-2">
                <Button type="button" variant="secondary" disabled={checking || !canConnect} onClick={testConnection}><Terminal className="w-3.5 h-3.5" /> Test SSH & inspect cards</Button>
                <Button type="button" disabled={deploying || !canConnect || !target.cards.length} isLoading={deploying} onClick={deploy}><Rocket className="w-3.5 h-3.5" /> Deploy {serviceCount} service{serviceCount === 1 ? '' : 's'} remotely</Button>
            </div>

            {activeDeployment?.remoteHost && (
                <div className="mt-4 border-t border-violet-500/20 pt-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <div><div className="text-xs font-semibold text-slate-300">Manage {activeDeployment.name}</div><div className="text-[10px] text-slate-500">{activeDeployment.namespace} · {activeDeployment.status} · password authentication requires re-entry</div></div>
                        <div className="flex flex-wrap gap-2">
                            <Button type="button" variant="secondary" disabled={managing || !canConnect} onClick={() => manage('refresh')}><RefreshCw className="w-3.5 h-3.5" /> Refresh status</Button>
                            <Button type="button" variant="secondary" disabled={managing || !canConnect} onClick={() => manage('logs')}><Terminal className="w-3.5 h-3.5" /> Logs</Button>
                            <Button type="button" variant="secondary" disabled={managing || !canConnect || activeDeployment.status === 'deleted'} onClick={() => manage('teardown')}><Trash2 className="w-3.5 h-3.5" /> Teardown</Button>
                        </div>
                    </div>
                    {deploymentLogs && <pre className="mt-3 max-h-56 overflow-auto whitespace-pre-wrap rounded-lg border border-slate-800 bg-slate-950/70 p-3 text-[10px] text-slate-400">{deploymentLogs}</pre>}
                </div>
            )}
        </div>
    );
}
